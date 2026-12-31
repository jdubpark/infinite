import { TeamError } from "../team-workspace.js";
import { retrySprite, SpritesHttpError } from "./api.js";
import { SPRITE_HOME, type SpriteUser } from "./launch-spec.js";
import type { SpritesApi } from "./types.js";

export const bootRoot = { user: "root", cwd: "/", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", NODE_OPTIONS: "", NODE_PATH: "" } };

export function lockdownCommand(user: SpriteUser) {
  return ["/usr/local/bin/node", "/opt/infinite/packages/host/dist/sprites/sandbox.js", String(user.uid), String(user.gid)];
}

const audit = `
import os, stat, sys
from pathlib import Path

home, action = Path(sys.argv[1]), sys.argv[2]

def present(path):
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False

for entry in (
    ".profile", ".bashrc", ".bash_login", ".bash_profile", ".bash_logout", ".bash_aliases",
    ".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout", ".kshrc", ".cshrc", ".login",
    ".pam_environment", ".ssh/rc", ".ssh/environment", ".ssh/authorized_keys", ".ssh/authorized_keys2",
    ".xprofile", ".xsession", ".xsessionrc", ".xinitrc",
    ".config/autostart", ".config/environment.d", ".config/fish", ".config/upstart",
    ".config/systemd", ".local/share/systemd", ".local/lib/systemd", ".local/share/dbus-1/services",
):
    path = home / entry
    for parent in reversed(path.parents):
        if parent.is_symlink():
            sys.exit(1)
    if present(path):
        sys.exit(1)

for entry in (
    "var/lib/systemd/linger/agent", "var/spool/cron/agent", "var/spool/crontabs/agent",
    "var/spool/cron/crontabs/agent", "var/spool/cron/tabs/agent",
):
    if present(Path(entry)):
        sys.exit(1)

for queue in ("var/spool/cron/atjobs", "var/spool/atjobs", "var/spool/at", "var/lib/at/jobs"):
    path = Path(queue)
    if present(path) and any(job.name not in (".SEQ", "spool") for job in path.iterdir()):
        sys.exit(1)

if action != "check":
    parent = home.parent.lstat()
    if parent.st_uid != 0 or parent.st_mode & 0o022 or not stat.S_ISDIR(parent.st_mode):
        sys.exit(1)
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    if action == "seal":
        os.fchown(fd, 0, 0)
    os.fchmod(fd, 0o700)
    if action == "open":
        os.fchown(fd, int(sys.argv[3]), int(sys.argv[4]))
`;

export function homeCommand(action: "check" | "seal" | "open", user: SpriteUser) {
  return ["/usr/bin/python3", "-I", "-S", "-c", audit, SPRITE_HOME.slice(1), action, String(user.uid), String(user.gid)];
}

export class SpriteLockdownError extends TeamError {
  constructor(status?: number, readonly notFound = false) {
    super(409, "sprite-lockdown-failed", "Sprite fork lockdown failed" + (status === undefined ? "." : " with exit status " + status));
  }
}

type Commands = Pick<SpritesApi, "exec" | "openExec">;

async function protect(api: Pick<Commands, "exec">, name: string, argv: string[], signal?: AbortSignal, recheck = false) {
  signal?.throwIfAborted();
  const env = { ...bootRoot.env, INFINITE_SPRITE_RECHECK: recheck ? "1" : "0" };
  const result = await retrySprite(() => api.exec(name, { ...bootRoot, argv, env, timeoutMs: 30_000, signal }), false, signal).catch(error => {
    signal?.throwIfAborted();
    throw new SpriteLockdownError(undefined, error instanceof SpritesHttpError && error.status === 404);
  });
  if (result.exitStatus !== 0) throw new SpriteLockdownError(result.exitStatus);
  signal?.throwIfAborted();
}

export async function lockMember(api: Pick<Commands, "exec">, name: string, user: SpriteUser | undefined, signal?: AbortSignal, recheck = true) {
  if (!user) throw new SpriteLockdownError();
  await protect(api, name, [...lockdownCommand(user), "fork"], signal, recheck);
}

export async function unlockFork(api: SpritesApi, name: string, user: SpriteUser, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await lockMember(api, name, user, signal, false);
  await protect(api, name, homeCommand("open", user), signal);
}

export function memberCommands(
  api: Commands,
  name: string,
  user: SpriteUser | undefined,
  stopping?: () => boolean,
  onLockdown?: (passed: boolean) => void,
): Commands {
  async function guard(target: string, input: { user?: string; signal?: AbortSignal }) {
    if (target !== name || stopping?.()) throw new SpriteLockdownError();
    if (input.user !== "root") {
      try {
        await lockMember(api, name, user, input.signal);
        onLockdown?.(true);
      } catch (error) {
        onLockdown?.(false);
        throw error;
      }
    }
    if (stopping?.()) throw new SpriteLockdownError();
  }
  return {
    async exec(target, input) {
      await guard(target, input);
      return api.exec(target, input);
    },
    async openExec(target, input) {
      await guard(target, input);
      return api.openExec(target, input);
    },
  };
}
