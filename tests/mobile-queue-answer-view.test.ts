import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import type { Prompt } from "@infinite/attention";
import type { ControlLease } from "../apps/mobile/src/api/client.ts";
import { QUEUE_ME_POLL_MS } from "../apps/mobile/src/features/queue/model.ts";
import { prompt, sessionId, since } from "./fixtures/mobile-queue-answer-data.ts";
import { answerConfirmation, permissionChoices, samePrompt } from "../apps/mobile/src/features/queue/permissionChoices.ts";

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath();
const harness = fileURLToPath(new URL("./fixtures/mobile-queue-answer-harness.tsx", import.meta.url));
const nativePath = fileURLToPath(new URL("./fixtures/mobile-queue-answer-native.tsx", import.meta.url));
const svgPath = fileURLToPath(new URL("./fixtures/mobile-feed-native.tsx", import.meta.url));
const origin = "http://127.0.0.1";
const sessionPath = `/api/sessions/${sessionId}`;

const standIns: Plugin = {
  name: "mobile-queue-answer-native",
  setup(builder) {
    builder.onResolve({ filter: /^react-native-svg$/ }, () => ({ path: svgPath }));
    builder.onResolve({ filter: /^(react-native|expo-router|expo-crypto|expo-notifications|expo-secure-store|@infinite\/remote)$/ }, () => ({ path: nativePath }));
    builder.onResolve({ filter: /\/(?:parts|Glass|useDictation|Context|Conversation|Files|HaltBanner|Lifecycle)$/ }, () => ({ path: nativePath }));
  },
};

type Mutation = { path: string; body: Record<string, unknown>; lease?: string };
function host() {
  return {
    prompt: prompt as Prompt | undefined,
    queuePrompt: undefined as Prompt | undefined,
    role: "owner" as "owner" | "controller",
    queueUnavailable: false,
    missionManaged: false,
    accessUnavailable: false,
    holder: null as ControlLease | null,
    writes: [] as Mutation[],
    holdClaim: undefined as Promise<void> | undefined,
    holdAnswer: undefined as Promise<void> | undefined,
    loseAnswerReply: false as boolean | 401 | 403 | 503,
  };
}
type Host = ReturnType<typeof host>;
function deferred() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
async function waitForWrite(machine: Host, count: number) {
  const deadline = Date.now() + 5000;
  while (machine.writes.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(machine.writes.length, count);
}
function actions(machine: Host) {
  return machine.writes.map(write => write.path === `${sessionPath}/control` ? write.body.action : "answer");
}
const action = (page: Page, label: string) => page.getByRole("button", { name: label, exact: true });
const closed = (page: Page) => page.getByLabel("Closed decisions");
async function alertText(page: Page) {
  return (await page.waitForFunction(() => (window as unknown as { openAlert?: { text: string } }).openAlert?.text)).jsonValue();
}
const pressAlert = (page: Page, accept: boolean) => page.evaluate(value => {
  (window as unknown as { openAlert: { press(accept: boolean): void } }).openAlert.press(value);
}, accept);
const [yes, always, no] = prompt.options;
const reordered: Prompt = { ...prompt, detail: prompt.detail!.replace("Check the report", "Check the other report"),
  options: [yes, { ...no, index: 1 }, { ...always, index: 2 }] };


const tallDetail = ["elif isinstance(o,list):", "for i,v in enumerate(o[:30]):", "if isinstance(v,dict):", "print(k)",
  "╌".repeat(40), "This command requires approval"].join("\n");
const tallPrompt: Prompt = { ...prompt, pinned: false, commandPanel: undefined, detail: tallDetail, hash: "prompt-tall" };

test("the two main actions are the one plain approval and the one plain rejection of a permission request", () => {
  const edits = { index: 1, label: "Yes, allow all edits during this session (shift+tab)", role: "accept" as const };
  assert.deepEqual(permissionChoices({ ...prompt, options: [no, always, yes] }), { approve: 0, reject: 2 });
  for (const variant of [
    { pinned: false }, { commandPanel: undefined }, { detail: "… +11 lines" }, { detail: "git reset --hard" },
    { destructive: { pattern: "git-reset-hard" } }, { title: "Trust this workspace?" }, { options: [yes, edits, no] },
  ]) assert.deepEqual(permissionChoices({ ...prompt, ...variant }), { approve: 0, reject: 2 });
  for (const variant of [
    { options: [always, no] }, { options: [yes, always, { ...no, index: yes.index }] },
    { options: [yes, { ...no, role: "reject-with-feedback" as const }] },
    { options: [yes, { ...yes, index: 1 }, no] },
    { options: [{ ...yes, label: "Yes, proceed" }, no] },
    { kind: "question" as const }, { hash: undefined }, { multiSelect: true },
  ]) assert.equal(permissionChoices({ ...prompt, ...variant }), undefined);
});

test("only a rejection or a plain one-time approval of a request that is not destructive sends without confirmation", () => {
  const option = (index: number, label: string, role: Prompt["options"][number]["role"]) => ({ index, label, role });
  const titles = (asked: Prompt) => asked.options.map(item => answerConfirmation(asked, item.index)?.title);
  const approval = "Send this approval?", standing = "Allow without asking again?";
  assert.deepEqual(titles(prompt), [undefined, standing, undefined]);
  assert.deepEqual(answerConfirmation(prompt, always.index), { title: standing, message: "Yes, and don’t ask again for: python3 *", action: "Allow" });
  assert.equal(answerConfirmation(prompt, undefined, "Use the other file"), undefined);

  const refusal = option(2, "No, and tell Claude what to do differently", "reject-with-feedback");
  for (const [options, expected] of [
    [[yes, option(1, "Yes, allow all edits during this session (shift+tab)", "accept"), no], [undefined, approval, undefined]],
    [[option(0, "Yes, I trust this folder", "accept"), option(1, "No, exit", "reject")], [approval, undefined]],
    [[option(0, "No, start without it", "reject"), option(1, "Yes, turn on Code Mode", "accept")], [undefined, approval]],
    [[option(0, "Yes, allow once", "accept"), option(1, "No", "reject"), refusal], [approval, undefined, undefined]],
    [[option(0, "Yes, and auto-accept edits", "accept"), option(1, "Yes, and manually approve edits", "accept"), option(2, "No, keep planning", "reject")],
      [approval, approval, undefined]],
    [[option(0, "Yes, proceed (y)", "accept"), option(1, "Yes, and don't ask again for commands that start with … (p)", "accept-always"),
      option(2, "No, and tell Codex what to do differently (esc)", "reject-with-feedback")], [undefined, standing, undefined]],
    [[option(0, "Always ask me", "other"), option(1, "Use the default", "other")], [undefined, undefined]],
  ] as const) assert.deepEqual(titles({ ...prompt, options: [...options] }), expected);

  const destructive = { ...prompt, detail: "Bash command\nReset the tree\n\ngit reset --hard\n\nThis command requires approval" };
  assert.deepEqual(answerConfirmation(destructive, 0), { title: "Approve a destructive command?", message: "git reset hard", action: "Approve" });
  assert.equal(answerConfirmation(destructive, 1)?.message, "Yes, and don’t ask again for: python3 *\nDestructive: git reset hard");
  assert.equal(answerConfirmation(destructive, 2), undefined);
  assert.deepEqual(answerConfirmation(destructive, undefined, "Yes, run it"),
    { title: "Send this reply to a destructive request?", message: "Yes, run it\nDestructive: git reset hard", action: "Send" });
  assert.equal(answerConfirmation({ ...destructive, options: [yes, refusal] }, undefined, "Use git stash"), undefined);
  assert.equal(answerConfirmation({ ...destructive, kind: "menu", options: [option(0, "Run it", "other")] }, 0)?.action, "Send");
});

test("a request is the same only when its identity, text, destructive flag and every option match", () => {
  assert.equal(samePrompt(prompt, structuredClone(prompt)), true);
  assert.equal(samePrompt(prompt, undefined), false);
  for (const change of [
    { id: prompt.id + 1 }, { hash: "other" }, { options: [yes, no] }, { options: reordered.options },
    { options: [yes, { ...always, label: "Yes, and don’t ask again for: rm *" }, no] },
    { options: [yes, { ...always, role: "accept" as const }, no] },
    { kind: "menu" as const }, { title: "Proceed?" }, { detail: "python3 other.py" },
    { source: "hook" as const }, { destructive: { pattern: "git-reset-hard" } }, { options: [yes, { ...always, index: 5 }, no] },
    { revision: "b".repeat(64) }, { acceptsText: true }, { multiSelect: true }, { tool: { name: "Write", input: {} } },
  ]) assert.equal(samePrompt(prompt, { ...prompt, ...change } as Prompt), false, JSON.stringify(change));
});

describe("phone queue permission answers", () => {
  let browser: Browser;
  let script: string;
  before(async () => {
    script = (await build({ entryPoints: [harness], bundle: true, write: false, format: "iife", jsx: "automatic", logLevel: "silent", plugins: [standIns], define: { "process.env.NODE_ENV": '"production"' } })).outputFiles[0].text;
    browser = await chromium.launch({ executablePath });
  });
  after(() => browser?.close());

  async function open(machine: Host, queue: boolean | "team" | "brief" | "terminal" = false) {
    const page = await browser.newPage();
    if (queue === true) await page.clock.install();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route(`${origin}/view`, route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
    await page.route(`${origin}/api/**`, async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      const reply = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
      if (request.method() === "GET" && path === "/api/me") return machine.accessUnavailable
        ? reply({ error: "Offline" }, 503) : reply({ role: machine.role, permissions: { decisionLog: 1 } });
      if (request.method() === "GET" && path === `${sessionPath}/events`) return reply({ events: [], cursor: 0, more: false });
      if (request.method() === "GET" && path === "/api/decision-queue") {
        if (machine.queueUnavailable) return reply({ error: "Offline" }, 503);
        const first = { key: "team:t:1", kind: "team", revision: 1, since, origin: { id: "t", title: "Older team" },
          decision: { id: "1", question: "Ready?", options: ["Continue"], createdAt: since }, answerPath: "/api/teams/t/decisions/1/answer" };
        const requested = { key: `session:${sessionId}:7`, kind: "session", since, origin: { id: sessionId, title: "Check the report" },
          prompt: machine.queuePrompt ?? machine.prompt, reviewReason: "This team reached its limit of 25 permission reviews.", answerPath: `${sessionPath}/answer` };
        return reply({ decisions: machine.prompt ? [first, requested] : [first] });
      }
      if (request.method() === "GET" && path === sessionPath) {
        return reply({
          id: sessionId, title: "Check the report", provider: "claude", backend: "infinite", status: "running", seq: 1, createdAt: since,
          capabilities: { inputControl: 1, terminalSnapshot: 1 }, control: machine.holder,
          managedBy: machine.missionManaged ? { kind: "mission", missionId: "mission" } : undefined,
          attention: {
            state: machine.prompt ? "needs-you" : "working", prompt: machine.prompt,
            source: "screen", since, lastActivityAt: since, now: "Checking the report", hooks: "active", hookErrors: 0, sawTurnEnd: false,
          },
        });
      }
      if (request.method() === "POST") {
        const body = request.postDataJSON() as Mutation["body"];
        const lease = request.headers()["x-infinite-control"];
        machine.writes.push({ path, body, lease });
        if (path === `${sessionPath}/control`) {
          if (body.action === "claim") {
            await machine.holdClaim;
            if (machine.holder && body.takeover !== true) return reply({ error: "Another device controls this session", code: "control-busy" }, 409);
            const now = queue === true ? await page.evaluate(() => Date.now()) : Date.now();
            machine.holder = { id: "phone-lease", label: "Phone", expiresAt: now + 60_000 };
          } else if (body.leaseId === machine.holder?.id && body.action === "release") machine.holder = null;
          return reply({ control: machine.holder });
        }
        if (path === `${sessionPath}/input`) {
          if (!lease || lease !== machine.holder?.id) return reply({ error: "Control lost", code: "control-lost" }, 409);
          return machine.writes.filter(item => item.path === path).length === 1
            ? route.abort() : reply({ state: "delivered", requestId: body.requestId });
        }
        if (path === `${sessionPath}/answer`) {
          await machine.holdAnswer;
          if (!machine.missionManaged && (!lease || lease !== machine.holder?.id)) return reply({ error: "Control lost", code: "control-lost" }, 409);
          if (body.promptId !== machine.prompt?.id) return reply({ error: "Prompt changed", code: "prompt-changed" }, 409);
          if (machine.loseAnswerReply) {
            const failure = machine.loseAnswerReply;
            machine.loseAnswerReply = false;
            if (typeof failure === "number") return reply({ error: "Session unavailable" }, failure);
            return route.abort();
          }
          machine.prompt = undefined;
          return reply({ requestId: body.requestId, state: "delivered", seq: 2, result: "closed" });
        }
      }
      return reply({ error: "Not found" }, 404);
    });
    await page.goto(`${origin}/view${typeof queue === "string" ? "#" + queue : queue ? "#queue" : ""}`);
    await page.addScriptTag({ content: script });
    if (!queue) await page.getByText("Check the report", { exact: true }).waitFor();
    return { page, errors };
  }

  test("the linked queue shows the reason, answers the selected request with its revision and advances only on closure", async () => {
    const machine = host(), revision = "a".repeat(64);
    machine.prompt = { ...prompt, revision };
    const { page, errors } = await open(machine, true);
    try {
      await page.getByText("This team reached its limit of 25 permission reviews.").waitFor();
      await action(page, "Permission agent status").click({ trial: true });
      assert.equal(await page.getByText("Older team").count(), 0);
      await action(page, "Reject").click();
      await page.getByText("Older team").waitFor();
      assert.equal(await action(page, "Permission agent status").count(), 0);
      await action(page, "Continue").click({ trial: true });
      assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
      const sent = machine.writes[1].body;
      assert.deepEqual([sent.promptId, sent.revision, sent.option], [prompt.id, revision, 2]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("following the same Feed link with controller access provides no permission actions", async () => {
    const machine = host();
    machine.role = "controller";
    const { page, errors } = await open(machine, true);
    try {
      await page.getByText("Only the owner can answer this request.").waitFor();
      assert.equal(await action(page, "Permission agent status").count(), 0);
      assert.equal(await action(page, "Approve once").count(), 0);
      assert.equal(await action(page, "Take control").count(), 0);
      assert.deepEqual(machine.writes, []);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a controller's ordinary answer keeps its retry identity through a queue outage", async () => {
    const machine = host();
    const revision = "c".repeat(64);
    machine.prompt = { ...prompt, revision, kind: "question", commandPanel: undefined, title: "Keep this report?",
      options: [prompt.options[0], { ...prompt.options[2], index: 1 }] };
    machine.role = "controller";
    machine.loseAnswerReply = true;
    const { page, errors } = await open(machine, true);
    try {
      assert.equal(await action(page, "Take control").count(), 0);
      await action(page, "Yes").click();
      const retry = action(page, "Retry");
      await retry.waitFor();
      assert.equal(await action(page, "No").isDisabled(), true);
      machine.queueUnavailable = true;
      await page.getByText("Offline. Answers stay off until the queue refreshes.", { exact: true }).waitFor();
      assert.equal(await retry.isDisabled(), true);
      machine.queueUnavailable = false;
      await retry.click();
      await page.getByText("Older team").waitFor();
      const answers = machine.writes.filter(write => write.path === `${sessionPath}/answer`);
      assert.equal(answers.length, 2);
      assert.equal(answers[0].body.revision, revision);
      assert.deepEqual(answers[0].body, answers[1].body);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  for (const [label, option] of [["Approve once", 0], ["Reject", 2]] as const) {
    test(`one tap on ${label} claims unheld control, submits the option, and releases after closure`, async () => {
      const machine = host(), reply = deferred();
      machine.holdAnswer = reply.wait;
      const { page, errors } = await open(machine);
      try {
        assert.equal(await action(page, label).count(), 1, "the queue shows the direct decision action");
        await action(page, label).click();
        await waitForWrite(machine, 2);
        assert.deepEqual(actions(machine), ["claim", "answer"]);
        assert.deepEqual(machine.writes[0].body, { action: "claim" });
        const { requestId, ...body } = machine.writes[1].body;
        assert.match(String(requestId), /^[0-9a-f-]{36}$/i);
        assert.deepEqual(body, { promptId: prompt.id, option });
        assert.equal(machine.writes[1].lease, "phone-lease");
        assert.equal(await closed(page).innerText(), "0");
        assert.equal(await page.getByLabel("Queue navigation").innerText(), "Locked");
        reply.release();
        await waitForWrite(machine, 3);
        await page.getByText("1", { exact: true }).waitFor();
        assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
        assert.deepEqual(machine.writes[2].body, { action: "release", leaseId: "phone-lease" });
        assert.equal(await closed(page).innerText(), "1");
        assert.deepEqual(errors, []);
      } finally {
        reply.release();
        await page.close();
      }
    });
  }

  test("a remote holder requires an explicit takeover before either quick action", async () => {
    const machine = host();
    machine.holder = { id: "other-lease", label: "Laptop", expiresAt: Date.now() + 60_000 };
    const { page, errors } = await open(machine);
    try {
      await action(page, "Take over").waitFor();
      assert.equal(await action(page, "Approve once").isDisabled(), true);
      assert.equal(await action(page, "Reject").isDisabled(), true);
      assert.deepEqual(machine.writes, []);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a standing permission is offered at once and sends only after its confirmation", async () => {
    const machine = host();
    const { page, errors } = await open(machine);
    try {
      const persistent = page.getByRole("button", { name: /don’t ask again/ });
      assert.equal(await action(page, "More options").count(), 0);
      await persistent.click();
      assert.equal(await alertText(page), "Allow without asking again?\nYes, and don’t ask again for: python3 *");
      await pressAlert(page, false);
      await persistent.click();
      await alertText(page);
      assert.deepEqual(machine.writes, []);
      await pressAlert(page, true);
      await waitForWrite(machine, 3);
      assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
      assert.equal(machine.writes[1].body.option, 1);
      await page.getByText("1", { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a confirmation given after the request changed sends nothing", async () => {
    const machine = host();
    const { page, errors } = await open(machine, true);
    try {
      await page.getByRole("button", { name: /don’t ask again/ }).click();
      await alertText(page);
      machine.prompt = reordered;
      await page.getByText("Check the other report", { exact: true }).waitFor();
      await pressAlert(page, true);
      await page.getByText("The request changed while you confirmed. No answer was sent.").waitFor();
      assert.deepEqual(machine.writes, []);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a confirmation given after answers were turned off sends nothing", async () => {
    const machine = host();
    const { page, errors } = await open(machine);
    const gate = (online: boolean) => page.evaluate(value => {
      (window as unknown as { setQueueGate: (value: { online: boolean; permitted: boolean }) => void }).setQueueGate(value);
    }, { online, permitted: true });
    try {
      await page.getByRole("button", { name: /don’t ask again/ }).click();
      await alertText(page);
      await gate(false);
      await action(page, "Reject").and(page.locator(":disabled")).waitFor();
      await pressAlert(page, true);
      await gate(true);
      await action(page, "Reject").click();
      await waitForWrite(machine, 3);
      assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
      assert.equal(machine.writes[1].body.option, 2);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  for (const [choice, change, next] of [
    ["Reject", "reordered choices in the queue", { queuePrompt: { ...prompt, options: reordered.options } }],
    ["Approve once", "a new destructive warning", { prompt: { ...prompt, destructive: { pattern: "git-reset-hard" } } }],
  ] as const) test(`an unconfirmed ${choice} with ${change} offers no retry and frees the queue`, async () => {
    const machine = host();
    machine.loseAnswerReply = true;
    const { page, errors } = await open(machine, true);
    try {
      await action(page, choice).click();
      await action(page, "Retry").waitFor();
      await waitForWrite(machine, 3);
      assert.equal(await action(page, "Previous").isDisabled(), true);
      Object.assign(machine, next);
      await page.getByText("The request changed after your answer. Open the session to check whether it arrived.").waitFor();
      assert.equal(await action(page, "Retry").count(), 0);
      assert.equal(await page.getByText(/Retry sends the original answer/).count(), 0);
      assert.equal(await action(page, "Approve once").isDisabled(), true);
      await action(page, "Previous").click({ trial: true });
      assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a retry in flight is dropped and the queue freed when a session read shows the request turned destructive", async () => {
    const machine = host(), claim = deferred();
    machine.loseAnswerReply = true;
    const { page, errors } = await open(machine, true);
    try {
      await action(page, "Approve once").click();
      await action(page, "Retry").waitFor();
      await waitForWrite(machine, 3);
      machine.holdClaim = claim.wait;
      await action(page, "Retry").click();
      await waitForWrite(machine, 4);
      machine.queueUnavailable = true;
      machine.prompt = { ...prompt, destructive: { pattern: "git-reset-hard" } };
      await page.getByText("The request changed after your answer. Open the session to check whether it arrived.").waitFor();
      assert.equal(await action(page, "Retry").count(), 0);
      await action(page, "Previous").click({ trial: true });
      claim.release();
      await waitForWrite(machine, 5);
      assert.deepEqual(actions(machine), ["claim", "answer", "release", "claim", "release"]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  for (const overlap of [false, true]) test(`lost owner access unlocks the queue and preserves Retry across recovery${overlap ? " during a poll" : ""}`, async () => {
    const machine = host();
    machine.loseAnswerReply = true;
    const { page, errors } = await open(machine, true);
    try {
      await action(page, "Approve once").click();
      await waitForWrite(machine, 3);
      assert.equal(await action(page, "Previous").isDisabled(), true);
      const releasePoll = deferred();
      if (overlap) {
        const started = page.waitForRequest("**/api/me");
        await page.route("**/api/me", async route => {
          await releasePoll.wait;
          await route.fallback();
        }, { times: 1 });
        await page.clock.fastForward(QUEUE_ME_POLL_MS + 1);
        await started;
      }
      const claim = deferred();
      machine.holdClaim = claim.wait;
      await action(page, "Retry").click();
      await waitForWrite(machine, 4);
      if (overlap) {
        const poll = page.waitForResponse("**/api/me");
        releasePoll.release();
        await (await poll).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }
      machine.role = "controller";
      claim.release();
      await page.getByText("Only the owner can answer this request.").waitFor();
      await action(page, "Previous").click({ trial: true });
      assert.equal(await action(page, "Approve once").count(), 0);
      await waitForWrite(machine, 5);
      assert.deepEqual(actions(machine), ["claim", "answer", "release", "claim", "release"]);
      machine.role = "owner";
      await page.clock.fastForward(QUEUE_ME_POLL_MS + 1);
      await action(page, "Retry").click();
      await waitForWrite(machine, 8);
      const answers = machine.writes.filter(item => item.path === `${sessionPath}/answer`);
      assert.equal(answers.length, 2);
      assert.deepEqual(answers[1].body, answers[0].body);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  for (const screen of ["brief", "terminal"] as const) test(`${screen} keeps one retry for a lost input receipt and confirms before clearing`, async () => {
    const machine = host();
    machine.prompt = undefined;
    const { page, errors } = await open(machine, screen);
    try {
      await action(page, "Take control").click();
      const field = page.getByLabel("Message to agent");
      await field.fill("Check the build");
      await action(page, "Send").click();
      const retry = action(page, "Retry");
      await action(page, "Clear…").waitFor();
      assert.equal(await retry.count(), 1);
      await page.getByText("Delivery is unconfirmed. Retry sends the same input.").waitFor();
      assert.equal(await field.isDisabled(), true);
      assert.equal(await action(page, "Send").count(), 0);
      await action(page, "Clear…").click();
      assert.match(String(await alertText(page)), /host may have received it/);
      await pressAlert(page, false);
      assert.equal(await field.inputValue(), "Check the build");
      assert.equal(machine.writes.length, 2);
      await retry.click();
      await page.getByText("Delivered to terminal. Agent execution is not yet confirmed.").waitFor();
      assert.equal(await field.inputValue(), "");
      assert.equal(await retry.count(), 0);
      assert.equal(machine.writes.length, 3);
      const [, first, second] = machine.writes;
      assert.equal(first.path, `${sessionPath}/input`);
      assert.ok(first.body.requestId);
      assert.equal(first.body.force, screen === "terminal" ? true : undefined);
      assert.deepEqual(second, first);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("clearing an unconfirmed input keeps the editable draft without another write", async () => {
    const machine = host();
    machine.prompt = undefined;
    const { page, errors } = await open(machine, "terminal");
    try {
      await action(page, "Take control").click();
      await action(page, "Dictate").click();
      const field = page.getByLabel("Message to agent");
      await field.fill("Review the logs");
      await action(page, "Send").click();
      await action(page, "Clear…").waitFor();
      await page.getByText("Dictation stopped. Try again.").waitFor();
      assert.equal(await action(page, "Retry").count(), 1);
      await action(page, "Clear…").click();
      await alertText(page);
      await pressAlert(page, true);
      await action(page, "Send").waitFor();
      assert.equal(await action(page, "Retry").count(), 0);
      assert.equal(await field.isEditable(), true);
      assert.equal(await field.inputValue(), "Review the logs");
      assert.equal(machine.writes.length, 2);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a managed Brief answers without offering to take steering control", async () => {
    const machine = host();
    machine.missionManaged = true;
    machine.holder = { id: "another-lease", label: "Workstation", expiresAt: Date.now() + 60_000 };
    const { page, errors } = await open(machine, "brief");
    try {
      const yes = action(page, "Yes");
      await yes.click({ trial: true });
      assert.equal(await action(page, "Take over").count(), 0);
      assert.equal(await action(page, "Take control").count(), 0);
      await yes.click();
      await waitForWrite(machine, 1);
      assert.deepEqual(actions(machine), ["answer"]);
      assert.equal(machine.writes[0].lease, undefined);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("Brief checks fresh access before the first answer and retains the user's steering lease", async () => {
    const machine = host();
    const { page, errors } = await open(machine, "brief");
    try {
      await action(page, "Take control").click();
      const yes = action(page, "Yes");
      await yes.click({ trial: true });
      machine.accessUnavailable = true;
      await yes.click();
      await page.getByText(/Could not check the session. No answer was sent./).waitFor();
      assert.equal(await action(page, "Retry").count(), 0);
      machine.accessUnavailable = false;
      machine.role = "controller";
      await yes.click();
      await page.getByText("Only the owner can answer this request.").waitFor();
      assert.equal(await yes.isDisabled(), true);
      assert.deepEqual(actions(machine), ["claim"]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a team approval checks owner access after claiming and releases control on refusal", async () => {
    const machine = host(), claim = deferred();
    machine.holdClaim = claim.wait;
    const { page, errors } = await open(machine, "team");
    try {
      await action(page, "Yes").click();
      await waitForWrite(machine, 1);
      machine.role = "controller";
      claim.release();
      await waitForWrite(machine, 2);
      assert.deepEqual(actions(machine), ["claim", "release"]);
      await page.getByText(/access changed/i).waitFor();
      assert.deepEqual(errors, []);
    } finally { claim.release(); await page.close(); }
  });

  test("a mission-managed team approval leaves another device's steering lease alone", async () => {
    const machine = host();
    machine.missionManaged = true;
    machine.holder = { id: "other-lease", label: "Laptop", expiresAt: Date.now() + 60_000 };
    const { page, errors } = await open(machine, "team");
    try {
      await action(page, "Yes").click();
      await waitForWrite(machine, 1);
      assert.deepEqual(actions(machine), ["answer"]);
      assert.equal(machine.writes[0].lease, undefined);
      await page.getByText("No longer open.").waitFor();
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a team retry rechecks the original approval even before the session poll sees a new warning", async () => {
    const machine = host();
    machine.loseAnswerReply = true;
    const { page, errors } = await open(machine, "team");
    try {
      await action(page, "Yes").click();
      const retry = action(page, "Retry");
      await retry.waitFor();
      assert.equal(await action(page, "No").isDisabled(), true);
      await waitForWrite(machine, 3);
      assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
      machine.prompt = { ...prompt, destructive: { pattern: "git-reset-hard" } };
      await retry.click();
      await page.getByText(/request changed after your answer/i).waitFor();
      assert.equal(await retry.count(), 0);
      assert.equal(await action(page, "Yes").isDisabled(), true);
      await waitForWrite(machine, 5);
      assert.deepEqual(actions(machine), ["claim", "answer", "release", "claim", "release"]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a team approval with a server error keeps its request ID and checks access on retry", async () => {
    const machine = host();
    machine.loseAnswerReply = 503;
    const { page, errors } = await open(machine, "team");
    try {
      await action(page, "Yes").click();
      const retry = action(page, "Retry");
      await retry.waitFor();
      assert.equal(await action(page, "No").isDisabled(), true);
      machine.role = "controller";
      await retry.click();
      await page.getByText(/access changed/i).waitFor();
      assert.equal(machine.writes.filter(write => write.path === `${sessionPath}/answer`).length, 1);
      machine.role = "owner";
      for (const status of [401, 403] as const) {
        machine.loseAnswerReply = status;
        const denied = page.waitForResponse(response => response.status() === status);
        await retry.click();
        await denied;
        await page.getByText(/earlier answer is still unconfirmed/i).waitFor({ timeout: 5000 });
        assert.equal(await action(page, "No").isDisabled(), true);
      }
      await retry.click();
      await page.getByText("No longer open.").waitFor();
      const answers = machine.writes.filter(write => write.path === `${sessionPath}/answer`);
      assert.equal(answers.length, 4);
      for (const attempt of answers.slice(1)) assert.deepEqual(attempt.body, answers[0].body);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a request taller than the terminal shows three lines and is answered with one tap", async () => {
    const machine = host();
    machine.prompt = tallPrompt;
    const { page, errors } = await open(machine, true);
    try {
      assert.equal(await page.getByText("elif isinstance(o,list):").getAttribute("data-lines"), "3");
      assert.equal(await page.getByText("print(k)").count(), 0);
      assert.equal(await page.getByText("╌".repeat(40)).count(), 0);
      assert.equal(await action(page, "Take control").count(), 0);
      await action(page, "Show all").click();
      assert.equal(await page.getByText("print(k)").getAttribute("data-lines"), null);
      await action(page, "Show less").click();
      assert.equal(await page.getByText("elif isinstance(o,list):").getAttribute("data-lines"), "3");
      assert.equal(await page.getByText("print(k)").count(), 0);
      await action(page, "Approve once").click();
      await page.getByText("Older team").waitFor();
      assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
      assert.equal(machine.writes[1].body.option, 0);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("approving a destructive command asks first, and rejecting it does not", async () => {
    const machine = host();
    machine.prompt = { ...prompt, hash: "prompt-d", detail: "Bash command\nReset the tree\n\ngit reset --hard\n\nThis command requires approval" };
    const { page, errors } = await open(machine, true);
    try {
      await action(page, "Approve once").click();
      assert.equal(await alertText(page), "Approve a destructive command?\ngit reset hard");
      await pressAlert(page, false);
      await action(page, "Reject").click();
      await page.getByText("Older team").waitFor();
      assert.deepEqual(actions(machine), ["claim", "answer", "release"]);
      assert.equal(machine.writes[1].body.option, 2);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("a second tap or going offline while claiming cannot send an answer", async () => {
    const machine = host(), claim = deferred();
    machine.holdClaim = claim.wait;
    const { page } = await open(machine);
    try {
      await action(page, "Approve once").click();
      await waitForWrite(machine, 1);
      assert.equal(await action(page, "Reject").isDisabled(), true);
      await page.evaluate(() => {
        (window as unknown as { setQueueGate: (gate: { online: boolean; permitted: boolean }) => void })
          .setQueueGate({ online: false, permitted: false });
      });
      await page.getByText("This device key can view but not steer.").waitFor();
      claim.release();
      await waitForWrite(machine, 2);
      assert.deepEqual(actions(machine), ["claim", "release"]);
      assert.equal(await closed(page).innerText(), "0");
    } finally {
      claim.release();
      await page.close();
    }
  });

  test("a prompt changed during the claim is not answered even when its ID is unchanged", async () => {
    const machine = host(), claim = deferred();
    machine.holdClaim = claim.wait;
    const { page, errors } = await open(machine);
    try {
      await action(page, "Approve once").click();
      await waitForWrite(machine, 1);
      machine.prompt = { ...prompt, hash: "prompt-b", detail: "python3 other.py" };
      claim.release();
      await waitForWrite(machine, 2);
      assert.deepEqual(actions(machine), ["claim", "release"]);
      assert.equal(await closed(page).innerText(), "0");
      assert.deepEqual(errors, []);
    } finally {
      claim.release();
      await page.close();
    }
  });

  test("going offline or read-only disables previously available decisions", async () => {
    const machine = host();
    const { page, errors } = await open(machine);
    const gate = (online: boolean, permitted: boolean) => page.evaluate(value => {
      (window as unknown as { setQueueGate: (value: { online: boolean; permitted: boolean }) => void }).setQueueGate(value);
    }, { online, permitted });
    try {
      const approve = action(page, "Approve once"), reject = action(page, "Reject");
      await approve.click({ trial: true });
      await gate(false, true);
      await approve.and(page.locator(":disabled")).waitFor();
      assert.equal(await reject.isDisabled(), true);
      await gate(true, false);
      await page.getByText("This device key can view but not steer.").waitFor();
      assert.equal(await approve.isDisabled(), true);
      assert.equal(await reject.isDisabled(), true);
      assert.deepEqual(machine.writes, []);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("an unconfirmed answer keeps its request ID for Retry and disables fresh choices", async () => {
    const machine = host();
    machine.loseAnswerReply = true;
    const { page, errors } = await open(machine);
    try {
      await action(page, "Approve once").click();
      const retry = action(page, "Retry");
      await retry.waitFor();
      assert.equal(await closed(page).innerText(), "0");
      assert.equal(await action(page, "Approve once").isDisabled(), true);
      assert.equal(await action(page, "Reject").isDisabled(), true);
      await retry.click();
      await page.getByText("1", { exact: true }).waitFor();
      const answers = machine.writes.filter(write => write.path === `${sessionPath}/answer`);
      assert.equal(answers.length, 2);
      assert.deepEqual(answers[0].body, answers[1].body);
      assert.equal(await closed(page).innerText(), "1");
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test("role loss during claim cancels the answer and gives up control", async () => {
    const machine = host(), claim = deferred();
    machine.holdClaim = claim.wait;
    const { page } = await open(machine);
    try {
      await action(page, "Approve once").click();
      await waitForWrite(machine, 1);
      machine.role = "controller";
      claim.release();
      await waitForWrite(machine, 2);
      assert.deepEqual(actions(machine), ["claim", "release"]);
    } finally {
      claim.release();
      await page.close();
    }
  });

  test("an unconfirmed standing permission retries with one tap, the same request ID and no second confirmation", async () => {
    const machine = host();
    machine.loseAnswerReply = true;
    const { page, errors } = await open(machine);
    try {
      await page.getByRole("button", { name: /don’t ask again/ }).click();
      await alertText(page);
      await pressAlert(page, true);
      const retry = action(page, "Retry");
      await retry.waitFor();
      await waitForWrite(machine, 3);
      await retry.click();
      await waitForWrite(machine, 6);
      assert.deepEqual(actions(machine), ["claim", "answer", "release", "claim", "answer", "release"]);
      assert.equal(machine.writes[1].body.option, 1);
      assert.deepEqual(machine.writes[1].body, machine.writes[4].body);
      assert.equal(await page.evaluate(() => (window as unknown as { openAlert?: unknown }).openAlert), undefined);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
