import { useSyncExternalStore } from "react";
import { isWindows } from "./platform";

/** Local-only file manager favorites; never synchronized with a session or server. */
const KEY = "nx.fileManager.localFavorites.v1";
const MAX = 50;

export function favoriteKey(path: string, windows: boolean): string {
  if (windows) {
    const p = path.replace(/\//g, "\\").toLowerCase();
    // C: is drive-relative, not C:\. Keep these distinct.
    return /^[a-z]:\\+$/.test(p) ? `${p.slice(0, 2)}\\` : p.replace(/\\+$/, "");
  }
  return path.replace(/\/+$/, "") || (path.startsWith("/") ? "/" : "");
}

export function addFavorite(list: readonly string[], path: string, windows: boolean): string[] {
  if (!path) return [...list];
  const key = favoriteKey(path, windows);
  return [path, ...list.filter((p) => favoriteKey(p, windows) !== key)].slice(0, MAX);
}

export function removeFavorite(list: readonly string[], path: string, windows: boolean): string[] {
  const key = favoriteKey(path, windows);
  return list.filter((p) => favoriteKey(p, windows) !== key);
}

export function loadFavorites(windows: boolean): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((p): p is string => typeof p === "string")
      .reduceRight<string[]>((list, p) => addFavorite(list, p, windows), []);
  } catch {
    return [];
  }
}

// All panels in the main window share a single snapshot. Write before publishing
// so a storage failure is shown to the caller rather than silently losing changes.
let snapshot: string[] | undefined;
const listeners = new Set<() => void>();
const read = () => snapshot ??= loadFavorites(isWindows());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const useLocalFavorites = () => useSyncExternalStore(subscribe, read);

export function updateLocalFavorites(path: string, remove: boolean): void {
  const update = remove ? removeFavorite : addFavorite;
  const next = update(read(), path, isWindows());
  localStorage.setItem(KEY, JSON.stringify(next));
  snapshot = next;
  listeners.forEach((notify) => notify());
}
