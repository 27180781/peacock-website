// Address lookup for the checkout: Israeli cities and streets (official lists, free), or Google Places (API key set in admin).
// Cities come from a copy kept in the repository (server/data/il-cities.json, from data.gov.il).
// Streets are read per city from data.gov.il and kept in memory. Google is called from the server, so the key never reaches the browser.
import { readFileSync } from "node:fs";

const CITIES_FILE = new URL("./data/il-cities.json", import.meta.url);
// Larger towns come first in suggestions ("תל" → תל אביב before תל עדשים).
const MAJOR = ["ירושלים","תל אביב - יפו","חיפה","ראשון לציון","פתח תקווה","אשדוד","נתניה","באר שבע","בני ברק","חולון","רמת גן","אשקלון","רחובות","בת ים","בית שמש","כפר סבא","הרצליה","חדרה","מודיעין-מכבים-רעות","לוד","רמלה","רעננה","מודיעין עילית","רהט","הוד השרון","גבעתיים","קרית אתא","נהריה","ביתר עילית","אום אל-פחם","קרית גת","אילת","ראש העין","עפולה","נס ציונה","עכו","אלעד","רמת השרון","כרמיאל","יבנה","טבריה","טייבה","קרית מוצקין","שפרעם","נוף הגליל","קרית ים","קרית ביאליק","אור יהודה","צפת","דימונה","יקנעם עילית","קרית שמונה","סח'נין","נתיבות","אופקים","שדרות","גבעת שמואל","טירת כרמל","מעלה אדומים","אריאל","קרית מלאכי","יהוד-מונוסון","עראבה","כפר קאסם","קרית אונו","זכרון יעקב","גדרה","גן יבנה","באר יעקב","כפר יונה","קצרין","מגדל העמק","מעלות-תרשיחא","ערד","ירוחם","מצפה רמון","קרית ארבע","אפרת","עמנואל","קדומים","צור הדסה","מבשרת ציון","קרית יערים","תל מונד","אבן יהודה","שוהם","גני תקווה","סביון","קרית עקרון","מזכרת בתיה","פרדס חנה-כרכור","אור עקיבא","בנימינה-גבעת עדה","נשר","עתלית","רכסים","קרית טבעון"];
const STREETS_RESOURCE = "9ad3862c-8391-4b2f-84a4-2d4c68625f4b";

// Comparable form of a place name: no punctuation or spaces, common spelling variants folded.
export const normPlace = (s) => String(s ?? "").toLowerCase()
  .replace(/[֑-ׇ]/g, "")              // niqqud
  .replace(/[\s"'`׳״\-–—.,()]/g, "")
  .replace(/יי/g, "י").replace(/וו/g, "ו")
  .replace(/^תא$/, "תלאביב");

export function createAddress({ getSettings, dataGovBase = "https://data.gov.il", googleBase = "https://places.googleapis.com" }) {
  const raw = JSON.parse(readFileSync(CITIES_FILE, "utf8")).cities;
  const rank = new Map(MAJOR.map((n, i) => [n, i]));
  const cities = raw.map(([he, en, district]) => ({ he, en, district, k: normPlace(he), ke: normPlace(en), r: rank.get(he) ?? 1e4 }))
    .sort((a, b) => a.r - b.r || a.he.localeCompare(b.he, "he"));
  const byKey = new Map();
  for (const c of cities) { byKey.set(c.k, c); if (c.ke && !byKey.has(c.ke)) byKey.set(c.ke, c); }
  const districts = [...new Set(cities.map((c) => c.district).filter(Boolean))].sort((a, b) => a.localeCompare(b, "he"));

  // The official city for a name the customer typed (Hebrew or English), or null.
  function findCity(name) {
    const k = normPlace(name);
    if (!k) return null;
    if (byKey.has(k)) return byKey.get(k);
    // "תל אביב" → "תל אביב - יפו": a unique official name that starts with what was typed.
    if (k.length >= 4) {
      const hits = cities.filter((c) => c.k.startsWith(k) || (c.ke && c.ke.startsWith(k)));
      if (hits.length === 1) return hits[0];
    }
    return null;
  }

  function searchCities(q, limit = 8) {
    const k = normPlace(q);
    if (!k) return [];
    const starts = [], has = [];
    for (const c of cities) {
      if (c.k.startsWith(k) || c.ke.startsWith(k)) starts.push(c);
      else if (k.length >= 2 && (c.k.includes(k) || c.ke.includes(k))) has.push(c);
    }
    return [...starts, ...has].slice(0, limit).map(({ he, en, district }) => ({ he, en, district }));
  }

  // Streets of one city, fetched once from data.gov.il and kept for a day.
  const streetCache = new Map();
  async function streetsOf(cityHe) {
    const hit = streetCache.get(cityHe);
    if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.list;
    const url = new URL("/api/3/action/datastore_search", dataGovBase);
    url.searchParams.set("resource_id", STREETS_RESOURCE);
    url.searchParams.set("filters", JSON.stringify({ "שם_ישוב": cityHe }));
    url.searchParams.set("limit", "5000");
    url.searchParams.set("fields", "שם_רחוב");
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error("streets " + r.status);
    const d = await r.json();
    const list = [...new Set((d.result?.records || []).map((x) => String(x["שם_רחוב"] || "").trim()).filter(Boolean))]
      .filter((s) => s !== cityHe).sort((a, b) => a.localeCompare(b, "he"));
    if (streetCache.size > 300) streetCache.clear();
    streetCache.set(cityHe, { at: Date.now(), list });
    return list;
  }
  async function searchStreets(cityName, q, limit = 8) {
    const city = findCity(cityName);
    const k = normPlace(q);
    if (!city || !k) return [];
    const list = await streetsOf(city.he);
    const starts = list.filter((s) => normPlace(s).startsWith(k));
    const has = list.filter((s) => !normPlace(s).startsWith(k) && normPlace(s).includes(k));
    return [...starts, ...has].slice(0, limit);
  }

  // Google Places API (New): suggestions while typing, then the chosen address split into its parts.
  const googleKey = () => String(getSettings()?.address?.googleKey || "").trim();
  async function googleSuggest(q, session, lang) {
    const key = googleKey();
    if (!key || String(q).trim().length < 3) return [];
    const r = await fetch(`${googleBase}/v1/places:autocomplete`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ input: String(q).slice(0, 120), sessionToken: session || undefined, languageCode: lang === "en" ? "en" : "he", includedRegionCodes: ["il"] }),
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error("google " + r.status);
    const d = await r.json();
    return (d.suggestions || []).map((s) => s.placePrediction).filter(Boolean).map((p) => ({
      id: p.placeId, main: p.structuredFormat?.mainText?.text || p.text?.text || "", secondary: p.structuredFormat?.secondaryText?.text || "",
    }));
  }
  async function googlePlace(id, session) {
    const key = googleKey();
    if (!key || !/^[A-Za-z0-9_-]{10,300}$/.test(String(id))) return null;
    const u = new URL(`/v1/places/${id}`, googleBase);
    u.searchParams.set("languageCode", "he");
    if (session) u.searchParams.set("sessionToken", session);
    const r = await fetch(u, { headers: { "x-goog-api-key": key, "x-goog-fieldmask": "addressComponents,formattedAddress" }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error("google " + r.status);
    const d = await r.json();
    const part = (t) => (d.addressComponents || []).find((c) => (c.types || []).includes(t))?.longText || "";
    const cityRaw = part("locality") || part("administrative_area_level_2");
    const city = findCity(cityRaw);
    return { street: part("route"), number: part("street_number"), city: city?.he || cityRaw, zip: part("postal_code"), formatted: d.formattedAddress || "" };
  }

  return { findCity, searchCities, searchStreets, googleSuggest, googlePlace, districts, cities };
}
