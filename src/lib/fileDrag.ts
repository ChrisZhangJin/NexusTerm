/**
 * 拖拽载荷里是否带外部文件（`dataTransfer.types` 含 "Files"）。
 * 终端 host、右键菜单的 backdrop / 菜单本体共用同一判定，保证它们对「文件拖入」的反应一致。
 */
export function hasFileDrag(types: ArrayLike<string> | null | undefined): boolean {
  return Array.from(types ?? []).includes("Files");
}
