#!/usr/bin/env bash
set -euo pipefail
APP_DIR='/opt/DeepSeek Harness Kylin'
test -x "$APP_DIR/deepseek-harness-kylin.bin"
test -x "$APP_DIR/deepseek-harness-kylin"
ln -sfn "$APP_DIR/deepseek-harness-kylin" /usr/bin/deepseek-harness-kylin
ln -sfn "$APP_DIR/deepseek-harness-kylin" /usr/bin/dsh-intranet
chmod 755 "$APP_DIR/resources/runtime/cli/bin/dsh"
chmod 755 \
  "$APP_DIR/resources/qaxbrowser-mcp/dsh-qaxbrowser-mcp.sh" \
  "$APP_DIR/resources/qaxbrowser-mcp/launch-qaxbrowser-debug.sh" \
  "$APP_DIR/resources/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs" \
  "$APP_DIR/resources/qaxbrowser-mcp/seed-qaxbrowser-mcp.mjs" \
  "$APP_DIR/resources/qaxbrowser-mcp/qaxbrowser-mcp.mjs"
ln -sfn "$APP_DIR/resources/qaxbrowser-mcp/dsh-qaxbrowser-mcp.sh" /usr/bin/dsh-qaxbrowser-mcp
ln -sfn "$APP_DIR/resources/qaxbrowser-mcp/launch-qaxbrowser-debug.sh" /usr/bin/qaxbrowser-dsh-debug
QAX_ICON="web-browser"
if [[ -f /usr/share/applications/qaxbrowser-safe-stable.desktop ]]; then
  DETECTED_ICON="$(sed -n 's/^Icon=//p' /usr/share/applications/qaxbrowser-safe-stable.desktop | head -n 1 || true)"
  [[ -n "$DETECTED_ICON" ]] && QAX_ICON="$DETECTED_ICON"
elif [[ -f /opt/qianxin.com/qaxbrowser/product_logo_256.png ]]; then
  QAX_ICON="/opt/qianxin.com/qaxbrowser/product_logo_256.png"
fi
mkdir -p /usr/share/applications
cat > /usr/share/applications/qaxbrowser-dsh-debug.desktop <<EOF
[Desktop Entry]
Type=Application
Name=QiAnXin Browser (DeepSeek AI)
Name[zh_CN]=奇安信浏览器（AI 联动）
Comment=Launch QiAnXin Browser with local-only CDP debugging (127.0.0.1:9222) for DeepSeek Harness
Comment[zh_CN]=以本机调试模式启动奇安信可信浏览器，供 DeepSeek Harness 直接控制网页
Exec=/usr/bin/qaxbrowser-dsh-debug %U
Icon=${QAX_ICON}
Terminal=false
Categories=Network;WebBrowser;
StartupNotify=true
EOF
chmod 644 /usr/share/applications/qaxbrowser-dsh-debug.desktop
if [[ ! -e /usr/bin/dsh && ! -L /usr/bin/dsh ]] || \
  [[ -L /usr/bin/dsh && "$(readlink /usr/bin/dsh)" == "$APP_DIR/"* ]]; then
  ln -sfn "$APP_DIR/resources/runtime/cli/bin/dsh" /usr/bin/dsh
else
  echo 'DeepSeek Harness: preserving existing /usr/bin/dsh; bundled CLI is in resources/runtime/cli/bin/dsh.' >&2
fi
if [[ -f "$APP_DIR/chrome-sandbox" ]]; then
  chown root:root "$APP_DIR/chrome-sandbox"
  chmod 4755 "$APP_DIR/chrome-sandbox"
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
