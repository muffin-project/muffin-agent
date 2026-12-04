#!/usr/bin/env bash
set -euo pipefail
umask 077

blocked() {
  local first=${2:-$1}
  printf 'BLOCKED: %s\n' "$1" >&2
  printf 'first_error=%s\n' "${first%%$'\n'*}" >&2
  exit 2
}

preflight() {
  local uid real_uid runtime socket inherited runtime_meta socket_meta
  local owner_reply pid_reply manager_pid process_name version slot
  local runtime_status=0 socket_status=0
  uid=$(id -u)
  real_uid=$(id -ru)
  runtime="/run/user/$uid"
  socket="$runtime/bus"
  case "${XDG_RUNTIME_DIR:-}" in
    '') inherited=unset ;;
    "$runtime") inherited=matches ;;
    *) inherited=different ;;
  esac
  runtime_meta=$(stat -c 'uid=%u mode=%a type=%F' -- "$runtime" 2>&1) || runtime_status=$?
  socket_meta=$(stat -c 'uid=%u mode=%a type=%F' -- "$socket" 2>&1) || socket_status=$?
  printf 'image_os=%s image_version=%s uid=%s real_uid=%s runtime=%s inherited_runtime=%s\n' \
    "${ImageOS:-local}" "${ImageVersion:-unknown}" "$uid" "$real_uid" "$runtime" "$inherited"
  printf 'runtime_metadata=%s\nbus_metadata=%s\n' \
    "$(if (( runtime_status == 0 )); then printf '%s' "$runtime_meta"; else printf unavailable; fi)" \
    "$(if (( socket_status == 0 )); then printf '%s' "$socket_meta"; else printf unavailable; fi)"

  [[ "$(uname -s)" == Linux ]] || blocked 'Linux required'
  (( uid > 0 && uid == real_uid )) || blocked 'fixture must use one unprivileged UID'
  (( runtime_status == 0 )) || blocked 'fixture runtime directory unavailable' "$runtime_meta"
  [[ -d "$runtime" && ! -L "$runtime" && -O "$runtime" &&
     "$(realpath -e "$runtime")" == "$runtime" ]] || blocked 'fixture runtime directory has unexpected ownership or path'
  (( socket_status == 0 )) || blocked 'fixture user bus unavailable' "$socket_meta"
  [[ -S "$socket" && ! -L "$socket" && -O "$socket" ]] || blocked 'fixture bus has unexpected ownership or type'

  # Derive both addresses from the current UID, including after a caller changes identities.
  export XDG_RUNTIME_DIR="$runtime"
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$socket"
  user_bus() {
    env -i PATH=/usr/bin:/bin HOME="$HOME" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
      DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" timeout 5s "$@"
  }
  bus_call() {
    user_bus /usr/bin/busctl --user call org.freedesktop.DBus /org/freedesktop/DBus \
      org.freedesktop.DBus "$1" s org.freedesktop.systemd1
  }
  owner_reply=$(bus_call GetConnectionUnixUser 2>&1) || blocked 'cannot identify user manager owner' "$owner_reply"
  [[ "$owner_reply" == "u $uid" ]] || blocked 'user manager UID did not match' "$owner_reply"
  pid_reply=$(bus_call GetConnectionUnixProcessID 2>&1) || blocked 'user manager PID unavailable' "$pid_reply"
  [[ "$pid_reply" =~ ^u\ ([1-9][0-9]*)$ ]] || blocked 'invalid user manager PID' "$pid_reply"
  manager_pid=${BASH_REMATCH[1]}
  process_name=$(cat "/proc/$manager_pid/comm" 2>&1) || blocked 'cannot read user manager process' "$process_name"
  [[ "$process_name" == systemd ]] || blocked 'user service manager is not systemd' "$process_name"
  version=$(user_bus /usr/bin/systemctl --user show --property=Version --value 2>&1) ||
    blocked 'cannot query user manager' "$version"
  [[ -n "$version" ]] || blocked 'empty user manager version'
  # Some versions return nonzero for an absent unit.
  slot=$(user_bus /usr/bin/systemctl --user show --all --property=LoadState --property=MainPID muffin-gateway.service 2>&1) || :
  grep -Fxq 'LoadState=not-found' <<< "$slot" || blocked 'cannot attest an empty gateway slot' "$slot"
  grep -Fxq 'MainPID=0' <<< "$slot" || blocked 'gateway slot has a process or unknown MainPID' "$slot"
  printf 'manager_uid=%s manager_pid=%s systemd_version=%s\n' "$uid" "$manager_pid" "$version"
}

if [[ "${1:-}" == --preflight ]]; then
  preflight
  exit 0
fi
source_dir=$(realpath -e "${1:?candidate checkout required}")
receipt=${2:?receipt path required}
mode=${3:-native}
[[ "$mode" == native || "$mode" == prepare-only ]] || blocked 'invalid fixture mode'
root=$(realpath -e "$(dirname "$receipt")")
[[ "$root" =~ ^/[A-Za-z0-9_./-]+$ ]] || blocked 'fixture path cannot be represented in a unit'
[[ "$(realpath -e "$HOME")" == "$root/account-home" ]] || blocked 'fixture HOME required'
[[ ! -e "$root/installed" ]] || blocked 'fixture destination already exists'

if [[ "$mode" == native ]]; then
  preflight
fi

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0
export npm_config_cache="$root/npm-cache"
export npm_config_userconfig="$root/user.npmrc" npm_config_globalconfig="$root/global.npmrc"
: > "$npm_config_userconfig"
: > "$npm_config_globalconfig"
export npm_config_audit=false npm_config_fund=false
export MUFFIN_HOME="$root/muffin-home"
candidate=$(git -C "$source_dir" rev-parse HEAD)
tree=$(git -C "$source_dir" rev-parse HEAD^{tree})
git clone --no-local --no-checkout --quiet "$source_dir" "$root/installed"
git -C "$root/installed" switch --quiet --create dev "$candidate"
git -C "$root/installed" -c user.name=Fixture -c user.email=fixture@example.test \
  -c core.hooksPath=/dev/null -c commit.gpgsign=false commit --quiet --allow-empty -m 'Fixture update target'
target=$(git -C "$root/installed" rev-parse HEAD)
[[ "$(git -C "$root/installed" rev-parse HEAD^{tree})" == "$tree" ]] || blocked 'target tree changed'
git clone --quiet --bare --single-branch --branch dev --no-local "$root/installed" "$root/origin.git"
git -C "$root/installed" switch --quiet --detach "$candidate"
git -C "$root/installed" remote set-url origin "$root/origin.git"
[[ "$(git -C "$root/origin.git" rev-parse refs/heads/dev)" == "$target" ]] ||
  blocked 'fixture origin does not serve the target'

# Dependency setup is confined to the fixture. The actual update reuses this npm cache offline.
if [[ "$mode" == prepare-only && -n "${NATIVE_FIXTURE_BOOTSTRAP_CACHE:-}" ]]; then
  mkdir -m 700 "$npm_config_cache"
  cp -a "$NATIVE_FIXTURE_BOOTSTRAP_CACHE/." "$npm_config_cache/"
  export npm_config_offline=true
fi
npm --prefix "$root/installed" ci
mkdir -m 700 "$root/bin" "$MUFFIN_HOME"
chmod u+x "$root/installed/dist/cli/main.js"
ln -s "$root/installed/dist/cli/main.js" "$root/bin/muffin"
export npm_config_offline=true

driver="$(dirname "$(realpath "$0")")/native-fixture.mts"
exec node --import "$root/installed/node_modules/tsx/dist/loader.mjs" "$driver" \
  "$root" "$receipt" "$candidate" "$tree" "$target" "$mode"
