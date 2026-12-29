# 奇安信可信浏览器离线 MCP 控制说明（麒麟 ARM64 / Chrome 102）

本安装包内置了零第三方依赖、纯离线运行的奇安信浏览器 CDP 1.3 MCP 服务（兼容 `Chrome/102.0.5005.200` 及更高内核），**无需在奇安信浏览器里安装任何扩展插件，也无需联网下载 npm 包**。

## 1. 在 DeepSeek Harness 中添加 MCP 服务器

打开 DeepSeek Harness Desktop → **设置 → MCP 服务器 → 添加**，按以下填写：

- **名称**：`qaxbrowser`
- **传输方式（Transport）**：`stdio`
- **命令（Command）**：`dsh-qaxbrowser-mcp`
- **参数（Args）**：留空
- **环境变量（可选）**：
  - `DSH_QAX_CDP_PORT=9222`（默认即为 `9222`）
  - `DSH_QAX_AUTO_LAUNCH=1`（可选：未检测到已开的调试浏览器时自动拉起独立奇安信窗口）

或者直接在 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 的 `mcp` 配置中挂载：

```yaml
- id: mcp-server-qaxbrowser
  name: '@deepseek-ai/dsh-mcp-manager/server'
  config:
    serverName: qaxbrowser
    transport: stdio
    command: dsh-qaxbrowser-mcp
    args: []
```

## 2. 启动带本机调试端口的奇安信浏览器

### 方式一：复用现有登录态和内网证书（推荐）
先关闭正在运行的奇安信窗口，再执行：
```bash
qaxbrowser-dsh-debug
```
浏览器会仅在本机回环地址 `127.0.0.1:9222` 开启调试接口（不对外网/局域网开放），正常登录内网 OA 后即可让 AI 接管当前标签页。

### 方式二：不关闭现有浏览器，启动独立 AI 专用窗口
```bash
qaxbrowser-dsh-debug --isolated
```
（使用独立配置目录 `~/.config/qaxbrowser-dsh-cdp`。）

## 3. 内置工具能力
- `browser_status` / `browser_launch`：检测连接或启动奇安信浏览器
- `browser_list_tabs` / `browser_open_tab` / `browser_select_tab` / `browser_close_tab`：标签页管理
- `browser_navigate`：打开网址、前进、后退、刷新
- `browser_snapshot`：读取页面可见文本与交互元素索引（`e1`、`e2`…，支持同源 `iframe` 与 Shadow DOM）
- `browser_click` / `browser_fill` / `browser_press_key` / `browser_select` / `browser_scroll`：点击、中文输入、快捷键、下拉框选择、滚屏
- `browser_upload_file`：本地文件直传 `<input type="file">`，不弹系统文件框
- `browser_screenshot`：页面截图并直接返回给多模态模型
- `browser_wait` / `browser_handle_dialog` / `browser_eval`：等待元素/文本、处理 JS `alert`/`confirm`/`prompt` 弹窗、执行页面脚本
