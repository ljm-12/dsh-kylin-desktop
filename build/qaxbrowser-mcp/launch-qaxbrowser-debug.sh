#!/usr/bin/env bash
set -euo pipefail
# Launch QiAnXin Browser on Kylin Linux with local-only CDP debugging (127.0.0.1:9222)
# so DeepSeek Harness's bundled qaxbrowser MCP can control open intranet tabs.

PORT="${DSH_QAX_CDP_PORT:-9222}"
ISOLATED=0
EXTRA_ARGS=()
for arg in "$@"; do
  if [[ "$arg" == "--isolated" ]]; then
    ISOLATED=1
  else
    EXTRA_ARGS+=("$arg")
  fi
done

find_browser() {
  local candidate
  for candidate in \
    "${DSH_QAX_BIN:-}" \
    /usr/bin/qaxbrowser-safe-stable \
    /opt/qianxin.com/qaxbrowser/qaxbrowser-safe \
    /usr/bin/qaxbrowser-safe \
    /usr/bin/qaxbrowser \
    /usr/bin/chromium \
    /usr/bin/chromium-browser \
    /usr/bin/google-chrome; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

BROWSER="$(find_browser)" || {
  echo "未找到奇安信可信浏览器或 Chromium 可执行文件，可通过 DSH_QAX_BIN 指定路径。" >&2
  exit 1
}

if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 1 "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
  echo "奇安信浏览器 CDP 调试端口已在 http://127.0.0.1:${PORT} 就绪。"
  if [[ "${#EXTRA_ARGS[@]}" -gt 0 ]]; then
    exec "$BROWSER" "${EXTRA_ARGS[@]}"
  fi
  exit 0
fi

LAUNCH_ARGS=(
  "--remote-debugging-address=127.0.0.1"
  "--remote-debugging-port=${PORT}"
)

if [[ "$ISOLATED" -eq 1 ]]; then
  PROFILE_DIR="${DSH_QAX_USER_DATA_DIR:-$HOME/.config/qaxbrowser-dsh-cdp}"
  mkdir -p "$PROFILE_DIR"
  LAUNCH_ARGS+=("--user-data-dir=${PROFILE_DIR}")
else
  if pgrep -u "$(id -u)" -f 'qaxbrowser-safe' >/dev/null 2>&1; then
    echo "检测到奇安信浏览器已在运行但未开启 127.0.0.1:${PORT} 调试端口。" >&2
    echo "请先完全关闭现有奇安信窗口再重新执行 qaxbrowser-dsh-debug（以复用原登录态），" >&2
    echo "或执行 qaxbrowser-dsh-debug --isolated 启动独立的 AI 专用奇安信窗口。" >&2
    exit 1
  fi
fi

echo "正在启动奇安信浏览器（仅本机调试端口 127.0.0.1:${PORT}）：$BROWSER"
exec "$BROWSER" "${LAUNCH_ARGS[@]}" "${EXTRA_ARGS[@]}"
