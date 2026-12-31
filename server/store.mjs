// Catalog, stock, orders and product images, kept in PostgreSQL (DATABASE_URL).
// Reads come from an in-memory copy (one app instance); every change is written to the database first,
// then applied in memory. Without DATABASE_URL the store runs in memory only and says so (admin shows a warning).
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { defaultShop, validateShop } from "./shop.mjs";

export const SHAPES = ["coat", "jacket", "shirt", "knit", "trousers", "scarf", "skirt"];
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,29}$/;
// Model number as printed in the catalog: digits, sometimes a letter (272101A). It is the product's address on the site.
const STYLE_RE = /^\d{3,12}[A-Z]{0,2}$/;
const MAX_ORDERS_IN_MEMORY = 5000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pk_settings (key text PRIMARY KEY, value jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS pk_products (id text PRIMARY KEY, pos int NOT NULL, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS pk_orders (event_id text PRIMARY KEY, ref text NOT NULL, at timestamptz NOT NULL, status text NOT NULL, data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS pk_orders_at ON pk_orders (at DESC);
CREATE INDEX IF NOT EXISTS pk_orders_ref ON pk_orders (ref);
CREATE TABLE IF NOT EXISTS pk_uploads (name text PRIMARY KEY, type text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS pk_customers (email text PRIMARY KEY, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
`;

async function connect(databaseUrl, attempts) {
  for (let i = 1; ; i++) {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 5, connectionTimeoutMillis: 5000 });
    try { await pool.query("SELECT 1"); return pool; }
    catch (e) {
      await pool.end().catch(() => {});
      if (i >= attempts) throw e;
      console.error(`database not reachable (${e.message}), retry ${i}/${attempts}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

export async function createStore({ databaseUrl, seedFile, packsDir, attempts = 10, shopDefaults = {} }) {
  const db = databaseUrl ? await connect(databaseUrl, attempts) : null;
  const memUploads = new Map();
  let data;

  const tx = async (fn) => {
    const c = await db.connect();
    try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
    finally { c.release(); }
  };
  const saveSettings = (q, d) => q.query(
    "INSERT INTO pk_settings (key, value) VALUES ('catalog', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [JSON.stringify({ categories: d.categories, sizes: d.sizes, colors: d.colors })]);
  const saveProduct = (q, p, pos) => q.query(
    `INSERT INTO pk_products (id, pos, data) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, pos = EXCLUDED.pos, updated_at = now()`, [p.id, pos, JSON.stringify(p)]);
  const insertOrder = (q, o) => q.query(
    "INSERT INTO pk_orders (event_id, ref, at, status, data) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING",
    [o.eventId, o.ref || "", o.at, o.status || "new", JSON.stringify(o)]);

  if (db) {
    await db.query(SCHEMA);
    const s = await db.query("SELECT value FROM pk_settings WHERE key = 'catalog'");
    if (!s.rows.length) {
      data = seed(seedFile);
      await tx(async (c) => { await saveSettings(c, data); for (const [i, p] of data.products.entries()) await saveProduct(c, p, i); });
      console.log("store: database seeded from catalog.js");
    } else {
      const prods = await db.query("SELECT data FROM pk_products ORDER BY pos, id");
      const ords = await db.query("SELECT data, status FROM pk_orders ORDER BY at DESC LIMIT $1", [MAX_ORDERS_IN_MEMORY]);
      data = { ...s.rows[0].value, products: prods.rows.map((r) => r.data), orders: ords.rows.map((r) => ({ ...r.data, status: r.status })) };
    }
  } else data = seed(seedFile);
  data = migrate(data);
  if (packsDir) await applyPacks(packsDir);

  // Shop rules (address lookup, shipping zones, promotions), set in admin. Until saved: defaults from the environment.
  let shop = defaultShop(shopDefaults);
  if (db) {
    const r = await db.query("SELECT value FROM pk_settings WHERE key = 'shop'");
    if (r.rows.length) { try { shop = validateShop(r.rows[0].value, data, false); } catch (e) { console.error("shop settings invalid, using defaults:", e.message); } }
  }

  // Customer accounts (personal area), keyed by lower-case email. Opened automatically by the first paid order.
  const customers = new Map();
  if (db) for (const r of (await db.query("SELECT email, data, created_at FROM pk_customers")).rows)
    customers.set(r.email, { ...r.data, email: r.email, createdAt: r.created_at.toISOString() });
  const saveCustomer = (c) => db?.query(
    `INSERT INTO pk_customers (email, data, created_at) VALUES ($1, $2, $3)
     ON CONFLICT (email) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [c.email, JSON.stringify(c), c.createdAt]);
  // Orders paid before accounts existed open an account too.
  for (const o of [...data.orders].reverse()) {
    const email = normEmail(o.customer?.email);
    if (email && !customers.has(email)) {
      const c = customerFrom(email, o.customer, o.at || new Date().toISOString());
      customers.set(email, c); await saveCustomer(c);
    }
  }
  // Secrets that must survive restarts (e.g. the login links in order emails) are kept in pk_settings.
  async function secret(key) {
    if (!db) return randomBytes(32).toString("hex");
    const v = randomBytes(32).toString("hex");
    await db.query("INSERT INTO pk_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [key, JSON.stringify(v)]);
    return (await db.query("SELECT value FROM pk_settings WHERE key = $1", [key])).rows[0].value;
  }

  // Product packs (server/packs/<id>/pack.json + images): new products added in code, e.g. a season's collection.
  // Each pack is applied once and remembered in pk_settings 'packs'. It adds what is missing (colors, categories,
  // products, images); it changes existing products only where it says so ('replaces', or new images in 'updates').
  async function applyPacks(dir) {
    if (!existsSync(dir)) return;
    const done = db ? (await db.query("SELECT value FROM pk_settings WHERE key = 'packs'")).rows[0]?.value || [] : [];
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name, "pack.json");
      if (!existsSync(file)) continue;
      const pack = JSON.parse(readFileSync(file, "utf8"));
      if (done.includes(pack.id)) continue;
      const next = structuredClone({ categories: data.categories, sizes: data.sizes, colors: data.colors });
      for (const [k, v] of Object.entries(pack.colors || {})) next.colors[k] ??= v;
      // A corrected name for a color or product, only where the earlier name still stands (an admin's own name is kept).
      const same = (a, b) => a?.en === b.en && a?.he === b.he;
      for (const [k, r] of Object.entries(pack.renameColors || {})) if (same(next.colors[k]?.name, r.from)) next.colors[k] = { ...next.colors[k], name: r.to, hex: r.hex || next.colors[k].hex };
      for (const [k, v] of Object.entries(pack.categories || {})) if (!next.categories[k]) { next.categories[k] = v; next.sizes[k] = pack.sizes[k]; }
      const ctx = { ...next, products: data.products };
      const cats = validateCategories(next.categories, next.sizes, ctx);
      Object.assign(next, cats, { colors: validateColors(next.colors, ctx) });
      // Earlier products this pack stands in for (e.g. one product per color instead of one with colors).
      const replaced = (pack.replaces || []).filter((id) => data.products.some((x) => x.id === id));
      const kept = data.products.filter((x) => !replaced.includes(x.id));
      // Categories the site sells for now: products of any other category are hidden (shown again per product in admin).
      const hidden = pack.showOnly ? kept.flatMap((p, i) => (p.active !== false && !pack.showOnly.includes(p.type) ? [i] : [])) : [];
      for (const i of hidden) kept[i] = { ...kept[i], active: false };
      if (hidden.length) console.log(`store: pack ${pack.id} hides ${hidden.length} products`);
      const images = [], products = [];
      for (const raw of pack.products || []) {
        if (kept.some((x) => x.id === raw.id)) continue;
        const ims = (raw.images || []).map((im) => {
          images.push({ name: im.file, buf: readFileSync(join(dir, name, im.file)) });
          return { url: `/uploads/${im.file}`, color: im.color };
        });
        products.push(validateProduct({ ...raw, images: ims, active: raw.active !== false, trackStock: false }, next));
      }
      // New images for products already on the site (e.g. photos instead of drawings): only the images change.
      const updated = [];
      for (const [id, r] of Object.entries(pack.renameProducts || {})) {
        const i = kept.findIndex((x) => x.id === id);
        if (i < 0 || !same(kept[i].name, r.from)) continue;
        kept[i] = validateProduct({ ...kept[i], name: r.to }, next);
        updated.push(i);
      }
      for (const u of pack.updates || []) {
        const i = kept.findIndex((x) => x.id === u.id);
        if (i < 0 || !(u.images || u.swap || u.append)) continue;
        const add = (f) => { images.push({ name: f, buf: readFileSync(join(dir, name, f)) }); return `/uploads/${f}`; };
        // 'images' sets the whole list; 'swap' ({ old file: new file }) replaces only those pictures, in place;
        // 'append' adds pictures to a set (e.g. "worn") that the product has none of yet.
        if (u.swap && !kept[i].images.some((im) => u.swap[im.url.slice(9)])) continue;
        const extra = (u.append || []).filter((im) => !kept[i].images.some((x) => x.set === im.set));
        if (u.append && !extra.length) continue;
        const ims = u.append ? [...kept[i].images, ...extra.map((im) => ({ url: add(im.file), color: im.color, set: im.set }))]
          : u.swap
          ? kept[i].images.map((im) => { const f = u.swap[im.url.slice(9)]; return f ? { ...im, url: add(f) } : im; })
          : u.images.map((im) => ({ url: add(im.file), color: im.color }));
        kept[i] = validateProduct({ ...kept[i], images: ims }, next);
        updated.push(i);
      }
      const type = (f) => (/\.png$/i.test(f) ? "image/png" : /\.webp$/i.test(f) ? "image/webp" : "image/jpeg");
      if (db) await tx(async (c) => {
        await saveSettings(c, next);
        if (replaced.length) await c.query("DELETE FROM pk_products WHERE id = ANY($1)", [replaced]);
        for (const im of images) await c.query("INSERT INTO pk_uploads (name, type, data) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING", [im.name, type(im.name), im.buf]);
        for (const i of new Set(updated)) await saveProduct(c, kept[i], i);
        for (const [i, p] of products.entries()) await saveProduct(c, p, kept.length + i);
        await c.query("INSERT INTO pk_settings (key, value) VALUES ('packs', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify([...done, pack.id])]);
        for (const i of hidden) await saveProduct(c, kept[i], i);
      });
      else for (const im of images) memUploads.set(im.name, { type: type(im.name), data: im.buf });
      done.push(pack.id);
      Object.assign(data, { categories: next.categories, sizes: next.sizes, colors: next.colors });
      data.products = [...kept, ...products];
      console.log(`store: pack ${pack.id} applied (${products.length} products${updated.length ? `, ${new Set(updated).size} updated` : ""}${replaced.length ? `, replaced ${replaced.join(", ")}` : ""})`);
    }
  }

  const api = {
    persistent: !!db,
    db, // shared pool for other modules (mailbox); null in memory mode
    get data() { return data; },
    product: (id) => data.products.find((p) => p.id === id),
    sizesOf: (p) => (p.sizes?.length ? p.sizes : data.sizes[p.type] || []),
    // A color/size combination the product is not made in at all (as opposed to sold out).
    offered: (p, c, s) => !(p.na || []).includes(`${c}|${s}`),
    stockOf: (p, c, s) => (!api.offered(p, c, s) ? 0 : p.trackStock ? Number(p.stock?.[`${c}|${s}`] || 0) : Infinity),
    close: () => db?.end(),
    secret,

    get shop() { return shop; },
    async setShop(input) {
      const next = validateShop(input, data);
      if (db) await db.query("INSERT INTO pk_settings (key, value) VALUES ('shop', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(next)]);
      shop = next; return shop;
    },

    customer: (email) => customers.get(normEmail(email)) || null,
    // Called for every paid order: opens the account on the first one, fills in missing details later.
    async ensureCustomer(raw, at = new Date().toISOString()) {
      const email = normEmail(raw?.email);
      if (!email) return null;
      const old = customers.get(email);
      if (old) return { customer: old, created: false };
      const c = customerFrom(email, raw, at);
      await saveCustomer(c); customers.set(email, c);
      return { customer: c, created: true };
    },
    async updateCustomer(email, patch) {
      const old = customers.get(normEmail(email));
      if (!old) throw new Error("not_found");
      const c = { ...old };
      for (const [k, max] of [["name", 100], ["phone", 20], ["address", 100], ["city", 60]])
        if (patch[k] !== undefined) c[k] = txt(patch[k], max);
      if (patch.lang === "he" || patch.lang === "en") c.lang = patch.lang;
      if (!c.name) throw new Error("missing_text");
      c.phone = c.phone.replace(/[^\d+\-\s]/g, "");
      await saveCustomer(c); customers.set(c.email, c);
      return c;
    },
    async ordersOf(email) {
      const e = normEmail(email);
      if (!e) return [];
      if (db) {
        const r = await db.query("SELECT data, status FROM pk_orders WHERE lower(data->'customer'->>'email') = $1 ORDER BY at DESC LIMIT 200", [e]);
        return r.rows.map((x) => ({ ...x.data, status: x.status }));
      }
      return data.orders.filter((o) => normEmail(o.customer?.email) === e);
    },
    customers: () => [...customers.values()],

    publicCatalog() {
      const products = data.products.filter((p) => p.active !== false).map((p) => {
        const sizes = api.sizesOf(p);
        const na = (p.na || []).filter((k) => p.colors.includes(k.split("|")[0]) && sizes.includes(k.split("|")[1]));
        const oos = p.trackStock ? p.colors.flatMap((c) => sizes.filter((s) => api.offered(p, c, s) && api.stockOf(p, c, s) <= 0).map((s) => `${c}|${s}`)) : [];
        return { id: p.id, style: p.style || "", name: p.name, desc: p.desc, type: p.type, shape: data.categories[p.type]?.shape || p.type,
          price: p.price, colors: p.colors, sizes, isNew: !!p.isNew, images: p.images || [], oos, na };
      });
      // Only categories with something on show, so menus and filters never lead to an empty page.
      const shown = new Set(products.map((p) => p.type));
      const categories = Object.fromEntries(Object.entries(data.categories).filter(([k]) => shown.has(k)).map(([k, v]) => [k, { en: v.en, he: v.he, shape: v.shape }]));
      return { currency: "ILS", sizes: data.sizes, categories, colors: data.colors, products };
    },

    // Apply a paid order once (keyed by the payment event id): record it and take the items out of stock,
    // in one transaction, with the stock change done by the database itself.
    async recordOrder(order) {
      if (data.orders.some((o) => o.eventId === order.eventId)) return false;
      const tracked = (order.lines || []).filter((l) => api.product(l.id)?.trackStock);
      const updated = new Map();
      if (db) {
        const fresh = await tx(async (c) => {
          const r = await insertOrder(c, order);
          if (!r.rowCount) return false;
          for (const l of tracked) {
            const k = `${l.c}|${l.s}`;
            const u = await c.query(
              `UPDATE pk_products SET data = jsonb_set(data, ARRAY['stock', $2::text], to_jsonb(COALESCE((data->'stock'->>$2)::int, 0) - $3::int)),
               updated_at = now() WHERE id = $1 RETURNING data`, [l.id, k, l.q]);
            if (u.rows[0]) updated.set(l.id, u.rows[0].data);
          }
          return true;
        });
        if (!fresh) return false;
      } else for (const l of tracked) {
        const p = structuredClone(updated.get(l.id) || api.product(l.id)), k = `${l.c}|${l.s}`;
        p.stock[k] = Number(p.stock[k] || 0) - l.q; updated.set(l.id, p);
      }
      for (const [id, p] of updated) data.products[data.products.findIndex((x) => x.id === id)] = p;
      for (const l of tracked) if (api.stockOf(api.product(l.id), l.c, l.s) < 0) order.flags = [...(order.flags || []), `oversold:${l.id}:${l.c}|${l.s}`];
      if (order.flags && db) await db.query("UPDATE pk_orders SET data = $2 WHERE event_id = $1", [order.eventId, JSON.stringify(order)]);
      data.orders.unshift(order);
      if (data.orders.length > MAX_ORDERS_IN_MEMORY) data.orders.length = MAX_ORDERS_IN_MEMORY;
      return true;
    },

    async replaceProduct(input, existingId) {
      const p = validateProduct(input, data);
      const i = data.products.findIndex((x) => x.id === (existingId || p.id));
      if (existingId && i < 0) throw new Error("not_found");
      if (!existingId && i >= 0) throw new Error("id_taken");
      if (p.style && data.products.some((x, j) => j !== i && x.style === p.style)) throw new Error("style_taken");
      const next = i >= 0 ? { ...p, id: data.products[i].id } : p;
      const pos = i >= 0 ? i : data.products.length;
      if (db) await saveProduct(db, next, pos);
      if (i >= 0) data.products[i] = next; else data.products.push(next);
      return next;
    },
    async deleteProduct(id) {
      const i = data.products.findIndex((x) => x.id === id);
      if (i < 0) throw new Error("not_found");
      if (db) await db.query("DELETE FROM pk_products WHERE id = $1", [id]);
      data.products.splice(i, 1);
    },
    async setColors(colors) {
      const next = { ...data, colors: validateColors(colors, data) };
      if (db) await saveSettings(db, next);
      data.colors = next.colors;
    },
    async setCategories(categories, sizes) {
      const r = validateCategories(categories, sizes, data);
      if (db) await saveSettings(db, { ...data, ...r });
      data.categories = r.categories; data.sizes = r.sizes;
    },
    async setOrderStatus(ref, status) {
      const o = data.orders.find((x) => x.ref === ref);
      if (!o) throw new Error("not_found");
      if (!["new", "shipped", "done", "cancelled"].includes(status)) throw new Error("bad_status");
      if (db) await db.query("UPDATE pk_orders SET status = $2 WHERE event_id = $1", [o.eventId, status]);
      o.status = status; return o;
    },
    // Restore a backup: replaces the catalog (categories, sizes, colors, products); orders in the file are added, never removed.
    async importAll(next) {
      const m = migrate(structuredClone(next));
      validateAll(m);
      const known = new Set(data.orders.map((o) => o.eventId));
      const newOrders = (m.orders || []).filter((o) => o?.eventId && !known.has(o.eventId) && o.at);
      if (db) await tx(async (c) => {
        await saveSettings(c, m);
        await c.query("DELETE FROM pk_products");
        for (const [i, p] of m.products.entries()) await saveProduct(c, p, i);
        for (const o of newOrders) await insertOrder(c, o);
      });
      data = { ...m, orders: [...newOrders, ...data.orders].sort((a, b) => String(b.at).localeCompare(String(a.at))) };
    },

    // Product images live in the database too, so nothing depends on the container's disk.
    async putUpload(name, type, buf) {
      if (db) await db.query("INSERT INTO pk_uploads (name, type, data) VALUES ($1, $2, $3)", [name, type, buf]);
      else memUploads.set(name, { type, data: buf });
    },
    async getUpload(name) {
      if (!db) return memUploads.get(name) || null;
      const r = await db.query("SELECT type, data FROM pk_uploads WHERE name = $1", [name]);
      return r.rows[0] || null;
    },
    async deleteUpload(name) {
      if (db) await db.query("DELETE FROM pk_uploads WHERE name = $1", [name]); else memUploads.delete(name);
    },
  };
  return api;
}

export const normEmail = (e) => {
  const s = String(e ?? "").trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(s) && s.length <= 120 ? s : "";
};
const customerFrom = (email, raw = {}, at) => ({
  email, name: txt(raw.name, 100), phone: txt(raw.phone, 20), address: txt(raw.address, 100), city: txt(raw.city, 60),
  lang: raw.lang === "en" ? "en" : "he", createdAt: at,
});

function seed(seedFile) {
  const c = JSON.parse(readFileSync(seedFile, "utf8").replace(/^window\.PEACOCK_CATALOG=/, "").replace(/;\s*$/, ""));
  const categories = Object.fromEntries(Object.entries(c.categories).map(([k, v]) => [k, { en: v.en, he: v.he, shape: SHAPES.includes(k) ? k : "coat" }]));
  return {
    version: 1, categories, sizes: c.sizes, colors: c.colors,
    products: c.products.map((p) => ({ ...p, sizes: [], active: true, images: [], trackStock: false, stock: {}, na: [] })),
    orders: [],
  };
}
function migrate(d) {
  d.version ??= 1; d.orders ??= []; d.products ??= []; d.colors ??= {}; d.categories ??= {}; d.sizes ??= {};
  for (const p of d.products) { p.images ??= []; p.stock ??= {}; p.trackStock ??= false; p.active ??= true; p.sizes ??= []; p.na ??= [];
    // Products saved before the model number was a field carry it in their id (skirt-272101a).
    p.style ??= (/(?:^|-)(\d{4,12}[a-z]?)$/.exec(p.id)?.[1] || "").toUpperCase(); }
  return d;
}

// ---------- validation ----------
const txt = (v, max, req) => {
  const s = String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);
  if (req && !s) throw new Error("missing_text");
  return s;
};
const bi = (o, max, req) => ({ en: txt(o?.en, max, req), he: txt(o?.he, max, req) });

export function validateProduct(p, data) {
  const id = String(p?.id ?? "").trim().toLowerCase();
  if (!KEY_RE.test(id)) throw new Error("bad_id");
  if (!data.categories[p.type]) throw new Error("bad_category");
  const style = String(p.style ?? "").replace(/[\s-]/g, "").toUpperCase();
  if (style && !STYLE_RE.test(style)) throw new Error("bad_style");
  const price = Math.round(Number(p.price));
  if (!Number.isFinite(price) || price < 100 || price > 100_000_00) throw new Error("bad_price");
  const colors = [...new Set((p.colors || []).map(String))];
  if (!colors.length || colors.some((c) => !data.colors[c])) throw new Error("bad_colors");
  const sizes = [...new Set((p.sizes || []).map((s) => txt(s, 12)).filter(Boolean))];
  const allSizes = sizes.length ? sizes : data.sizes[p.type] || [];
  if (!allSizes.length) throw new Error("bad_sizes");
  const combos = new Set(colors.flatMap((c) => allSizes.map((s) => `${c}|${s}`)));
  const na = [...new Set((p.na || []).map(String))].filter((k) => combos.has(k));
  const stock = {};
  for (const c of colors) for (const s of allSizes) {
    if (na.includes(`${c}|${s}`)) continue;
    const n = Math.max(0, Math.min(100000, Math.floor(Number(p.stock?.[`${c}|${s}`] || 0))));
    stock[`${c}|${s}`] = n;
  }
  // Two picture sets per product: the garment on its own (no "set"), and the garment as worn (set: "worn").
  const images = (p.images || []).slice(0, 24).map((im) => {
    const url = String(im?.url || "");
    if (!/^\/uploads\/[a-z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(url)) throw new Error("bad_image");
    const color = im.color && colors.includes(im.color) ? im.color : null;
    return im.set === "worn" ? { url, color, set: "worn" } : { url, color };
  });
  return { id, style, name: bi(p.name, 120, true), desc: bi(p.desc, 2000, false), type: p.type, price, colors,
    sizes, isNew: !!p.isNew, active: p.active !== false, trackStock: !!p.trackStock, stock, na, images };
}
export function validateColors(colors, data) {
  const out = {};
  for (const [k, v] of Object.entries(colors || {})) {
    if (!KEY_RE.test(k)) throw new Error("bad_key");
    if (!/^#[0-9a-f]{6}$/i.test(v?.hex || "")) throw new Error("bad_hex");
    out[k] = { name: bi(v.name, 40, true), hex: v.hex.toLowerCase() };
  }
  const used = new Set(data.products.flatMap((p) => p.colors));
  for (const k of used) if (!out[k]) throw new Error("color_in_use:" + k);
  return out;
}
export function validateCategories(categories, sizes, data) {
  const cats = {}, sz = {};
  for (const [k, v] of Object.entries(categories || {})) {
    if (!KEY_RE.test(k)) throw new Error("bad_key");
    cats[k] = { ...bi(v, 40, true), shape: SHAPES.includes(v.shape) ? v.shape : "coat" };
    const list = [...new Set((sizes?.[k] || []).map((s) => txt(s, 12)).filter(Boolean))];
    if (!list.length) throw new Error("bad_sizes:" + k);
    sz[k] = list;
  }
  const used = new Set(data.products.map((p) => p.type));
  for (const k of used) if (!cats[k]) throw new Error("category_in_use:" + k);
  return { categories: cats, sizes: sz };
}
function validateAll(d) {
  validateCategories(d.categories, d.sizes, { products: [] });
  validateColors(d.colors, { products: [] });
  d.products = d.products.map((p) => validateProduct(p, d));
  if (new Set(d.products.map((p) => p.id)).size !== d.products.length) throw new Error("duplicate_id");
  const styles = d.products.map((p) => p.style).filter(Boolean);
  if (new Set(styles).size !== styles.length) throw new Error("style_taken");
}
