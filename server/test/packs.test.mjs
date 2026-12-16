// Product packs: added once to the store, never overwriting admin edits, never brought back after a delete.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createStore } from "../store.mjs";

const seedFile = fileURLToPath(new URL("../../site/catalog.js", import.meta.url));
const packsDir = fileURLToPath(new URL("../packs/", import.meta.url));
const url = process.env.TEST_DATABASE_URL || "";

test("the summer 2027 skirts pack adds its category, colors, products and images", async () => {
  const s = await createStore({ databaseUrl: "", seedFile, packsDir });
  const ids = s.data.products.filter((p) => p.type === "skirt").map((p) => p.id);
  assert.deepEqual(ids, ["skirt-272101", "skirt-272102", "skirt-272103"]);
  const cat = s.publicCatalog();
  assert.equal(cat.categories.skirt.he, "חצאיות");
  const p = cat.products.find((x) => x.id === "skirt-272101");
  assert.deepEqual(p.sizes, ["XS", "S", "M", "L", "XL", "2XL"]);
  assert.deepEqual(p.na, ["washed-black|XL", "washed-black|2XL"]);
  assert.equal(p.images.length, 3);
  assert.ok(await s.getUpload("ss27-272101a.jpg"));
  assert.ok(s.data.products.some((x) => x.id === "p1"), "existing products stay");
});

test("on a database the pack is applied once and a deleted product stays deleted", { skip: !url }, async () => {
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: url }); await c.connect();
  await c.query("DROP TABLE IF EXISTS pk_settings, pk_products, pk_orders, pk_uploads"); await c.end();
  const a = await createStore({ databaseUrl: url, seedFile }); // an already-running site, before the pack existed
  await a.replaceProduct({ ...a.product("p1"), price: 123400 }, "p1"); await a.close();
  const b = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.equal(b.product("p1").price, 123400);
  assert.equal(b.product("skirt-272102").images[0].url, "/uploads/ss27-272102a.jpg");
  assert.ok((await b.getUpload("ss27-272102a.jpg")).data.length > 1000);
  await b.deleteProduct("skirt-272102"); await b.close();
  const d = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.equal(d.product("skirt-272102"), undefined);
  assert.ok(d.product("skirt-272101"));
  assert.equal(d.data.products.filter((p) => p.type === "skirt").length, 2);
  await d.close();
});
