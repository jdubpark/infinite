import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { correctionSchema } from "./objective-input.js";
import type { Correction, CorrectionOp } from "./objective-input.js";
import { OBJECTIVE_ERRORS } from "./objective-record.js";
import type { ObjectiveErrorCode, ObjectiveRecordView } from "./objective-record.js";
import { PINS_RESOLVED_OP } from "./objective-types.js";
import type { GoalVerdictView } from "./verdict-view.js";
import type { relayCalibration, relayStatus } from "./goal-relay-launch.js";
import { relayProfileFields } from "./goal-relay-policy.js";
import { ownedPathSchema } from "./schema-primitives.js";

type GoalApi = { json<T = unknown>(path: string, body?: unknown, signal?: AbortSignal, headers?: Record<string, string>, method?: string): Promise<T> };
type Options = Record<string, string | boolean>;

export const GOAL_VERDICTS_USAGE = "Usage: infinite goal verdicts ID [--json]";
export const GOAL_RELAY_USAGE = "Usage: infinite goal relay ID [--evaluator PATH] [--json]";

export const GOAL_RECORD_USAGE = [
  "Usage: infinite goal record ID [--version N] [--json]",
  "       infinite goal record ID retire CID|confirm CID [--version N] [--request-id ID] [--json]",
  "       infinite goal record ID set-assumption AID verified|refuted [--version N] [--request-id ID] [--json]",
  "       infinite goal record ID rate SUBJECT SCORE [--version N] [--request-id ID] [--json]",
  "       infinite goal record ID apply --file PATH [--version N] [--request-id ID] [--json]",
].join("\n");
export const CORRECTION_FILE_BYTES = 64 * 1024;
const VERSION = /^[1-9][0-9]{0,5}$/;
const SCORE = /^[1-5](?:\.[05])?$/;
const SCORE_USAGE = "Give SCORE as a number from 1 to 5 in halves, such as 3 or 3.5.";
const UUID = z.uuid();
const PLACEHOLDER_REQUEST_ID = "00000000-0000-4000-8000-000000000000";
export const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ");

function faultOf(error: unknown): { status?: unknown; code?: unknown } {
  return typeof error === "object" && error !== null ? error as { status?: unknown; code?: unknown } : {};
}

function recordStateFailure(status: unknown, code: unknown): Error | undefined {
  if (status === 409 && code === "objective-source-invalid") return new Error("This goal's fields do not fit an objective record. The goal works as before, without one.");
  if (status === 409 && code === "objective-record-invalid") return new Error("The stored objective record cannot be read. The host keeps it unchanged.");
  if (status === 409 && code === "objective-record-newer") return new Error("A newer host wrote this objective record. Upgrade the host to read it.");
  if (status === 404 && code === "objective-record-absent") return new Error("This goal has no objective record yet.");
  return undefined;
}

function readFailure(error: unknown, version: string | undefined): Error | undefined {
  const { status, code } = faultOf(error);
  if (status === 404 && code === "goal-not-found") return new Error("No goal has this ID.");
  if (status === 404 && code === "objective-version-not-found") return new Error(`The record has no version ${version}.`);
  if (status === 409 && code === "objective-version-unavailable") return new Error(`This host cannot rebuild version ${version} of the record.`);
  const state = recordStateFailure(status, code);
  if (state) return state;
  if (status === 400) return new Error("The host refused the record query.");
  if (status === 404) return new Error("This host has no objective records. Upgrade the host.");
  return undefined;
}

function correctionFailure(error: unknown, retry: string): Error {
  const { status, code } = faultOf(error);
  if (status === undefined || (typeof status === "number" && status >= 500)) {
    return new Error(`The correction may have been applied. Retry it safely with: ${clean(retry)}`);
  }
  if (status === 403) return new Error("Corrections need an owner device key.");
  if (status === 409 && code === "request-conflict") return new Error("This request ID was used for another correction. Leave out --request-id to send a new one.");
  const state = recordStateFailure(status, code);
  if (state) return state;
  if (typeof code === "string" && Object.hasOwn(OBJECTIVE_ERRORS, code)) return new Error(OBJECTIVE_ERRORS[code as ObjectiveErrorCode].message);
  if (status === 404 && code === "goal-not-found") return new Error("No goal has this ID.");
  if (status === 404 && (code === undefined || code === "route-not-found")) return new Error("This host does not accept corrections. Upgrade the host.");
  return new Error("The host refused the correction.");
}

const short = (hash: string) => hash.slice(0, 12);
const list = (values: string[]) => values.length ? values.join(", ") : "none";
function shownHandle(evidence: string[]): string {
  const shown = evidence.filter(handle => /^(?:receipt|owner|rating):/.test(handle));
  return shown.length ? ` [${shown[shown.length - 1]}]` : "";
}

function checkText(check: ObjectiveRecordView["record"]["criteria"][number]["check"]): string {
  switch (check.kind) {
    case "judgement": return `judgement ${check.item}`;
    case "command": return `command ${short(check.command)}`;
    case "metric": return `metric ${short(check.command)} ${check.name}`;
    case "receipt": return `receipt ${check.receipt}`;
    case "artifact": return check.count === undefined ? `artifact ${check.path}` : `artifact ${check.path} count ${check.count}`;
    case "citations": case "citation-form": return `${check.kind} ${check.path}`;
    case "owner-rating": return `owner rating ${check.subject}`;
  }
}

function thresholdText(threshold: ObjectiveRecordView["record"]["criteria"][number]["threshold"]): string {
  switch (threshold.kind) {
    case "pass": return "pass";
    case "count":
      if (threshold.min !== undefined && threshold.max !== undefined) return `count ${threshold.min} to ${threshold.max}`;
      return threshold.min !== undefined ? `count at least ${threshold.min}` : `count at most ${threshold.max}`;
    case "share": return `share at least ${threshold.min}`;
    case "score": return `score at least ${threshold.min} of ${threshold.of}`;
    case "bound": return `bound ${boundText(threshold)}`;
  }
}

function pinLines(view: ObjectiveRecordView, criterion: ObjectiveRecordView["record"]["criteria"][number]): string[] {
  if ((criterion.pinned?.length ?? 0) === 0) return [];
  const resolved = view.log.filter(entry => entry.op === PINS_RESOLVED_OP && entry.target === criterion.id).at(-1);
  const commit = resolved?.after !== undefined && "inline" in resolved.after ? (resolved.after.inline as { commit?: unknown }).commit : undefined;
  const at = typeof commit === "string" ? ` at ${commit.slice(0, 12)}` : "";
  return [`    pinned${at}: ${criterion.pinned!.map(pin => pin.path).join(", ")}`];
}

export function objectiveRecordLines(view: ObjectiveRecordView, goalId: string): string[] {
  const { record } = view;
  const lines = [
    `Goal ${goalId} · record version ${view.version} of ${view.latestVersion}${view.rebuilt ? " · rebuilt" : ""} · digest ${short(record.digest)}`,
    `Objective: ${record.statement.objective}`,
    "Criteria:",
    ...record.criteria.flatMap(criterion => {
      const statement = criterion.statementOf === "objective" ? "(the objective)" : criterion.statement;
      return [`  ${criterion.id} ${criterion.origin} ${criterion.state} · ${checkText(criterion.check)} · ${criterion.producer} · ${thresholdText(criterion.threshold)}: ${statement}`, ...pinLines(view, criterion)];
    }),
  ];
  const assumptions = record.assumptions;
  lines.push(assumptions.length ? "Assumptions:" : "Assumptions: none");
  for (const assumption of assumptions) {
    const pinned = assumption.ownerPinned ? " pinned" : "";
    lines.push(`  ${assumption.id} ${assumption.status}${pinned} ${assumption.criticality} ${assumption.origin}${shownHandle(assumption.evidence)}: ${assumption.statement}`);
  }
  const openQuestions = record.questions.filter(question => question.state === "open");
  lines.push(openQuestions.length ? "Open questions:" : "Open questions: none");
  for (const question of openQuestions) lines.push(`  ${question.id} open${question.waits ? " waits" : ""}: ${question.text}`);
  const directions = record.statement.directions;
  lines.push(directions.length ? "Directions:" : "Directions: none");
  for (const direction of directions) lines.push(`  ${direction.id} ${direction.source} at ${direction.at}: ${direction.text}`);
  lines.push(record.nonGoals.length ? "Non-goals:" : "Non-goals: none");
  for (const nonGoal of record.nonGoals) lines.push(`  ${nonGoal.id}: ${nonGoal.text}`);
  lines.push(`Allowed paths: ${list(record.constraints.allowedPaths)}`);
  lines.push(`Excluded paths: ${list(record.constraints.excludedPaths)}`);
  lines.push(record.ownerEvidence.length ? "Owner evidence:" : "Owner evidence: none");
  for (const evidence of record.ownerEvidence) lines.push(`  - ${evidence}`);
  const open = record.questions.filter(question => question.state === "open").length;
  lines.push(`Definitions ${record.definitions.length} · rules ${record.constraints.rules.length} · assumptions ${record.assumptions.length} · open questions ${open} of ${record.questions.length}`);
  lines.push("Log:");
  for (const entry of view.log) lines.push(`  #${entry.seq} v ${entry.version} ${entry.at} ${entry.actor} ${entry.authority} ${entry.op} ${entry.target}`);
  return lines.map(clean);
}

export function boundText({ atLeast, atMost, unit }: { atLeast?: number; atMost?: number; unit?: string }): string {
  const range = atLeast !== undefined && atMost !== undefined ? `${atLeast} to ${atMost}` : atLeast !== undefined ? `at least ${atLeast}` : `at most ${atMost}`;
  return unit === undefined ? range : `${range} ${unit}`;
}

export function readJsonFile(path: string, what: string): unknown {
  const bytes = Buffer.alloc(CORRECTION_FILE_BYTES + 1);
  let length = 0;
  try {
    const file = openSync(path, "r");
    try { for (let read = -1; read !== 0 && length < bytes.length; length += read) read = readSync(file, bytes, length, bytes.length - length, null); }
    finally { closeSync(file); }
  } catch { throw new Error(`The ${what} file cannot be read. Nothing was sent.`); }
  if (length > CORRECTION_FILE_BYTES) throw new Error(`The ${what} file is over 64 KiB. Nothing was sent.`);
  try { return JSON.parse(bytes.toString("utf8", 0, length)); } catch { throw new Error(`The ${what} file is not JSON. Nothing was sent.`); }
}

export function readCorrectionFile(path: string): CorrectionOp[] {
  const parsed = readJsonFile(path, "correction");
  const ops = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { ops?: unknown }).ops) ? (parsed as { ops: unknown[] }).ops : undefined;
  if (ops === undefined) throw new Error("The correction file needs an ops array. Nothing was sent.");
  const checked = correctionSchema.safeParse({ requestId: PLACEHOLDER_REQUEST_ID, version: 1, ops });
  if (checked.success) return checked.data.ops;
  const [head, index] = checked.error.issues[0].path;
  if (head === "ops" && typeof index === "number") throw new Error(`Correction op ${index} is invalid. Nothing was sent.`);
  throw new Error("The correction file is invalid. Nothing was sent.");
}

type Form =
  | { kind: "read" }
  | { kind: "op"; verb: "retire" | "confirm"; id: string }
  | { kind: "set"; id: string; status: "verified" | "refuted" }
  | { kind: "rate"; subject: string; score: number }
  | { kind: "apply" };

function formOf(positional: string[]): Form {
  const [verb, goalId, form, target, value, ...rest] = positional;
  if (verb !== "record" || !goalId || rest.length > 0) throw new Error(GOAL_RECORD_USAGE);
  if (positional.length === 2) return { kind: "read" };
  if (positional.length === 3 && form === "apply") return { kind: "apply" };
  if (positional.length === 4 && (form === "retire" || form === "confirm") && target !== undefined) return { kind: "op", verb: form, id: target };
  if (positional.length === 5 && form === "set-assumption" && target !== undefined && (value === "verified" || value === "refuted")) {
    return { kind: "set", id: target, status: value };
  }
  if (positional.length === 5 && form === "rate" && target !== undefined && value !== undefined) {
    if (!SCORE.test(value) || Number(value) > 5) throw new Error(SCORE_USAGE);
    return { kind: "rate", subject: target, score: Number(value) };
  }
  throw new Error(GOAL_RECORD_USAGE);
}

function singleOpOf(form: Exclude<Form, { kind: "read" | "apply" }>): { op: CorrectionOp; text: string } {
  switch (form.kind) {
    case "op": return { op: { op: form.verb === "retire" ? "criterion.retire" : "criterion.confirm", id: form.id }, text: `${form.verb} ${form.id}` };
    case "set": return { op: { op: "assumption.set", id: form.id, status: form.status }, text: `set-assumption ${form.id} ${form.status}` };
    case "rate": return { op: { op: "rating.record", subject: form.subject, score: form.score }, text: `rate ${form.subject} ${form.score}` };
  }
}

async function readView(api: GoalApi, goalId: string, version: string | undefined): Promise<ObjectiveRecordView> {
  const path = `/goals/${encodeURIComponent(goalId)}/record${version === undefined ? "" : `?version=${version}`}`;
  try { return await api.json<ObjectiveRecordView>(path); }
  catch (error) {
    const failure = readFailure(error, version);
    if (failure) throw failure;
    throw error;
  }
}

export function goalVerdictLines(verdicts: GoalVerdictView[]): string[] {
  if (verdicts.length === 0) return ["No cycle of this goal has an assessment."];
  const lines: string[] = [];
  for (const verdict of verdicts) {
    lines.push(`Cycle ${verdict.cycle} · ${verdict.label} · ${verdict.result}${verdict.differs ? ` (evaluator said ${verdict.evaluatorResult})` : ""}`);
    if (verdict.reason !== undefined) lines.push(`  Reason: ${verdict.reason}`);
    const { counts } = verdict;
    lines.push(`  Met ${counts.met} · not met ${counts.notMet} · inconclusive ${counts.inconclusive} · waiting for you ${counts.pendingOwner} · progress ${verdict.progress}`);
    if (verdict.owner !== undefined) lines.push(`  You answered ${verdict.owner.result}${verdict.owner.agrees ? " (agrees)" : ""}`);
    if (verdict.detail === "expired") lines.push("  Details expired: this run's record is gone.");
    for (const criterion of verdict.criteria) {
      lines.push(`  ${criterion.id} ${criterion.state} · ${criterion.label}${criterion.reason === undefined ? "" : ` · ${criterion.reason}`}`);
    }
  }
  return lines.map(clean);
}

async function handleVerdicts(positional: string[], options: Options, api: GoalApi): Promise<boolean> {
  const [, goalId, ...rest] = positional;
  if (!goalId || rest.length > 0 || options["--version"] !== undefined || options["--request-id"] !== undefined || options["--file"] !== undefined) throw new Error(GOAL_VERDICTS_USAGE);
  let reply: { verdicts: GoalVerdictView[] };
  try { reply = await api.json<{ verdicts: GoalVerdictView[] }>(`/goals/${encodeURIComponent(goalId)}/verdicts`); }
  catch (error) {
    const { status, code } = faultOf(error);
    if (status === 404 && code === "goal-not-found") throw new Error("No goal has this ID.");
    if (status === 404) throw new Error("This host has no goal verdicts. Upgrade the host.");
    throw error;
  }
  if (options["--json"] === true) { console.log(JSON.stringify(reply, null, 2)); return true; }
  for (const line of goalVerdictLines(reply.verdicts)) console.log(line);
  return true;
}

const relayReasons = new Map([
  ["eligible", "Meets the relay conditions"],
  ["already-used", "Relay already used in this goal revision"],
  ["revoked", "Relay disabled or revoked"],
  ["eligibility-changed", "Eligibility changed before start"],
  ["profile-unavailable", "Owner-pinned metric profile unavailable"],
  ["approval-unavailable", "Held-out approval unavailable"],
  ["uncalibrated", "Calibration evidence insufficient"],
  ["objective-unsupported", "Objective lacks a supported metric criterion"],
  ["objective-changed", "Objective record changed"],
  ["pins-unproven", "Protected evaluator or input pins unproven"],
  ["evaluator-in-scope", "Protected evaluator or inputs within work scope"],
  ["scope-changed", "Work scope changed"],
  ["risk", "Task risk exceeds the relay limit or is unknown"],
  ["experiment", "Search or experiment activity present"],
  ["permission", "Permission activity present"],
  ["repair", "Repair or recovery activity present"],
  ["cycle-gap", "Consecutive reviewed cycles unavailable"],
  ["revision-changed", "Goal revision changed"],
  ["parent-changed", "Reviewed parent or base changed"],
  ["baseline-changed", "Baseline changed between measurements"],
  ["unreviewed", "Required review evidence unavailable"],
  ["checks-unproven", "Required check receipts unproven"],
  ["measurement-changed", "Measurement environment or profile changed"],
  ["missing-observation", "Required metric observation missing"],
  ["ambiguous-observation", "Metric observation ambiguous"],
  ["stale-observation", "Metric observation stale"],
  ["invalid-observation", "Metric observation invalid"],
  ["target-met", "Metric target met"],
  ["within-tolerance", "At least one cycle met the target or fell within tolerance"],
  ["progress", "Metric has made progress beyond tolerance"],
  ["isolation", "Required checkout or provider isolation unavailable"],
  ["history", "Required history unavailable"],
  ["review", "Independent review unavailable"],
  ["authority", "Required authority could not be confirmed"],
  ["context", "Required objective or separable context unavailable"],
  ["evidence-unavailable", "Relay evidence unavailable"],
  ["schedule-unknown", "Schedule eligibility unknown"],
  ["owner-paused", "Owner paused the goal"],
  ["repeated-failures", "Repeated failures"],
  ["wait", "Goal waiting"],
  ["stop", "Goal stopped"],
]);
const relayReason = (reason: string) => relayReasons.get(reason) ?? "Unrecognized relay reason";

function relayStatusLines(view: ReturnType<typeof relayStatus>): string[] {
  if (view.mode === "off") return ["Optimization relay is off for this goal."];
  const lines = [
    `Recorded optimization relay mode ${view.mode === "auto" ? "auto" : "shadow"}`,
    `Eligible boundaries ${view.eligibleBoundaries} · applied ${view.applied} · simulated ${view.simulatedUses}`,
  ];
  for (const receipt of view.recent) {
    const result = receipt.use === "applied" ? "clean handoff applied" : receipt.use === "simulated" ? "ordinary handoff (clean handoff simulated)" : "ordinary handoff";
    lines.push(`Cycle ${receipt.cycle} · ${result} · ${relayReason(receipt.reason)}`);
  }
  if (view.pending) {
    const { cycle, proposed, effective, reason, mode } = view.pending;
    lines.push(`Pending cycle ${cycle} · ${mode === "shadow" ? "shadow" : "auto"} · proposed ${proposed === "clean" ? "clean" : "ordinary"} · planned ${effective === "clean" ? "clean" : "ordinary"} handoff · ${relayReason(reason)}`);
  }
  return lines;
}

function relayCalibrationLines(view: ReturnType<typeof relayCalibration>): string[] {
  if (view.reason !== "observed") return [`Calibration unavailable. ${relayReason(view.reason)}.`];
  if (!("measurements" in view) || view.measurements?.length !== 2 ||
      !view.measurements.every(sample => Number.isFinite(sample.value)) || !Number.isFinite(view.observedDifference)) {
    return ["Calibration unavailable. Observed measurements are invalid."];
  }
  const unit = relayProfileFields.shape.unit.safeParse(view.fields?.unit);
  if (!unit.success) return ["Calibration unavailable. Observed metric unit is invalid."];
  return [
    "The host observed two measurements. The owner sets the tolerance, confirms determinism and approves held-out results separately.",
    `Baseline measurements ${view.measurements.map(sample => `${sample.value} ${unit.data}`).join(", ")} · observed difference ${view.observedDifference} ${unit.data}`,
  ];
}

async function handleRelay(positional: string[], options: Options, api: GoalApi): Promise<boolean> {
  const [, goalId, ...rest] = positional;
  const evaluator = options["--evaluator"];
  if (!goalId || !UUID.safeParse(goalId.toLowerCase()).success || rest.length > 0 ||
      Object.keys(options).some(name => !["--json", "--evaluator", "--client-config"].includes(name))) throw new Error(GOAL_RELAY_USAGE);
  if (evaluator !== undefined && (typeof evaluator !== "string" || evaluator.startsWith("--") || clean(evaluator) !== evaluator || !ownedPathSchema.safeParse(evaluator).success)) {
    throw new Error("Give --evaluator as a repository-relative path without glob syntax.");
  }
  const path = `/goals/${encodeURIComponent(goalId)}/relay`;
  try {
    if (evaluator !== undefined) {
      const view = await api.json<ReturnType<typeof relayCalibration>>(`${path}/calibration?evaluator=${encodeURIComponent(evaluator)}`);
      if (options["--json"] === true) console.log(JSON.stringify(view, null, 2));
      else for (const line of relayCalibrationLines(view)) console.log(line);
    } else {
      const view = await api.json<ReturnType<typeof relayStatus>>(path);
      if (options["--json"] === true) console.log(JSON.stringify(view, null, 2));
      else for (const line of relayStatusLines(view)) console.log(line);
    }
  } catch (error) {
    const { status, code } = faultOf(error);
    if (status === 401 || status === 403) throw new Error("Relay inspection requires an owner device key.");
    if (status === 404 && code === "goal-not-found") throw new Error("No goal has this ID.");
    if (status === 404) throw new Error("This host has no goal relay inspection. Upgrade the host.");
    if (status === 400) throw new Error("The host refused the relay query.");
    throw new Error("The relay inspection could not be read from the host.");
  }
  return true;
}

export async function handleGoalClientCommand(positional: string[], options: Options, api: GoalApi): Promise<boolean> {
  if (positional[0] === "relay") return handleRelay(positional, options, api);
  if (positional[0] === "verdicts") return handleVerdicts(positional, options, api);
  const form = formOf(positional);
  const goalId = positional[1];
  const requested = options["--version"];
  if (requested !== undefined && (typeof requested !== "string" || !VERSION.test(requested))) throw new Error("Give --version as a whole number of 1 or more.");
  const version = typeof requested === "string" ? requested : undefined;
  if (form.kind === "read") {
    if (options["--request-id"] !== undefined || options["--file"] !== undefined) throw new Error(GOAL_RECORD_USAGE);
    const view = await readView(api, goalId, version);
    if (options["--json"] === true) { console.log(JSON.stringify(view, null, 2)); return true; }
    for (const line of objectiveRecordLines(view, goalId)) console.log(line);
    return true;
  }

  const requestedId = options["--request-id"];
  if (requestedId !== undefined && (typeof requestedId !== "string" || !UUID.safeParse(requestedId).success)) throw new Error("Give --request-id as a UUID.");
  const requestId = typeof requestedId === "string" ? requestedId : randomUUID();
  const file = options["--file"];
  if (form.kind !== "apply" && file !== undefined) throw new Error(GOAL_RECORD_USAGE);
  if (form.kind === "apply" && typeof file !== "string") throw new Error(GOAL_RECORD_USAGE);
  let ops: CorrectionOp[];
  let formText: string;
  if (form.kind === "apply") {
    ops = readCorrectionFile(file as string);
    formText = `apply --file ${file}`;
  } else {
    const { op: single, text } = singleOpOf(form);
    if (!correctionSchema.safeParse({ requestId, version: 1, ops: [single] }).success) throw new Error(OBJECTIVE_ERRORS["objective-op-invalid"].message);
    ops = [single];
    formText = text;
  }

  const target = version !== undefined ? Number(version) : (await readView(api, goalId, undefined)).latestVersion;
  const retry = `infinite goal record ${goalId} ${formText} --version ${target} --request-id ${requestId}`;
  const body: Correction = { requestId, version: target, ops };
  let view: ObjectiveRecordView;
  try { view = await api.json<ObjectiveRecordView>(`/goals/${encodeURIComponent(goalId)}/record`, body, undefined, undefined, "POST"); }
  catch (error) { throw correctionFailure(error, retry); }
  if (options["--json"] === true) { console.log(JSON.stringify(view, null, 2)); return true; }
  console.log(`Record version ${view.latestVersion}.`);
  for (const line of objectiveRecordLines(view, goalId)) console.log(line);
  return true;
}
