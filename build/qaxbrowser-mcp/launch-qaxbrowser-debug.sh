#!/usr/bin/env bash
set -euo pipefail
# Launch QiAnXin Browser on Kylin Linux with local-only CDP debugging (127.0.0.1:9222)
# on the user's REAL default profile so DeepSeek Harness's bundled qaxbrowser MCP can
# control open intranet tabs without spawning a second blank browser.

SCRIPT_PATH="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"
SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

PORT="${DSH_QAX_CDP_PORT:-9222}"
ISOLATED=0
STRICT=0
RESTART_WITH_CDP=0
INTEGRATION_ACTION=""
EXTRA_ARGS=()

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --isolated)
      ISOLATED=1
      shift
      ;;
    --strict)
      STRICT=1
      shift
      ;;
    --restart-with-cdp)
      RESTART_WITH_CDP=1
      shift
      ;;
    --enable-default)
      INTEGRATION_ACTION="--enable"
      shift
      ;;
    --restore-default)
      INTEGRATION_ACTION="--restore"
      shift
      ;;
    --integration-status)
      INTEGRATION_ACTION="--status"
      shift
      ;;
    --)
      shift
      while [[ "$#" -gt 0 ]]; do
        EXTRA_ARGS+=("$1")
        shift
      done
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

run_integration_helper() {
  local action="$1"
  local helper="$SCRIPT_DIR/integrate-qaxbrowser-launcher.mjs"
  if [[ ! -f "$helper" ]]; then
    echo "未找到快捷方式集成辅助脚本：$helper" >&2
    exit 1
  fi
  local bundled_node="$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"
  if [[ -n "${DSH_QAX_NODE:-}" && -x "${DSH_QAX_NODE}" ]]; then
    exec "$DSH_QAX_NODE" "$helper" "$action" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
  fi
  if [[ -x "$bundled_node" ]]; then
    exec "$bundled_node" "$helper" "$action" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
  fi
  if [[ -x "$APP_DIR/deepseek-harness-kylin.bin" ]]; then
    export ELECTRON_RUN_AS_NODE=1
    exec "$APP_DIR/deepseek-harness-kylin.bin" "$helper" "$action" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
  fi
  if command -v node >/dev/null 2>&1; then
    exec node "$helper" "$action" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
  fi
  echo "未找到可用的 Node.js 运行时来执行 $helper。" >&2
  exit 1
}

if [[ -n "$INTEGRATION_ACTION" ]]; then
  run_integration_helper "$INTEGRATION_ACTION"
fi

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

is_cdp_ready() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --noproxy '*' --max-time 1 "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1
    return $?
  fi
  local bundled_node="$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"
  local node_bin=""
  if [[ -n "${DSH_QAX_NODE:-}" && -x "${DSH_QAX_NODE}" ]]; then
    node_bin="$DSH_QAX_NODE"
  elif [[ -x "$bundled_node" ]]; then
    node_bin="$bundled_node"
  elif command -v node >/dev/null 2>&1; then
    node_bin="$(command -v node)"
  fi
  if [[ -n "$node_bin" ]]; then
    NODE_USE_ENV_PROXY=0 NO_PROXY='*' no_proxy='*' "$node_bin" -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(1000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' \
      "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1
    return $?
  fi
  return 1
}

is_excluded_cmd() {
  local cmd="$1"
  case "$cmd" in
    *qaxbrowser-dsh-debug*|*launch-qaxbrowser-debug*|*dsh-qaxbrowser-mcp*|*qaxbrowser-mcp.mjs*|*seed-qaxbrowser-mcp*|*integrate-qaxbrowser-launcher*|*--type=*|*qaxbrowser-dsh-cdp*)
      return 0
      ;;
  esac
  if [[ -n "${DSH_QAX_USER_DATA_DIR:-}" ]]; then
    local custom_isolated="${DSH_QAX_USER_DATA_DIR%/}"
    case "$cmd" in
      *"--user-data-dir=${custom_isolated}"*|*"--user-data-dir ${custom_isolated}"*)
        return 0
        ;;
    esac
  fi
  return 1
}

is_pid_alive() {
  local pid="$1"
  kill -0 "$pid" 2>/dev/null || return 1
  local state
  state="$(ps -p "$pid" -o state= 2>/dev/null || true)"
  state="${state#"${state%%[![:space:]]*}"}"
  [[ -n "$state" && "${state:0:1}" != "Z" ]]
}

extract_exec_token() {
  local cmd="$1"
  local -a tokens=()
  set -f
  read -r -a tokens <<< "$cmd" || true
  set +f
  local count="${#tokens[@]}"
  [[ "$count" -gt 0 ]] || return 1

  local idx=0
  local tok="${tokens[0]}"
  local base="${tok##*/}"
  base="${base#-}"

  if [[ "$base" == "env" ]]; then
    idx=1
    while [[ "$idx" -lt "$count" ]]; do
      tok="${tokens[$idx]}"
      if [[ "$tok" == "--" ]]; then
        idx=$((idx + 1))
        break
      elif [[ "$tok" == "-u" || "$tok" == "--unset" || "$tok" == "-C" || "$tok" == "--chdir" ]]; then
        idx=$((idx + 2))
        continue
      elif [[ "$tok" == -* ]]; then
        idx=$((idx + 1))
        continue
      elif [[ "$tok" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
        idx=$((idx + 1))
        continue
      fi
      break
    done
    [[ "$idx" -lt "$count" ]] || return 1
    tok="${tokens[$idx]}"
    base="${tok##*/}"
    base="${base#-}"
  fi

  case "$base" in
    sh|bash|dash|zsh|ksh|ash)
      idx=$((idx + 1))
      while [[ "$idx" -lt "$count" ]]; do
        tok="${tokens[$idx]}"
        if [[ "$tok" == "--" ]]; then
          idx=$((idx + 1))
          break
        elif [[ "$tok" == "-c" || "$tok" == -*c* ]]; then
          return 1
        elif [[ "$tok" == -* ]]; then
          idx=$((idx + 1))
          continue
        fi
        break
      done
      [[ "$idx" -lt "$count" ]] || return 1
      tok="${tokens[$idx]}"
      ;;
  esac

  printf '%s\n' "$tok"
}

is_qax_browser_cmd() {
  local cmd="$1"
  if is_excluded_cmd "$cmd"; then
    return 1
  fi
  local exec_tok=""
  exec_tok="$(extract_exec_token "$cmd")" || return 1
  local qax_re='(^|/)qaxbrowser(-safe(-stable)?)?$'
  if [[ "$exec_tok" =~ $qax_re ]]; then
    return 0
  fi
  if [[ -n "${DSH_QAX_BIN:-}" && "$exec_tok" == "$DSH_QAX_BIN" ]]; then
    return 0
  fi
  return 1
}

collect_singleton_lock_pids() {
  local dir lock target pid cmd
  local isolated_dir="${DSH_QAX_USER_DATA_DIR:-$HOME/.config/qaxbrowser-dsh-cdp}"
  isolated_dir="${isolated_dir%/}"
  local -a dirs=()
  if [[ -n "${DSH_QAX_PROFILE_DIR:-}" ]]; then
    dirs+=("$DSH_QAX_PROFILE_DIR")
  fi
  dirs+=(
    "$HOME/.config/qaxbrowser-safe-stable"
    "$HOME/.config/qaxbrowser-safe"
    "$HOME/.config/qaxbrowser"
    "$HOME/.config/qianxin/qaxbrowser"
  )
  if [[ -d "$HOME/.config" ]]; then
    for dir in "$HOME/.config"/*qax*; do
      [[ -d "$dir" ]] || continue
      local norm_dir="${dir%/}"
      case "$norm_dir" in
        *qaxbrowser-dsh-cdp*) continue ;;
      esac
      [[ -n "$isolated_dir" && "$norm_dir" == "$isolated_dir" ]] && continue
      dirs+=("$dir")
    done
  fi

  for dir in "${dirs[@]}"; do
    local norm_dir="${dir%/}"
    [[ -n "$isolated_dir" && "$norm_dir" == "$isolated_dir" ]] && continue
    lock="$dir/SingletonLock"
    [[ -L "$lock" ]] || continue
    target="$(readlink "$lock" 2>/dev/null || true)"
    pid="${target##*-}"
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    [[ "$pid" -eq "$$" || "$pid" -eq "$PPID" ]] && continue
    is_pid_alive "$pid" || continue
    cmd="$(ps -p "$pid" -o args= 2>/dev/null || true)"
    [[ -n "$cmd" ]] && is_qax_browser_cmd "$cmd" || continue
    printf '%s\n' "$pid"
  done
}

find_running_qax_pids() {
  local uid pid args
  uid="$(id -u)"
  {
    collect_singleton_lock_pids
    ps -u "$uid" -o pid=,state=,args= 2>/dev/null | while read -r pid state args; do
      [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] || continue
      [[ "${state:0:1}" == "Z" ]] && continue
      [[ "$pid" -eq "$$" || "$pid" -eq "$PPID" ]] && continue
      if is_qax_browser_cmd "$args"; then
        printf '%s\n' "$pid"
      fi
    done
  } | sort -u
}

BROWSER="$(find_browser)" || {
  echo "未找到奇安信可信浏览器或 Chromium 可执行文件，可通过 DSH_QAX_BIN 指定路径。" >&2
  exit 1
}

# Explicit isolated profile launch: never touches or closes the user's real browser.
if [[ "$ISOLATED" -eq 1 ]]; then
  PROFILE_DIR="${DSH_QAX_USER_DATA_DIR:-$HOME/.config/qaxbrowser-dsh-cdp}"
  mkdir -p "$PROFILE_DIR"
  echo "正在启动奇安信浏览器独立 AI 联动配置（127.0.0.1:${PORT}）：$BROWSER" >&2
  exec "$BROWSER" \
    "--remote-debugging-address=127.0.0.1" \
    "--remote-debugging-port=${PORT}" \
    "--user-data-dir=${PROFILE_DIR}" \
    ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
fi

# If CDP is already reachable on 127.0.0.1:$PORT, pass through to $BROWSER even when
# EXTRA_ARGS is empty so Chromium focuses the existing window or opens URLs normally.
if is_cdp_ready; then
  exec "$BROWSER" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
fi

# Graceful restart mode: send SIGTERM ONLY (never SIGKILL), wait cleanly for exit,
# then relaunch the REAL default profile with local-only CDP and --restore-last-session.
if [[ "$RESTART_WITH_CDP" -eq 1 ]]; then
  PIDS=()
  while IFS= read -r pid; do
    [[ -n "$pid" ]] && PIDS+=("$pid")
  done < <(find_running_qax_pids)

  if [[ "${#PIDS[@]}" -gt 0 ]]; then
    echo "正在向现有奇安信浏览器主进程发送 SIGTERM 以优雅重启（绝不强制 kill -9）：${PIDS[*]}" >&2
    for pid in "${PIDS[@]}"; do
      kill -TERM "$pid" 2>/dev/null || true
    done

    TIMEOUT_SEC="${DSH_QAX_RESTART_TIMEOUT_SEC:-10}"
    MAX_TICKS=$((TIMEOUT_SEC * 5))
    [[ "$MAX_TICKS" -lt 1 ]] && MAX_TICKS=1
    EXITED=0
    tick=0
    while [[ "$tick" -lt "$MAX_TICKS" ]]; do
      STILL_ALIVE=0
      for pid in "${PIDS[@]}"; do
        if is_pid_alive "$pid"; then
          STILL_ALIVE=1
          break
        fi
      done
      if [[ "$STILL_ALIVE" -eq 0 ]]; then
        REMAINING="$(find_running_qax_pids || true)"
        if [[ -z "$REMAINING" ]]; then
          EXITED=1
          break
        fi
      fi
      sleep 0.2
      tick=$((tick + 1))
    done

    if [[ "$EXITED" -ne 1 ]]; then
      echo "奇安信浏览器在 ${TIMEOUT_SEC} 秒内未完全退出（可能存在未保存页面或关闭确认弹窗）。已安全中止重启且未强制结束进程，请手动确认关闭后再重试。" >&2
      exit 1
    fi
  fi

  echo "正在以本机调试模式重启奇安信浏览器默认配置并恢复上次标签页（127.0.0.1:${PORT}）：$BROWSER" >&2
  exec "$BROWSER" \
    "--remote-debugging-address=127.0.0.1" \
    "--remote-debugging-port=${PORT}" \
    "--restore-last-session" \
    ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
fi

# Default mode: check if QiAnXin Browser is already running without CDP.
RUNNING_PIDS="$(find_running_qax_pids || true)"
if [[ -n "$RUNNING_PIDS" ]]; then
  if [[ "$STRICT" -eq 1 ]]; then
    echo "检测到奇安信浏览器已在运行但未开启 127.0.0.1:${PORT} 调试端口。" >&2
    echo "请关闭现有窗口后重新启动，或执行 qaxbrowser-dsh-debug --restart-with-cdp 优雅重启恢复标签页。" >&2
    exit 1
  fi
  echo "提示：检测到奇安信浏览器已在运行但未开启本机 CDP（127.0.0.1:${PORT}），将直接在当前窗口打开而不新建空白隔离浏览器；如需 AI 接管请先优雅重启（qaxbrowser-dsh-debug --restart-with-cdp）。" >&2
  exec "$BROWSER" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
fi

# No QiAnXin Browser is running: launch the REAL default profile (NO --user-data-dir)
# with local-only loopback CDP (NEVER pass --remote-allow-origins=*).
echo "正在启动奇安信浏览器默认配置（仅本机调试端口 127.0.0.1:${PORT}）：$BROWSER" >&2
exec "$BROWSER" \
  "--remote-debugging-address=127.0.0.1" \
  "--remote-debugging-port=${PORT}" \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
