#!/bin/sh
set -eu
umask 077
ulimit -c 0

export TMPDIR=/srv/infinite-data/tmp/agent
export npm_config_store_dir=/srv/infinite-data/agent-home/.pnpm-store
export COREPACK_HOME=/srv/infinite-data/agent-home/.cache/corepack
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state"
export XDG_CACHE_HOME="$HOME/.cache"
export PATH=/usr/local/bin:/usr/bin:/bin
export SHELL=/bin/bash
[ "${INFINITE_REVIEWER:-}" = "1" ] || [ ! -r /usr/local/libexec/infinite/agent-env.sh ] || { . /usr/local/libexec/infinite/agent-env.sh && infinite_load_env /usr/local/libexec/infinite "${INFINITE_PROJECT_ID:-}"; }
if [ "${INFINITE_REVIEWER:-}" = "1" ]; then
  case ${0##*/} in claude|opencode) ;; *) exit 64 ;; esac
  PATH=/usr/local/bin:/usr/bin:/bin
  unset INFINITE_TRUSTED_WORKSPACE
  _infinite_bin=/opt/infinite-reviewer/v1/bin
else
  _infinite_bin=/opt/infinite-agents/v1/bin
fi

provider=${0##*/}
case "$provider" in
  claude)
    if [ -n "${INFINITE_TRUSTED_WORKSPACE:-}" ]; then
      /usr/local/bin/node /opt/infinite/packages/host/dist/workspace-trust.js claude || true
    fi ;;
  codex)
    export npm_config_prefix=/opt/infinite-agents/v1
    set -- --no-daemon "$@"
    ;;
  agy)
    if [ "${1:-}" = "--infinite-mission-home-check" ]; then
      [ -n "${INFINITE_MISSION_ASSIGNMENT:-}" ] || exit 64
      shift
      /usr/local/bin/node /opt/infinite/packages/host/dist/antigravity-mission-home.js
    elif [ -n "${INFINITE_MISSION_ASSIGNMENT:-}" ]; then
      exit 64
    fi ;;
  codex-app-server|grok) ;;
  opencode)
    case " $* " in
      *" --standalone "*)
        for _infinite_name in $(env | sed -n 's/^\(OPENCODE_[A-Za-z0-9_]*\)=.*/\1/p'); do
          case $_infinite_name in
            OPENCODE_CONFIG_CONTENT|OPENCODE_SERVER_PASSWORD|OPENCODE_SERVER_USERNAME) ;;
            *) unset "$_infinite_name" ;;
          esac
        done
        export OPENCODE_CONFIG_DIR=/usr/local/libexec/infinite/opencode-config OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_CLAUDE_CODE=1
        if [ -z "${OPENCODE_CONFIG_CONTENT:-}" ]; then
          _infinite_list=
          case $PWD in
            *[!A-Za-z0-9_./-]*) ;;
            *) for _infinite_file in AGENTS.md CLAUDE.md; do
                 if [ -f "$PWD/$_infinite_file" ]; then
                   _infinite_list="${_infinite_list:+$_infinite_list,}\"$PWD/$_infinite_file\""
                 fi
               done ;;
          esac
          if [ -n "$_infinite_list" ]; then
            OPENCODE_CONFIG_CONTENT="{\"instructions\":[$_infinite_list]}"
            export OPENCODE_CONFIG_CONTENT
          fi
        fi ;;
    esac ;;
  demo)
    exec /usr/local/bin/node /opt/infinite/packages/host/dist/demo.js "$@"
    ;;
  *) printf 'Unknown agent launcher\n' >&2; exit 64 ;;
esac
exec "$_infinite_bin/$provider" "$@"
