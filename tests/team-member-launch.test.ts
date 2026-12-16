import test from "node:test";
import assert from "node:assert/strict";
import { deliveryReadRules, memberLaunchProfile } from "../packages/host/src/team-member-launch.js";
import { headlessLaunch, tomlString } from "../packages/host/src/launch.js";
import type { AgentProfile } from "../packages/host/src/types.js";

const CWD = "/srv/teams/run-1/members/m1";
const SCRATCH = "/srv/teams/run-1/scratch/m1";
const PROFILE_ARGS = ["-c", 'default_permissions="infinite_member"', "-c", `permissions.infinite_member.filesystem={":root"="read",${tomlString(SCRATCH)}="write"}`];

const codex = (args: string[], role: Parameters<typeof memberLaunchProfile>[2] = "reviewer", command = "codex") =>
  memberLaunchProfile("codex", { command, args }, role, CWD, SCRATCH);

test("a Codex reviewer gets only the two profile overrides", () => {
  const out = codex([]);
  assert.deepEqual(out.args, PROFILE_ARGS);
  assert.equal(out.command, "codex");
  const text = out.args.join(" ");
  assert.ok(!text.includes("--add-dir") && !text.includes("network") && !text.includes(CWD));
  assert.ok(!/\/tmp|:slash_tmp|:tmpdir/.test(text));
});

test("a Codex reviewer loses --sandbox, keeps other flags and gains network when workspace-write had it", () => {
  const out = codex(["--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", "sandbox_workspace_write.network_access=true"]);
  assert.deepEqual(out.args, [
    "--ask-for-approval", "on-request", "-c", "sandbox_workspace_write.network_access=true",
    ...PROFILE_ARGS, "-c", "permissions.infinite_member.network.enabled=true",
  ]);
});

test("every mode selector spelling is removed for a reviewer", () => {
  const spellings: string[][] = [
    ["--sandbox", "danger-full-access"], ["--sandbox=danger-full-access"], ["-s", "workspace-write"], ["-sread-only"], ["-s=read-only"],
    ["-c", 'sandbox_mode="read-only"'], ["-csandbox_mode=read-only"], ["-c=sandbox_mode=read-only"], ["--config", "sandbox_mode=read-only"],
    ["--config=sandbox_mode=read-only"], ["-c", 'default_permissions=":workspace"'], ["-c", ' "default_permissions" = ":read-only"'],
  ];
  for (const spelling of spellings) {
    const out = codex(["-p", "work", ...spelling, "--add-dir", "/srv/extra"]);
    assert.deepEqual(out.args, ["-p", "work", "--add-dir", "/srv/extra", ...PROFILE_ARGS], spelling.join(" "));
  }
});

test("network is granted only when the removed selector named workspace-write", () => {
  const readOnly = codex(["-c", 'sandbox_mode="read-only"', "-c", "sandbox_workspace_write.network_access=true"]);
  assert.ok(!readOnly.args.join(" ").includes("network.enabled"));
  const configured = codex(["-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=true"]);
  assert.ok(configured.args.includes("permissions.infinite_member.network.enabled=true"));
  const noAccess = codex(["-s", "workspace-write"]);
  assert.ok(!noAccess.args.join(" ").includes("network.enabled"));
});

test("a trailing selector without a value is removed so it cannot swallow the appended override", () => {
  assert.deepEqual(codex(["--sandbox"]).args, PROFILE_ARGS);
});

test("read-only roles other than reviewer get the profile; writing roles only get --add-dir", () => {
  for (const role of ["project-manager", "scout", "delivery", "intent-checker", "evaluator", "judge"] as const) {
    assert.deepEqual(codex(["--sandbox", "workspace-write"], role).args, PROFILE_ARGS, role);
  }
  for (const role of ["implementer", "integrator"] as const) {
    assert.deepEqual(codex(["--sandbox", "workspace-write", "-c", "x=1"], role).args, ["--sandbox", "workspace-write", "-c", "x=1", "--add-dir", SCRATCH], role);
  }
});

test("bypass flags leave the Codex profile unchanged", () => {
  for (const flag of ["--dangerously-bypass-approvals-and-sandbox", "--yolo", "--approve-for-me"]) {
    const input: AgentProfile = { command: "codex", args: [flag] };
    assert.equal(memberLaunchProfile("codex", input, "reviewer", CWD, SCRATCH), input);
    assert.equal(memberLaunchProfile("codex", input, "implementer", CWD, SCRATCH), input);
  }
});

test("sudo profiles keep their prefix, and an invalid shape is unchanged", () => {
  const out = codex(["-n", "-u", "agent", "--", "codex", "--sandbox", "read-only", "exec"], "reviewer", "/usr/bin/sudo");
  assert.deepEqual(out.args, ["-n", "-u", "agent", "--", "codex", "exec", ...PROFILE_ARGS]);
  const writer = codex(["-n", "--", "codex", "exec"], "implementer", "sudo");
  assert.deepEqual(writer.args, ["-n", "--", "codex", "exec", "--add-dir", SCRATCH]);
  for (const args of [["-n", "codex"], ["-E", "--", "codex"], ["--", "--version"]]) {
    const input: AgentProfile = { command: "sudo", args };
    assert.equal(memberLaunchProfile("codex", input, "reviewer", CWD, SCRATCH), input);
  }
});

test("coordinators and other providers are unchanged, and the input is not mutated", () => {
  const input: AgentProfile = { command: "codex", args: ["--sandbox", "read-only"] };
  const snapshot = structuredClone(input);
  for (const role of ["permission-coordinator", "mission-coordinator"] as const) {
    assert.equal(memberLaunchProfile("codex", input, role, CWD, SCRATCH), input);
    assert.equal(memberLaunchProfile("claude", input, role, CWD, SCRATCH), input);
  }
  assert.equal(memberLaunchProfile("opencode", input, "reviewer", CWD, SCRATCH), input);
  memberLaunchProfile("codex", input, "reviewer", CWD, SCRATCH);
  assert.deepEqual(input, snapshot);
});

test("a scratch path with a quote and DEL is encoded as the launcher encodes it", () => {
  const scratch = '/srv/teams/odd"dir\x7f/m1';
  const out = memberLaunchProfile("codex", { command: "codex", args: [] }, "reviewer", CWD, scratch);
  assert.equal(out.args[3], `permissions.infinite_member.filesystem={":root"="read",${tomlString(scratch)}="write"}`);
  assert.ok(out.args[3].includes('\\"') && out.args[3].includes("\\u007f"));
});

test("Claude delivery gets the read rules and other Claude roles do not", () => {
  const input: AgentProfile = { command: "claude", args: ["-p"] };
  const out = memberLaunchProfile("claude", input, "delivery", CWD, SCRATCH);
  assert.deepEqual(out.args, ["-p", "--allowedTools", ...deliveryReadRules(CWD)]);
  assert.deepEqual(input.args, ["-p"]);
  assert.equal(out.command, "claude");
  for (const role of ["reviewer", "implementer"] as const) assert.equal(memberLaunchProfile("claude", input, role, CWD, SCRATCH), input);
  const codexDelivery = codex([], "delivery");
  assert.ok(!codexDelivery.args.includes("--allowedTools") && !codexDelivery.args.join(" ").includes("network"));
});

test("delivery rules cover the listed reads and no write command", () => {
  const rules = deliveryReadRules(CWD);
  assert.ok(rules.includes("Read(./.git/infinite-team-context.json)"));
  assert.ok(rules.includes(`Read(/${CWD}/.git/infinite-team-context.json)`));
  assert.ok(rules.includes("Bash(git ls-remote https://github.com/*)"));
  assert.ok(rules.includes("Bash(git ls-remote --refs https://github.com/*)"));
  for (const view of ["view", "list", "checks"]) assert.ok(rules.some(rule => rule.startsWith(`Bash(gh pr ${view}`)), view);
  const prefixes: string[] = [];
  for (const rule of rules) {
    const match = /^(Read|Bash)\((.*)\)$/.exec(rule);
    assert.ok(match, rule);
    if (match[1] === "Bash") prefixes.push(match[2].replace(/(?::\*|\*)$/, ""));
  }
  const writes = [
    "git push", "git fetch", "gh pr merge", "gh pr create", "gh pr edit", "gh pr comment", "gh pr close", "gh pr review", "gh pr ready",
    "gh pr checkout", "gh api", "git ls-remote --upload-pack=x https://github.com/o/r", "rm",
  ];
  for (const write of writes) for (const prefix of prefixes) assert.ok(!write.startsWith(prefix), `${prefix} covers ${write}`);
});

test("delivery rules add the absolute form only for a plain absolute path", () => {
  assert.equal(deliveryReadRules("relative/dir").length, deliveryReadRules(CWD).length - 1);
  assert.equal(deliveryReadRules("/srv/with space").length, deliveryReadRules(CWD).length - 1);
  assert.ok(!deliveryReadRules("/srv/a)b").some(rule => rule.includes("a)b")));
});

test("the headless launch of a Claude delivery member serves every rule", () => {
  const profile = memberLaunchProfile("claude", { command: "claude", args: ["-p"] }, "delivery", CWD, SCRATCH);
  const launch = headlessLaunch("claude", profile, true);
  assert.equal(launch.unservable, undefined);
  for (const rule of deliveryReadRules(CWD)) assert.ok(launch.allowlist.includes(rule), rule);
});
