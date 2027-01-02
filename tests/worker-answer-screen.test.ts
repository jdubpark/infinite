import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { requesterNotice } from "../packages/host/src/permission-policy.js";
import { permissionEvidenceHash } from "../packages/host/src/team-permissions.js";
import type { ControlLease, Receipt } from "../packages/host/src/types.js";
import { waitFor } from "./helpers.js";
import { fixture } from "./terminal-worker-fixture.js";

type Worker = Awaited<ReturnType<typeof fixture>>;
const phone = { id: "phone", label: "Phone" }, laptop = { id: "laptop", label: "Laptop" };
const dialog = (command: string) => ["Bash command", command, "", "Do you want to proceed?", "› 1. Yes", "  2. No, and tell Claude what to do differently (esc)"];

async function answerFirst(pages: string[][], choice: { option: number; text?: string }, meanwhile?: (worker: Worker, leaseId: string, promptId: number) => Promise<unknown>, waits?: Record<number, number>, late?: { key: string; ms: number; echo?: boolean; marker?: number }) {
  const worker = await fixture("demo", "", undefined, { 40: 600, 150: 1200, ...waits });
  try {
    if (late) await worker.command(`late ${JSON.stringify(late)}`);
    await worker.command(`queue ${JSON.stringify(pages)}`);
    const open = await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash));
    const promptId = open.attention.prompt!.id, requestId = randomUUID();
    const claim = () => worker.call<ControlLease>({ op: "control", action: "claim", actor: phone, takeover: true });
    const { id: leaseId } = await claim();
    const answer = () => worker.call<Receipt & { result?: string }>({ op: "answer", requestId, promptId, ...choice, actor: phone, leaseId })
      .then(({ state, result }) => [state, result], (error: Error & { code?: string }) => error.code ?? error.message);
    const [first] = await Promise.all([answer(), meanwhile?.(worker, leaseId, promptId)]);
    const retry = await answer();
    await worker.call({ op: "raw", requestId: randomUUID(), text: ".", actor: phone, leaseId: (await claim()).id });
    const typed = await waitFor(async () => [...worker.output().matchAll(/QUEUE GOT (".*")/g)].map(match => JSON.parse(match[1]) as string).join(""), keys => keys.endsWith("."));
    return { first, retry, typed: typed.slice(0, -1) };
  } finally { await worker.stop(); }
}

for (const [name, next] of Object.entries({
  "another question": ["Overwrite existing configuration? [Y/n]"],
  "another question with the same last line": ["Overwrite existing configuration", "", "Continue? [Y/n]"],
  "a screen without a question": ["Installing"],
  "the same letter on another row": ["Install dependencies", "", "Continue? [Y/n]", "", "  y"],
})) test(`the Enter of a yes-or-no answer is held back when its letter brings up ${name}`, { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([["Install dependencies", "", "Continue? [Y/n]"], next], { option: 0 }),
    { first: "The answer was sent, but its result is unknown: prompt-changed", retry: ["uncertain", "refused"], typed: "" });
});

test("a program that reads one key behind Ok to proceed? (y) gets the letter, and its next question gets no Enter", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([["Need to install the following packages:", "cowsay@1.6.0", "Ok to proceed? (y)"], ["Would remove:", "cowsay.js", "Proceed (Y/n)?"]], { option: 0 }),
    { first: "The answer was sent, but its result is unknown: prompt-changed", retry: ["uncertain", "refused"], typed: "" });
});

test("a release during the arrow keys stops the next arrow", { timeout: 30_000 }, async () => {
  const menu = [...dialog("npm run check").slice(0, -1), "  2. Yes, and don't ask again", "  3. No, and tell Claude what to do differently (esc)"];
  assert.deepEqual(await answerFirst([menu], { option: 2 }, async (worker, leaseId) => {
    await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.includes("QUEUE GOT"));
    await worker.call({ op: "control", action: "release", actor: phone, leaseId });
  }), { first: "control-lost", retry: ["uncertain", "refused"], typed: "\x1b[B" });
});

const trust = (no: string, yes: string) => ["/srv/project", "", "Quick safety check: Is this a project you created or one you trust?", "", `${no} No, exit`, `${yes} Yes, I trust this folder`];
const menuWith = (title: string) => [title, "› 1. Yes", "  2. No"];
for (const [name, first, next, option, key] of [
  ["a yes-or-no question appears below the menu", dialog("npm run check"), [...dialog("npm run check"), "", "Overwrite the lockfile? [Y/n]"], 1, "\x1b[B"],
  ["a question that starts like a key hint appears below the menu", ["Permission needed", "› 1. No", "  2. Yes, proceed once"],
    ["Permission needed", "  1. No", "› 2. Yes, proceed once", "     Press y to proceed or n to cancel [Y/n]"], 1, "\x1b[B"],
  ["a question with a key hint under it appears below the menu", ["Permission needed", "› 1. No", "  2. Yes, proceed once"],
    ["Permission needed", "  1. No", "› 2. Yes, proceed once", "     Press y to proceed or n to cancel [Y/n]", "", "Esc to cancel"], 1, "\x1b[B"],
  ["an unknown question appears below the menu", dialog("npm run check"), [...dialog("npm run check"), "", "Delete which cache? (type the name)"], 1, "\x1b[B"],
  ["only a title that ends with [y/n] is left of the menu", menuWith("Overwrite the lockfile? [y/n]"), ["Overwrite the lockfile? [y/n]"], 1, "\x1b[B"],
  ["the trust dialog is drawn without its marker", trust(" ", "❯"), trust(" ", " "), 0, "\x1b[A"],
] as const) test(`nothing more is typed for a menu answer when ${name} after the arrow key`, { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([[...first], [...next]], { option }, undefined, undefined, { key, ms: 0, marker: 1 }),
    { first: ["delivered", "changed"], retry: ["delivered", "changed"], typed: "" });
});

test("a menu that already has unknown text below it still takes the owner's answer", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([[...dialog("npm run check"), "", "Delete which cache? (type the name)"], ["> "]], { option: 1 }),
    { first: ["delivered", "closed"], retry: ["delivered", "closed"], typed: "" });
});

test("a trust dialog without its marker takes no answer and keeps its card until the marker is back", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([trust(" ", " ")], { option: 0 }), { first: "prompt-changed", retry: "prompt-changed", typed: "" });
  const worker = await fixture("demo", "", undefined, { 1000: 50 }), ids: (number | undefined)[] = [];
  try {
    for (const rows of [trust(" ", "❯"), trust(" ", " "), trust(" ", "❯")]) {
      await worker.command(`show ${JSON.stringify(rows)}`);
      await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.includes(rows.slice(-2).join("\n")) && Boolean(state.attention.prompt?.hash));
      await new Promise(resolve => setTimeout(resolve, 500));
      ids.push((await worker.call({ op: "state" })).attention.prompt?.id);
    }
    assert.ok(ids[0]);
    assert.deepEqual(ids, [ids[0], ids[0], ids[0]]);
  } finally { await worker.stop(); }
});

async function answerDelegated(scope: "session" | "team", pages: string[][], text?: string, late?: { key: string; ms: number; marker: number }) {
  const team = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer" as const };
  const worker = await fixture("demo", "", scope === "team" ? team : undefined, { 40: 600 });
  try {
    await worker.command(`late ${JSON.stringify({ ...late, command: "npm run check" })}`);
    await worker.command(`queue ${JSON.stringify(pages)}`);
    process.kill((await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash))).pid!, "SIGUSR2");
    const prompt = (await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash && state.attention.prompt.tool))).attention.prompt!;
    assert.equal(prompt.pinned, true);
    const decisionId = randomUUID(), actor = { id: `${scope}-permission:${decisionId}`, label: scope === "team" ? "Team permission" : "Session permission" };
    const { id: leaseId } = await worker.call<ControlLease>({ op: "control", action: "claim", actor });
    const common = { requestId: randomUUID(), decisionId, targetSessionId: worker.id, targetCwd: worker.cwd, promptId: prompt.id, promptHash: prompt.hash!,
      evidenceHash: permissionEvidenceHash(prompt), option: 1, actor, leaseId };
    const receipt = await worker.call<Receipt>(scope === "session" ? { op: "session-permission-answer", ...common, ...(text === undefined ? {} : { text }) }
      : { op: "team-answer", ...common, choice: "accept", assignment: team, expiresAt: new Date(Date.now() + 60_000).toISOString(), policyHash: "a".repeat(64) }).catch((error: Error) => error.message);
    const { id } = await worker.call<ControlLease>({ op: "control", action: "claim", actor: phone, takeover: true });
    await worker.call({ op: "raw", requestId: randomUUID(), text: ".", actor: phone, leaseId: id });
    const typed = await waitFor(async () => [...worker.output().matchAll(/QUEUE GOT (".*")/g)].map(match => JSON.parse(match[1]) as string).join(""), keys => keys.endsWith("."));
    assert.equal(typed, ".");
    assert.match(typeof receipt === "string" ? receipt : receipt.state, /uncertain|result is unknown/);
  } finally { await worker.stop(); }
}

for (const scope of ["session", "team"] as const) test(`a delegated ${scope} answer with the tool of a hook types no Enter once an unknown question stands below the dialog`, { timeout: 30_000 }, async () => {
  const menu = ["npm run check", "Permission needed", "› 1. No", "  2. Yes, proceed once"];
  await answerDelegated(scope, [menu, [...menu, "", "Delete which cache? (type the name)"]], undefined, { key: "\x1b[B", ms: 0, marker: 1 });
});

const text = "Use a dry run";
const closed = (worker: Worker, promptId: number) => waitFor(async () => worker.events(), events => events.some(event => event.data.kind === "prompt-closed" && event.data.promptId === promptId));
const held = { first: ["uncertain", "closed"], retry: ["uncertain", "closed"], typed: "" };

test("the Enter of a yes-or-no answer is held back when the program takes 100 ms to ask the next question", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([["Install dependencies", "", "Continue? [Y/n]"], ["Overwrite existing configuration", "", "Continue? [Y/n]"]], { option: 0 }, undefined, { 40: 40 }, { key: "y", ms: 100 }),
    { first: "The answer was sent, but its result is unknown: prompt-changed", retry: ["uncertain", "refused"], typed: "" });
});

for (const echo of [true, false]) test(`after a yes-or-no answer to a program that ${echo ? "echoes" : "does not echo"} the letter, the next question with the same last line has its own ID`, { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([["Install dependencies", "", "Continue? [Y/n]"], ["Overwrite existing configuration", "", "Continue? [Y/n]"]], { option: 0 }, async (worker, leaseId, promptId) => {
    await waitFor(async () => worker.events(), events => events.some(event => event.data.kind === "answer"));
    await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.startsWith("Overwrite"));
    await assert.rejects(worker.call({ op: "answer", requestId: randomUUID(), promptId, option: 0, actor: phone, leaseId }), { code: "prompt-changed" });
    await waitFor(() => worker.call({ op: "state" }), state => state.attention.prompt !== undefined && state.attention.prompt.id !== promptId);
  }, undefined, { key: "\r", ms: 500, echo }), { first: ["delivered", "closed"], retry: ["delivered", "closed"], typed: "" });
});

test("a yes-or-no question that is replaced without an answer gets a new ID, and an answer to the old one types nothing", { timeout: 30_000 }, async () => {
  const worker = await fixture("demo");
  try {
    const show = (...rows: string[]) => worker.command(`show ${JSON.stringify(rows)}`);
    await show("Install dependencies", "Continue? [Y/n]");
    const first = (await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash))).attention.prompt!;
    await show("rm -rf build", "Continue? [Y/n]");
    await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.startsWith("rm -rf build"));
    await assert.rejects(worker.call({ op: "answer", requestId: randomUUID(), promptId: first.id, option: 0 }), { code: "prompt-changed" });
    const second = (await waitFor(() => worker.call({ op: "state" }), state => state.attention.prompt?.detail === "rm -rf build")).attention.prompt!;
    assert.notEqual(second.id, first.id);
    assert.deepEqual([first.detail, first.destructive, second.destructive], ["Install dependencies", undefined, { pattern: "rm-recursive-force" }]);
    assert.deepEqual(worker.events().filter(event => event.type === "input-intent" && event.data.op === "answer"), []);
  } finally { await worker.stop(); }
});

test("an answer types nothing when only the question of the menu above a yes-or-no question is replaced", { timeout: 30_000 }, async () => {
  const worker = await fixture("demo", "", undefined, { 1000: 600_000 });
  try {
    const show = (title: string) => worker.command(`show ${JSON.stringify([title, "  1. Yes", "› 2. No", "     Press y to proceed or n to cancel [Y/n]"])}`);
    await show("Overwrite build.log?");
    const first = (await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash))).attention.prompt!;
    assert.equal(first.kind, "yes-no");
    await show("Overwrite production.conf?");
    await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.startsWith("Overwrite production.conf?"));
    await assert.rejects(worker.call({ op: "answer", requestId: randomUUID(), promptId: first.id, option: 0 }), { code: "prompt-changed" });
    assert.deepEqual(worker.events().filter(event => event.type === "input-intent" && event.data.op === "answer"), []);
  } finally { await worker.stop(); }
});

test("feedback is held back when another dialog is on the screen before attention holds it", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([dialog("npm run check"), dialog("rm -rf build")], { option: 1, text }, async worker => {
    const kinds = await waitFor(async () => worker.events().map(event => event.data.kind), all => all.includes("answer"));
    assert.equal(kinds.slice(0, kinds.indexOf("answer")).filter(kind => kind === "prompt-open").length, 1, "attention held the new dialog before the feedback was checked");
  }, { 150: 150, 1000: 600_000 }), held);
});

const clipped = ["› 2. Keep existing files", "  3. Ask before replacing files [y/n]"];
const unnumbered = {
  trust: [" Trust this folder?", "", " /srv/project", "", " ❯ No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel"],
  "text style": [" Choose the text style that looks best with your terminal", "", " ❯ ✔ Auto (match terminal)", "     Dark mode", "", " ↑/↓ to navigate · enter to continue · ctrl+t to disable highlighting"],
};
for (const [name, rows] of Object.entries({
  "is drawn without its first option": clipped, "is drawn without its first option and its marker": clipped.map(row => row.replace("›", " ")),
  "is drawn without its first option and does not end with [y/n]": clipped.map(row => row.replace(" [y/n]", "")),
  "is drawn without its marked first option and ends with a key hint": ["  2. Keep existing files", "  3. Replace existing files", "", "Enter to confirm · Esc to cancel"],
  "is the trust menu of Claude Code 2.1.358, which has no numbers": unnumbered.trust,
  "is the text style menu of Claude Code 2.1.358, which has no numbers": unnumbered["text style"],
})) test(`feedback is held back when the next menu ${name}`, { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([dialog("npm run check"), rows], { option: 1, text }), held);
});

test("the notice of a delegated session answer is held back when the next menu is drawn without its first option", { timeout: 30_000 }, async () => {
  await answerDelegated("session", [dialog("npm run check"), clipped], requesterNotice("unrelated"));
});

for (const [name, rows] of Object.entries(unnumbered)) test(`ordinary input reaches the ${name} menu without numbers once the card of an earlier dialog is closed`, { timeout: 30_000 }, async () => {
  const worker = await fixture("demo");
  try {
    await worker.command(`show ${JSON.stringify(dialog("npm run check"))}`);
    await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash));
    await worker.command(`show ${JSON.stringify(rows)}`);
    await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.includes("enter to") && state.attention.prompt === undefined);
    assert.equal((await worker.call<Receipt>({ op: "input", requestId: randomUUID(), text: "hello", submit: true })).state, "delivered");
  } finally { await worker.stop(); }
});

test("ordinary input is refused once another question stands below the open dialog, before attention holds that question", { timeout: 30_000 }, async () => {
  const worker = await fixture("demo", "", undefined, { 1000: 600_000 }), menu = ["Permission needed", "› 1. No", "  2. Yes, proceed once"];
  const send = (force?: true) => worker.call<Receipt>({ op: "input", requestId: randomUUID(), text: "yes", submit: true, ...(force ? { force } : {}) });
  try {
    await worker.command(`show ${JSON.stringify(menu)}`);
    const { id } = (await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash))).attention.prompt!;
    await worker.command(`show ${JSON.stringify([...menu, "", "Overwrite the lockfile? [Y/n]"])}`);
    await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.includes("Overwrite"));
    await assert.rejects(send(), { code: "prompt-open" });
    assert.equal((await worker.call({ op: "state" })).attention.prompt?.id, id);
    assert.deepEqual(worker.events().filter(event => event.type === "input-intent" && event.data.op === "input"), []);
    assert.equal((await send(true)).state, "delivered");
  } finally { await worker.stop(); }
});

test("feedback is held back when a hook announces another request after the dialog closed", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([dialog("npm run check"), ["> "]], { option: 1, text }, async (worker, _leaseId, promptId) => {
    await closed(worker, promptId);
    process.kill((await worker.call({ op: "state" })).pid!, "SIGUSR2");
  }), held);
});

for (const claimed of [false, true]) test(`feedback is ${claimed ? "held back when another device claims control after" : "typed after"} the answering device releases its lease before the dialog counts as closed`, { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([dialog("npm run check"), ["> "]], { option: 1, text }, async (worker, leaseId, promptId) => {
    await waitFor(() => worker.call({ op: "state", screen: true }), state => !state.screen.includes("Do you want to proceed?"));
    await worker.call({ op: "control", action: "release", actor: phone, leaseId });
    assert.ok(!worker.events().some(event => event.data.kind === "prompt-closed" && event.data.promptId === promptId), "the dialog counted as closed before the release");
    if (claimed) await worker.call({ op: "control", action: "claim", actor: laptop });
  }, { 100: 1000 }), claimed ? held : { first: ["delivered", "closed"], retry: ["delivered", "closed"], typed: `\x1b[200~${text}\x1b[201~\r` });
});
