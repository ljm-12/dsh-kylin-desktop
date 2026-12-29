#!/usr/bin/env bash
set -euo pipefail
# Offline launcher for the bundled QiAnXin Browser (Chrome 102 / CDP 1.3) MCP server.
SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVER="$SCRIPT_DIR/qaxbrowser-mcp.mjs"

BUNDLED_NODE="$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"
if [[ -x "$BUNDLED_NODE" ]]; then
  exec "$BUNDLED_NODE" "$SERVER" "$@"
fi
if [[ -x "$APP_DIR/deepseek-harness-kylin.bin" ]]; then
  export ELECTRON_RUN_AS_NODE=1
  exec "$APP_DIR/deepseek-harness-kylin.bin" "$SERVER" "$@"
fi
exec node "$SERVER" "$@"
