import { createHash } from "node:crypto";
import fs from "node:fs";
import { posix } from "node:path";
import type { ReviewerIsolationConfig } from "./permission-agent-config.js";

type ReviewerWrapperVerdict = { ok: true } | { ok: false; check: "installation" | "directory"; reason: string };

const REVIEWER_BIN = "/opt/infinite-reviewer/v1/bin";
export const SHIPPED_REVIEWER_WRAPPER_SHA256 = "6e4785441b15e41e0bb236da66005e7b2835f0a7bed54990145ff098105b656f";
const SHIPPED_WRAPPER_SHA256 = "5e9a88002d86d1463acf1a39f0e39d0bc46721544b4ed29b444429b8d03f43fc";
const INSTANCE_WRAPPER_SHA256 = "5750a108ccb205cb6a9884d0250d110b7cfb8ba42677b69f0cdd47eb855a408d";

export function isSudoLaunch(command: string): boolean {
  return /(^|\/)sudo$/.test(command);
}

function shippedWrapper(source: Buffer): boolean {
  if (createHash("sha256").update(source).digest("hex") === SHIPPED_WRAPPER_SHA256) return true;
  const text = source.toString("latin1");
  const instance = /^export TMPDIR=\/srv\/infinite-data\/instances\/([a-z][a-z0-9-]{0,15})\/tmp\/agent$/m.exec(text)?.[1];
  if (!instance || text.includes("\0")) return false;
  const normalized = text
    .replaceAll(`/srv/infinite-data/instances/${instance}/`, "/srv/infinite-data/instances/\0/")
    .replaceAll(`/usr/local/libexec/infinite-${instance}`, "/usr/local/libexec/infinite-\0")
    .replaceAll(`/opt/infinite-${instance}/packages/`, "/opt/infinite-\0/packages/");
  return createHash("sha256").update(normalized, "latin1").digest("hex") === INSTANCE_WRAPPER_SHA256;
}

function trustedStat(path: string) {
  const stat = fs.lstatSync(path);
  if (stat.uid !== 0) throw new Error(`${path} is owned by uid ${stat.uid}`);
  if (!stat.isSymbolicLink() && (stat.mode & 0o022) !== 0) throw new Error(`${path} is writable by its group or others`);
  return stat;
}

function trustedExecutable(path: string): string {
  if (!posix.isAbsolute(path)) throw new Error(`${path} is not an absolute executable path`);
  const pending = path.split("/").reverse();
  let current = "/";
  let stat = trustedStat(current);
  let links = 0;
  while (pending.length) {
    if (!stat.isDirectory()) throw new Error(`${current} is not a directory`);
    const part = pending.pop()!;
    if (!part || part === ".") continue;
    current = posix.join(current, part);
    stat = trustedStat(current);
    if (stat.isSymbolicLink()) {
      if (++links > 40) throw new Error(`too many symbolic links in ${path}`);
      const target = fs.readlinkSync(current);
      current = posix.isAbsolute(target) ? "/" : posix.dirname(current);
      stat = trustedStat(current);
      pending.push(...target.split("/").reverse());
    }
  }
  if (!stat.isFile() || (stat.mode & 0o001) === 0) throw new Error(`${path} is not an executable file for the agent account`);
  return current;
}

function checkWorkRoot(workRoot: string): void {
  const uid = process.getuid?.();
  if (uid === undefined || !posix.isAbsolute(workRoot)) throw new Error("the reviewer work root needs an absolute path and a host uid");
  const root = posix.resolve(workRoot);
  for (let path = root; ; path = posix.dirname(path)) {
    const stat = fs.lstatSync(path);
    if (!stat.isDirectory()) throw new Error(`${path} is not a directory`);
    if (stat.uid !== uid && (path === root || stat.uid !== 0)) throw new Error(`${path} is owned by uid ${stat.uid}`);
    if (stat.mode & 0o022) throw new Error(`${path} is writable by its group or others`);
    if (path === root && (stat.mode & 0o7777) !== 0o710) throw new Error(`${path} needs mode 0710 for host writes and reviewer group traversal`);
    if (path === "/") return;
  }
}

export function checkReviewerWrapper(executable: string | undefined, isolation?: ReviewerIsolationConfig): ReviewerWrapperVerdict {
  try {
    if (!executable) throw new Error("the sudo launch names no executable");
    const provider = posix.basename(executable);
    if (provider !== "claude" && provider !== "opencode") throw new Error(`unsupported reviewer launcher ${provider}`);
    const wrapper = trustedExecutable(executable);
    const source = fs.readFileSync(wrapper);
    const matches = isolation
      ? createHash("sha256").update(source).digest("hex") === SHIPPED_REVIEWER_WRAPPER_SHA256
      : shippedWrapper(source);
    if (!matches) throw new Error(`${executable} does not match the shipped reviewer wrapper`);
    trustedExecutable(posix.join(REVIEWER_BIN, provider));
  } catch (error) {
    const wrapper = isolation ? "reviewer-wrapper.sh" : "agent-wrapper.sh";
    const deploy = `install deploy/ubuntu/${wrapper} as the reviewer's sudo launcher and the root-owned reviewer CLIs under ${REVIEWER_BIN} (deploy/ubuntu/README.md)`;
    return { ok: false, check: "installation", reason: `${error instanceof Error ? error.message : "the reviewer wrapper or CLI cannot be inspected"}; ${deploy}` };
  }
  try {
    if (isolation) checkWorkRoot(isolation.workRoot);
    return { ok: true };
  } catch (error) {
    return { ok: false, check: "directory", reason: error instanceof Error ? error.message : "the reviewer work root cannot be inspected" };
  }
}
