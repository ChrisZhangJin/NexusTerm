import type { IBuffer, ILink } from "@xterm/xterm";
import { viewableKind } from "./viewable";

/**
 * 终端里的链接什么时候打开：按住 Ctrl（macOS 为 ⌘）再点。单纯点击不打开 ——
 * 点一下选文字、点一下聚焦终端都很常见，跳出浏览器会很烦。
 */
export function opensLink(e: { ctrlKey: boolean; metaKey: boolean }, mac: boolean): boolean {
  return mac ? e.metaKey : e.ctrlKey;
}

/** xterm 在 mouseup 而非 click 上激活链接，且在同一链接内拖选时仍会激活。 */
export function fileLinkGesture(mac: boolean) {
  type Pointer = Pick<MouseEvent, "button" | "clientX" | "clientY" | "ctrlKey" | "metaKey">;
  let press: Pointer | undefined;
  let click: Pointer | undefined;
  const moved = (e: Pointer) => press && Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > 4;
  return {
    down(e: Pointer) {
      press = e.button === 0 && opensLink(e, mac) ? e : undefined;
      click = undefined;
    },
    move(e: Pointer) {
      if (moved(e)) press = undefined;
    },
    up(e: Pointer) {
      if (e.button !== 0) return;
      click = press && !moved(e) && opensLink(e, mac) ? e : undefined;
      press = undefined;
    },
    reset() {
      press = click = undefined;
    },
    matches(e: Pointer) {
      return click === e;
    },
  };
}

/** OSC 8 会把所有协议交给应用；只有明确支持的目标才允许打开。 */
export function oscLinkTarget(text: string): { kind: "web" | "file"; target: string } | null {
  if (text !== text.trim() || /[\x00-\x1f\x7f]/.test(text)) return null;
  if (/^https?:/i.test(text)) {
    try {
      return { kind: "web", target: new URL(text).href };
    } catch {
      return null;
    }
  }
  const path = fileLinkPath(text);
  return path ? { kind: "file", target: path } : null;
}

function fileLinkPath(text: string, requireExt = false): string | null {
  let path = text;
  if (/^file:/i.test(text)) {
    // URI 的主机名不能用来选另一个 SSH 会话。只接受无主机或 localhost 的绝对路径。
    const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(text);
    if (!match) return null;
    try {
      // 保留路径段（含 ..）；不要让 URL 解析器提前按本机文件系统规则归一化。
      path = decodeURIComponent(match[1]).replace(/^\/([a-z]:\/)/i, "$1");
    } catch {
      return null;
    }
  } else if (!/^[a-z]:[\\/](?![\\/])/i.test(text) && /^[a-z][a-z\d+.-]*:/i.test(text)) {
    return null;
  }
  if (!path.trim() || /^(?:\/\/|[?#])/.test(path) || /[\x00-\x1f\x7f]/.test(path) || /[\\/]$/.test(path) || /(?:^|[\\/])\.{1,2}$/.test(path)) return null;
  return viewableKind(path, { requireExt }) ? path : null;
}

/** xterm 的链接范围以一基列计数；不要拿字符串下标当作终端列。 */
export function visibleFileLinks(buffer: IBuffer, y: number, cols: number): Pick<ILink, "range" | "text">[] {
  const links: Pick<ILink, "range" | "text">[] = [];
  const line = buffer.getLine(y - 1);
  if (!line) return links;
  const width = Math.min(cols, line.length);
  const cell = buffer.getNullCell();
  let start = 0;
  let word = "";
  let end = 0;
  const flush = (boundary: number) => {
    // 不把跨软换行的半截路径当作另一个完整文件名。
    if (word && !(start === 0 && line.isWrapped) &&
        !(boundary === width && buffer.getLine(y)?.isWrapped)) {
      const path = fileLinkPath(word.replace(/[,;:]+$/, ""), true);
      if (path) links.push({ text: path, range: { start: { x: start + 1, y }, end: { x: end, y } } });
    }
    word = "";
  };
  for (let x = 0; x < width; x++) {
    const c = line.getCell(x, cell);
    if (!c || c.getWidth() === 0) continue;
    const chars = c.getChars();
    if (!chars || /^[\s()[\]{}<>"'`]$/u.test(chars)) {
      flush(x);
    } else {
      if (!word) start = x;
      word += chars;
      // 尾随标点不计入链接范围，出现在路径中间时仍保留。
      if (!/^[,;:]$/.test(chars)) end = x + c.getWidth();
    }
  }
  flush(width);
  return links;
}
