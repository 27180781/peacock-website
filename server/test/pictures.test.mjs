// Two picture sets per product: the garment alone, and the garment as worn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createStore } from "../store.mjs";

const seedFile = fileURLToPath(new URL("../../site/catalog.js", import.meta.url));

test("a picture keeps its set through saving and reaches the site, and garment pictures are unchanged", async () => {
  const s = await createStore({ databaseUrl: "", seedFile });
  const p = s.product("p1"), c = p.colors[0];
  await s.replaceProduct({ ...p, images: [
    { url: "/uploads/a.jpg", color: c },
    { url: "/uploads/b.jpg", color: c, set: "worn" },
    { url: "/uploads/c.jpg", color: null, set: "other" },
  ] }, "p1");
  assert.deepEqual(s.publicCatalog().products.find((x) => x.id === "p1").images, [
    { url: "/uploads/a.jpg", color: c },
    { url: "/uploads/b.jpg", color: c, set: "worn" },
    { url: "/uploads/c.jpg", color: null },
  ]);
});
