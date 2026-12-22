// Skirts only for now: other products are hidden, never deleted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createStore } from "../store.mjs";

const seedFile = fileURLToPath(new URL("../../site/catalog.js", import.meta.url));
const packsDir = fileURLToPath(new URL("../packs/", import.meta.url));

test("the site shows skirts only; other products are kept hidden and bring their category back when shown", async () => {
  const s = await createStore({ databaseUrl: "", seedFile, packsDir });
  let cat = s.publicCatalog();
  assert.deepEqual(Object.keys(cat.categories), ["skirt"]);
  assert.equal(cat.products.length, 8);
  assert.ok(cat.products.every((p) => p.type === "skirt"));
  assert.equal(s.data.products.filter((p) => p.active === false).length, 12);
  assert.ok(s.data.categories.coat, "the category itself is kept");
  await s.replaceProduct({ ...s.product("p1"), active: true }, "p1");
  cat = s.publicCatalog();
  assert.deepEqual(Object.keys(cat.categories).sort(), ["coat", "skirt"]);
});

test("on a live database products are hidden once, and one shown again in admin stays shown", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: databaseUrl }); await c.connect();
  await c.query("DROP TABLE IF EXISTS pk_settings, pk_products, pk_orders, pk_uploads"); await c.end();
  const a = await createStore({ databaseUrl, seedFile }); // the site as it was, before the pack
  assert.equal(a.product("p1").active, true);
  await a.close();
  const b = await createStore({ databaseUrl, seedFile, packsDir });
  await b.replaceProduct({ ...b.product("p2"), active: true }, "p2"); await b.close();
  const d = await createStore({ databaseUrl, seedFile, packsDir });
  assert.equal(d.product("p1").active, false);
  assert.equal(d.product("p2").active, true);
  await d.close();
});
