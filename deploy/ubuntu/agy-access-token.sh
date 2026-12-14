#!/bin/sh
set -eu
umask 077
ulimit -c 0
if [ "$#" -ne 0 ]; then
  printf 'agy-access-token takes no arguments\n' >&2
  exit 4
fi
[ -n "${HOME:-}" ] || exit 4
export PATH=/usr/local/bin:/usr/bin:/bin
unset DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME
agy=${INFINITE_AGY_BIN:-/opt/infinite-agents/v1/bin/agy}
base=${TMPDIR:-}
if [ -z "$base" ]; then
  if [ -d /dev/shm ] && [ -w /dev/shm ]; then base=/dev/shm; else base=/srv/infinite-data/tmp/agent; fi
fi
root="$base/infinite-agy-token-$(id -u)"
mkdir -m 700 "$root" 2>/dev/null || true
[ -d "$root" ] && [ ! -L "$root" ] && [ -O "$root" ] || exit 4
chmod 700 "$root" || exit 4
for old in "$root"/agy-token.*; do
  case ${old##*/} in agy-token.????????) ;; *) continue ;; esac
  [ -d "$old" ] && [ ! -L "$old" ] || continue
  if [ -f "$old.lock" ] && [ ! -L "$old.lock" ]; then
    ( flock -n 8 || exit 0; rm -rf "$old" "$old.lock" ) 8<"$old.lock"
  elif [ -n "$(find "$old" -maxdepth 0 -mmin +2)" ]; then
    rm -rf "$old"
  fi
done
for lock in "$root"/agy-token.????????.lock; do
  [ -f "$lock" ] && [ ! -L "$lock" ] && [ ! -e "${lock%.lock}" ] || continue
  ( flock -n 8 || exit 0; rm -f "$lock" ) 8<"$lock"
done
work=$(mktemp -d "$root/agy-token.XXXXXXXX") || exit 4
trap 'rm -rf "$work" "$work.lock"' EXIT
trap 'exit 4' HUP INT TERM
exec 9>"$work.lock" || exit 4
flock -n 9 || exit 4
mkdir -p "$work/.gemini/antigravity-cli" || exit 4

logins='
import datetime, json, os, sys
names = ("antigravity-oauth-token", "antigravity-oauth-token-unified")
def read(folder, name):
    path = os.path.join(folder, name)
    try:
        with open(path, encoding="utf-8") as handle:
            login = json.load(handle)
        changed = os.stat(path).st_mtime
    except (OSError, ValueError):
        return None
    if isinstance(login, dict) and isinstance(login.get("token"), dict):
        return changed, login
    return None
if sys.argv[1] == "prepare":
    found = [entry for entry in (read(sys.argv[2], name) for name in names)
             if entry and isinstance(entry[1]["token"].get("refresh_token"), str) and entry[1]["token"]["refresh_token"]]
    if not found:
        sys.exit(3)
    login = max(found, key=lambda entry: entry[0])[1]
    login["token"]["expiry"] = "2000-01-01T00:00:00Z"
    for name in names:
        with open(os.path.join(sys.argv[3], name), "x", encoding="utf-8") as handle:
            json.dump(login, handle)
    sys.exit(0)
now = datetime.datetime.now(datetime.timezone.utc)
best = None
for name in names:
    token = (read(sys.argv[2], name) or (0, {"token": {}}))[1]["token"]
    access = token.get("access_token")
    try:
        expires = datetime.datetime.fromisoformat(token.get("expiry"))
    except (TypeError, ValueError):
        continue
    if isinstance(access, str) and access and expires.tzinfo and expires > now and (best is None or expires > best[1]):
        best = (access, expires)
if best is None:
    sys.exit(4)
expiry = best[1].astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
print(json.dumps({"access_token": best[0], "expiry": expiry}, separators=(",", ":")))
'

status=0
python3 -I -c "$logins" prepare "$HOME/.gemini/antigravity-cli" "$work/.gemini/antigravity-cli" || status=$?
case $status in
  0) ;;
  3) exit 3 ;;
  *) exit 4 ;;
esac
HOME=$work TMPDIR=$work timeout -k 5 45 "$agy" login --status </dev/null >/dev/null 2>&1 || status=$?
case $status in
  0) ;;
  1) exit 3 ;;
  *) printf 'agy login --status failed (%s)\n' "$status" >&2; exit 4 ;;
esac
result=$(python3 -I -c "$logins" result "$work/.gemini/antigravity-cli") || exit 4
rm -rf "$work"
[ ! -e "$work" ] || exit 4
printf '%s\n' "$result"
