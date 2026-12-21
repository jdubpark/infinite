#!/bin/sh
set -eu
umask 077
ulimit -c 0

[ "${INFINITE_REVIEWER:-}" = 1 ] || exit 64
export PATH=/usr/local/bin:/usr/bin:/bin
uid=$(id -u)
[ "$uid" != 0 ] || exit 77
provider=${0##*/}
case "$provider" in claude|opencode) ;; *) exit 64 ;; esac

export SHELL=/bin/sh
export XDG_CONFIG_HOME="${HOME:?}/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state"
export XDG_CACHE_HOME="$HOME/.cache"
export TMPDIR="$HOME/tmp"
mkdir -p -m 0700 "$TMPDIR"
chmod 0700 "$TMPDIR"

unset INFINITE_TRUSTED_WORKSPACE CLAUDE_CONFIG_DIR CLAUDE_CODE_OAUTH_TOKEN
for name in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
  case "$name" in
    OPENCODE_CONFIG_CONTENT) ;;
    ANTHROPIC_*|CLAUDE_CODE_USE_*|OPENAI_*|CODEX_*|OPENCODE_*) unset "$name" ;;
  esac
done

if [ "$provider" = opencode ]; then
  export OPENCODE_DISABLE_EXTERNAL_SKILLS=1 OPENCODE_DISABLE_DEFAULT_PLUGINS=1
  export OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1
  case "${1:-}" in
    --pure) export OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_CLAUDE_CODE=1 ;;
    *)
      export OPENCODE_CONFIG_DIR=/opt/infinite-reviewer/v1/opencode-config OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_CLAUDE_CODE=1
      ;;
  esac
fi

exec "/opt/infinite-reviewer/v1/bin/$provider" "$@"
