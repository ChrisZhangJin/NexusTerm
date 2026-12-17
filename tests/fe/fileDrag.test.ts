/**
 * 右键菜单打开时拖入文件上传（rz）的回归测试。
 *
 * 根因：menu 模式下普通右键就开菜单；菜单开着时渲染全屏 `.ctx-backdrop`
 * （position:fixed; inset:0; z-index:199），盖住终端 host，拖入的 drag/drop 事件落在
 * backdrop 上到不了 host 的 onDrop —— 没有提示、没有 queueUpload、也不发 `rz -E`。
 * 修复：backdrop 与菜单本体挂同一组 drag 处理，并在 drop 时收起菜单。
 *
 * 1. 纯逻辑：hasFileDrag 判定；
 * 2. 结构：backdrop / 菜单都带 dropProps，onDrop 里收菜单（无 DOM 环境，读源码断言）；
 * 3. 端到端字节流：拖入预置文件（queueUpload）后，真 `rz` 走完 ZMODEM，内容一致
 *    （本机没有 rz 则跳过）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { hasFileDrag } from "../../src/lib/fileDrag";
import { attachZmodem } from "../../src/lib/zmodem";

test("hasFileDrag：只有带 Files 的拖拽算文件拖入", () => {
  assert.equal(hasFileDrag(["Files"]), true);
  assert.equal(hasFileDrag(["text/plain", "Files"]), true);
  assert.equal(hasFileDrag(["text/plain"]), false);
  assert.equal(hasFileDrag([]), false);
  assert.equal(hasFileDrag(undefined), false);
  assert.equal(hasFileDrag(null), false);
});

const SRC = fs.readFileSync(path.resolve(process.cwd(), "src/components/TerminalView.tsx"), "utf8");

test("右键菜单的 backdrop 和菜单本体都接 drag/drop，否则菜单开着时文件拖入被吞", () => {
  assert.match(SRC, /const dropProps = \{ onDragEnter, onDragOver, onDragLeave, onDrop \};/);
  const backdrop = SRC.match(/<div\s+className="ctx-backdrop"[\s\S]*?\/>/);
  assert.ok(backdrop, "找不到 ctx-backdrop");
  assert.match(backdrop[0], /\{\.\.\.dropProps\}/, "backdrop 缺 dropProps");
  const menu = SRC.match(/<div ref=\{ctxRef\} className="ctx-menu"[^>]*>/);
  assert.ok(menu, "找不到 ctx-menu");
  assert.match(menu[0], /\{\.\.\.dropProps\}/, "ctx-menu 缺 dropProps");
});

test("onDrop 收起菜单，且发生在 hasFiles 判定之后（普通拖拽不误关）", () => {
  const body = SRC.match(/const onDrop = useCallback\(\s*\(e: React\.DragEvent\) => \{([\s\S]*?)queueUpload/);
  assert.ok(body, "找不到 onDrop");
  const i = body[1].indexOf("if (!hasFiles(e)) return;");
  const j = body[1].indexOf("setCtxMenu(null)");
  assert.ok(i >= 0 && j > i, "onDrop 应在 hasFiles 之后 setCtxMenu(null)");
});

const hasRz = spawnSync("rz", ["--version"]).error === undefined;

test("拖入预置文件 → 远端 rz 握手 → 内容完整落盘", { skip: !hasRz && "本机没有 rz" }, async () => {
  (globalThis as any).window = globalThis;
  (globalThis as any).document = { createElement: () => ({ click() {} }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nx-rz-"));
  const content = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) % 251);
  const rz = spawn("rz", ["-E", "-b"], { cwd: dir });
  const msgs: string[] = [];
  const gate = attachZmodem({
    termWrite: (s) => msgs.push(s),
    termWriteBytes: () => {},
    send: (b) => {
      if (!rz.stdin.destroyed) rz.stdin.write(b);
      return Promise.resolve();
    },
    notify: (m) => msgs.push(m),
  });
  rz.stdin.on("error", () => {});
  rz.stderr.resume();
  gate.queueUpload([new File([content], "up.bin")]);
  rz.stdout.on("data", (d: Buffer) => gate.consume(new Uint8Array(d)));
  const code = await new Promise<number | null>((resolve) => {
    const t = setTimeout(() => { rz.kill(); resolve(-1); }, 20_000);
    rz.on("exit", (c) => { clearTimeout(t); resolve(c); });
  });
  assert.equal(code, 0, msgs.join(""));
  assert.equal(gate.isActive(), false);
  assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(dir, "up.bin"))), content);
  fs.rmSync(dir, { recursive: true, force: true });
});
