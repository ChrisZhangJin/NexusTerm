/**
 * 右键行为的判定：给定「模式 + Shift + 按键」，回答这次右键该交给程序还是开 NexusTerm 菜单。
 *
 * 背景：tmux 开着 `set -g mouse on` 时，xterm 会把右键 mousedown/mouseup 上报给它，
 * tmux 会弹自己的（看不见的）菜单；用户再从 NexusTerm 菜单里选「粘贴」，粘贴的文本
 * 会被 tmux 菜单当成快捷键吃掉（如 `v` = 竖分屏）。所以「开菜单」的那次右键必须
 * 在到达 xterm 之前被拦掉。
 *
 * 纯函数、零依赖：TerminalView 在事件时读一次偏好调它，测试直接断言它的返回。
 */

/** 右键模式：menu = 只开 NexusTerm 菜单（默认）；shiftMenu = 普通右键给程序，Shift+右键开菜单 */
export type RightClickMode = "menu" | "shiftMenu";

export interface RightClickDecision {
  /** 是否放行给 xterm（鼠标上报 → tmux / vim 等程序） */
  forwardToApp: boolean;
  /** 是否弹出 NexusTerm 自己的右键菜单 */
  showMenu: boolean;
}

/**
 * 判定表：
 * - 非右键（左键 / 中键）：原样放行，从不开菜单；
 * - `menu`（默认）：右键只开菜单，mousedown/mouseup 一律不给程序；
 * - `shiftMenu`：普通右键照旧交给程序（tmux / vim 拿到它，菜单不弹），
 *   Shift+右键才开菜单且不给程序。
 * 未知的 mode（旧数据 / 手改 localStorage）按默认 `menu` 处理。
 */
export function decideRightClick(mode: RightClickMode, shiftKey: boolean, button: number): RightClickDecision {
  if (button !== 2) return { forwardToApp: true, showMenu: false };
  if (mode === "shiftMenu") {
    return shiftKey
      ? { forwardToApp: false, showMenu: true }
      : { forwardToApp: true, showMenu: false };
  }
  return { forwardToApp: false, showMenu: true };
}
