// Personal area for customers: opened automatically by the first paid order (keyed by email).
// No passwords: the customer signs in with a one-time code sent to their email, or with the
// sign-in link in their order confirmation. The session is a signed HttpOnly cookie.
import { createHmac, timingSafeEqual, randomInt } from "node:crypto";
import { normEmail } from "./store.mjs";
import { loginCodeEmail } from "./emails.mjs";

const COOKIE = "pk_acct";
const SESSION_TTL = 30 * 24 * 3600;      // stay signed in for 30 days
const LINK_TTL = 30 * 24 * 3600;         // sign-in link in an order email
const CODE_TTL = 10 * 60_000;            // one-time code: 10 minutes, 5 tries
const STATUS = new Set(["new", "shipped", "done", "cancelled"]);

const b64 = (s) => Buffer.from(s).toString("base64url");
const unb64 = (s) => { try { return Buffer.from(s, "base64url").toString("utf8"); } catch { return ""; } };

export async function createAccount({ store, cfg, json, readBody, HttpError, sendMail, mailReady }) {
  const secret = cfg.accountSecret || await store.secret("account_secret");
  const sign = (v) => createHmac("sha256", secret).update(v).digest("base64url");
  const same = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && timingSafeEqual(x, y);
  };
  // token = base64url(email).expiry.signature, bound to its purpose ("session" or "link")
  const token = (purpose, email, ttl) => {
    const e = b64(email), exp = Math.floor(Date.now() / 1000) + ttl;
    return `${e}.${exp}.${sign(`${purpose}.${e}.${exp}`)}`;
  };
  const readToken = (purpose, t) => {
    const [e, exp, sig] = String(t || "").split(".");
    if (!e || !sig || !(Number(exp) > Date.now() / 1000) || !same(sig, sign(`${purpose}.${e}.${exp}`))) return null;
    return store.customer(unb64(e));
  };
  const cookie = (val, maxAge) => `${COOKIE}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cfg.secureCookie === false ? "" : "; Secure"}`;
  const sessionCookie = (email) => cookie(token("session", email, SESSION_TTL), SESSION_TTL);
  const current = (req) => {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie || "");
    return m ? readToken("session", m[1]) : null;
  };

  // one-time codes and rate limits (one app instance, so memory is enough)
  const codes = new Map();
  const hits = new Map();
  const tooMany = (key, max, windowMs) => {
    const now = Date.now(), h = (hits.get(key) || []).filter((t) => now - t < windowMs);
    h.push(now); hits.set(key, h);
    if (hits.size > 10000) hits.clear();
    return h.length > max;
  };
  const codeHash = (email, code) => sign(`code.${email}.${code}`);

  const body = async (req) => JSON.parse((await readBody(req, 8 * 1024)) || "{}");

  // What the customer sees of an order: no internal flags or payment-provider ids.
  const view = (o) => {
    const cat = store.data;
    return {
      ref: o.ref, at: o.at, status: STATUS.has(o.status) ? o.status : "new", amount: o.amount, shipping: o.shipping || 0,
      coupon: o.coupon ? { code: o.coupon.code, discount: o.coupon.discount } : null,
      lines: (o.lines || []).map((l) => {
        const p = store.product(l.id);
        const pics = (p?.images || []).filter((im) => im.set !== "worn");
        return { id: l.id, c: l.c, name: p?.name || { en: l.id, he: l.id }, color: cat.colors[l.c]?.name || { en: l.c, he: l.c }, size: l.s, q: l.q, total: l.total,
          image: pics.find((im) => im.color === l.c)?.url || pics.find((im) => !im.color)?.url || null };
      }),
      invoice: o.document?.url ? { number: o.document.number, url: o.document.url } : null,
      address: [o.customer?.address, o.customer?.city].filter(Boolean).join(", "),
    };
  };
  const profile = (c) => ({ email: c.email, name: c.name, phone: c.phone, address: c.address, city: c.city, since: c.createdAt });

  const api = {
    // Link for the order confirmation email: signs the customer straight into their personal area.
    loginLink: (email) => `${cfg.siteUrl}/account/login?t=${token("link", normEmail(email), LINK_TTL)}`,

    // GET /account/login?t=... (from the email): set the session cookie and open the personal area.
    linkLogin(req, res, url) {
      const c = readToken("link", url.searchParams.get("t"));
      res.writeHead(302, { location: c ? "/#account" : "/#account-expired", "cache-control": "no-store", "referrer-policy": "no-referrer",
        ...(c ? { "set-cookie": sessionCookie(c.email) } : {}) });
      res.end();
    },

    async handle(req, res, path, ip) {
      const method = req.method;
      // Changes must come from the site's own script (blocks cross-site form posts).
      if (method !== "GET" && req.headers["x-requested-with"] !== "peacock") throw new HttpError(403, "forbidden");

      if (path === "code" && method === "POST") {
        const { email: raw, lang } = await body(req);
        const email = normEmail(raw);
        if (!email) throw new HttpError(422, "bad_email");
        if (tooMany(`ip:${ip}`, 10, 15 * 60_000) || tooMany(`mail:${email}`, 4, 15 * 60_000)) throw new HttpError(429, "rate_limited");
        if (!mailReady()) throw new HttpError(503, "login_unavailable");
        const c = store.customer(email);
        // Same answer whether or not an account exists, so the form does not reveal who bought here.
        if (c) {
          const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
          codes.set(email, { hash: codeHash(email, code), exp: Date.now() + CODE_TTL, tries: 0 });
          if (codes.size > 5000) for (const [k, v] of codes) if (v.exp < Date.now()) codes.delete(k);
          const m = loginCodeEmail({ code, lang: lang === "en" ? "en" : lang === "he" ? "he" : c.lang, siteUrl: cfg.siteUrl, name: c.name });
          try {
            await sendMail({ to: email, subject: m.subject, html: m.html, idempotencyKey: `login-${email}-${Date.now()}`, metadata: { kind: "login_code" } });
          } catch (e) { console.error("login code mail failed", e.message); throw new HttpError(502, "mail_failed"); }
        }
        return json(res, 200, { ok: true });
      }

      if (path === "verify" && method === "POST") {
        const { email: raw, code } = await body(req);
        const email = normEmail(raw);
        if (tooMany(`vip:${ip}`, 30, 15 * 60_000)) throw new HttpError(429, "rate_limited");
        const entry = codes.get(email);
        if (!entry || entry.exp < Date.now() || entry.tries >= 5) { codes.delete(email); throw new HttpError(401, "code_expired"); }
        entry.tries++;
        if (!same(entry.hash, codeHash(email, String(code || "").replace(/\D/g, "")))) throw new HttpError(401, "bad_code");
        codes.delete(email);
        return json(res, 200, { ok: true }, { "set-cookie": sessionCookie(email) });
      }

      if (path === "logout" && method === "POST") return json(res, 200, { ok: true }, { "set-cookie": cookie("", 0) });

      const c = current(req);
      if (path === "me" && method === "GET") {
        if (!c) return json(res, 200, { signedIn: false });
        const orders = await store.ordersOf(c.email);
        return json(res, 200, { signedIn: true, customer: profile(c), orders: orders.map(view) });
      }
      if (!c) throw new HttpError(401, "login_required");
      if (path === "me" && method === "PUT") {
        try { return json(res, 200, { customer: profile(await store.updateCustomer(c.email, await body(req))) }); }
        catch (e) { if (e instanceof SyntaxError) throw e; throw new HttpError(422, e.message); }
      }
      throw new HttpError(404, "not_found");
    },
  };
  return api;
}
