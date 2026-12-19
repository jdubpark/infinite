#!/bin/sh
set -eu

script=$1
shift

if [ "${EAS_BUILD:-}" = true ] && [ "${EAS_BUILD_RUNNER:-}" = eas-build ]; then
  if [ "${npm_lifecycle_event:-}" != build ]; then
    echo "cloud-check: an EAS cloud build may run only package build scripts" >&2
    exit 2
  fi
  echo "EAS BUILD event=build commit=${EAS_BUILD_GIT_COMMIT_HASH:-unknown}"
  exec /bin/sh -c "$script \"\$@\"" build "$@"
fi

exec python3 "$(dirname "$0")/cloud-check.py" --npm-script "$script" -- "$@"
