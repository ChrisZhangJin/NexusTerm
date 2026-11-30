import assert from "node:assert/strict";
import test from "node:test";
import { addFavorite, favoriteKey, loadFavorites, removeFavorite, updateLocalFavorites } from "../../src/lib/localFavorites";

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  get length() { return store.size; },
} as Storage;

test("Windows favorites deduplicate without rewriting paths used for navigation", () => {
  assert.equal(favoriteKey("c:/", true), favoriteKey("C:\\", true));
  assert.notEqual(favoriteKey("C:", true), favoriteKey("C:\\", true));
  assert.deepEqual(addFavorite(["C:\\Users\\Me"], "c:/users/me/", true), ["c:/users/me/"]);
  assert.deepEqual(removeFavorite(["C:\\Work", "D:\\Data"], "c:/work", true), ["D:\\Data"]);
  assert.equal(favoriteKey("//server/share/", true), favoriteKey("\\\\Server\\Share", true));
});

test("POSIX favorites stay case-sensitive and keep spaces, backslashes and root", () => {
  assert.equal(favoriteKey("/", false), "/");
  assert.deepEqual(addFavorite(["/tmp/A"], "/tmp/a/", false), ["/tmp/a/", "/tmp/A"]);
  assert.deepEqual(addFavorite([], "/tmp/a\\ ", false), ["/tmp/a\\ "]);
  assert.deepEqual(addFavorite([], "", false), []);
});

test("favorites write through to storage and tolerate invalid or duplicate saved data", () => {
  updateLocalFavorites("/tmp/work", false);
  assert.deepEqual(loadFavorites(false), ["/tmp/work"]);
  updateLocalFavorites("/tmp/work", true);
  assert.deepEqual(loadFavorites(false), []);
  store.set("nx.fileManager.localFavorites.v1", JSON.stringify(["D:\\Data", false, "d:/data/", "C:\\"]));
  assert.deepEqual(loadFavorites(true), ["D:\\Data", "C:\\"]);
  store.set("nx.fileManager.localFavorites.v1", "{bad json");
  assert.deepEqual(loadFavorites(true), []);
});
