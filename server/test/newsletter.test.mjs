// Mailing list: footer sign-up and checkout checkbox, saved locally and sent to a list in the Mailer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const read = async (req) => { let s = ""; for await (const c of req) s += c; return s ? JSON.parse(s) : undefined; };

// Fake Mailer: lists and contacts.
const M = { lists: [{ id: "11111111-1111-1111-1111-111111111111", name: "לקוחות ותיקים" }], contacts: new Map(), calls: [], down: false };
const fakeMailer = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x"), b = await read(req);
  M.calls.push({ method: req.method, path: u.pathname, body: b, auth: req.headers.authorization });
  const send = (st, d) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
  if (M.down) return send(503, { error: { code: "down", message: "לא זמין" } });
  if (u.pathname === "/v1/lists" && req.method === "GET") return send(200, M.lists);
  if (u.pathname === "/v1/lists" && req.method === "POST") { const l = { id: "22222222-2222-2222-2222-22222222222" + M.lists.length, name: b.name }; M.lists.push(l); return send(201, l); }
  if (u.pathname === "/v1/contacts" && req.method === "POST") {
    const prev = M.contacts.get(b.email);
    const c = prev ? { ...prev, name: b.name || prev.name } : { id: "c" + M.contacts.size, email: b.email, name: b.name, status: "active", lists: [] };
    if (!prev || prev.status === "active") c.lists = [...new Set([...c.lists, ...(b.list_ids || [])])];
    M.contacts.set(b.email, c);
    return send(prev ? 200 : 201, { ...c, created: !prev });
  }
  let m = /^\/v1\/contacts\/(.+)$/.exec(u.pathname);
  if (m && req.method === "PATCH") {
    const c = M.contacts.get(decodeURIComponent(m[1]));
    if (!c) return send(404, { error: { code: "not_found", message: "לא נמצא" } });
    if (b.status) c.status = b.status;
    if (b.add_list_ids) c.lists = [...new Set([...c.lists, ...b.add_list_ids])];
    return send(200, c);
  }
  if (u.pathname === "/v1/contacts" && req.method === "GET") {
    const items = [...M.contacts.values()].filter((c) => c.lists.includes(u.searchParams.get("list_id")) && (!u.searchParams.get("status") || c.status === u.searchParams.get("status")));
    return send(200, { total: items.length, items });
  }
  send(404, { error: { code: "not_found", message: "no route" } });
});
const fakeRetzef = createServer(async (req, res) => {
  const b = await read(req);
  res.writeHead(201, { "content-type": "application/json" });
  res.end(JSON.stringify({ session: { session: "s1", amount: Math.round(Number(b.params.amount) * 100), embedUrl: "x" } }));
});

let base, mod, cookie;
const A = { "x-requested-with": "peacock-admin" };
before(async () => {
  const mp = await listen(fakeMailer), rp = await listen(fakeRetzef);
  Object.assign(process.env, { MAILER_API_BASE: `http://127.0.0.1:${mp}`, MAILER_API_KEY: "mk_test_x", MAIL_FROM: "orders@peacock-style.com",
    RETZEF_API_BASE: `http://127.0.0.1:${rp}`, RETZEF_API_KEY: "iek_test", RETZEF_BUSINESS_ID: "biz-1", RETZEF_PAY_LINK_ID: "link-1", RETZEF_PAY_LINK_SLUG: "peacock",
    ADMIN_PASSWORD: "test-pass-123", DATABASE_URL: process.env.TEST_DATABASE_URL || "", CHECKOUT_PER_MINUTE: "100" });
  if (process.env.TEST_DATABASE_URL) {
    const { default: pg } = await import("pg");
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
    await c.query("DROP TABLE IF EXISTS pk_subscribers"); await c.query("DELETE FROM pk_settings WHERE key = 'newsletter'").catch(() => {}); await c.end();
  }
  mod = await import("../server.mjs");
  base = `http://127.0.0.1:${await listen(mod.server)}`;
  const r = await fetch(base + "/api/admin/login", { method: "POST", headers: { "content-type": "application/json", ...A }, body: JSON.stringify({ password: "test-pass-123" }) });
  cookie = r.headers.get("set-cookie").split(";")[0];
});
after(async () => { mod.newsletter.close(); await mod.store.close(); mod.server.close(); fakeMailer.close(); fakeRetzef.close(); });

const signup = (data, ip = "10.0.0.1") => fetch(base + "/api/newsletter", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(data) });
const adm = async (method, path, data) => {
  const r = await fetch(base + "/api/admin/newsletter" + path, { method, headers: { "content-type": "application/json", ...A, cookie }, body: data === undefined ? undefined : JSON.stringify(data) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

test("footer sign-up creates the site list in the Mailer and adds the contact with consent", async () => {
  const r = await signup({ email: "Dana@Example.com ", lang: "en" });
  assert.equal(r.status, 200);
  const list = M.lists.find((l) => l.name === "PEACOCK · אתר");
  assert.ok(list, "list created");
  const c = M.contacts.get("dana@example.com");
  assert.deepEqual(c.lists, [list.id]);
  const post = M.calls.find((x) => x.method === "POST" && x.path === "/v1/contacts");
  assert.equal(post.auth, "Bearer mk_test_x");
  assert.match(post.body.consent_source, /פוטר/);
  assert.equal(post.body.attributes.lang, "en");
  const s = mod.newsletter.subscribers.get("dana@example.com");
  assert.equal(s.synced, true); assert.equal(s.source, "footer"); assert.equal(s.ip, "10.0.0.1");
});

test("bad email is refused, honeypot is silently ignored", async () => {
  assert.equal((await signup({ email: "not-an-email" }, "10.0.0.2")).status, 422);
  assert.equal((await signup({ email: "bot@example.com", website: "http://spam" }, "10.0.0.2")).status, 200);
  assert.equal(mod.newsletter.subscribers.has("bot@example.com"), false);
});

test("sign-ups are rate limited per visitor", async () => {
  let last;
  for (let i = 0; i < 6; i++) last = await signup({ email: `r${i}@example.com` }, "10.0.0.9");
  assert.equal(last.status, 429);
});

test("checkout with the box ticked joins the list; without it does not", async () => {
  const p = mod.store.data.products.find((x) => x.active !== false && mod.store.stockOf(x, x.colors[0], mod.store.sizesOf(x)[0]) > 0);
  const item = { id: p.id, c: p.colors[0], s: mod.store.sizesOf(p)[0], q: 1 };
  const co = (email, newsletter) => fetch(base + "/api/checkout", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [item], customer: { name: "יוסי כהן", email, phone: "0501234567", address: "הרצל 1", city: "תל אביב - יפו" }, lang: "he", newsletter }) });
  assert.equal((await co("buyer1@example.com", true)).status, 201);
  assert.equal((await co("buyer2@example.com", false)).status, 201);
  await new Promise((r) => setTimeout(r, 200));
  const s = mod.newsletter.subscribers.get("buyer1@example.com");
  assert.equal(s?.source, "checkout"); assert.equal(s.name, "יוסי כהן"); assert.equal(s.synced, true);
  assert.equal(mod.newsletter.subscribers.has("buyer2@example.com"), false);
  assert.match(M.calls.filter((x) => x.path === "/v1/contacts" && x.method === "POST").pop().body.consent_source, /קופה/);
});

test("Mailer down: sign-up is kept and sent later", async () => {
  M.down = true;
  assert.equal((await signup({ email: "later@example.com" }, "10.0.0.3")).status, 200);
  assert.equal(mod.newsletter.subscribers.get("later@example.com").synced, false);
  M.down = false;
  const r = await adm("POST", "/sync");
  assert.equal(r.status, 200); assert.equal(r.body.synced, 1);
  assert.ok(M.contacts.get("later@example.com"));
});

test("someone who unsubscribed and signs up again is made active", async () => {
  M.contacts.get("dana@example.com").status = "unsubscribed";
  await signup({ email: "dana@example.com" }, "10.0.0.4");
  assert.equal(M.contacts.get("dana@example.com").status, "active");
});

test("admin sees the list, unsubscribes from the Mailer show, and removal unsubscribes there", async () => {
  M.contacts.get("buyer1@example.com").status = "unsubscribed";
  let r = await adm("GET", "");
  assert.equal(r.status, 200);
  assert.equal(r.body.ready, true);
  assert.equal(r.body.listName, "PEACOCK · אתר");
  assert.equal(r.body.items.find((x) => x.email === "buyer1@example.com").status, "unsubscribed");
  assert.ok(r.body.lists.length >= 2);
  r = await adm("DELETE", "/subscribers/" + encodeURIComponent("later@example.com"));
  assert.equal(r.status, 200); assert.equal(r.body.status, "unsubscribed");
  assert.equal(M.contacts.get("later@example.com").status, "unsubscribed");
});

test("choosing another list resends active subscribers to it", async () => {
  const other = M.lists[0].id;
  const r = await adm("PUT", "/list", { listId: other });
  assert.equal(r.status, 200); assert.equal(r.body.listId, other);
  assert.ok(M.contacts.get("dana@example.com").lists.includes(other));
  assert.equal((await adm("PUT", "/list", { listId: "nope" })).status, 404);
});

test("admin API needs a login", async () => {
  const r = await fetch(base + "/api/admin/newsletter");
  assert.equal(r.status, 401);
});
