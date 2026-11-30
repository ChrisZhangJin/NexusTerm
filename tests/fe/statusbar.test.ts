/**
 * 底部状态栏的纯逻辑：NUM/CAP 何时出现、主机提示里的公网 IP、会话提示里的输出量、语言选项。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { __setLocaleForTest } from "../../src/i18n";
import { hostCopyTarget, hostTitle, languageOptions, sessionTitle, visibleLocks } from "../../src/lib/statusBar";

const withEn = (fn: () => void) => {
  __setLocaleForTest("en");
  try {
    fn();
  } finally {
    __setLocaleForTest("zh");
  }
};

test("NUM/CAP：未知不显示，macOS 永不显示 NUM，CAP 只在开启时出现", () => {
  assert.deepEqual(visibleLocks(null, false), []);
  assert.deepEqual(visibleLocks(null, true), []);
  assert.deepEqual(visibleLocks({ num: false, cap: false }, false), []);
  assert.deepEqual(visibleLocks({ num: true, cap: false }, false), ["NUM"]);
  assert.deepEqual(visibleLocks({ num: true, cap: false }, true), []);
  assert.deepEqual(visibleLocks({ num: true, cap: true }, true), ["CAP"]);
  assert.deepEqual(visibleLocks({ num: true, cap: true }, false), ["NUM", "CAP"]);
});

test("主机：有公网 IP 复制 IP，否则复制地址", () => {
  assert.deepEqual(hostCopyTarget("root@h:22", "1.2.3.4"), { kind: "ip", value: "1.2.3.4" });
  assert.deepEqual(hostCopyTarget("root@h:22", null), { kind: "peer", value: "root@h:22" });
  assert.deepEqual(hostCopyTarget("root@h:22", undefined), { kind: "peer", value: "root@h:22" });
  assert.equal(hostCopyTarget(null, undefined), null);
  assert.deepEqual(hostCopyTarget(null, "5.6.7.8"), { kind: "ip", value: "5.6.7.8" });
});

test("主机提示：公网 IP 收进悬浮提示（中英）", () => {
  const zh = hostTitle({ peer: "root@h:22", local: false, ip: "1.2.3.4", busy: false, ipEnabled: true });
  assert.match(zh, /^root@h:22\n/);
  assert.match(zh, /公网 IP：1\.2\.3\.4/);
  assert.match(zh, /双击重新查询/);
  withEn(() => {
    const en = hostTitle({ peer: null, local: true, ip: undefined, busy: true, ipEnabled: true });
    assert.equal(en, "Local terminal\nLooking up public IP…");
    const miss = hostTitle({ peer: "a@b:22", local: false, ip: null, busy: false, ipEnabled: true });
    assert.match(miss, /couldn't find the public IP/);
    assert.match(miss, /Click to copy the address/);
    // 兼容模式：不提公网 IP
    const compat = hostTitle({ peer: "a@b:22", local: false, ip: undefined, busy: false, ipEnabled: false });
    assert.equal(compat, "a@b:22\nClick to copy the address");
  });
});

test("会话提示：带上当前终端的输出量与会话 id 的去处", () => {
  const none = sessionTitle({ sessionCount: 2, connectedCount: 1, output: null });
  assert.equal(none, "已打开 2 个标签，其中 1 个在线");
  withEn(() => {
    const s = sessionTitle({ sessionCount: 3, connectedCount: 3, output: { chars: 12345, bytes: 2048 } });
    assert.match(s, /^3 tab\(s\) open, 3 online\n/);
    assert.match(s, /output 12,345 characters in total \(2\.0 KB\)/);
    assert.match(s, /right-click the tab to copy it/);
  });
});

test("语言选项：跟随系统标出当前生效语言", () => {
  const zh = languageOptions("zh");
  assert.deepEqual(zh.map((o) => o.value), ["system", "zh", "en"]);
  assert.equal(zh[0].label, "跟随系统（中文）");
  withEn(() => {
    assert.equal(languageOptions("en")[0].label, "Follow system (English)");
  });
});
