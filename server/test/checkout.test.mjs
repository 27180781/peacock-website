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

const SECRET = "whsec_" + Buffer.from("peacock-test-secret-0123456789abcdef").toString("base64");
let base, mod;
before(async () => {
  const rp = await listen(fakeRetzef), mp = await listen(fakeMail);
  Object.assign(process.env, {
    RETZEF_API_BASE: `http://127.0.0.1:${rp}`, RETZEF_API_KEY: "iek_test", RETZEF_BUSINESS_ID: "biz-1",
    RETZEF_PAY_LINK_ID: "link-1", RETZEF_PAY_LINK_SLUG: "peacock", RETZEF_WEBHOOK_SECRET: SECRET,
    MAILER_API_BASE: `http://127.0.0.1:${mp}`, MAILER_API_KEY: "mk_test_x", MAIL_FROM: "orders@peacock.example",
    OWNER_EMAIL: "owner@peacock.example", SHIPPING_FEE_AGOROT: "3500", FREE_SHIPPING_OVER_AGOROT: "100000",
  });
  mod = await import("../server.mjs");
  base = `http://127.0.0.1:${await listen(mod.server)}`;
});
after(() => { mod.server.close(); fakeRetzef.close(); fakeMail.close(); });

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
  assert.match(call.body.params.comment, /^PC-[0-9A-F]{8} \| p3\/white\/M\*1;ship=3500;lang=he$/);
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

test("serves the site and the shared catalog", async () => {
  const r = await fetch(base + "/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /PEACOCK/);
  assert.match(await (await fetch(base + "/catalog.js")).text(), /PEACOCK_CATALOG/);
  assert.equal((await fetch(base + "/../server/server.mjs")).status, 200); // falls back to index, never leaks server files
  assert.doesNotMatch(await (await fetch(base + "/%2e%2e/server/server.mjs")).text(), /createServer/);
});
