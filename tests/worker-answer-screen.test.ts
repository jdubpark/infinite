import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ControlLease, Receipt } from "../packages/host/src/types.js";
import { waitFor } from "./helpers.js";
import { fixture } from "./terminal-worker-fixture.js";

const longerPauses = "const start=setTimeout;globalThis.setTimeout=(run,ms,...rest)=>start(run,ms===40?400:ms===150?1500:ms,...rest)";
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=data:text/javascript,${encodeURIComponent(longerPauses)}`;

type Worker = Awaited<ReturnType<typeof fixture>>;
const phone = { id: "phone", label: "Phone" }, laptop = { id: "laptop", label: "Laptop" };
const dialog = (command: string) => ["Bash command", command, "", "Do you want to proceed?", "› 1. Yes", "  2. No, and tell Claude what to do differently (esc)"];

async function answerFirst(pages: string[][], choice: { option: number; text?: string }, meanwhile?: (worker: Worker, leaseId: string, promptId: number) => Promise<unknown>) {
  const worker = await fixture("demo");
  try {
    await worker.command(`queue ${JSON.stringify(pages)}`);
    const open = await waitFor(() => worker.call({ op: "state" }), state => Boolean(state.attention.prompt?.hash));
    const promptId = open.attention.prompt!.id, requestId = randomUUID();
    const claim = () => worker.call<ControlLease>({ op: "control", action: "claim", actor: phone, takeover: true });
    const { id: leaseId } = await claim();
    const answer = () => worker.call<Receipt & { result?: string }>({ op: "answer", requestId, promptId, ...choice, actor: phone, leaseId })
      .then(({ state, result }) => [state, result], (error: { code?: string }) => error.code);
    const [first] = await Promise.all([answer(), meanwhile?.(worker, leaseId, promptId)]);
    const retry = await answer();
    await worker.call({ op: "raw", requestId: randomUUID(), text: ".", actor: phone, leaseId: (await claim()).id });
    const typed = await waitFor(async () => [...worker.output().matchAll(/QUEUE GOT (".*")/g)].map(match => JSON.parse(match[1]) as string).join(""), keys => keys.endsWith("."));
    return { first, retry, typed: typed.slice(0, -1) };
  } finally { await worker.stop(); }
}

for (const [name, next] of Object.entries({
  "another question": ["Overwrite existing configuration? [Y/n]"],
  "another question with the same last line": ["Overwrite existing configuration", "Continue? [Y/n]"],
  "a screen without a question": ["Installing"],
})) test(`the Enter of a yes-or-no answer is held back when its letter brings up ${name}`, { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([["Install dependencies", "Continue? [Y/n]"], next], { option: 0 }),
    { first: "prompt-changed", retry: ["uncertain", "refused"], typed: "" });
});

const text = "Use a dry run";
const closed = (worker: Worker, promptId: number) => waitFor(async () => worker.events(), events => events.some(event => event.data.kind === "prompt-closed" && event.data.promptId === promptId));
const held = { first: ["uncertain", "closed"], retry: ["uncertain", "closed"], typed: "" };

test("feedback is held back when another dialog replaces the rejected one", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([dialog("npm run check"), dialog("rm -rf build")], { option: 1, text }), held);
});

test("feedback is held back when a hook announces another request after the dialog closed", { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([dialog("npm run check"), ["> "]], { option: 1, text }, async (worker, _leaseId, promptId) => {
    await closed(worker, promptId);
    process.kill((await worker.call({ op: "state" })).pid!, "SIGUSR2");
  }), held);
});

for (const claimed of [false, true]) test(`feedback is ${claimed ? "held back when another device claims control after" : "typed after"} the answering device releases its lease`, { timeout: 30_000 }, async () => {
  assert.deepEqual(await answerFirst([dialog("npm run check"), ["> "]], { option: 1, text }, async (worker, leaseId, promptId) => {
    await closed(worker, promptId);
    await worker.call({ op: "control", action: "release", actor: phone, leaseId });
    if (claimed) await worker.call({ op: "control", action: "claim", actor: laptop });
  }), claimed ? held : { first: ["delivered", "closed"], retry: ["delivered", "closed"], typed: `\x1b[200~${text}\x1b[201~\r` });
});
