# 问题记录

## 右键打开菜单模式下拖拽上传失败

### 用户报告

开启 Settings 中 Right-click 的 “Open menu (not sent to app)” 后，将文件拖入 NexusTerm，lrzsz 上传处理失败。该现象尚未在本次排查中复现，具体失败表现和错误信息待补充。

### 复现步骤（待验证）

1. 在已连接的 SSH 会话中，确认远端安装 lrzsz，终端处于可执行命令的 shell 提示符。
2. 在设置中将 Right-click 设为 Open menu，并从本地文件管理器将非空文件拖入终端后松开。
3. 记录是否出现拖放提示、是否执行 `rz -E`、终端和通知中的输出，以及远端当前目录中的结果。分别比较菜单关闭、右键打开菜单后仍保持打开，以及关闭菜单后的情况；再用 Shift+right-click 模式对照。

实际：用户报告该设置下上传失败；失败阶段、是否依赖菜单处于打开状态及对照结果均待验证。

期望：该右键模式下文件仍可通过 lrzsz 上传到远端当前目录，内容正确；右键仍只打开 NexusTerm 菜单，不转发给远端程序。

### 已确认代码与待验证方向

- `src/components/TerminalView.tsx` 在终端 host 捕获右键鼠标事件；`contextmenu` 在 ZMODEM 活动时不打开菜单。已连接 SSH 的文件 drop 会先 `queueUpload`，再发送 `rz -E`。这些代码本身不能证明右键模式导致失败。
- 打开的菜单会渲染 `ctx-backdrop`，需检查其覆盖范围、事件目标和拖入时菜单状态，确认是否使 drag/drop 无法到达终端 host；这是待验证假设。拖放提示层设置了 `pointer-events: none`。
- `src-tauri/tauri.conf.json` 及 Linux、Windows 配置均设置 `dragDropEnabled: false`；需按实际平台确认 WebView 是否仍向 host 提供 `Files` 和 `dataTransfer.files`，并检查全局拖放处理。
- 若 drop 已到达，依次检查连接状态、文件过滤、`rz -E` 发送、远端 lrzsz 输出、ZMODEM 握手与排队文件的使用和传输错误。原则上可分别调整事件路由或上传处理以兼容两种功能，但具体修复取决于定位结果。

### 环境待补

NexusTerm 版本或提交、操作系统与版本、WebView 版本、远端系统与 lrzsz 版本、文件类型和大小、菜单打开状态、完整错误输出及对照结果。

### 回归验收

- 在菜单模式下分别验证菜单关闭、打开后和关闭后拖入非空文件；上传完成后比较本地和远端文件哈希，确认内容一致，并检查同名文件处理。
- 验证 Shift+right-click 模式的拖拽上传，以及手动 `rz` 上传和 `sz` 下载没有回归。
- 验证菜单模式的普通右键仍打开 NexusTerm 菜单且不转发到 tmux/vim；Shift 模式的普通右键仍转发，Shift+右键仍打开菜单。
