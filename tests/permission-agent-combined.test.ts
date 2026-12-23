import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { requesterNotice } from "../packages/host/src/permission-policy.js";
import type { PermissionInteractiveTarget, PermissionRequest } from "../packages/host/src/permission-agent-types.js";
import { permissionAgentFixture } from "./helpers/permission-agent.js";

const ROOT = "/home/dev/projects/sample";

function fixture() {
  const agent = permissionAgentFixture({ id: "sample", name: "Sample", path: ROOT });
  let seq = 0;
  const dialog = (command: string, destructive = false) => {
    seq++;
    const request: PermissionRequest = {
      id: `team:session-1:${seq}`,
      requester: { kind: "team-member", sessionId: "session-1", projectId: "sample", taskId: "run-1", assignment: "team:run-1:implementer:task:a",
        role: "implementer", provider: "codex", model: "gpt-5.5", sessionRoot: ROOT, scratchRoots: [], task: { title: "Fix the form", text: "Fix the postcode field and run its checks." } },
      tool: "Bash", input: { command }, action: command,
      prompt: { id: seq, kind: "permission", title: "Run this command?", detail: `$ ${command}`, acceptsText: true, source: "hook", hash: "a".repeat(64),
        options: [{ index: 0, label: "Yes", role: "accept" }, { index: 1, label: "No, and say why", role: "reject-with-feedback" }] },
      ...(destructive ? { destructive: { pattern: "rm -rf" } } : {}),
      shape: { completeEvidence: true, oneShotAccept: true, oneShotReject: true, persistentOnly: false, trustPrompt: false },
      evidenceHash: `evidence:${seq}`, reuseKey: `reuse:${command}`,
    };
    const answers: Array<{ option: number; notice?: string }> = [];
    const target: PermissionInteractiveTarget = {
      request,
      check: async () => ({ ok: true, accept: 0, reject: 1 }),
      answer: async (option, _decisionId, notice) => { answers.push({ option, ...(notice ? { notice } : {}) }); return "delivered"; },
    };
    return { target, answers };
  };
  return { ...agent, dialog };
}

test("the real core, pipeline, journal and delivery decide and deliver together", async () => {
  const f = fixture();
  try {
    assert.deepEqual(f.core.readiness(), { ready: true, reasons: [] });

    const before = f.dialog("npm test");
    assert.equal((await f.delivery.handle(before.target)).handled, false);
    assert.deepEqual([f.turns.length, f.journal.decisions().length, before.answers.length], [0, 0, 0]);

    f.delegation.delegate("workspace-one", { requestId: randomUUID() }, { deviceId: "owner-device" });

    f.reports.light = { verdict: "allow", note: "a routine check" };
    const routine = f.dialog("npm test");
    const allowed = await f.delivery.handle(routine.target);
    assert.deepEqual([allowed.handled, allowed.handled && allowed.result], [true, "allowed"]);
    assert.deepEqual(routine.answers, [{ option: 0 }]);
    assert.deepEqual(f.turns.map(turn => turn.tier), ["light"]);
    const [allow] = f.journal.decisions({ verdict: "allow" });
    assert.deepEqual([allow.tiers.map(tier => tier.tier), allow.rules], [["light"], []]);
    assert.deepEqual(f.journal.deliveries(allow.id).map(event => event.kind), ["intent", "receipt"]);

    const credential = f.dialog("cat ~/.ssh/id_ed25519");
    const owner = await f.delivery.handle(credential.target);
    assert.deepEqual([owner.handled && owner.result, owner.handled && owner.interruptClass], ["owner", "credentials"]);
    assert.equal(f.turns.length, 1, "a class rule decides without a model turn");
    assert.equal(credential.answers.length, 0);
    assert.deepEqual(f.journal.decisions({ verdict: "owner" })[0].rules, ["class:credential-store"]);
    assert.equal(f.delivery.holder("session-1", credential.target.request.prompt!.id), "owner");

    f.reports.strong = { verdict: "reject", code: "outside-workspace", note: "The model's own words, for the owner only." };
    const outside = f.dialog("cat /var/log/system.log");
    const rejected = await f.delivery.handle(outside.target);
    assert.deepEqual([rejected.handled && rejected.result, rejected.handled && rejected.code], ["rejected", "outside-workspace"]);
    assert.deepEqual(f.turns.slice(1).map(turn => [turn.tier, turn.profile.id]), [["strong", "strong-claude"]]);
    assert.deepEqual(outside.answers, [{ option: 1, notice: requesterNotice("outside-workspace") }]);
    const [reject] = f.journal.decisions({ verdict: "reject" });
    assert.equal(reject.note, "The model's own words, for the owner only.");
    assert.ok(reject.rules.includes("raise:outside-root"));

    const again = f.dialog("cat /var/log/system.log");
    const replayed = await f.delivery.handle(again.target);
    assert.deepEqual([replayed.handled && replayed.result, f.turns.length], ["rejected", 2]);

    f.reports.strong = { verdict: "allow", noInterruptClass: true, note: "removes the build output" };
    const destructive = f.dialog("rm -rf dist", true);
    const strong = await f.delivery.handle(destructive.target);
    assert.deepEqual([strong.handled && strong.result, destructive.answers], ["allowed", [{ option: 0 }]]);
    assert.deepEqual(f.turns.at(-1)!.tier, "strong");
  } finally { f.close(); }
});
