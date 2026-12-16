// Shipping zones, delivery dates and promotions (the rules behind the bag, the checkout and the payment amount).
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultShop, validateShop, quote, eta, barText } from "../shop.mjs";
import { createAddress } from "../address.mjs";

const address = createAddress({ getSettings: () => ({}) });
const findCity = address.findCity;
const catalog = { categories: { skirt: {}, coat: {} }, products: [{ id: "s1" }, { id: "c1" }] };
const line = (id, type, unit, q = 1) => ({ id, type, q, unit, total: unit * q });
// Wednesday 16.12.2026, 10:00 in Israel (08:00 UTC)
const WED = new Date("2026-12-16T08:00:00Z");

function shop(extra = {}) {
  const s = defaultShop({ shippingFee: 3900, freeShippingOver: 100000 });
  s.shipping.zones = [
    { id: "center", name: { he: "מרכז", en: "Center" }, cities: ["בני ברק"], districts: ["תל אביב"], active: true, isDefault: false,
      methods: [{ id: "home", name: { he: "עד הבית", en: "Home" }, price: 2900, daysMin: 1, daysMax: 2, freeOver: 50000 },
        { id: "exp", name: { he: "אקספרס", en: "Express" }, price: 5900, daysMin: 0, daysMax: 0, freeOver: null }] },
    { id: "all", name: { he: "שאר הארץ", en: "Rest" }, isDefault: true, active: true,
      methods: [{ id: "home", name: { he: "עד הבית", en: "Home" }, price: 3900, daysMin: 2, daysMax: 4, freeOver: 100000 }] },
    { id: "eilat", name: { he: "אילת", en: "Eilat" }, cities: ["אילת"], active: false, methods: [] },
  ];
  return validateShop({ ...s, ...extra }, catalog);
}

test("city picks its zone by name, then by district, then the default; a closed zone offers no delivery", () => {
  const s = shop();
  assert.equal(quote(s, [line("s1", "skirt", 30000)], { city: "בני ברק", findCity, now: WED }).zone.id, "center");
  const ta = quote(s, [line("s1", "skirt", 30000)], { city: "תל אביב", findCity, now: WED });
  assert.equal(ta.city, "תל אביב - יפו"); // the official name
  assert.equal(ta.zone.id, "center");     // by district
  assert.equal(quote(s, [line("s1", "skirt", 30000)], { city: "Haifa", findCity, now: WED }).zone.id, "all");
  const e = quote(s, [line("s1", "skirt", 30000)], { city: "אילת", findCity, now: WED });
  assert.equal(e.deliverable, false);
  assert.equal(e.options.length, 0);
  assert.equal(e.method, null);
});

test("price, free shipping over the zone threshold, chosen method and how much is left for free shipping", () => {
  const s = shop();
  const q = quote(s, [line("s1", "skirt", 30000)], { city: "בני ברק", findCity, now: WED });
  assert.equal(q.method, "center.home");
  assert.equal(q.shipping, 2900);
  assert.equal(q.total, 32900);
  assert.equal(q.freeShipIn, 20000);
  const exp = quote(s, [line("s1", "skirt", 30000)], { city: "בני ברק", method: "center.exp", findCity, now: WED });
  assert.equal(exp.shipping, 5900);
  const big = quote(s, [line("s1", "skirt", 60000)], { city: "בני ברק", findCity, now: WED });
  assert.equal(big.shipping, 0);
  assert.equal(big.options.find((o) => o.key === "center.home").freeBy, "threshold");
  assert.equal(big.options.find((o) => o.key === "center.exp").price, 5900);
});

test("delivery dates skip Friday and Saturday and respect the cut-off hour", () => {
  const sh = { cutoffHour: 13, fridayWorks: false };
  assert.deepEqual(eta(sh, 1, 2, WED), { from: "2026-12-17", to: "2026-12-20" }); // Thu, then Sun
  assert.deepEqual(eta(sh, 0, 0, new Date("2026-12-16T12:00:00Z")), { from: "2026-12-17", to: "2026-12-17" }); // 14:00: leaves tomorrow
  assert.deepEqual(eta(sh, 0, 0, new Date("2026-12-18T08:00:00Z")), { from: "2026-12-20", to: "2026-12-20" }); // Friday → Sunday
  assert.deepEqual(eta({ cutoffHour: 13, fridayWorks: true }, 1, 1, new Date("2026-12-17T08:00:00Z")), { from: "2026-12-18", to: "2026-12-18" });
});

test("promotions: percent on a category, 1+1, the best one wins unless combinable, dates and minimums", () => {
  const promos = [
    { id: "p10", type: "percent", name: { he: "10%" }, value: 10, scope: "categories", categories: ["skirt"] },
    { id: "bogo", type: "bundle", name: { he: "1+1" }, buy: 2, value: 100, scope: "all" },
    { id: "late", type: "amount", name: { he: "עתידי" }, value: 5000, start: "2027-01-01" },
  ];
  const s = shop({ promos });
  const lines = [line("s1", "skirt", 40000), line("c1", "coat", 30000)];
  const q = quote(s, lines, { city: "בני ברק", findCity, now: WED });
  assert.deepEqual(q.promos.map((p) => p.id), ["bogo"]); // 300 off beats 40 off
  assert.equal(q.discount, 30000);
  assert.equal(q.goods, 40000);
  const s2 = shop({ promos: promos.map((p) => (p.id === "p10" ? { ...p, combinable: true } : p)) });
  assert.equal(quote(s2, lines, { now: WED }).discount, 34000);
  const s3 = shop({ promos: [{ id: "m", type: "amount", name: { he: "100 מעל 800" }, value: 10000, minSubtotal: 80000 }] });
  assert.equal(quote(s3, lines, { now: WED }).discount, 0);
  assert.equal(quote(s3, [...lines, line("c1", "coat", 30000)], { now: WED }).discount, 10000);
});

test("a free shipping promotion makes delivery free in its zones only, and the bar shows it", () => {
  const s = shop({ promos: [{ id: "fs", type: "free_shipping", name: { he: "משלוח חינם במרכז", en: "Free delivery" }, minSubtotal: 20000, zones: ["center"], showInBar: true }] });
  const c = quote(s, [line("s1", "skirt", 25000)], { city: "בני ברק", findCity, now: WED });
  assert.equal(c.shipping, 0);
  assert.equal(c.options.find((o) => o.key === "center.home").freeBy, "promo");
  assert.equal(quote(s, [line("s1", "skirt", 25000)], { city: "חיפה", findCity, now: WED }).shipping, 3900);
  assert.equal(barText(s, "en", WED), "Free delivery");
  assert.equal(barText(shop(), "he", WED), "משלוח חינם בהזמנה מעל 1,000 ₪");
});

test("pickup is offered everywhere, also where there is no delivery", () => {
  const base = shop();
  const s = validateShop({ ...base, shipping: { ...base.shipping, pickup: { active: true, name: { he: "איסוף" }, price: 0, daysMin: 0, daysMax: 1 } } }, catalog);
  const e = quote(s, [line("s1", "skirt", 30000)], { city: "אילת", findCity, now: WED });
  assert.deepEqual(e.options.map((o) => o.key), ["pickup"]);
  assert.equal(quote(s, [line("s1", "skirt", 30000)], { city: "חיפה", findCity, now: WED }).method, "all.home"); // delivery first
});

test("settings are checked before saving", () => {
  const s = shop();
  assert.throws(() => validateShop({ ...s, address: { provider: "google", googleKey: "x" } }, catalog), /bad_google_key/);
  assert.throws(() => validateShop({ ...s, shipping: { ...s.shipping, zones: s.shipping.zones.map((z) => ({ ...z, isDefault: true })) } }, catalog), /two_defaults/);
  assert.throws(() => validateShop({ ...s, promos: [{ id: "a", type: "percent", name: { he: "x" }, value: 0 }] }, catalog), /promo_value/);
  assert.throws(() => validateShop({ ...s, promos: [{ id: "a", type: "percent", name: { he: "x" }, value: 5, scope: "products", products: ["gone"] }] }, catalog), /promo_scope/);
  // when loading saved settings, a promotion whose products were deleted is switched off instead
  const loaded = validateShop({ ...s, promos: [{ id: "a", type: "percent", name: { he: "x" }, value: 5, scope: "products", products: ["gone"] }] }, catalog, false);
  assert.equal(loaded.promos[0].active, false);
});

test("city names: official list in Hebrew and English, common spellings", () => {
  assert.equal(findCity("קריית אתא")?.he, "קרית אתא");
  assert.equal(findCity("tel aviv")?.he, "תל אביב - יפו");
  assert.equal(findCity("Jerusalem")?.he, "ירושלים");
  assert.equal(findCity("עיר שלא קיימת"), null);
  assert.equal(address.searchCities("תל")[0].he, "תל אביב - יפו");
});
