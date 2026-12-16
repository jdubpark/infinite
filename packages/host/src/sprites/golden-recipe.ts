import type { Readable } from "node:stream";
import { retrySprite, SpritesHttpError } from "./api.js";
import type { GoldenBuild } from "./golden.js";
import { bootRoot as root, homeCommand, lockdownCommand } from "./guest-boot.js";
import { SPRITE_CODEX, SPRITE_HOME, SPRITE_PATH, SPRITE_SCRIPT_SHELL, SPRITE_WORK, spriteUserSchema, type SpriteUser } from "./launch-spec.js";
import { fetchBundle, syncNpmShell } from "./seed.js";
import { SpriteExecError, type SpriteCommand, type SpriteExecResult, type SpritesApi } from "./types.js";

const prepare = `
for tool in git curl python3 make g++ flock nft; do
  if ! command -v "$tool" >/dev/null; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git curl python3 build-essential util-linux nftables
    break
  fi
done
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) exit 1 ;;
esac
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cd "$stage"
archive="node-v$1-linux-$arch.tar.gz"
base="https://nodejs.org/dist/v$1"
curl -fsSLO "$base/$archive"
curl -fsSLO "$base/SHASUMS256.txt"
awk -v archive="$archive" '$2 == archive' SHASUMS256.txt | sha256sum --check --status
tar -xzf "$archive" -C /usr/local --strip-components=1 --no-same-owner
test "$(/usr/local/bin/node --version)" = "v$1"
mkdir empty
useradd --create-home --skel "$stage/empty" --home-dir "$2" --user-group --shell /bin/bash agent
test "$(id -Gn agent)" = agent
for file in /etc/cron.allow /etc/at.allow; do
  install -m 0644 /dev/null "$file"
  echo root > "$file"
done
mkdir -p /etc/systemd/system
ln -s /dev/null "/etc/systemd/system/user@$(id -u agent).service"
`;

const checkVersion = String.raw`
version=$("$1" --version)
printf '%s\n' "$version" | tr '[:space:]' '\n' | grep -Fxq -e "$2" -e "v$2"
`;

const stage = "/opt/infinite-build";
const unpack = String.raw`
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
cat > "$archive"
printf '%s  %s\n' "$1" "$archive" | sha256sum --check --status
mkdir -m 755 "$2"
tar -xzf "$archive" --no-same-owner -C "$2"
chown -R agent:agent "$2/native"
`;

const publish = String.raw`
check_permissions() {
  unsafe=$(find -P "$@" \( ! -uid 0 -o -perm /6022 -o ! \( -type d -o -type f \) \) -print -quit)
  test -z "$unsafe"
}
check_permissions / /opt /usr /usr/local /usr/local/bin /usr/local/bin/node -maxdepth 0
test ! -e /opt/infinite
test ! -L /opt/infinite
host=/opt/infinite/packages/host
pty="$host/node_modules/node-pty"
modules="$1/native/node_modules"
native=build/Release
if [ ! -f "$modules/node-pty/$native/pty.node" ]; then
  native="prebuilds/linux-$(/usr/local/bin/node -p process.arch)"
fi
for path in packages/host/dist packages/host/package.json packages/host/node_modules/zod \
  native/node_modules/node-pty/lib native/node_modules/node-pty/package.json "native/node_modules/node-pty/$native/pty.node"; do
  test "$(realpath -e "$1/$path")" = "$1/$path"
done
mkdir -p "$pty/$native"
cp -RP "$1/packages/host/dist" "$1/packages/host/package.json" "$host/"
cp -RP "$1/packages/host/node_modules/zod" "$host/node_modules/"
cp -RP "$modules/node-pty/lib" "$modules/node-pty/package.json" "$pty/"
cp -P "$modules/node-pty/$native/pty.node" "$pty/$native/"
chown -hR root:root /opt/infinite
chmod -R a+rX,go-w,a-s /opt/infinite
check_permissions /opt/infinite
rm -rf -- "$1"
`;

const probe = `
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
for (const id of ["./runner.js", "./sandbox.js", "node-pty", "zod"]) {
  const file = fileURLToPath(import.meta.resolve(id));
  if (!file.startsWith("/opt/infinite/") || realpathSync(file) !== file) process.exit(1);
}
await import("./runner.js");
await import("../team-entry-client.js");
await import("../team-report-client.js");
const { spawn } = await import("node-pty");
spawn("/bin/true", []).onExit(e => process.exit(e.signal ? 1 : e.exitCode));
`;

export class GoldenBuildError extends Error {
  constructor(step: string, error?: unknown) {
    const detail = error instanceof SpriteExecError ? ` with exit status ${error.exitStatus}`
      : error instanceof SpritesHttpError ? ` with HTTP ${error.status}` : "";
    super(`Sprite golden ${step} failed${detail}`);
  }
}

const claudeFirstRun = String.raw`const fs = require("node:fs");
const file = process.env.HOME + "/.claude.json";
let data = {};
try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
fs.writeFileSync(file, JSON.stringify({ ...data, hasCompletedOnboarding: true, theme: "dark", bypassPermissionsModeAccepted: true }), { mode: 0o600 });`;

function shell(script: string, ...args: string[]): string[] {
  return ["/bin/sh", "-eu", "-c", script, "golden", ...args];
}

export async function buildGolden(
  api: SpritesApi, name: string, input: GoldenBuild, archive: Buffer, openBundle: () => Readable, signal?: AbortSignal,
  beforeLockdown?: (name: string) => Promise<void>,
): Promise<SpriteUser> {
  const agent = { user: "agent", cwd: SPRITE_HOME, env: { HOME: SPRITE_HOME, PATH: SPRITE_PATH } };
  const checkout = { ...agent, cwd: SPRITE_WORK };
  const native = { ...agent, cwd: stage + "/native" };

  async function run(step: string, context: Omit<SpriteCommand, "argv">, argv: string[], stdin?: Buffer): Promise<SpriteExecResult> {
    if (signal?.aborted) throw new GoldenBuildError(step);
    const result = await retrySprite(() => api.exec(name, { ...context, argv, stdin, signal, timeoutMs: 600_000 }))
      .catch(error => { throw new GoldenBuildError(step, error); });
    if (result.exitStatus !== 0) throw new GoldenBuildError(step, new SpriteExecError(step, result.exitStatus));
    return result;
  }

  async function identity(flag: "-u" | "-g"): Promise<number> {
    const { stdout, truncated } = await run("agent identity", agent, ["id", flag, "agent"]);
    if (truncated || !/^[1-9]\d*$/.test(stdout.trim())) throw new GoldenBuildError("agent identity");
    return Number(stdout);
  }

  await run("setup", root, shell(prepare, input.nodeVersion, SPRITE_HOME));
  const user = spriteUserSchema.parse({ name: "agent", home: SPRITE_HOME, uid: await identity("-u"), gid: await identity("-g") });
  await run("agent privileges", agent, shell("if sudo -n true 2>/dev/null; then exit 1; fi"));
  await run("runtime verification", root, shell(unpack, input.runtimeDigest, stage), archive);
  await run("native dependency install", native, ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  await run("node-pty rebuild", native, ["npm", "rebuild", "node-pty", "--nodedir=/usr/local"]);
  await run("host publish", root, shell(publish, stage));
  await run("runner dependency probe", { ...agent, cwd: "/opt/infinite/packages/host/dist/sprites", env: root.env }, [
    "/usr/local/bin/node", "--no-global-search-paths", "--input-type=module", "-e", probe,
  ]);
  await run("Claude install", agent, [
    "npm", "install", "-g", "--prefix", `${SPRITE_HOME}/.local`, `@anthropic-ai/claude-code@${input.claudeVersion}`,
  ]);
  await run("Claude version", agent, shell(checkVersion, "claude", input.claudeVersion));
  await run("Claude first run", agent, ["node", "-e", claudeFirstRun]);
  if (input.codexVersion) {
    await run("Codex install", agent, [
      "npm", "install", "-g", "--prefix", `${SPRITE_HOME}/.local`, `@openai/codex@${input.codexVersion}`,
    ]);
    await run("Codex version", agent, shell(checkVersion, SPRITE_CODEX, input.codexVersion));
  }
  if (input.agy) {
    const { installer, version } = input.agy;
    await run("agy install", agent, installer.map(arg => arg.replaceAll("{version}", version)));
    await run("agy version", agent, shell(checkVersion, "agy", version));
  }

  await beforeLockdown?.(name);
  await run("management API lockdown", root, lockdownCommand(user));
  await run("repository init", agent, ["git", "init", "--quiet", SPRITE_WORK]);
  try {
    signal?.throwIfAborted();
    await fetchBundle(api, name, input.commit, openBundle(), signal);
  } catch (error) {
    throw new GoldenBuildError("repository fetch", error);
  }
  const script = await run("npm shell", checkout, syncNpmShell());
  if (input.setup) {
    const env = script.stdout === "installed" ? { ...agent.env, npm_config_script_shell: SPRITE_SCRIPT_SHELL } : agent.env;
    await run("project setup", { ...checkout, env }, [input.setup.command, ...input.setup.args]);
    await run("project autostart check", root, homeCommand("check", user));
  }
  await run("project checkout check", checkout, shell(`
    test "$(/usr/bin/git rev-parse --verify HEAD)" = "$1"
    changes=$(/usr/bin/git -c core.fsmonitor=false -c core.excludesFile=/dev/null status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
    test -z "$changes"
  `, input.commit));
  await run("management API lockdown", root, lockdownCommand(user));
  await run("checkpoint autostart check", root, homeCommand("seal", user));
  return user;
}
