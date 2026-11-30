/**
 * 底部状态栏的纯逻辑：哪些指示要显示、悬浮提示怎么拼。
 * 放在这里而不是组件里，是为了能在 node 里直接测（组件依赖 DOM / Tauri）。
 */

import { t, type Locale, type LocalePref } from "../i18n";

export interface LockState {
  num: boolean;
  cap: boolean;
}

/**
 * NUM / CAP 指示：只在「确知开启」时出现。
 * - macOS 键盘没有 NumLock（getModifierState 永远 false），NUM 一律不显示；
 * - 浏览器拿不到初始状态（locks === null）时什么都不显示，不画一个可能错误的「关」。
 */
export function visibleLocks(locks: LockState | null, mac: boolean): Array<"NUM" | "CAP"> {
  if (!locks) return [];
  const out: Array<"NUM" | "CAP"> = [];
  if (!mac && locks.num) out.push("NUM");
  if (locks.cap) out.push("CAP");
  return out;
}

export function fmtBytes(n: number): string {
  const G = 1024 ** 3;
  if (n >= 1024 * G) return `${(n / 1024 / G).toFixed(1)}T`;
  if (n >= G) return `${(n / G).toFixed(1)}G`;
  return `${(n / 1024 ** 2).toFixed(0)}M`;
}

export function fmtSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/**
 * 主机按钮的悬浮提示：user@host 全文 + 公网 IP + 点击行为说明。
 * 公网 IP 以前是单独一段常驻文本，挤占底部栏；现在收进这里。
 *
 * @param ip undefined = 还没查 / 不查；null = 查过没拿到
 * @param ipEnabled false = 兼容模式或无采集目标，不查公网 IP
 */
export function hostTitle(opts: {
  peer: string | null;
  local: boolean;
  ip: string | null | undefined;
  busy: boolean;
  ipEnabled: boolean;
}): string {
  const { peer, local, ip, busy, ipEnabled } = opts;
  const lines: string[] = [];
  lines.push(peer ?? (local ? t("本地终端", "Local terminal") : t("未连接", "Not connected")));
  if (!ipEnabled) {
    if (peer) lines.push(t("点击复制地址", "Click to copy the address"));
    return lines.join("\n");
  }
  const where = local ? t("本机", "This machine") : t("这台主机", "This host");
  if (ip) {
    lines.push(t("{where}的公网 IP：{ip}", "{where}: public IP {ip}", { where, ip }));
    lines.push(t("点击复制公网 IP · 双击重新查询", "Click to copy the public IP · double-click to look up again"));
  } else if (busy) {
    lines.push(t("正在查询公网 IP…", "Looking up public IP…"));
  } else if (ip === null) {
    lines.push(
      t(
        "没查到{where}的公网 IP（可能不能出网，或没有 curl / wget）",
        "{where}: couldn't find the public IP (no internet access, or no curl / wget)",
        { where }
      )
    );
    lines.push(
      peer
        ? t("点击复制地址 · 双击重新查询公网 IP", "Click to copy the address · double-click to look up the public IP again")
        : t("点击重新查询公网 IP", "Click to look up the public IP again")
    );
  }
  return lines.join("\n");
}

/** 主机按钮点击时复制什么：有公网 IP 复制 IP，否则复制 user@host:port；都没有返回 null */
export function hostCopyTarget(peer: string | null, ip: string | null | undefined): { kind: "ip" | "peer"; value: string } | null {
  if (ip) return { kind: "ip", value: ip };
  if (peer) return { kind: "peer", value: peer };
  return null;
}

/** 会话计数的悬浮提示：在线数 + 当前终端累计输出（字符数不再常驻底部栏） */
export function sessionTitle(opts: {
  sessionCount: number;
  connectedCount: number;
  output: { chars: number; bytes: number } | null;
}): string {
  const { sessionCount, connectedCount, output } = opts;
  let s = t("已打开 {n} 个标签，其中 {c} 个在线", "{n} tab(s) open, {c} online", { n: sessionCount, c: connectedCount });
  if (output) {
    s +=
      "\n" +
      t(
        "当前终端累计输出 {n} 个字符（{size}）\n导出时仅包含缓冲区内的内容（最多 10000 行滚动历史），实际文件可能更小",
        "This terminal has output {n} characters in total ({size})\nExports only include the buffer (up to 10,000 lines of scrollback), so the file may be smaller",
        { n: output.chars.toLocaleString(), size: fmtSize(output.bytes) }
      );
    s += "\n" + t("会话 id：在标签上右键复制", "Session id: right-click the tab to copy it");
  }
  return s;
}

/** 设置菜单里的语言选项 */
export function languageOptions(systemLanguage: Locale): Array<{ value: LocalePref; label: string; lang?: string }> {
  return [
    {
      value: "system",
      label: t("跟随系统（{lang}）", "Follow system ({lang})", { lang: systemLanguage === "zh" ? "中文" : "English" }),
    },
    { value: "zh", label: "中文", lang: "zh-CN" },
    { value: "en", label: "English", lang: "en" },
  ];
}
