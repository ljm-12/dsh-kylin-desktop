#!/usr/bin/env bash
set -euo pipefail

MARKER='# Managed by DeepSeek Harness Kylin (qaxbrowser-dsh-cdp)'

canonicalize_existing() {
  local target="$1"
  [[ -n "$target" && -e "$target" ]] || return 1
  if realpath -e -- "$target" 2>/dev/null; then
    return 0
  fi
  realpath -q -- "$target" 2>/dev/null
}

has_dotdot_segment() {
  local path="$1"
  case "/${path}/" in
    *"/../"*) return 0 ;;
  esac
  return 1
}

is_strictly_under_dir() {
  local candidate="$1"
  local base_dir="${2%/}"
  [[ -n "$candidate" && -n "$base_dir" && "$candidate" == /* && "$base_dir" == /* ]] || return 1
  if has_dotdot_segment "$candidate"; then
    return 1
  fi
  [[ "$candidate" == "${base_dir}/"* ]]
}

check_no_symlink_components() {
  local path="$1"
  local root_dir="${2%/}"
  is_strictly_under_dir "$path" "$root_dir" || return 1
  local rel="${path#"${root_dir}/"}"
  local cur="$root_dir"
  local segment=""
  local old_ifs="$IFS"
  IFS='/'
  set -f
  local -a parts=()
  read -r -a parts <<< "$rel"
  set +f
  IFS="$old_ifs"
  [[ "${#parts[@]}" -gt 0 ]] || return 1
  for segment in "${parts[@]}"; do
    [[ -n "$segment" ]] || continue
    [[ "$segment" != "." && "$segment" != ".." ]] || return 1
    cur="${cur}/${segment}"
    if [[ -L "$cur" ]]; then
      return 1
    fi
  done
  return 0
}

restore_user_qax_shortcuts() {
  local user_home="$1"
  [[ -n "$user_home" && "$user_home" == /* && -d "$user_home" && ! -L "$user_home" ]] || return 0
  local real_home=""
  real_home="$(canonicalize_existing "$user_home")" || return 0
  [[ -d "$real_home" ]] || return 0

  local backup_dir="${real_home}/.local/share/dsh-qaxbrowser-backup"
  local real_backup_dir=""
  if [[ -d "$backup_dir" ]] && check_no_symlink_components "$backup_dir" "$real_home"; then
    real_backup_dir="$(canonicalize_existing "$backup_dir")" || real_backup_dir=""
    if [[ -n "$real_backup_dir" ]] && ! is_strictly_under_dir "$real_backup_dir" "$real_home"; then
      real_backup_dir=""
    fi
  fi

  if [[ -n "$real_backup_dir" ]]; then
    local restore_map="${real_backup_dir}/restore-map.tsv"
    if [[ -f "$restore_map" && ! -L "$restore_map" ]]; then
      local _kind="" existed_before="" was_symlink="" mode_octal="" target_path="" backup_or_link=""
      while IFS=$'\t' read -r _kind existed_before was_symlink mode_octal target_path backup_or_link || [[ -n "${_kind:-}" ]]; do
        [[ -n "$target_path" && "$target_path" != "-" ]] || continue
        has_dotdot_segment "$target_path" && continue

        local normalized_target=""
        if is_strictly_under_dir "$target_path" "$real_home"; then
          normalized_target="$target_path"
        elif is_strictly_under_dir "$target_path" "$user_home"; then
          normalized_target="${real_home}/${target_path#"${user_home%/}/"}"
        else
          continue
        fi

        # Validate mode_octal strictly: '-' or 3 octal digits only (reject flags and setuid/setgid).
        if [[ -n "$mode_octal" && "$mode_octal" != "-" && ! "$mode_octal" =~ ^[0-7]{3}$ ]]; then
          continue
        fi

        check_no_symlink_components "$normalized_target" "$real_home" || continue
        local target_parent="" real_target_parent=""
        target_parent="$(dirname -- "$normalized_target")"
        real_target_parent="$(canonicalize_existing "$target_parent")" || continue
        if [[ "$real_target_parent" != "$real_home" ]] && ! is_strictly_under_dir "$real_target_parent" "$real_home"; then
          continue
        fi
        local canon_target="${real_target_parent}/$(basename -- "$normalized_target")"
        [[ -f "$canon_target" && ! -L "$canon_target" ]] || continue
        grep -Fq -- "$MARKER" "$canon_target" 2>/dev/null || continue

        if [[ "$was_symlink" == "1" ]]; then
          [[ -n "$backup_or_link" && "$backup_or_link" != "-" ]] || continue
          rm -f -- "$canon_target" || continue
          ln -s -- "$backup_or_link" "$canon_target" || true
        elif [[ "$existed_before" == "1" ]]; then
          [[ -n "$backup_or_link" && "$backup_or_link" != "-" ]] || continue
          has_dotdot_segment "$backup_or_link" && continue
          local normalized_backup=""
          if is_strictly_under_dir "$backup_or_link" "$real_backup_dir"; then
            normalized_backup="$backup_or_link"
          elif is_strictly_under_dir "$backup_or_link" "${user_home%/}/.local/share/dsh-qaxbrowser-backup"; then
            normalized_backup="${real_backup_dir}/${backup_or_link#"${user_home%/}/.local/share/dsh-qaxbrowser-backup/"}"
          else
            continue
          fi
          check_no_symlink_components "$normalized_backup" "$real_backup_dir" || continue
          local real_backup_file=""
          real_backup_file="$(canonicalize_existing "$normalized_backup")" || continue
          is_strictly_under_dir "$real_backup_file" "$real_backup_dir" || continue
          [[ -f "$real_backup_file" && ! -L "$real_backup_file" ]] || continue
          cat -- "$real_backup_file" > "$canon_target" || continue
          if [[ "$mode_octal" =~ ^[0-7]{3}$ ]]; then
            chmod -- "$mode_octal" "$canon_target" 2>/dev/null || true
          fi
          rm -f -- "$real_backup_file" || true
        elif [[ "$existed_before" == "0" ]]; then
          rm -f -- "$canon_target" || true
        fi
      done < "$restore_map"
      rm -f -- "$restore_map" "${real_backup_dir}/manifest.json" || true
    fi
  fi

  local user_apps="${real_home}/.local/share/applications"
  if [[ -d "$user_apps" ]] && check_no_symlink_components "$user_apps" "$real_home"; then
    local real_user_apps=""
    real_user_apps="$(canonicalize_existing "$user_apps")" || real_user_apps=""
    if [[ -n "$real_user_apps" ]] && is_strictly_under_dir "$real_user_apps" "$real_home"; then
      local desktop_file=""
      for desktop_file in "${real_user_apps}"/*.desktop; do
        [[ -f "$desktop_file" && ! -L "$desktop_file" ]] || continue
        grep -Fq -- "$MARKER" "$desktop_file" 2>/dev/null || continue
        local restored_from_fallback=0
        if [[ -n "$real_backup_dir" ]]; then
          local fallback_dir="${real_backup_dir}/applications"
          local fallback_backup="${fallback_dir}/$(basename -- "$desktop_file")"
          if [[ -d "$fallback_dir" ]] \
            && check_no_symlink_components "$fallback_backup" "$real_backup_dir" \
            && [[ -f "$fallback_backup" && ! -L "$fallback_backup" ]]; then
            local real_fallback=""
            real_fallback="$(canonicalize_existing "$fallback_backup")" || real_fallback=""
            if [[ -n "$real_fallback" ]] && is_strictly_under_dir "$real_fallback" "$real_backup_dir"; then
              cat -- "$real_fallback" > "$desktop_file" || continue
              rm -f -- "$real_fallback" || true
              restored_from_fallback=1
            fi
          fi
        fi
        if [[ "$restored_from_fallback" -eq 0 ]]; then
          rm -f -- "$desktop_file" || true
        fi
      done
    fi
  fi
}

run_restore_as_user() {
  local username="$1"
  local uid="$2"
  local user_home="$3"
  [[ "$username" =~ ^[a-zA-Z0-9._-]+$ ]] || return 0
  [[ "$uid" =~ ^[0-9]+$ ]] || return 0
  (( uid == 0 || (uid >= 1000 && uid < 65534) )) || return 0
  [[ -n "$user_home" && "$user_home" == /* && -d "$user_home" && ! -L "$user_home" ]] || return 0

  local home_owner=""
  home_owner="$(stat -c '%u' -- "$user_home" 2>/dev/null || true)"
  [[ "$home_owner" == "$uid" ]] || return 0

  if [[ "$uid" -eq 0 ]]; then
    restore_user_qax_shortcuts "$user_home" || true
    return 0
  fi

  local fn_defs=""
  fn_defs="$(declare -f canonicalize_existing has_dotdot_segment is_strictly_under_dir check_no_symlink_components restore_user_qax_shortcuts)"
  local marker_decl=""
  printf -v marker_decl 'MARKER=%q' "$MARKER"

  local runuser_bin=""
  if command -v runuser >/dev/null 2>&1; then
    runuser_bin="$(command -v runuser)"
  elif [[ -x /sbin/runuser ]]; then
    runuser_bin=/sbin/runuser
  elif [[ -x /usr/sbin/runuser ]]; then
    runuser_bin=/usr/sbin/runuser
  fi

  if [[ -n "$runuser_bin" ]]; then
    "$runuser_bin" -u "$username" -- /bin/bash -c "set -euo pipefail; ${marker_decl}; ${fn_defs}; restore_user_qax_shortcuts \"\$1\"" _ "$user_home" || true
  elif command -v su >/dev/null 2>&1; then
    local home_quoted=""
    printf -v home_quoted '%q' "$user_home"
    su -s /bin/bash "$username" -c "set -euo pipefail; ${marker_decl}; ${fn_defs}; restore_user_qax_shortcuts ${home_quoted}" || true
  fi
}

main() {
  if [[ "${1:-}" == remove || "${1:-}" == purge ]]; then
    for link in /usr/bin/deepseek-harness-kylin /usr/bin/dsh-intranet /usr/bin/dsh /usr/bin/dsh-qaxbrowser-mcp /usr/bin/qaxbrowser-dsh-debug; do
      if [[ -L "$link" && "$(readlink "$link")" == '/opt/DeepSeek Harness Kylin/'* ]]; then
        rm -- "$link"
      fi
    done
    rm -f -- /usr/share/applications/qaxbrowser-dsh-debug.desktop

    # Restore user-level QiAnXin Browser shortcuts managed by integrate-qaxbrowser-launcher.mjs
    # by enumerating real user accounts via getent passwd and dropping privileges per user.
    if command -v getent >/dev/null 2>&1; then
      local pw_user="" _pw_pass="" pw_uid="" _pw_gid="" _pw_gecos="" pw_home="" _pw_shell=""
      while IFS=':' read -r pw_user _pw_pass pw_uid _pw_gid _pw_gecos pw_home _pw_shell; do
        run_restore_as_user "$pw_user" "$pw_uid" "$pw_home" || true
      done < <(getent passwd || true)
    fi

    if command -v update-desktop-database >/dev/null 2>&1; then
      update-desktop-database -q /usr/share/applications || true
    fi
  fi
  # Application homes and user files belong to upstream and are preserved.
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
