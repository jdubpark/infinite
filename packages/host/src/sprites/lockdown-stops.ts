import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { unseal, writeSealed } from "../vault.js";

const notice = /^[a-f0-9]{64}\.[a-f0-9]{32}\.sealed$/;

function memberId(name: string) {
  if (typeof name !== "string" || name.includes("--") || !/^[a-z][a-z0-9-]{0,19}-m-[a-f0-9]{32}$/.test(name))
    throw new Error("Invalid member Sprite for a lockdown stop");
  return createHash("sha256").update(name).digest("hex");
}

export class LockdownStops {
  private readonly dir: string;
  private readonly active = new Set<string>();
  private timer?: NodeJS.Timeout;
  private warned = false;

  constructor(stateDir: string, private readonly key: Buffer) {
    this.dir = join(stateDir, "sprite-lockdown-stops");
  }

  private directoryExists() {
    const info = lstatSync(this.dir, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory() || info.uid !== process.geteuid!() || (info.mode & 0o077))
      throw new Error("Expected a private Sprite lockdown directory");
    return true;
  }

  request(name: string) {
    const file = memberId(name) + "." + randomBytes(16).toString("hex") + ".sealed";
    this.directoryExists();
    writeSealed(join(this.dir, file), this.key, "sprite-lockdown:" + file, name);
  }

  pending(name: string) {
    const id = memberId(name);
    return this.directoryExists() && readdirSync(this.dir).some(file => notice.test(file) && file.startsWith(id));
  }

  start(stop: (name: string) => Promise<void>) {
    if (this.timer) return;
    const warn = () => {
      if (!this.warned) console.warn("The host could not settle a Sprite lockdown stop. It will retry.");
      this.warned = true;
    };
    const poll = () => {
      try {
        if (!this.directoryExists()) return;
        const requests = new Map<string, string[]>();
        const files = readdirSync(this.dir);
        if (!files.length) this.warned = false;
        for (const file of files) {
          if (!notice.test(file)) continue;
          const path = join(this.dir, file);
          try {
            const info = lstatSync(path);
            if (!info.isFile() || info.uid !== process.geteuid!() || (info.mode & 0o7777) !== 0o600 || info.size > 1024)
              throw new Error("Unsafe Sprite lockdown notice");
            const name = unseal<string>(this.key, "sprite-lockdown:" + file, readFileSync(path, "utf8"));
            if (!file.startsWith(memberId(name))) throw new Error("Mismatched Sprite lockdown notice");
            const pending = requests.get(name) ?? [];
            pending.push(path);
            requests.set(name, pending);
          } catch { warn(); }
        }
        for (const [name, paths] of requests) {
          if (this.active.has(name)) continue;
          this.active.add(name);
          void this.settle(name, paths, stop).catch(warn).finally(() => this.active.delete(name));
        }
      } catch { warn(); }
    };
    this.timer = setInterval(poll, 1500);
    this.timer.unref();
    poll();
  }

  private async settle(name: string, paths: string[], stop: (name: string) => Promise<void>) {
    await stop(name);
    for (const path of paths) unlinkSync(path);
  }

  close() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
