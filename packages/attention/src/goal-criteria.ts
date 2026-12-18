export type CriteriaCommand = { command: string; args: string[] };
export type Threshold = { kind: "pass" } | { kind: "count"; min?: number; max?: number } | { kind: "share"; min: number } | { kind: "score"; min: number; of: 5 }
  | { kind: "bound"; atMost?: number; atLeast?: number; unit?: string };
export type RecordCheck = { kind: "command"; command: string } | { kind: "metric"; command: string; name: string }
  | { kind: "receipt"; receipt: string } | { kind: "artifact"; path: string; schema?: string; count?: string }
  | { kind: "citations" | "citation-form"; path: string; entries: string; perEntry: number }
  | { kind: "judgement"; item: string } | { kind: "owner-rating"; subject: string };
export type RecordCriterion = { id: string; origin: "owner" | "derived"; statement: string; check: RecordCheck; producer: "host" | "evaluator" | "owner"; threshold: Threshold;
  pinned?: { path: string; blob: string; mode: string }[]; latest?: { state: "met" | "not-met" | "inconclusive" | "pending-owner"; note?: string; verdictId: string }; state: "active" | "retired" };
export type GoalRecordView = { version: number; latestVersion: number; rebuilt: boolean; record: { schemaVersion: 1 | 2; criteria: RecordCriterion[] } };
export type CheckInput = { kind: "judgement"; item: string } | { kind: "command"; run: CriteriaCommand } | { kind: "artifact"; path: string; count?: string } | { kind: "metric"; run: CriteriaCommand; name: string };
export type CriterionInput = { statement: string; check: CheckInput; threshold: Threshold; pins?: string[] };
export type EditOp = { op: "criterion.edit"; id: string; statement?: string; check?: CheckInput; threshold?: Threshold; pins?: string[] };
export type CorrectionOp = { op: "criterion.add"; criterion: CriterionInput } | EditOp | { op: "criterion.retire"; id: string } | { op: "schema.promote"; to: 2 };
export type Correction = { requestId: string; version: number; ops: CorrectionOp[] };

export type CriterionKind = "judgement" | "command" | "artifact" | "metric";
export type Direction = "at-most" | "at-least" | "between";
export type CriterionDraft = { kind: CriterionKind | "other"; statement: string; rubric: string; check: string; artifactPath: string; artifactCount: string; countMin: string; countMax: string;
  metricName: string; direction: Direction; target: string; low: string; unit: string; pins: string; repin: boolean };
export type CriteriaResult<T> = { value: T; error?: undefined } | { value?: undefined; error: string };

export const CRITERIA_LIMITS = { statementBytes: 1000, pins: 8, pathChars: 300, creationCriteria: 7, activeCriteria: 8, totalCriteria: 64, countMax: 1_000_000, boundMax: 1e15 } as const;
export const RUBRIC_ITEMS: Record<string, string> = { "owner-text": "Does what the statement says", "method-applied": "Applies the method the statement describes" };
const METRIC_NAME_RE = /^[a-z][a-z0-9_.-]{0,39}$/;
const UNIT_RE = /^[A-Za-z0-9%/_.-]{1,16}$/;
const POINTER_RE = /^(?:\/[^/\x00-\x1f]{1,64}){1,8}$/;

export const kindLabels: Record<CriterionKind, string> = { judgement: "Judged by the evaluator", command: "A configured check passes", artifact: "A file exists", metric: "A reported number stays within a bound" };
export const emptyDraft = (kind: CriterionKind = "judgement"): CriterionDraft => ({ kind, statement: "", rubric: "owner-text", check: "", artifactPath: "", artifactCount: "", countMin: "", countMax: "", metricName: "", direction: "at-most", target: "", low: "", unit: "", pins: "", repin: false });
export const commandText = (run: CriteriaCommand) => [run.command, ...run.args].join(" ");
export const pinLines = (text: string) => text.split("\n").map(line => line.replace(/\r$/, "")).filter(line => line !== "");
function bytes(value: string): number {
  let total = 0;
  for (const char of value) {
    const point = char.codePointAt(0)!;
    total += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return total;
}
const ok = <T>(value: T): CriteriaResult<T> => ({ value });
const fail = <T>(error: string): CriteriaResult<T> => ({ error });
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value !== null && typeof value === "object" ? `{${Object.keys(value).filter(key => (value as Record<string, unknown>)[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}` : JSON.stringify(value);
export const commandKey = (run: CriteriaCommand) => canonical({ command: run.command, args: run.args });

function scopedPath(value: string): boolean {
  if (value === ".") return true;
  return value.length <= CRITERIA_LIMITS.pathChars && !value.startsWith("/") && !/[\\\0*?[\]:]/.test(value)
    && !value.split("/").some(part => part === ".." || part === ".git" || part === "." || part === "");
}

export function draftNeedsPromotion(drafts: readonly CriterionDraft[]): boolean {
  return drafts.some(draft => draft.kind === "metric" || pinLines(draft.pins).length > 0);
}

function statementOf(draft: CriterionDraft): CriteriaResult<string> {
  const statement = draft.statement.trim();
  if (!statement) return fail("Write what this criterion checks.");
  if (bytes(statement) > CRITERIA_LIMITS.statementBytes) return fail("Keep each criterion statement under 1,000 bytes.");
  return ok(statement);
}

function pinsOf(draft: CriterionDraft, metric: boolean): CriteriaResult<string[]> {
  const pins = pinLines(draft.pins);
  if (pins.length > CRITERIA_LIMITS.pins) return fail("Pin at most 8 files for one criterion.");
  if (new Set(pins).size !== pins.length) return fail("List each pinned file once.");
  const bad = pins.find(pin => pin === "." || !scopedPath(pin));
  if (bad !== undefined) return fail(`“${bad}” cannot be pinned. Pin one repository-relative file per line, such as bench/cold-start.ts.`);
  if (metric && pins.length === 0) return fail("A metric criterion needs at least one pinned file, such as the benchmark that reports the number.");
  return ok(pins);
}

function runOf(draft: CriterionDraft, checks: readonly CriteriaCommand[]): CriteriaResult<CriteriaCommand> {
  const run = checks.find(value => commandKey(value) === draft.check);
  if (!run) return fail(checks.length ? "Choose one of the workspace’s configured checks." : "This workspace has no configured checks. Add one on the host, or choose another kind of criterion.");
  return ok({ command: run.command, args: [...run.args] });
}

const parse = (value: string) => (value.trim() === "" ? undefined : Number(value));
export function thresholdOf(draft: CriterionDraft): CriteriaResult<Threshold> {
  if (draft.kind === "metric") {
    const target = parse(draft.target), low = draft.direction === "between" ? parse(draft.low) : undefined;
    const bad = (value: number | undefined) => value === undefined || !Number.isFinite(value) || Math.abs(value) > CRITERIA_LIMITS.boundMax;
    if (bad(target) || (draft.direction === "between" && bad(low))) return fail(draft.direction === "between" ? "Enter both ends of the range the metric must stay within." : "Enter the target number the metric must stay at or within.");
    if (low !== undefined && low > target!) return fail("The lower end of the range must be at most the upper end.");
    const unit = draft.unit.trim();
    if (unit && !UNIT_RE.test(unit)) return fail("Use a short unit such as ms, KB or %, up to 16 letters, digits or % / _ . -");
    const sides = draft.direction === "at-most" ? { atMost: target } : draft.direction === "at-least" ? { atLeast: target } : { atLeast: low, atMost: target };
    return ok({ kind: "bound", ...sides, ...(unit ? { unit } : {}) });
  }
  if (draft.kind === "artifact" && draft.artifactCount !== "") {
    const min = parse(draft.countMin), max = parse(draft.countMax);
    const bad = (value: number | undefined) => value !== undefined && (!Number.isInteger(value) || value < 0 || value > CRITERIA_LIMITS.countMax);
    if ((min === undefined && max === undefined) || bad(min) || bad(max)) return fail("Enter a minimum or maximum count as a whole number from 0 to 1,000,000.");
    if (min !== undefined && max !== undefined && min > max) return fail("The minimum count must be at most the maximum.");
    return ok({ kind: "count", ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
  }
  return ok({ kind: "pass" });
}

function checkOf(draft: CriterionDraft, checks: readonly CriteriaCommand[]): CriteriaResult<CheckInput> {
  if (draft.kind === "other") return fail("This check stays as stored.");
  if (draft.kind === "judgement") return ok({ kind: "judgement", item: draft.rubric });
  if (draft.kind === "artifact") {
    const path = draft.artifactPath, count = draft.artifactCount;
    if (!path.trim() || !scopedPath(path)) return fail("Name the file as a repository-relative path, such as reports/summary.json.");
    if (count && !POINTER_RE.test(count)) return fail("Write the count location as a JSON pointer, such as /results/passed.");
    return ok({ kind: "artifact", path, ...(count ? { count } : {}) });
  }
  const run = runOf(draft, checks);
  if (run.error !== undefined) return fail(run.error);
  if (draft.kind === "command") return ok({ kind: "command", run: run.value });
  const name = draft.metricName.trim();
  if (!METRIC_NAME_RE.test(name)) return fail("Name the metric the check reports, such as cold_start_ms: lower-case letters, digits and _ . -, starting with a letter.");
  return ok({ kind: "metric", run: run.value, name });
}

export function criterionInput(draft: CriterionDraft, checks: readonly CriteriaCommand[]): CriteriaResult<CriterionInput> {
  const statement = statementOf(draft);
  if (statement.error !== undefined) return fail(statement.error);
  const check = checkOf(draft, checks), threshold = thresholdOf(draft), pins = pinsOf(draft, draft.kind === "metric");
  if (check.error !== undefined) return fail(check.error);
  if (threshold.error !== undefined) return fail(threshold.error);
  if (pins.error !== undefined) return fail(pins.error);
  return ok({ statement: statement.value, check: check.value, threshold: threshold.value, ...(pins.value.length ? { pins: pins.value } : {}) });
}

export function creationCriteria(drafts: readonly CriterionDraft[], checks: readonly CriteriaCommand[], promote: boolean): CriteriaResult<{ criteria?: CriterionInput[]; promote?: true }> {
  if (drafts.length > CRITERIA_LIMITS.creationCriteria) return fail("Add at most 7 criteria when you start a goal. The success text is the eighth.");
  const criteria: CriterionInput[] = [];
  for (const [index, draft] of drafts.entries()) {
    const input = criterionInput(draft, checks);
    if (input.error !== undefined) return fail(`Criterion ${index + 1}: ${input.error}`);
    criteria.push(input.value);
  }
  const needed = draftNeedsPromotion(drafts);
  if (needed && !promote) return fail(PROMOTION_REQUIRED);
  return ok({ ...(criteria.length ? { criteria } : {}), ...(needed ? { promote: true as const } : {}) });
}

export function draftOf(criterion: RecordCriterion, digests: ReadonlyMap<string, string> = new Map()): CriterionDraft {
  const { check, threshold } = criterion;
  const kind = check.kind === "judgement" || check.kind === "command" || check.kind === "artifact" || check.kind === "metric" ? check.kind : "other";
  const draft: CriterionDraft = { ...emptyDraft(), kind, statement: criterion.statement, pins: (criterion.pinned ?? []).map(pin => pin.path).join("\n") };
  if (check.kind === "judgement") draft.rubric = check.item;
  if (check.kind === "command" || check.kind === "metric") draft.check = [...digests].find(([, digest]) => digest === check.command)?.[0] ?? "";
  if (check.kind === "artifact") Object.assign(draft, { artifactPath: check.path, artifactCount: check.count ?? "" });
  if (check.kind === "metric") draft.metricName = check.name;
  if (threshold.kind === "count") Object.assign(draft, { countMin: threshold.min === undefined ? "" : String(threshold.min), countMax: threshold.max === undefined ? "" : String(threshold.max) });
  if (threshold.kind === "bound") {
    const between = threshold.atMost !== undefined && threshold.atLeast !== undefined;
    Object.assign(draft, { direction: between ? "between" : threshold.atMost !== undefined ? "at-most" : "at-least", target: String(threshold.atMost ?? threshold.atLeast), low: between ? String(threshold.atLeast) : "", unit: threshold.unit ?? "" });
  }
  return draft;
}

export function draftOfInput(input: CriterionInput): CriterionDraft {
  const check = input.check, runs = check.kind === "command" || check.kind === "metric";
  const stored: RecordCriterion = { id: "", origin: "owner", statement: input.statement, producer: "host", threshold: input.threshold, state: "active",
    check: check.kind === "command" ? { kind: "command", command: "" } : check.kind === "metric" ? { kind: "metric", command: "", name: check.name } : check,
    ...(input.pins ? { pinned: input.pins.map(path => ({ path, blob: "", mode: "100644" })) } : {}) };
  return { ...draftOf(stored), ...(runs ? { check: commandKey(check.run) } : {}) };
}

export function editOp(criterion: RecordCriterion, draft: CriterionDraft, checks: readonly CriteriaCommand[], digests: ReadonlyMap<string, string> = new Map()): CriteriaResult<EditOp> {
  const op: EditOp = { op: "criterion.edit", id: criterion.id };
  if (draft.statement !== criterion.statement) {
    const statement = statementOf(draft);
    if (statement.error !== undefined) return fail(statement.error);
    if (statement.value !== criterion.statement) op.statement = statement.value;
  }
  const current = criterion.check;
  if (current.kind === "artifact" && (draft.artifactPath !== current.path || draft.artifactCount !== (current.count ?? ""))) {
    const check = checkOf(draft, checks);
    if (check.error !== undefined) return fail(check.error);
    op.check = check.value;
  }
  if (current.kind === "judgement" && draft.rubric !== current.item) op.check = { kind: "judgement", item: draft.rubric };
  if (current.kind === "command" || current.kind === "metric") {
    const renamed = current.kind === "metric" && draft.metricName.trim() !== current.name;
    if (draft.check === "" && renamed) return fail("Choose the check that reports this metric before renaming it.");
    if (draft.check !== "" && !renamed && !digests.has(draft.check)) return fail("The configured checks are still being matched. Try again in a moment.");
    if (draft.check !== "" && (renamed || digests.get(draft.check) !== current.command)) {
      const check = checkOf(draft, checks);
      if (check.error !== undefined) return fail(check.error);
      op.check = check.value;
    }
  }
  if (current.kind === "metric" || current.kind === "artifact") {
    const threshold = thresholdOf(draft);
    if (threshold.error !== undefined) return fail(threshold.error);
    if (canonical(threshold.value) !== canonical(criterion.threshold)) op.threshold = threshold.value;
  }
  const pins = pinsOf(draft, current.kind === "metric");
  if (pins.error !== undefined) return fail(pins.error);
  if ((draft.repin && pins.value.length > 0) || canonical(pins.value) !== canonical((criterion.pinned ?? []).map(pin => pin.path))) op.pins = pins.value;
  if (Object.keys(op).length === 2) return fail("Change at least one field before saving.");
  return ok(op);
}

export function correctionNeedsPromotion(schemaVersion: 1 | 2, ops: readonly CorrectionOp[]): boolean {
  return schemaVersion === 1 && ops.some(op => (op.op === "criterion.add" && (op.criterion.check.kind === "metric" || (op.criterion.pins?.length ?? 0) > 0)) || (op.op === "criterion.edit" && (op.pins?.length ?? 0) > 0));
}

export function correctionOps(schemaVersion: 1 | 2, ops: CorrectionOp[], promote: boolean): CriteriaResult<CorrectionOp[]> {
  if (!correctionNeedsPromotion(schemaVersion, ops)) return ok(ops);
  return promote ? ok([{ op: "schema.promote", to: 2 }, ...ops]) : fail(PROMOTION_REQUIRED);
}

export type Sha256Hex = (text: string) => Promise<string>;
export const commandDigest = async (run: CriteriaCommand, sha256Hex: Sha256Hex): Promise<string> => (await sha256Hex(commandKey(run))).toLowerCase();

const numberText = (value: number) => value.toLocaleString("en-US", { maximumSignificantDigits: 15 });
export function thresholdText(threshold: Threshold): string {
  const unit = threshold.kind === "bound" && threshold.unit ? " " + threshold.unit : "";
  switch (threshold.kind) {
    case "pass": return "Passes or fails";
    case "count": return threshold.min !== undefined && threshold.max !== undefined ? `Count from ${numberText(threshold.min)} to ${numberText(threshold.max)}` : threshold.min !== undefined ? `Count at least ${numberText(threshold.min)}` : `Count at most ${numberText(threshold.max ?? 0)}`;
    case "share": return `At least ${numberText(threshold.min * 100)}% of entries`;
    case "score": return `Your rating at least ${threshold.min} of 5`;
    case "bound": return threshold.atMost !== undefined && threshold.atLeast !== undefined ? `Between ${numberText(threshold.atLeast)} and ${numberText(threshold.atMost)}${unit}` : threshold.atMost !== undefined ? `At most ${numberText(threshold.atMost)}${unit}` : `At least ${numberText(threshold.atLeast ?? 0)}${unit}`;
  }
}

export function checkText(check: RecordCheck, labels: ReadonlyMap<string, string>): string {
  const label = (digest: string) => labels.get(digest) ?? `a configured check (${digest.slice(0, 8)})`;
  switch (check.kind) {
    case "judgement": return check.item === "owner-text" ? "Judged by the evaluator against the owner’s text" : check.item === "method-applied" ? "Judged by the evaluator on the method applied" : `Judged by the evaluator (${check.item})`;
    case "command": return `Runs ${label(check.command)}`;
    case "metric": return `${check.name}, reported by ${label(check.command)}`;
    case "artifact": return check.count ? `File ${check.path}, count at ${check.count}` : `File ${check.path} exists`;
    case "receipt": return `Host receipt: ${check.receipt.replaceAll("-", " ")}`;
    case "citations": case "citation-form": return `Citations in ${check.path}`;
    case "owner-rating": return `Your rating of ${check.subject}`;
  }
}

export type CriterionVerdictState = NonNullable<RecordCriterion["latest"]>["state"];
export const CRITERION_STATE_LABELS: Record<CriterionVerdictState, string> = { met: "Met", "not-met": "Not met", inconclusive: "Inconclusive", "pending-owner": "Waiting for you" };
export const CRITERION_JUDGES: Record<RecordCriterion["producer"], string> = { host: "Host receipt", evaluator: "Agent assessment, provisional", owner: "Your rating" };

export const PROMOTION_REQUIRED = "Metric criteria and pinned files need this goal’s record upgraded to version 2. Tick “Upgrade the record” and send again.";
const refusals: Record<string, string> = {
  "objective-prompts-off": "Objective criteria are off for this workspace. Turn on objective prompts in the workspace’s team settings on the host, then send again.",
  "objective-register-off": "Metric criteria and pinned files need the assumption register, which is off for this workspace. Turn it on in the workspace’s team settings on the host, or remove the metric and pins.",
  "objective-pins-unavailable": "Pinned files and metric criteria need a GitHub workspace whose mirror has fetched its base branch. A workspace opened from a local folder cannot pin files. If this is a GitHub workspace, wait for its first fetch and send again; otherwise remove the pins and metric criteria.",
  "objective-pin-unresolved": "The host could not read a pinned path as a regular file at the tip of the base branch. Check that the file is already on the base branch, is not a folder or link, and that its path uses only plain characters.",
  "objective-pin-required": "A metric criterion needs at least one pinned file, such as the benchmark that reports the number.",
  "objective-promotion-required": PROMOTION_REQUIRED,
  "objective-promotion-unneeded": "The record upgrade is allowed only together with the first metric criterion or pinned file. Untick “Upgrade the record”, or add a metric or pin.",
  "objective-version-stale": "The criteria changed after you opened them. The latest version is being reloaded. Check it and send your change again.",
  "objective-op-target": "That criterion was already retired or no longer exists. The latest version is being reloaded.",
  "objective-op-c0": "c0 is the goal’s own success text. It cannot be edited or retired here.",
  "objective-op-refused": "The host found that the changed record would be invalid, so nothing changed. Make a smaller change and try again.",
  "objective-op-invalid": "The host could not accept this criterion. Check the statement length, paths, metric name and numbers, then try again.",
  "objective-criterion-misfit": "This check cannot use that threshold. A metric needs a bound, a file with a count location needs a count, and other checks pass or fail.",
  "objective-criterion-too-large": "This criterion is over 2,048 bytes once stored. Shorten the statement or pin fewer files.",
  "objective-command-unknown": "That command is not one of this workspace’s configured checks. Choose a check from the list.",
  "objective-secret": "The criterion looks like it contains a secret, such as a token or key. Remove it. Nothing was saved.",
  "objective-criteria-limit": "A goal holds at most 8 active criteria and 64 over its whole history, retired ones included. Retire an active criterion to make room, or start a new goal once the history holds 64.",
  "objective-too-large": "The record would be over its size limit. Retired criteria still count toward it. Shorten statements, or start a new goal with the criteria you want to keep.",
  "objective-log-full": "This goal’s record history is full. Start a new goal with the criteria you want to keep.",
  "objective-digest-too-large": "The active criteria would not fit in the 6 KiB summary that members read each cycle. Shorten statements or retire a criterion.",
  "objective-record-absent": "This goal has no objective record yet.",
};

type HostFailure = { status?: unknown; code?: unknown; message?: unknown };
const failureOf = (error: unknown): HostFailure => (error !== null && typeof error === "object" ? error as HostFailure : {});
export function objectiveRefusal(error: unknown): string {
  const { code, message } = failureOf(error);
  if (typeof code === "string" && Object.hasOwn(refusals, code)) return refusals[code];
  return typeof message === "string" && message ? message : "The host did not accept the change.";
}
export const isRefusal = (error: unknown) => { const { status } = failureOf(error); return typeof status === "number" && status >= 400 && status < 500; };
