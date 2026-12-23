#!/bin/sh
set -eu
umask 077
PATH=/usr/bin:/bin
export PATH
[ "$#" -eq 0 ] && [ "$(id -un)" = infinite-codex-reviewer ] || exit 1
root=/var/lib/infinite-codex-reviewer
login=$root/login
check_directories() {
  for dir in "$root" "$login"; do
    [ "$(stat -c %u:%a:%F "$dir")" = "$(id -u):700:directory" ] || exit 1
  done
}
check_directories
exec 9<"$login"
pid=
trap 'if [ -n "${pid:-}" ]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi; exit 1' HUP INT TERM
seconds=3
conflict=42
while :; do
  flock -w "$seconds" -E "$conflict" 9 &
  pid=$!
  result=0
  wait "$pid" || result=$?
  pid=
  [ "$result" = 0 ] || [ "$result" = "$conflict" ] || exit 1
  check_directories
  [ "$(stat -Lc %d:%i /proc/self/fd/9)" = "$(stat -c %d:%i "$login")" ] || exit 1
  [ "$(stat -c %u:%a:%F "$login/auth.json")" = "$(id -u):600:regular file" ] || exit 1
  for file in config.toml managed_config.toml plugins hooks.json rules memories sessions AGENTS.md AGENTS.override.md; do
    [ ! -e "$login/$file" ] && [ ! -L "$login/$file" ] || exit 1
  done
  [ ! -L "$login/skills" ] && [ ! -L "$login/skills/.system" ] || exit 1
  if [ -d "$login/skills" ]; then
    [ -z "$(find "$login/skills" -mindepth 1 -maxdepth 1 ! -name .system -print -quit)" ] || exit 1
  fi
  [ "$result" = 0 ] && break
  printf B
  IFS= read -r reply || exit 75
  [ "$reply" = wait ] || exit 1
  seconds=15
done
printf L
IFS= read -r reply && [ "$reply" = start ] || exit 1
home=$(mktemp -d "$root/turn.XXXXXXXXXXXX")
trap 'rm -rf -- "$home"' EXIT
cd "$home"
mkdir tmp
exec 3<&0
env -i PATH="$PATH" HOME="$home" CODEX_HOME="$login" TMPDIR="$home/tmp" \
  /opt/infinite-codex-reviewer/bin/codex app-server --stdio --strict-config \
  -c 'cli_auth_credentials_store="file"' -c 'model_provider="openai"' \
  -c 'sandbox_mode="read-only"' -c 'approval_policy="never"' \
  -c 'web_search="disabled"' -c 'analytics.enabled=false' -c 'feedback.enabled=false' \
  -c 'features.hooks=false' -c 'features.memories=false' -c 'features.apps=false' \
  -c 'history.persistence="none"' -c "sqlite_home=\"$home\"" <&3 &
pid=$!
wait "$pid"
