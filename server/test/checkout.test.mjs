// End-to-end test of the checkout API against local fakes of the payment engine and the mailer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";

const calls = { retzef: [], mail: [] };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const body = async (req) => { let s = ""; for await (const c of req) s += c; return s; };

const fakeRetzef = createServer(async (req, res) => {
  if (req.method === "GET" && req.url.startsWith("/v1/documents/")) {
    calls.retzef.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ id: 77, lines: [{ description: "רכישה באתר PEACOCK – קופון WELCOME10 (הנחה ₪52.50)", quantity: 1, unitPrice: 47250 }] }));
  }
  const b = JSON.parse(await body(req) || "{}");
  calls.retzef.push({ url: req.url, auth: req.headers.authorization, body: b });
  const amount = Math.round(Number(b.params.amount) * 100);
  res.writeHead(201, { "content-type": "application/json" });
  res.end(JSON.stringify({ session: { session: "sess_test", amount, signed: true, embedUrl: "https://retsef.co.il/embed/pay/peacock?session=sess_test" } }));
});
let mailDown = false;
const fakeMail = createServer(async (req, res) => {
  if (mailDown) { res.writeHead(503); return res.end("{}"); }
  calls.mail.push({ auth: req.headers.authorization, idem: req.headers["idempotency-key"], body: JSON.parse(await body(req)) });
  res.writeHead(202, { "content-type": "application/json" });
  res.end(JSON.stringify({ test: true, messages: [{ id: "m1" }] }));
});

// data.gov.il streets and Google Places, faked
const fakePlaces = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  res.writeHead(200, { "content-type": "application/json" });
  if (u.pathname === "/api/3/action/datastore_search") {
    calls.places = (calls.places || 0) + 1;
    const city = JSON.parse(u.searchParams.get("filters"))["שם_ישוב"];
    return res.end(JSON.stringify({ result: { records: city === "בני ברק" ? ["רבי עקיבא", "ז'בוטינסקי", "רבי מאיר", "בני ברק"].map((x) => ({ "שם_רחוב": x })) : [] } }));
  }
  if (u.pathname === "/v1/places:autocomplete") {
    const b = JSON.parse(await body(req));
    calls.google = { key: req.headers["x-goog-api-key"], body: b };
    return res.end(JSON.stringify({ suggestions: [{ placePrediction: { placeId: "ChIJabcdefghij123", structuredFormat: { mainText: { text: "רבי עקיבא 12" }, secondaryText: { text: "בני ברק, ישראל" } } } }] }));
  }
  if (u.pathname === "/v1/places/ChIJabcdefghij123") return res.end(JSON.stringify({ addressComponents: [
    { longText: "12", types: ["street_number"] }, { longText: "רבי עקיבא", types: ["route"] }, { longText: "בני ברק", types: ["locality", "political"] }] }));
  res.end("{}");
});

const SECRET = "whsec_" + Buffer.from("peacock-test-secret-0123456789abcdef").toString("base64");
let base, mod;
before(async () => {
  const rp = await listen(fakeRetzef), mp = await listen(fakeMail), pp = await listen(fakePlaces);
  Object.assign(process.env, {
    RETZEF_API_BASE: `http://127.0.0.1:${rp}`, RETZEF_API_KEY: "iek_test", RETZEF_BUSINESS_ID: "biz-1",
    RETZEF_PAY_LINK_ID: "link-1", RETZEF_PAY_LINK_SLUG: "peacock", RETZEF_WEBHOOK_SECRET: SECRET,
    MAILER_API_BASE: `http://127.0.0.1:${mp}`, MAILER_API_KEY: "mk_test_x", MAIL_FROM: "orders@peacock.example",
    DATABASE_URL: process.env.TEST_DATABASE_URL || "", ADMIN_PASSWORD: "test-pass-123",
    CHECKOUT_PER_MINUTE: "100", DATA_GOV_API_BASE: `http://127.0.0.1:${pp}`, GOOGLE_PLACES_API_BASE: `http://127.0.0.1:${pp}`,
    OWNER_EMAIL: "owner@peacock.example", SHIPPING_FEE_AGOROT: "3500", FREE_SHIPPING_OVER_AGOROT: "100000",
  });
  if (process.env.TEST_DATABASE_URL) { // start from an empty database
    const { default: pg } = await import("pg");
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
    await c.query("DROP TABLE IF EXISTS pk_settings, pk_products, pk_orders, pk_uploads, pk_customers"); await c.end();
  }
  mod = await import("../server.mjs");
  // The skirts-only pack hides the sample products these tests buy; show them again, as admin would.
  for (const p of mod.store.data.products.filter((p) => p.active === false)) await mod.store.replaceProduct({ ...p, active: true }, p.id);
  base = `http://127.0.0.1:${await listen(mod.server)}`;
});
after(async () => { await mod.store.close(); mod.server.close(); fakeRetzef.close(); fakeMail.close(); fakePlaces.close(); });

const post = (path, data, headers = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof data === "string" ? data : JSON.stringify(data) });
const customer = { name: "ישראל ישראלי", email: "buyer@example.com", phone: "050-1234567", address: "הרצל 1", city: "תל אביב" };

test("prices the order on the server, adds shipping under the threshold, and locks the amount", async () => {
  const r = await post("/api/checkout", { items: [{ id: "p3", c: "white", s: "M", q: 1 }], customer, lang: "he", total: 1 });
  assert.equal(r.status, 201);
  const d = await r.json();
  assert.equal(d.total, 49000 + 3500);
  assert.equal(d.session, "sess_test");
  const call = calls.retzef.at(-1);
  assert.equal(call.url, "/v1/businesses/biz-1/payments/links/link-1/embed-sessions");
  assert.equal(call.auth, "Bearer iek_test");
  assert.equal(call.body.params.amount, "525");
  assert.ok(call.body.lock.includes("amount") && call.body.lock.includes("comment"));
  assert.match(call.body.params.comment, /^PC-[0-9A-F]{8} \| p3\/white\/M\*1;ship=3500;m=all\.home;lang=he$/);
});

test("free shipping over the threshold", async () => {
  const d = await (await post("/api/checkout", { items: [{ id: "p1", c: "teal", s: "L", q: 1 }], customer, lang: "en" })).json();
  assert.equal(d.total, 289000);
});

test("rejects tampered items and bad customer details", async () => {
  assert.equal((await post("/api/checkout", { items: [{ id: "p1", c: "pink", s: "L", q: 1 }], customer })).status, 422);
  assert.equal((await post("/api/checkout", { items: [{ id: "p1", c: "teal", s: "L", q: 0 }], customer })).status, 422);
  assert.equal((await post("/api/checkout", { items: [{ id: "nope", c: "teal", s: "L", q: 1 }], customer })).status, 422);
  assert.equal((await post("/api/checkout", { items: [{ id: "p1", c: "teal", s: "L", q: 1 }], customer: { ...customer, email: "x" } })).status, 422);
});

function signed(evt, secret = SECRET) {
  const raw = JSON.stringify(evt), id = evt.eventId, ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${ts}.${raw}`).digest("base64");
  return [raw, { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}` }];
}
const paidEvent = (comment, amount, id = "msg_" + "a".repeat(32)) => ({
  type: "payment_page.paid", eventId: id, timestamp: new Date().toISOString(),
  data: {
    payment: { transactionId: "910001", provider: "nedarim", amount, currency: "ILS", installments: 1, method: "card", cardLast4: "4990", cardBrand: "ויזה", approvalNumber: "0012345" },
    payer: { name: customer.name, email: customer.email, phone: "0501234567" },
    document: { id: 1, docType: 320, docTypeName: "חשבונית מס / קבלה", docNumber: 50017, amountTotal: amount, shareUrl: "https://retsef.co.il/s/abc" },
    embed: { ref: comment.slice(0, 11), signed: true, source: "api", params: { comment, email: customer.email, name: customer.name, address: "הרצל 1", city: "תל אביב", phone: "0501234567" } },
  },
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("signed webhook sends customer and owner emails once, with items and the invoice link", async () => {
  calls.mail.length = 0;
  const comment = "PC-0A1B2C3D | p1/teal/L*1,p6/gold/one*2;ship=0;lang=en";
  const [raw, h] = signed(paidEvent(comment, 289000 + 84000));
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200);
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200); // duplicate delivery
  assert.equal(calls.mail.length, 2);
  const [cust, owner] = calls.mail;
  assert.equal(cust.body.to, customer.email);
  assert.equal(cust.auth, "Bearer mk_test_x");
  assert.equal(cust.idem, "msg_" + "a".repeat(32) + "-customer");
  assert.match(cust.body.subject, /PC-0A1B2C3D is confirmed/);
  assert.match(cust.body.html, /Double-breasted wool coat/);
  assert.match(cust.body.html, /Antique gold · Size One size/);
  assert.match(cust.body.html, /https:\/\/retsef\.co\.il\/s\/abc/);
  assert.equal(owner.body.to, "owner@peacock.example");
  assert.doesNotMatch(owner.body.subject, /לבדיקה/);
  assert.match(owner.body.html, /הרצל 1, תל אביב/);
});

test("owner is warned when the paid amount does not match the order", async () => {
  calls.mail.length = 0;
  const [raw, h] = signed(paidEvent("PC-11111111 | p3/sky/S*1;ship=3500;lang=he", 100, "msg_" + "b".repeat(32)));
  await post("/api/webhooks/retzef", raw, h); await wait(200);
  const owner = calls.mail.find((m) => m.body.to === "owner@peacock.example");
  assert.match(owner.body.subject, /\[לבדיקה\]/);
  const cust = calls.mail.find((m) => m.body.to === customer.email);
  assert.match(cust.body.subject, /אושרה/);
});

test("answers 500 when the mailer is down so the engine retries, then succeeds on retry", async () => {
  calls.mail.length = 0; mailDown = true;
  const [raw, h] = signed(paidEvent("PC-44444444 | p3/sky/S*1;ship=3500;lang=he", 52500, "msg_" + "e".repeat(32)));
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 500);
  mailDown = false;
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200);
  assert.equal(calls.mail.length, 2);
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200);
  assert.equal(calls.mail.length, 2);
});

test("a Retzef coupon read from the issued document makes a discounted payment consistent", async () => {
  calls.mail.length = 0;
  const evt = paidEvent("PC-55555555 | p3/sky/S*1;ship=3500;lang=en", 47250, "msg_" + "f".repeat(32));
  evt.data.document.id = 77;
  const [raw, h] = signed(evt);
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200);
  assert.equal(calls.retzef.at(-1).url, "/v1/documents/77");
  const owner = calls.mail.find((m) => m.body.to === "owner@peacock.example");
  assert.doesNotMatch(owner.body.subject, /לבדיקה/);
  const cust = calls.mail.find((m) => m.body.to === customer.email);
  assert.match(cust.body.html, /Coupon WELCOME10/);
  assert.match(cust.body.html, /₪472\.5/);
});

test("rejects webhooks with a bad signature or an old timestamp", async () => {
  const [raw, h] = signed(paidEvent("PC-22222222 | p3/sky/S*1;ship=0;lang=he", 49000, "msg_" + "c".repeat(32)), "whsec_" + Buffer.from("another-secret-another-secret!!").toString("base64"));
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 401);
  const [raw2, h2] = signed(paidEvent("PC-33333333 | p3/sky/S*1;ship=0;lang=he", 49000, "msg_" + "d".repeat(32)));
  h2["webhook-timestamp"] = String(Math.floor(Date.now() / 1000) - 600);
  assert.equal((await post("/api/webhooks/retzef", raw2, h2)).status, 401);
});

test("the page loads without other sites, and its catalog is never cached", async () => {
  const r = await fetch(base + "/api/catalog");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.ok((await r.json()).products.length > 0);
  assert.equal((await fetch(base + "/catalog.js")).headers.get("cache-control"), "no-store");
  const html = await (await fetch(base + "/")).text();
  assert.doesNotMatch(html, /<link[^>]+(stylesheet|preload)[^>]+https?:/);
  assert.doesNotMatch(html, /<script[^>]+src=/);
});

test("serves the site and the shared catalog", async () => {
  const r = await fetch(base + "/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /PEACOCK/);
  assert.match(await (await fetch(base + "/catalog.js")).text(), /PEACOCK_CATALOG/);
  assert.equal((await fetch(base + "/../server/server.mjs")).status, 200); // falls back to index, never leaks server files
  assert.doesNotMatch(await (await fetch(base + "/%2e%2e/server/server.mjs")).text(), /createServer/);
});

// ---------- admin and stock ----------
const A = { "x-requested-with": "peacock-admin" };
async function login() {
  const r = await post("/api/admin/login", { password: "test-pass-123" }, A);
  assert.equal(r.status, 200);
  return r.headers.get("set-cookie").split(";")[0];
}
const adm = (method, path, cookie, data) => fetch(base + "/api/admin/" + path, {
  method, headers: { "content-type": "application/json", ...A, cookie }, body: data === undefined ? undefined : JSON.stringify(data) });

test("admin requires a password, the admin header and a valid session", async () => {
  assert.equal((await post("/api/admin/login", { password: "wrong" }, A)).status, 401);
  assert.equal((await post("/api/admin/login", { password: "test-pass-123" })).status, 403);
  assert.equal((await fetch(base + "/api/admin/data")).status, 401);
  assert.equal((await adm("GET", "data", "pk_admin=9999999999.forged")).status, 401);
  const cookie = await login();
  const r = await adm("GET", "data", cookie);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.persistent, !!process.env.TEST_DATABASE_URL);
  assert.ok(d.products.length >= 12);
});

test("admin edits flow to the public catalog and checkout, and stock blocks overselling", async () => {
  const cookie = await login();
  const d = await (await adm("GET", "data", cookie)).json();
  const p3 = d.products.find((p) => p.id === "p3");
  const edited = { ...p3, price: 50000, trackStock: true, stock: { ...p3.stock, "white|M": 1, "sky|S": 5 }, name: { en: "Oxford Shirt", he: "חולצת אוקספורד" } };
  const r = await adm("PUT", "products/p3", cookie, edited);
  assert.equal(r.status, 200, await r.clone().text());
  const cat = await (await fetch(base + "/catalog.js")).text();
  const C = JSON.parse(cat.replace(/^window\.PEACOCK_CATALOG=/, "").replace(/;$/, ""));
  const pub = C.products.find((p) => p.id === "p3");
  assert.equal(pub.price, 50000);
  assert.ok(pub.oos.includes("white|L"));
  assert.ok(!pub.oos.includes("white|M"));
  assert.equal(pub.stock, undefined);
  // two of a size with one left is refused; one is fine
  assert.equal((await post("/api/checkout", { items: [{ id: "p3", c: "white", s: "M", q: 2 }], customer })).status, 409);
  assert.equal((await post("/api/checkout", { items: [{ id: "p3", c: "white", s: "L", q: 1 }], customer })).status, 409);
  const ok = await post("/api/checkout", { items: [{ id: "p3", c: "white", s: "M", q: 1 }], customer });
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).total, 50000 + 3500);
  // bad input is refused
  assert.equal((await adm("PUT", "products/p3", cookie, { ...edited, price: -5 })).status, 422);
  assert.equal((await adm("PUT", "products/p3", cookie, { ...edited, colors: ["nope"] })).status, 422);
});

test("a paid order is recorded once and takes the items out of stock", async () => {
  const cookie = await login();
  const id = "msg_" + "g".repeat(32);
  const [raw, h] = signed(paidEvent("PC-66666666 | p3/sky/S*2;ship=0;lang=he", 100000, id));
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200);
  const [raw2, h2] = signed(paidEvent("PC-66666666 | p3/sky/S*2;ship=0;lang=he", 100000, id));
  await post("/api/webhooks/retzef", raw2, h2);
  const d = await (await adm("GET", "data", cookie)).json();
  assert.equal(d.products.find((p) => p.id === "p3").stock["sky|S"], 3);
  const orders = d.orders.filter((o) => o.ref === "PC-66666666");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].customer.email, customer.email);
  const s = await adm("PATCH", "orders/PC-66666666", cookie, { status: "shipped" });
  assert.equal((await s.json()).status, "shipped");
});

test("hidden products disappear from the site and cannot be bought; colors in use cannot be removed", async () => {
  const cookie = await login();
  const d = await (await adm("GET", "data", cookie)).json();
  const p1 = d.products.find((p) => p.id === "p1");
  assert.equal((await adm("PUT", "products/p1", cookie, { ...p1, active: false })).status, 200);
  const cat = await (await fetch(base + "/catalog.js")).text();
  assert.ok(!cat.includes('"id":"p1"'));
  assert.equal((await post("/api/checkout", { items: [{ id: "p1", c: p1.colors[0], s: "M", q: 1 }], customer })).status, 422);
  const colors = { ...d.colors }; delete colors[p1.colors[0]];
  assert.equal((await adm("PUT", "colors", cookie, { colors })).status, 422);
  const created = await adm("POST", "products", cookie, { id: "p99", name: { en: "Test", he: "בדיקה" }, type: "scarf", price: 12000, colors: ["gold"] });
  assert.equal(created.status, 201, await created.clone().text());
  assert.equal((await adm("POST", "products", cookie, { id: "p99", name: { en: "T", he: "ב" }, type: "scarf", price: 12000, colors: ["gold"] })).status, 422);
  assert.equal((await adm("DELETE", "products/p99", cookie)).status, 200);
});

test("a color/size the product is not made in is hidden on the site and refused at checkout", async () => {
  const cookie = await login();
  const d = await (await adm("GET", "data", cookie)).json();
  const p4 = d.products.find((p) => p.id === "p4");
  const c = p4.colors[0];
  const r = await adm("PUT", "products/p4", cookie, { ...p4, na: [`${c}|XXL`, "bogus|X"] });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).na, [`${c}|XXL`]);
  const cat = await (await fetch(base + "/catalog.js")).text();
  const pub = JSON.parse(cat.replace(/^window\.PEACOCK_CATALOG=/, "").replace(/;$/, "")).products.find((p) => p.id === "p4");
  assert.deepEqual(pub.na, [`${c}|XXL`]);
  assert.ok(!pub.oos.includes(`${c}|XXL`));
  assert.equal((await post("/api/checkout", { items: [{ id: "p4", c, s: "XXL", q: 1 }], customer })).status, 422);
  assert.equal((await post("/api/checkout", { items: [{ id: "p4", c, s: "XL", q: 1 }], customer })).status, 201);
});

test("image upload accepts only images and serves them back", async () => {
  const cookie = await login();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const bad = await fetch(base + "/api/admin/upload", { method: "POST", headers: { ...A, cookie, "content-type": "text/html" }, body: "<script>" });
  assert.equal(bad.status, 415);
  const r = await fetch(base + "/api/admin/upload", { method: "POST", headers: { ...A, cookie, "content-type": "image/png" }, body: png });
  assert.equal(r.status, 201);
  const { url } = await r.json();
  const g = await fetch(base + url);
  assert.equal(g.headers.get("content-type"), "image/png");
  assert.equal(Buffer.compare(Buffer.from(await g.arrayBuffer()), png), 0);
  assert.equal((await fetch(base + "/uploads/..%2Fstore.json")).status, 404);
});

test("everything survives a restart: a second store on the same database sees the changes", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { createStore } = await import("../store.mjs");
  const s2 = await createStore({ databaseUrl: process.env.TEST_DATABASE_URL, seedFile: new URL("../../site/catalog.js", import.meta.url).pathname });
  try {
    const p3 = s2.product("p3");
    assert.equal(p3.price, 50000);
    assert.equal(p3.stock["sky|S"], 3);
    assert.equal(s2.product("p1").active, false);
    assert.equal(s2.data.orders.find((o) => o.ref === "PC-66666666").status, "shipped");
    const up = s2.data.products.length && await s2.getUpload("missing.png");
    assert.equal(up, null);
  } finally { await s2.close(); }
});

// ---------- personal area ----------
const AH = { "x-requested-with": "peacock" };
const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];

test("the first paid order opens a personal account and the confirmation links straight into it", async () => {
  calls.mail.length = 0;
  const [raw, h] = signed(paidEvent("PC-5A5A5A5A | p1/teal/L*1;ship=0;lang=en", 289000, "msg_" + "k".repeat(32)));
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200);
  const cust = calls.mail.find((m) => m.body.to === customer.email);
  const link = /href="([^"]*\/account\/login\?t=[^"]+)"/.exec(cust.body.html)?.[1];
  assert.ok(link, "account link in the customer email");
  assert.doesNotMatch(calls.mail.find((m) => m.body.to === "owner@peacock.example").body.html, /account\/login/);
  const r = await fetch(base + new URL(link.replace(/&amp;/g, "&")).pathname + new URL(link.replace(/&amp;/g, "&")).search, { redirect: "manual" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/#account");
  const me = await (await fetch(base + "/api/account/me", { headers: { cookie: cookieOf(r) } })).json();
  assert.equal(me.signedIn, true);
  assert.equal(me.customer.email, customer.email);
  assert.equal(me.customer.city, "תל אביב");
  const o = me.orders.find((x) => x.ref === "PC-5A5A5A5A");
  assert.ok(o);
  assert.equal(o.status, "new");
  assert.equal(o.invoice.url, "https://retsef.co.il/s/abc");
  assert.equal(o.lines[0].name.en, "Double-breasted wool coat");
  assert.equal(o.lines[0].c, "teal");
  assert.equal(o.flags, undefined);
  // a forged or expired link does not sign in
  const bad = await fetch(base + "/account/login?t=" + encodeURIComponent(Buffer.from("other@example.com").toString("base64url") + ".9999999999.x"), { redirect: "manual" });
  assert.equal(bad.headers.get("location"), "/#account-expired");
  assert.equal(bad.headers.get("set-cookie"), null);
});

test("sign in with a one-time code sent by email; wrong codes and unknown emails get nowhere", async () => {
  assert.equal((await post("/api/account/code", { email: customer.email })).status, 403); // needs the site's header
  calls.mail.length = 0;
  assert.equal((await post("/api/account/code", { email: "nobody@example.com", lang: "en" }, AH)).status, 200);
  assert.equal(calls.mail.length, 0); // same answer, but no email for an unknown address
  assert.equal((await post("/api/account/code", { email: "Buyer@Example.com ", lang: "he" }, AH)).status, 200);
  assert.equal(calls.mail.length, 1);
  const code = /letter-spacing:10px[^>]*>(\d{6})</.exec(calls.mail[0].body.html)[1];
  assert.match(calls.mail[0].body.subject, new RegExp(code));
  const wrong = code === "000000" ? "111111" : "000000";
  assert.equal((await post("/api/account/verify", { email: customer.email, code: wrong }, AH)).status, 401);
  const ok = await post("/api/account/verify", { email: customer.email, code }, AH);
  assert.equal(ok.status, 200);
  const jar = cookieOf(ok);
  assert.match(ok.headers.get("set-cookie"), /HttpOnly/);
  assert.equal((await post("/api/account/verify", { email: customer.email, code }, AH)).status, 401); // one use only
  // update details
  const put = await fetch(base + "/api/account/me", { method: "PUT", headers: { ...AH, "content-type": "application/json", cookie: jar },
    body: JSON.stringify({ name: "ישראל ישראלי", phone: "052-7654321", address: "יפו 5", city: "ירושלים", email: "hijack@example.com" }) });
  assert.equal(put.status, 200);
  const c = (await put.json()).customer;
  assert.equal(c.city, "ירושלים"); assert.equal(c.email, customer.email);
  // signed out / no cookie
  assert.equal((await (await fetch(base + "/api/account/me")).json()).signedIn, false);
  assert.equal((await fetch(base + "/api/account/me", { method: "PUT", headers: { ...AH, "content-type": "application/json" }, body: "{}" })).status, 401);
  const forged = jar.replace(/\.[^.]+$/, ".AAAA");
  assert.equal((await (await fetch(base + "/api/account/me", { headers: { cookie: forged } })).json()).signedIn, false);
});

test("five wrong codes burn the code", async () => {
  calls.mail.length = 0;
  await post("/api/account/code", { email: customer.email }, AH);
  const code = /letter-spacing:10px[^>]*>(\d{6})</.exec(calls.mail[0].body.html)[1];
  const wrong = code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) await post("/api/account/verify", { email: customer.email, code: wrong }, AH);
  assert.equal((await post("/api/account/verify", { email: customer.email, code }, AH)).status, 401);
});

test("shipping zones and promotions set in admin price the quote, the checkout and the paid order", async () => {
  const cookie = await login();
  const d = await (await adm("GET", "data", cookie)).json();
  const shop = structuredClone(d.shop);
  shop.shipping.zones = [
    { id: "center", name: { he: "מרכז", en: "Center" }, cities: ["בני ברק"], districts: [], active: true,
      methods: [{ id: "home", name: { he: "עד הבית", en: "Home" }, price: 2900, daysMin: 1, daysMax: 2, freeOver: null }] },
    { id: "all", name: { he: "שאר הארץ", en: "Rest" }, isDefault: true, active: true,
      methods: [{ id: "home", name: { he: "עד הבית", en: "Home" }, price: 3900, daysMin: 2, daysMax: 4, freeOver: null }] },
    { id: "eilat", name: { he: "אילת", en: "Eilat" }, cities: ["אילת"], active: false, methods: [] },
  ];
  shop.promos = [{ id: "ten", type: "percent", name: { he: "10% הנחה", en: "10% off" }, value: 10, scope: "all" }];
  assert.equal((await adm("PUT", "shop", cookie, { ...shop, promos: [{ id: "x", type: "percent", name: { he: "x" }, value: 0 }] })).status, 422);
  const saved = await adm("PUT", "shop", cookie, shop);
  assert.equal(saved.status, 200, await saved.clone().text());
  const test = await (await adm("POST", "shop/test", cookie, { shop, city: "אילת", amount: 50000 })).json();
  assert.equal(test.deliverable, false);

  const items = [{ id: "p3", c: "sky", s: "S", q: 1 }]; // ₪500 since the admin test
  const q = await (await post("/api/quote", { items, city: "בני ברק" })).json();
  assert.deepEqual([q.subtotal, q.discount, q.shipping, q.total, q.method], [50000, 5000, 2900, 47900, "center.home"]);
  assert.equal((await (await fetch(base + "/api/config")).json()).promos[0].id, "ten");

  assert.equal((await post("/api/checkout", { items, customer: { ...customer, city: "אילת" }, method: "eilat.home" })).status, 422);
  const r = await post("/api/checkout", { items, customer: { ...customer, city: "בני ברק" }, method: "center.home", lang: "he" });
  assert.equal(r.status, 201);
  const call = calls.retzef.at(-1);
  assert.equal(call.body.params.amount, "479");
  assert.match(call.body.params.comment, /;ship=2900;disc=5000;m=center\.home;pr=ten;lang=he$/);
  assert.equal((await post("/api/checkout", { items, customer: { ...customer, city: "חיפה" }, method: "center.home" })).status, 409);

  calls.mail.length = 0;
  const [raw, h] = signed(paidEvent(call.body.params.comment, 47900, "msg_" + "z".repeat(32)));
  assert.equal((await post("/api/webhooks/retzef", raw, h)).status, 200);
  const o = (await (await adm("GET", "data", cookie)).json()).orders.find((x) => x.eventId === "msg_" + "z".repeat(32));
  assert.equal(o.consistent, true);
  assert.equal(o.discount, 5000);
  assert.equal(o.shipMethod.key, "center.home");
  assert.match(calls.mail[0].body.html, /הנחת מבצע \(10% הנחה\)/);
  assert.match(calls.mail[0].body.html, /משלוח · עד הבית/);
});

test("address suggestions: official cities and streets, Google through the server, nothing when switched off", async () => {
  const get = async (u) => (await fetch(base + u)).json();
  const enc = encodeURIComponent;
  assert.equal((await get(`/api/address/cities?q=${enc("בני ב")}`))[0].he, "בני ברק");
  assert.deepEqual(await get(`/api/address/streets?city=${enc("בני ברק")}&q=${enc("רבי")}`), ["רבי מאיר", "רבי עקיבא"]);
  await get(`/api/address/streets?city=${enc("בני ברק")}&q=${enc("ז")}`);
  assert.equal(calls.places, 1); // streets of a city are fetched once
  assert.deepEqual(await get(`/api/address/suggest?q=${enc("רבי עקיבא")}`), []); // Google is off

  const cookie = await login();
  const shop = (await (await adm("GET", "data", cookie)).json()).shop;
  assert.equal((await adm("PUT", "shop", cookie, { ...shop, address: { provider: "google", googleKey: "" } })).status, 422);
  assert.equal((await adm("PUT", "shop", cookie, { ...shop, address: { provider: "google", googleKey: "AIzaTestKey_0123456789abcdef" } })).status, 200);
  assert.equal((await (await fetch(base + "/api/config")).json()).address.googleKey, undefined); // never sent to the browser
  const sug = await get(`/api/address/suggest?q=${enc("רבי עקיבא 12")}&session=s1`);
  assert.equal(sug[0].main, "רבי עקיבא 12");
  assert.equal(calls.google.key, "AIzaTestKey_0123456789abcdef");
  assert.deepEqual(calls.google.body.includedRegionCodes, ["il"]);
  const place = await get(`/api/address/place?id=ChIJabcdefghij123&session=s1`);
  assert.deepEqual([place.street, place.number, place.city], ["רבי עקיבא", "12", "בני ברק"]);

  await adm("PUT", "shop", cookie, { ...shop, address: { provider: "off", googleKey: "" } });
  assert.deepEqual(await get(`/api/address/cities?q=${enc("בני")}`), []);
});
