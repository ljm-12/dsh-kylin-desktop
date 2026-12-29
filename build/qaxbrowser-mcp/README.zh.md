# 奇安信可信浏览器离线控制说明（麒麟 ARM64 / Chrome 102）

本安装包内置了**零配置、纯离线**的奇安信浏览器 CDP 1.3 MCP 服务（兼容 `Chrome/102.0.5005.200` 及更高内核）：
- **无需在奇安信浏览器里安装任何扩展插件**
- **无需联网下载 npm 包**（直接使用桌面内置 Node 24）
- **无需手动配置 MCP**：首次启动 DeepSeek Harness Desktop 时自动注册 `qaxbrowser` 到桌面配置（在 **设置 → MCP 服务器** 中可见，随时可自行停用或删除，不会强行写回）

## 日常使用方式（二选一）

### 方式一：完全零操作（默认推荐）
安装完 `.deb` 后直接打开 DeepSeek Harness，在对话里直接说「打开内网 OA 查一下……」。
- 如果当前没有开启调试口的奇安信浏览器，**AI 会自动弹出一个奇安信浏览器窗口并接管**（配置保存在 `~/.config/qaxbrowser-dsh-cdp`，登录一次后长期保留登录态）。

### 方式二：复用日常主配置（书签、内网证书、登录态）
在麒麟开始菜单点击 **「奇安信浏览器（AI 联动）」**（或终端运行 `qaxbrowser-dsh-debug`）打开奇安信浏览器并登录内网业务系统，之后在 DeepSeek Harness 中直接让 AI 操作当前标签页即可。
- 调试端口仅绑定本机回环 `127.0.0.1:9222`，不对外网或局域网暴露。
- 若点击图标时已有未开调试口的普通奇安信窗口在运行，会自动切到独立 AI 联动配置目录启动新窗口，避免冲突。

## 内置工具能力（18 个工具）
- `browser_status` / `browser_launch`：检测连接或拉起奇安信浏览器
- `browser_list_tabs` / `browser_open_tab` / `browser_select_tab` / `browser_close_tab`：标签页管理
- `browser_navigate`：打开网址、前进、后退、刷新
- `browser_snapshot`：读取页面可见文本与交互元素索引（`e1`、`e2`…，支持同源 `iframe` 与 Shadow DOM）
- `browser_click` / `browser_fill` / `browser_press_key` / `browser_select` / `browser_scroll`：点击、UTF-8 中文输入、快捷键、下拉框选择、滚屏
- `browser_upload_file`：本地文件直传 `<input type="file">`，不弹系统文件框
- `browser_screenshot`：页面截图并直接返回给多模态模型
- `browser_wait` / `browser_handle_dialog` / `browser_eval`：等待元素/文本、处理 JS `alert`/`confirm`/`prompt` 弹窗、执行页面脚本

## 可选环境变量
- `DSH_QAX_CDP_PORT=9222`：修改本机 CDP 端口
- `DSH_QAX_AUTO_LAUNCH=0`：关闭自动拉起奇安信（仅连接已手动启动的调试浏览器）
- `DSH_KYLIN_SKIP_QAX_SEED=1`：跳过首次启动自动注册 `qaxbrowser` MCP
