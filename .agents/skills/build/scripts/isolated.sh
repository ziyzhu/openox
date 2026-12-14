#!/usr/bin/env bash
set -euo pipefail

temp_parent="${TMPDIR:-/tmp}"
temp_parent="${temp_parent%/}"
root="$(mktemp -d "$temp_parent/ox-isolated.XXXXXX")"
touch "$root/.ox-isolated-owned"
mkdir -p "$root/home/.config" "$root/tmp" "$root/cache"

cleanup() {
  local status=$?
  trap - EXIT
  case "$root" in
    "$temp_parent"/ox-isolated.*)
      if [[ -d "$root" && ! -L "$root" && -f "$root/.ox-isolated-owned" ]]; then
        rm -rf -- "$root"
      else
        echo "Refusing to remove unverified directory: $root" >&2
        [[ $status -ne 0 ]] || status=1
      fi ;;
    *)
      echo "Refusing to remove unexpected directory: $root" >&2
      [[ $status -ne 0 ]] || status=1 ;;
  esac
  exit "$status"
}
trap cleanup EXIT

env -i \
  "PATH=$PATH" \
  "HOME=$root/home" \
  "TMPDIR=$root/tmp" \
  "XDG_CONFIG_HOME=$root/home/.config" \
  "XDG_CACHE_HOME=$root/cache" \
  "BUN_INSTALL_CACHE_DIR=${BUN_INSTALL_CACHE_DIR:-$HOME/.bun/install/cache}" \
  "LANG=C" "LC_ALL=C" "TZ=UTC" \
  "GIT_CONFIG_NOSYSTEM=1" "GIT_CONFIG_GLOBAL=/dev/null" \
  "GIT_TERMINAL_PROMPT=0" "GIT_EDITOR=true" \
  "AWS_EC2_METADATA_DISABLED=true" \
  ${CI:+"CI=$CI"} ${GITHUB_ACTIONS:+"GITHUB_ACTIONS=$GITHUB_ACTIONS"} \
  "$@"
