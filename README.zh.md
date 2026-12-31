# 麒麟 ARM64 官方 DeepSeek Harness 桌面端构建适配

[English](README.md) | 中文

基于官方 `dsh-v0.4.0-rc.2`（commit `29eacede0b60be1d4943f53ab40854d55a207ffd`）构建。桌面运行时、官方 Linux 壳层 UI（无边框标题栏、应用/编辑/终端菜单、StatusNotifier 托盘与关闭语义）、原生 ARM64 Office 引擎、账号服务、连接恢复、插件与 HTTP 转发均使用官方代码，仅保留最小化的麒麟 ARM64 打包适配。

本仓库不添加任何自定义插件或替代业务功能。目标运行环境为银河麒麟 V10 SP1 ARM64（UKUI、GLIBC 2.28）；安装与内网模型调用仍需在目标机完成验收。

## 最小化打包适配说明

官方 `0.4.0-rc.2` 已内置 `linux-x64` AppImage 桌面端支持。本仓库将其扩展到 `linux-arm64` Debian 安装包（`.deb`），并确保全部原生二进制满足 `GLIBC <= 2.28`：

* **源码门禁最小化**：仅允许修改 8 个官方构建/CLI 脚本（`desktop-build-paths.mjs`、`desktop-build-paths.d.mts`、`electron-builder-config.mjs`、`package-target.ts`、`retain-desktop-ci.ts`、`runtime-file-policy.ts`、`prepare-dsh.ts`、`cli/dsh`），以及 `apps/desktop/src/main.ts` 中的退出后子进程清理钩子和字节校验的 `apps/desktop/src/kylin-process-tree.ts`。打包后的 `dsh-client-connection` 与 `dsh-api-gateway` 必须与官方编译产物逐字节一致。
* **Linux ARM64 版 `sharp-electron`（解决 `electron/electron#46323`）**：官方 `sharp` 的 `libvips-cpp.so` 导出全局 GLib 符号，会在 Linux Electron 解码图片时触发段错误；上游仅对 `linux-x64` 替换了 `@janhapke/sharp-electron`。本仓库通过独立的 [Build sharp-electron Linux ARM64](.github/workflows/build-sharp-electron-arm64.yml) 工作流，在 Rocky Linux 8（GLIBC 2.28）容器中使用 `janhapke/sharp-electron` 补丁预编译 ARM64 归档并发布到 GitHub Release，将固定 URL 与 SHA-512 校验和锁定在 [config/sharp-electron-arm64.json](config/sharp-electron-arm64.json) 中，打包时直接校验拉取。
* **原生 ARM64 Office 引擎与 `node-pty`**：`0.4.0-rc.2` 已自带原生 `@deepseek-ai/libreoffice-kit-linux-arm64-glibc@0.2.4`（`GLIBC <= 2.28`），不再需要旧版 WASM 回退与 ASAR 补丁。`node-pty@1.2.0-beta.15` 预编译二进制满足 `GLIBC <= 2.28` 时直接复用，否则自动在 `manylinux_2_28_aarch64` 容器重编。`landlock-run` 的 ASAR 解包规则已扩展至全部 `linux-*` 架构。
* **WebSocket 空帧兼容**：麒麟 V10 SP1 在发送空 Ping 的 `[header, empty]` `writev` 时会报 `EFAULT / write`。当打包的 `ws`（`8.21.3`）未包含上游空帧修复时，`scripts/patch-packaged-websocket.mjs` 省略零长度载荷 iovec 并保持线缆字节完全一致，改动记录在 `BUILD-INFO.json` 与 `RUNTIME-PATCH.diff` 中。
* **跟随官方 Linux 交互 + 麒麟进程树清理**：跟随 `0.4.0-rc.2` 官方行为（`frame: false` 自绘 40px 标题栏 `−` / `□` / `×`，点击 `×` 最小化到托盘或任务栏，`Alt+F4` 退出，Electron 版本沿用上游锁定的 `44.11.5`），并在 `finishQuit()` 完成官方 Host/存储收尾后由 `KylinProcessTree` 清理残留的脱离式工作进程（含 PID 复用防护）。

* **奇安信可信浏览器零配置离线控制（Chrome 102 / CDP 1.3 MCP）**：安装包内置零第三方依赖的离线 MCP 服务（`/usr/bin/dsh-qaxbrowser-mcp`），首次启动自动注册到桌面配置并直接接管用户的**日常默认奇安信浏览器配置**（保留已有书签、Cookie、内网 OA/SSO 登录态与国密证书，不静默弹出空白隔离浏览器）。桌面端启动时自动执行可逆的用户级快捷方式联动（仅影子覆盖 `~/.local/share/applications/` 并备份更新桌面快捷方式，永不改动 `/usr/bin` 或 `/usr/share/applications`，可随时通过 `qaxbrowser-dsh-debug --restore-default` 一键还原或设置 `DSH_QAX_INTEGRATE_LAUNCHER=0` 停用），并提供开始菜单入口 **「奇安信浏览器（AI 联动）」**（`/usr/bin/qaxbrowser-dsh-debug`，支持优雅 `SIGTERM` 重启 `--restart-with-cdp` 与显式隔离 `--isolated`）。调试端口仅绑定本机回环 `127.0.0.1:9222`（绝不启用 `--remote-allow-origins=*`，适用于单用户工作站；如 UKUI 任务栏旧固定图标直接指向系统 `/usr/share/applications/` 路径，取消固定并从开始菜单重新固定一次即可），无需浏览器扩展、不修改官方核心源码。详细说明见 [build/qaxbrowser-mcp/README.zh.md](build/qaxbrowser-mcp/README.zh.md)。

## 公共代理 CA 注入

将内网代理的根 CA + 中间 CA PEM 束存入 GitHub Actions Secret `DMZ_PROXY_CA_CERT`。构建时注入到 `.gitignore` 忽略的 `config/proxy-root-ca.crt`，校验全部 CA 合法性与有效期、拒绝重复证书和私钥、比对打包字节并在构建结束后删除 runner 临时文件。

桌面端和 CLI 启动器默认将 `NODE_EXTRA_CA_CERTS` 指向内置 CA，同时保留外部显式覆盖与代理环境变量。保留麒麟启动兼容参数：存在 `DISPLAY` 时默认 X11/XWayland，默认禁用 GPU 加速（`DSH_ENABLE_GPU=1` 可恢复），默认启用沙箱（`DSH_KYLIN_NO_SANDBOX=1` 可覆盖）。

## 构建与验证流程

1. **预编 `sharp-electron` ARM64（首次或 `sharp` 升级时执行一次）**：手动触发 [Build sharp-electron Linux ARM64](.github/workflows/build-sharp-electron-arm64.yml)，在原生 ARM64 runner 上编译并完成 Electron `44.11.5` 崩溃回归、PNG 像素往返、`GLIBC <= 2.28` 和零 GLib 符号泄露校验后发布到 GitHub Release，将输出的 `url` 和 `integrity` 写入 [config/sharp-electron-arm64.json](config/sharp-electron-arm64.json)。
2. **构建麒麟 ARM64 `.deb` 包**：手动触发 [Build Kylin ARM64 official desktop](.github/workflows/build-kylin-arm64-desktop.yml)，选择 `dsh-v0.4.0-rc.2`。产出 `DeepSeek-Harness-Kylin-ARM64-0.4.0-rc.2.deb`、`SHA256SUMS`、`BUILD-INFO.json`、`UPSTREAM-PATCH.diff` 与 `RUNTIME-PATCH.diff`（保留 30 天）。

本地适配与语法检查：

```bash
DSH_PROXY_CA_CERT_FILE=/path/to/proxy-ca-bundle.crt node scripts/prepare-proxy-ca.mjs
DSH_TEST_SOURCE=/path/to/pinned/official/checkout node --test tests/*.test.mjs
for script in scripts/*.sh build/*.sh build/qaxbrowser-mcp/*.sh; do bash -n "$script"; done
```

## 麒麟 V10 SP1 ARM64 目标机安装与验收

先完全退出旧版应用（含托盘进程），校验 `sha256sum -c SHA256SUMS` 后安装：

```bash
sudo apt install ./DeepSeek-Harness-Kylin-ARM64-0.4.0-rc.2.deb
dpkg-query -W -f='${Version}\n' deepseek-harness-kylin
```

目标机重点验收项：
* 内网代理会话调用与长连接断线重连稳定性
* 图片附件上传/预览（验证 ARM64 `sharp-electron`）与 Office 文档转换/预览（验证原生 ARM64 LibreOfficeKit）
* UKUI 托盘注册、标题栏 `×` 隐藏到托盘（确认目标机 `systemd` 支持 `busctl --user --json=short`）以及托盘退出后无残留子进程
