// Mailing list: sign-ups from the footer form and from the checkbox in the checkout.
// Every sign-up is saved here first (pk_subscribers, with the time, source and IP as proof of consent) and then sent to a
// list in the Mailer (mail.retsef.co.il), which sends the campaigns and handles the unsubscribe links.
// Sign-ups the Mailer did not take yet (no key, network error) are retried every 10 minutes.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS pk_subscribers (email text PRIMARY KEY, data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
`;
export const LIST_NAME = "PEACOCK · אתר";
const SOURCES = { footer: "טופס הרשמה בפוטר האתר", checkout: "תיבת סימון בקופה באתר" };
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const lc = (s) => String(s || "").trim().toLowerCase();
const clean = (v, max) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);

export async function createNewsletter({ store, cfg, json, HttpError }) {
  const db = store.db;
  if (db) await db.query(SCHEMA);
  const subs = new Map();
  if (db) for (const r of (await db.query("SELECT data FROM pk_subscribers")).rows) subs.set(r.data.email, r.data);
  let settings = { listId: "", listName: "" };
  if (db) settings = { ...settings, ...((await db.query("SELECT value FROM pk_settings WHERE key = 'newsletter'")).rows[0]?.value || {}) };
  const ready = () => !!cfg.mailerKey;

  const save = (s) => db?.query(
    `INSERT INTO pk_subscribers (email, data) VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [s.email, JSON.stringify(s)]);
  async function saveSettings(next) {
    settings = { ...settings, ...next };
    if (db) await db.query("INSERT INTO pk_settings (key, value) VALUES ('newsletter', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(settings)]);
  }

  async function mailer(method, path, body) {
    const r = await fetch(cfg.mailerBase + path, {
      method, headers: { authorization: `Bearer ${cfg.mailerKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(data?.error?.message || `mailer ${r.status}`); e.status = r.status; e.code = data?.error?.code; throw e; }
    return data;
  }
  const items = (d) => (Array.isArray(d) ? d : d?.items || d?.lists || []);

  // The list the site adds to: the one chosen in admin, or "PEACOCK · אתר", which is created on first use.
  async function ensureList() {
    if (settings.listId) return settings.listId;
    const found = items(await mailer("GET", "/v1/lists")).find((l) => l.name === LIST_NAME);
    const list = found || await mailer("POST", "/v1/lists", { name: LIST_NAME, double_opt_in: false }).then((d) => d.list || d);
    if (!list?.id) throw new Error("mailer did not return a list id");
    await saveSettings({ listId: list.id, listName: list.name || LIST_NAME });
    return list.id;
  }

  // Sends one sign-up to the Mailer. A contact who unsubscribed before and signs up again on the site
  // is made active again, with the new consent.
  async function push(s) {
    if (!ready()) return false;
    try {
      const listId = await ensureList();
      const consent = `${SOURCES[s.source] || SOURCES.footer} ${cfg.siteUrl} (${s.consentAt})`;
      const r = await mailer("POST", "/v1/contacts", { email: s.email, ...(s.name ? { name: s.name } : {}),
        attributes: { lang: s.lang, source: s.source, site: "peacock" }, consent_source: consent, list_ids: [listId] });
      const c = r.contact || r;
      if (c.status === "unsubscribed") await mailer("PATCH", `/v1/contacts/${encodeURIComponent(s.email)}`, { status: "active", consent_source: consent, add_list_ids: [listId] });
      else if (r.created === false) await mailer("PATCH", `/v1/contacts/${encodeURIComponent(s.email)}`, { add_list_ids: [listId] });
      Object.assign(s, { synced: true, syncedAt: new Date().toISOString(), listId, error: null, mailerStatus: c.status === "unsubscribed" ? "active" : c.status || "active" });
    } catch (e) {
      console.error("newsletter sync failed", s.email, e.message);
      Object.assign(s, { synced: false, error: String(e.message).slice(0, 200) });
    }
    await save(s);
    return s.synced;
  }

  async function subscribe({ email, name = "", lang = "he", source = "footer", ip = "" }) {
    const e = lc(email);
    if (!EMAIL_RE.test(e) || e.length > 120) throw new HttpError(422, "bad_email");
    const prev = subs.get(e);
    const s = { ...(prev || {}), email: e, name: clean(name, 100) || prev?.name || "", lang: lang === "en" ? "en" : "he",
      source: SOURCES[source] ? source : "footer", status: "active", consentAt: new Date().toISOString(), ip: clean(ip, 60),
      firstAt: prev?.firstAt || new Date().toISOString(), synced: false, error: null };
    subs.set(e, s);
    await save(s);
    await push(s);
    return s;
  }

  let syncing = null;
  async function syncPending(limit = 200) {
    if (syncing || !ready()) return syncing || { synced: 0, failed: 0 };
    syncing = (async () => {
      let synced = 0, failed = 0;
      for (const s of [...subs.values()].filter((x) => x.status === "active" && !x.synced).slice(0, limit))
        (await push(s)) ? synced++ : failed++;
      return { synced, failed };
    })();
    try { return await syncing; } finally { syncing = null; }
  }
  const timer = setInterval(() => syncPending().catch(() => {}), 10 * 60_000); timer.unref?.();

  // People who unsubscribed through the Mailer's link: mark them here too, so the admin list is right.
  async function pullUnsubscribed() {
    if (!ready() || !settings.listId) return;
    for (const status of ["unsubscribed", "bounced", "complained"]) {
      const d = await mailer("GET", `/v1/contacts?list_id=${encodeURIComponent(settings.listId)}&status=${status}&limit=500`);
      for (const c of items(d)) {
        const s = subs.get(lc(c.email));
        if (s && s.mailerStatus !== status) { s.mailerStatus = status; if (status === "unsubscribed") s.status = "unsubscribed"; await save(s); }
      }
    }
  }

  const view = (s) => ({ email: s.email, name: s.name, lang: s.lang, source: s.source, status: s.status, mailerStatus: s.mailerStatus || null,
    consentAt: s.consentAt, firstAt: s.firstAt, synced: !!s.synced, error: s.error || null });

  // ---------- public ----------
  async function handlePublic(req, res, body, ip) {
    const b = body || {};
    if (b.website) return json(res, 200, { ok: true }); // honeypot field, filled only by bots
    await subscribe({ email: b.email, lang: b.lang, source: "footer", ip });
    return json(res, 200, { ok: true });
  }

  // ---------- admin ----------
  async function admin(req, res, path, readJson) {
    const method = req.method;
    if (path === "" && method === "GET") {
      let lists = [], mailerError = null;
      if (ready()) {
        try { await pullUnsubscribed(); lists = items(await mailer("GET", "/v1/lists")).map((l) => ({ id: l.id, name: l.name })); }
        catch (e) { mailerError = e.message; }
      }
      const all = [...subs.values()].sort((a, b) => String(b.consentAt).localeCompare(String(a.consentAt)));
      return json(res, 200, { ready: ready(), listId: settings.listId, listName: settings.listName, defaultName: LIST_NAME, lists, mailerError,
        counts: { active: all.filter((s) => s.status === "active").length, pending: all.filter((s) => s.status === "active" && !s.synced).length,
          unsubscribed: all.filter((s) => s.status !== "active").length },
        items: all.slice(0, 5000).map(view) });
    }
    if (path === "list" && method === "PUT") {
      const b = await readJson();
      const id = String(b.listId || "");
      if (id) {
        const l = items(await mailer("GET", "/v1/lists")).find((x) => x.id === id);
        if (!l) throw new HttpError(404, "list_not_found");
        await saveSettings({ listId: l.id, listName: l.name });
      } else await saveSettings({ listId: "", listName: "" }); // back to "PEACOCK · אתר"
      for (const s of subs.values()) if (s.status === "active") { s.synced = false; await save(s); }
      return json(res, 200, { ...(await syncPending(5000)), listId: settings.listId, listName: settings.listName });
    }
    if (path === "sync" && method === "POST") {
      if (!ready()) throw new HttpError(503, "mailer_not_configured");
      return json(res, 200, await syncPending(5000));
    }
    const m = /^subscribers\/(.+)$/.exec(path);
    if (m && method === "DELETE") {
      const s = subs.get(lc(decodeURIComponent(m[1])));
      if (!s) throw new HttpError(404, "not_found");
      if (ready()) {
        try { await mailer("PATCH", `/v1/contacts/${encodeURIComponent(s.email)}`, { status: "unsubscribed" }); }
        catch (e) { if (e.status !== 404) throw new HttpError(502, "mailer:" + e.message); }
      }
      Object.assign(s, { status: "unsubscribed", mailerStatus: ready() ? "unsubscribed" : s.mailerStatus || null, removedAt: new Date().toISOString() });
      await save(s);
      return json(res, 200, view(s));
    }
    throw new HttpError(404, "not_found");
  }

  return { subscribe, syncPending, handlePublic, admin, get settings() { return settings; }, get subscribers() { return subs; },
    close: () => clearInterval(timer) };
}
