import type { ChildProcess } from "node:child_process";
import {
  BLOB_MAX_BYTES,
  BLOB_READ_MS,
  BLOB_RELEASE_MS,
  PIN_MAX_BYTES,
  parsePinEntry,
  readGitStream,
  stopGroup,
  type GitStreamRead,
} from "./git-stream.js";
import type { EvidenceTx, RunEvent } from "./evidence/types.js";
import { parseCitation, quotePresent, type OutsideCitation, type RepositoryCitation } from "./objective-citations.js";
import { COMMIT_ID } from "./outcome-hold.js";
import type { Level } from "./outcome-rules.js";
import { readOutcome, readSummary, runOutcomes, type OutcomeRow, type RunSummaryRow } from "./outcome-store.js";
import type { ReadResult } from "./read-request.js";
import { readStepTaskId } from "./team-read-pool.js";
import { FINDING_REF_RE, MAX_TASK_FINDING_USES, type TeamCommand, type TeamRun } from "./team-types.js";
import { CommandStopUnconfirmed, teamGitArgs } from "./team-workspace.js";

export const MAX_FINDING_CITATIONS = 32;
const MAX_STORED_CITATIONS = 1000;
const MAX_QUOTES_PER_CITATION = 16;
const MAX_STALLED_GIT_READS = 4;
const EVIDENCE_REF_RE = /^evidence:([1-9]\d{0,3})$/;
const COLON_LINES_RE = /^([^@#:\s]+):(\d+)(?:-(\d+))?(?:@([0-9a-f]{40}|[0-9a-f]{64}))?$/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const BLOB_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OUTCOME_ID_REF_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUOTED_SPAN_RE = /"([^"]+)"|\u201c([^\u201d]+)\u201d/g;
const MAX_CITATION_VERIFY_MS = 15_000;
const MAX_USED_BY_TASKS = 32;
const GOAL_USED_WINDOW_CYCLES = 1;
let stalledGitReads = 0;

export type FindingCitationSummary = {
  cited: Level;
  citations: number;
  checked: number;
  failed: number;
};

export type FindingMeasure = FindingCitationSummary & {
  used: Level;
  usedByTasks?: string[];
  windowClosedAt?: string;
};

export type FindingPayload = {
  finding?: FindingMeasure;
  usedFindings?: string[];
};

export type FindingCitationInput = {
  source: string;
  quotes?: readonly string[];
  quotesOverflow?: boolean;
};

export type ParsedFindingCitation =
  | RepositoryCitation
  | OutsideCitation
  | { kind: "evidence"; index: number };

export type FindingOutputInput =
  | { kind: "findings"; evidence: readonly { source: string; observation: string }[] }
  | ReadResult;

type TreeInspection =
  | { state: "regular"; blob: string }
  | { state: "missing" }
  | { state: "not-regular" }
  | { state: "unreadable" };

type CommitState = "ok" | "missing" | "unreadable";
type BlobAvailability = "ok" | "unchecked";
type BlobTextRead = { state: "text"; text: string; lines: number } | { state: "unchecked" };
type SaveRow = (tx: EvidenceTx, row: OutcomeRow) => void;

export function parseFindingCitation(raw: string): ParsedFindingCitation | undefined {
  const text = raw.trim();
  if (text === "") return undefined;
  const evidence = EVIDENCE_REF_RE.exec(text);
  if (evidence) return { kind: "evidence", index: Number(evidence[1]) };
  if (!URL_SCHEME_RE.test(text)) {
    const colon = COLON_LINES_RE.exec(text);
    if (colon) {
      const [, path, fromText, toText, commit] = colon;
      const normalized = `${path}#L${fromText}${toText === undefined ? "" : `-L${toText}`}${commit === undefined ? "" : `@${commit}`}`;
      return parseCitation(normalized);
    }
  }
  return parseCitation(text);
}

export function extractQuotedSpans(text: string): { quotes: string[]; overflow: boolean } {
  const quotes: string[] = [];
  const seen = new Set<string>();
  let overflow = false;
  for (const match of text.matchAll(QUOTED_SPAN_RE)) {
    const raw = (match[1] ?? match[2] ?? "").trim();
    const folded = raw.replace(/\s+/g, " ");
    if (folded.length === 0 || seen.has(folded)) continue;
    if (quotes.length >= MAX_QUOTES_PER_CITATION) {
      overflow = true;
      break;
    }
    seen.add(folded);
    quotes.push(raw);
  }
  return { quotes, overflow };
}

export function extractFindingCitations(input: FindingOutputInput): FindingCitationInput[] {
  const fromEvidence = (items: readonly { source: string; observation: string }[]): FindingCitationInput[] =>
    items.map(item => {
      const { quotes, overflow } = extractQuotedSpans(item.observation);
      return {
        source: item.source,
        ...(quotes.length ? { quotes } : {}),
        ...(overflow ? { quotesOverflow: true } : {}),
      };
    });
  if (input.kind === "findings") return fromEvidence(input.evidence);
  if (input.output === "findings" || input.output === "verdict") return fromEvidence(input.evidence);
  if (input.output === "list") return input.items.map(item => ({ source: item.source }));
  return input.items.map(item => ({ source: item.path }));
}

export function summarizeCitationChecks(citations: number, checked: number, failed: number): FindingCitationSummary | undefined {
  if (citations <= 0) return undefined;
  const cited: Level = failed > 0 ? 0 : checked === citations ? 1 : null;
  return { cited, citations, checked, failed };
}

export function findingCitationsOf(value: unknown): FindingCitationSummary | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source: Record<string, unknown> = { ...value };
  const citations = source.citations;
  const checked = source.checked;
  const failed = source.failed;
  const cited = source.cited;
  if (typeof citations !== "number" || !Number.isInteger(citations) || citations < 1 || citations > MAX_STORED_CITATIONS) return undefined;
  if (typeof checked !== "number" || !Number.isInteger(checked) || checked < 0 || checked > citations) return undefined;
  if (typeof failed !== "number" || !Number.isInteger(failed) || failed < 0 || failed > checked) return undefined;
  const expected: Level = failed > 0 ? 0 : checked === citations ? 1 : null;
  if (cited !== expected) return undefined;
  return { cited: expected, citations, checked, failed };
}

function countLines(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  let lines = 0;
  for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) lines += 1;
  if (bytes[bytes.length - 1] !== 0x0a) lines += 1;
  return lines;
}

function decodeStrictText(bytes: Buffer): string | undefined {
  if (bytes.includes(0x00)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function runGitStream(
  cwd: string,
  gitArgs: string[],
  prefix: TeamCommand | undefined,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
  missingRefs?: readonly string[],
): Promise<GitStreamRead> {
  if (signal.aborted || timeoutMs <= 0 || stalledGitReads >= MAX_STALLED_GIT_READS) return Promise.resolve({ state: "failed" });
  let args: string[];
  try {
    args = teamGitArgs(cwd, gitArgs);
  } catch {
    return Promise.resolve({ state: "failed" });
  }
  const countedStop = (child: ChildProcess) => {
    const ended = stopGroup(child);
    if (!ended) {
      stalledGitReads += 1;
      child.once("close", () => { stalledGitReads = Math.max(0, stalledGitReads - 1); });
    }
    return ended;
  };
  return new Promise((resolveRead, reject) => {
    readGitStream({
      cwd,
      args,
      prefix,
      maxBytes,
      timeoutMs: Math.min(timeoutMs, BLOB_READ_MS),
      signal,
      stop: countedStop,
      releaseMs: BLOB_RELEASE_MS,
      env: { GIT_NO_LAZY_FETCH: "1" },
      ...(missingRefs === undefined ? {} : { missingRefs }),
      decided: (read, stopped) => {
        if (stopped) resolveRead(read);
        else reject(new CommandStopUnconfirmed(""));
      },
    }).then(resolveRead, reject);
  });
}

async function verifyCommitObject(
  cwd: string,
  commit: string,
  prefix: TeamCommand | undefined,
  deadline: number,
  signal: AbortSignal,
  commits: Map<string, CommitState>,
): Promise<CommitState> {
  const known = commits.get(commit);
  if (known !== undefined) return known;
  const check = await runGitStream(cwd, ["rev-list", "--max-count=1", commit, "--"], prefix, PIN_MAX_BYTES, deadline - Date.now(), signal, [commit]);
  const state: CommitState = check.state === "read"
    ? (check.bytes.toString("ascii").trim().toLowerCase() === commit.toLowerCase() ? "ok" : "missing")
    : check.state === "missing" || check.state === "empty"
      ? "missing"
      : "unreadable";
  commits.set(commit, state);
  return state;
}

async function inspectTreeEntry(
  cwd: string,
  commit: string,
  path: string,
  explicitCommit: boolean,
  prefix: TeamCommand | undefined,
  deadline: number,
  signal: AbortSignal,
  commits: Map<string, CommitState>,
): Promise<TreeInspection> {
  if (!COMMIT_ID.test(commit)) return { state: "unreadable" };
  if (explicitCommit) {
    const state = await verifyCommitObject(cwd, commit, prefix, deadline, signal, commits);
    if (state === "missing") return { state: "missing" };
    if (state === "unreadable") return { state: "unreadable" };
  } else {
    const known = commits.get(commit);
    if (known === "missing") return { state: "missing" };
    if (known === "unreadable") return { state: "unreadable" };
  }
  const read = await runGitStream(cwd, ["ls-tree", "-z", "--full-tree", commit, "--", path], prefix, PIN_MAX_BYTES, deadline - Date.now(), signal, [commit]);
  if (read.state === "empty" || read.state === "missing") return { state: "missing" };
  if (read.state === "read") {
    if (!explicitCommit) commits.set(commit, "ok");
    const parsed = parsePinEntry(read.bytes, commit, path);
    if (parsed.state === "regular") return { state: "regular", blob: parsed.blob };
    return { state: parsed.state };
  }
  if (read.state === "failed" && !explicitCommit) {
    const state = await verifyCommitObject(cwd, commit, prefix, deadline, signal, commits);
    if (state === "missing") return { state: "missing" };
  }
  return { state: "unreadable" };
}

async function checkBlobAvailable(
  cwd: string,
  blobOid: string,
  prefix: TeamCommand | undefined,
  deadline: number,
  signal: AbortSignal,
  cache: Map<string, BlobAvailability>,
): Promise<BlobAvailability> {
  const known = cache.get(blobOid);
  if (known !== undefined) return known;
  if (!BLOB_OID_RE.test(blobOid)) {
    cache.set(blobOid, "unchecked");
    return "unchecked";
  }
  const read = await runGitStream(cwd, ["cat-file", "-s", blobOid], prefix, PIN_MAX_BYTES, deadline - Date.now(), signal);
  const state: BlobAvailability = read.state === "read" && /^\d+$/.test(read.bytes.toString("ascii").trim()) ? "ok" : "unchecked";
  cache.set(blobOid, state);
  return state;
}

async function readBlobText(
  cwd: string,
  blobOid: string,
  prefix: TeamCommand | undefined,
  deadline: number,
  signal: AbortSignal,
  cache: Map<string, BlobTextRead>,
): Promise<BlobTextRead> {
  const known = cache.get(blobOid);
  if (known !== undefined) return known;
  if (!BLOB_OID_RE.test(blobOid)) {
    cache.set(blobOid, { state: "unchecked" });
    return { state: "unchecked" };
  }
  const read = await runGitStream(cwd, ["cat-file", "blob", blobOid], prefix, BLOB_MAX_BYTES, deadline - Date.now(), signal);
  if (read.state === "empty") {
    const empty: BlobTextRead = { state: "text", text: "", lines: 0 };
    cache.set(blobOid, empty);
    return empty;
  }
  if (read.state !== "read") {
    cache.set(blobOid, { state: "unchecked" });
    return { state: "unchecked" };
  }
  const text = decodeStrictText(read.bytes);
  if (text === undefined) {
    cache.set(blobOid, { state: "unchecked" });
    return { state: "unchecked" };
  }
  const result: BlobTextRead = { state: "text", text, lines: countLines(read.bytes) };
  cache.set(blobOid, result);
  return result;
}

export async function verifyFindingCitations(options: {
  cwd: string;
  baseCommit: string;
  sources: readonly (string | FindingCitationInput)[];
  ownerEvidence?: readonly string[];
  prefix?: TeamCommand;
  signal: AbortSignal;
}): Promise<FindingCitationSummary | undefined> {
  const total = options.sources.length;
  if (total === 0) return undefined;
  const deadline = Date.now() + MAX_CITATION_VERIFY_MS;
  const commits = new Map<string, CommitState>();
  const entries = new Map<string, TreeInspection>();
  const blobAvailable = new Map<string, BlobAvailability>();
  const blobTexts = new Map<string, BlobTextRead>();
  let checked = 0;
  let failed = 0;

  for (const item of options.sources.slice(0, MAX_FINDING_CITATIONS)) {
    const raw = typeof item === "string" ? item : item.source;
    const quotes = typeof item === "string" ? [] : (item.quotes ?? []);
    const quotesOverflow = typeof item !== "string" && item.quotesOverflow === true;
    const parsed = parseFindingCitation(raw);
    if (parsed === undefined) {
      checked += 1;
      failed += 1;
      continue;
    }
    if (parsed.kind === "outside") continue;
    if (parsed.kind === "evidence") {
      if (options.ownerEvidence === undefined) continue;
      const evidenceText = options.ownerEvidence[parsed.index - 1];
      if (evidenceText === undefined || quotes.some(quote => !quotePresent(evidenceText, quote))) {
        checked += 1;
        failed += 1;
        continue;
      }
      if (!quotesOverflow) checked += 1;
      continue;
    }
    const explicitCommit = parsed.commit !== undefined;
    const commit = parsed.commit ?? options.baseCommit;
    const key = `${explicitCommit ? "e" : "b"}:${commit}:${parsed.path}`;
    let entry = entries.get(key);
    if (entry === undefined) {
      entry = await inspectTreeEntry(options.cwd, commit, parsed.path, explicitCommit, options.prefix, deadline, options.signal, commits);
      entries.set(key, entry);
    }
    if (entry.state === "unreadable") continue;
    if (entry.state !== "regular") {
      checked += 1;
      failed += 1;
      continue;
    }
    if (parsed.lines === undefined && quotes.length === 0 && !quotesOverflow) {
      const available = await checkBlobAvailable(options.cwd, entry.blob, options.prefix, deadline, options.signal, blobAvailable);
      if (available !== "ok") continue;
      checked += 1;
      continue;
    }
    const blobText = await readBlobText(options.cwd, entry.blob, options.prefix, deadline, options.signal, blobTexts);
    if (blobText.state !== "text") continue;
    if (parsed.lines !== undefined && (parsed.lines.from < 1 || parsed.lines.to > blobText.lines)) {
      checked += 1;
      failed += 1;
      continue;
    }
    if (quotes.length > 0 && quotes.some(quote => !quotePresent(blobText.text, quote, parsed.lines))) {
      checked += 1;
      failed += 1;
      continue;
    }
    if (!quotesOverflow) checked += 1;
  }

  return summarizeCitationChecks(total, checked, failed);
}

export function parseTaskUses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !FINDING_REF_RE.test(item) || seen.has(item)) continue;
    seen.add(item);
    refs.push(item);
    if (refs.length === MAX_TASK_FINDING_USES) break;
  }
  return refs;
}

function completedLocalScoutMembers(run: TeamRun): Set<string> {
  const members = new Set<string>();
  for (const scout of run.discovery?.tasks ?? []) {
    if (scout.status === "complete" && scout.memberId) members.add(scout.memberId);
  }
  const requests = run.reads?.requests ?? [];
  for (const request of requests) {
    for (const phase of request.phases) {
      for (const step of phase.steps) {
        if (step.join) continue;
        if (step.status !== "complete" && step.status !== "partial") continue;
        const memberId = step.memberIds.at(-1);
        if (memberId) members.add(memberId);
      }
    }
  }
  return members;
}

function resolveReadStepMember(run: TeamRun, ref: string): string | undefined {
  const requests = run.reads?.requests ?? [];
  const groups = [
    requests.filter(request => request.revision === run.revision),
    requests.filter(request => request.revision !== run.revision),
  ];
  const targetMemberOf = (step: { join?: { requestId: string; stepId: string }; status: string; memberIds: string[] }) => {
    const target = step.join
      ? requests.find(candidate => candidate.id === step.join!.requestId)?.phases.flatMap(item => item.steps).find(item => item.id === step.join!.stepId)
      : step;
    if (!target || (target.status !== "complete" && target.status !== "partial")) return undefined;
    return target.memberIds.at(-1);
  };
  for (const group of groups) {
    for (const request of group) {
      for (const phase of request.phases) {
        for (const step of phase.steps) {
          if (readStepTaskId(request.id, step.id) === ref || `${request.id}:${step.id}` === ref) {
            const memberId = targetMemberOf(step);
            if (memberId !== undefined) return memberId;
          }
        }
      }
    }
    const direct = new Set<string>();
    const nested = new Set<string>();
    for (const request of group) {
      for (const phase of request.phases) {
        for (const step of phase.steps) {
          if (step.id !== ref) continue;
          const memberId = targetMemberOf(step);
          if (memberId !== undefined) (request.depth === 1 ? direct : nested).add(memberId);
        }
      }
    }
    const bareMatches = direct.size ? direct : nested;
    if (bareMatches.size === 1) return bareMatches.values().next().value;
    if (bareMatches.size > 1) return undefined;
  }
  return undefined;
}

export function resolveTaskFindingRefs(run: TeamRun, uses: readonly string[] | undefined): string[] {
  return resolveTaskFindings(run, uses).refs;
}

export function resolveTaskFindings(run: TeamRun, uses: readonly string[] | undefined) {
  const refs = new Set<string>();
  if (!uses?.length) return { refs: [], unresolved: false };
  const completedMembers = completedLocalScoutMembers(run);
  const runPrefix = `${run.id}:`;
  const resolveRef = (raw: string) => {
    if (!FINDING_REF_RE.test(raw)) return;
    if (completedMembers.has(raw)) return runPrefix + raw;
    if (raw.startsWith(runPrefix) && completedMembers.has(raw.slice(runPrefix.length))) return raw;
    const discovery = run.discovery?.tasks.find(scout => scout.id === raw && scout.status === "complete" && scout.memberId !== undefined);
    if (discovery?.memberId) return runPrefix + discovery.memberId;
    const readMember = resolveReadStepMember(run, raw);
    if (readMember !== undefined) return runPrefix + readMember;
    if (run.goal !== undefined && OUTCOME_ID_REF_RE.test(raw) && !raw.startsWith(runPrefix)) return raw;
  };
  let unresolved = false;
  for (const raw of uses) {
    const ref = resolveRef(raw);
    if (ref === undefined) unresolved = true;
    else if (refs.size < MAX_TASK_FINDING_USES) refs.add(ref);
  }
  return { refs: [...refs], unresolved };
}

function blankFinding(): FindingMeasure {
  return { cited: null, citations: 0, checked: 0, failed: 0, used: null };
}

function addUsedByTask(existing: readonly string[] | undefined, taskLabel: string): string[] {
  const next = new Set(existing ?? []);
  if (next.size < MAX_USED_BY_TASKS || next.has(taskLabel)) next.add(taskLabel);
  return [...next].sort();
}

export function taskUsesFor(
  taskId: string,
  revision: number,
  memberId: string,
  planned: readonly RunEvent[],
  integrated: readonly RunEvent[],
): string[] {
  const refs = new Set<string>();
  let latestPlanned: RunEvent | undefined;
  for (const event of planned) {
    if (event.taskId === taskId && event.revision === revision) latestPlanned = event;
  }
  for (const ref of parseTaskUses(latestPlanned?.data.uses)) refs.add(ref);
  let latestIntegrated: RunEvent | undefined;
  for (const event of integrated) {
    if (event.memberId === memberId && event.taskId === taskId && event.revision === revision) latestIntegrated = event;
  }
  for (const ref of parseTaskUses(latestIntegrated?.data.uses)) refs.add(ref);
  return [...refs];
}

function usedFindingsOf(row: OutcomeRow, planned?: readonly RunEvent[], integrated?: readonly RunEvent[]): string[] {
  const stored = row.payload.usedFindings;
  if (stored !== undefined && stored.length > 0) return stored;
  if (planned === undefined || integrated === undefined) return [];
  return taskUsesFor(row.payload.taskId, row.revision, row.memberId, planned, integrated);
}

function crossRunScoutAllowed(scout: OutcomeRow, summary: RunSummaryRow | undefined): boolean {
  const currentGoal = summary?.payload.goal;
  const scoutGoal = scout.payload.goal;
  if (currentGoal === undefined || scoutGoal === undefined || currentGoal.id !== scoutGoal.id) return false;
  const delta = currentGoal.cycle - scoutGoal.cycle;
  return delta >= 0 && delta <= GOAL_USED_WINDOW_CYCLES;
}

function windowCloseAtForScout(tx: EvidenceTx, scout: OutcomeRow): string | undefined {
  if (scout.role !== "scout" || scout.disposition !== "completed" || scout.source === "legacy" || scout.source === "replay") return undefined;
  const goal = scout.payload.goal;
  if (goal === undefined) {
    const summary = readSummary(tx, scout.runId);
    return summary !== undefined && summary.source !== "replay" && summary.settledAt !== null ? summary.settledAt : undefined;
  }
  const goalRef = tx.index("goal", goal.id);
  const candidates = tx.all<{ run_id: string }>(
    "SELECT run_id FROM run_summaries WHERE goal_ref=? AND source='production' AND settled_at IS NOT NULL ORDER BY settled_at ASC, run_id ASC",
    goalRef,
  );
  for (const { run_id: otherRunId } of candidates) {
    const other = readSummary(tx, otherRunId);
    if (!other || other.settledAt === null || other.payload.goal?.id !== goal.id) continue;
    if (other.payload.goal.cycle - goal.cycle >= GOAL_USED_WINDOW_CYCLES) return other.settledAt;
  }
  return undefined;
}

function matchScoutRows(
  tx: EvidenceTx,
  runId: string,
  summary: RunSummaryRow | undefined,
  implRevision: number,
  refs: readonly string[],
  localScouts: readonly OutcomeRow[],
): OutcomeRow[] {
  const matched = new Map<string, OutcomeRow>();
  const consider = (row: OutcomeRow | undefined) => {
    if (!row || row.role !== "scout" || row.disposition !== "completed" || row.source === "legacy" || row.source === "replay") return;
    if (row.runId !== runId && !crossRunScoutAllowed(row, summary)) return;
    matched.set(row.outcomeId, row);
  };
  for (const ref of refs) {
    if (ref.includes(":")) {
      consider(readOutcome(tx, ref));
      continue;
    }
    const byMember = localScouts.find(row => row.memberId === ref);
    if (byMember) {
      consider(byMember);
      continue;
    }
    for (const row of localScouts) {
      if (row.payload.taskId === ref && implRevision >= row.revision) consider(row);
    }
  }
  return [...matched.values()];
}

function rowMatchesRef(row: OutcomeRow, ref: string, implRevision: number): boolean {
  return ref === row.outcomeId || ref === row.memberId || (implRevision >= row.revision && ref === row.payload.taskId);
}

function markScoutUsed(row: OutcomeRow, taskLabel: string): boolean {
  const base = row.payload.finding ?? blankFinding();
  const nextTasks = addUsedByTask(base.usedByTasks, taskLabel);
  const unchanged = base.used === 1
    && base.windowClosedAt === undefined
    && base.usedByTasks?.length === nextTasks.length
    && base.usedByTasks.every((item, index) => item === nextTasks[index]);
  if (unchanged) return false;
  const { windowClosedAt: _closed, ...kept } = base;
  row.payload.finding = { ...kept, used: 1, usedByTasks: nextTasks };
  return true;
}

function survivingAcceptedTasksForScout(tx: EvidenceTx, scout: OutcomeRow): { hasAny: boolean; labels: string[] } {
  const labels = new Set<string>();
  const record = (label: string) => { labels.add(label); };
  for (const other of runOutcomes(tx, scout.runId)) {
    if (other.role !== "implementer" || other.accepted !== 1 || other.flags.includes("same-model-review")) continue;
    const uses = other.payload.usedFindings ?? [];
    if (uses.some(ref => rowMatchesRef(scout, ref, other.revision))) record(other.payload.taskId);
  }
  const goal = scout.payload.goal;
  if (goal !== undefined) {
    const goalRef = tx.index("goal", goal.id);
    const implIds = tx.all<{ outcome_id: string }>(
      "SELECT outcome_id FROM outcomes WHERE goal_ref=? AND role='implementer' AND accepted=1 AND source='production' ORDER BY outcome_id",
      goalRef,
    );
    for (const { outcome_id: id } of implIds) {
      const other = readOutcome(tx, id);
      if (!other || other.runId === scout.runId || other.flags.includes("same-model-review")) continue;
      const otherGoal = other.payload.goal;
      if (!otherGoal || otherGoal.id !== goal.id) continue;
      const delta = otherGoal.cycle - goal.cycle;
      if (delta < 0 || delta > GOAL_USED_WINDOW_CYCLES) continue;
      if ((other.payload.usedFindings ?? []).includes(scout.outcomeId)) record(`${other.runId}:${other.payload.taskId}`);
    }
  }
  const sorted = [...labels].sort();
  return { hasAny: sorted.length > 0, labels: sorted.slice(0, MAX_USED_BY_TASKS) };
}

function unmarkScoutUsed(tx: EvidenceTx, row: OutcomeRow): boolean {
  const base = row.payload.finding;
  if (!base || base.used !== 1) return false;
  const surviving = survivingAcceptedTasksForScout(tx, row);
  if (surviving.hasAny) {
    const unchanged = base.windowClosedAt === undefined
      && base.usedByTasks?.length === surviving.labels.length
      && base.usedByTasks.every((item, index) => item === surviving.labels[index]);
    if (unchanged) return false;
    const { windowClosedAt: _closed, ...kept } = base;
    row.payload.finding = { ...kept, used: 1, usedByTasks: surviving.labels };
    return true;
  }
  const { usedByTasks: _removed, windowClosedAt: _closed, ...kept } = base;
  const closedAt = windowCloseAtForScout(tx, row);
  row.payload.finding = closedAt === undefined
    ? { ...kept, used: null }
    : { ...kept, used: 0, windowClosedAt: closedAt };
  return true;
}

export function applyScoutCompletedFinding(
  tx: EvidenceTx,
  row: OutcomeRow,
  summary: RunSummaryRow | undefined,
  event: RunEvent,
  planned: readonly RunEvent[],
  integrated: readonly RunEvent[],
): void {
  const citations = findingCitationsOf(event.data.finding);
  if (citations !== undefined) {
    const existing = row.payload.finding;
    row.payload.finding = {
      ...citations,
      used: existing?.used ?? null,
      ...(existing?.usedByTasks === undefined ? {} : { usedByTasks: existing.usedByTasks }),
      ...(existing?.windowClosedAt === undefined ? {} : { windowClosedAt: existing.windowClosedAt }),
    };
  }
  if (row.source !== "production" || row.disposition !== "completed" || summary?.source === "replay") return;
  for (const other of runOutcomes(tx, event.runId)) {
    if (other.role !== "implementer" || other.accepted !== 1 || other.flags.includes("same-model-review")) continue;
    const uses = usedFindingsOf(other, planned, integrated);
    if (uses.some(ref => rowMatchesRef(row, ref, other.revision))) markScoutUsed(row, other.payload.taskId);
  }
  const goal = row.payload.goal;
  if (goal !== undefined) {
    const goalRef = tx.index("goal", goal.id);
    const implIds = tx.all<{ outcome_id: string }>(
      "SELECT outcome_id FROM outcomes WHERE goal_ref=? AND role='implementer' AND accepted=1 AND source='production' ORDER BY outcome_id",
      goalRef,
    );
    for (const { outcome_id: id } of implIds) {
      const other = readOutcome(tx, id);
      if (!other || other.runId === event.runId || other.flags.includes("same-model-review")) continue;
      const otherGoal = other.payload.goal;
      if (!otherGoal || otherGoal.id !== goal.id) continue;
      const delta = otherGoal.cycle - goal.cycle;
      if (delta < 0 || delta > GOAL_USED_WINDOW_CYCLES) continue;
      if ((other.payload.usedFindings ?? []).includes(row.outcomeId)) {
        markScoutUsed(row, `${other.runId}:${other.payload.taskId}`);
      }
    }
  }
  if (row.payload.finding?.used !== 1 && row.payload.finding?.windowClosedAt === undefined) {
    const closedAt = windowCloseAtForScout(tx, row);
    if (closedAt !== undefined) {
      row.payload.finding = { ...(row.payload.finding ?? blankFinding()), used: 0, windowClosedAt: closedAt };
    }
  }
}

export function reconcileRunFindingUses(
  tx: EvidenceTx,
  runId: string,
  saveRow: SaveRow,
  planned?: readonly RunEvent[],
  integrated?: readonly RunEvent[],
): void {
  const summary = readSummary(tx, runId);
  if (summary?.source === "replay") return;
  const rows = runOutcomes(tx, runId);
  const localScouts = rows.filter(row => row.role === "scout" && row.disposition === "completed");
  const states = new Map<string, { scout: OutcomeRow; tasks: Map<string, boolean> }>();
  for (const impl of rows) {
    if (impl.role !== "implementer") continue;
    const refs = usedFindingsOf(impl, planned, integrated);
    if (refs.length === 0) continue;
    const countsAsAccepted = impl.accepted === 1 && !impl.flags.includes("same-model-review");
    for (const scout of matchScoutRows(tx, runId, summary, impl.revision, refs, localScouts)) {
      let entry = states.get(scout.outcomeId);
      if (!entry) {
        entry = { scout, tasks: new Map() };
        states.set(scout.outcomeId, entry);
      }
      const taskLabel = scout.runId === runId ? impl.payload.taskId : `${runId}:${impl.payload.taskId}`;
      entry.tasks.set(taskLabel, (entry.tasks.get(taskLabel) ?? false) || countsAsAccepted);
    }
  }
  for (const { scout, tasks } of states.values()) {
    let changed = false;
    for (const [taskLabel, accepted] of tasks) {
      if (accepted ? markScoutUsed(scout, taskLabel) : unmarkScoutUsed(tx, scout)) changed = true;
    }
    if (changed) saveRow(tx, scout);
  }
}

export function closeUnusedFindingWindows(tx: EvidenceTx, summary: RunSummaryRow, at: string, saveRow: SaveRow): void {
  if (summary.source === "replay") return;
  const closeRow = (row: OutcomeRow) => {
    if (row.role !== "scout" || row.disposition !== "completed" || row.source === "legacy" || row.source === "replay") return;
    if (row.payload.finding?.used === 1) return;
    const existingClose = row.payload.finding?.windowClosedAt;
    if (existingClose !== undefined && existingClose <= at) return;
    row.payload.finding = { ...(row.payload.finding ?? blankFinding()), used: 0, windowClosedAt: at };
    saveRow(tx, row);
  };
  const goal = summary.payload.goal;
  if (goal === undefined) {
    for (const row of runOutcomes(tx, summary.runId)) closeRow(row);
    return;
  }
  const goalRef = tx.index("goal", goal.id);
  const candidates = tx.all<{ outcome_id: string }>(
    "SELECT outcome_id FROM outcomes WHERE goal_ref=? AND role='scout' AND disposition='completed' AND source='production' ORDER BY outcome_id",
    goalRef,
  );
  for (const { outcome_id: id } of candidates) {
    const row = readOutcome(tx, id);
    if (!row || row.payload.goal?.id !== goal.id) continue;
    if (goal.cycle - row.payload.goal.cycle >= GOAL_USED_WINDOW_CYCLES) closeRow(row);
  }
}
