import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { Capsule } from "./eval-types.js";
import { canonicalDuelPng } from "./judge-png.js";
import {
  JUDGE_PACKAGE_DIR, JUDGE_PNG_MAX_BYTES, duelKindSchema, planDuelArtifactSchema, planDuelResultSchema,
  reviewDuelArtifactSchema, visualDuelArtifactSchema, type DuelKind, type PlanDuelArtifact,
  type PlanDuelResult, type ReviewDuelArtifact, type VisualDuelArtifact,
} from "./judge-types.js";
import { isScopedPath } from "./schema-primitives.js";
import type { TeamCommand } from "./team-types.js";
import { TeamError, teamCommand, teamGitArgs } from "./team-workspace.js";

const gateSchema = z.strictObject({ scope: z.enum(["pass", "fail"]), checks: z.enum(["pass", "fail", "skipped"]) });
const planGateSchema = gateSchema.extend({ downstream: planDuelResultSchema });
export type JudgeGate = z.infer<typeof gateSchema>;
export type JudgeSide = { patch: Buffer; gate: JudgeGate };
const taskSchema = z.strictObject({ title: z.string(), instructions: z.string(), paths: z.array(z.string()), acceptance: z.array(z.string()) });
export type JudgeTask = z.infer<typeof taskSchema>;
type SharedFiles = { "task.json": string; "gate.json": string };
export type JudgePackageFiles = { "A.patch": Buffer; "B.patch": Buffer } & SharedFiles;
type TrackKind = Exclude<DuelKind, "patch">;
type TrackFiles<K extends TrackKind> = { [T in K]: Record<`A.${T}.json` | `B.${T}.json`, string> & SharedFiles }[K];
type PackageFiles = JudgePackageFiles | TrackFiles<TrackKind>;
export const JUDGE_PACKAGE_MAX_BYTES = 3 * 1024 * 1024;
const SHARED_NAMES = ["task.json", "gate.json"] as const;
const PACKAGE_NAMES = {
  patch: ["A.patch", "B.patch", ...SHARED_NAMES],
  visual: ["A.visual.json", "B.visual.json", ...SHARED_NAMES],
  plan: ["A.plan.json", "B.plan.json", ...SHARED_NAMES],
  review: ["A.review.json", "B.review.json", ...SHARED_NAMES],
} as const satisfies Record<DuelKind, readonly string[]>;

type JudgeIdentity = { id?: string; profileId?: string; label?: string; provider?: string; model?: string };
type TrackIdentity = { label: string; provider: string; model: string } & ({ id: string } | { profileId: string });
type PatchPackageInput = { task: JudgeTask; identities?: readonly JudgeIdentity[]; kind?: "patch"; a: JudgeSide; b: JudgeSide };
type TrackArtifacts = { visual: VisualDuelArtifact; plan: PlanDuelArtifact; review: ReviewDuelArtifact };
type TrackSide<K extends TrackKind> = {
  artifact: TrackArtifacts[K]; gate: K extends "plan" ? JudgeGate & { downstream: PlanDuelResult } : JudgeGate;
};
type TrackPackageInput<K extends TrackKind> = {
  [T in K]: { task: JudgeTask; identities: readonly [TrackIdentity, TrackIdentity]; kind: T; a: TrackSide<T>; b: TrackSide<T> }
}[K];

const identityText = z.string().min(1).max(180).refine(value => normalizedText(value).trim().length > 0);
const trackIdentitySchema = z.object({
  id: identityText.optional(), profileId: identityText.optional(), label: identityText, provider: identityText, model: identityText,
}).refine(identity => identity.id !== undefined || identity.profileId !== undefined);
const trackIdentitiesSchema = z.tuple([trackIdentitySchema, trackIdentitySchema]);
const blindPackages = new WeakSet<object>();

const GATE_PAIRS = {
  patch: z.strictObject({ A: gateSchema, B: gateSchema }),
  plan: z.strictObject({ A: planGateSchema, B: planGateSchema }),
};

export function labelDraw(seed: string): 0 | 1 {
  return (createHash("sha256").update(seed).digest()[0]! & 1) as 0 | 1;
}

export function judgeTaskOf(capsule: Capsule): JudgeTask {
  return {
    title: capsule.task.title,
    instructions: capsule.task.instructions,
    paths: [...capsule.task.paths],
    acceptance: capsule.brief ? [...capsule.brief.acceptance] : [],
  };
}

const IDENTITY_FIELD = /(\b(?:author|contestant|provider|model(?:[ _-]?id)?|(?:agent[ _-]?)?profile(?:[ _-]?(?:id|label))?)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|\x60[^\x60\n]*\x60|[\w./:-]+)/giu;
const MODEL_NAME = /(?<![\p{L}\p{N}])(?:anthropic|open[ _-]?ai|open[ _-]?code|claude|codex|gpt|gemini|deep[ _-]?seek|grok|qwen|mistral|llama|haiku|sonnet|opus)(?:[._/-][a-z0-9]+)*(?![\p{L}\p{N}])/giu;
const ROUTING_VALUE = /\b(?:routing[ _.-]*(?:score|weight|bias|prior|posterior|probability|rating|rank)|(?:prior|posterior)[ _.-]*(?:weight|score|mean)|profile[ _.-]*epoch|prompt[ _.-]*version)["']?\s*(?:[:=]\s*)?["']?[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?%?/giu;

function normalizedText(text: string): string {
  return text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
}

function identityPattern(identities: readonly JudgeIdentity[] = []): RegExp | undefined {
  const names = identities.flatMap(({ id, profileId, label, provider, model }) => [id, profileId, label, provider, model])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .map(value => normalizedText(value).trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&"));
  return names.length ? new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${names.join("|")})(?:[._/-][a-z0-9]+)*(?![\p{L}\p{N}])`, "giu") : undefined;
}

function scrubber(identities: readonly JudgeIdentity[] | undefined, track: boolean): (text: string) => string {
  const known = identityPattern(identities);
  return (text) => {
    const normalized = normalizedText(text);
    let cleaned = known ? normalized.replace(known, "[redacted]") : normalized;
    if (track) cleaned = cleaned.replace(IDENTITY_FIELD, "$1[redacted]").replace(MODEL_NAME, "[redacted]").replace(ROUTING_VALUE, "[redacted]");
    return cleaned === normalized ? text : cleaned;
  };
}

function blindTask(task: JudgeTask, scrub: (text: string) => string, kind: DuelKind): JudgeTask | undefined {
  if (task.paths.some(path => scrub(path) !== path || (kind !== "patch" && !isScopedPath(path)))) return undefined;
  return { title: scrub(task.title), instructions: scrub(task.instructions), paths: task.paths, acceptance: task.acceptance.map(scrub) };
}

function hasCanonicalCaptures(screenshots: VisualDuelArtifact["screenshots"]): boolean {
  const captures = screenshots.filter(item => item.pngBase64 !== undefined);
  return captures.length <= 2 && captures.every(({ pngBase64, reference, width, height }) => {
    const bytes = Buffer.from(pngBase64!, "base64");
    if (bytes.length > JUDGE_PNG_MAX_BYTES || bytes.toString("base64") !== pngBase64) return false;
    const png = canonicalDuelPng(bytes, width, height);
    return png !== undefined && png.equals(bytes)
      && reference === "sha256:" + createHash("sha256").update(png).digest("hex");
  });
}

function artifactJson(kind: TrackKind, value: unknown, scrub: (text: string) => string): string | undefined {
  if (kind === "visual") {
    const artifact = visualDuelArtifactSchema.safeParse(value);
    if (!artifact.success) return undefined;
    const { screenshots, assertions } = artifact.data;
    if (!hasCanonicalCaptures(screenshots)) return undefined;
    return json({ screenshots, assertions: assertions.map((item, i) => ({ ...item, id: "assertion-" + (i + 1) })) });
  }
  if (kind === "plan") {
    const artifact = planDuelArtifactSchema.safeParse(value);
    if (!artifact.success || artifact.data.tasks.some(task => task.paths.some(path => scrub(path) !== path))) return undefined;
    return json({ tasks: artifact.data.tasks.map(task => ({ ...task, title: scrub(task.title), instructions: scrub(task.instructions) })) });
  }
  const artifact = reviewDuelArtifactSchema.safeParse(value);
  if (!artifact.success || artifact.data.findings.some(finding => scrub(finding.path) !== finding.path)) return undefined;
  return json({ findings: artifact.data.findings.map((finding, i) => ({ ...finding, id: "finding-" + (i + 1), summary: scrub(finding.summary) })) });
}

function packageWithinLimit(files: Record<string, Buffer | string>): boolean {
  return Object.values(files).reduce((total, content) => total + Buffer.byteLength(content), 0) <= JUDGE_PACKAGE_MAX_BYTES;
}

function json(value: object): string {
  return JSON.stringify(value, null, 2);
}

function isTrackInput(input: PatchPackageInput | TrackPackageInput<TrackKind>): input is TrackPackageInput<TrackKind> {
  return input.kind === "visual" || input.kind === "plan" || input.kind === "review";
}

export function judgePackage(input: PatchPackageInput): JudgePackageFiles | undefined;
export function judgePackage<K extends TrackKind>(input: TrackPackageInput<K>): TrackFiles<K> | undefined;
export function judgePackage(input: PatchPackageInput | TrackPackageInput<TrackKind>): PackageFiles | undefined {
  if (!input?.task || !input.a?.gate || !input.b?.gate) return undefined;
  const { title, instructions, paths, acceptance } = input.task;
  const parsed = taskSchema.safeParse({ title, instructions, paths, acceptance });
  if (!parsed.success) return undefined;
  const kind = input.kind === undefined ? "patch" : input.kind;
  if (!duelKindSchema.safeParse(kind).success) return undefined;
  let identities = input.identities;
  if (kind !== "patch") {
    const contestants = trackIdentitiesSchema.safeParse(identities);
    if (!contestants.success) return undefined;
    identities = contestants.data;
  }
  const scrub = scrubber(identities, kind !== "patch");
  const task = blindTask(parsed.data, scrub, kind);
  if (task === undefined) return undefined;
  const { a, b } = input;
  const gate = kind === "patch" ? GATE_PAIRS.patch.safeParse({
    A: { scope: a.gate.scope, checks: a.gate.checks },
    B: { scope: b.gate.scope, checks: b.gate.checks },
  }) : (kind === "plan" ? GATE_PAIRS.plan : GATE_PAIRS.patch).safeParse({ A: a.gate, B: b.gate });
  if (!gate.success) return undefined;
  const shared = { "task.json": json(task), "gate.json": json(gate.data) };

  if (!isTrackInput(input)) {
    if (!Buffer.isBuffer(input.a.patch) || !Buffer.isBuffer(input.b.patch)) return undefined;
    const files = { "A.patch": input.a.patch, "B.patch": input.b.patch, ...shared };
    if (!packageWithinLimit(files)) return undefined;
    if (input.identities?.length && [input.a.patch, input.b.patch].some(bytes => {
      const text = bytes.toString("utf8");
      return scrub(text) !== text;
    })) return undefined;
    return files;
  }
  const [left, right] = PACKAGE_NAMES[input.kind];
  const leftJson = artifactJson(input.kind, input.a.artifact, scrub);
  const rightJson = artifactJson(input.kind, input.b.artifact, scrub);
  if (leftJson === undefined || rightJson === undefined) return undefined;
  const files = { [left]: leftJson, [right]: rightJson, ...shared } as TrackFiles<TrackKind>;
  if (!packageWithinLimit(files)) return undefined;
  blindPackages.add(Object.freeze(files));
  return files;
}

const writeJudgePackageScript = `
const fs = require("node:fs");
const path = require("node:path");
const metadata = path.join(process.cwd(), ".git");
const nonce = process.argv[1];
const fileSets = ${JSON.stringify(Object.values(PACKAGE_NAMES))};
const maxBytes = ${JUDGE_PACKAGE_MAX_BYTES};
const maxInput = Math.ceil(maxBytes * 4 / 3) + 1024;
const chunks = [];
const fds = [];
let directoryFd;
let inputBytes = 0;
function fail() { throw new Error("unsafe package destination"); }
process.stdin.on("data", chunk => {
  inputBytes += chunk.length;
  if (inputBytes <= maxInput) chunks.push(chunk);
});
process.stdin.on("end", () => {
  try {
    const noFollow = fs.constants.O_NOFOLLOW;
    if (!noFollow || inputBytes > maxInput) fail();
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") fail();
    const names = Object.keys(parsed);
    const allowed = fileSets.find(set => set.length === names.length && set.every(name => names.includes(name)));
    if (!allowed) fail();
    let total = 0;
    const contents = allowed.map(name => {
      if (typeof parsed[name] !== "string") fail();
      const content = Buffer.from(parsed[name], "base64");
      total += content.length;
      if (total > maxBytes || content.toString("base64") !== parsed[name]) fail();
      return content;
    });
    const metadataInfo = fs.lstatSync(metadata);
    if (!metadataInfo.isDirectory() || metadataInfo.isSymbolicLink() || fs.realpathSync(metadata) !== metadata) fail();
    const directory = path.join(metadata, ${JSON.stringify(JUDGE_PACKAGE_DIR)});
    fs.mkdirSync(directory, { mode: 0o700 });
    const directoryInfo = fs.lstatSync(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || fs.realpathSync(directory) !== directory) fail();
    directoryFd = fs.openSync(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow);
    const opened = fs.fstatSync(directoryFd);
    if (opened.dev !== directoryInfo.dev || opened.ino !== directoryInfo.ino) fail();
    fs.fchmodSync(directoryFd, 0o700);
    for (const [index, name] of allowed.entries()) {
      const fd = fs.openSync(path.join(directory, name), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
      fds.push(fd);
      fs.writeFileSync(fd, contents[index]);
      fs.fchmodSync(fd, 0o400);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fds.pop();
    }
    fs.fsyncSync(directoryFd);
    fs.closeSync(directoryFd);
    directoryFd = undefined;
    process.stdout.write("INFINITE_JUDGE_PACKAGE_WRITTEN:" + nonce);
  } catch {
    for (const fd of fds) { try { fs.closeSync(fd); } catch {} }
    try { if (directoryFd !== undefined) fs.closeSync(directoryFd); } catch {}
    process.stderr.write("The host refused an unsafe Git metadata package write.\\n");
    process.exitCode = 1;
  }
});
`;

function invalidWorkspace(message: string) {
  return new TeamError(409, "invalid-workspace", message);
}

function packageWriteFailed() {
  return new TeamError(409, "judge-package-write-failed", "The judge package could not be stored safely in Git metadata; do not launch this judge.");
}

function encodePackage(files: PackageFiles): string {
  if (!files || typeof files !== "object") throw packageWriteFailed();
  const names = Reflect.ownKeys(files);
  const kind = duelKindSchema.options.find(kind => {
    const allowed = PACKAGE_NAMES[kind];
    return allowed.length === names.length && allowed.every(name => names.includes(name));
  });
  if (kind === undefined || (kind !== "patch" && !blindPackages.has(files))) throw packageWriteFailed();
  const payload: Record<string, string | Buffer> = {};
  for (const name of PACKAGE_NAMES[kind]) {
    const content: unknown = Object.getOwnPropertyDescriptor(files, name)?.value;
    if (name.endsWith(".patch")) {
      if (!Buffer.isBuffer(content)) throw packageWriteFailed();
    } else if (typeof content !== "string") throw packageWriteFailed();
    payload[name] = content;
  }
  if (!packageWithinLimit(payload)) throw packageWriteFailed();
  if (kind === "patch") {
    try {
      taskSchema.parse(JSON.parse(payload["task.json"] as string));
      GATE_PAIRS.patch.parse(JSON.parse(payload["gate.json"] as string));
    } catch {
      throw packageWriteFailed();
    }
  }
  return JSON.stringify(Object.fromEntries(Object.entries(payload).map(([name, content]) => [name, Buffer.from(content).toString("base64")])));
}

export async function writeJudgePackage(cwd: string, files: PackageFiles, prefix: TeamCommand | undefined, signal?: AbortSignal): Promise<void> {
  const encoded = encodePackage(files);
  let info: ReturnType<typeof lstatSync>;
  let canonical: string;
  try {
    info = lstatSync(cwd);
    canonical = realpathSync(cwd);
  } catch { throw invalidWorkspace("The judge workspace must be an accessible real Git repository."); }
  if (!info.isDirectory() || info.isSymbolicLink() || canonical !== resolve(cwd))
    throw invalidWorkspace("The judge workspace must be a real directory without a symlink path.");
  const top = await teamCommand({ command: "git", args: teamGitArgs(canonical, ["rev-parse", "--show-toplevel"]) }, canonical, signal, 30000, prefix);
  if (top.exitCode !== 0 || top.interrupted || top.truncated || top.stdout.trim() !== canonical)
    throw invalidWorkspace("The judge workspace must be a Git repository root.");
  const nonce = randomUUID();
  const result = await teamCommand({ command: process.execPath, args: ["-e", writeJudgePackageScript, nonce] }, canonical, signal, 30000, prefix, encoded);
  if (result.exitCode !== 0 || result.interrupted || result.truncated || !result.stdout.includes(`INFINITE_JUDGE_PACKAGE_WRITTEN:${nonce}`))
    throw packageWriteFailed();
}
