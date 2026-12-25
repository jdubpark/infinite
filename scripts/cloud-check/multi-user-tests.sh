#!/bin/sh
set -eu

node=$1
limit=$2
shift 2
runner=$(id -un)
probe=$(mktemp -d /tmp/team-check-stop-sudo.XXXXXX)
chmod 0777 "$probe"
trap 'rm -rf "$probe"' EXIT
sudo -n -u "$runner" -- sudo -n -u nobody -- "$node" -e 'require("node:fs").writeFileSync(process.argv[1], "")' "$probe/probe"
rm -rf "$probe"
trap - EXIT
INFINITE_SUDO_SUITE=1 exec timeout -k 10 "$limit" "$node" --enable-source-maps --import tsx --test --test-concurrency=1 "$@"
