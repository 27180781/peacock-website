// PEACOCK site server: serves the static site and a small checkout API.
// No dependencies (Node 20+). Secrets come only from environment variables.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { orderEmail } from "./emails.mjs";
import { createStore } from "./store.mjs";
import { createAdmin } from "./admin.mjs";
import { createAccount } from "./account.mjs";
import { createMailbox } from "./mail.mjs";
import { createNewsletter } from "./newsletter.mjs";
import { createAddress } from "./address.mjs";
import { quote, publicShop } from "./shop.mjs";

const ROOT = fileURLToPath(new URL("../site/", import.meta.url));
const env = (k, d = "") => (process.env[k] ?? d).trim();
const CFG = {
  port: Number(env("PORT", "80")),
  retzefBase: env("RETZEF_API_BASE", "https://retsef.co.il/api").replace(/\/$/, ""),
  retzefKey: env("RETZEF_API_KEY"),            // iek_... business API key (server only)
  businessId: env("RETZEF_BUSINESS_ID"),
  payLinkId: env("RETZEF_PAY_LINK_ID"),        // id of an "open amount" payment page with embedding enabled
  payLinkSlug: env("RETZEF_PAY_LINK_SLUG"),    // its slug (/pay/<slug>)
  webhookSecret: env("RETZEF_WEBHOOK_SECRET"), // whsec_... of that page's webhook
  mailerBase: env("MAILER_API_BASE", "https://mail.retsef.co.il").replace(/\/$/, ""),
  mailerKey: env("MAILER_API_KEY"),            // mk_test_... while testing, mk_live_... in production
  mailFrom: env("MAIL_FROM"),                  // e.g. orders@peacock.co.il (verified domain; any address with a test key)
  mailFromName: env("MAIL_FROM_NAME", "PEACOCK"),
  ownerEmail: env("OWNER_EMAIL"),
  replyTo: env("MAIL_REPLY_TO"),
  siteUrl: env("SITE_URL", "https://peacock-website.caprover.clicker.co.il").replace(/\/$/, ""),
  shippingFee: Number(env("SHIPPING_FEE_AGOROT", "0")),
  freeShippingOver: Number(env("FREE_SHIPPING_OVER_AGOROT", "100000")),
  maxInstallments: env("MAX_INSTALLMENTS", ""),
  checkoutPerMinute: Number(env("CHECKOUT_PER_MINUTE", "12")), // payment attempts per visitor per minute
  databaseUrl: env("DATABASE_URL"),             // postgres://user:pass@srv-captain--peacock-db:5432/peacock
  adminPassword: env("ADMIN_PASSWORD"),          // admin login; admin stays closed while empty
  adminSecret: env("ADMIN_SESSION_SECRET"),      // optional; signs admin sessions (random per boot if empty)
  accountSecret: env("ACCOUNT_SESSION_SECRET"),  // optional; signs customer sign-ins (kept in the database if empty)
  mailDomain: env("MAIL_DOMAIN"),                // domain of the internal mailbox (default: the domain of MAIL_FROM; also editable in admin)
  mailInboundSecret: env("MAIL_INBOUND_SECRET"), // optional; shared with the Cloudflare Email Worker (kept in the database if empty)
};
const checkoutReady = () => !!(CFG.retzefKey && CFG.businessId && CFG.payLinkId && CFG.payLinkSlug);
const mailReady = () => !!(CFG.mailerKey && CFG.mailFrom);

// ---------- catalog, stock and orders (persistent store, seeded from site/catalog.js) ----------
const store = await createStore({ databaseUrl: CFG.databaseUrl, seedFile: join(ROOT, "catalog.js"),
  packsDir: fileURLToPath(new URL("./packs/", import.meta.url)),
  shopDefaults: { shippingFee: CFG.shippingFee, freeShippingOver: CFG.freeShippingOver } });
const address = createAddress({ getSettings: () => store.shop,
  dataGovBase: env("DATA_GOV_API_BASE", "https://data.gov.il"), googleBase: env("GOOGLE_PLACES_API_BASE", "https://places.googleapis.com") });
console.log(`store: ${store.persistent ? "postgres" : "in memory only (DATABASE_URL not set)"}`);

// Prices the bag on the server, then applies the shop rules (promotions, shipping zone and method) through quote().
function priceOrder(items, { city = "", method = "" } = {}) {
  if (!Array.isArray(items) || !items.length || items.length > 20) throw new HttpError(422, "bad_items");
  const want = new Map();
  const lines = items.map((it) => {
    const p = store.product(String(it?.id));
    const q = Number(it?.q);
    const c = String(it?.c ?? ""), s = String(it?.s ?? "") === "מידה אחת" ? "one" : String(it?.s ?? "");
    if (!p || p.active === false || !p.colors.includes(c) || !store.sizesOf(p).includes(s) || !store.offered(p, c, s) || !Number.isInteger(q) || q < 1 || q > 10)
      throw new HttpError(422, "bad_items");
    const k = `${p.id}|${c}|${s}`; want.set(k, (want.get(k) || 0) + q);
    if (want.get(k) > store.stockOf(p, c, s)) throw new HttpError(409, "out_of_stock");
    return { id: p.id, type: p.type, c, s, q, unit: p.price, total: p.price * q };
  });
  const qt = quote(store.shop, lines, { city, method, findCity: address.findCity });
  return { ...qt, lines: lines.map(({ type, ...l }) => l) };
}
// The bag and checkout ask for a quote while the customer fills in the address.
const quoteView = (o) => ({ subtotal: o.subtotal, discount: o.discount, promos: o.promos, goods: o.goods, city: o.city, cityKnown: o.cityKnown,
  zone: o.zone, deliverable: o.deliverable, estimate: o.estimate, options: o.options, method: o.method, shipping: o.shipping, total: o.total, freeShipIn: o.freeShipIn });
// Name of a shipping method by its key ("zone.method" or "pickup"), from the current settings.
function methodName(key) {
  const sh = store.shop.shipping;
  if (key === "pickup") return sh.pickup.name;
  const [z, m] = String(key || "").split(".");
  return sh.zones.find((x) => x.id === z)?.methods.find((x) => x.id === m)?.name || null;
}

// Compact order description that travels with the payment (provider comment, max 300 chars)
// and comes back in the signed webhook, so the server needs no database.
// Format: "<lines>;ship=<agorot>;disc=<agorot>;m=<method key>;pr=<promo ids>;lang=he". Older orders have only ship and lang.
const encodeLines = (o) => `${o.lines.map((l) => `${l.id}/${l.c}/${l.s}*${l.q}`).join(",")};ship=${o.shipping || 0}`
  + (o.discount ? `;disc=${o.discount}` : "") + (o.method ? `;m=${o.method}` : "") + (o.promos?.length ? `;pr=${o.promos.map((p) => p.id).join(".")}` : "");
function decodeComment(comment) {
  const [first, ...rest] = (String(comment || "").split(" | ").pop() || "").split(";");
  const kv = Object.fromEntries(rest.map((x) => { const i = x.indexOf("="); return [x.slice(0, i), x.slice(i + 1)]; }));
  try {
    const lines = first.split(",").filter(Boolean).map((x) => {
      const [id, c, more] = x.split("/"); const [s, q] = more.split("*");
      const p = store.product(id); if (!p) throw 0;
      return { id, c, s, q: Number(q), unit: p.price, total: p.price * Number(q) };
    });
    if (!lines.length) return null;
    const shipping = Number(kv.ship || 0), discount = Number(kv.disc || 0);
    if (!Number.isInteger(shipping) || !Number.isInteger(discount)) return null;
    const subtotal = lines.reduce((a, l) => a + l.total, 0);
    const promos = (kv.pr ? kv.pr.split(".") : []).map((id) => ({ id, name: store.shop.promos.find((p) => p.id === id)?.name || { he: id, en: id } }));
    const method = kv.m || null;
    return { lines, shipping, discount, promos, method, methodName: method ? methodName(method) : null,
      subtotal, total: subtotal - discount + shipping, lang: kv.lang === "en" ? "en" : "he" };
  } catch { return null; }
}

// ---------- helpers ----------
class HttpError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const json = (res, status, body, extra = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(body));
};
async function readBody(req, limit = 64 * 1024) {
  const chunks = []; let size = 0;
  for await (const ch of req) { size += ch.length; if (size > limit) throw new HttpError(413, "too_large"); chunks.push(ch); }
  return Buffer.concat(chunks).toString("utf8");
}
const clean = (v, max) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// simple per-IP rate limit
const hits = new Map();
function limited(ip, max = 12, windowMs = 60_000) {
  const now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  h.push(now); hits.set(ip, h);
  if (hits.size > 5000) hits.clear();
  return h.length > max;
}

async function retzef(path, body) {
  const r = await fetch(`${CFG.retzefBase}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CFG.retzefKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("retzef error", r.status, data?.code || data?.error); throw new HttpError(502, "payment_unavailable"); }
  return data;
}

async function sendMail({ to, subject, html, idempotencyKey, metadata }) {
  if (!mailReady()) { console.warn("mail not configured, skipped:", subject); return { skipped: true }; }
  const r = await fetch(`${CFG.mailerBase}/v1/emails`, {
    method: "POST",
    headers: { authorization: `Bearer ${CFG.mailerKey}`, "content-type": "application/json", "idempotency-key": idempotencyKey },
    body: JSON.stringify({
      from: { email: CFG.mailFrom, name: CFG.mailFromName }, to, subject, html,
      ...(CFG.replyTo ? { reply_to: CFG.replyTo } : {}), type: "transactional", metadata,
    }),
    signal: AbortSignal.timeout(3000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`mailer ${r.status} ${data?.error?.code || ""}`);
  return data;
}

export function verifyWebhook(secret, headers, rawBody, now = Date.now() / 1000) {
  const id = headers["webhook-id"], ts = Number(headers["webhook-timestamp"]);
  if (!secret || !id || !Number.isFinite(ts) || Math.abs(now - ts) > 300) return false;
  const raw = secret.replace(/^whsec_/, "");
  const key = Buffer.from(raw, "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${rawBody}`).digest();
  return String(headers["webhook-signature"] ?? "").split(" ").some((part) => {
    const [v, val] = part.split(",");
    const given = Buffer.from(val ?? "", "base64");
    return v === "v1" && given.length === expected.length && timingSafeEqual(given, expected);
  });
}

// ---------- API ----------
async function apiCheckout(req, res, ip) {
  if (limited(ip, CFG.checkoutPerMinute)) throw new HttpError(429, "rate_limited");
  if (!checkoutReady()) throw new HttpError(503, "checkout_not_configured");
  const body = JSON.parse(await readBody(req) || "{}");
  const lang = body.lang === "he" ? "he" : "en";
  const cu = body.customer || {};
  const customer = {
    name: clean(cu.name, 100), email: clean(cu.email, 120), phone: clean(cu.phone, 20).replace(/[^\d+]/g, ""),
    address: clean(cu.address, 100), city: clean(cu.city, 60),
  };
  if (!customer.name || !EMAIL_RE.test(customer.email) || customer.phone.length < 9 || !customer.address || !customer.city)
    throw new HttpError(422, "bad_customer");
  const order = priceOrder(body.items, { city: customer.city, method: String(body.method || "") });
  // No delivery to this city: only pickup, and only if the customer chose it.
  if (!order.method || (!order.deliverable && body.method !== "pickup")) throw new HttpError(422, "no_delivery");
  if (body.method && order.method !== body.method) throw new HttpError(409, "method_changed");
  if (order.cityKnown) customer.city = order.city;
  const ref = "PC-" + randomBytes(4).toString("hex").toUpperCase();
  const comment = `${ref} | ${encodeLines(order)};lang=${lang}`;
  if (comment.length > 300) throw new HttpError(422, "too_many_items");
  const params = {
    amount: (order.total / 100).toFixed(2).replace(/\.00$/, ""),
    name: customer.name, email: customer.email, phone: customer.phone,
    address: customer.address, city: customer.city, ref, comment, lang,
  };
  if (CFG.maxInstallments) params.installments = CFG.maxInstallments;
  const lock = ["amount", "name", "email", "phone", "address", "city", "comment", ...(params.installments ? ["installments"] : [])];
  const data = await retzef(`/v1/businesses/${CFG.businessId}/payments/links/${CFG.payLinkId}/embed-sessions`, {
    params, lock, expiresInMinutes: 30,
  });
  const s = data.session || {};
  if (s.amount !== undefined && s.amount !== order.total) throw new HttpError(502, "amount_mismatch");
  // "Send me updates" was ticked: join the mailing list now (consent was given here, whether or not the payment follows).
  if (body.newsletter === true) newsletter.subscribe({ email: customer.email, name: customer.name, lang, source: "checkout", ip })
    .catch((e) => console.error("newsletter from checkout failed", e.message));
  json(res, 201, { ...quoteView(order), ref, slug: CFG.payLinkSlug, session: s.session, embedUrl: s.embedUrl });
}

const seenEvents = new Map(); // in-memory dedupe; the mailer's Idempotency-Key covers restarts
async function apiRetzefWebhook(req, res) {
  const raw = await readBody(req);
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  if (!verifyWebhook(CFG.webhookSecret, headers, raw)) return json(res, 401, { error: "bad_signature" });
  const evt = JSON.parse(raw);
  if ((evt.type !== "payment_page.paid" && evt.type !== "webhook.test") || seenEvents.has(evt.eventId)) return json(res, 200, { ok: true });
  // Process before answering: if sending fails we answer 500 and Retzef retries (8 attempts over ~44h).
  // The mailer's Idempotency-Key (eventId) makes retries safe: an email is never sent twice.
  try {
    await handlePaid(evt);
    seenEvents.set(evt.eventId, Date.now()); if (seenEvents.size > 2000) seenEvents.clear();
    json(res, 200, { ok: true });
  } catch (e) {
    console.error("handlePaid failed, asking for retry", evt.eventId, e.message);
    json(res, 500, { error: "retry" });
  }
}

// A Retzef coupon entered on the payment page lowers the amount. The issued document's line ends with
// "– קופון CODE (הנחה ₪X)": read it to confirm that the paid amount equals the order total minus that discount.
async function findCoupon(documentId) {
  if (!documentId || !CFG.retzefKey) return null;
  try {
    const r = await fetch(`${CFG.retzefBase}/v1/documents/${encodeURIComponent(documentId)}`, {
      headers: { authorization: `Bearer ${CFG.retzefKey}` }, signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const doc = await r.json();
    const lines = doc.lines || doc.document?.lines || [];
    for (const l of lines) {
      const m = /קופון\s+([A-Za-z0-9_-]+)\s*\(הנחה\s*₪?\s*([\d,]+(?:\.\d{1,2})?)\s*₪?\)/.exec(String(l.description || ""));
      if (m) return { code: m[1].toUpperCase(), discount: Math.round(Number(m[2].replace(/,/g, "")) * 100) };
    }
  } catch (e) { console.error("coupon lookup failed", e.message); }
  return null;
}

async function handlePaid(evt) {
  const d = evt.data || {};
  const params = d.embed?.params || {};
  const order = decodeComment(params.comment);
  const ref = d.embed?.ref || params.ref || "";
  const paid = d.payment?.amount;
  let coupon = null;
  if (order && typeof paid === "number" && paid < order.total) {
    coupon = await findCoupon(d.document?.id);
    if (coupon && order.total - coupon.discount !== paid) coupon = null;
  }
  const consistent = !!order && order.total - (coupon?.discount || 0) === paid && !!(d.embed?.signed || evt.test);
  console.log("paid", evt.eventId, ref, paid, consistent ? "ok" : "CHECK");
  if (!evt.test) await store.recordOrder({
    eventId: evt.eventId, ref, at: new Date().toISOString(), amount: paid, status: "new", consistent,
    lines: order?.lines || [], shipping: order?.shipping || 0, lang: order?.lang || "he", coupon,
    discount: order?.discount || 0, promos: order?.promos || [], shipMethod: order?.method ? { key: order.method, name: order.methodName } : null,
    customer: { name: params.name || d.payer?.name || "", email: d.payer?.email || params.email || "", phone: params.phone || "",
      address: params.address || "", city: params.city || "" },
    document: { id: d.document?.id || null, number: d.document?.docNumber ?? d.document?.number ?? null, url: d.document?.shareUrl || d.document?.url || null },
  });
  const payer = d.payer?.email || params.email;
  // The first paid order opens the customer's personal account; the confirmation email links straight into it.
  if (!evt.test && payer) await store.ensureCustomer({ email: payer, name: params.name || d.payer?.name, phone: params.phone,
    address: params.address, city: params.city, lang: order?.lang });
  const accountUrl = !evt.test && store.customer(payer) ? account.loginLink(payer) : null;
  const ctx = { evt, order, ref, paid, consistent, coupon, params, catalog: store.data, siteUrl: CFG.siteUrl, accountUrl };
  if (payer && order) {
    const m = orderEmail({ ...ctx, audience: "customer", lang: order.lang });
    await sendMail({ to: payer, subject: m.subject, html: m.html, idempotencyKey: `${evt.eventId}-customer`, metadata: { ref, event: evt.eventId } });
  }
  if (CFG.ownerEmail) {
    const m = orderEmail({ ...ctx, audience: "owner", lang: "he" });
    await sendMail({ to: CFG.ownerEmail, subject: m.subject, html: m.html, idempotencyKey: `${evt.eventId}-owner`, metadata: { ref, event: evt.eventId } });
  }
}

// Address suggestions for the checkout form.
async function apiAddress(res, url, ip) {
  if (limited("a:" + ip, 120)) throw new HttpError(429, "rate_limited");
  const q = clean(url.searchParams.get("q"), 120), kind = url.pathname.slice(13);
  const provider = store.shop.address.provider;
  const cache = { "cache-control": "public, max-age=3600" };
  try {
    if (kind === "cities") return json(res, 200, provider === "off" ? [] : address.searchCities(q), cache);
    if (kind === "streets") return json(res, 200, provider === "off" ? [] : await address.searchStreets(clean(url.searchParams.get("city"), 60), q), cache);
    const session = clean(url.searchParams.get("session"), 60).replace(/[^A-Za-z0-9_-]/g, "");
    if (kind === "suggest") return json(res, 200, provider === "google" ? await address.googleSuggest(q, session, url.searchParams.get("lang")) : []);
    if (kind === "place") return json(res, 200, provider === "google" ? await address.googlePlace(clean(url.searchParams.get("id"), 300), session) : null);
  } catch (e) {
    console.error("address lookup failed", kind, e.message);
    return json(res, 200, kind === "place" ? null : []); // the form keeps working without suggestions
  }
  return json(res, 404, { error: "not_found" });
}

// ---------- static ----------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".txt": "text/plain; charset=utf-8",
  ".json": "application/json", ".ico": "image/x-icon", ".woff2": "font/woff2" };
const SEC = { "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" };
const cache = new Map();
async function serveStatic(req, res, pathname) {
  if (pathname === "/favicon.ico") { res.writeHead(301, { location: "/favicon.svg" }); return res.end(); }
  let rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  let file = join(ROOT, rel);
  if (!file.startsWith(ROOT)) file = join(ROOT, "index.html");
  try { const st = await stat(file); if (st.isDirectory()) file = join(file, "index.html"); }
  catch { file = join(ROOT, "index.html"); }
  let entry = cache.get(file);
  if (!entry) {
    const buf = await readFile(file);
    const type = TYPES[extname(file)] || "application/octet-stream";
    entry = { buf, type, gz: /text|javascript|svg|json/.test(type) && buf.length > 1024 ? gzipSync(buf) : null };
    if (process.env.NODE_ENV === "production") cache.set(file, entry);
  }
  const isHtml = entry.type.startsWith("text/html");
  const headers = { "content-type": entry.type, ...SEC,
    ...(file.includes("/admin/") ? { "x-frame-options": "DENY", "x-robots-tag": "noindex, nofollow" } : {}),
    "cache-control": isHtml || /catalog\.js$|version\.txt$/.test(file) ? "no-cache" : "public, max-age=2592000" };
  const useGz = entry.gz && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  if (useGz) { headers["content-encoding"] = "gzip"; headers.vary = "accept-encoding"; }
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : useGz ? entry.gz : entry.buf);
}

// The catalog the site reads (/api/catalog): built from the store on every request, so admin edits show at once.
// Not a .js address on purpose: Cloudflare caches those and tells browsers to keep them for 4 hours.
// /catalog.js stays for pages that were opened before this change.
function serveCatalog(req, res) {
  const buf = Buffer.from(`window.PEACOCK_CATALOG=${JSON.stringify(store.publicCatalog())};`);
  const useGz = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  res.writeHead(200, { "content-type": TYPES[".js"], ...SEC, "cache-control": "no-store", vary: "accept-encoding",
    ...(useGz ? { "content-encoding": "gzip" } : {}) });
  res.end(req.method === "HEAD" ? undefined : useGz ? gzipSync(buf) : buf);
}
async function serveUpload(req, res, name) {
  const up = /^[a-z0-9_-]+\.(jpg|png|webp)$/.test(name) ? await store.getUpload(name) : null;
  if (!up) return json(res, 404, { error: "not_found" });
  res.writeHead(200, { "content-type": up.type, ...SEC, "cache-control": "public, max-age=31536000, immutable" });
  res.end(req.method === "HEAD" ? undefined : up.data);
}
const mailbox = await createMailbox({ store, cfg: CFG, json, HttpError });
const newsletter = await createNewsletter({ store, cfg: CFG, json, HttpError });
const admin = createAdmin({ store, cfg: CFG, json, readBody, HttpError, address, mailbox, newsletter });
const account = await createAccount({ store, cfg: CFG, json, readBody, HttpError, sendMail, mailReady });

// ---------- server ----------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  // CapRover's proxy appends the real client address last; earlier entries can be forged.
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",").pop().trim();
  try {
    if (url.pathname === "/api/health") return json(res, 200, { ok: true, checkout: checkoutReady(), mail: mailReady(), db: store.persistent });
    if (url.pathname === "/api/config" && req.method === "GET")
      return json(res, 200, { checkout: checkoutReady(), ...publicShop(store.shop) });
    if (url.pathname === "/api/catalog" && req.method === "GET") return json(res, 200, store.publicCatalog());
    if (url.pathname === "/api/quote" && req.method === "POST") {
      if (limited("q:" + ip, 90)) throw new HttpError(429, "rate_limited");
      const b = JSON.parse(await readBody(req) || "{}");
      return json(res, 200, quoteView(priceOrder(b.items, { city: clean(b.city, 60), method: String(b.method || "").slice(0, 50) })));
    }
    if (url.pathname.startsWith("/api/address/") && req.method === "GET") return await apiAddress(res, url, ip);
    if (url.pathname === "/api/checkout" && req.method === "POST") return await apiCheckout(req, res, ip);
    if (url.pathname === "/api/webhooks/retzef" && req.method === "POST") return await apiRetzefWebhook(req, res);
    if (url.pathname === "/api/mail/inbound" && req.method === "POST") return await mailbox.inbound(req, res);
    if (url.pathname === "/api/newsletter" && req.method === "POST") {
      if (limited("n:" + ip, 5)) throw new HttpError(429, "rate_limited");
      return await newsletter.handlePublic(req, res, JSON.parse(await readBody(req, 4096) || "{}"), ip);
    }
    if (url.pathname.startsWith("/api/admin/")) return await admin(req, res, url.pathname.slice(11), ip, url);
    if (url.pathname.startsWith("/api/account/")) return await account.handle(req, res, url.pathname.slice(13), ip);
    if (url.pathname.startsWith("/api/")) return json(res, 404, { error: "not_found" });
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method_not_allowed" });
    if (url.pathname === "/catalog.js") return serveCatalog(req, res);
    if (url.pathname === "/account/login") return account.linkLogin(req, res, url);
    if (url.pathname.startsWith("/uploads/")) return await serveUpload(req, res, url.pathname.slice(9));
    if (url.pathname === "/admin") { res.writeHead(301, { location: "/admin/" }); return res.end(); }
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (res.headersSent) return;
    if (e instanceof HttpError) return json(res, e.status, { error: e.code });
    if (e instanceof SyntaxError) return json(res, 400, { error: "bad_json" });
    console.error(e); json(res, 500, { error: "server_error" });
  }
});
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  server.listen(CFG.port, () => console.log(`peacock on :${CFG.port} checkout=${checkoutReady()} mail=${mailReady()}`));
}
export { server, priceOrder, decodeComment, encodeLines, CFG, store, account, address, mailbox, newsletter };
