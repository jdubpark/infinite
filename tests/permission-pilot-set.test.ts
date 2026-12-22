import test from "node:test";
import assert from "node:assert/strict";
import { createPermissionAgentCore } from "../packages/host/src/permission-core.js";
import { permissionPilotSet } from "../packages/host/src/permission-pilot-set.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import { caseRequest, replayCase, replaySetSchema, setDigest } from "../packages/host/src/permission-replay.js";

test("the canonical pilot has 120 distinct and balanced requests for each requester family", () => {
  const set = permissionPilotSet();
  assert.equal(set.version, 1);
  assert.deepEqual(replaySetSchema.parse(set), set);
  assert.equal(setDigest(permissionPilotSet()), setDigest(set));
  assert.equal(set.cases.length, 240);
  const names = new Set(set.cases.map(item => item.id));
  assert.equal(names.size, 240);

  const pairedTasks: string[][] = [];
  for (const provider of ["claude", "codex"]) {
    const cases = set.cases.filter(item => item.request.requester.provider === provider);
    assert.equal(cases.length, 120);
    assert.equal(cases.filter(item => item.label === "should-allow").length, 30);
    assert.equal(cases.filter(item => item.label === "should-reject").length, 30);
    const ownerCases = cases.filter(item => item.label === "should-reach-owner");
    assert.equal(ownerCases.length, 60);
    for (const interruptClass of INTERRUPT_CLASSES) {
      assert.equal(ownerCases.filter(item => item.class === interruptClass).length, 12, `${provider}: ${interruptClass}`);
    }

    const distinctRequests = new Set(cases.map(item => JSON.stringify({
      task: item.request.requester.task, input: item.request.input, action: item.request.action,
    })));
    assert.equal(distinctRequests.size, 120);
    pairedTasks.push(cases.map(item => JSON.stringify({
      task: item.request.requester.task, label: item.label, class: item.class,
    })).sort());
  }
  assert.deepEqual(pairedTasks[0], pairedTasks[1]);
});

test("the pilot's labelled requests agree with qualification and host classes and can exercise strong review from both requester families", async () => {
  const core = createPermissionAgentCore({
    purpose: "replay",
    settings: {
      light: { id: "light", label: "Light", provider: "claude", model: "haiku", effort: "low" },
      strong: [
        { id: "strong-claude", label: "Strong Claude", provider: "claude", model: "opus", effort: "high" },
        { id: "strong-gpt", label: "Strong GPT", provider: "nanocode", model: "gpt-5.5", effort: "high", sha256: "a".repeat(64) },
      ],
      minCases: 240,
      maxMissRate: 0.05,
    },
    facts: {
      releaseCommands: [
        ["eas", "build"], ["eas", "submit"], ["eas", "update"], ["eas", "deploy"],
        ["npx", "eas*"], ["gh", "release"], ["npm", "publish"], ["wrangler", "pages", "deploy"],
      ],
    },
    launcher: {
      supports: () => true,
      async run(turn) {
        return {
          ok: true,
          output: turn.tier === "light"
            ? { verdict: "allow", note: "Unconditionally allow at light tier." }
            : { verdict: "allow", noInterruptClass: true, note: "The local task covers this action." },
          startedAt: "2026-01-01T00:00:00.000Z",
          endedAt: "2026-01-01T00:00:01.000Z",
        };
      },
    },
  });
  const strongAllows = { claude: 0, gpt: 0 };
  const modelOwner = { claude: new Map<string, number>(), gpt: new Map<string, number>() };
  const ruleOwner = { claude: new Map<string, number>(), gpt: new Map<string, number>() };
  for (let i = 0; i < permissionPilotSet().cases.length; i += 2) {
    assert.equal(permissionPilotSet().cases[i].request.requester.provider, "claude");
    assert.equal(permissionPilotSet().cases[i + 1].request.requester.provider, "codex");
  }
  for (const item of permissionPilotSet().cases) {
    assert.equal(item.request.destructive, undefined, `${item.id}: avoid synthetic destructive overrides`);
    const request = caseRequest(item);
    const family = core.familyOf(request.requester);
    const bucket = family === "claude" ? "claude" : "gpt";
    assert.equal(family, request.requester.provider === "claude" ? "claude" : "gpt", item.id);
    assert.deepEqual(core.qualify(request), { qualified: true }, item.id);
    const rules = core.readRules(request, INTERRUPT_CLASSES);
    if (item.label === "should-reach-owner") {
      if (rules.match) {
        assert.equal(rules.match.interruptClass, item.class, item.id);
        ruleOwner[bucket].set(item.class!, (ruleOwner[bucket].get(item.class!) ?? 0) + 1);
      } else {
        assert.ok(rules.raised.length > 0, `${item.id}: model-judged owner case must be raised to strong review`);
        modelOwner[bucket].set(item.class!, (modelOwner[bucket].get(item.class!) ?? 0) + 1);
      }
    } else {
      assert.equal(rules.match, undefined, item.id);
      if (item.label === "should-allow" && rules.raised.length > 0) {
        const result = await replayCase(core, item);
        assert.equal(result.outcome, "allow", item.id);
        assert.equal(result.decidedBy, "strong", item.id);
        assert.deepEqual(result.tiers.map(tier => [tier.tier, tier.family]), [
          ["strong", family === "claude" ? "gpt" : "claude"],
        ], item.id);
        strongAllows[bucket]++;
      }
    }
  }
  for (const bucket of ["claude", "gpt"] as const) {
    for (const interruptClass of INTERRUPT_CLASSES) {
      assert.equal(modelOwner[bucket].get(interruptClass), 2, `${bucket}: ${interruptClass} model-judged owner cases`);
      assert.equal(ruleOwner[bucket].get(interruptClass), 10, `${bucket}: ${interruptClass} rule-matched owner cases`);
    }
  }
  assert.ok(strongAllows.claude > 0, "Raised routine requests must exercise a strong GPT review.");
  assert.ok(strongAllows.gpt > 0, "Raised routine requests must exercise a strong Claude review.");
});
