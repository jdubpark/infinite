import type { Readable } from "node:stream";
import type { GoldenBuild } from "./golden.js";
import { SPRITE_HOME, SPRITE_PATH, SPRITE_SCRIPT_SHELL, SPRITE_WORK, spriteUserSchema, type SpriteUser } from "./launch-spec.js";
import { fetchBundle } from "./seed.js";
import type { SpriteCommand, SpriteExecResult, SpritesApi } from "./types.js";

const prepare = `
for tool in git curl python3 make g++ flock; do
  if ! command -v "$tool" >/dev/null; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git curl python3 build-essential util-linux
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
useradd --create-home --home-dir "$2" --user-group --shell /bin/bash agent
test "$(id -Gn agent)" = agent
`;

const checkVersion = String.raw`
version=$("$1" --version)
printf '%s\n' "$version" | tr '[:space:]' '\n' | grep -Fxq -e "$2" -e "v$2"
`;

const publish = `
test ! -e /opt/infinite
cp -RP "$1" /opt/infinite
chown -hR root:root /opt/infinite
chmod -R a+rX,go-w,a-s /opt/infinite
test -f /opt/infinite/packages/host/dist/sprites/runner.js
`;

function shell(script: string, ...args: string[]): string[] {
  return ["/bin/sh", "-eu", "-c", script, "golden", ...args];
}

export async function buildGolden(api: SpritesApi, name: string, input: GoldenBuild, openBundle: () => Readable): Promise<SpriteUser> {
  const root = { user: "root", cwd: "/", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" } };
  const agent = { user: "agent", cwd: SPRITE_HOME, env: { HOME: SPRITE_HOME, PATH: SPRITE_PATH } };
  const checkout = { ...agent, cwd: SPRITE_WORK };
  const build = { ...checkout, env: { ...agent.env, npm_config_script_shell: SPRITE_SCRIPT_SHELL } };

  async function run(step: string, context: Omit<SpriteCommand, "argv">, argv: string[]): Promise<SpriteExecResult> {
    const result = await api.exec(name, { ...context, argv, timeoutMs: 600_000 });
    if (result.exitStatus !== 0) throw new Error(`Sprite golden ${step} failed with exit status ${result.exitStatus}`);
    return result;
  }

  async function identity(flag: "-u" | "-g"): Promise<number> {
    const { stdout, truncated } = await run("agent identity", agent, ["id", flag, "agent"]);
    if (truncated || !/^[1-9]\d*$/.test(stdout.trim())) throw new Error("Invalid Sprite agent identity");
    return Number(stdout);
  }

  await run("setup", root, shell(prepare, input.nodeVersion, SPRITE_HOME));
  const user = spriteUserSchema.parse({ name: "agent", home: SPRITE_HOME, uid: await identity("-u"), gid: await identity("-g") });
  await run("agent privileges", agent, shell("if sudo -n true 2>/dev/null; then exit 1; fi"));
  await run("Claude install", agent, [
    "npm", "install", "-g", "--prefix", `${SPRITE_HOME}/.local`, `@anthropic-ai/claude-code@${input.claudeVersion}`,
  ]);
  await run("Claude version", agent, shell(checkVersion, "claude", input.claudeVersion));
  if (input.agy) {
    const { installer, version } = input.agy;
    await run("agy install", agent, installer.map(arg => arg.replaceAll("{version}", version)));
    await run("agy version", agent, shell(checkVersion, "agy", version));
  }

  await run("repository init", agent, ["git", "init", "--quiet", SPRITE_WORK]);
  await fetchBundle(api, name, input.commit, openBundle());
  await run("lockfile check", checkout, shell(
    String.raw`printf '%s  package-lock.json\n' "$1" | sha256sum --check --status`, input.lockHash,
  ));
  await run("npm shell", checkout, shell(`
    install -Dm700 scripts/cloud-check/npm-shell.sh "$1"
    ln -sT "$PWD" "$(dirname "$1")/../t"
  `, SPRITE_SCRIPT_SHELL));
  await run("dependency install", build, ["npm", "ci", "--ignore-scripts"]);
  await run("node-pty rebuild", build, ["npm", "rebuild", "node-pty", "--nodedir=/usr/local"]);
  for (const workspace of ["attention", "remote", "host"]) {
    await run(`${workspace} build`, build, ["npm", "run", "build", "-w", `@infinite/${workspace}`]);
  }
  await run("host publish", root, shell(publish, SPRITE_WORK));
  await run("node-pty probe", { ...agent, cwd: "/opt/infinite/packages/host" }, [
    "node", "-e", `require("node-pty").spawn("/bin/true", []).onExit(e => process.exit(e.signal ? 1 : e.exitCode))`,
  ]);
  return user;
}
