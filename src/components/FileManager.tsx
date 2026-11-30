import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as RMouseEvent, type MutableRefObject, type ReactNode } from "react";
import { confirm as confirmNative } from "@tauri-apps/plugin-dialog";
import { homeDir } from "@tauri-apps/api/path";
import { api, onSftpProgress, type SftpPhase } from "../api";
import { resolveAuth } from "../lib/auth";
import { normalizeTimeout, toFriendlyError } from "../lib/errors";
import { isWindows } from "../lib/platform";
import { getPrefs } from "../lib/prefs";
import type { AuthMethod, RemoteEntry, SessionRecord } from "../types";
import { kindIcon, viewableKind } from "../lib/viewable";
import { nameMatcher } from "../lib/nameFilter";
import { registerSftpActivity } from "../lib/sftpActivity";
import { favoriteKey, updateLocalFavorites, useLocalFavorites } from "../lib/localFavorites";
import { t, useLocale } from "../i18n";

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} K`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} M`;
  return `${(n / 1024 ** 3).toFixed(1)} G`;
}

export function formatTime(sec: number | null): string {
  if (sec === null) return "—";
  const d = new Date(sec * 1000);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 「类型」列：简化版，不追求还原系统的完整文件类型数据库，够排序/辨认就行 */
export function typeLabel(e: RemoteEntry): string {
  if (e.isDir) return t("文件夹", "Folder");
  const i = e.name.lastIndexOf(".");
  if (i <= 0 || i === e.name.length - 1) return t("文件", "File");
  return t("{ext} 文件", "{ext} file", { ext: e.name.slice(i + 1).toUpperCase() });
}

/** 传输列表的一行。`id` 由前端生成，贯穿整次传输：既用来对上后端推来的进度事件，也用来发取消指令。 */
interface Transfer {
  id: string;
  kind: "upload" | "download";
  name: string;
  size: number;
  transferred: number;
  localPath: string;
  remotePath: string;
  status: "queued" | "running" | "done" | "error" | "canceled";
  /** 经「队列」加入：排队中的项一次只放行一个，前一个结束才轮到下一个 */
  viaQueue?: boolean;
  phase?: SftpPhase;
  error?: string;
  startedAt: number;
  /** 上一次采样的时间戳/字节数，用来算瞬时速度（两次 progress 事件之间的差分） */
  lastSampleAt: number;
  lastSampleBytes: number;
  speed: number;
}

export function formatEta(t: Transfer): string {
  if (t.status !== "running" || t.speed <= 0 || t.size <= 0) return "—";
  const remain = Math.max(0, t.size - t.transferred);
  return formatDuration(remain / t.speed);
}

export function formatDuration(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = (x: number) => String(x).padStart(2, "0");
  return h > 0 ? `${p(h)}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
}

type SortKey = "name" | "size" | "type" | "mtime";

/** 目录永远排文件前面；目录/文件内部再按选中的列比较 */
export function compareEntries(a: RemoteEntry, b: RemoteEntry, key: SortKey, dir: 1 | -1): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  let c: number;
  switch (key) {
    case "size":
      c = a.size - b.size;
      break;
    case "type":
      c = typeLabel(a).localeCompare(typeLabel(b));
      break;
    case "mtime":
      c = (a.mtime ?? 0) - (b.mtime ?? 0);
      break;
    default:
      c = a.name.localeCompare(b.name);
  }
  return c * dir;
}

/** 远端（SFTP）路径拼接：SFTP 协议一律用 `/`，与本机平台无关。 */
function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function parentPath(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  if (trimmed === "") return "/";
  const idx = trimmed.lastIndexOf("/");
  return idx <= 0 ? "/" : trimmed.slice(0, idx);
}

/** 规范化远端路径：折叠 //、处理 . 与 ..，去掉末尾 / */
function normalizeRemote(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

/** 本地路径拼接。沿用 `joinPath` 会在 Windows 上拼出 `C:\Users\dell/file` 这种混写路径。 */
function joinLocal(dir: string, name: string): string {
  const sep = isWindows() ? "\\" : "/";
  return /[\\/]$/.test(dir) ? `${dir}${name}` : `${dir}${sep}${name}`;
}

/**
 * 本地上级目录。Windows 要额外认盘符根，否则按 `/` 切会得到 -1，一路跳到 `/`，整个面板就废了。
 * 已到盘符根时返回空串 —— 后端 `list_local_dir` 据此列出所有可用盘符。
 */
function parentLocal(p: string): string {
  const sep = isWindows() ? "\\" : "/";
  const t = p.replace(/[\\/]+$/, "");
  if (t === "") return "";
  if (/^[A-Za-z]:$/.test(t)) return "";
  const idx = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
  if (idx < 0) return sep;
  const cut = t.slice(0, idx);
  if (cut === "") return sep;
  return /^[A-Za-z]:$/.test(cut) ? `${cut}${sep}` : cut;
}

interface PaneProps {
  title: string;
  path: string;
  entries: RemoteEntry[];
  loading: boolean;
  error: string | null;
  selected: string | null;
  onSelect: (entry: RemoteEntry) => void;
  onActivate: (entry: RemoteEntry) => void;
  onUp: () => void;
  /** 路径栏回车跳转；返回 false 表示路径无效（输入框抖动并保留输入） */
  onNavigate: (p: string) => Promise<boolean>;
  /** 右键：`entry` 为 null 表示点在列表空白处 */
  onContext?: (e: RMouseEvent, entry: RemoteEntry | null) => void;
  /** 每递增一次就打开一次搜索框（右键菜单「搜索」用） */
  findToken: number;
  headerExtra?: ReactNode;
  children?: ReactNode;
}

/** 可编辑路径栏。外部路径变化（双击进目录 / 上级）时要同步回显，故本地另存一份草稿。 */
function PathInput({
  path,
  onNavigate,
}: {
  path: string;
  onNavigate: (p: string) => Promise<boolean>;
}) {
  useLocale();
  const [value, setValue] = useState(path);
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setValue(path);
    setInvalid(false);
  }, [path]);
  const submit = async () => {
    const v = value.trim();
    if (!v || v === path || busy) return;
    setBusy(true);
    const ok = await onNavigate(v);
    setBusy(false);
    if (!ok) {
      // 先清再置，保证连续输错也能重放抖动动画
      setInvalid(false);
      requestAnimationFrame(() => setInvalid(true));
    }
  };
  return (
    <input
      className={`fm-path-input${invalid ? " invalid" : ""}`}
      value={value}
      spellCheck={false}
      title={t("输入路径后回车跳转，Esc 还原", "Type a path and press Enter to go; Esc to revert")}
      disabled={busy}
      onChange={(e) => {
        setValue(e.target.value);
        setInvalid(false);
      }}
      onFocus={(e) => e.currentTarget.select()}
      onKeyDown={(e) => {
        if (e.key === "Enter") void submit();
        else if (e.key === "Escape") {
          setValue(path);
          setInvalid(false);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

interface RowCbs {
  onSelect: (e: RemoteEntry) => void;
  onActivate: (e: RemoteEntry) => void;
  onContext?: (ev: RMouseEvent, e: RemoteEntry | null) => void;
}

/**
 * 单行。回调走 ref、`selected` 传布尔，这样 props 在重渲染之间保持稳定，
 * 进度事件 / 点选 / 拖动传输栏时 memo 能整行跳过——否则万级目录每次都要重建所有行。
 */
const Row = memo(function Row({
  e,
  selected,
  cbs,
}: {
  e: RemoteEntry;
  selected: boolean;
  cbs: MutableRefObject<RowCbs>;
}) {
  // 行是 memo 的：自己订阅语言，切换时「类型」列才会跟着变
  useLocale();
  return (
    <div
      className={`fm-row ${selected ? "selected" : ""}`}
      onClick={() => cbs.current.onSelect(e)}
      onDoubleClick={() => cbs.current.onActivate(e)}
      onContextMenu={(ev) => {
        const { onSelect, onContext } = cbs.current;
        if (!onContext) return;
        ev.preventDefault();
        ev.stopPropagation();
        onSelect(e);
        onContext(ev, e);
      }}
    >
      <span className="fm-icon">{e.isDir ? "📁" : kindIcon(viewableKind(e.name))}</span>
      <span className="fm-name">{e.name}</span>
      <span className="fm-size">{e.isDir ? "" : formatSize(e.size)}</span>
      <span className="fm-type">{typeLabel(e)}</span>
      <span className="fm-mtime">{formatTime(e.mtime)}</span>
    </div>
  );
});

/** 搜索框。草稿放在这里而不是 Pane：敲字不该牵动整张文件列表重渲染。 */
function FindBar({
  focusToken,
  onApply,
  onClose,
}: {
  focusToken: number;
  onApply: (q: string) => void;
  onClose: () => void;
}) {
  useLocale();
  const [draft, setDraft] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, [focusToken]);
  return (
    <div className="fm-find" onMouseDown={(e) => e.stopPropagation()}>
      <input
        ref={ref}
        className="fm-find-input"
        value={draft}
        spellCheck={false}
        placeholder={t("精确匹配；* 通配，如 *.txt", "Exact match; * as wildcard, e.g. *.txt")}
        title={t(
          "不带 * 是整名精确匹配（07.txt）；带 * 为通配（*07.txt = 以 07.txt 结尾）",
          "Without * the whole name must match (07.txt); with * it's a wildcard (*07.txt = ends with 07.txt)"
        )}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onApply(draft);
          else if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <button className="btn" onClick={() => onApply(draft)}>
        {t("过滤", "Filter")}
      </button>
      <button className="btn fm-find-x" onClick={onClose} title={t("关闭 (Esc)", "Close (Esc)")}>
        ✕
      </button>
    </div>
  );
}

function Pane({
  title,
  path,
  entries,
  loading,
  error,
  selected,
  onSelect,
  onActivate,
  onUp,
  onNavigate,
  onContext,
  findToken,
  headerExtra,
  children,
}: PaneProps) {
  useLocale();
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "name", dir: 1 });
  const sorted = useMemo(
    () => [...entries].sort((a, b) => compareEntries(a, b, sort.key, sort.dir)),
    [entries, sort]
  );
  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
  const arrow = (key: SortKey) => (sort.key === key ? (sort.dir === 1 ? " ▲" : " ▼") : "");

  // 搜索 = 按文件名过滤当前目录。点「过滤」或回车才生效（同 Xftp），Esc / × 关闭并还原
  const rootRef = useRef<HTMLDivElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const [filter, setFilter] = useState("");
  const openFind = useCallback(() => {
    setFindOpen(true);
    setFindFocus((n) => n + 1);
  }, []);
  const closeFind = () => {
    setFindOpen(false);
    setFilter("");
    rootRef.current?.focus();
  };
  useEffect(() => {
    if (findToken > 0) openFind();
  }, [findToken, openFind]);
  // 换了目录，旧的过滤词就没意义了
  useEffect(() => {
    setFindOpen(false);
    setFilter("");
  }, [path]);
  const visible = useMemo(() => {
    const match = nameMatcher(filter);
    return filter.trim() ? sorted.filter((e) => match(e.name)) : sorted;
  }, [sorted, filter]);
  const cbs = useRef<RowCbs>({ onSelect, onActivate, onContext });
  cbs.current = { onSelect, onActivate, onContext };

  return (
    <div
      ref={rootRef}
      className="fm-pane"
      // 要先点一下这一栏拿到焦点，Ctrl/Cmd+F 才落在这一栏
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
          e.preventDefault();
          openFind();
        }
      }}
    >
      <div className="fm-pane-head">
        <strong>{title}</strong>
        <PathInput path={path} onNavigate={onNavigate} />
        {headerExtra}
        <button className="btn-row" onClick={onUp} title={t("上级目录", "Parent folder")}>
          ↑
        </button>
      </div>

      <div className="fm-list-head">
        <span className="fm-icon" />
        <button className="fm-name fm-col-btn" onClick={() => toggleSort("name")}>
          {t("名称", "Name")}{arrow("name")}
        </button>
        <button className="fm-size fm-col-btn" onClick={() => toggleSort("size")}>
          {t("大小", "Size")}{arrow("size")}
        </button>
        <button className="fm-type fm-col-btn" onClick={() => toggleSort("type")}>
          {t("类型", "Type")}{arrow("type")}
        </button>
        <button className="fm-mtime fm-col-btn" onClick={() => toggleSort("mtime")}>
          {t("修改时间", "Modified")}{arrow("mtime")}
        </button>
      </div>

      <div className="fm-list-wrap">
        <div
          className="fm-list"
          onContextMenu={(ev) => {
            if (!onContext) return;
            ev.preventDefault();
            onContext(ev, null);
          }}
        >
          {loading && <div className="empty">{t("加载中…", "Loading…")}</div>}
          {error && <div className="error">{error}</div>}
          {!loading && !error && entries.length === 0 && (
            <div className="empty">{t("空目录", "Empty folder")}</div>
          )}
          {!loading && !error && entries.length > 0 && visible.length === 0 && (
            <div className="empty">{t("无匹配项", "No matches")}</div>
          )}
          {visible.map((e) => (
            <Row key={e.path} e={e} selected={selected === e.path} cbs={cbs} />
          ))}
        </div>
        {findOpen && <FindBar focusToken={findFocus} onApply={setFilter} onClose={closeFind} />}
      </div>

      {children && <div className="fm-actions">{children}</div>}
    </div>
  );
}

interface Props {
  session: SessionRecord;
  /** 拥有这个面板的标签——SFTP 连接 id 按它来起，见下面 `sftpId` 的注释 */
  tabId: string;
  passphrase?: string;
  onClose: () => void;
  /** 不活跃时只用 CSS 隐藏、保持挂载（连接、路径、传输列表都留着），这样切标签页不会反复重连 SFTP。 */
  active: boolean;
  /** 取终端当前所在的远端目录。打开面板时远端栏据此直接落到那个目录，而不是家目录。 */
  getCwd?: () => Promise<string | undefined>;
  /** 每次从终端「SFTP 文件管理」进来递增；面板已开着时再点一次，远端栏重新同步到终端目录 */
  navToken?: number;
}

type PaneCtx = { x: number; y: number; side: "local" | "remote"; entry: RemoteEntry | null };

export default function FileManager({ session, tabId, passphrase, onClose, active, getCwd, navToken = 0 }: Props) {
  // 连接 id 按「拥有这个面板的标签」来起，不能按 session.id——两个标签完全可能
  // 连的是同一个已保存 session（同一台机器开两个标签），按 session.id 起的话
  // 第二个面板的 sftp_connect 会直接覆盖第一个在后端 map 里的同名条目，
  // 之后随便哪个面板一关（sftp_close）就把另一个也带断了（"会话不存在"）。
  useLocale();
  // An instance suffix also isolates a panel reopened while its previous connection is closing.
  const [sftpId] = useState(() => `sftp-${tabId}-${crypto.randomUUID()}`);
  const connectionRef = useRef<"connecting" | "ready" | "error">("connecting");
  const connectionEpochRef = useRef(0);
  const [connectAttempt, setConnectAttempt] = useState(0);
  // Saved transfer paths belong to this host/user, even if the session is edited later.
  const connectionSession = useRef(session);
  const passphraseRef = useRef(passphrase);
  passphraseRef.current = passphrase;
  const homeRef = useRef("/");
  const getCwdRef = useRef(getCwd);
  getCwdRef.current = getCwd;

  const [status, setStatus] = useState<"connecting" | "ready" | "error">(
    "connecting"
  );
  const [statusMsg, setStatusMsg] = useState("");

  const [localPath, setLocalPath] = useState("");
  const [localEntries, setLocalEntries] = useState<RemoteEntry[]>([]);
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localSel, setLocalSel] = useState<string | null>(null);
  const [localDeleteBusy, setLocalDeleteBusy] = useState(false);
  const localDeleteBusyRef = useRef(false);
  const favorites = useLocalFavorites();
  const [favoritesOpen, setFavoritesOpen] = useState(false);
  const favoritesRef = useRef<HTMLDivElement>(null);

  const [remotePath, setRemotePath] = useState(".");
  const [remoteEntries, setRemoteEntries] = useState<RemoteEntry[]>([]);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteSel, setRemoteSel] = useState<string | null>(null);
  // 传输完成后的刷新要刷「当时」所在的目录，不是发起传输那一刻闭包里的
  const localPathRef = useRef(localPath);
  localPathRef.current = localPath;
  const remotePathRef = useRef(remotePath);
  remotePathRef.current = remotePath;
  /** 传输栏高度：null = 随内容增长（上限见 CSS），拖过分隔条后固定为用户定的值 */
  const [xferH, setXferH] = useState<number | null>(null);
  const xferRef = useRef<HTMLDivElement>(null);
  const startXferResize = (ev: React.PointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = xferRef.current?.getBoundingClientRect().height ?? 0;
    const el = ev.currentTarget;
    el.setPointerCapture(ev.pointerId);
    let last = startH;
    const move = (e: PointerEvent) => {
      // 往上拖 = 变高。拖动过程直接写 DOM，不走 state：否则每个 pointermove
      // 都让整个面板（含两张文件列表）重渲染；松手时再把最终值落进 state。
      last = Math.max(70, Math.min(startH + (startY - e.clientY), window.innerHeight * 0.75));
      const box = xferRef.current;
      if (box) {
        box.style.height = `${last}px`;
        box.style.maxHeight = "none";
      }
    };
    const up = () => {
      setXferH(last);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const [localFind, setLocalFind] = useState(0);
  const [remoteFind, setRemoteFind] = useState(0);

  /** 不属于「传输」的一次性提示（新建目录失败、路径跳转失败……） */
  const [transferMsg, setTransferMsg] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const transfersRef = useRef(transfers);
  transfersRef.current = transfers;
  // Update before invoking IPC, not after React commits, so a reconnect cannot race a start.
  const runningRef = useRef(new Set<string>());
  const disconnectedRef = useRef(false);
  // 登记传输活动，App 关标签前据此确认
  useEffect(() => registerSftpActivity(tabId, () => ({
    running: runningRef.current.size,
    queued: transfersRef.current.filter((tf) => tf.status === "queued").length,
  })), [tabId]);

  useEffect(() => {
    const sub = onSftpProgress(({ transferId, transferred, total, phase }) => {
      if (!runningRef.current.has(transferId)) return;
      if (phase === "resuming" && disconnectedRef.current) {
        disconnectedRef.current = false;
        connectionRef.current = "ready";
        setStatus("ready");
        setStatusMsg("");
      }
      // 事件是全局广播：别的标签（display:none 但仍挂载）的传输不是我的，
      // 原样返回旧数组，避免白白重渲染
      setTransfers((prev) =>
        !prev.some((t) => t.id === transferId)
          ? prev
          : prev.map((t) => {
              if (t.id !== transferId || t.status !== "running") return t;
              const now = Date.now();
              if (phase !== "transferring" || t.phase !== "transferring" || transferred < t.lastSampleBytes) {
                return { ...t, phase, transferred, size: total || t.size, speed: 0, lastSampleAt: now, lastSampleBytes: transferred };
              }
              const dt = (now - t.lastSampleAt) / 1000;
              const speed = dt > 0.2 ? (transferred - t.lastSampleBytes) / dt : t.speed;
              return {
                ...t,
                transferred,
                size: total || t.size,
                speed: dt > 0.2 ? speed : t.speed,
                lastSampleAt: dt > 0.2 ? now : t.lastSampleAt,
                lastSampleBytes: dt > 0.2 ? transferred : t.lastSampleBytes,
              };
            })
      );
    });
    return () => void sub.then((u) => u());
  }, []);

  /** 本地 / 远端文件列表右键菜单（entry 为 null = 点在空白处） */
  const [ctx, setCtx] = useState<PaneCtx | null>(null);
  /** 传输行右键菜单 */
  const [transferMenu, setTransferCtx] = useState<{ x: number; y: number; id: string } | null>(null);
  const contextTransfer = transferMenu && transfers.find((tf) => tf.id === transferMenu.id);
  const transferCtxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!transferMenu) return;
    const hide = (e: MouseEvent) => {
      if (transferCtxRef.current?.contains(e.target as Node)) return;
      setTransferCtx(null);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setTransferCtx(null);
    const id = requestAnimationFrame(() => {
      document.addEventListener("mousedown", hide);
      document.addEventListener("keydown", esc);
    });
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("mousedown", hide);
      document.removeEventListener("keydown", esc);
    };
  }, [transferMenu]);
  const ctxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ctx) return;
    const hide = (e: MouseEvent) => {
      if (ctxRef.current?.contains(e.target as Node)) return;
      setCtx(null);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setCtx(null);
    const id = requestAnimationFrame(() => {
      document.addEventListener("mousedown", hide);
      document.addEventListener("keydown", esc);
    });
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("mousedown", hide);
      document.removeEventListener("keydown", esc);
    };
  }, [ctx]);

  useEffect(() => {
    if (!favoritesOpen) return;
    const hide = (e: MouseEvent) => {
      if (!favoritesRef.current?.contains(e.target as Node)) setFavoritesOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setFavoritesOpen(false);
    document.addEventListener("mousedown", hide);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", hide);
      document.removeEventListener("keydown", esc);
    };
  }, [favoritesOpen]);

  const updateFavorite = (path: string, remove: boolean) => {
    try {
      updateLocalFavorites(path, remove);
      setTransferMsg(null);
    } catch (e) {
      setTransferMsg(t("无法保存常用目录：{e}", "Couldn't save favorites: {e}", { e: String(e) }));
    }
  };
  const isFavorite = !!localPath && favorites.some((p) => favoriteKey(p, isWindows()) === favoriteKey(localPath, isWindows()));

  const localRequestRef = useRef(0);
  const loadLocal = useCallback(async (p: string) => {
    const request = ++localRequestRef.current;
    setLocalBusy(true);
    setLocalError(null);
    try {
      const list = await api.listLocalDir(p);
      if (request === localRequestRef.current) setLocalEntries(list);
    } catch (e) {
      if (request !== localRequestRef.current) return;
      setLocalError(String(e));
      setLocalEntries([]);
    } finally {
      if (request === localRequestRef.current) setLocalBusy(false);
    }
  }, []);

  const loadRemote = useCallback(async (p: string) => {
    const epoch = connectionEpochRef.current;
    setRemoteBusy(true);
    setRemoteError(null);
    try {
      const list = await api.sftpList(sftpId, p);
      if (epoch === connectionEpochRef.current) setRemoteEntries(list);
    } catch (e) {
      if (epoch !== connectionEpochRef.current) return;
      setRemoteError(String(e));
      setRemoteEntries([]);
    } finally {
      if (epoch === connectionEpochRef.current) setRemoteBusy(false);
    }
  }, [sftpId]);

  useEffect(() => {
    let cancelled = false;
    const session = connectionSession.current;
    const passphrase = passphraseRef.current;
    const reconnecting = connectAttempt > 0;
    void (async () => {
      // On initial open follow the terminal; on reconnect keep the file manager's directory.
      const cwdAsk = reconnecting
        ? Promise.resolve(remotePathRef.current)
        : (getCwdRef.current?.() ?? Promise.resolve(undefined)).catch(() => undefined);
      try {
        if (reconnecting) await api.sftpClose(sftpId);
        // Credentials are only required when a connection cannot be shared.
        const auth: AuthMethod | undefined = await resolveAuth(session, passphrase).catch(() => undefined);
        if (cancelled) return;
        await api.sftpConnect(sftpId, {
          host: session.host,
          port: session.port,
          username: session.username,
          auth,
          cols: 80,
          rows: 24,
          connectTimeoutSecs: normalizeTimeout(session.connectTimeout),
          configId: getPrefs().shareSftpConnection ? session.id : undefined,
        });
        if (cancelled) {
          // Close again if the panel disappeared before the backend registered this session.
          await api.sftpClose(sftpId);
          return;
        }
        const home = await api.sftpHome(sftpId);
        if (cancelled) return;
        const cwd = await cwdAsk;
        if (cancelled) return;
        let start = home;
        let first: RemoteEntry[] | undefined;
        if (cwd && cwd.startsWith("/") && cwd !== home) {
          try {
            first = await api.sftpList(sftpId, cwd);
            start = cwd;
          } catch (e) {
            if (!cancelled && reconnecting) {
              setTransferMsg(t("无法返回远端目录「{p}」：{e}", "Couldn't return to remote folder \"{p}\": {e}", { p: cwd, e: String(e) }));
            }
          }
          if (cancelled) return;
        }
        homeRef.current = home;
        setRemotePath(start);
        setRemoteSel(null);
        if (first) {
          setRemoteEntries(first);
          setRemoteError(null);
        } else {
          await loadRemote(home);
        }
        if (cancelled) return;
        connectionRef.current = "ready";
        setStatus("ready");
      } catch (e) {
        if (cancelled) return;
        connectionRef.current = "error";
        setStatus("error");
        setStatusMsg(toFriendlyError(e).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sftpId, connectAttempt, loadRemote]);

  const reconnectSftp = () => {
    if (connectionRef.current === "connecting" || runningRef.current.size > 0) return;
    disconnectedRef.current = false;
    connectionRef.current = "connecting";
    connectionEpochRef.current++;
    setRemoteBusy(false);
    setStatus("connecting");
    setStatusMsg("");
    setTransferMsg(null);
    setConnectAttempt((n) => n + 1);
  };

  // 面板已开着时再从终端点一次「SFTP 文件管理」：远端栏跟到终端当前目录
  const lastNavRef = useRef(navToken);
  useEffect(() => {
    if (navToken === lastNavRef.current) return;
    lastNavRef.current = navToken;
    if (status !== "ready") return; // 还在连：建连流程自己会去取
    void (async () => {
      const cwd = await (getCwdRef.current?.() ?? Promise.resolve(undefined)).catch(() => undefined);
      if (cwd && cwd.startsWith("/") && cwd !== remotePathRef.current) await gotoRemote(cwd);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navToken, status]);

  // 本地面板从家目录起步。取不到时 Windows 退回盘符根，而不是 POSIX 的 `/`
  useEffect(() => {
    let cancelled = false;
    const request = localRequestRef.current;
    void homeDir().catch(() => isWindows() ? "C:\\" : "/").then((path) => {
      if (cancelled || request !== localRequestRef.current) return;
      localPathRef.current = path;
      setLocalPath(path);
      void loadLocal(path);
    });
    return () => { cancelled = true; };
  }, [loadLocal]);

  useEffect(
    () => () => {
      void api.sftpClose(sftpId).catch(() => {});
    },
    [sftpId]
  );

  /** 本地路径栏跳转：先试列目录，成功才切换 */
  const gotoLocal = async (p: string): Promise<boolean> => {
    const request = ++localRequestRef.current;
    setLocalBusy(true);
    try {
      const list = await api.listLocalDir(p);
      if (request !== localRequestRef.current) return false;
      setTransferMsg(null);
      setLocalSel(null);
      setLocalEntries(list);
      setLocalError(null);
      localPathRef.current = p;
      setLocalPath(p);
      return true;
    } catch (e) {
      if (request === localRequestRef.current) {
        setTransferMsg(t("无法打开本地路径「{p}」：{e}", "Can't open local path \"{p}\": {e}", { p, e: String(e) }));
      }
      return false;
    } finally {
      if (request === localRequestRef.current) setLocalBusy(false);
    }
  };

  /** 远端路径栏跳转：支持 ~ / ~/xxx 与相对路径（相对当前目录） */
  const gotoRemote = async (raw: string): Promise<boolean> => {
    if (connectionRef.current !== "ready") return false;
    const epoch = connectionEpochRef.current;
    let p = raw;
    if (p === "~" || p.startsWith("~/")) p = homeRef.current + p.slice(1);
    else if (!p.startsWith("/")) p = joinPath(remotePath, p);
    p = normalizeRemote(p);
    try {
      const list = await api.sftpList(sftpId, p);
      if (epoch !== connectionEpochRef.current) return false;
      setRemoteSel(null);
      setRemoteEntries(list);
      setRemoteError(null);
      setRemotePath(p);
      return true;
    } catch (e) {
      if (epoch === connectionEpochRef.current) {
        setTransferMsg(t("无法打开远端路径「{p}」：{e}", "Can't open remote path \"{p}\": {e}", { p, e: String(e) }));
      }
      return false;
    }
  };

  const enterLocal = (e: RemoteEntry) => {
    if (e.isDir) {
      void gotoLocal(e.path);
    } else {
      transferEntry("local", e, false);
    }
  };

  const enterRemote = (e: RemoteEntry) => {
    if (connectionRef.current !== "ready") return;
    if (e.isDir) {
      setRemoteSel(null);
      setRemotePath(e.path);
      loadRemote(e.path);
    } else {
      // 双击文件 = 传输（原先是浏览可预览的类型；浏览仍在右键菜单里）
      transferEntry("remote", e, false);
    }
  };

  /** A retry replaces the old row but gets a fresh IPC id to isolate late progress/cancel events. */
  const runTransfer = (
    kind: "upload" | "download",
    name: string,
    local: string,
    remote: string,
    size: number,
    id: string,
    viaQueue = false,
    replaceId = id
  ) => {
    if (connectionRef.current !== "ready" || runningRef.current.has(id)) return;
    runningRef.current.add(id);
    setTransfers((prev) => [
      {
        id,
        kind,
        name,
        size,
        transferred: 0,
        localPath: local,
        remotePath: remote,
        status: "running",
        viaQueue,
        startedAt: Date.now(),
        lastSampleAt: Date.now(),
        lastSampleBytes: 0,
        speed: 0,
      },
      ...prev.filter((t) => t.id !== replaceId),
    ]);
    const run = kind === "upload" ? api.sftpUpload(sftpId, local, remote, id) : api.sftpDownload(sftpId, remote, local, id);
    run.then(
      (n) => {
        runningRef.current.delete(id);
        setTransfers((prev) => prev.map((t) => (t.id === id ? { ...t, status: "done", transferred: n, size: n } : t)));
        if (kind === "upload") void loadRemote(remotePathRef.current);
        else void loadLocal(localPathRef.current);
      },
      (e) => {
        runningRef.current.delete(id);
        const failure = e as { code?: string; message?: string } | undefined;
        const code = failure?.code;
        const message = typeof failure?.message === "string" ? failure.message : String(e);
        const wasCanceling = code === "canceled" || code === "canceledDisconnected";
        if (code === "disconnected" || code === "canceledDisconnected") {
          disconnectedRef.current = true;
          connectionRef.current = "error";
          setStatus("error");
          setStatusMsg(t("已断开，请重连 SFTP", "Disconnected — reconnect SFTP"));
        }
        setTransfers((prev) =>
          prev.map((t) =>
            t.id === id ? { ...t, status: wasCanceling ? "canceled" : "error", error: wasCanceling ? undefined : message } : t
          )
        );
      }
    );
  };

  const doUpload = async () => {
    const src = localEntries.find((e) => e.path === localSel);
    if (!src || src.isDir) {
      setTransferMsg(t("请先在左侧选择一个本地文件", "Select a local file on the left first"));
      return;
    }
    runTransfer("upload", src.name, src.path, joinPath(remotePath, src.name), src.size, crypto.randomUUID());
  };

  const doDownload = async () => {
    const src = remoteEntries.find((e) => e.path === remoteSel);
    if (!src || src.isDir) {
      setTransferMsg(t("请先在右侧选择一个远端文件", "Select a remote file on the right first"));
      return;
    }
    runTransfer("download", src.name, joinLocal(localPath, src.name), src.path, src.size, crypto.randomUUID());
  };

  /** 右键「传输」/「队列」：`side` 是被点的那一栏，本地 → 上传，远端 → 下载 */
  const transferEntry = (side: "local" | "remote", e: RemoteEntry, queued: boolean) => {
    if (status !== "ready") return;
    if (e.isDir) {
      setTransferMsg(t("暂不支持传输目录，请选择文件", "Folder transfer isn't supported yet; select a file"));
      return;
    }
    const kind = side === "local" ? "upload" : "download";
    const local = side === "local" ? e.path : joinLocal(localPath, e.name);
    const remote = side === "local" ? joinPath(remotePath, e.name) : e.path;
    const id = crypto.randomUUID();
    if (!queued) {
      runTransfer(kind, e.name, local, remote, e.size, id);
      return;
    }
    const now = Date.now();
    setTransfers((prev) => [
      {
        id,
        kind,
        name: e.name,
        size: e.size,
        transferred: 0,
        localPath: local,
        remotePath: remote,
        status: "queued",
        viaQueue: true,
        startedAt: now,
        lastSampleAt: now,
        lastSampleBytes: 0,
        speed: 0,
      },
      ...prev,
    ]);
  };

  // 队列按加入顺序（列表是新的在前，所以从尾部找）一次放行一个，
  // 而且要等手动「传输」的那些也结束——排队就是排在所有正在传的后面
  useEffect(() => {
    if (status !== "ready") return;
    if (runningRef.current.size > 0) return;
    const next = [...transfers].reverse().find((t) => t.status === "queued");
    if (next) runTransfer(next.kind, next.name, next.localPath, next.remotePath, next.size, next.id, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transfers, status]);

  const retryTransfer = async (tf: Transfer) => {
    setTransferCtx(null);
    const canRetry = () =>
      connectionRef.current === "ready" && transfersRef.current.some((row) => row.id === tf.id &&
        (row.status === "error" || row.status === "canceled"));
    if (!canRetry() || runningRef.current.size > 0) return;
    const dest = tf.kind === "upload" ? tf.remotePath : tf.localPath;
    try {
      const ok = await confirmNative(t(
        "从 0 B 重新传输「{name}」？不会覆盖已存在的目标文件：\n{dest}",
        "Restart \"{name}\" from 0 B? An existing destination will not be overwritten:\n{dest}",
        { name: tf.name, dest }
      ), { kind: "warning", okLabel: t("从头重试", "Retry from start"), cancelLabel: t("取消", "Cancel") });
      if (!ok || !canRetry()) return;
      if (runningRef.current.size > 0) {
        setTransferMsg(t("请等待正在进行的传输结束后再重试。", "Wait for active transfers to finish before retrying."));
        return;
      }
      setTransferMsg(null);
      // Claim the old id synchronously so confirmations can't start two attempts for one row.
      transfersRef.current = transfersRef.current.filter((row) => row.id !== tf.id);
      runTransfer(tf.kind, tf.name, tf.localPath, tf.remotePath, tf.size, crypto.randomUUID(), false, tf.id);
    } catch (e) {
      setTransferMsg(t("无法重试：{e}", "Couldn't retry: {e}", { e: String(e) }));
    }
  };

  const cancelTransfer = (t: Transfer) => {
    if (t.status === "queued") {
      setTransfers((prev) => prev.map((x) => (x.id === t.id ? { ...x, status: "canceled" } : x)));
      return;
    }
    if (t.status !== "running" || !runningRef.current.has(t.id)) return;
    void api.sftpCancelTransfer(t.id).catch(() => {});
  };

  const removeTransfer = (id: string) => setTransfers((prev) => prev.filter((t) => t.id !== id));
  const clearFinishedTransfers = () =>
    setTransfers((prev) => prev.filter((t) => t.status === "running" || t.status === "queued"));
  const cancelAllTransfers = () =>
    transfers.filter((t) => t.status === "running" || t.status === "queued").forEach(cancelTransfer);

  const revealLocal = async (path: string) => {
    try {
      const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
      await revealItemInDir(path);
    } catch {
      /* 打不开就算了 */
    }
  };

  /** 在新窗口中浏览：md / html 渲染，图片/音视频播放，配置文件高亮 */
  const doView = async (entry: RemoteEntry) => {
    setCtx(null);
    if (connectionRef.current !== "ready") return;
    setTransferMsg(t("正在打开「{name}」…", "Opening \"{name}\"…", { name: entry.name }));
    try {
      await api.viewerOpenSftp(
        sftpId,
        entry.path,
        `${session.username}@${session.host}:${entry.path}`
      );
      setTransferMsg(null);
    } catch (e) {
      setTransferMsg(t("浏览失败：{e}", "Couldn't open viewer: {e}", { e: String(e) }));
    }
  };

  const doMkdir = async () => {
    const name = prompt(t("新目录名称", "New folder name"));
    if (!name) return;
    try {
      await api.sftpMkdir(sftpId, joinPath(remotePath, name));
      await loadRemote(remotePath);
    } catch (e) {
      setTransferMsg(t("创建失败: {e}", "Create failed: {e}", { e: String(e) }));
    }
  };

  const doDelete = async (entry?: RemoteEntry) => {
    const src = entry ?? remoteEntries.find((e) => e.path === remoteSel);
    if (!src) {
      setTransferMsg(t("请先在右侧选择要删除的条目", "Select an item on the right to delete first"));
      return;
    }
    if (!confirm(t("删除远端「{name}」？", "Delete remote \"{name}\"?", { name: src.name }))) return;
    try {
      await api.sftpRemove(sftpId, src.path, src.isDir);
      setRemoteSel(null);
      await loadRemote(remotePath);
    } catch (e) {
      setTransferMsg(t("删除失败: {e}", "Delete failed: {e}", { e: String(e) }));
    }
  };

  const doRename = async (entry?: RemoteEntry) => {
    const src = entry ?? remoteEntries.find((e) => e.path === remoteSel);
    if (!src) {
      setTransferMsg(t("请先在右侧选择要重命名的条目", "Select an item on the right to rename first"));
      return;
    }
    const name = prompt("新名称", src.name);
    if (!name) return;
    try {
      await api.sftpRename(sftpId, src.path, joinPath(remotePath, name));
      await loadRemote(remotePath);
    } catch (e) {
      setTransferMsg(t("重命名失败: {e}", "Rename failed: {e}", { e: String(e) }));
    }
  };

  const doRenameLocal = async (src: RemoteEntry) => {
    const name = prompt("新名称", src.name);
    if (!name || name === src.name) return;
    try {
      await api.renameLocal(src.path, joinLocal(localPath, name));
      setLocalSel(null);
      await loadLocal(localPath);
    } catch (e) {
      setTransferMsg(t("重命名失败: {e}", "Rename failed: {e}", { e: String(e) }));
    }
  };

  const doDeleteLocal = async (src: RemoteEntry) => {
    setCtx(null);
    if (localDeleteBusyRef.current) return;
    localDeleteBusyRef.current = true;
    setLocalDeleteBusy(true);
    try {
      const ok = await confirmNative(t(
        "永久删除此本地项目？删除后无法撤销，仅可删除空文件夹。\n\n{path}",
        "Permanently delete this local item? This cannot be undone. Only empty folders can be deleted.\n\n{path}",
        { path: src.path }
      ), { kind: "warning", okLabel: t("永久删除", "Delete Permanently"), cancelLabel: t("取消", "Cancel") });
      if (!ok) return;
      setTransferMsg(null);
      await api.deleteLocal(src.path);
      setLocalSel((selected) => selected === src.path ? null : selected);
      await loadLocal(localPathRef.current);
    } catch (e) {
      setTransferMsg(t("无法删除本地项目：{e}", "Couldn't delete the local item: {e}", { e: String(e) }));
    } finally {
      localDeleteBusyRef.current = false;
      setLocalDeleteBusy(false);
    }
  };

  const copyRemotePath = async (p: string) => {
    try {
      await api.clipboardWrite(p);
      setTransferMsg(t("已复制路径：{p}", "Path copied: {p}", { p }));
    } catch (e) {
      setTransferMsg(t("复制失败: {e}", "Copy failed: {e}", { e: String(e) }));
    }
  };

  const openPaneCtx = (side: "local" | "remote", ev: RMouseEvent, entry: RemoteEntry | null) =>
    setCtx({
      side,
      entry,
      x: Math.min(ev.clientX, window.innerWidth - 200),
      y: Math.min(ev.clientY, window.innerHeight - (side === "remote" ? 320 : 220)),
    });

  const recovering = transfers.some((row) => row.status === "running" && row.phase === "reconnecting");

  return (
    <div className="fm" style={{ display: active ? "flex" : "none" }}>
      <div className="fm-head">
        <strong>SFTP · {session.name}</strong>
        <span className={`fm-status fm-status-${status}`}>
          {recovering ? t("已断开，正在重连…", "Disconnected — reconnecting…")
            : status === "ready"
            ? t("已连接", "Connected")
            : status === "connecting"
              ? t("连接中…", "Connecting…")
              : statusMsg || t("失败", "Failed")}
        </span>
        <button
          className="btn"
          onClick={reconnectSftp}
          disabled={status === "connecting" || runningRef.current.size > 0}
          title={t("没有正在传输的文件时，可先重连 SFTP，再重试失败的传输", "If the connection has dropped, wait for active transfers to finish, reconnect SFTP, then retry failed transfers")}
        >
          {t("重连 SFTP", "Reconnect SFTP")}
        </button>
        <button className="btn" onClick={onClose}>
          {t("关闭", "Close")}
        </button>
      </div>

      <div className="fm-body">
        <Pane
          title={t("本地", "Local")}
          path={localPath}
          entries={localEntries}
          loading={localBusy}
          error={localError}
          selected={localSel}
          onSelect={(e) => setLocalSel(e.path)}
          onActivate={enterLocal}
          onUp={() => void gotoLocal(parentLocal(localPath))}
          onNavigate={gotoLocal}
          onContext={(ev, entry) => openPaneCtx("local", ev, entry)}
          findToken={localFind}
          headerExtra={
            <div className="fm-favorites" ref={favoritesRef}>
              <button
                className="btn-row"
                aria-expanded={favoritesOpen}
                onClick={() => setFavoritesOpen((open) => !open)}
                title={t("本地常用目录", "Local favorites")}
              >
                ★ {t("常用", "Favorites")}
              </button>
              {favoritesOpen && (
                <div className="fm-favorites-menu">
                  <button
                    className="ctx-item"
                    disabled={!localPath || isFavorite || localBusy || !!localError}
                    onClick={() => updateFavorite(localPath, false)}
                  >
                    {isFavorite ? t("当前目录已在常用中", "Current folder is already a favorite") : t("收藏当前目录", "Save current folder")}
                  </button>
                  <div className="ctx-sep" />
                  {favorites.length === 0 && <div className="fm-favorites-empty">{t("还没有常用目录", "No favorites yet")}</div>}
                  {favorites.map((p) => (
                    <div key={favoriteKey(p, isWindows())} className="fm-favorite-row">
                      <button
                        className="ctx-item fm-favorite-path"
                        title={p}
                        onClick={async () => {
                          setFavoritesOpen(false);
                          await gotoLocal(p);
                        }}
                      >
                        {p}
                      </button>
                      <button
                        className="btn-row"
                        aria-label={t("移除常用目录 {p}", "Remove favorite {p}", { p })}
                        title={t("从常用中移除", "Remove from favorites")}
                        onClick={() => updateFavorite(p, true)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          }
        >
          <button className="btn" onClick={doUpload} disabled={status !== "ready"}>
            {t("上传 →", "Upload →")}
          </button>
          <button className="btn" onClick={() => void loadLocal(localPath)}>
            {t("刷新", "Refresh")}
          </button>
        </Pane>

        <Pane
          title={t("远端", "Remote")}
          path={remotePath}
          entries={remoteEntries}
          loading={remoteBusy}
          error={remoteError}
          selected={remoteSel}
          onSelect={(e) => setRemoteSel(e.path)}
          onActivate={enterRemote}
          onUp={() => {
            if (connectionRef.current !== "ready") return;
            const p = parentPath(remotePath);
            setRemotePath(p);
            loadRemote(p);
          }}
          onNavigate={gotoRemote}
          onContext={(ev, entry) => openPaneCtx("remote", ev, entry)}
          findToken={remoteFind}
        >
          <button className="btn" onClick={doDownload} disabled={status !== "ready"}>
            {t("← 下载", "← Download")}
          </button>
          <button className="btn" onClick={() => void loadRemote(remotePath)} disabled={status !== "ready"}>
            {t("刷新", "Refresh")}
          </button>
          <button className="btn" onClick={doMkdir} disabled={status !== "ready"}>
            {t("新建目录", "New folder")}
          </button>
          <button className="btn" onClick={() => void doRename()} disabled={status !== "ready"}>
            {t("重命名", "Rename")}
          </button>
          <button
            className="btn danger"
            onClick={() => void doDelete()}
            disabled={status !== "ready"}
          >
            {t("删除", "Delete")}
          </button>
        </Pane>
      </div>

      {transferMsg && <div className="fm-transfer" role="status">{transferMsg}</div>}

      {transfers.length > 0 && (
        <div
          ref={xferRef}
          className="fm-xfer"
          style={xferH != null ? { height: xferH, maxHeight: "none" } : undefined}
        >
          <div
            className="fm-xfer-resize"
            title={t("上下拖动调整高度，双击还原", "Drag to resize; double-click to reset")}
            onPointerDown={startXferResize}
            onDoubleClick={() => setXferH(null)}
          />
          <div className="fm-xfer-head">
            <span>{t("名称", "Name")}</span>
            <span>{t("状态", "Status")}</span>
            <span>{t("进度", "Progress")}</span>
            <span>{t("大小", "Size")}</span>
            <span>{t("本地路径", "Local path")}</span>
            <span>&lt;-&gt;</span>
            <span>{t("远程路径", "Remote path")}</span>
            <span>{t("速度", "Speed")}</span>
            <span>{t("剩余", "Left")}</span>
            <button className="btn-row fm-xfer-clear" onClick={clearFinishedTransfers} title={t("清除已完成", "Clear finished")}>
              ✕
            </button>
          </div>
          <div className="fm-xfer-list">
            {transfers.map((tf) => {
              const pct = tf.size > 0 ? Math.min(100, Math.round((tf.transferred / tf.size) * 100)) : 0;
              return (
                <div
                  key={tf.id}
                  className="fm-xfer-row"
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    setTransferCtx({
                      x: Math.min(ev.clientX, window.innerWidth - 180),
                      y: Math.min(ev.clientY, window.innerHeight - 200),
                      id: tf.id,
                    });
                  }}
                >
                  <span className="fm-xfer-name" title={tf.name}>
                    {tf.name}
                  </span>
                  <span className={`fm-xfer-status fm-xfer-status-${tf.status}`}>
                    {tf.status === "queued"
                      ? t("排队中", "Queued")
                      : tf.status === "running"
                      ? tf.phase === "reconnecting" ? t("正在重连…", "Reconnecting…")
                        : tf.phase === "resuming" ? t("正在验证续传…", "Verifying resume…")
                        : t("进行中", "In progress")
                      : tf.status === "done"
                        ? t("已完成", "Done")
                        : tf.status === "canceled"
                          ? t("已取消", "Canceled")
                          : t("失败", "Failed")}
                  </span>
                  <span className="fm-xfer-progress">
                    <span className="fm-xfer-bar">
                      <span className="fm-xfer-bar-fill" style={{ width: `${pct}%` }} />
                    </span>
                    {pct}%
                  </span>
                  <span className="fm-xfer-size">
                    {formatSize(tf.transferred)}
                    {tf.size > 0 ? ` / ${formatSize(tf.size)}` : ""}
                  </span>
                  <span className="fm-xfer-path" title={tf.localPath}>
                    {tf.localPath}
                  </span>
                  <span className="fm-xfer-dir">{tf.kind === "upload" ? "↑" : "↓"}</span>
                  <span className="fm-xfer-path" title={tf.remotePath}>
                    {tf.remotePath}
                  </span>
                  <span className="fm-xfer-speed">{tf.status === "running" && tf.phase === "transferring" ? `${formatSize(tf.speed)}/s` : "—"}</span>
                  <span className="fm-xfer-eta">{formatEta(tf)}</span>
                  {tf.status === "error" && (
                    <div className="fm-xfer-error" role="status">
                      <span>{tf.error || t("未知错误", "Unknown error")}</span>
                      <button className="btn" disabled={status !== "ready" || runningRef.current.size > 0} onClick={() => void retryTransfer(tf)}>
                        {t("从头重试", "Retry from start")}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {transferMenu && contextTransfer && (
        <div ref={transferCtxRef} className="ctx-menu" style={{ left: transferMenu.x, top: transferMenu.y }}>
          <button
            className="ctx-item"
            disabled={contextTransfer.status !== "running" && contextTransfer.status !== "queued"}
            onClick={() => {
              cancelTransfer(contextTransfer);
              setTransferCtx(null);
            }}
          >
            {t("取消", "Cancel")}
          </button>
          <button
            className="ctx-item"
            disabled={
              status !== "ready" ||
              runningRef.current.size > 0 ||
              contextTransfer.status === "running" ||
              contextTransfer.status === "queued" ||
              contextTransfer.status === "done"
            }
            onClick={() => void retryTransfer(contextTransfer)}
          >
            {t("从头重试", "Retry from start")}
          </button>
          <button
            className="ctx-item"
            onClick={() => void revealLocal(contextTransfer.localPath)}
          >
            {t("在资源管理器中打开", "Show in folder")}
          </button>
          <div className="ctx-sep" />
          <button
            className="ctx-item"
            disabled={contextTransfer.status === "running"}
            onClick={() => {
              removeTransfer(contextTransfer.id);
              setTransferCtx(null);
            }}
          >
            {t("删除本条记录", "Remove from list")}
          </button>
          <button
            className="ctx-item"
            onClick={() => {
              clearFinishedTransfers();
              setTransferCtx(null);
            }}
          >
            {t("清除已完成", "Clear finished")}
          </button>
          <button
            className="ctx-item danger"
            onClick={() => {
              cancelAllTransfers();
              setTransferCtx(null);
            }}
          >
            {t("全部取消", "Cancel all")}
          </button>
        </div>
      )}

      {ctx && (() => {
        const { side, entry } = ctx;
        const remote = side === "remote";
        const xferOk = status === "ready" && !!entry && !entry.isDir;
        const xferTip = entry?.isDir ? t("暂不支持传输目录", "Folder transfer isn't supported yet") : undefined;
        const done = () => setCtx(null);
        return (
          <div ref={ctxRef} className="ctx-menu" style={{ left: ctx.x, top: ctx.y }}>
            {remote && entry?.isDir && (
              <button
                className="ctx-item"
                onClick={() => {
                  done();
                  enterRemote(entry);
                }}
              >
                {t("打开", "Open")}
              </button>
            )}
            {remote && entry && !entry.isDir && (
              <button
                className="ctx-item"
                disabled={status !== "ready" || !viewableKind(entry.name)}
                title={
                  viewableKind(entry.name)
                    ? t("在新窗口中查看", "View in a new window")
                    : t(
                        "支持 Markdown、HTML、图片、音频、视频、文本与配置文件（json/yaml/toml/ini/conf/xml/sql…）",
                        "Supports Markdown, HTML, images, audio, video, text and config files (json/yaml/toml/ini/conf/xml/sql…)"
                      )
                }
                onClick={() => void doView(entry)}
              >
                {t("浏览", "View")}
              </button>
            )}
            <button
              className="ctx-item"
              disabled={!xferOk}
              title={xferTip}
              onClick={() => {
                done();
                if (entry) transferEntry(side, entry, false);
              }}
            >
              {t("传输", "Transfer")}
            </button>
            <button
              className="ctx-item"
              disabled={!xferOk}
              title={xferTip ?? t("加入传输队列，按顺序逐个传输", "Add to the transfer queue; files go one at a time")}
              onClick={() => {
                done();
                if (entry) transferEntry(side, entry, true);
              }}
            >
              {t("队列", "Queue")}
            </button>
            <div className="ctx-sep" />
            <button
              className="ctx-item"
              onClick={() => {
                done();
                if (remote) setRemoteFind((n) => n + 1);
                else setLocalFind((n) => n + 1);
              }}
            >
              {t("搜索", "Search")}
            </button>
            {remote && (
              <button
                className="ctx-item"
                onClick={() => {
                  done();
                  void copyRemotePath(entry ? entry.path : remotePath);
                }}
              >
                {t("复制路径", "Copy path")}
              </button>
            )}
            <button
              className="ctx-item"
              disabled={!entry || (remote && status !== "ready")}
              onClick={() => {
                done();
                if (!entry) return;
                if (remote) void doRename(entry);
                else void doRenameLocal(entry);
              }}
            >
              {t("重命名", "Rename")}
            </button>
            {remote && (
              <button
                className="ctx-item danger"
                disabled={!entry || status !== "ready"}
                onClick={() => {
                  done();
                  if (entry) void doDelete(entry);
                }}
              >
                {t("删除", "Delete")}
              </button>
            )}
            {!remote && entry && (
              <button className="ctx-item danger" disabled={localDeleteBusy || localBusy} onClick={() => void doDeleteLocal(entry)}>
                {t("删除", "Delete")}
              </button>
            )}
            <div className="ctx-sep" />
            <button
              className="ctx-item"
              disabled={remote && status !== "ready"}
              onClick={() => {
                done();
                if (remote) void loadRemote(remotePath);
                else void loadLocal(localPath);
              }}
            >
              {t("刷新", "Refresh")}
            </button>
          </div>
        );
      })()}
    </div>
  );
}
