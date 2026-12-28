import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { detectPrompt, dialogCommand, oneShotPermissionOption, ownerOnlyPrompt, PARTIAL_REQUEST, type Attention, type Prompt } from "@infinite/attention";
import { Manager } from "../packages/host/src/manager.js";
import { agentAcceptOption, isCollapsedPermissionPrompt, oneShotRejectOption, permissionEvidenceHash, permissionRequestShape } from "../packages/host/src/team-permissions.js";
import { permissionChoices } from "../packages/host/src/permission-session-requests.js";
import type { Config, ControlLease, Session } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { promptOwner } from "../packages/host/src/notifier.js";
import { promptSummary } from "../apps/mobile/src/components/promptSummary.js";
import { waitFor } from "./helpers.js";
import { fixture } from "./terminal-worker-fixture.js";

const HEADING = "  Would you like to run the following command?";
const OPTIONS = ["› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "", "  Press enter to confirm or esc to cancel"];
const dialog = (...command: string[]) => [HEADING, "", "  Environment: local", "", ...command.map((row) => row && `  ${row}`), "", ...OPTIONS];
const read = (lines: string[]) => {
  const prompt = detectPrompt(lines, "codex");
  assert.ok(prompt);
  return prompt;
};
const answerable = (lines: string[]): Prompt => {
  const { fingerprint: _fingerprint, blockStart: _start, blockEnd: _end, ...prompt } = read(lines);
  return { ...prompt, id: 1, source: "screen", hash: "a".repeat(64) };
};

test("two Codex commands that differ anywhere above the options are two requests", () => {
  const middles: [string, string[]][] = [
    ["a row shaped like an option", ["1. x"]],
    ["a row shaped like a selected option", ["› 1. Yes, proceed"]],
    ["the top of a box", ["╭──────╮"]],
    ["a rule", ["────────────────"]],
    ["a blank row", [""]],
    ["a row shaped like the working indicator", ["• Working (staging)"]],
    ["more rows than the old header limit", Array.from({ length: 20 }, (_, index) => `echo ${index}`)],
  ];
  for (const [name, middle] of middles) {
    const one = read(dialog("$ cat report-1 <<EOF", ...middle, "EOF"));
    const two = read(dialog("$ cat report-2 <<EOF", ...middle, "EOF"));
    assert.notEqual(one.fingerprint, two.fingerprint, name);
    assert.match(one.detail ?? "", /report-1/, name);
    assert.equal(one.title, HEADING.trim(), name);
  }
  assert.notEqual(read(dialog("$ cat <<EOF", "• Working (staging)", "EOF")).fingerprint, read(dialog("$ cat <<EOF", "• Working (production)", "EOF")).fingerprint);
  assert.notEqual(read(dialog("$ printf 'a", "b'")).fingerprint, read(dialog("$ printf 'a", "", "b'")).fingerprint);
});

test("every visible row above the options of a Codex request counts in its identity", () => {
  const rows = ["", "  $ cat a <<EOF", "  cat <<EOF > staging.txt", "  EOF", "  echo", "  echo echo", "  npm run build", "  ───────────", "  ╭──────╮", "  1. x",
    "› 1. Yes, proceed (y)", HEADING, "  Would you like to send a report", "  Would you like to grant these permissions?", "• Working (staging)", "  • Working (staging)", "  ◦ Working (staging)", "[… 40 lines]"];
  const seed = 708;
  let state = seed;
  const next = (size: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % size;
  };
  const visible = (above: string[]) => above.join("\n").replace(/^\n+|\n+$/g, "");
  const seen = new Map<string, string>();
  for (let round = 0; round < 4000; round += 1) {
    const above = Array.from({ length: 1 + next(7) }, () => rows[next(rows.length)]!);
    const { fingerprint } = read([...above, "", ...OPTIONS]);
    assert.equal(seen.get(fingerprint) ?? visible(above), visible(above), `seed ${seed}, round ${round}`);
    seen.set(fingerprint, visible(above));
  }
  assert.ok(seen.size > 2500, `${seen.size} different screens`);
});

test("a running tool that blinks above a Codex request does not change the request", () => {
  const blink = (mark: string) => read([`${mark} Running npm test`, "", ...dialog("$ npm test")]).fingerprint;
  assert.equal(blink("◦"), blink("•"));
  for (const above of [["Would you like to run this"], ["$ ls"]]) {
    const card = (mark: string) => read([...above, `${mark} Running ls .`, "", ...dialog("$ npm test")]);
    assert.deepEqual(card("◦"), card("•"));
  }
});

test("a heading inside a command does not stand in for a heading that scrolled away", () => {
  const cut = (...rows: string[]) => read([...rows.map((row) => row && `  ${row}`), "", ...OPTIONS]);
  for (const [name, rows] of [
    ["the command opener is still visible", (file: string) => [`$ cat ${file} <<EOF`, "", "Would you like to grant these permissions?", "EOF"]],
    ["a rule follows an opener without a prompt sign", (file: string) => [`cat ${file} <<EOF`, "───────────", "Would you like to grant these permissions?", "EOF"]],
    ["the opener contains a box character", (file: string) => [`cat > ${file} <<EOF # ┌`, "Would you like to grant these permissions?", "EOF"]],
    ["only the rows after the opener are visible", (file: string) => [`cat ${file}`, "Would you like to grant these permissions?", "EOF"]],
  ] as [string, (file: string) => string[]][]) {
    assert.notEqual(cut(...rows("a")).fingerprint, cut(...rows("b")).fingerprint, name);
    assert.ok(cut(...rows("a")).detail?.startsWith(PARTIAL_REQUEST), name);
    assert.match(cut(...rows("a")).detail ?? "", /cat (?:> )?a/, name);
  }
});

test("earlier output that quotes a heading leaves a question alone", () => {
  const asked = read([HEADING, "", "• Some earlier output", "", "╭──────╮", "Implement this plan?", "", "› 1. Yes, implement this plan", "  2. No, stay in Plan mode"]);
  assert.deepEqual([asked.title, asked.kind], ["Implement this plan?", "question"]);
});

test("a Codex question that starts like an approval keeps its own words", () => {
  const ask = (place: string) => read([`Would you like to send the report to ${place}?`, "", "› 1. Yes", "  2. Skip"]);
  assert.equal(ask("staging").title, "Would you like to send the report to staging?");
  assert.notEqual(ask("staging").fingerprint, ask("production").fingerprint);
});

test("a Codex request keeps the blank rows and indents of its command", () => {
  const prompt = read(dialog("$ python3 - <<EOF", "if ready:", "", "    go()", "EOF"));
  assert.equal(prompt.detail, "Environment: local\n$ python3 - <<EOF\nif ready:\n\n    go()\nEOF");
  assert.equal(prompt.kind, "permission");
});

test("a Codex request says when part of it is missing", () => {
  const starts = (lines: string[]) => read(lines).detail?.startsWith(PARTIAL_REQUEST) ?? false;
  assert.equal(starts(dialog("$ npm test")), false);
  assert.equal(starts(dialog("$ npm test", "[… 40 lines] ⌃a view all")), true);
  assert.equal(starts(dialog("$ npm test", "[… 40 lines]", "⌃a view all")), true);
  assert.equal(starts(dialog("$ npm test", "[... 12 lines] Ctrl+A to view all")), true);
  assert.equal(starts(dialog(`$ echo ${"x".repeat(2100)}`)), true);
  assert.equal(starts(["  tail of a long command", "", ...OPTIONS]), true);
  const run = read(["  Would you like to send a report", "  EOF", "  echo", "  echo npm run build", "", ...OPTIONS]);
  assert.deepEqual([run.title, run.detail], ["Would you like to send a report", `${PARTIAL_REQUEST}\nEOF\necho\necho npm run build`]);
  assert.equal(read(['  Do you want to approve network access to', '  "example.test"?', "", ...OPTIONS]).title, 'Do you want to approve network access to "example.test"?');
  assert.equal(starts([...dialog("$ npm test").slice(0, 5), "", ...dialog("$ npm run deploy")]), true);
  assert.match(read([HEADING, "", "  $ npm test", "", ...dialog("$ npm run deploy")]).detail ?? "", /npm test[\s\S]*npm run deploy/);
  assert.match(read([HEADING, "", "  Reason: the first request", "", ...dialog("$ npm test")]).detail ?? "", /the first request[\s\S]*npm test/);
  assert.equal(read(["  tail one", "", ...OPTIONS]).kind, "permission");
});

test("every known Codex request opens at its own heading", () => {
  for (const heading of [
    "Would you like to run the following command?", "Would you like to send input to a running command?",
    'Do you want to approve network access to "example.test"?', "Would you like to grant these permissions?",
    "Would you like to make the following edits?", "Codex cannot display this form from files.",
  ]) {
    const prompt = read(["• earlier output", "", `  ${heading}`, "", "  Reason: is this fine?", "", ...OPTIONS]);
    assert.deepEqual([prompt.title, prompt.detail, prompt.kind], [heading, "Reason: is this fine?", "permission"]);
  }
});

test("no automated decider finds an option on an owner-only request", () => {
  const open = answerable(dialog("$ npm run check"));
  const owned: Prompt = { ...open, ownerOnly: true };
  const folded = answerable(dialog("$ npm run check", "[… 40 lines] ⌃a view all"));
  assert.equal(dialogCommand(open), "npm run check");
  assert.equal(oneShotPermissionOption(open), 0);
  assert.equal(ownerOnlyPrompt(open), false);
  assert.equal(ownerOnlyPrompt(owned), true);
  assert.equal(oneShotPermissionOption(owned), undefined);
  assert.equal(agentAcceptOption(owned), undefined);
  assert.equal(oneShotRejectOption(owned), undefined);
  assert.deepEqual([permissionChoices(owned).accept, permissionChoices(owned).reject], [undefined, undefined]);
  for (const shape of [permissionRequestShape(owned), permissionChoices(owned).shape])
    assert.deepEqual([shape.oneShotAccept, shape.oneShotReject, shape.persistentOnly], [false, false, true]);
  assert.equal(isCollapsedPermissionPrompt({ ...folded, ownerOnly: true }), false);
});

test("the manager refuses every automated answer to a Codex session before it contacts the session", async () => {
  mkdirSync(".local", { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(".local", "co-"));
  try {
    const stateDir = join(root, "state"), runDir = join(root, "r"), key = Buffer.alloc(32, 7), id = randomUUID(), cwd = realpathSync(root);
    const team = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer" as const };
    mkdirSync(runDir);
    mkdirSync(join(stateDir, "sessions", id), { recursive: true });
    const session = {
      id, team, provider: "codex", title: "Session", projectId: "fixture", cwd, createdAt: "t", status: "running", contextVersion: 0, context: "", initialPrompt: "",
      runtime: { id: randomUUID(), location: "cloud", transport: "pty" },
    } as Session;
    writeSealed(join(stateDir, "sessions", id, "meta.sealed"), key, `${id}:meta`, { session, fingerprint: "fixture" });
    const manager = new Manager({ stateDir, runDir, enableDemo: true, projects: [], agents: {} } as unknown as Config, key);
    const refused = { message: "Only the owner can answer a Codex request", status: 403 };
    await assert.rejects(manager.answerTeamPermission(id, randomUUID(), team, {} as never), refused);
    await assert.rejects(manager.answerSessionPermission(id, {} as never), refused);
    await assert.rejects(manager.answerAgentPermission(id, team, {} as never), refused);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a live Codex request takes the owner's answer and no automated one", { timeout: 40_000 }, async () => {
  const team = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer" as const, taskId: "task-owner" };
  const start = async (assignment?: typeof team) => {
    const worker = await fixture("codex", "", assignment);
    const show = async (lines: string[], text: string) => {
      await worker.command(`show ${JSON.stringify(lines)}`);
      const state = await waitFor(() => worker.call({ op: "state" }), next => next.attention.state === "needs-you" && Boolean(next.attention.prompt?.detail?.includes(text)));
      return state.attention.prompt!;
    };
    const intents = () => worker.events().filter(event => event.type === "input-intent" && event.data.op !== "raw").length;
    return { worker, show, intents };
  };
  const member = await start(team);
  try {
    const prompt = await member.show(dialog("$ npm run check"), "npm run check");
    assert.equal(prompt.ownerOnly, true);
    const decisionId = randomUUID(), actor = { id: `team-permission:${decisionId}`, label: "Team permission" };
    const lease = await member.worker.call<ControlLease>({ op: "control", action: "claim", actor });
    await assert.rejects(member.worker.call({
      op: "team-answer", requestId: randomUUID(), decisionId, coordinatorMemberId: randomUUID(), targetSessionId: member.worker.id,
      assignment: team, targetCwd: member.worker.cwd, expiresAt: new Date(Date.now() + 60_000).toISOString(), policyHash: "a".repeat(64),
      promptId: prompt.id, promptHash: prompt.hash!, evidenceHash: permissionEvidenceHash(prompt), option: 0, actor, leaseId: lease.id,
    }), { code: "unsupported" });
    assert.equal(member.intents(), 0);
  } finally { await member.worker.stop(); }

  const plain = await start();
  try {
    const prompt = await plain.show(dialog("$ cat report-1 <<EOF", "1. x", "EOF"), "report-1");
    const decisionId = randomUUID(), actor = { id: `session-permission:${decisionId}`, label: "Session permission" };
    const lease = await plain.worker.call<ControlLease>({ op: "control", action: "claim", actor });
    await assert.rejects(plain.worker.call({
      op: "session-permission-answer", requestId: randomUUID(), decisionId, targetSessionId: plain.worker.id, targetCwd: plain.worker.cwd,
      promptId: prompt.id, promptHash: prompt.hash!, evidenceHash: permissionEvidenceHash(prompt), option: 0, actor, leaseId: lease.id,
    }), { code: "unsupported" });
    await plain.worker.call({ op: "control", action: "release", actor, leaseId: lease.id });

    const shown = await plain.show(dialog("$ cat report-2 <<EOF", "1. x", "EOF"), "report-2");
    assert.notEqual(shown.hash, prompt.hash);
    await assert.rejects(plain.worker.call({ op: "answer", requestId: randomUUID(), promptId: prompt.id, option: 0 }), { code: "prompt-changed" });
    assert.equal(plain.intents(), 0);
    await plain.worker.call({ op: "answer", requestId: randomUUID(), promptId: shown.id, revision: shown.revision, option: 0 });
    assert.equal(plain.intents(), 1);
  } finally { await plain.worker.stop(); }
});

test("an owner-only request never waits for an automated holder", () => {
  const prompt: Prompt = { ...answerable(dialog("$ npm test")), ownerOnly: true };
  const attention = (open: Prompt) => ({ state: "needs-you", prompt: open }) as Attention;
  const holder = { holder: () => "undecided" as const };
  assert.equal(promptOwner({ id: "session", attention: attention(prompt) }, holder), "user");
  assert.equal(promptOwner({ id: "session", attention: attention({ ...prompt, ownerOnly: undefined }) }, holder), "undecided");
});

test("the owner's feedback is not typed into a second Codex request", { timeout: 40_000 }, async () => {
  const worker = await fixture("codex");
  try {
    await worker.command(`queue ${JSON.stringify([dialog("$ npm run first"), dialog("$ npm run second")])}`);
    const open = await waitFor(() => worker.call({ op: "state" }), next => Boolean(next.attention.prompt?.detail?.includes("npm run first")));
    const text = "Use the staging host";
    const answer = { op: "answer" as const, requestId: randomUUID(), promptId: open.attention.prompt!.id, option: 1, text };
    for (const attempt of ["first call", "retry"]) {
      const receipt = await worker.call(answer);
      assert.deepEqual([receipt.state, receipt.result], ["uncertain", "closed"], attempt);
    }
    const next = await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.detail?.includes("npm run second")));
    assert.equal(next.attention.state, "needs-you");
    assert.doesNotMatch(worker.output(), /QUEUE GOT/);
  } finally { await worker.stop(); }
});

test("the phone card offers the full request when it drops a blank row from a command", () => {
  const title = HEADING.trim();
  assert.deepEqual(promptSummary({ title, detail: "$ printf 'a\n\nb'" }), { headline: title, body: "$ printf 'a\nb'", long: true });
  assert.equal(promptSummary({ title, detail: "$ npm test" }).long, false);
  assert.equal(promptSummary({ title, detail: `${PARTIAL_REQUEST}\n$ npm test` }).body.split("\n")[0], PARTIAL_REQUEST);
});
