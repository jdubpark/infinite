import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readConfig } from "../packages/host/src/config.js";
import { nativeResumeArgs } from "../packages/host/src/context-continuation.js";
import { hostProviderCapabilities, providerObservesToolInputs } from "../packages/host/src/context-touches.js";
import { buildLaunch, headlessLaunch } from "../packages/host/src/launch.js";
import { familyFromModel, familyOf, modelName, sameModel } from "../packages/host/src/permission-families.js";
import { defaultProviderRegistry as registry, ProviderRegistry, type CustomDriverInput } from "../packages/host/src/provider-registry.js";
import { ledgerCoverage } from "../packages/host/src/usage-service.js";

const providers = ["claude", "codex", "grok", "opencode", "antigravity", "demo"] as const;

test("the session API and ledger keep six providers while Nanocode remains a separate structured reviewer", () => {
  const capabilities = hostProviderCapabilities(true);
  assert.deepEqual(Object.keys(capabilities), providers);
  assert.deepEqual(Object.keys(hostProviderCapabilities()), providers.slice(0, -1));
  assert.deepEqual(registry.listBuiltIn().map(driver => driver.id), [...providers, "nanocode"]);
  for (const provider of providers) {
    const driver = registry.require(provider);
    assert.equal(driver.executionClass, "interactive-pty");
    assert.equal(driver.supportsHooks, ["claude", "codex", "demo"].includes(provider));
    assert.equal(driver.supportsResume, nativeResumeArgs(provider, "session") !== undefined);
    const observesToolInputs = provider === "claude" || provider === "codex";
    assert.deepEqual(capabilities[provider], { observesToolInputs });
    assert.equal(providerObservesToolInputs(provider), observesToolInputs);
    assert.equal(driver.trust.supportsSpritePlacement, !["grok", "demo"].includes(provider));
    assert.equal(driver.trust.readOnlySandboxVerified, ["claude", "codex", "antigravity"].includes(provider));
    assert.equal(driver.trust.billing, provider === "opencode" ? "metered" : ["grok", "demo"].includes(provider) ? "unpriced" : "subscription");
    assert.equal(registry.isMetered(provider), provider === "opencode");
    const covered = !["opencode", "grok"].includes(provider);
    assert.equal(registry.isUsageCovered(provider), covered);
    for (const measuredLaunch of [false, true]) {
      const result = ledgerCoverage({ provider, measuredLaunch, closed: true, valid: 1, refused: 0, journaled: { coverage: "complete" } });
      assert.deepEqual(result, covered || (provider === "opencode" && measuredLaunch)
        ? { coverage: "complete" } : { coverage: "none", reason: "unsupported" }, provider);
    }
  }
  const reviewer = registry.require("nanocode");
  assert.equal(reviewer.builtIn, true);
  assert.equal(reviewer.executionClass, "structured-headless");
  assert.equal(reviewer.supportsStructuredStream, true);
  assert.equal(reviewer.ownerOnlyPrompts, true);
  assert.equal(reviewer.trust.readOnlySandboxVerified, true);
  assert.equal(registry.canDelegatePermissions("nanocode"), false);
  assert.equal(registry.isMetered("nanocode"), true);
  assert.equal(registry.isUsageCovered("nanocode"), false);
});

test("only Claude receives the headless permission hooks, including when Codex hooks are enabled", () => {
  for (const [provider, args, unservable] of [
    ["claude", ["--print", "--allowedTools", "Read"], undefined],
    ["codex", ["exec"], "Codex"],
    ["opencode", ["run"], "OpenCode"],
    ["antigravity", ["--input-format", "stream-json"], "Antigravity"],
    ["grok", ["--print"], undefined],
    ["demo", ["--print"], undefined],
  ] as const) {
    const profile = { command: provider, args: [...args] };
    assert.equal(registry.require(provider).ownerOnlyPrompts, provider === "codex");
    assert.equal(registry.canDelegatePermissions(provider), provider === "claude");
    assert.deepEqual(headlessLaunch(provider, { command: provider, args: [] }), { headless: false, allowlist: [] });
    assert.deepEqual(headlessLaunch(provider, profile), {
      headless: provider === "claude" || !!unservable,
      allowlist: provider === "claude" ? ["Read"] : [],
      ...(unservable && { unservable: unservable + " has no verified headless permission channel." }),
    });
    const launch = buildLaunch(provider, profile, "", "runner", "relay.js", { claude: true, codex: true },
      false, undefined, undefined, undefined, undefined, 1);
    assert.equal(launch.args.includes("--setting-sources"), provider === "claude");
    assert.equal(launch.args.some(arg => arg.includes("permission-hook.js")), provider === "claude");
    assert.equal(launch.args.includes("--dangerously-bypass-hook-trust"), provider === "codex");
  }
  assert.equal(headlessLaunch("antigravity", { command: "agy", args: [] }, true).headless, true);
});

test("family resolution keeps pinned families, router namespaces, aliases and ambiguous models distinct", () => {
  for (const [provider, expected] of [
    ["claude", "claude"], ["codex", "gpt"], ["grok", "grok"], ["opencode", undefined],
    ["antigravity", undefined], ["demo", undefined], ["nanocode", "gpt"],
  ] as const) {
    assert.equal(familyOf({ provider }), expected);
    assert.equal(registry.familyOf({ provider, model: "unrecognized" }), expected);
    assert.equal(familyOf({ provider, model: "openai/AUTO@v1" }), undefined);
  }
  for (const [model, expected] of [
    ["router/anthropic/alias:high", "claude"], ["openai/Gemma-3#fast", "gemini"], ["o3-mini", "gpt"],
    ["gptish", undefined], ["antigravity-gemini-4", "gemini"], ["openai/auto:high", undefined],
    ["z-ai/glm-5", "glm"], ["moonshot/v1", "kimi"], ["QwQ-32B", "qwen"], ["devstral", "mistral"],
  ] as const) {
    assert.equal(familyFromModel(model), expected);
    for (const provider of ["opencode", "antigravity"]) assert.equal(familyOf({ provider, model }), expected);
  }
  for (const provider of ["codex", "nanocode", "demo", "other"]) assert.equal(familyOf({ provider, model: "opus" }), undefined);
  assert.equal(modelName("openai/GPT-5.5:high"), "gpt-5-5");
  assert.ok(sameModel({ provider: "opencode", model: "openai/GPT-5.5:high" }, { provider: "codex", model: "gpt-5-5" }));
});

test("review needs a known independent family for every author and an eligible reviewer", () => {
  assert.equal(registry.canReviewFamily({ provider: "claude" }, new Set(["gemini", "gpt"])), true);
  for (const authors of [[], ["gpt", undefined], [""], ["unknown"], ["novel"], ["claude", "gpt"]]) {
    assert.equal(registry.canReviewFamily({ provider: "claude" }, authors), false);
  }
  for (const provider of ["opencode", "antigravity"]) {
    assert.equal(registry.canReviewFamily({ provider }, ["gpt"]), false);
    assert.equal(registry.canReviewFamily({ provider, model: "router/auto" }, ["gpt"]), false);
    assert.equal(registry.canReviewFamily({ provider, model: "openai/o3" }, ["gpt"]), false);
    assert.equal(registry.canReviewFamily({ provider, model: "openai/o3" }, ["claude"]), true);
  }
  for (const provider of ["grok", "demo", "nanocode", "other"])
    assert.equal(registry.canReviewFamily({ provider }, ["claude"]), false);
});

const custom: CustomDriverInput = {
  id: "local-agent", label: "Local agent", command: "agent", args: ["--format", "jsonl"],
  executionClass: "structured-headless", supportsHooks: true, model: "openai/o3", family: "gpt", billing: "metered",
};

test("custom protocols register without certifying their own permissions, meter, family or sandbox", () => {
  const local = new ProviderRegistry();
  for (const executionClass of ["interactive-pty", "structured-headless", "api-sdk", "isolated-remote"] as const) {
    const id = "test-" + executionClass;
    const driver = local.registerCustomDriver({ ...custom, id, executionClass });
    assert.equal(driver.executionClass, executionClass);
    assert.equal(driver.supportsStructuredStream, executionClass === "structured-headless");
    assert.equal(driver.builtIn, false);
    assert.equal(driver.ownerOnlyPrompts, true);
    assert.equal(driver.headlessPermissionChannel, false);
    assert.deepEqual(driver.trust, {
      billing: "unpriced", usageCovered: false, supportsAutoMergeReview: false,
      supportsSpritePlacement: false, readOnlySandboxVerified: false,
    });
    assert.equal(local.isMetered(id), false);
    assert.equal(local.isUsageCovered(id), false);
    assert.equal(local.canDelegatePermissions(id), false);
    assert.equal(local.familyOf({ provider: id, model: "gpt-5" }), undefined);
    assert.equal(local.canReviewFamily({ provider: id, model: "gpt-5" }, ["claude"]), false);
    assert.equal(Reflect.set(driver.trust, "usageCovered", true), false);
    assert.equal(Reflect.set(driver, "ownerOnlyPrompts", false), false);
    assert.equal(Reflect.set(driver.config.args, "0", "other"), false);
    assert.equal(registry.get(id), undefined);
  }
  assert.equal(local.list().length, 11);
  assert.equal(local.listBuiltIn().length, 7);
  assert.throws(() => local.require("missing"), /Unknown driver/);
  assert.equal(local.isUsageCovered("missing"), false);
  assert.equal(local.canDelegatePermissions("missing"), false);
  assert.deepEqual(local.capabilitiesFor("missing"), { observesToolInputs: false });
});

test("host certification is bound to the validated command and grants only the verified capabilities", () => {
  const local = new ProviderRegistry({}, config => {
    if (config.command !== "agent" || config.model !== "openai/o3") return undefined;
    if (config.id === "price-only") return { billing: "metered" };
    return { defaultFamily: "gpt", supportsAutoMergeReview: true, readOnlySandboxVerified: true, billing: "metered", usageCovered: true };
  });
  const { id } = local.registerCustomDriver(custom);
  assert.equal(local.isMetered(id), true);
  assert.equal(local.isUsageCovered(id), true);
  assert.equal(local.require(id).trust.supportsSpritePlacement, false);
  assert.equal(local.canDelegatePermissions(id), false);
  assert.equal(local.canReviewFamily({ provider: id }, ["claude"]), true);
  assert.equal(local.canReviewFamily({ provider: id }, ["gpt"]), false);
  for (const model of ["auto", "claude-opus", "unrecognized", "openai/o4"])
    assert.equal(local.canReviewFamily({ provider: id, model }, ["gemini"]), false);
  local.registerCustomDriver({ ...custom, id: "price-only" });
  assert.equal(local.isMetered("price-only"), true);
  assert.equal(local.isUsageCovered("price-only"), false);
  assert.equal(local.canReviewFamily({ provider: "price-only" }, ["claude"]), false);
  local.registerCustomDriver({ ...custom, id: "replacement", command: "other" });
  assert.equal(local.isUsageCovered("replacement"), false);
  assert.equal(local.familyOf({ provider: "replacement" }), undefined);
  assert.throws(() => new ProviderRegistry({}, () => ({ supportsAutoMergeReview: true })).registerCustomDriver(custom), /certified family/);
});

test("failed registrations cannot replace a driver or inject host claims", () => {
  const local = new ProviderRegistry();
  const original = local.registerCustomDriver(custom);
  for (const id of [...providers, "nanocode", custom.id, "a", "A2", "0a", "a/b", "ab_", "a".repeat(41), "constructor", "__proto__"])
    assert.throws(() => local.registerCustomDriver({ ...custom, id, command: "replacement" }), id);
  for (const command of ["", " ", "-option", "./agent", "../agent", "/bin/../agent", "agent --args", "agent;exit", "agent\n", "agent\0"])
    assert.throws(() => local.registerCustomDriver({ ...custom, command, id: "bad-command" }));
  for (const claims of [{ trust: { usageCovered: true } }, { usageCovered: true }, { builtIn: true }, { headlessPermissionChannel: true }, { ownerOnlyPrompts: false }]) {
    const input = { ...custom, id: "forged", ...claims };
    assert.throws(() => local.registerCustomDriver(input));
  }
  assert.equal(local.get("forged"), undefined);
  assert.equal(local.get(custom.id), original);
  assert.equal(local.require("claude").builtIn, true);
  assert.equal(Reflect.set(local.require("claude").trust, "defaultFamily", "other"), false);
});

test("readConfig validates and registers custom drivers per host and leaves old configs unchanged", t => {
  const root = mkdtempSync(join(tmpdir(), "infinite-drivers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keyFile = join(root, "key");
  const file = join(root, "config.json");
  writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const load = (customDrivers?: unknown, extra?: object) => {
    writeFileSync(file, JSON.stringify({
      port: 0, origin: "https://example.com", environment: "local",
      stateDir: join(root, "state"), runDir: join(root, "run"), keyFile,
      tokens: [{ id: "owner", label: "Owner", role: "owner", hash: "a".repeat(64) }],
      projects: [{ id: "project", name: "Project", path: join(root, "project") }],
      customDrivers, ...extra,
    }));
    return readConfig(file);
  };
  const legacy = load();
  assert.equal("customDrivers" in legacy.config, false);
  assert.equal("providerRegistry" in legacy, false);
  const { id, ...spec } = custom;
  const drivers = {
    [id]: spec,
    console: { command: "/opt/bin/agent", executionClass: "interactive-pty", supportsResume: true },
    service: { command: "api-adapter", executionClass: "api-sdk" },
    remote: { command: "remote-adapter", args: ["--region", "test region"], executionClass: "isolated-remote" },
  };
  const { config, providerRegistry } = load(drivers);
  assert.ok(providerRegistry);
  assert.deepEqual(config.customDrivers?.[id], spec);
  assert.deepEqual(config.customDrivers?.service.args, []);
  assert.equal(providerRegistry.require("console").supportsResume, true);
  assert.equal(providerRegistry.isMetered(id), false);
  assert.equal(providerRegistry.familyOf({ provider: id }), undefined);
  const registered = providerRegistry.require("remote");
  assert.ok(!registered.builtIn);
  assert.deepEqual(registered.config.args, drivers.remote.args);
  assert.equal(load({}).providerRegistry?.get(id), undefined);
  assert.equal(registry.get(id), undefined);
  for (const invalid of [[], "invalid", null]) assert.throws(() => load(invalid), /customDrivers/);
  for (const driver of ["nanocode", id]) {
    assert.throws(() => load(drivers, { agents: { [driver]: { command: "agent", args: [] } } }), /agents/);
    assert.throws(() => load(drivers, { usage: { budgets: { [driver]: { usd: 1 } } } }), /budgets/);
  }
  for (const name of [...providers, "nanocode", "a", "__proto__", "constructor", "bad id"])
    assert.throws(() => load({ [name]: spec }), /customDrivers/, name);
  for (const invalid of [
    null, [], "agent", {}, { command: "" }, { command: "agent --json" }, { command: "agent\0" },
    { args: "one" }, { args: [true] }, { args: ["a\nb"] }, { args: ["\0"] },
    { executionClass: "shell" }, { model: " " }, { family: "bad id" }, { billing: "free" }, { label: "" },
    { supportsHooks: 1 }, { trust: {} }, { usageCovered: true }, { defaultFamily: "gpt" }, { headlessPermissionChannel: true },
    { readOnlySandboxVerified: true }, { supportsSpritePlacement: true }, { supportsAutoMergeReview: true }, { ownerOnlyPrompts: false },
  ]) {
    const entry = invalid && typeof invalid === "object" && Object.keys(invalid).length ? { ...spec, ...invalid } : invalid;
    assert.throws(() => load({ [id]: entry }), /customDrivers/, JSON.stringify(invalid));
  }
  assert.throws(() => load(drivers, {
    enableDemo: true, deployment: { mode: "tenant-development", tenantId: randomUUID() },
  }), /only the rehearsal provider/);
  const isolation = { user: "isolated_reviewer", launcherDir: join(root, "launchers"), workRoot: join(root, "work") };
  assert.throws(() => load({
    wrapped: { ...spec, command: "sudo", args: ["-u", isolation.user, "--", "agent"] },
  }, { permissionAgent: { isolation } }), /different account.*sudo target/);
});
