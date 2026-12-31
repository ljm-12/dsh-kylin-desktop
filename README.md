# Official DeepSeek Harness Desktop for Kylin ARM64

English | [中文](README.zh.md)

Build upstream `dsh-v0.4.0-rc.2` at `29eacede0b60be1d4943f53ab40854d55a207ffd`. Desktop runtime, Linux shell UI (frameless caption, application/edit/terminal menus, StatusNotifier tray, close semantics), native ARM64 Office engine, account service, connection recovery, plugins, and HTTP forwarding use the official code. Sign-in and recovery follow the pinned upstream version.

This repository adds no custom plugins or replacement product features. The target is Kylin V10 SP1 ARM64 with UKUI and GLIBC 2.28; installation and intranet model calls still require target-machine acceptance.

## Minimal packaging compatibility

Upstream `0.4.0-rc.2` already ships official Linux desktop support for `linux-x64` AppImage. This repository extends the build selectors and packaging scripts to `linux-arm64` Debian packages (`.deb`) while keeping GLIBC `<= 2.28`:

* **Build target & unpack extensions**: A strict source gate allows changes to only 8 official build/CLI files (`desktop-build-paths.mjs`, `desktop-build-paths.d.mts`, `electron-builder-config.mjs`, `package-target.ts`, `retain-desktop-ci.ts`, `runtime-file-policy.ts`, `prepare-dsh.ts`, `cli/dsh`), one exact post-Host worker cleanup hook in `apps/desktop/src/main.ts`, and the byte-checked `apps/desktop/src/kylin-process-tree.ts`. Packaged `dsh-client-connection` and `dsh-api-gateway` bundles must byte-match the official compilation.
* **Electron-safe `sharp` for Linux ARM64 (`electron/electron#46323`)**: Upstream replaces `sharp` on `linux-x64` with `@janhapke/sharp-electron` because stock `libvips-cpp.so` exports global GLib symbols that collide with Linux Electron's system GLib and segfault on image decode. Because `@janhapke/sharp-electron` only ships `linux-x64`, [Build sharp-electron Linux ARM64](.github/workflows/build-sharp-electron-arm64.yml) prebuilds an ARM64 Rocky Linux 8 (`GLIBC <= 2.28`) tarball from `janhapke/sharp-electron` and publishes it to a GitHub Release. Its exact URL and SHA-512 SRI are pinned in [config/sharp-electron-arm64.json](config/sharp-electron-arm64.json) and verified during `prepare:dsh`.
* **Native ARM64 LibreOfficeKit & node-pty**: `0.4.0-rc.2` ships native `@deepseek-ai/libreoffice-kit-linux-arm64-glibc@0.2.4` (`GLIBC <= 2.28`) unpacked beside `app.asar`, replacing the old WASM fallback and Office ASAR patch. `node-pty@1.2.0-beta.15`'s ARM64 N-API prebuild is checked for `GLIBC <= 2.28` and only rebuilt inside `manylinux_2_28_aarch64` if needed. `landlock-run` is unpacked for all `linux-*` targets.
* **WebSocket empty-frame compatibility**: Kylin V10 SP1 reports `EFAULT / write` on empty Ping `[header, empty]` `writev` calls. When the packaged `ws` (`8.21.3`) lacks an upstream empty-frame omission, `scripts/patch-packaged-websocket.mjs` omits the zero-length payload iovec while preserving identical frame bytes, recorded in `BUILD-INFO.json` and `RUNTIME-PATCH.diff`.
* **Official Linux shell + Kylin worker cleanup**: Follows official `0.4.0-rc.2` Linux behavior (`frame: false` with custom caption buttons `−` / `□` / `×`, caption `×` dismisses to StatusNotifier tray or minimizes, compositor close / `Alt+F4` quits, Electron `44.11.5` from upstream lockfile). After upstream Host/storage teardown in `finishQuit()`, `KylinProcessTree` reaps any remaining owned detached workers with PID-reuse protection.

* **Zero-config offline QiAnXin Browser CDP 1.3 MCP (`Chrome/102` compatible)**: Bundles a zero-dependency stdio MCP server (`/usr/bin/dsh-qaxbrowser-mcp`) automatically seeded once per Desktop profile that attaches to the user's **real default QiAnXin Browser profile** (bookmarks, cookies, intranet OA SSO, client certs) instead of silently spawning a blank isolated window. On startup, `integrate-qaxbrowser-launcher.mjs --auto` applies reversible user-level `.desktop` shadowing (`~/.local/share/applications/` and backed-up Desktop shortcuts, never modifying `/usr/bin` or `/usr/share/applications`; revert anytime via `qaxbrowser-dsh-debug --restore-default` or `DSH_QAX_INTEGRATE_LAUNCHER=0`), plus a Start Menu shortcut (`QiAnXin Browser (DeepSeek AI)` -> `/usr/bin/qaxbrowser-dsh-debug`) supporting graceful `SIGTERM` `--restart-with-cdp` and explicit `--isolated` mode. Loopback-only (`127.0.0.1:9222`, never `--remote-allow-origins=*`, intended for single-user workstations; unpin and re-pin any legacy UKUI taskbar shortcut that hardcodes `/usr/share/applications/*qax*.desktop`). Runs on the packaged Node 24 runtime with no browser extensions and zero upstream source edits. See [build/qaxbrowser-mcp/README.zh.md](build/qaxbrowser-mcp/README.zh.md).

## Public proxy CA

Store the public root and intermediate CA PEM bundle in Actions secret `DMZ_PROXY_CA_CERT`. The build injects the ignored `config/proxy-root-ca.crt`, validates every CA and expiry, rejects duplicate certificates and private keys, compares final packaged bytes, and removes the injected runner file afterward.

Desktop and CLI launchers default `NODE_EXTRA_CA_CERTS` to the bundled CA and preserve explicit overrides and proxy environment variables. Kylin launch compatibility defaults X11/XWayland when `DISPLAY` exists and disables GPU acceleration (`DSH_ENABLE_GPU=1` restores it). Sandbox stays enabled by default (`DSH_KYLIN_NO_SANDBOX=1` overrides).

## Build and verification

1. **One-time (or when `sharp` changes)**: Dispatch [Build sharp-electron Linux ARM64](.github/workflows/build-sharp-electron-arm64.yml) to build, qualify under Electron `44.11.5` (`GLIBC <= 2.28`, zero leaked GLib symbols, crash repro + PNG pixel roundtrip), and publish the ARM64 tarball to GitHub Releases. Record its `url` and `integrity` in [config/sharp-electron-arm64.json](config/sharp-electron-arm64.json).
2. **Build Desktop `.deb`**: Dispatch [Build Kylin ARM64 official desktop](.github/workflows/build-kylin-arm64-desktop.yml) with `dsh-v0.4.0-rc.2`. Native Ubuntu ARM64 runners produce `DeepSeek-Harness-Kylin-ARM64-0.4.0-rc.2.deb`, `SHA256SUMS`, `BUILD-INFO.json`, `UPSTREAM-PATCH.diff`, and `RUNTIME-PATCH.diff` (30-day artifact retention).

Local adapter validation:

```bash
DSH_PROXY_CA_CERT_FILE=/path/to/proxy-ca-bundle.crt node scripts/prepare-proxy-ca.mjs
DSH_TEST_SOURCE=/path/to/pinned/official/checkout node --test tests/*.test.mjs
for script in scripts/*.sh build/*.sh build/qaxbrowser-mcp/*.sh; do bash -n "$script"; done
```

Full local ARM64 packaging:

```bash
DSH_PROXY_CA_CERT_FILE=/path/to/proxy-ca-bundle.crt bash scripts/build-on-arm64.sh /path/to/official/checkout dsh-v0.4.0-rc.2
```

## Target-machine acceptance (Kylin V10 SP1 ARM64)

Fully quit the previous application (including its tray process), verify `sha256sum -c SHA256SUMS`, and install:

```bash
sudo apt install ./DeepSeek-Harness-Kylin-ARM64-0.4.0-rc.2.deb
dpkg-query -W -f='${Version}\n' deepseek-harness-kylin
```

Verify on Kylin V10 SP1:
* Intranet proxy model calls and reconnect stability
* Image upload/preview (`sharp-electron` ARM64) and Office document conversion/preview (native ARM64 LibreOfficeKit)
* UKUI tray registration and caption `×` dismiss-to-tray (confirm `busctl --user --json=short` works with the target `systemd` version), plus clean process exit on Tray Quit
