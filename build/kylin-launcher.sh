#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
export NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$DIR/resources/config/proxy-root-ca.crt}"
if [[ ! -r "$NODE_EXTRA_CA_CERTS" ]]; then
  echo "DeepSeek Harness: cannot read proxy CA: $NODE_EXTRA_CA_CERTS" >&2
  exit 1
fi
if grep -Eq -- '-----BEGIN .*PRIVATE KEY-----' "$NODE_EXTRA_CA_CERTS"; then
  echo 'DeepSeek Harness: trust file must not contain a private key.' >&2
  exit 1
fi
# Kylin's X11/XWayland and GPU drivers need the compatibility launch path.
# These are platform options, independent of upstream account/connection logic.
if [[ -n "${DISPLAY:-}" ]]; then
  export GDK_BACKEND="${GDK_BACKEND:-x11}"
  set -- --ozone-platform=x11 "$@"
fi
if [[ "${DSH_ENABLE_GPU:-0}" != 1 ]]; then
  set -- --disable-gpu --disable-accelerated-video-decode "$@"
fi
BUNDLED_NODE="$DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"
# Seed the bundled offline QiAnXin Chrome-102 CDP MCP once per Desktop profile.
if [[ "${DSH_KYLIN_SKIP_QAX_SEED:-0}" != 1 && -f "$DIR/resources/qaxbrowser-mcp/seed-qaxbrowser-mcp.mjs" ]]; then
  QAX_MCP_CMD="$DIR/resources/qaxbrowser-mcp/dsh-qaxbrowser-mcp.sh"
  if [[ -x /usr/bin/dsh-qaxbrowser-mcp ]]; then
    QAX_MCP_CMD=/usr/bin/dsh-qaxbrowser-mcp
  fi
  if [[ -x "$BUNDLED_NODE" ]]; then
    "$BUNDLED_NODE" "$DIR/resources/qaxbrowser-mcp/seed-qaxbrowser-mcp.mjs" "$QAX_MCP_CMD" || true
  fi
fi
# Integrate user-level QiAnXin Browser shortcuts (reversible; never touches /usr/share/applications).
if [[ "${DSH_QAX_INTEGRATE_LAUNCHER:-1}" != 0 && -f "$DIR/resources/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs" ]]; then
  QAX_LAUNCHER_CMD="$DIR/resources/qaxbrowser-mcp/launch-qaxbrowser-debug.sh"
  if [[ -x /usr/bin/qaxbrowser-dsh-debug ]]; then
    QAX_LAUNCHER_CMD=/usr/bin/qaxbrowser-dsh-debug
  fi
  if [[ -x "$BUNDLED_NODE" ]]; then
    "$BUNDLED_NODE" "$DIR/resources/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs" --auto --wrapper "$QAX_LAUNCHER_CMD" >/dev/null || true
  fi
fi
# Keep sandboxing by default; explicit target-machine override is preserved.
if [[ "${DSH_KYLIN_NO_SANDBOX:-0}" == 1 ]]; then set -- --no-sandbox "$@"; fi
exec "$DIR/deepseek-harness-kylin.bin" "$@"
