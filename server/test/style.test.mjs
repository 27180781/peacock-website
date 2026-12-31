// The model number: a product's address on the site.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createStore } from "../store.mjs";

const seedFile = fileURLToPath(new URL("../../site/catalog.js", import.meta.url));
const packsDir = fileURLToPath(new URL("../packs/", import.meta.url));
const open = () => createStore({ databaseUrl: "", seedFile, packsDir });

test("the summer 2027 skirts are published with the catalog's model numbers", async () => {
  const s = await open();
  assert.deepEqual(s.publicCatalog().products.map((p) => p.style).sort(),
    ["272101A", "272101B", "272101C", "272102A", "272102B", "272103A", "272103B", "272103C"]);
});

test("products saved before the field existed get the number from their id, others stay without one", async () => {
  const s = await open();
  const d = structuredClone(s.data);
  for (const p of d.products) delete p.style;
  await s.importAll(d);
  assert.equal(s.product("skirt-272101a").style, "272101A");
  assert.equal(s.product("p1").style, "");
});

test("a model number is normalised, checked and unique", async () => {
  const s = await open();
  const p1 = s.product("p1");
  assert.equal((await s.replaceProduct({ ...p1, style: " 3051-b " }, "p1")).style, "3051B");
  assert.equal((await s.replaceProduct({ ...p1, style: "3051" }, "p1")).style, "3051");
  await assert.rejects(s.replaceProduct({ ...p1, style: "admin" }, "p1"), /bad_style/);
  await assert.rejects(s.replaceProduct({ ...p1, style: "272101a" }, "p1"), /style_taken/);
  assert.equal((await s.replaceProduct({ ...p1, style: "" }, "p1")).style, "");
});
