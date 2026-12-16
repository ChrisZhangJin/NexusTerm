/**
 * `lib/rightClick` 的判定表 + 偏好默认值：
 * 右键要么开 NexusTerm 菜单（且不能漏给程序，否则 tmux 会开隐形菜单吃掉粘贴文本），
 * 要么按 shiftMenu 的约定交给程序。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { decideRightClick, type RightClickMode } from "../../src/lib/rightClick";

test("menu 模式（默认）：右键只开菜单、一律不发给程序", () => {
  for (const shift of [false, true]) {
    assert.deepEqual(decideRightClick("menu", shift, 2), { forwardToApp: false, showMenu: true });
  }
});

test("shiftMenu：普通右键交给程序且不弹菜单，Shift+右键弹菜单且不交给程序", () => {
  assert.deepEqual(decideRightClick("shiftMenu", false, 2), { forwardToApp: true, showMenu: false });
  assert.deepEqual(decideRightClick("shiftMenu", true, 2), { forwardToApp: false, showMenu: true });
});

test("非右键（左键 / 中键）在两种模式下都原样放行、不开菜单", () => {
  for (const mode of ["menu", "shiftMenu"] as const) {
    for (const button of [0, 1]) {
      for (const shift of [false, true]) {
        assert.deepEqual(
          decideRightClick(mode, shift, button),
          { forwardToApp: true, showMenu: false },
          `${mode} button=${button} shift=${shift}`
        );
      }
    }
  }
});

test("未知的模式值按默认 menu 处理（旧数据 / 手改 localStorage）", () => {
  const bogus = "bogus" as RightClickMode;
  assert.deepEqual(decideRightClick(bogus, false, 2), { forwardToApp: false, showMenu: true });
});

// ——— 偏好：新字段的默认值，以及「存储里缺这个键」必须落回默认 ———
// lib/prefs 模块顶层会读 localStorage：先垫上、再写一份没有 rightClickMode 的旧数据，最后动态 import
const store = new Map<string, string>();
store.set("nx.prefs", JSON.stringify({ copyOnSelect: false })); // 旧版存的 prefs，没有新键
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, v),
  removeItem: (k) => void store.delete(k),
  clear: () => void store.clear(),
  key: () => null,
  get length() {
    return store.size;
  },
} as Storage;
const { DEFAULT_PREFS, getPrefs, setPrefs } = await import("../../src/lib/prefs");

test("默认偏好里 rightClickMode 是 menu", () => {
  assert.equal(DEFAULT_PREFS.rightClickMode, "menu");
});

test("存储里缺 rightClickMode 时落回默认 menu，setPrefs 改了立即生效", () => {
  assert.equal(getPrefs().rightClickMode, "menu");
  setPrefs({ rightClickMode: "shiftMenu" });
  assert.equal(getPrefs().rightClickMode, "shiftMenu");
  setPrefs({ rightClickMode: "menu" });
  assert.equal(getPrefs().rightClickMode, "menu");
});
