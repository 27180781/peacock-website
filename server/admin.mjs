// Admin API: password login with a signed HttpOnly cookie, then catalog, stock, images and orders.
// Closed (503) while ADMIN_PASSWORD is not set.
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { SHAPES } from "./store.mjs";
import { validateShop, quote } from "./shop.mjs";

const COOKIE = "pk_admin";
const TTL = 12 * 3600;
const IMG = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export function createAdmin({ store, cfg, json, readBody, HttpError, address, mailbox, newsletter }) {
  const fails = new Map(); // failed logins per IP: 8 per 15 minutes
  const secret = cfg.adminSecret || randomBytes(32).toString("hex");
  const sign = (v) => createHmac("sha256", secret).update(v).digest("base64url");
  const same = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const passOk = (p) => same(createHmac("sha256", secret).update(String(p)).digest(), createHmac("sha256", secret).update(cfg.adminPassword).digest());

  function session(req) {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie || "");
    if (!m) return false;
    const [exp, sig] = m[1].split(".");
    return !!sig && Number(exp) > Date.now() / 1000 && same(sig, sign(`admin.${exp}`));
  }
  const cookie = (val, maxAge) => `${COOKIE}=${val}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${cfg.secureCookie === false ? "" : "; Secure"}`;

  const body = async (req, limit) => JSON.parse((await readBody(req, limit)) || "{}");
  const fail = (e) => {
    if (e instanceof HttpError) throw e;
    if (e instanceof SyntaxError) throw e;
    throw new HttpError(e.message === "not_found" ? 404 : 422, e.message);
  };

  return async function handle(req, res, path, ip, url = new URL("http://x")) {
    if (!cfg.adminPassword) throw new HttpError(503, "admin_not_configured");
    const method = req.method;
    // Mutations must come from the admin page itself (blocks cross-site form posts).
    if (method !== "GET" && req.headers["x-requested-with"] !== "peacock-admin") throw new HttpError(403, "forbidden");

    if (path === "login" && method === "POST") {
      const now = Date.now(), f = (fails.get(ip) || []).filter((t) => now - t < 15 * 60_000);
      if (f.length >= 8) throw new HttpError(429, "rate_limited");
      const { password } = await body(req);
      if (!passOk(password || "")) {
        f.push(now); fails.set(ip, f); if (fails.size > 5000) fails.clear();
        throw new HttpError(401, "bad_password");
      }
      const exp = Math.floor(Date.now() / 1000) + TTL;
      return json(res, 200, { ok: true }, { "set-cookie": cookie(`${exp}.${sign(`admin.${exp}`)}`, TTL) });
    }
    if (path === "logout" && method === "POST") return json(res, 200, { ok: true }, { "set-cookie": cookie("", 0) });
    if (path === "session" && method === "GET") return json(res, 200, { ok: session(req) });
    if (!session(req)) throw new HttpError(401, "login_required");

    const d = store.data;
    try {
      if ((path === "newsletter" || path.startsWith("newsletter/")) && newsletter) return await newsletter.admin(req, res, path.slice(11), (limit) => body(req, limit));
      if (path.startsWith("mail/") && mailbox) return await mailbox.admin(req, res, path.slice(5), url, (limit) => body(req, limit));
      if (path === "data" && method === "GET")
        return json(res, 200, { persistent: store.persistent, shapes: SHAPES,
          categories: d.categories, sizes: d.sizes, colors: d.colors, products: d.products, orders: d.orders.slice(0, 500), shop: store.shop });
      // Official list of cities and districts, for choosing where each shipping zone applies.
      if (path === "places" && method === "GET")
        return json(res, 200, { districts: address?.districts || [], cities: (address?.cities || []).map((c) => [c.he, c.district]) });
      // Try settings before saving: which zone an address falls in, its delivery options, prices and promotions.
      if (path === "shop/test" && method === "POST") {
        const b = await body(req);
        const shop = validateShop(b.shop, d);
        const n = Math.max(1, Math.min(20, Math.floor(Number(b.items) || 1)));
        const total = Math.max(0, Math.round(Number(b.amount) || 0));
        const lines = Array.from({ length: n }, (_, i) => { const unit = Math.floor(total / n) + (i < total % n ? 1 : 0); return { id: "test", type: "", q: 1, unit, total: unit }; });
        return json(res, 200, quote(shop, lines, { city: String(b.city || "").slice(0, 60), findCity: address?.findCity }));
      }
      if (path === "shop" && method === "PUT") return json(res, 200, await store.setShop(await body(req)));
      if (path === "products" && method === "POST") return json(res, 201, await store.replaceProduct(await body(req)));
      let m = /^products\/([a-z0-9_-]+)$/.exec(path);
      if (m && method === "PUT") return json(res, 200, await store.replaceProduct(await body(req), m[1]));
      if (m && method === "DELETE") { await store.deleteProduct(m[1]); return json(res, 200, { ok: true }); }
      if (path === "colors" && method === "PUT") { await store.setColors((await body(req)).colors); return json(res, 200, { ok: true }); }
      if (path === "categories" && method === "PUT") {
        const b = await body(req); await store.setCategories(b.categories, b.sizes); return json(res, 200, { ok: true });
      }
      m = /^orders\/([A-Z0-9-]+)$/.exec(path);
      if (m && method === "PATCH") return json(res, 200, await store.setOrderStatus(m[1], (await body(req)).status));
      if (path === "upload" && method === "POST") {
        const type = String(req.headers["content-type"] || "").split(";")[0];
        const ext = IMG[type];
        if (!ext) throw new HttpError(415, "bad_type");
        const chunks = []; let size = 0;
        for await (const ch of req) { size += ch.length; if (size > 5 * 1024 * 1024) throw new HttpError(413, "too_large"); chunks.push(ch); }
        const name = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.${ext}`;
        await store.putUpload(name, type, Buffer.concat(chunks));
        return json(res, 201, { url: `/uploads/${name}` });
      }
      m = /^uploads\/([a-z0-9_-]+\.(?:jpg|png|webp))$/.exec(path);
      if (m && method === "DELETE") {
        if (d.products.some((p) => p.images.some((im) => im.url === `/uploads/${m[1]}`))) throw new HttpError(409, "image_in_use");
        await store.deleteUpload(m[1]);
        return json(res, 200, { ok: true });
      }
      if (path === "export" && method === "GET")
        return json(res, 200, { ...d, shop: store.shop }, { "content-disposition": `attachment; filename="peacock-backup-${new Date().toISOString().slice(0, 10)}.json"` });
      if (path === "import" && method === "PUT") {
        const b = await body(req, 20 * 1024 * 1024);
        await store.importAll(b);
        if (b.shop) await store.setShop(b.shop); // shipping and promotions, in backups made since they exist
        return json(res, 200, { ok: true });
      }
    } catch (e) { fail(e); }
    throw new HttpError(404, "not_found");
  };
}
