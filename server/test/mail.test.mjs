// Internal mailbox: inbound from the Cloudflare Email Worker, folders, threads, attachments, replies through the Mailer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

const sent = [];
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const fakeMail = createServer(async (req, res) => {
  let s = ""; for await (const c of req) s += c;
  const b = JSON.parse(s);
  sent.push({ auth: req.headers.authorization, body: b });
  if (b.from.email.startsWith("bad")) { res.writeHead(403, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: "domain_not_verified", message: "הדומיין לא מאומת" } })); }
  res.writeHead(202, { "content-type": "application/json" });
  res.end(JSON.stringify({ test: false, messages: [{ id: "m" + sent.length }] }));
});

let base, mod, cookie, secret;
const A = { "x-requested-with": "peacock-admin" };
before(async () => {
  const mp = await listen(fakeMail);
  Object.assign(process.env, { MAILER_API_BASE: `http://127.0.0.1:${mp}`, MAILER_API_KEY: "mk_live_x", MAIL_FROM: "orders@peacock-style.com",
    ADMIN_PASSWORD: "test-pass-123", DATABASE_URL: process.env.TEST_DATABASE_URL || "", MAIL_INBOUND_SECRET: "inbound-secret-123" });
  if (process.env.TEST_DATABASE_URL) {
    const { default: pg } = await import("pg");
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
    await c.query("DROP TABLE IF EXISTS pk_mail, pk_mail_att"); await c.end();
  }
  mod = await import("../server.mjs");
  base = `http://127.0.0.1:${await listen(mod.server)}`;
  const r = await fetch(base + "/api/admin/login", { method: "POST", headers: { "content-type": "application/json", ...A }, body: JSON.stringify({ password: "test-pass-123" }) });
  cookie = r.headers.get("set-cookie").split(";")[0];
  secret = "inbound-secret-123";
});
after(async () => { await mod.store.close(); mod.server.close(); fakeMail.close(); });

const adm = async (method, path, data) => {
  const r = await fetch(base + "/api/admin/mail/" + path, { method, headers: { "content-type": "application/json", ...A, cookie }, body: data === undefined ? undefined : JSON.stringify(data) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const inbound = (raw, to = "info@peacock-style.com", s = secret) => fetch(base + "/api/mail/inbound", {
  method: "POST", headers: { "content-type": "message/rfc822", "x-mail-secret": s, "x-mail-from": "dana@example.com", "x-mail-to": to }, body: raw });

const B64 = Buffer.from("%PDF-1.4 fake").toString("base64");
const RAW = [
  'From: "דנה כהן" <dana@example.com>', "To: info@peacock-style.com", "Subject: =?UTF-8?B?" + Buffer.from("שאלה על מידות").toString("base64") + "?=",
  "Message-ID: <q1@example.com>", "Date: Fri, 18 Dec 2026 10:00:00 +0200", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b1"', "",
  "--b1", 'Content-Type: multipart/alternative; boundary="b2"', "",
  "--b2", "Content-Type: text/plain; charset=utf-8", "", "שלום, יש מידה 38?", "--b2", "Content-Type: text/html; charset=utf-8", "",
  '<p onclick="x()">שלום, יש <b>מידה 38</b>?</p><script>alert(1)</script><img src="https://track.example/p.gif">', "--b2--",
  "--b1", 'Content-Type: application/pdf; name="size.pdf"', 'Content-Disposition: attachment; filename="size.pdf"', "Content-Transfer-Encoding: base64", "", B64, "--b1--", "",
].join("\r\n");

test("inbound needs the secret", async () => {
  assert.equal((await inbound(RAW, undefined, "wrong")).status, 401);
});

test("stores an incoming message once, cleans its HTML, keeps the attachment", async () => {
  const r = await inbound(RAW);
  assert.equal(r.status, 200);
  const { id, added } = await r.json();
  assert.equal(added, true);
  assert.equal((await (await inbound(RAW)).json()).added, false); // Worker retry: no duplicate

  const l = await adm("GET", "list?folder=inbox");
  assert.equal(l.body.total, 1);
  const m = l.body.items[0];
  assert.equal(m.subject, "שאלה על מידות");
  assert.equal(m.from.name, "דנה כהן");
  assert.equal(m.box, "info@peacock-style.com");
  assert.equal(m.seen, false);
  assert.equal(m.html, undefined); // list has no bodies
  assert.equal(l.body.counts.folders.inbox.unread, 1);
  assert.deepEqual(l.body.counts.boxes.map((b) => b.box), ["info@peacock-style.com"]);

  const v = await adm("GET", "msg/" + id);
  const msg = v.body.thread[0];
  assert.doesNotMatch(msg.html, /<script|onclick/);
  assert.equal(msg.remote, true);
  assert.equal(msg.atts[0].name, "size.pdf");
  const att = await fetch(base + `/api/admin/mail/att/${id}/0`, { headers: { cookie } });
  assert.equal(att.status, 200);
  assert.equal(await att.text(), "%PDF-1.4 fake");
  assert.match(att.headers.get("content-disposition"), /attachment/);
  assert.equal((await fetch(base + `/api/admin/mail/att/${id}/0`)).status, 401); // admin only
  assert.equal((await adm("GET", "list?folder=inbox")).body.counts.folders.inbox.unread, 0); // opened = read
});

test("search, star, archive, spam with block, trash and delete", async () => {
  const id = (await adm("GET", "list?folder=inbox")).body.items[0].id;
  assert.equal((await adm("GET", "list?folder=inbox&q=" + encodeURIComponent("מידה 38"))).body.total, 1);
  assert.equal((await adm("GET", "list?folder=inbox&q=nothing-like-this")).body.total, 0);
  assert.equal((await adm("PATCH", "msg/" + id, { starred: true })).status, 200);
  assert.equal((await adm("GET", "list?folder=starred")).body.total, 1);
  await adm("PATCH", "msg/" + id, { folder: "archive" });
  assert.equal((await adm("GET", "list?folder=inbox")).body.total, 0);
  assert.equal((await adm("GET", "list?folder=archive")).body.total, 1);
  assert.equal((await adm("PATCH", "msg/" + id, { folder: "sent" })).status, 422);
  assert.equal((await adm("DELETE", "msg/" + id)).status, 409);
  await adm("PATCH", "msg/" + id, { folder: "inbox" });

  // a message from a blocked sender lands in spam
  const spamRaw = "From: x@spam.example\r\nTo: sales@peacock-style.com\r\nSubject: win\r\nMessage-ID: <s1@spam.example>\r\n\r\nbuy now";
  const sid = (await (await inbound(spamRaw, "sales@peacock-style.com")).json()).id;
  await adm("PATCH", "msg/" + sid, { folder: "spam", block: true });
  assert.deepEqual((await adm("GET", "status")).body.settings.blocked, ["x@spam.example"]);
  const again = (await (await inbound(spamRaw.replace("s1@", "s2@"), "sales@peacock-style.com")).json()).id;
  assert.equal((await adm("GET", "list?folder=spam")).body.total, 2);
  await adm("PATCH", "msg/" + again, { folder: "trash" });
  assert.equal((await adm("DELETE", "msg/" + again)).status, 200);
  assert.equal((await adm("POST", "empty", { folder: "spam" })).status, 200);
  assert.equal((await adm("GET", "list?folder=spam")).body.total, 0);
});

test("reply goes out through the Mailer from the address it came to, and joins the thread", async () => {
  const id = (await adm("GET", "list?folder=inbox")).body.items[0].id;
  sent.length = 0;
  const r = await adm("POST", "send", { from: "info", to: "dana@example.com", subject: "Re: שאלה על מידות", html: "<p>כן, יש!</p><script>x</script>", replyOf: id });
  assert.equal(r.status, 201);
  const out = sent[0];
  assert.equal(out.auth, "Bearer mk_live_x");
  assert.equal(out.body.from.email, "info@peacock-style.com");
  assert.deepEqual(out.body.to, ["dana@example.com"]);
  assert.equal(out.body.headers["In-Reply-To"], "<q1@example.com>");
  assert.match(out.body.headers.References, /<q1@example.com>/);
  assert.match(out.body.html, /כן, יש!/);
  assert.match(out.body.html, /<blockquote/); // quotes the original
  assert.doesNotMatch(out.body.html, /<script/);
  assert.equal((await adm("GET", "list?folder=sent")).body.total, 1);

  // the customer answers our reply: lands in the same conversation
  const answer = `From: dana@example.com\r\nTo: info@peacock-style.com\r\nSubject: Re: Re: שאלה\r\nMessage-ID: <q2@example.com>\r\nIn-Reply-To: ${out.body.headers["Message-ID"]}\r\nReferences: <q1@example.com> ${out.body.headers["Message-ID"]}\r\n\r\nתודה!`;
  const aid = (await (await inbound(answer)).json()).id;
  const t = (await adm("GET", "msg/" + aid)).body.thread;
  assert.deepEqual(t.map((m) => m.folder), ["inbox", "sent", "inbox"]);
});

test("forward attaches the original files; bad input and Mailer errors are reported", async () => {
  const id = (await adm("GET", "list?folder=inbox&q=" + encodeURIComponent("מידה 38"))).body.items[0].id;
  sent.length = 0;
  assert.equal((await adm("POST", "send", { from: "info", to: "team@example.com", subject: "Fwd", html: "", forwardOf: id })).status, 201);
  assert.equal(sent[0].body.attachments[0].filename, "size.pdf");
  assert.equal(sent[0].body.headers["In-Reply-To"], undefined);
  assert.equal((await adm("POST", "send", { from: "info", to: "not-an-email", subject: "x" })).body.error, "bad_recipients");
  assert.equal((await adm("POST", "send", { from: "a b", to: "a@b.com", subject: "x" })).body.error, "bad_from");
  const e = await adm("POST", "send", { from: "bad", to: "a@b.com", subject: "x", html: "x" });
  assert.equal(e.status, 502);
  assert.equal(e.body.error, "mailer:הדומיין לא מאומת");
});

test("settings: domain, signature, default address; worker code is served to the admin", async () => {
  const s = await adm("PUT", "settings", { domain: "Peacock-Style.com", fromName: "PEACOCK", signature: "צוות פיקוק", defaultFrom: "hello", blocked: ["@junk.example", "nonsense"] });
  assert.equal(s.status, 200);
  assert.equal(s.body.domain, "peacock-style.com");
  assert.deepEqual(s.body.settings.blocked, ["@junk.example"]);
  assert.equal(s.body.settings.defaultFrom, "hello");
  assert.equal(s.body.inboundSecret, "inbound-secret-123");
  assert.equal((await adm("PUT", "settings", { domain: "not a domain" })).body.error, "bad_domain");
  assert.match((await adm("GET", "worker")).body.code, /x-mail-secret/);
  assert.equal((await fetch(base + "/api/admin/mail/status")).status, 401);
});
