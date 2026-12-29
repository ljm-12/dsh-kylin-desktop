#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == remove || "${1:-}" == purge ]]; then
  for link in /usr/bin/deepseek-harness-kylin /usr/bin/dsh-intranet /usr/bin/dsh /usr/bin/dsh-qaxbrowser-mcp /usr/bin/qaxbrowser-dsh-debug; do
    if [[ -L "$link" && "$(readlink "$link")" == '/opt/DeepSeek Harness Kylin/'* ]]; then
      rm -- "$link"
    fi
  done
  rm -f -- /usr/share/applications/qaxbrowser-dsh-debug.desktop
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
  fi
fi
# Application homes and user files belong to upstream and are preserved.
