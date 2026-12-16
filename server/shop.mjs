// Shop rules set in admin: address lookup, shipping zones (price, delivery time, free shipping) and automatic promotions.
// quote() is the one place that prices an order: the bag, the checkout and the payment all use it.

import { normPlace as norm } from "./address.mjs";

const ID_RE = /^[a-z0-9_-]{1,20}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_AG = 100_000_00;
export const PROMO_TYPES = ["percent", "amount", "bundle", "free_shipping"];
export const ADDRESS_PROVIDERS = ["israel", "google", "off"];

const txt = (v, max) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);
const bi = (o, max) => ({ he: txt(o?.he, max), en: txt(o?.en, max) });
const int = (v, min, max, d = min) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const agOrNull = (v) => (v === null || v === undefined || v === "" ? null : int(v, 0, MAX_AG));

// Settings for a shop that never saved any: one nationwide zone, priced from the old environment variables.
export function defaultShop({ shippingFee = 0, freeShippingOver = 100000 } = {}) {
  return {
    address: { provider: "israel", googleKey: "" },
    shipping: {
      cutoffHour: 13, fridayWorks: false,
      zones: [{
        id: "all", name: { he: "כל הארץ", en: "Nationwide" }, cities: [], districts: [], isDefault: true, active: true,
        methods: [{ id: "home", name: { he: "משלוח עד הבית", en: "Home delivery" }, price: shippingFee, daysMin: 1, daysMax: 3, freeOver: freeShippingOver || null, active: true }],
      }],
      pickup: { active: false, name: { he: "איסוף עצמי מהבוטיק", en: "Pick up at the boutique" }, address: { he: "", en: "" }, price: 0, daysMin: 0, daysMax: 1 },
    },
    promos: [],
    bar: { he: "", en: "" },
  };
}

// strict: refuse settings with a mistake (admin save). Not strict (loading saved settings): a promotion whose
// products or categories were deleted since is switched off instead.
export function validateShop(input, { categories = {}, products = [] } = {}, strict = true) {
  const s = input || {};
  let provider = ADDRESS_PROVIDERS.includes(s.address?.provider) ? s.address.provider : "israel";
  const googleKey = txt(s.address?.googleKey, 200);
  if (provider === "google" && !/^[A-Za-z0-9_-]{20,200}$/.test(googleKey)) { if (strict) throw new Error("bad_google_key"); provider = "israel"; }

  const seenZone = new Set();
  const zones = (s.shipping?.zones || []).slice(0, 50).map((z) => {
    const id = String(z?.id || "");
    if (!ID_RE.test(id) || seenZone.has(id)) throw new Error("bad_zone_id");
    seenZone.add(id);
    const name = bi(z.name, 60);
    if (!name.he) throw new Error("zone_name");
    const seenM = new Set();
    const methods = (z.methods || []).slice(0, 6).map((m) => {
      const mid = String(m?.id || "");
      if (!ID_RE.test(mid) || seenM.has(mid)) throw new Error("bad_method_id");
      seenM.add(mid);
      const mname = bi(m.name, 60);
      if (!mname.he) throw new Error("method_name:" + name.he);
      const daysMin = int(m.daysMin, 0, 60), daysMax = Math.max(daysMin, int(m.daysMax, 0, 60));
      return { id: mid, name: mname, price: int(m.price, 0, MAX_AG), daysMin, daysMax, freeOver: agOrNull(m.freeOver), active: m.active !== false };
    });
    const active = z.active !== false;
    if (active && !methods.some((m) => m.active)) throw new Error("zone_methods:" + name.he);
    return {
      id, name, active, isDefault: !!z.isDefault, methods,
      cities: [...new Set((z.cities || []).map((c) => txt(c, 60)).filter(Boolean))].slice(0, 2000),
      districts: [...new Set((z.districts || []).map((c) => txt(c, 60)).filter(Boolean))].slice(0, 60),
    };
  });
  if (zones.filter((z) => z.isDefault).length > 1) throw new Error("two_defaults");

  const pk = s.shipping?.pickup || {};
  const pDaysMin = int(pk.daysMin, 0, 60);
  const pickup = { active: !!pk.active, name: bi(pk.name, 60), address: bi(pk.address, 160), price: int(pk.price, 0, MAX_AG), daysMin: pDaysMin, daysMax: Math.max(pDaysMin, int(pk.daysMax, 0, 60)) };
  if (pickup.active && !pickup.name.he) throw new Error("pickup_name");

  const seenP = new Set();
  const promos = (s.promos || []).slice(0, 50).map((p) => {
    const id = String(p?.id || "");
    if (!ID_RE.test(id) || seenP.has(id)) throw new Error("bad_promo_id");
    seenP.add(id);
    if (!PROMO_TYPES.includes(p.type)) throw new Error("bad_promo_type");
    const name = bi(p.name, 80);
    if (!name.he) throw new Error("promo_name");
    const start = DATE_RE.test(p.start || "") ? p.start : "", end = DATE_RE.test(p.end || "") ? p.end : "";
    if (start && end && end < start) throw new Error("promo_dates:" + name.he);
    let value = 0, buy = 0;
    if (p.type === "percent") { value = int(p.value, 0, 100); if (!value) throw new Error("promo_value:" + name.he); }
    if (p.type === "amount") { value = int(p.value, 0, MAX_AG); if (!value) throw new Error("promo_value:" + name.he); }
    if (p.type === "bundle") { buy = int(p.buy, 2, 20, 2); value = int(p.value, 0, 100); if (!value) throw new Error("promo_value:" + name.he); }
    const scope = ["all", "categories", "products"].includes(p.scope) ? p.scope : "all";
    return {
      id, name, type: p.type, value, buy, active: p.active !== false, start, end,
      minSubtotal: int(p.minSubtotal, 0, MAX_AG), minItems: int(p.minItems, 0, 100),
      scope,
      categories: scope === "categories" ? [...new Set(p.categories || [])].filter((k) => categories[k]) : [],
      products: scope === "products" ? [...new Set(p.products || [])].filter((k) => products.some((x) => x.id === k)) : [],
      zones: p.type === "free_shipping" ? [...new Set(p.zones || [])].filter((z) => seenZone.has(z)) : [],
      combinable: !!p.combinable, showInBar: !!p.showInBar,
    };
  });
  for (const p of promos) if (p.scope !== "all" && !p.categories.length && !p.products.length) {
    if (strict) throw new Error("promo_scope:" + p.name.he);
    p.active = false;
  }

  return {
    address: { provider, googleKey },
    shipping: { cutoffHour: int(s.shipping?.cutoffHour, 0, 24, 13), fridayWorks: !!s.shipping?.fridayWorks, zones, pickup },
    promos, bar: bi(s.bar, 160),
  };
}

// ---------- dates (Israel time, business days Sunday to Thursday, Friday optional) ----------
function ilNow(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
const addDay = (iso, n = 1) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (iso) => new Date(iso + "T12:00:00Z").getUTCDay();
export const today = (now = new Date()) => ilNow(now).date;

export function eta(shipping, daysMin, daysMax, now = new Date()) {
  const work = (iso) => { const w = weekday(iso); return w <= 4 || (w === 5 && shipping.fridayWorks); };
  const { date, hour } = ilNow(now);
  // The day the order leaves: today before the cut-off hour on a working day, otherwise the next working day.
  let d = date;
  if (!work(d) || hour >= shipping.cutoffHour) { d = addDay(d); while (!work(d)) d = addDay(d); }
  const after = (n) => { let x = d; for (let i = 0; i < n; i++) { x = addDay(x); while (!work(x)) x = addDay(x); } return x; };
  return { from: after(daysMin), to: after(daysMax) };
}

// ---------- promotions ----------
export const promoLive = (p, day) => p.active && (!p.start || p.start <= day) && (!p.end || p.end >= day);
const eligible = (p, line) => p.scope === "all" || (p.scope === "categories" && p.categories.includes(line.type)) || (p.scope === "products" && p.products.includes(line.id));

function promoDiscount(p, lines) {
  const el = lines.filter((l) => eligible(p, l));
  const sub = el.reduce((a, l) => a + l.total, 0), items = el.reduce((a, l) => a + l.q, 0);
  if (!el.length || sub < p.minSubtotal || items < p.minItems) return 0;
  if (p.type === "percent") return Math.round((sub * p.value) / 100);
  if (p.type === "amount") return Math.min(p.value, sub);
  if (p.type === "bundle") {
    // Every N-th item, counted from the most expensive down, gets the discount: "buy 2, the cheaper one free".
    const units = el.flatMap((l) => Array(l.q).fill(l.unit)).sort((a, b) => b - a);
    let d = 0;
    for (let i = p.buy - 1; i < units.length; i += p.buy) d += Math.round((units[i] * p.value) / 100);
    return d;
  }
  return 0;
}

// ---------- the quote ----------
// lines: [{ id, type, q, unit, total }] priced by the server. findCity maps what the customer typed to the official city.
export function quote(shop, lines, { city = "", method = "", now = new Date(), findCity = () => null } = {}) {
  const day = today(now);
  const subtotal = lines.reduce((a, l) => a + l.total, 0);
  const live = shop.promos.filter((p) => promoLive(p, day));

  const found = live.filter((p) => p.type !== "free_shipping").map((p) => ({ p, amount: promoDiscount(p, lines) })).filter((x) => x.amount > 0);
  const best = found.filter((x) => !x.p.combinable).sort((a, b) => b.amount - a.amount)[0];
  const applied = [...found.filter((x) => x.p.combinable), ...(best ? [best] : [])];
  let discount = Math.min(subtotal, applied.reduce((a, x) => a + x.amount, 0));
  const promos = applied.map((x) => ({ id: x.p.id, name: x.p.name, amount: x.amount }));
  const goods = subtotal - discount;

  // Which zone: a zone that names the city, then one that names its district, then the default zone.
  const official = city ? findCity(city) : null;
  const cityName = official?.he || String(city || "").trim();
  const k = norm(cityName);
  const zones = shop.shipping.zones;
  let zone = null;
  if (k) zone = zones.find((z) => z.cities.some((c) => norm(c) === k))
    || (official?.district && zones.find((z) => z.districts.includes(official.district)))
    || zones.find((z) => z.isDefault) || null;
  else zone = zones.find((z) => z.isDefault) || null;
  const deliverable = !!zone && zone.active;

  const freeShipPromo = (zoneId) => live.find((p) => p.type === "free_shipping" && (!p.zones.length || p.zones.includes(zoneId))
    && goods >= p.minSubtotal && lines.filter((l) => eligible(p, l)).reduce((a, l) => a + l.q, 0) >= Math.max(1, p.minItems));
  const options = [];
  if (deliverable) for (const m of zone.methods.filter((m) => m.active)) {
    const byThreshold = m.freeOver !== null && goods >= m.freeOver;
    const promo = !byThreshold && m.price > 0 ? freeShipPromo(zone.id) : null;
    const free = m.price === 0 || byThreshold || !!promo;
    options.push({ key: `${zone.id}.${m.id}`, kind: "ship", name: m.name, base: m.price, price: free ? 0 : m.price,
      freeBy: m.price === 0 ? null : byThreshold ? "threshold" : promo ? "promo" : null, promo: promo ? { id: promo.id, name: promo.name } : null,
      freeOver: m.freeOver, daysMin: m.daysMin, daysMax: m.daysMax, eta: eta(shop.shipping, m.daysMin, m.daysMax, now) });
  }
  const pk = shop.shipping.pickup;
  if (pk.active) options.push({ key: "pickup", kind: "pickup", name: pk.name, address: pk.address, base: pk.price, price: pk.price,
    freeBy: null, daysMin: pk.daysMin, daysMax: pk.daysMax, eta: eta(shop.shipping, pk.daysMin, pk.daysMax, now) });

  const chosen = options.find((o) => o.key === method) || [...options].sort((a, b) => (a.kind === "pickup") - (b.kind === "pickup") || a.price - b.price)[0] || null;
  // How much more to spend for free delivery (for the bag: "₪120 more for free shipping").
  let freeShipIn = null;
  if (deliverable) {
    const gaps = zone.methods.filter((m) => m.active && m.price > 0 && m.freeOver !== null && goods < m.freeOver).map((m) => m.freeOver - goods);
    for (const p of live) if (p.type === "free_shipping" && (!p.zones.length || p.zones.includes(zone.id)) && goods < p.minSubtotal) gaps.push(p.minSubtotal - goods);
    const paidNow = options.some((o) => o.kind === "ship" && o.price > 0);
    if (paidNow && gaps.length) freeShipIn = Math.min(...gaps);
  }
  const shipping = chosen ? chosen.price : null;
  return {
    subtotal, discount, promos, goods,
    city: cityName, cityKnown: !!official, zone: zone ? { id: zone.id, name: zone.name } : null, deliverable, estimate: !k,
    options, method: chosen?.key || null, shipping, total: goods + (shipping || 0), freeShipIn,
  };
}

// Short text for the top bar: what the owner wrote, otherwise the promotions marked for it, otherwise the free-shipping threshold.
export function barText(shop, lang, now = new Date()) {
  if (shop.bar?.[lang]) return shop.bar[lang];
  const day = today(now);
  const names = shop.promos.filter((p) => p.showInBar && promoLive(p, day)).map((p) => p.name[lang] || p.name.he);
  if (names.length) return names.join(" · ");
  const def = shop.shipping.zones.find((z) => z.isDefault && z.active);
  const m = def?.methods.find((x) => x.active && x.freeOver !== null && x.price > 0);
  if (!m) return "";
  const v = (m.freeOver / 100).toLocaleString(lang === "he" ? "he-IL" : "en-US");
  return lang === "he" ? `משלוח חינם בהזמנה מעל ${v} ₪` : `Free shipping on orders over ₪${v}`;
}

// What the site needs to show shipping and promotions (no secrets).
export function publicShop(shop, now = new Date()) {
  const day = today(now);
  return {
    address: { provider: shop.address.provider === "google" && !shop.address.googleKey ? "israel" : shop.address.provider },
    bar: { he: barText(shop, "he", now), en: barText(shop, "en", now) },
    promos: shop.promos.filter((p) => promoLive(p, day)).map((p) => ({ id: p.id, name: p.name, type: p.type })),
    pickup: shop.shipping.pickup.active ? { name: shop.shipping.pickup.name, address: shop.shipping.pickup.address } : null,
  };
}
