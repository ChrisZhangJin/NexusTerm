import { test } from "node:test";
import assert from "node:assert/strict";
import { Terminal } from "@xterm/headless";

import { fileLinkGesture, opensLink, oscLinkTarget, visibleFileLinks } from "../../src/lib/links";

test("opensLink：Windows / Linux 按 Ctrl，macOS 按 ⌘；单纯点击不打开", () => {
  assert.equal(opensLink({ ctrlKey: true, metaKey: false }, false), true);
  assert.equal(opensLink({ ctrlKey: false, metaKey: false }, false), false);
  assert.equal(opensLink({ ctrlKey: false, metaKey: true }, true), true);
  // macOS 上 Ctrl+点击是右键菜单的习惯，不当打开链接
  assert.equal(opensLink({ ctrlKey: true, metaKey: false }, true), false);
});

test("visible file links use buffer cells after Chinese text, excluding delimiters", async () => {
  const term = new Terminal({ allowProposedApi: true });
  try {
    await new Promise<void>((done) => term.write("查看 (./shortlink_reporting_flow.html), '~/docs/报告.md';", done));
    assert.deepEqual(visibleFileLinks(term.buffer.active, 1, term.cols), [
      { text: "./shortlink_reporting_flow.html", range: { start: { x: 7, y: 1 }, end: { x: 37, y: 1 } } },
      { text: "~/docs/报告.md", range: { start: { x: 42, y: 1 }, end: { x: 55, y: 1 } } },
    ]);
  } finally {
    term.dispose();
  }
});

test("visible file links leave web links, arbitrary labels and truncated wrapped paths alone", async () => {
  const term = new Terminal({ allowProposedApi: true, cols: 20 });
  try {
    await new Promise<void>((done) => term.write("https://ex/a.html\r\nftp://ex/a.html\r\nREADME 查看\r\n./long-directory/abc.html ./ok.md", done));
    for (const y of [1, 2, 3, 4]) assert.deepEqual(visibleFileLinks(term.buffer.active, y, term.cols), []);
    assert.deepEqual(visibleFileLinks(term.buffer.active, 5, term.cols).map((link) => link.text), ["./ok.md"]);
  } finally {
    term.dispose();
  }
});

test("OSC 8 targets classify HTTP(S), raw paths and supported file URIs", () => {
  assert.deepEqual(oscLinkTarget("https://example.test/page.html"), { kind: "web", target: "https://example.test/page.html" });
  assert.deepEqual(oscLinkTarget("./README"), { kind: "file", target: "./README" });
  assert.deepEqual(oscLinkTarget("/tmp/report.html"), { kind: "file", target: "/tmp/report.html" });
  assert.deepEqual(oscLinkTarget("C:\\docs\\report.html"), { kind: "file", target: "C:\\docs\\report.html" });
  assert.deepEqual(oscLinkTarget("file:///C:/My%20Docs/report.html"), { kind: "file", target: "C:/My Docs/report.html" });
  assert.deepEqual(oscLinkTarget("file://localhost/tmp/a%20b.html"), { kind: "file", target: "/tmp/a b.html" });
});

test("OSC 8 blocks unrelated schemes and unsupported file targets", () => {
  for (const uri of [
    "javascript:alert(1)", " data:text/plain,./report.html", "ftp://host/report.html",
    "mailto:foo@example.test", "file://other-host/tmp/report.html", "file://./report.html",
    "file:///tmp/report.html#fragment", "file:///tmp/%ZZ.html", "file:///tmp/%00.html",
    "https://", "//example.test/report.html", "./archive.zip", "./folder.html/",
  ]) assert.equal(oscLinkTarget(uri), null, uri);
});

test("file activation requires a primary modifier click, not a drag inside the link", () => {
  const gesture = fileLinkGesture(false);
  const ctrl = { button: 0, ctrlKey: true, metaKey: false, clientX: 10, clientY: 10 };
  const plain = { ...ctrl, ctrlKey: false };
  const right = { ...ctrl, button: 2 };
  for (const [down, up] of [[plain, plain], [plain, ctrl], [ctrl, plain], [right, right]]) {
    gesture.down(down);
    gesture.up(up);
    assert.equal(gesture.matches(up), false);
  }
  gesture.down(ctrl);
  gesture.move({ ...ctrl, clientX: 20 });
  gesture.up(ctrl);
  assert.equal(gesture.matches(ctrl), false, "dragging away and back does not count as a click");
  gesture.down(ctrl);
  const up = { ...ctrl, clientX: 11 };
  gesture.up(up);
  assert.equal(gesture.matches(up), true);
  assert.equal(gesture.matches({ ...up }), false, "only the original mouseup may activate");

  const mac = fileLinkGesture(true);
  const cmd = { ...plain, metaKey: true };
  mac.down(cmd);
  mac.up(cmd);
  assert.equal(mac.matches(cmd), true);
  mac.down(cmd);
  mac.reset();
  mac.up(cmd);
  assert.equal(mac.matches(cmd), false);
});
