import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, onTermPulse } from "../api";
import { setLocalePref, systemLocale, t, useLocale, useLocalePref } from "../i18n";
import { setPrefs, usePrefs } from "../lib/prefs";
import { getOutputCount } from "../lib/termRegistry";
import { getExtras, isSidecarDenied, markCompat, updateExtras } from "../lib/sessionExtras";
import { isMacOS } from "../lib/platform";
import { fmtBytes, hostCopyTarget, hostTitle, languageOptions, sessionTitle, visibleLocks } from "../lib/statusBar";

interface Props {
  /** 当前激活标签的状态 */
  status: "idle" | "connecting" | "connected" | "reconnecting" | "error";
  /** 形如 root@192.168.1.10:22，未连接时为空 */
  peer: string | null;
  /** 当前打开的标签数 */
  sessionCount: number;
  /** 其中处于已连接状态的数量 */
  connectedCount: number;
  /** 资源采集目标：已连接的 SSH 标签，或本地终端（采本机）；无则 null。
   *  hostKey 相同的标签共享一份数据（user@host:port，本机为 "local"） */
  statsTarget: {
    tabId: string;
    local: boolean;
    hostKey: string;
    /** 对应的会话配置 id：发现堡垒机拒绝并行通道时要靠它记住兼容模式 */
    sessionId?: string | null;
  } | null;
  /** 当前激活标签（统计输出字符数） */
  activeTabId: string | null;
  /** 复制成功 / 失败时弹一条提示（没传就静默） */
  onNotify?: (msg: string) => void;
  /** 打开「设置」下的某个窗口 */
  onOpenSettings: (
    which: "appearance" | "behavior" | "shortcuts" | "keys" | "agent" | "security"
  ) => void;
  /** 有设置窗口打开时高亮齿轮 */
  settingsOpen: boolean;
}

const LABEL: Record<Props["status"], string> = {
  get idle() { return t("未连接", "Not connected"); },
  get connecting() { return t("连接中", "Connecting"); },
  get connected() { return t("已连接", "Connected"); },
  get reconnecting() { return t("重连中", "Reconnecting"); },
  get error() { return t("连接失败", "Connection failed"); },
};

/** 资源刷新间隔 */
const STATS_INTERVAL = 5000;

/** 心电波形（两次心跳之间的平线 + 一次 QRS 脉冲） */
const ECG_PATH = "M0 8h9l3-4 3 8 3-4h7l3-5 3 10 3-5h13";

/** 这次脉搏是从哪来的：服务端 keepalive，还是「一次成功的资源采集」 */
type BeatSource = "keepalive" | "stats";

/**
 * 链路脉搏指示。服务端 keepalive，或一次成功的资源采集（exec 通道往返通了）；
 * 后者对不发 keepalive 的服务器（OpenSSH 默认 `ClientAliveInterval 0`）是唯一证据。
 * 两条都没有就只画暗基线：不假装链路有心跳。
 */
function Ecg({
  beat,
  lastBeat,
  source,
}: {
  beat: number;
  lastBeat: number | null;
  source: BeatSource | null;
}) {
  useLocale();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const age = lastBeat === null ? null : Math.max(0, Math.round((now - lastBeat) / 1000));
  // 90 秒没有任何脉搏：整条波形压低，别让「上次的余辉」看起来像还活着
  const stale = age !== null && age > 90;
  return (
    <span
      className={`sb-ecg${beat > 0 ? " live" : ""}${stale ? " stale" : ""}`}
      title={
        age === null
          ? t("等待链路脉搏：服务端心跳，或一次成功的资源采集", "Waiting for a link pulse: a server keepalive or a successful resource poll")
          : t("链路脉搏：{s} 秒前 · {src}", "Link pulse: {s}s ago · {src}", {
              s: age,
              src: source === "stats" ? t("资源采集回应", "resource poll reply") : t("服务端心跳", "server keepalive"),
            })
      }
    >
      <svg viewBox="0 0 56 16" width="56" height="16" aria-hidden="true">
        <path className="sb-ecg-base" d={ECG_PATH} />
        {/* key 变化 = 重新挂载 = 重放一次描线 + 余辉淡出 */}
        {beat > 0 && <path key={beat} className="sb-ecg-beat" d={ECG_PATH} />}
      </svg>
    </span>
  );
}

interface Stats {
  cpus?: number;
  cpuPct?: number;
  load?: string;
  memTotal?: number;
  memAvail?: number;
  diskTotal?: number;
  diskUsed?: number;
  diskMount?: string;
}

function parseStats(r: Record<string, string>): Stats {
  const num = (k: string) => {
    const v = Number(r[k]);
    return Number.isFinite(v) && r[k] !== undefined ? v : undefined;
  };
  return {
    cpus: num("CPUS"),
    cpuPct: num("CPU_PCT"),
    load: r.LOAD,
    memTotal: num("MEM_TOTAL"),
    memAvail: num("MEM_AVAIL"),
    diskTotal: num("DISK_TOTAL"),
    diskUsed: num("DISK_USED"),
    diskMount: r.DISK_MOUNT,
  };
}

/** 占用率分级：<60 正常，<85 偏高，否则告警 —— 决定进度条颜色 */
const level = (pct: number) => (pct < 60 ? "ok" : pct < 85 ? "warn" : "crit");

/** 数字补间：每次刷新从旧值滚到新值（约 600ms，easeOutCubic） */
function useTween(target: number | undefined, ms = 600, animate = true): number | undefined {
  const [v, setV] = useState(target);
  const fromRef = useRef(target);
  useEffect(() => {
    if (target === undefined || !animate) {
      fromRef.current = target;
      setV(target);
      return;
    }
    const from = fromRef.current ?? target;
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      const e = 1 - Math.pow(1 - k, 3);
      const cur = from + (target - from) * e;
      fromRef.current = cur;
      setV(cur);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms, animate]);
  return v;
}

function Meter({
  label,
  pct,
  title,
  className,
  pulse,
  animate,
}: {
  label: string;
  pct: number | undefined;
  title: string;
  /** 用于容器宽度不够时按优先级收起（磁盘先、内存次之） */
  className?: string;
  pulse: number;
  animate: boolean;
}) {
  const shown = useTween(pct, 600, animate);
  const p = Math.max(0, Math.min(100, shown ?? 0));
  return (
    <span className={`sb-meter${className ? ` ${className}` : ""}`} title={title}>
      <span className="sb-meter-label">{label}</span>
      <span className="sb-bar">
        <span
          className={`sb-bar-fill lv-${level(pct ?? 0)}`}
          // 宽度直接给目标值，过渡交给 CSS；数字由 useTween 逐帧滚动
          style={{ width: `${pct === undefined ? 0 : Math.max(0, Math.min(100, pct))}%` }}
        />
        {/* key 变化即重放一次扫光动画 */}
        {animate && <span key={pulse} className="sb-bar-sheen" />}
      </span>
      <span className="sb-meter-text">
        {pct === undefined ? "—" : `${p.toFixed(pct < 10 ? 1 : 0)}%`}
      </span>
    </span>
  );
}

/** 按主机记住查到的公网 IP（null = 查过但没拿到），切回同一主机不再重查 */
const publicIpCache = new Map<string, string | null>();

/**
 * 主机：user@host，可聚焦的按钮。公网 IP 不再常驻底部栏，收进悬浮提示：
 * 切到一个新主机时查一次（SSH 在远端经旁路通道问，本地在本机问），不轮询。
 * 点击复制公网 IP（没查到就复制 user@host:port），双击重新查询。
 * 兼容模式（堡垒机，不开旁路通道）或无采集目标时不查。
 */
function HostButton({
  peer,
  target,
  onNotify,
}: {
  peer: string | null;
  target: Props["statsTarget"];
  onNotify?: (msg: string) => void;
}) {
  useLocale();
  const hostKey = target?.hostKey ?? "";
  const [ip, setIp] = useState<string | null | undefined>(() => (target ? publicIpCache.get(hostKey) : undefined));
  const [busy, setBusy] = useState(false);
  const tabId = target?.tabId;
  const ipEnabled = !!target && (target.local || !getExtras(target.sessionId).compat);
  const query = useCallback(async () => {
    if (!tabId || !ipEnabled) return;
    setBusy(true);
    try {
      const r = await api.hostPublicIp(tabId);
      publicIpCache.set(hostKey, r);
      setIp(r);
    } catch {
      publicIpCache.set(hostKey, null);
      setIp(null);
    } finally {
      setBusy(false);
    }
  }, [hostKey, ipEnabled, tabId]);
  useEffect(() => {
    if (!ipEnabled) return;
    if (publicIpCache.has(hostKey)) setIp(publicIpCache.get(hostKey));
    else void query();
  }, [hostKey, ipEnabled, query]);

  const shownIp = ipEnabled ? ip : undefined;
  const copy = hostCopyTarget(peer, shownIp);
  const title = hostTitle({ peer, local: !!target?.local, ip: shownIp, busy, ipEnabled });
  const label = peer ?? (target?.local ? t("本地终端", "Local terminal") : "—");
  if (!copy && !ipEnabled) {
    return (
      <span className="sb-item sb-host" title={title}>
        {label}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="sb-item sb-host"
      aria-disabled={!copy && busy ? true : undefined}
      title={title}
      aria-label={title.replace(/\n/g, " · ")}
      onClick={(e) => {
        if (e.detail > 1) return;
        if (!copy) {
          if (!busy) void query();
          return;
        }
        void api
          .clipboardWrite(copy.value)
          .then(() =>
            onNotify?.(
              copy.kind === "ip"
                ? t("已复制公网 IP {ip}", "Copied public IP {ip}", { ip: copy.value })
                : t("已复制 {v}", "Copied {v}", { v: copy.value })
            )
          )
          .catch(() => {});
      }}
      onDoubleClick={() => {
        if (!busy) void query();
      }}
    >
      {label}
    </button>
  );
}

/**
 * 按主机共享的最近一次采集结果（key = user@host:port，本机为 "local"）：
 * 切回同主机的另一个标签时立刻显示上次数值，不再闪「采集资源…」。
 */
const statsCache = new Map<string, Stats>();

function ResourceMeters({
  hostKey,
  tabId,
  local,
  live,
  sessionId,
  onContextMenu,
  onBeat,
}: {
  hostKey: string;
  tabId: string;
  local: boolean;
  live: boolean;
  sessionId?: string | null;
  onContextMenu: (e: React.MouseEvent) => void;
  /** 一次采集成功 = 链路脉搏（对不发 keepalive 的服务器是唯一证据） */
  onBeat: () => void;
}) {
  useLocale();
  const [stats, setStats] = useState<Stats | null>(() => statsCache.get(hostKey) ?? null);
  const [pulse, setPulse] = useState(0);
  const [failed, setFailed] = useState(false);
  // 兼容模式（堡垒机）：不再轮询。用 ref 让 tick 立刻看到，不必等重渲染
  const compat = useRef(getExtras(sessionId).compat);
  compat.current = getExtras(sessionId).compat;
  // 只是为了让「兼容模式」这句说明能渲染出来（ref 变化不触发重渲染）
  const [compatNow, setCompatNow] = useState(compat.current);
  const [retrying, setRetrying] = useState(false);
  const [note, setNote] = useState<"denied" | null>(null);
  // 「已确认只支持单通道」这句提示只是临时反馈，几秒后回到可重试的样子
  useEffect(() => {
    if (!note) return;
    const id = window.setTimeout(() => setNote(null), 4000);
    return () => window.clearTimeout(id);
  }, [note]);
  // 采集用的标签可能变（同主机的另一个标签被激活），用 ref 取最新值，不重启轮询
  const tabRef = useRef(tabId);
  tabRef.current = tabId;
  // 回调也走 ref：它每次渲染都是新函数，不能进 effect 依赖（否则轮询会被反复重启）
  const beatRef = useRef(onBeat);
  beatRef.current = onBeat;

  useEffect(() => {
    let alive = true;
    let busy = false;
    setFailed(false);
    const tick = async (animate: boolean) => {
      if (busy || compat.current) return; // 上一次还没回来（网络慢）就跳过，避免堆积
      busy = true;
      try {
        const r = local ? await api.localStats() : await api.sshStats(tabRef.current);
        if (!alive) return;
        const st = parseStats(r);
        statsCache.set(hostKey, st);
        setStats(st);
        setFailed(false);
        // exec 通道往返成功 → 链路有回应，和 keepalive 一样算一次脉搏
        beatRef.current();
        if (animate) setPulse((n) => n + 1);
      } catch (e) {
        // 堡垒机拒绝第二条通道：这里已经是「第二次被拒」，再轮询只会把连接
        // 一次次顶掉。切兼容模式，状态栏改成明确的说明而不是反复闪「不可用」。
        if (!local && isSidecarDenied(e) && markCompat(sessionId, tabRef.current)) {
          compat.current = true;
          if (alive) {
            setFailed(true);
            setCompatNow(true);
          }
          return;
        }
        if (alive) setFailed(true);
      } finally {
        busy = false;
      }
    };
    // 关闭实时监控时若这台主机还从没采过，补采一次静态值，避免一直空着
    if (!live) {
      if (!statsCache.has(hostKey)) tick(false);
      return () => {
        alive = false;
      };
    }
    tick(true);
    const id = window.setInterval(() => tick(true), STATS_INTERVAL);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [hostKey, local, live, sessionId]);

  const where = local ? t("本机", "This machine") : t("远端", "Remote");

  /**
   * 重新检测「是否真的只允许一条通道」。兼容模式一旦记住就永不再试探、会自我固化
   * （可能是通道号错位那个 bug 期间留下的误判），这里给一个显式出口。
   */
  const retry = async () => {
    if (retrying || !sessionId) return;
    setRetrying(true);
    try {
      await api.sshSetSidecar(tabRef.current, true);
      const r = await api.sshStats(tabRef.current);
      const st = parseStats(r);
      statsCache.set(hostKey, st);
      setStats(st);
      setFailed(false);
      compat.current = false;
      setCompatNow(false);
      updateExtras(sessionId, { compat: false });
    } catch {
      // 真的拒绝：恢复「不开旁路」，并明确告诉用户这次是现场确认过的
      api.sshSetSidecar(tabRef.current, false).catch(() => {});
      setNote("denied");
    } finally {
      setRetrying(false);
    }
  };

  if (!stats) {
    return (
      <span
        className="sb-res sb-res-loading"
        onContextMenu={onContextMenu}
        title={
          compatNow
            ? t(
                "该服务器曾被判定只允许一条 SSH 通道（堡垒机），此设置已记住，所以不采集远端资源。\n这是历史记录，不是算法降级 —— 点此重新检测：能取到数据就自动解除。\n（若它确实会掐断第二条通道，检测可能让当前连接断开）",
                "This server was found to allow only one SSH channel (bastion host). That's remembered, so remote resources aren't collected.\nIt's a saved record, not a fallback — click to re-check: if data comes back, it's cleared automatically.\n(If the server really kills a second channel, the check may drop the current connection)"
              )
            : t("右键可关闭实时监控", "Right-click to turn off live monitoring")
        }
      >
        {compatNow ? (
          <button type="button" className="sb-compat" disabled={retrying} onClick={retry}>
            {retrying
              ? t("检测通道…", "Checking channel…")
              : note === "denied"
                ? t("仅单通道 · 已确认", "Single channel · confirmed")
                : t("兼容模式 · 重检", "Compatibility mode · re-check")}
          </button>
        ) : failed ? (
          t("资源信息不可用", "Resource info unavailable")
        ) : (
          <>
            <span className="spinner sm" /> {t("采集资源…", "Collecting resources…")}
          </>
        )}
      </span>
    );
  }

  const memPct =
    stats.memTotal && stats.memAvail !== undefined
      ? ((stats.memTotal - stats.memAvail) / stats.memTotal) * 100
      : undefined;
  const diskPct =
    stats.diskTotal && stats.diskUsed !== undefined
      ? (stats.diskUsed / stats.diskTotal) * 100
      : undefined;

  return (
    <span
      className={`sb-res${failed ? " stale" : ""}${live ? "" : " paused"}`}
      onContextMenu={onContextMenu}
      title={
        live
          ? undefined
          : t("{where} · 实时监控已关闭，显示的是最后一次数值（右键开启）", "{where} · Live monitoring is off; showing the last values (right-click to turn on)", {
              where,
            })
      }
    >
      {live && (
        <span
          key={pulse}
          className="sb-res-dot"
          title={`${where} · ${failed ? t("最近一次刷新失败", "Last refresh failed") : t("每 5 秒刷新", "Refreshes every 5s")}${t(
            "（右键可关闭实时监控）",
            " (right-click to turn off live monitoring)"
          )}`}
        />
      )}
      {local && <span className="sb-res-where">{t("本机", "Local")}</span>}
      <Meter
        label="CPU"
        className="sb-meter-cpu"
        pct={stats.cpuPct}
        title={
          t("CPU：{n} 核，当前占用 {pct}%", "CPU: {n} cores, {pct}% in use", {
            n: stats.cpus ?? "?",
            pct: stats.cpuPct?.toFixed(1) ?? "?",
          }) + (stats.load ? t("\n平均负载（1/5/15 分钟）：{l}", "\nLoad average (1/5/15 min): {l}", { l: stats.load }) : "")
        }
        pulse={pulse}
        animate={live}
      />
      <Meter
        label={t("内存", "Mem")}
        pct={memPct}
        className="sb-meter-mem"
        title={
          stats.memTotal !== undefined && stats.memAvail !== undefined
            ? t("内存：总量 {total}，可用 {free}，已用 {used}", "Memory: {total} total, {free} available, {used} used", {
                total: fmtBytes(stats.memTotal),
                free: fmtBytes(stats.memAvail),
                used: fmtBytes(stats.memTotal - stats.memAvail),
              })
            : t("内存信息不可用", "Memory info unavailable")
        }
        pulse={pulse}
        animate={live}
      />
      <Meter
        label={t("磁盘", "Disk")}
        pct={diskPct}
        className="sb-meter-disk"
        title={
          stats.diskTotal !== undefined && stats.diskUsed !== undefined
            ? t("磁盘（{m}）：总量 {total}，已用 {used}", "Disk ({m}): {total} total, {used} used", {
                m: stats.diskMount ?? "/",
                total: fmtBytes(stats.diskTotal),
                used: fmtBytes(stats.diskUsed),
              })
            : t("磁盘信息不可用", "Disk info unavailable")
        }
        pulse={pulse}
        animate={live}
      />
    </span>
  );
}

/** NumLock / CapsLock：浏览器拿不到初始状态，只能从下一次键盘/鼠标事件里读 */
function useLockKeys() {
  const [st, setSt] = useState<{ num: boolean; cap: boolean } | null>(null);
  useEffect(() => {
    const read = (e: KeyboardEvent | MouseEvent) => {
      if (typeof e.getModifierState !== "function") return;
      const num = e.getModifierState("NumLock");
      // keydown CapsLock 本身时，状态已经是切换后的值（Chromium 行为）
      const cap = e.getModifierState("CapsLock");
      setSt((p) => (p && p.num === num && p.cap === cap ? p : { num, cap }));
    };
    // capture：xterm 的 textarea 会吞掉部分键盘事件，必须在捕获阶段读
    window.addEventListener("keydown", read, true);
    window.addEventListener("keyup", read, true);
    window.addEventListener("mousedown", read, true);
    window.addEventListener("mousemove", read, { capture: true, passive: true });
    return () => {
      window.removeEventListener("keydown", read, true);
      window.removeEventListener("keyup", read, true);
      window.removeEventListener("mousedown", read, true);
      window.removeEventListener("mousemove", read, true);
    };
  }, []);
  return st;
}

/** 当前标签累计输出量；每秒读一次登记表（计数在数据回调里累加，这里只取值） */
function useOutputCount(tabId: string | null) {
  const [c, setC] = useState({ chars: 0, bytes: 0 });
  useEffect(() => {
    if (!tabId) {
      setC({ chars: 0, bytes: 0 });
      return;
    }
    const read = () => {
      const n = getOutputCount(tabId);
      setC((p) => (p.chars === n.chars && p.bytes === n.bytes ? p : n));
    };
    read();
    const id = window.setInterval(read, 1000);
    return () => window.clearInterval(id);
  }, [tabId]);
  return c;
}

export default function StatusBar({
  status,
  peer,
  sessionCount,
  connectedCount,
  statsTarget,
  activeTabId,
  onNotify,
  onOpenSettings,
  settingsOpen,
}: Props) {
  useLocale();
  const localePref = useLocalePref();
  const prefs = usePrefs();
  const locks = useLockKeys();
  const out = useOutputCount(activeTabId);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const settingsMenuRef = useRef<HTMLDivElement>(null);
  const gearRef = useRef<HTMLButtonElement>(null);
  const settingsPopupRef = useRef<HTMLDivElement>(null);
  const languageLabelId = useId();

  // 设置菜单：点外 / Esc / 窗口失焦收起
  useEffect(() => {
    if (!settingsMenuOpen) return;
    const down = (e: MouseEvent) => {
      if (!settingsMenuRef.current?.contains(e.target as Node)) setSettingsMenuOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      setSettingsMenuOpen(false);
      if (settingsMenuRef.current?.contains(document.activeElement)) gearRef.current?.focus();
    };
    const blur = () => setSettingsMenuOpen(false);
    document.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", blur);
    };
  }, [settingsMenuOpen]);

  useEffect(() => {
    if (settingsMenuOpen) settingsPopupRef.current?.querySelector("button")?.focus();
  }, [settingsMenuOpen]);

  const pickSettings = (
    w: "appearance" | "behavior" | "shortcuts" | "keys" | "agent" | "security"
  ) => {
    setSettingsMenuOpen(false);
    onOpenSettings(w);
  };

  // 只订阅当前标签：切走时清空状态，不给后台标签白跑动效
  const [beat, setBeat] = useState(0);
  const [lastBeat, setLastBeat] = useState<number | null>(null);
  const [beatSource, setBeatSource] = useState<BeatSource | null>(null);
  const bump = useCallback((source: BeatSource) => {
    setBeatSource(source);
    setLastBeat(Date.now());
    setBeat((n) => n + 1);
  }, []);
  const bumpStats = useCallback(() => bump("stats"), [bump]);

  useEffect(() => {
    setBeat(0);
    setLastBeat(null);
    setBeatSource(null);
    if (!activeTabId) return;
    let dead = false;
    let un: (() => void) | null = null;
    void onTermPulse(activeTabId, () => {
      if (!dead) bump("keepalive");
    }).then((f) => (dead ? f() : (un = f)));
    return () => {
      dead = true;
      un?.();
    };
  }, [activeTabId, bump]);

  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const W = 180;
    const H = 72;
    setMenu({
      x: Math.min(e.clientX, window.innerWidth - W - 6),
      y: Math.max(6, Math.min(e.clientY - H, window.innerHeight - H - 6)),
    });
  };

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const live = prefs.liveMonitor;

  const lockList = visibleLocks(locks, isMacOS());
  const showOnline = connectedCount !== sessionCount;

  return (
    <footer className={`statusbar${live ? "" : " no-anim"}`}>
      {/* 左：连接状态 + 心电 + 主机。连接状态永远可见（窄宽度下只留圆点） */}
      <span className={`sb-status sb-${status}`} title={LABEL[status]}>
        {status === "reconnecting" && live ? <span className="spinner sm" /> : <span className="sb-dot" />}
        <span className="sb-status-text">{LABEL[status]}</span>
      </span>
      {status === "connected" && <Ecg beat={beat} lastBeat={lastBeat} source={beatSource} />}
      <HostButton
        // 同一主机（含本机）的标签共享公网 IP：切换标签不重查
        key={`host:${statsTarget?.hostKey ?? peer ?? "-"}`}
        peer={peer}
        target={statsTarget}
        onNotify={onNotify}
      />
      {prefs.showResources && statsTarget && (
        <ResourceMeters
          // 同一主机（含本机）的标签共享组件与数据：切换时不重采、不闪烁
          key={statsTarget.hostKey}
          hostKey={statsTarget.hostKey}
          tabId={statsTarget.tabId}
          local={statsTarget.local}
          sessionId={statsTarget.sessionId}
          live={live}
          onContextMenu={openMenu}
          onBeat={bumpStats}
        />
      )}
      <span className="sb-spacer" />
      {/* NUM / CAP：只在确知开启时出现；macOS 没有 NumLock，不显示 NUM */}
      {lockList.map((k) => (
        <span
          key={k}
          className="sb-lock on"
          title={k === "NUM" ? t("NumLock 已开启", "NumLock on") : t("CapsLock 已开启（大写）", "CapsLock on (uppercase)")}
        >
          {k}
        </span>
      ))}
      <span
        className="sb-sessions"
        title={sessionTitle({
          sessionCount,
          connectedCount,
          output: activeTabId ? out : null,
        })}
      >
        {t("{n} 会话", "{n} sessions", { n: sessionCount })}
        {showOnline && (
          <span className="sb-online">{t("（{c} 在线）", " ({c} online)", { c: connectedCount })}</span>
        )}
      </span>

      <div className="sb-settings" ref={settingsMenuRef}>
        <button
          ref={gearRef}
          type="button"
          className={`sb-settings-btn${settingsOpen || settingsMenuOpen ? " active" : ""}`}
          onClick={() => setSettingsMenuOpen((v) => !v)}
          title={t("设置", "Settings")}
          aria-label={t("设置", "Settings")}
          aria-haspopup="menu"
          aria-expanded={settingsMenuOpen}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown") return;
            e.preventDefault();
            if (settingsMenuOpen) settingsPopupRef.current?.querySelector("button")?.focus();
            else setSettingsMenuOpen(true);
          }}
        >
          ⚙
        </button>
        {settingsMenuOpen && (
          <div
            ref={settingsPopupRef}
            className="ctx-menu sb-settings-menu"
            role="menu"
            onBlur={(e) => {
              if (e.relatedTarget && !settingsMenuRef.current?.contains(e.relatedTarget)) setSettingsMenuOpen(false);
            }}
            onKeyDown={(e) => {
              const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
              if (!keys.includes(e.key)) return;
              const items = Array.from(e.currentTarget.querySelectorAll("button"));
              const i = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
                : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
              e.preventDefault();
              items[next]?.focus();
            }}
            aria-label={t("设置", "Settings")}
            data-tauri-drag-region="false"
          >
            <button className="ctx-item" role="menuitem" onClick={() => pickSettings("appearance")}>
              {t("外观…", "Appearance…")}
              <span className="ctx-shortcut">{t("配色 · 字体 · 底部栏", "Colors · font · status bar")}</span>
            </button>
            <button className="ctx-item" role="menuitem" onClick={() => pickSettings("behavior")}>
              {t("行为…", "Behavior…")}
              <span className="ctx-shortcut">{t("终端行为 · 宏", "Terminal behavior · macros")}</span>
            </button>
            <button className="ctx-item" role="menuitem" onClick={() => pickSettings("shortcuts")}>
              {t("快捷键…", "Shortcuts…")}
            </button>
            <button className="ctx-item" role="menuitem" onClick={() => pickSettings("keys")}>
              {t("密钥管理…", "Key manager…")}
              <span className="ctx-shortcut">{t("生成 · 导入 · 导出", "Generate · import · export")}</span>
            </button>
            <button className="ctx-item" role="menuitem" onClick={() => pickSettings("agent")}>
              Nexus AI Agent…
              <span className="ctx-shortcut">{t("把会话输出旁路给模型", "Share session output with the model")}</span>
            </button>
            <button className="ctx-item" role="menuitem" onClick={() => pickSettings("security")}>
              {t("安全…", "Security…")}
              <span className="ctx-shortcut">{t("主密码 · 凭据加密", "Master password · credential encryption")}</span>
            </button>
            <div className="ctx-sep" role="separator" />
            <div className="sb-menu-label" id={languageLabelId}>
              {t("语言", "Language")}
            </div>
            <div role="group" aria-labelledby={languageLabelId}>
              {languageOptions(systemLocale(navigator.languages?.length ? navigator.languages : [navigator.language])).map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className={`ctx-item sb-lang-item${localePref === o.value ? " checked" : ""}`}
                  role="menuitemradio"
                  aria-checked={localePref === o.value}
                  lang={o.lang}
                  onClick={() => {
                    // 切语言不关菜单：立刻看到菜单本身换了语言，确认生效
                    setLocalePref(o.value);
                  }}
                >
                  <span>{o.label}</span>
                  <span className="sb-check" aria-hidden="true">{localePref === o.value ? "✓" : ""}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {menu && (
        <>
          <div
            className="ctx-backdrop"
            onMouseDown={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu(null);
            }}
          />
          <div className="ctx-menu sb-menu" style={{ left: menu.x, top: menu.y }}>
            <button
              className="ctx-item"
              onClick={() => {
                setPrefs({ liveMonitor: !live });
                setMenu(null);
              }}
            >
              {live ? t("关闭实时监控", "Turn off live monitoring") : t("开启实时监控", "Turn on live monitoring")}
            </button>
            <button
              className="ctx-item"
              onClick={() => {
                setPrefs({ showResources: false });
                setMenu(null);
              }}
            >
              {t("在底部栏隐藏资源信息", "Hide resource info in the status bar")}
            </button>
          </div>
        </>
      )}
    </footer>
  );
}
