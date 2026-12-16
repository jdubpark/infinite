import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { CONTEXT_PACK_SCHEMA_VERSION, sealContextPack, type ContextPackRecord } from "./context-pack-text.js";
import { checkCredentials, pathDelimiter } from "./sprites/guest-input.js";
import type { TeamCommand } from "./schema-primitives.js";
import type { TeamMember, TeamRun } from "./team-types.js";
import { TeamError, teamCommand, teamGitArgs } from "./team-workspace.js";
import type { Config } from "./types.js";

export const CONTEXT_PACK_LIMITS = { totalBytes: 524288, repositoryInstructionsBytes: 32768, linearDescriptionBytes: 16384 };
export const OMITTED_CREDENTIAL = "[omitted by the host: credential]";
export const HOST_PATH = "[host path]";
export const FOCUSED_TESTS_NOTE = "Run one focused test file at a time with the repository's test runner, for example node --import tsx --test tests/<file>.test.ts in a Node repository that runs TypeScript tests through tsx. Set HOME to your scratchDirectory, keep temporary files there, and set TMPDIR=/tmp. configuredProject.checks run after integration and may not run tests. The full suite runs as the repository's required status check before merge. Report each test you could not run and why.";
export const CONTEXT_PACK_NOTE = "This file is the host's context pack for this assignment. packHash is the SHA-256 of this file without packHash, as canonical JSON with sorted keys and no whitespace. The host records it with schemaVersion and bytes on your member record and in your session journal. packNotes lists what the host truncated, trimmed or omitted, and how many host paths it replaced. Each memberReports entry's contextPack is the recorded hash and size of that member's pack.";

const READ_LIMIT_BYTES = 65536;
const READ_TIMEOUT_MS = 30000;
const REPOSITORY_INSTRUCTIONS_PATH = "AGENTS.md";

type JsonObject = Record<string, unknown>;

export type RepositoryInstructionsRead = { status: "present"; text: string; bytes: number } | { status: "missing" | "unavailable" };
export type ContextPackBrief = { role: string; title: string; taskId?: string; instructions?: string; paths: string[]; dependsOn: string[] };
export type ContextPackSources = {
  brief: ContextPackBrief;
  repositoryInstructions: { path: string; commit: string } & RepositoryInstructionsRead;
};
export type HostPathRoots = { privateRoots: string[]; allowedRoots: string[] };

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function copyOf(value: unknown): JsonObject {
  const encoded = JSON.stringify(value);
  const copy: unknown = encoded === undefined ? undefined : JSON.parse(encoded);
  if (!isObject(copy)) throw new TypeError("A context pack must be a JSON object");
  return copy;
}

function pointerSegment(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function mapStrings(value: unknown, change: (text: string, pointer: string) => string, pointer: string): unknown {
  if (typeof value === "string") return change(value, pointer);
  if (Array.isArray(value)) return value.map((item, index) => mapStrings(item, change, `${pointer}/${index}`));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, change, `${pointer}/${pointerSegment(key)}`)]));
  return value;
}

function cutText(text: string, maxBytes: number): { text: string; bytes: number; keptBytes: number } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { text, bytes: buffer.length, keptBytes: buffer.length };
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return { text: buffer.subarray(0, end).toString("utf8"), bytes: buffer.length, keptBytes: end };
}

export async function readRepositoryInstructions(workspace: string, commit: string, prefix?: TeamCommand, signal?: AbortSignal): Promise<RepositoryInstructionsRead> {
  try {
    if (!commit || commit.startsWith("-")) return { status: "unavailable" };
    const kept: Buffer[] = [];
    let keptBytes = 0, bytes = 0;
    const onOutput = (chunk: Buffer, stream: "stdout" | "stderr") => {
      if (stream !== "stdout") return;
      bytes += chunk.length;
      if (keptBytes >= READ_LIMIT_BYTES) return;
      const part = chunk.subarray(0, READ_LIMIT_BYTES - keptBytes);
      kept.push(Buffer.from(part));
      keptBytes += part.length;
    };
    const result = await teamCommand({ command: "git", args: teamGitArgs(workspace, ["cat-file", "blob", `${commit}:${REPOSITORY_INSTRUCTIONS_PATH}`]) }, workspace, signal, READ_TIMEOUT_MS, prefix, undefined, undefined, undefined, onOutput);
    if (result.interrupted || typeof result.exitCode !== "number") return { status: "unavailable" };
    if (result.exitCode === 0) return { status: "present", text: Buffer.concat(kept).toString("utf8"), bytes };
    return { status: "missing" };
  } catch {
    return { status: "unavailable" };
  }
}

function briefOf(run: TeamRun, member: TeamMember): ContextPackBrief {
  const task = member.taskId ? run.tasks?.find(candidate => candidate.id === member.taskId) : undefined;
  if (task) return { role: member.role, title: task.title, taskId: task.id, instructions: task.instructions, paths: [...task.paths], dependsOn: [...task.dependsOn] };
  const scout = member.role === "scout" && member.taskId ? run.discovery?.tasks?.find(candidate => candidate.id === member.taskId) : undefined;
  if (scout) return { role: member.role, title: scout.title, taskId: scout.id, instructions: scout.instructions, paths: [], dependsOn: [] };
  return { role: member.role, title: member.title, paths: [], dependsOn: [] };
}

export async function contextPackSources(input: { run: TeamRun; member: TeamMember; prefix?: TeamCommand; signal?: AbortSignal }): Promise<ContextPackSources> {
  const { run, member } = input;
  let brief: ContextPackBrief;
  try { brief = briefOf(run, member); } catch { brief = { role: member.role, title: member.title, paths: [], dependsOn: [] }; }
  const read = await readRepositoryInstructions(run.workspace, member.baseCommit, input.prefix, input.signal);
  return { brief, repositoryInstructions: { path: REPOSITORY_INSTRUCTIONS_PATH, commit: member.baseCommit, ...read } };
}

export function buildContextPack(context: unknown, memberId: string, sources?: ContextPackSources): JsonObject {
  const pack = copyOf(context);
  pack.schemaVersion = CONTEXT_PACK_SCHEMA_VERSION;
  delete pack.packHash;
  const truncated: { path: string; bytes: number; keptBytes: number }[] = [];
  const linear = pack.linear;
  if (isObject(linear)) {
    delete linear.checkedAt;
    delete linear.retryAt;
    const issue = linear.issue;
    if (isObject(issue) && typeof issue.description === "string") {
      const cut = cutText(issue.description, CONTEXT_PACK_LIMITS.linearDescriptionBytes);
      if (cut.keptBytes < cut.bytes) {
        issue.description = cut.text;
        truncated.push({ path: "/linear/issue/description", bytes: cut.bytes, keptBytes: cut.keptBytes });
      }
    }
  }
  if (Array.isArray(pack.memberReports)) {
    for (const entry of pack.memberReports) if (isObject(entry) && entry.memberId === memberId) delete entry.contextPack;
  }
  if (sources) {
    pack.assignmentBrief = copyOf(sources.brief);
    const instructions = sources.repositoryInstructions;
    if (instructions.status === "present") {
      const cut = cutText(instructions.text, CONTEXT_PACK_LIMITS.repositoryInstructionsBytes);
      const cutShort = cut.keptBytes < cut.bytes;
      pack.repositoryInstructions = { path: instructions.path, commit: instructions.commit, status: "present", bytes: instructions.bytes, text: cut.text, truncated: cutShort };
      if (cutShort) truncated.push({ path: "/repositoryInstructions/text", bytes: cut.bytes, keptBytes: cut.keptBytes });
    } else {
      pack.repositoryInstructions = { path: instructions.path, commit: instructions.commit, status: instructions.status, truncated: false };
    }
    pack.hostNotes = { focusedTests: FOCUSED_TESTS_NOTE, contextPack: CONTEXT_PACK_NOTE };
  }
  const omitted: { path: string; reason: "credential" }[] = [];
  const scanned = mapStrings(pack, (text, pointer) => {
    try {
      checkCredentials({ value: text });
      return text;
    } catch {
      omitted.push({ path: pointer, reason: "credential" });
      return OMITTED_CREDENTIAL;
    }
  }, "") as JsonObject;
  const dropped = new Set(omitted.map(item => item.path));
  scanned.packNotes = {
    truncated: truncated.filter(item => !dropped.has(item.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    omitted: omitted.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    trimmed: [],
    hostPaths: 0,
  };
  return scanned;
}

function withRealpath(path: string | undefined, into: Set<string>) {
  if (!path) return;
  into.add(resolve(path));
  try { into.add(realpathSync.native(path)); } catch {}
}

export function hostPathRoots(config: Pick<Config, "stateDir" | "runDir" | "socketDir" | "teams" | "projects">, run: Pick<TeamRun, "workspace">, member: Pick<TeamMember, "cwd" | "scratchDirectory">): HostPathRoots {
  const priv = new Set<string>(), allowed = new Set<string>();
  for (const path of [config.stateDir, config.runDir, config.socketDir, config.teams?.workspaceDir, ...(config.projects ?? []).map(project => project.path), homedir()]) withRealpath(path, priv);
  for (const path of [member.cwd, member.scratchDirectory, run.workspace]) withRealpath(path, allowed);
  priv.delete("/");
  allowed.delete("/");
  const longestFirst = (a: string, b: string) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0);
  return { privateRoots: [...priv].sort(longestFirst), allowedRoots: [...allowed].sort(longestFirst) };
}

const TOKEN_SPLIT = new RegExp(`(${pathDelimiter.source})`);

function under(path: string, root: string) {
  return path === root || path.startsWith(root + "/");
}

function scrubHostPaths(text: string, roots: HostPathRoots): { text: string; count: number } {
  if (!text.includes("/")) return { text, count: 0 };
  let count = 0;
  const parts = text.split(TOKEN_SPLIT);
  for (let index = 0; index < parts.length; index += 2) {
    const token = parts[index]!;
    const lead = /^-[a-zA-Z](?=\/)/.exec(token)?.[0] ?? "";
    const path = token.slice(lead.length);
    if (!path.startsWith("/")) continue;
    const probe = path.replace(/\.+$/, "");
    if (roots.allowedRoots.some(root => under(probe, root))) continue;
    if (!roots.privateRoots.some(root => under(probe, root))) continue;
    parts[index] = lead + HOST_PATH + path.slice(probe.length);
    count++;
  }
  return { text: parts.join(""), count };
}

type Trimmed = "memberReports" | "checks" | "continuations" | "checkReceipts" | "permissionAgentDecisions";

function trimOnce(work: JsonObject): Trimmed | undefined {
  const reports = work.memberReports;
  if (Array.isArray(reports)) {
    const entry = reports.find(item => isObject(item) && item.report !== undefined && item.reportTrimmed !== true);
    if (isObject(entry)) { delete entry.report; entry.reportTrimmed = true; return "memberReports"; }
  }
  const checks = work.checks;
  if (Array.isArray(checks)) {
    const entry = checks.find(item => isObject(item) && "output" in item && item.outputTrimmed !== true);
    if (isObject(entry)) { delete entry.output; entry.outputTrimmed = true; return "checks"; }
  }
  for (const section of ["continuations", "checkReceipts", "permissionAgentDecisions"] as const) {
    const items = work[section];
    if (Array.isArray(items) && items.length > 0) { items.shift(); return section; }
  }
  return undefined;
}

export function finishContextPack(pack: unknown, roots: HostPathRoots, limitBytes?: number): { pack: JsonObject; text: string; record: ContextPackRecord } {
  const source = copyOf(pack);
  let hostPaths = 0;
  const work: JsonObject = Object.fromEntries(Object.entries(source).map(([key, value]) => [key, key === "packNotes" ? value : mapStrings(value, text => {
    const scrubbed = scrubHostPaths(text, roots);
    hostPaths += scrubbed.count;
    return scrubbed.text;
  }, `/${pointerSegment(key)}`)]));
  const notes: JsonObject = isObject(work.packNotes) ? { ...work.packNotes } : { truncated: [], omitted: [], trimmed: [], hostPaths: 0 };
  const priorHostPaths = typeof notes.hostPaths === "number" ? notes.hostPaths : 0;
  const trimmed = new Map<Trimmed, number>();
  const apply = () => {
    notes.hostPaths = priorHostPaths + hostPaths;
    notes.trimmed = [...trimmed].map(([section, entries]) => ({ section, entries }));
    work.packNotes = notes;
  };
  apply();
  if (limitBytes !== undefined) {
    const measure = () => Buffer.byteLength(JSON.stringify({ ...work, packHash: "0".repeat(64) }, null, 2), "utf8") + 1;
    while (measure() > limitBytes) {
      const section = trimOnce(work);
      if (!section) throw new TeamError(409, "team-context-too-large", "The member context is larger than the host allows, and no older report, check output, continuation, receipt or permission decision is left to trim.");
      trimmed.set(section, (trimmed.get(section) ?? 0) + 1);
      apply();
    }
  }
  return sealContextPack(work);
}
