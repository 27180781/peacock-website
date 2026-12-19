// Internal mailbox for the admin: every email sent to any address in the shop's domain lands here.
// Incoming: Cloudflare Email Routing (catch-all rule) hands each message to a small Email Worker
// (cloudflare/email-worker.js), which posts the raw message to /api/mail/inbound with a shared secret.
// Outgoing (new, reply, forward): through the Mailer (mail.retsef.co.il), from any address in the domain,
// with In-Reply-To/References so replies stay in the same conversation for the recipient.
// Messages live in PostgreSQL (pk_mail + pk_mail_att for attachments), or in memory without DATABASE_URL.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import PostalMime from "postal-mime";
import { readFile } from "node:fs/promises";

export const FOLDERS = ["inbox", "archive", "sent", "spam", "trash"];
const PAGE = 50;
const TRASH_DAYS = 30;
const MAX_INBOUND = 30 * 1024 * 1024;   // Cloudflare Email Routing accepts up to 25 MB
const MAX_SEND = 14 * 1024 * 1024;      // JSON with base64 attachments (the Mailer takes up to 10 MB of files)
const INLINE_MAX = 3 * 1024 * 1024;     // inline (cid:) images embedded into the message view

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pk_mail (id text PRIMARY KEY, folder text NOT NULL, at timestamptz NOT NULL, box text NOT NULL,
  thread text NOT NULL, message_id text, seen boolean NOT NULL DEFAULT false, starred boolean NOT NULL DEFAULT false,
  search text NOT NULL DEFAULT '', data jsonb NOT NULL, moved_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS pk_mail_folder_at ON pk_mail (folder, at DESC);
CREATE INDEX IF NOT EXISTS pk_mail_thread ON pk_mail (thread);
CREATE INDEX IF NOT EXISTS pk_mail_msgid ON pk_mail (message_id);
CREATE TABLE IF NOT EXISTS pk_mail_att (mail_id text NOT NULL, idx int NOT NULL, data bytea NOT NULL, PRIMARY KEY (mail_id, idx));
`;

const lc = (s) => String(s || "").trim().toLowerCase();
const addr = (a) => ({ address: lc(a?.address).slice(0, 200), name: String(a?.name || "").slice(0, 200) });
const addrs = (l) => (Array.isArray(l) ? l : l ? [l] : []).flatMap((a) => (a?.group ? a.group : [a])).filter((a) => a?.address).map(addr).slice(0, 100);
const ids = (s) => String(s || "").match(/<[^<>\s]+>/g) || [];
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/;
const LOCAL_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const domainOf = (e) => lc(String(e || "").split("@")[1]);

// Plain text from HTML, for the list snippet and search.
export function htmlToText(html) {
  return String(html || "")
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
}
// Message HTML is shown in a sandboxed iframe with a strict CSP (no scripts, remote images only on request);
// stripping scripts and handlers here is a second layer.
export function cleanHtml(html) {
  return String(html || "")
    .replace(/<(script|iframe|object|embed|frame|frameset|applet|meta|base|link)\b[\s\S]*?(<\/\1>|>)/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src|action)\s*=\s*(["']?)\s*(javascript|vbscript):[^"'\s>]*\2/gi, '$1="#"')
    .replace(/<form\b/gi, "<div").replace(/<\/form>/gi, "</div>");
}

export async function createMailbox({ store, cfg, json, HttpError }) {
  const db = store.db;
  if (db) await db.query(SCHEMA);
  const mem = { mail: new Map(), att: new Map() };
  let settings = { domain: "", defaultFrom: "info", fromName: "", signature: "", blocked: [] };
  if (db) settings = { ...settings, ...((await db.query("SELECT value FROM pk_settings WHERE key = 'mail'")).rows[0]?.value || {}) };
  const domain = () => settings.domain || lc(cfg.mailDomain) || domainOf(cfg.mailFrom);
  const inboundSecret = cfg.mailInboundSecret || await store.secret("mail_inbound_secret");
  const sendReady = () => !!cfg.mailerKey && !!domain();
  let lastInbound = null;

  // ---------- storage ----------
  const searchText = (m) => [m.from.address, m.from.name, ...m.to.map((a) => a.address + " " + a.name), m.subject, (m.text || "").slice(0, 4000)].join(" ").toLowerCase();
  const summary = ({ text, html, ...m }) => m;
  async function insert(m, atts) {
    if (db) {
      const c = await db.connect();
      try {
        await c.query("BEGIN");
        const r = await c.query(`INSERT INTO pk_mail (id, folder, at, box, thread, message_id, seen, starred, search, data)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
          [m.id, m.folder, m.at, m.box, m.thread, m.messageId || null, m.seen, m.starred, searchText(m), JSON.stringify(m)]);
        if (r.rowCount) for (const [i, a] of atts.entries()) await c.query("INSERT INTO pk_mail_att (mail_id, idx, data) VALUES ($1,$2,$3)", [m.id, i, a]);
        await c.query("COMMIT");
        return r.rowCount > 0;
      } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
    }
    if (mem.mail.has(m.id)) return false;
    mem.mail.set(m.id, { ...m, movedAt: Date.now() }); atts.forEach((a, i) => mem.att.set(`${m.id}/${i}`, a));
    return true;
  }
  async function get(id) {
    if (db) return (await db.query("SELECT data, folder, seen, starred FROM pk_mail WHERE id = $1", [id])).rows.map((r) => ({ ...r.data, folder: r.folder, seen: r.seen, starred: r.starred }))[0] || null;
    return mem.mail.get(id) || null;
  }
  async function threadOf(thread) {
    if (db) return (await db.query("SELECT data, folder, seen, starred FROM pk_mail WHERE thread = $1 ORDER BY at LIMIT 100", [thread])).rows.map((r) => ({ ...r.data, folder: r.folder, seen: r.seen, starred: r.starred }));
    return [...mem.mail.values()].filter((m) => m.thread === thread).sort((a, b) => a.at.localeCompare(b.at));
  }
  async function findThread(messageIds) {
    if (!messageIds.length) return null;
    if (db) return (await db.query("SELECT thread FROM pk_mail WHERE message_id = ANY($1) LIMIT 1", [messageIds])).rows[0]?.thread || null;
    return [...mem.mail.values()].find((m) => messageIds.includes(m.messageId))?.thread || null;
  }
  async function update(id, patch) {
    if (db) {
      const sets = [], vals = [id];
      for (const k of ["folder", "seen", "starred"]) if (k in patch) { vals.push(patch[k]); sets.push(`${k} = $${vals.length}`); }
      if ("folder" in patch) sets.push("moved_at = now()");
      if (!sets.length) return;
      await db.query(`UPDATE pk_mail SET ${sets.join(", ")} WHERE id = $1`, vals);
    } else {
      const m = mem.mail.get(id); if (!m) return;
      Object.assign(m, patch); if ("folder" in patch) m.movedAt = Date.now();
    }
  }
  async function remove(id) {
    if (db) { await db.query("DELETE FROM pk_mail_att WHERE mail_id = $1", [id]); await db.query("DELETE FROM pk_mail WHERE id = $1", [id]); return; }
    const m = mem.mail.get(id); if (!m) return;
    m.atts.forEach((_, i) => mem.att.delete(`${id}/${i}`)); mem.mail.delete(id);
  }
  async function attData(id, i) {
    if (db) return (await db.query("SELECT data FROM pk_mail_att WHERE mail_id = $1 AND idx = $2", [id, i])).rows[0]?.data || null;
    return mem.att.get(`${id}/${i}`) || null;
  }
  // Messages in the trash for more than 30 days are deleted for good.
  async function purgeTrash() {
    try {
      if (db) {
        const old = (await db.query(`SELECT id FROM pk_mail WHERE folder = 'trash' AND moved_at < now() - interval '${TRASH_DAYS} days'`)).rows;
        for (const r of old) await remove(r.id);
      } else for (const m of [...mem.mail.values()]) if (m.folder === "trash" && Date.now() - m.movedAt > TRASH_DAYS * 864e5) await remove(m.id);
    } catch (e) { console.error("mail purge failed", e.message); }
  }
  purgeTrash(); setInterval(purgeTrash, 6 * 3600_000).unref();

  async function list({ folder = "inbox", box = "", q = "", offset = 0 }) {
    const starred = folder === "starred";
    const words = lc(q).split(/\s+/).filter(Boolean).slice(0, 6);
    if (db) {
      const where = [], vals = [];
      if (starred) where.push("starred AND folder <> 'trash'"); else { vals.push(folder); where.push(`folder = $${vals.length}`); }
      if (box) { vals.push(box); where.push(`box = $${vals.length}`); }
      for (const w of words) { vals.push(`%${w.replace(/[%_\\]/g, "\\$&")}%`); where.push(`search LIKE $${vals.length}`); }
      const w = where.join(" AND ");
      const total = Number((await db.query(`SELECT count(*) FROM pk_mail WHERE ${w}`, vals)).rows[0].count);
      vals.push(PAGE, offset);
      const rows = (await db.query(`SELECT data - 'html' - 'text' AS data, folder, seen, starred FROM pk_mail WHERE ${w} ORDER BY at DESC LIMIT $${vals.length - 1} OFFSET $${vals.length}`, vals)).rows;
      return { total, items: rows.map((r) => ({ ...r.data, folder: r.folder, seen: r.seen, starred: r.starred })) };
    }
    const all = [...mem.mail.values()].filter((m) => (starred ? m.starred && m.folder !== "trash" : m.folder === folder) && (!box || m.box === box)
      && words.every((w) => searchText(m).includes(w))).sort((a, b) => b.at.localeCompare(a.at));
    return { total: all.length, items: all.slice(offset, offset + PAGE).map(summary) };
  }
  // Unread counts per folder, and the addresses that received mail (with their unread inbox counts).
  async function counts() {
    if (db) {
      const f = (await db.query("SELECT folder, count(*) FILTER (WHERE NOT seen) AS unread, count(*) AS total FROM pk_mail GROUP BY folder")).rows;
      const b = (await db.query("SELECT box, count(*) FILTER (WHERE NOT seen AND folder = 'inbox') AS unread, count(*) AS total FROM pk_mail WHERE folder <> 'sent' GROUP BY box ORDER BY count(*) DESC LIMIT 60")).rows;
      const s = (await db.query("SELECT count(*) FROM pk_mail WHERE starred AND folder <> 'trash'")).rows[0].count;
      return { folders: Object.fromEntries(f.map((r) => [r.folder, { unread: Number(r.unread), total: Number(r.total) }])), starred: Number(s),
        boxes: b.map((r) => ({ box: r.box, unread: Number(r.unread), total: Number(r.total) })) };
    }
    const folders = {}, boxes = new Map(); let starred = 0;
    for (const m of mem.mail.values()) {
      const f = (folders[m.folder] ||= { unread: 0, total: 0 }); f.total++; if (!m.seen) f.unread++;
      if (m.starred && m.folder !== "trash") starred++;
      if (m.folder !== "sent") { const x = boxes.get(m.box) || { box: m.box, unread: 0, total: 0 }; x.total++; if (!m.seen && m.folder === "inbox") x.unread++; boxes.set(m.box, x); }
    }
    return { folders, starred, boxes: [...boxes.values()].sort((a, b) => b.total - a.total) };
  }

  // ---------- incoming ----------
  const blockedFor = (from) => settings.blocked.some((b) => b === from || (b.startsWith("@") && from.endsWith(b)));
  async function receive(raw, envelope = {}) {
    const e = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
    const from = addr(e.from || { address: envelope.from });
    const to = addrs(e.to), cc = addrs(e.cc);
    const box = lc(envelope.to) || to.find((a) => domainOf(a.address) === domain())?.address || to[0]?.address || "unknown";
    const messageId = (ids(e.messageId)[0] || "").slice(0, 300);
    const id = messageId ? "i" + createHash("sha256").update(`${messageId}|${box}`).digest("hex").slice(0, 24) : "i" + randomBytes(12).toString("hex");
    const inReplyTo = ids(e.inReplyTo)[0] || "", references = ids(e.references).slice(-30);
    const thread = (await findThread([...references, inReplyTo].filter(Boolean))) || messageId || id;
    const files = (e.attachments || []).slice(0, 50);
    const atts = files.map((a, i) => ({ i, name: String(a.filename || `file-${i + 1}`).slice(0, 200), type: String(a.mimeType || "application/octet-stream").slice(0, 100),
      size: a.content?.byteLength || 0, cid: String(a.contentId || "").replace(/^<|>$/g, "").slice(0, 200) || null, inline: a.disposition === "inline" || !!a.related }));
    const html = e.html ? String(e.html).slice(0, 2_000_000) : "";
    const text = (e.text ? String(e.text) : htmlToText(html)).slice(0, 500_000);
    let at = e.date ? new Date(e.date) : new Date();
    if (isNaN(at) || at > new Date(Date.now() + 864e5)) at = new Date();
    const m = { id, folder: blockedFor(from.address) ? "spam" : "inbox", at: at.toISOString(), received: new Date().toISOString(), box,
      from, to, cc, replyTo: addrs(e.replyTo), subject: String(e.subject || "").slice(0, 500), snippet: text.replace(/\s+/g, " ").trim().slice(0, 180),
      text, html, messageId, inReplyTo, references, thread, seen: false, starred: false, atts, size: raw.length,
      envelope: { from: lc(envelope.from).slice(0, 200), to: lc(envelope.to).slice(0, 200) } };
    const added = await insert(m, files.map((a) => Buffer.from(a.content || new ArrayBuffer(0))));
    lastInbound = m.received;
    return { id, added };
  }

  // ---------- outgoing ----------
  function quoteFor(orig, kind) {
    const when = new Date(orig.at).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" });
    const who = orig.from.name ? `${orig.from.name} &lt;${orig.from.address}&gt;` : orig.from.address;
    const body = orig.html ? cleanHtml(orig.html) : `<div style="white-space:pre-wrap">${esc(orig.text)}</div>`;
    const head = kind === "forward"
      ? `---------- הודעה שהועברה ----------<br>מאת: ${who}<br>תאריך: ${esc(when)}<br>נושא: ${esc(orig.subject)}<br>אל: ${esc(orig.to.map((a) => a.address).join(", "))}<br><br>`
      : `ב-${esc(when)}, ${who} כתב/ה:`;
    return kind === "forward" ? `<br><div>${head}${body}</div>` : `<br><div>${head}</div><blockquote style="margin:0 0 0 .8ex;border-inline-start:2px solid #ccc;padding-inline-start:1ex">${body}</blockquote>`;
  }
  async function send(b) {
    if (!sendReady()) throw new HttpError(503, "mail_send_not_configured");
    const local = lc(b.from);
    if (!LOCAL_RE.test(local)) throw new HttpError(422, "bad_from");
    const list = (v) => [...new Set((Array.isArray(v) ? v : String(v || "").split(/[,;\s]+/)).map(lc).filter(Boolean))];
    const to = list(b.to), cc = list(b.cc), bcc = list(b.bcc);
    if (!to.length || [...to, ...cc, ...bcc].some((a) => !EMAIL_RE.test(a))) throw new HttpError(422, "bad_recipients");
    if (to.length + cc.length + bcc.length > 50) throw new HttpError(422, "too_many_recipients");
    const subject = String(b.subject || "").replace(/[\r\n]+/g, " ").trim().slice(0, 300);
    let html = cleanHtml(String(b.html || "").slice(0, 1_000_000));
    const ownText = htmlToText(html);
    const orig = b.replyOf ? await get(String(b.replyOf)) : b.forwardOf ? await get(String(b.forwardOf)) : null;
    if ((b.replyOf || b.forwardOf) && !orig) throw new HttpError(404, "not_found");
    if (orig) html += quoteFor(orig, b.forwardOf ? "forward" : "reply");
    const attachments = [];
    for (const a of (Array.isArray(b.attachments) ? b.attachments : []).slice(0, 20))
      attachments.push({ filename: String(a.name || "file").slice(0, 200), content_type: String(a.type || "application/octet-stream").slice(0, 100), content: String(a.data || "") });
    if (b.forwardOf && orig) for (const a of orig.atts.filter((x) => !x.inline || !orig.html)) {
      const data = await attData(orig.id, a.i); if (data) attachments.push({ filename: a.name, content_type: a.type, content: Buffer.from(data).toString("base64") });
    }
    if (attachments.reduce((s, a) => s + a.content.length * 0.75, 0) > 10 * 1024 * 1024) throw new HttpError(413, "attachments_too_large");
    const messageId = `<${randomBytes(12).toString("hex")}@${domain()}>`;
    const headers = { "Message-ID": messageId };
    let thread = messageId, references = [];
    if (b.replyOf && orig) {
      references = [...(orig.references || []), orig.messageId].filter(Boolean).slice(-20);
      if (orig.messageId) { headers["In-Reply-To"] = orig.messageId; headers.References = references.join(" "); }
      thread = orig.thread;
    }
    const fromName = String(b.fromName || settings.fromName || cfg.mailFromName || "").replace(/[\r\n"<>]/g, "").slice(0, 80);
    const fromEmail = `${local}@${domain()}`;
    const r = await fetch(`${cfg.mailerBase}/v1/emails`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.mailerKey}`, "content-type": "application/json", "idempotency-key": `mbx-${messageId}` },
      body: JSON.stringify({ from: { email: fromEmail, ...(fromName ? { name: fromName } : {}) }, to, ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}),
        subject, html: `<div dir="auto">${html}</div>`, text: htmlToText(html), headers, ...(attachments.length ? { attachments } : {}),
        type: "transactional", metadata: { source: "mailbox" } }),
      signal: AbortSignal.timeout(20000),
    }).catch(() => null);
    const data = r ? await r.json().catch(() => ({})) : {};
    if (!r?.ok) {
      console.error("mailbox send failed", r?.status, data?.error?.code);
      throw new HttpError(502, "mailer:" + String(data?.error?.message || data?.error?.code || "שירות המיילים לא זמין כרגע").slice(0, 300));
    }
    const text = htmlToText(html);
    const m = { id: "o" + randomBytes(12).toString("hex"), folder: "sent", at: new Date().toISOString(), box: fromEmail,
      from: { address: fromEmail, name: fromName }, to: to.map((a) => ({ address: a, name: "" })), cc: cc.map((a) => ({ address: a, name: "" })),
      bcc: bcc.map((a) => ({ address: a, name: "" })), replyTo: [], subject, snippet: (ownText || text).replace(/\s+/g, " ").trim().slice(0, 180), text, html,
      messageId, inReplyTo: headers["In-Reply-To"] || "", references, thread, seen: true, starred: false,
      atts: attachments.map((a, i) => ({ i, name: a.filename, type: a.content_type, size: Math.round(a.content.length * 0.75), cid: null, inline: false })),
      mailer: { test: !!data.test, id: data.messages?.[0]?.id || data.id || null } };
    await insert(m, attachments.map((a) => Buffer.from(a.content, "base64")));
    if (b.replyOf && orig && !orig.seen) await update(orig.id, { seen: true });
    return { id: m.id, test: !!data.test };
  }

  // ---------- view ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  async function view(m) {
    let html = m.html ? cleanHtml(m.html) : "";
    // Inline images (cid:) become data: URLs, so the sandboxed view needs no network access.
    if (html && m.atts.some((a) => a.cid)) {
      let budget = INLINE_MAX;
      for (const a of m.atts.filter((x) => x.cid && /^image\//.test(x.type))) {
        if (!html.includes(`cid:${a.cid}`) || a.size > budget) continue;
        const data = await attData(m.id, a.i); if (!data) continue;
        budget -= a.size;
        html = html.split(`cid:${a.cid}`).join(`data:${a.type};base64,${Buffer.from(data).toString("base64")}`);
        a.shown = true;
      }
    }
    const remote = /<img[^>]+src\s*=\s*["']?https?:/i.test(html) || /url\(\s*["']?https?:/i.test(html);
    return { ...m, html, remote };
  }

  async function setSettings(b) {
    const d = lc(b.domain).replace(/^@/, "");
    if (d && !DOMAIN_RE.test(d)) throw new HttpError(422, "bad_domain");
    const blocked = [...new Set((Array.isArray(b.blocked) ? b.blocked : []).map(lc).filter((x) => EMAIL_RE.test(x) || /^@[a-z0-9.-]+\.[a-z]{2,}$/.test(x)))].slice(0, 500);
    const def = lc(b.defaultFrom);
    const next = { domain: d, defaultFrom: LOCAL_RE.test(def) ? def : "info", fromName: String(b.fromName || "").replace(/[\r\n"<>]/g, "").slice(0, 80), signature: String(b.signature || "").slice(0, 5000), blocked };
    if (db) await db.query("INSERT INTO pk_settings (key, value) VALUES ('mail', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(next)]);
    settings = next;
    return status();
  }
  const status = () => ({ domain: domain(), settings, sendReady: sendReady(), mailerKeyTest: /^mk_test_/.test(cfg.mailerKey || ""),
    inboundUrl: `${cfg.siteUrl}/api/mail/inbound`, inboundSecret, lastInbound, persistent: !!db });

  // ---------- HTTP ----------
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
  // POST /api/mail/inbound (from the Cloudflare Email Worker): raw message body, secret in x-mail-secret.
  async function inbound(req, res) {
    if (!same(req.headers["x-mail-secret"] || "", inboundSecret)) return json(res, 401, { error: "bad_secret" });
    const chunks = []; let size = 0;
    for await (const ch of req) { size += ch.length; if (size > MAX_INBOUND) return json(res, 413, { error: "too_large" }); chunks.push(ch); }
    const raw = Buffer.concat(chunks);
    if (!raw.length) return json(res, 400, { error: "empty" });
    const r = await receive(raw, { from: req.headers["x-mail-from"], to: req.headers["x-mail-to"] });
    console.log("mail in", r.id, r.added ? "stored" : "duplicate");
    return json(res, 200, { ok: true, ...r });
  }

  // Admin routes, after the admin session check: path is what follows /api/admin/mail/
  async function admin(req, res, path, url, readJson) {
    const method = req.method;
    if (path === "status" && method === "GET") return json(res, 200, { ...status(), counts: await counts() });
    if (path === "settings" && method === "PUT") return json(res, 200, await setSettings(await readJson(64 * 1024)));
    if (path === "list" && method === "GET") {
      const folder = url.searchParams.get("folder") || "inbox";
      if (folder !== "starred" && !FOLDERS.includes(folder)) throw new HttpError(422, "bad_folder");
      const r = await list({ folder, box: lc(url.searchParams.get("box")).slice(0, 200), q: String(url.searchParams.get("q") || "").slice(0, 200),
        offset: Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0)) });
      return json(res, 200, { ...r, counts: await counts() });
    }
    if (path === "worker" && method === "GET") { // the Cloudflare Email Worker's code, to paste in the Cloudflare dashboard
      const code = await readFile(new URL("../cloudflare/email-worker.js", import.meta.url), "utf8").catch(() => "");
      return json(res, 200, { code });
    }
    if (path === "send" && method === "POST") return json(res, 201, await send(await readJson(MAX_SEND)));
    let m = /^msg\/([a-z0-9]{10,40})$/.exec(path);
    if (m) {
      const msg = await get(m[1]);
      if (!msg) throw new HttpError(404, "not_found");
      if (method === "GET") {
        if (!msg.seen) await update(msg.id, { seen: true });
        const thread = await threadOf(msg.thread);
        for (const t of thread) if (!t.seen) await update(t.id, { seen: true });
        return json(res, 200, { thread: await Promise.all((thread.length ? thread : [msg]).filter((t) => t.folder !== "trash" || msg.folder === "trash").map(view)), id: msg.id });
      }
      if (method === "PATCH") {
        const b = await readJson(), patch = {};
        if (typeof b.seen === "boolean") patch.seen = b.seen;
        if (typeof b.starred === "boolean") patch.starred = b.starred;
        if (b.folder !== undefined) {
          const own = msg.id.startsWith("o"); // written here: lives in "sent" (or the trash)
          if (!FOLDERS.includes(b.folder) || (own ? !["sent", "trash"].includes(b.folder) : b.folder === "sent")) throw new HttpError(422, "bad_folder");
          patch.folder = b.folder;
        }
        if (b.block && msg.from.address) { // "spam + block sender": future mail from this address goes straight to spam
          settings.blocked = [...new Set([...settings.blocked, msg.from.address])];
          await setSettings(settings);
        }
        await update(msg.id, patch);
        return json(res, 200, { ok: true });
      }
      if (method === "DELETE") {
        if (msg.folder !== "trash" && msg.folder !== "spam") throw new HttpError(409, "move_to_trash_first");
        await remove(msg.id); return json(res, 200, { ok: true });
      }
    }
    if (path === "empty" && method === "POST") { // empty the trash or the spam folder
      const folder = (await readJson()).folder;
      if (folder !== "trash" && folder !== "spam") throw new HttpError(422, "bad_folder");
      for (;;) { const r = await list({ folder }); if (!r.items.length) break; for (const x of r.items) await remove(x.id); }
      return json(res, 200, { ok: true });
    }
    m = /^att\/([a-z0-9]{10,40})\/(\d{1,2})$/.exec(path);
    if (m && method === "GET") {
      const msg = await get(m[1]); const a = msg?.atts.find((x) => x.i === Number(m[2]));
      const data = a && await attData(msg.id, a.i);
      if (!data) throw new HttpError(404, "not_found");
      const inlineOk = /^(image\/(png|jpe?g|gif|webp)|application\/pdf|text\/plain)$/.test(a.type) && url.searchParams.get("view") === "1";
      res.writeHead(200, { "content-type": inlineOk ? a.type : "application/octet-stream", "content-length": data.length, "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox", "cache-control": "private, max-age=3600",
        "content-disposition": `${inlineOk ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.name)}` });
      return res.end(data);
    }
    throw new HttpError(404, "not_found");
  }

  return { inbound, admin, receive, send, status, counts, list, get settings() { return settings; } };
}
