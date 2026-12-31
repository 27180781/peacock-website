// Product packs: added once to the store, never overwriting admin edits, never brought back after a delete.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createStore } from "../store.mjs";

const seedFile = fileURLToPath(new URL("../../site/catalog.js", import.meta.url));
const packsDir = fileURLToPath(new URL("../packs/", import.meta.url));
const url = process.env.TEST_DATABASE_URL || "";
const SKIRTS = ["272101a", "272101b", "272101c", "272102a", "272102b", "272103a", "272103b", "272103c"].map((s) => "skirt-" + s);

test("the summer 2027 skirts pack adds one product per style and color, with its image", async () => {
  const s = await createStore({ databaseUrl: "", seedFile, packsDir });
  assert.deepEqual(s.data.products.filter((p) => p.type === "skirt").map((p) => p.id), SKIRTS);
  const cat = s.publicCatalog();
  assert.equal(cat.categories.skirt.he, "חצאיות");
  const p = cat.products.find((x) => x.id === "skirt-272101a");
  assert.deepEqual(p.colors, ["washed-black"]);
  assert.deepEqual(p.sizes, ["XS", "S", "M", "L"]);
  assert.deepEqual(p.images.filter((i) => !i.set), [{ url: "/uploads/ss27cat-272101a.jpg", color: "washed-black" }], "the catalogue photo replaces the earlier ones");
  assert.match(p.name.he, /שחור חלק$/);
  assert.match(p.name.en, /solid black$/);
  assert.deepEqual(cat.colors["washed-black"], { name: { en: "Solid black", he: "שחור חלק" }, hex: "#1c1c1c" });
  assert.ok(await s.getUpload("ss27hd-272101a.jpg"));
  assert.ok(s.data.products.some((x) => x.id === "p1"), "existing products stay");
});

test("on a live database the pack replaces the combined skirts once, and a deleted product stays deleted", { skip: !url }, async () => {
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: url }); await c.connect();
  await c.query("DROP TABLE IF EXISTS pk_settings, pk_products, pk_orders, pk_uploads"); await c.end();
  // The site as it was: the first skirts pack applied, with one product holding three colors.
  const a = await createStore({ databaseUrl: url, seedFile });
  await a.setColors({ ...a.data.colors, "washed-black": { name: { en: "Washed black", he: "שחור שטוף" }, hex: "#2b2b2d" } });
  await a.setCategories({ ...a.data.categories, skirt: { en: "Skirts", he: "חצאיות", shape: "skirt" } }, { ...a.data.sizes, skirt: ["XS", "S", "M", "L", "XL", "2XL"] });
  await a.replaceProduct({ id: "skirt-272101", name: { en: "x", he: "x" }, type: "skirt", price: 48000, colors: ["washed-black"] });
  await a.replaceProduct({ ...a.product("p1"), price: 123400 }, "p1"); await a.close();
  const c2 = new pg.Client({ connectionString: url }); await c2.connect();
  await c2.query(`INSERT INTO pk_settings (key, value) VALUES ('packs', '["ss27-skirts"]')`); await c2.end();

  const b = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.equal(b.product("skirt-272101"), undefined, "the combined product is gone");
  assert.deepEqual(b.data.products.filter((p) => p.type === "skirt").map((p) => p.id), SKIRTS);
  assert.equal(b.product("p1").price, 123400);
  assert.equal(b.product("skirt-272103c").images[0].url, "/uploads/ss27cat-272103c.jpg");
  assert.ok((await b.getUpload("ss27hd-272102a.jpg")).data.length > 1000);
  await b.deleteProduct("skirt-272102a"); await b.close();

  const d = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.equal(d.product("skirt-272102a"), undefined);
  assert.equal(d.data.products.filter((p) => p.type === "skirt").length, 7);
  await d.replaceProduct({ ...d.product("skirt-272101b"), price: 50000 }, "skirt-272101b");
  assert.equal(d.product("skirt-272101b").images[0].url, "/uploads/ss27hd-272101b.jpg");
  await d.close();
  const e = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.equal(e.product("skirt-272101b").price, 50000, "an admin edit after the photos is kept");
  await e.close();
});

test("the sharper photos swap only the earlier photo: other pictures and admin replacements stay", { skip: !url }, async () => {
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: url }); await c.connect();
  await c.query("DROP TABLE IF EXISTS pk_settings, pk_products, pk_orders, pk_uploads"); await c.end();
  const a = await createStore({ databaseUrl: url, seedFile, packsDir });
  const set = (id, images) => a.replaceProduct({ ...a.product(id), images }, id);
  await set("skirt-272101a", [{ url: "/uploads/mine.jpg", color: null }, { url: "/uploads/ss27p-272101a.jpg", color: "washed-black" }]);
  await set("skirt-272101b", [{ url: "/uploads/own.jpg", color: null }]);
  await a.db.query("UPDATE pk_settings SET value = value - 'ss27-skirts-photos-hd' WHERE key = 'packs'"); await a.close();
  const b = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.deepEqual(b.product("skirt-272101a").images.map((i) => i.url), ["/uploads/mine.jpg", "/uploads/ss27hd-272101a.jpg"]);
  assert.deepEqual(b.product("skirt-272101b").images.map((i) => i.url), ["/uploads/own.jpg"]);
  await b.close();
});

test("the worn pictures join the second set beside the garment photo, and never over the admin's own", async () => {
  const s = await createStore({ databaseUrl: "", seedFile, packsDir });
  assert.deepEqual(s.product("skirt-272102b").images, [
    { url: "/uploads/ss27hd-272102b.jpg", color: "denim" },
    { url: "/uploads/ss27w-272102b.jpg", color: "denim", set: "worn" },
  ]);
  assert.ok(await s.getUpload("ss27w-272102b.jpg"));
  assert.equal(s.product("skirt-272103b").images.length, 1, "no matching photo: garment only");
});

test("the Solid Black skirts show the catalogue pictures in both sets, and the other skirts keep theirs", async () => {
  const s = await createStore({ databaseUrl: "", seedFile, packsDir });
  for (const [code, color] of [["272101a", "washed-black"], ["272102a", "black"], ["272103c", "black"]]) {
    assert.deepEqual(s.product("skirt-" + code).images, [
      { url: `/uploads/ss27cat-${code}.jpg`, color },
      { url: `/uploads/ss27catw-${code}.jpg`, color, set: "worn" },
    ]);
    for (const f of ["ss27cat-", "ss27catw-"]) assert.ok(await s.getUpload(`${f}${code}.jpg`));
  }
  assert.deepEqual(s.product("skirt-272101b").images.map((i) => i.url), ["/uploads/ss27hd-272101b.jpg", "/uploads/ss27w-272101ab.jpg"]);
});

test("on a live site the Solid Black pack renames 272101A once, and an admin's own name is kept", { skip: !url }, async () => {
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: url }); await c.connect();
  await c.query("DROP TABLE IF EXISTS pk_settings, pk_products, pk_orders, pk_uploads"); await c.end();
  const old = { en: "Six-panel A-line skirt with belt, washed black", he: "חצאית A שישה פאנלים עם חגורה – שחור שטוף" };
  const again = async (s, name) => {
    await s.replaceProduct({ ...s.product("skirt-272101a"), name }, "skirt-272101a");
    await s.setColors({ ...s.data.colors, "washed-black": { name: { en: "Washed black", he: "שחור שטוף" }, hex: "#2b2b2d" } });
    await s.db.query("UPDATE pk_settings SET value = value - 'ss27-solid-black' WHERE key = 'packs'"); await s.close();
    return createStore({ databaseUrl: url, seedFile, packsDir });
  };
  let s = await again(await createStore({ databaseUrl: url, seedFile, packsDir }), old);
  await s.close(); s = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.match(s.product("skirt-272101a").name.he, /שחור חלק$/);
  assert.equal(s.data.colors["washed-black"].name.he, "שחור חלק");
  s = await again(s, { en: "Mine", he: "שלי" });
  assert.equal(s.product("skirt-272101a").name.he, "שלי");
  await s.close();
});

test("a worn picture uploaded in admin before the pack stays the only one", { skip: !url }, async () => {
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: url }); await c.connect();
  await c.query("DROP TABLE IF EXISTS pk_settings, pk_products, pk_orders, pk_uploads"); await c.end();
  const a = await createStore({ databaseUrl: url, seedFile, packsDir });
  const mine = [{ url: "/uploads/mine.jpg", color: "black", set: "worn" }];
  await a.replaceProduct({ ...a.product("skirt-272102a"), images: mine }, "skirt-272102a");
  await a.replaceProduct({ ...a.product("skirt-272102b"), images: [a.product("skirt-272102b").images[0]] }, "skirt-272102b");
  await a.db.query("UPDATE pk_settings SET value = value - 'ss27-skirts-worn' WHERE key = 'packs'"); await a.close();
  const b = await createStore({ databaseUrl: url, seedFile, packsDir });
  assert.deepEqual(b.product("skirt-272102a").images, mine);
  assert.deepEqual(b.product("skirt-272102b").images.map((i) => i.url), ["/uploads/ss27hd-272102b.jpg", "/uploads/ss27w-272102b.jpg"]);
  await b.close();
});
