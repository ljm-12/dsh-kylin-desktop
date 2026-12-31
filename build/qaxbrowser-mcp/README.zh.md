# 奇安信可信浏览器离线控制说明（麒麟 ARM64 / Chrome 102）

本安装包内置了**零配置、纯离线**的奇安信浏览器 CDP 1.3 MCP 服务（兼容 `Chrome/102.0.5005.200` 及更高内核）：
- **直接接管用户日常默认配置**：复用你原本的书签、Cookie、内网 OA/SSO 登录态、国密证书与已打开标签页，**绝不静默弹出空白隔离浏览器**。
- **无需在奇安信浏览器里安装任何扩展插件**。
- **无需联网下载 npm 包**（直接使用桌面端内置 Node 24）。
- **无需手动配置 MCP**：首次启动 DeepSeek Harness Desktop 时自动注册 `qaxbrowser` 到桌面配置（在 **设置 → MCP 服务器** 中可见，随时可自行停用或删除，不会强行写回）。

## 工作原理与日常使用

### 1. 自动、可逆的用户级快捷方式联动（推荐默认行为）
启动 DeepSeek Harness Desktop 时，会自动执行一次幂等、可逆的用户级快捷方式联动（`integrate-qaxbrowser-launcher.mjs --auto`）：
- **永不修改系统文件**：不改动 `/usr/bin/*`、`/opt/qianxin.com/*` 或 `/usr/share/applications/*`，避免破坏系统包校验与厂商升级。
- **应用菜单影子覆盖**：在 `~/.local/share/applications/` 下为系统中的奇安信浏览器 `.desktop` 生成带托管标记（`# Managed by DeepSeek Harness Kylin (qaxbrowser-dsh-cdp)`）的用户级影子文件，仅将 `Exec=` 重写为 `/usr/bin/qaxbrowser-dsh-debug`，完整保留中文名称、图标、MIME 类型、`--incognito` / `--new-window` 等右键动作参数与 `%U`/`%u`/`%F`/`%f`。
- **桌面快捷方式备份与联动**：自动检查 `~/桌面`、`~/Desktop` 及 `XDG_DESKTOP_DIR` 中指向奇安信浏览器的 `.desktop` 文件，先将原文件备份到 `${XDG_DATA_HOME:-~/.local/share}/dsh-qaxbrowser-backup/`，再就地改写 `Exec=` 并保留原有文件权限。
- 之后只要像平时一样从开始菜单或桌面图标打开奇安信浏览器，就会自动以**日常默认配置 + 仅本机回环 CDP（`127.0.0.1:9222`）**启动，AI 可直接查看并控制当前标签页。

### 2. 若奇安信浏览器此前已以普通模式打开（未开启 CDP）
受 Chrome 102 内核限制，已运行的浏览器进程无法动态开启调试端口。此时：
- `qaxbrowser-mcp` 与 `qaxbrowser-dsh-debug` **都不会静默启动第二个空白隔离浏览器**；点击桌面/菜单快捷方式仍会直接切到或打开在你当前运行的浏览器里。
- 首次需要 AI 接管当前已打开的普通窗口时，可由 AI 征求你的确认后执行优雅重启，或在终端手动执行：
  ```bash
  qaxbrowser-dsh-debug --restart-with-cdp
  ```
  该命令仅发送 `SIGTERM`（**绝不使用 `kill -9` / `SIGKILL`**），等待浏览器完整退出（若被未保存表单弹窗阻塞超过约 10 秒则自动安全中止），随后以默认配置和 `--restore-last-session` 重新拉起并恢复原有标签页与登录态。
- 如果你当前有未保存页面不希望重启主浏览器，也可以显式指定独立隔离配置窗口：
  ```bash
  qaxbrowser-dsh-debug --isolated
  ```

### 3. UKUI 任务栏固定图标特别提示
部分银河麒麟 V10 SP1 的 UKUI 任务栏固定项（`~/.config/ukui/panel*.conf`）会直接写死系统路径 `/usr/share/applications/qaxbrowser-safe-stable.desktop`，从而绕过 `~/.local/share/applications/` 的用户级影子文件。
- 我们**不会自动修改** `~/.config/ukui/panel*.conf`，但支持只读检测：
  ```bash
  qaxbrowser-dsh-debug --integration-status
  ```
- 如果返回结果中的 `ukuiPanelWarnings` 非空，请右键任务栏上的奇安信图标**取消固定**，再从**开始菜单**重新固定一次即可。

## 快捷方式管理与一键恢复

所有用户级快捷方式改动均可随时查看或完整还原：

```bash
# 查看联动状态、托管文件清单与 UKUI 任务栏只读告警（JSON）
qaxbrowser-dsh-debug --integration-status

# 手动启用 / 重新应用用户级快捷方式联动（会清除 .disabled 停用标记）
qaxbrowser-dsh-debug --enable-default

# 一键还原备份的快捷方式、清理托管影子文件，并写入 .disabled 防止下次启动自动重新启用
qaxbrowser-dsh-debug --restore-default
```

卸载 `deepseek-harness-kylin` 软件包（`apt remove` / `apt purge`）时，安装脚本也会自动恢复由本工具托管的用户快捷方式，避免残留失效图标。

## 安全边界说明（单用户本机回环）
- **仅监听本机回环**：始终同时传入 `--remote-debugging-address=127.0.0.1` 与 `--remote-debugging-port=9222`，绝不监听局域网或外网地址。
- **绝不开启 `--remote-allow-origins=*`**：防止跨站 WebSocket 劫持（CSWSH）；本地 Node 24 WebSocket 客户端不发送 `Origin` 头，Chrome 102 无需放宽 Origin 白名单即可直连。
- **绝不强制杀进程**：重启流程严格只发 `SIGTERM`，超时直接中止，保护未保存表单与配置数据库完整性。
- **单用户工作站前提**：TCP `127.0.0.1:9222` 不区分本机不同 Linux UID，因此默认配置开启 CDP 面向**单用户银河麒麟桌面工作站**；如在多用户共享主机上使用，建议执行 `qaxbrowser-dsh-debug --restore-default` 并设置 `DSH_QAX_AUTO_LAUNCH=0`、`DSH_QAX_INTEGRATE_LAUNCHER=0`。

## 内置工具能力
- `browser_status` / `browser_launch`：检测连接、本机 CDP 端口发现、优雅重启（`restart: true`，需用户确认）或显式独立配置启动（`isolated: true`）
- `browser_list_tabs` / `browser_open_tab` / `browser_select_tab` / `browser_close_tab`：标签页管理
- `browser_navigate`：打开网址、前进、后退、刷新
- `browser_snapshot`：读取页面可见文本与交互元素索引（`e1`、`e2`…，支持同源 `iframe` 与 Shadow DOM）
- `browser_click` / `browser_fill` / `browser_press_key` / `browser_select` / `browser_scroll`：点击、UTF-8 中文输入、快捷键、下拉框选择、滚屏
- `browser_upload_file`：本地文件直传 `<input type="file">`，不弹系统文件框
- `browser_screenshot`：页面截图并直接返回给多模态模型
- `browser_wait` / `browser_handle_dialog` / `browser_eval`：等待元素/文本、处理 JS `alert`/`confirm`/`prompt` 弹窗、执行页面脚本

## 可选环境变量
- `DSH_QAX_CDP_PORT=9222`：修改本机 CDP 端口
- `DSH_QAX_INTEGRATE_LAUNCHER=0`：禁止桌面端启动时自动联动用户级奇安信快捷方式
- `DSH_QAX_AUTO_LAUNCH=0`：关闭自动拉起奇安信（仅连接已开启 CDP 的浏览器）
- `DSH_KYLIN_SKIP_QAX_SEED=1`：跳过首次启动自动注册 `qaxbrowser` MCP
- `DSH_QAX_BIN=/path/to/qaxbrowser`：显式指定奇安信浏览器可执行文件路径
