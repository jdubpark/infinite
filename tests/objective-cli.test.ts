import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_BYTES } from "../packages/host/src/goal-cli.js";
import { GOAL_RECORD_USAGE, handleGoalClientCommand, objectiveRecordLines, readCorrectionFile } from "../packages/host/src/objective-cli.js";
import { clientCommandCandidate, handleClientCommand, parseClientArgs } from "../packages/host/src/client.js";
import type { ObjectiveRecordView } from "../packages/host/src/objective-record.js";

const G = "5f0c2a6e-1b7d-4c3a-9e8f-2d4b6a8c0e12";
const R = "9b1f6c0e-2d4a-4e8b-8f3a-6c5d7e9f0a1b";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const AT = "2026-11-14T00:00:00.000Z";
type Api = Parameters<typeof handleGoalClientCommand>[2];
type Fault = { status: number; code?: string };
type Call = { method: string; path: string; body?: unknown };

function view(overrides: { direction?: string } = {}): ObjectiveRecordView {
  return {
    owner: { kind: "goal", goalId: G },
    version: 2,
    latestVersion: 3,
    rebuilt: true,
    record: {
      schemaVersion: 1,
      owner: { kind: "goal", goalId: G },
      version: 2,
      digest: "abcdef0123456789" + "0".repeat(48),
      statement: {
        objective: "Find ranked seed-stage companies",
        directions: [{ id: "s2", text: overrides.direction ?? "Prefer seed stage", source: "steering", at: AT }],
      },
      definitions: [],
      constraints: { allowedPaths: ["research"], excludedPaths: [], rules: [] },
      nonGoals: [{ id: "n1", text: "no paid sources" }],
      ownerEvidence: [],
      criteria: [{
        id: "c0", origin: "owner", statement: "A ranked shortlist", check: { kind: "judgement", item: "owner-text" },
        producer: "evaluator", threshold: { kind: "pass" }, state: "active",
      }],
      assumptions: [],
      questions: [],
      rubricVersion: 1,
    },
    log: [
      { seq: 1, at: AT, version: 1, actor: "owner", authority: "direction", op: "record.created", target: "record", handle: G },
      { seq: 2, at: AT, version: 2, actor: "owner", authority: "direction", op: "direction.appended", target: "s2", handle: "R1" },
    ],
  };
}

function fakeApi(fault?: Fault | Error, onlyPost = false) {
  const paths: string[] = [];
  const calls: Call[] = [];
  const api: Api = {
    async json<T = unknown>(path: string, body?: unknown, _signal?: unknown, _headers?: unknown, method?: string): Promise<T> {
      const verb = method ?? (body === undefined ? "GET" : "POST");
      paths.push(path);
      calls.push({ method: verb, path, body });
      if (fault !== undefined && (!onlyPost || verb === "POST")) {
        throw fault instanceof Error ? fault : Object.assign(new Error("host message, never shown"), fault);
      }
      return view() as T;
    },
  };
  return { api, paths, calls };
}

async function captureLogs(run: () => Promise<unknown>): Promise<string[]> {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try { await run(); } finally { console.log = original; }
  return logs;
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "objective-cli-"));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("record lines show the record and its log", () => {
  assert.deepEqual(objectiveRecordLines(view(), G), [
    `Goal ${G} · record version 2 of 3 · rebuilt · digest abcdef012345`,
    "Objective: Find ranked seed-stage companies",
    "Criteria:",
    "  c0 owner active · judgement owner-text · evaluator · pass: A ranked shortlist",
    "Assumptions: none",
    "Open questions: none",
    "Directions:",
    `  s2 steering at ${AT}: Prefer seed stage`,
    "Non-goals:",
    "  n1: no paid sources",
    "Allowed paths: research",
    "Excluded paths: none",
    "Owner evidence: none",
    "Definitions 0 · rules 0 · assumptions 0 · open questions 0 of 0",
    "Log:",
    `  #1 v 1 ${AT} owner direction record.created record`,
    `  #2 v 2 ${AT} owner direction direction.appended s2`,
  ]);
  const escaped = objectiveRecordLines(view({ direction: "\u001b[31mPrefer seed stage" }), G);
  assert.ok(escaped.includes(`  s2 steering at ${AT}:  [31mPrefer seed stage`));
  assert.ok(escaped.every(line => !/[\x00-\x1f\x7f-\x9f]/.test(line)));
  const separated = objectiveRecordLines(view({ direction: "Prefer\u2028seed\u2029stage" }), G);
  assert.ok(separated.includes(`  s2 steering at ${AT}: Prefer seed stage`));
  assert.ok(separated.every(line => !/[\u2028\u2029]/.test(line)));
});

test("the record lines show the register", () => {
  const base = view();
  const assumption = (id: string, status: string, criticality: string, origin: string, statement = `Statement ${id}.`) => ({
    id, statement, status, origin, criticality, refutedBy: "Refuted by a check.", evidence: [], proposals: [],
    test: { kind: "owner" },
  });
  const question = (id: string, text: string, state: string, waits = false) => ({ id, text, assumptions: [], waits, state });
  const withRegister = {
    ...base,
    record: {
      ...base.record,
      assumptions: [
        assumption("a1", "assumed", "plan", "intent-check"),
        assumption("a2", "unchecked", "detail", "member", "The tests cover\nthe path."),
      ],
      questions: [
        question("q1", "Ship the sample?", "open", true),
        question("q2", "Keep the old index?", "open"),
        question("q3", "Done already?", "answered"),
      ],
    },
  } as unknown as ObjectiveRecordView;
  const lines = objectiveRecordLines(withRegister, G);
  const start = lines.indexOf("Assumptions:");
  assert.ok(start > lines.indexOf("  c0 owner active · judgement owner-text · evaluator · pass: A ranked shortlist"), "the assumptions follow the criteria");
  assert.deepEqual(lines.slice(start, start + 6), [
    "Assumptions:",
    "  a1 assumed plan intent-check: Statement a1.",
    "  a2 unchecked detail member: The tests cover the path.",
    "Open questions:",
    "  q1 open waits: Ship the sample?",
    "  q2 open: Keep the old index?",
  ], "both lists print in record order, a newline becomes a space, and only open questions print");
  assert.ok(!lines.some(line => line.includes("Done already?")), "an answered question is not listed");

  const empty = objectiveRecordLines(base, G);
  assert.ok(empty.includes("Assumptions: none"));
  assert.ok(empty.includes("Open questions: none"));
});

test("the command reads a version and maps each error", async () => {
  const plain = fakeApi();
  await handleGoalClientCommand(["record", G], {}, plain.api);
  assert.deepEqual(plain.paths, [`/goals/${G}/record`]);

  const versioned = fakeApi();
  await handleGoalClientCommand(["record", G], { "--version": "2" }, versioned.api);
  assert.deepEqual(versioned.paths, [`/goals/${G}/record?version=2`]);

  const json = fakeApi();
  const jsonLogs = await captureLogs(() => handleGoalClientCommand(["record", G], { "--json": true }, json.api));
  assert.equal(JSON.parse(jsonLogs.join("\n")).version, 2);

  const cases: { fault: Fault; text: string }[] = [
    { fault: { status: 404, code: "goal-not-found" }, text: "No goal has this ID." },
    { fault: { status: 404, code: "objective-version-not-found" }, text: "The record has no version 2." },
    { fault: { status: 409, code: "objective-version-unavailable" }, text: "This host cannot rebuild version 2 of the record." },
    { fault: { status: 409, code: "objective-source-invalid" }, text: "This goal's fields do not fit an objective record. The goal works as before, without one." },
    { fault: { status: 409, code: "objective-record-invalid" }, text: "The stored objective record cannot be read. The host keeps it unchanged." },
    { fault: { status: 409, code: "objective-record-newer" }, text: "A newer host wrote this objective record. Upgrade the host to read it." },
    { fault: { status: 404, code: "objective-record-absent" }, text: "This goal has no objective record yet." },
    { fault: { status: 400 }, text: "The host refused the record query." },
    { fault: { status: 404 }, text: "This host has no objective records. Upgrade the host." },
  ];
  for (const { fault, text } of cases) {
    const { api } = fakeApi(fault);
    await assert.rejects(handleGoalClientCommand(["record", G], { "--version": "2" }, api), { message: text });
  }

  const unknown = fakeApi({ status: 500 });
  await assert.rejects(handleGoalClientCommand(["record", G], {}, unknown.api), { status: 500 });

  for (const positional of [["record"], ["record", G, "x"]]) {
    const { api, paths } = fakeApi();
    await assert.rejects(handleGoalClientCommand(positional, {}, api), { message: GOAL_RECORD_USAGE });
    assert.deepEqual(paths, []);
  }

  for (const bad of ["0", "x"]) {
    const { api, paths } = fakeApi();
    await assert.rejects(handleGoalClientCommand(["record", G], { "--version": bad }, api), { message: "Give --version as a whole number of 1 or more." });
    assert.deepEqual(paths, []);
  }
});

test("a correction reads the version, then posts once", () => withTempDir(async dir => {
  const retire = fakeApi();
  const logs = await captureLogs(() => handleGoalClientCommand(["record", G, "retire", "c1"], {}, retire.api));
  assert.deepEqual(retire.paths, [`/goals/${G}/record`, `/goals/${G}/record`]);
  assert.deepEqual(retire.calls.map(call => call.method), ["GET", "POST"]);
  const body = retire.calls[1].body as { requestId: string; version: number; ops: unknown };
  assert.match(body.requestId, UUID);
  assert.deepEqual({ ...body, requestId: undefined }, { requestId: undefined, version: 3, ops: [{ op: "criterion.retire", id: "c1" }] });
  assert.equal(logs[0], `Record version 3.`);
  assert.equal(logs[1], `Goal ${G} · record version 2 of 3 · rebuilt · digest abcdef012345`);

  const pinned = fakeApi();
  await handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, pinned.api);
  assert.deepEqual(pinned.calls.map(call => call.method), ["POST"]);
  assert.deepEqual(pinned.calls[0].body, { requestId: R, version: 3, ops: [{ op: "criterion.retire", id: "c1" }] });

  const confirm = fakeApi();
  await handleGoalClientCommand(["record", G, "confirm", "c2"], { "--version": "3", "--request-id": R }, confirm.api);
  assert.deepEqual(confirm.calls[0].body, { requestId: R, version: 3, ops: [{ op: "criterion.confirm", id: "c2" }] });

  const json = fakeApi();
  const jsonLogs = await captureLogs(() => handleGoalClientCommand(["record", G, "confirm", "c2"], { "--version": "3", "--json": true }, json.api));
  assert.equal(JSON.parse(jsonLogs.join("\n")).version, 2);

  const file = join(dir, "ops.json");
  writeFileSync(file, JSON.stringify({ ops: [{ op: "criterion.confirm", id: "c2" }, { op: "criterion.retire", id: "c3" }] }));
  const fromFile = fakeApi();
  await handleGoalClientCommand(["record", G, "apply"], { "--version": "3", "--request-id": R, "--file": file }, fromFile.api);
  assert.deepEqual(fromFile.calls.map(call => call.method), ["POST"]);
  assert.deepEqual(fromFile.calls[0].body, { requestId: R, version: 3, ops: [{ op: "criterion.confirm", id: "c2" }, { op: "criterion.retire", id: "c3" }] });
}));

test("a correction file is checked before anything is sent", () => withTempDir(async dir => {
  const large = join(dir, "large.json");
  writeFileSync(large, " ".repeat(FILE_BYTES + 1));
  const notJson = join(dir, "not-json.json");
  writeFileSync(notJson, "{ ops: ");
  const unknownKey = join(dir, "unknown-key.json");
  writeFileSync(unknownKey, JSON.stringify({ ops: [
    { op: "criterion.confirm", id: "c1" },
    { op: "criterion.retire", id: "c2" },
    { op: "criterion.retire", id: "c3", secretNote: "x" },
  ] }));
  const cases: { file: string; message: string }[] = [
    { file: large, message: "The correction file is over 64 KiB. Nothing was sent." },
    { file: notJson, message: "The correction file is not JSON. Nothing was sent." },
    { file: unknownKey, message: "Correction op 2 is invalid. Nothing was sent." },
  ];
  for (const { file, message } of cases) {
    const { api, paths } = fakeApi();
    await assert.rejects(handleGoalClientCommand(["record", G, "apply"], { "--version": "3", "--request-id": R, "--file": file }, api), { message });
    assert.deepEqual(paths, []);
  }
  assert.throws(() => readCorrectionFile(unknownKey), { message: "Correction op 2 is invalid. Nothing was sent." });

  const { api, paths } = fakeApi();
  await assert.rejects(handleGoalClientCommand(["record", G, "apply"], { "--version": "3", "--request-id": R }, api), { message: GOAL_RECORD_USAGE });
  assert.deepEqual(paths, []);
}));

const CORRECTION_SENTENCES: { code: string; status: number; message: string }[] = [
  { code: "objective-prompts-off", status: 409, message: "Turn on objective prompts for this goal's project before changing its criteria." },
  { code: "objective-op-invalid", status: 400, message: "The correction is invalid." },
  { code: "objective-op-target", status: 409, message: "A correction names a criterion that is missing or in another state." },
  { code: "objective-op-c0", status: 409, message: "Criterion c0 is the goal's success text and cannot be edited or retired." },
  { code: "objective-op-refused", status: 409, message: "The corrected record would be invalid, so nothing was changed." },
  { code: "objective-version-stale", status: 409, message: "The record changed since it was read. Read it again and resend the correction." },
  { code: "objective-criterion-misfit", status: 400, message: "A criterion's producer or threshold does not fit its check." },
  { code: "objective-criterion-too-large", status: 400, message: "A criterion is over 2,048 bytes." },
  { code: "objective-command-unknown", status: 400, message: "A command criterion must name one of the project's configured checks." },
  { code: "objective-secret", status: 400, message: "A criterion looks like it holds a secret, so nothing was changed." },
  { code: "objective-criteria-limit", status: 409, message: "A record holds at most 8 active criteria and 64 in all." },
  { code: "objective-too-large", status: 409, message: "The corrected record would be over its size limit." },
  { code: "objective-log-full", status: 409, message: "The record's log is full. Start a new goal with consolidated criteria." },
  { code: "objective-digest-too-large", status: 409, message: "The active criteria would be over the 6 KiB prompt digest." },
  { code: "goal-not-found", status: 404, message: "No goal has this ID." },
  { code: "objective-record-absent", status: 404, message: "This goal has no objective record yet." },
  { code: "objective-source-invalid", status: 409, message: "This goal's fields do not fit an objective record. The goal works as before, without one." },
  { code: "objective-record-invalid", status: 409, message: "The stored objective record cannot be read. The host keeps it unchanged." },
  { code: "objective-record-newer", status: 409, message: "A newer host wrote this objective record. Upgrade the host to read it." },
];

test("correction errors map to sentences", async () => {
  for (const { code, status, message } of CORRECTION_SENTENCES) {
    const { api, paths } = fakeApi({ status, code }, true);
    await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, api), { message });
    assert.deepEqual(paths, [`/goals/${G}/record`]);
  }

  const older = fakeApi({ status: 404 }, true);
  await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, older.api), { message: "This host does not accept corrections. Upgrade the host." });
  const codedMissing = fakeApi({ status: 404, code: "route-not-found" }, true);
  await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, codedMissing.api), { message: "This host does not accept corrections. Upgrade the host." });

  const invalidId = fakeApi();
  await assert.rejects(handleGoalClientCommand(["record", G, "retire", "C1"], { "--version": "3", "--request-id": R }, invalidId.api), { message: "The correction is invalid." });
  assert.deepEqual(invalidId.paths, []);

  const forbidden = fakeApi({ status: 403 }, true);
  await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, forbidden.api), { message: "Corrections need an owner device key." });

  const conflict = fakeApi({ status: 409, code: "request-conflict" }, true);
  await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, conflict.api), { message: "This request ID was used for another correction. Leave out --request-id to send a new one." });

  const retry = `The correction may have been applied. Retry it safely with: infinite goal record ${G} retire c1 --version 3 --request-id ${R}`;
  for (const failure of [new Error("fetch failed"), { status: 500 }]) {
    const { api } = fakeApi(failure, true);
    await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, api), { message: retry });
  }

  const unknown = fakeApi({ status: 400 }, true);
  await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": R }, unknown.api), { message: "The host refused the correction." });

  const badId = fakeApi();
  await assert.rejects(handleGoalClientCommand(["record", G, "retire", "c1"], { "--version": "3", "--request-id": "not-a-uuid" }, badId.api), { message: "Give --request-id as a UUID." });
  assert.deepEqual(badId.paths, []);
});

test("goal options parse", async () => {
  const parsed = parseClientArgs(["goal", "record", G, "--version", "2", "--json"]);
  assert.equal(parsed.command, "goal");
  assert.deepEqual(parsed.args, ["record", G]);
  assert.equal(parsed.options["--version"], "2");
  assert.equal(clientCommandCandidate(["--version", "2", "goal"]), "goal");

  const retire = parseClientArgs(["goal", "record", G, "retire", "c1", "--version", "3", "--request-id", R]);
  assert.deepEqual(retire.args, ["record", G, "retire", "c1"]);
  assert.equal(retire.options["--request-id"], R);
  const applied = parseClientArgs(["goal", "record", G, "apply", "--file", "ops.json"]);
  assert.deepEqual(applied.args, ["record", G, "apply"]);
  assert.equal(applied.options["--file"], "ops.json");

  for (const positional of [["record", G, "retire", "c1", "x"], ["record", G, "retire"], ["record", G, "apply", "c1"]]) {
    const { api, paths } = fakeApi();
    await assert.rejects(handleGoalClientCommand(positional, { "--version": "3", "--request-id": R, "--file": "ops.json" }, api), { message: GOAL_RECORD_USAGE });
    assert.deepEqual(paths, []);
  }
  const readWithFlag = fakeApi();
  await assert.rejects(handleGoalClientCommand(["record", G], { "--request-id": R }, readWithFlag.api), { message: GOAL_RECORD_USAGE });
  assert.deepEqual(readWithFlag.paths, []);
});

test("the CLI records owner results", async () => {
  const set = fakeApi();
  await handleGoalClientCommand(["record", G, "set-assumption", "a4", "verified"], { "--request-id": R }, set.api);
  assert.deepEqual(set.calls.map(call => call.method), ["GET", "POST"]);
  assert.deepEqual(set.calls[1].body, { requestId: R, version: 3, ops: [{ op: "assumption.set", id: "a4", status: "verified" }] });

  const rate = fakeApi();
  await handleGoalClientCommand(["record", G, "rate", "quality", "3.5"], { "--version": "3", "--request-id": R }, rate.api);
  assert.deepEqual(rate.calls.map(call => call.method), ["POST"]);
  assert.deepEqual(rate.calls[0].body, { requestId: R, version: 3, ops: [{ op: "rating.record", subject: "quality", score: 3.5 }] });

  const scoreUsage = "Give SCORE as a number from 1 to 5 in halves, such as 3 or 3.5.";
  const usageCases: { positional: string[]; message: string }[] = [
    { positional: ["record", G, "rate", "quality", "6"], message: scoreUsage },
    { positional: ["record", G, "rate", "quality", "3.3"], message: scoreUsage },
    { positional: ["record", G, "rate", "quality", "5.5"], message: scoreUsage },
    { positional: ["record", G, "set-assumption", "a4", "assumed"], message: GOAL_RECORD_USAGE },
    { positional: ["record", G, "set-assumption", "a4", "verified", "extra"], message: GOAL_RECORD_USAGE },
    { positional: ["record", G, "rate", "quality", "3", "extra"], message: GOAL_RECORD_USAGE },
  ];
  for (const { positional, message } of usageCases) {
    const { api, paths } = fakeApi();
    await assert.rejects(handleGoalClientCommand(positional, { "--version": "3", "--request-id": R }, api), { message });
    assert.deepEqual(paths, [], positional.join(" "));
  }

  const noHead = fakeApi({ status: 409, code: "objective-rating-no-head" }, true);
  await assert.rejects(handleGoalClientCommand(["record", G, "rate", "quality", "3"], { "--version": "3", "--request-id": R }, noHead.api), { message: "The goal has no reviewed cycle to rate yet." });

  const register = {
    ...view(),
    record: {
      ...view().record,
      assumptions: [
        { id: "a4", statement: "Statement a4.", status: "verified", origin: "owner", criticality: "detail", refutedBy: "x", evidence: [`owner:${R}`], proposals: [], test: { kind: "owner" }, ownerPinned: true },
        { id: "a2", statement: "Statement a2.", status: "refuted", origin: "intent-check", criticality: "plan", refutedBy: "x", evidence: ["plan:x", "receipt:run-1:1:a2"], proposals: [], test: { kind: "command", command: "c".repeat(64) } },
        { id: "a3", statement: "Statement a3.", status: "assumed", origin: "intent-check", criticality: "plan", refutedBy: "x", evidence: ["plan:x"], proposals: [], test: { kind: "owner" } },
        { id: "a5", statement: "Statement a5.", status: "verified", origin: "intent-check", criticality: "plan", refutedBy: "x", evidence: [`owner:${R}`, "receipt:run-1:1:a5"], proposals: [], test: { kind: "command", command: "c".repeat(64) }, ownerPinned: true },
        { id: "a6", statement: "Statement a6.", status: "refuted", origin: "intent-check", criticality: "outcome", refutedBy: "x", evidence: ["plan:x", `rating:${R}`], proposals: [], test: { kind: "owner", rating: { subject: "quality", below: 3 } } },
      ],
    },
  } as unknown as ObjectiveRecordView;
  const lines = objectiveRecordLines(register, G);
  assert.ok(lines.includes(`  a4 verified pinned detail owner [owner:${R}]: Statement a4.`), "an owner result shows its pin and handle");
  assert.ok(lines.includes("  a2 refuted plan intent-check [receipt:run-1:1:a2]: Statement a2."), "a receipt handle shows on its line");
  assert.ok(lines.includes("  a3 assumed plan intent-check: Statement a3."), "a handle of another prefix does not show");
  assert.ok(lines.includes("  a5 verified pinned plan intent-check [receipt:run-1:1:a5]: Statement a5."), "of two shown handles, the later one prints");
  assert.ok(lines.includes(`  a6 refuted outcome intent-check [rating:${R}]: Statement a6.`), "a rating handle shows on its line");
});

test("goal verdicts prints the labels", async () => {
  const response = {
    verdicts: [{
      cycle: 1, teamId: "t1", verdictId: R, kind: "reviewed", head: "a".repeat(40), at: AT,
      label: "Agent assessment, provisional", result: "not-met", evaluatorResult: "met", differs: true,
      counts: { met: 1, notMet: 1, inconclusive: 0, pendingOwner: 0 }, progress: 1,
      owner: { result: "not-achieved", agrees: true },
      criteria: [
        { id: "c0", producer: "host", state: "met", label: "host receipt", receipt: { handle: "receipt:r1", outcome: "pass" } },
        { id: "c2", producer: "owner", state: "met", label: "your rating" },
        { id: "c1", producer: "evaluator", state: "not-met", label: "agent assessment", handles: ["file:a.ts"], note: "SECRET-NOTE" },
      ],
      detail: "available",
    }],
  };
  const paths: string[] = [];
  const api: Api = {
    async json<T = unknown>(path: string): Promise<T> {
      paths.push(path);
      return response as T;
    },
  };
  const logs = await captureLogs(() => handleGoalClientCommand(["verdicts", G], {}, api));
  assert.deepEqual(paths, [`/goals/${G}/verdicts`]);
  const text = logs.join("\n");
  assert.ok(text.includes("Agent assessment, provisional"));
  assert.ok(text.includes("host receipt"));
  assert.ok(text.includes("agent assessment"));
  assert.ok(text.includes("your rating"));
  assert.ok(!text.includes("SECRET-NOTE"), "the text form prints no note");
  const jsonLogs = await captureLogs(() => handleGoalClientCommand(["verdicts", G], { "--json": true }, api));
  const printed = JSON.parse(jsonLogs.join("\n")) as typeof response;
  assert.equal(printed.verdicts.length, 1);
  assert.equal(printed.verdicts[0].criteria[2].note, "SECRET-NOTE");
});

test("goal relay inspection issues only owner GET requests and keeps private evidence in JSON", () => withTempDir(async dir => {
  const root = `/api/goals/${G}/relay`;
  const evaluator = "protected/a b&c#%.mjs";
  const calibrationPath = `${root}/calibration?evaluator=protected%2Fa%20b%26c%23%25.mjs`;
  const decision = { goalId: G, requestId: R, version: 1, revision: 1, mode: "auto", profileDigest: "a".repeat(64) };
  const journal = {
    mode: "auto", version: 1, profileDigest: decision.profileDigest, eligibleBoundaries: 2, applied: 1, simulatedUses: 1,
    recent: [
      { ...decision, cycle: 1, started: true, proposed: "ordinary", effective: "ordinary", reason: "progress" },
      { ...decision, cycle: 2, started: true, mode: "shadow", proposed: "clean", effective: "ordinary", reason: "eligible", use: "simulated" },
      { ...decision, cycle: 3, revision: 2, started: true, proposed: "clean", effective: "clean", reason: "eligible", use: "applied" },
    ],
    pending: { ...decision, cycle: 4, revision: 3, proposed: "clean", effective: "clean", reason: "eligible" },
  };
  const observed = {
    reason: "observed", fields: { evaluator, inputs: ["protected/private-input"], command: "b".repeat(64), unit: "ms", name: "private-metric" },
    baseline: "c".repeat(40), teamIds: [G, R], measurements: [{ checkId: G, value: 100 }, { checkId: R, value: 103 }], observedDifference: 3,
  };
  let response: unknown = journal;
  let status = 200;
  const requests: { method: string | undefined; url: string | undefined; authorization: string | undefined; body: string }[] = [];
  const token = "x".repeat(32);
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => body += chunk);
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(response));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const config = join(dir, "client.json");
    const origin = `http://127.0.0.1:${address.port}`;
    writeFileSync(config, JSON.stringify({ origin, token }), { mode: 0o600 });
    const invoke = (...args: string[]) => captureLogs(() => handleClientCommand(["--client-config", config, "goal", "relay", G, ...args]));
    const human = (await invoke()).join("\n");
    assert.match(human, /Recorded optimization relay mode auto/);
    assert.match(human, /applied 1 · simulated 1/);
    assert.match(human, /Cycle 1 · ordinary handoff · Metric has made progress/);
    assert.match(human, /Cycle 2 · ordinary handoff \(clean handoff simulated\)/);
    assert.match(human, /Cycle 3 · clean handoff applied/);
    assert.match(human, /Pending cycle 4 · auto · proposed clean · planned clean handoff/);
    for (const secret of [G, R, decision.profileDigest]) assert.ok(!human.includes(secret));
    assert.deepEqual(JSON.parse((await invoke("--json")).join("\n")), journal);

    response = observed;
    const calibration = (await invoke("--evaluator", evaluator)).join("\n");
    assert.match(calibration, /observed two measurements/);
    assert.match(calibration, /The owner sets the tolerance/);
    assert.match(calibration, /Baseline measurements 100 ms, 103 ms · observed difference 3 ms/);
    for (const secret of [G, R, evaluator, observed.fields.inputs[0], observed.fields.command, observed.fields.name, observed.baseline]) assert.ok(!calibration.includes(secret));
    assert.deepEqual(JSON.parse((await invoke("--evaluator", evaluator, "--json")).join("\n")), observed);

    response = { ...observed, fields: { ...observed.fields, unit: "PRIVATE-UNIT\n" } };
    const invalidUnit = (await invoke("--evaluator", evaluator)).join("\n");
    assert.match(invalidUnit, /Calibration unavailable.*unit is invalid/);
    assert.doesNotMatch(invalidUnit, /PRIVATE-UNIT/);
    response = { reason: "baseline-changed" };
    assert.match((await invoke("--evaluator", evaluator)).join("\n"), /Calibration unavailable.*Baseline changed/);
    response = { mode: "off" };
    assert.match((await invoke()).join("\n"), /relay is off/);
    assert.deepEqual(requests, [root, root, calibrationPath, calibrationPath, calibrationPath, calibrationPath, root].map(url => ({
      method: "GET", url, authorization: `Bearer ${token}`, body: "",
    })));

    const errors: string[] = [];
    const originalError = console.error, originalExit = process.exitCode;
    console.error = (...values: unknown[]) => errors.push(values.join(" "));
    try {
      const cases = [
        { status: 403, reply: { error: "PRIVATE-DETAIL" }, args: [] as string[], expected: /owner device key/ },
        { status: 404, reply: { code: "route-not-found" }, args: ["--evaluator", evaluator], expected: /Upgrade the host/ },
        { status: 404, reply: { code: "goal-not-found" }, args: [], expected: /No goal has this ID/ },
      ];
      for (const entry of cases) {
        status = entry.status;
        response = entry.reply;
        assert.deepEqual(await invoke(...entry.args), []);
        assert.equal(process.exitCode, 1);
        assert.match(errors.at(-1)!, entry.expected);
        assert.doesNotMatch(errors.at(-1)!, /PRIVATE-DETAIL/);
      }
      assert.deepEqual(requests.slice(7), [root, calibrationPath, root].map(url => ({ method: "GET", url, authorization: `Bearer ${token}`, body: "" })));
      writeFileSync(config, JSON.stringify({ origin, token, relay: { machineId: G } }), { mode: 0o600 });
      assert.deepEqual(await invoke(), []);
      assert.equal(process.exitCode, 1);
      assert.match(errors.at(-1)!, /direct connection/);
      assert.equal(requests.length, 10);
    } finally { console.error = originalError; process.exitCode = originalExit; }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}));

test("goal relay rejects invalid paths, flags and arguments before calling the host", async () => {
  const { api, calls } = fakeApi();
  const invalidPaths = ["", ".", "../evaluator", "/evaluator", "a/../b", "a//b", "a/.git/b", "a\\b", "a/*", "a?b", "a:b", "a\nb", "a\0b", "a".repeat(301)];
  for (const evaluator of invalidPaths) {
    const parsed = parseClientArgs(["goal", "relay", G, "--evaluator", evaluator]);
    await assert.rejects(handleGoalClientCommand(parsed.args, parsed.options, api), /repository-relative path/);
  }
  for (const flag of ["--file", "--request-id", "--version", "--project"]) {
    const parsed = parseClientArgs(["goal", "relay", G, flag, "value"]);
    await assert.rejects(handleGoalClientCommand(parsed.args, parsed.options, api), /Usage: infinite goal relay/);
  }
  for (const args of [["relay"], ["relay", ".."], ["relay", G, "apply"]]) {
    await assert.rejects(handleGoalClientCommand(args, {}, api), /Usage: infinite goal relay/);
  }
  assert.throws(() => parseClientArgs(["goal", "relay", G, "--evaluator"]), /incomplete Infinite option/);
  assert.throws(() => parseClientArgs(["goal", "relay", G, "--evaluator", "--json"]), /Missing option value before --json/);
  assert.throws(() => parseClientArgs(["goal", "record", G, "--evaluator", "check.mjs"]), /applies to infinite goal relay/);
  assert.deepEqual(calls, []);
});
