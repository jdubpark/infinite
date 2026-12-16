import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tomlString } from "../packages/host/src/launch.js";
import { Manager } from "../packages/host/src/manager.js";
import { deliveryReadRules } from "../packages/host/src/team-member-launch.js";
import { memberLaunchInstructions } from "../packages/host/src/team-prompt-sections.js";
import type { Manager as ManagerType } from "../packages/host/src/manager.js";
import { TeamService } from "../packages/host/src/teams.js";
import type { TeamMember, TeamModelProfile } from "../packages/host/src/team-types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { fixture } from "./team-fixture.js";

const PROMPT = "Member prompt: review the change.";
const INSTRUCTIONS = "Short path to your scratch directory: /tmp/infinite-1/abc. Set TMPDIR to it.";
const claudeLight: TeamModelProfile = { id: "haiku-medium", label: "Claude implementer", provider: "claude", model: "claude-haiku-5-5", effort: "medium", tier: "light" };

test("a host-launched member gets its scratch directory and instructions in the launch header", async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const scratch = realpathSync(mkdtempSync("/tmp/inf-member-scratch-"));
  let link: string | undefined;
  t.after(() => { if (link) try { unlinkSync(link); } catch {} rmSync(scratch, { recursive: true, force: true }); });
  const memberId = randomUUID();
  f.run.members = [{ runId: f.run.id, memberId, revision: 1, role: "reviewer", taskId: "a", provider: "claude", modelProfile: claudeLight,
    sessionId: randomUUID(), title: "Reviewer: a", status: "queued", cwd: f.run.workspace, baseCommit: f.run.baseCommit,
    prompt: "Review a.txt", cursor: 0, stopRequestId: randomUUID(), scratchDirectory: scratch } as TeamMember];
  f.run.status = "implementing"; f.run.parallelism = 2; f.run.headCommit = f.run.baseCommit;
  f.run.tasks = [{ id: "a", title: "Write a", instructions: "Write a.txt", paths: ["a.txt"], dependsOn: [], status: "running", memberId }];
  f.writeTeam();
  const teams: TeamService = f.openTeam();
  const internal = teams as unknown as { record(id: string): unknown; step(stored: unknown): Promise<void> };
  await internal.step(internal.record(f.run.id));
  assert.equal(f.launches.length, 1);
  const { member } = f.launches[0]!;
  assert.ok(member, "the launch carries a member scope");
  assert.equal(member.scratch, scratch);
  const shortPath = member.instructions.match(/\/tmp\/infinite-[^\s:]+/)?.[0]?.replace(/\.$/, "");
  assert.ok(shortPath, `the instructions name a short path: ${member.instructions}`);
  link = shortPath;
  assert.equal(realpathSync(shortPath), scratch);
  assert.match(member.instructions, /TMPDIR/);
  assert.equal(member.instructions, memberLaunchInstructions({ provider: "claude", role: "reviewer", scratch, shortPath, merges: false }));
});

async function launch(provider: "claude" | "codex", role: string, header: (scratch: string) => object, retries = 0) {
  const root = mkdtempSync("/tmp/inf-member-wiring-");
  const log = join(root, "launch.json");
  const agent = join(root, "agent.mjs");
  writeFileSync(agent, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2) }));
setTimeout(() => process.exit(0), 300);
`);
  const host = await fixture("success", undefined, {}, { noServer: true });
  try {
    const config = host.host.config;
    config.agents[provider] = { command: process.execPath, args: [agent] };
    const manager: ManagerType = new Manager(config, readFileSync(config.keyFile));
    const cwd = join(config.teams!.workspaceDir, randomUUID(), "integration");
    mkdirSync(cwd, { recursive: true });
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const assignment = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role, taskId: "a" } as never;
    const request = { requestId: randomUUID(), projectId: "rehearsal", provider, title: "Member", prompt: PROMPT };
    const session = await manager.createTeamSession(request, assignment, cwd, undefined, undefined, false, header(scratch));
    await waitFor(() => existsSync(log), Boolean, 60000);
    const args = (JSON.parse(readFileSync(log, "utf8")) as { args: string[] }).args;
    const again = [];
    for (let i = 0; i < retries; i++) again.push(await manager.createTeamSession(request, assignment, cwd, undefined, undefined, false, header(scratch)));
    const bare = retries ? await manager.createTeamSession(request, assignment, cwd) : undefined;
    return { session, args, scratch, again, bare, prompt: args.find(arg => arg.includes("Member prompt:")), cwd };
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a Codex reviewer starts with the member permission profile that makes its scratch directory writable", { timeout: 120000 }, async () => {
  const run = await launch("codex", "reviewer", scratch => ({ member: { scratch, instructions: INSTRUCTIONS } }));
  assert.ok(run.args.includes('default_permissions="infinite_member"'));
  assert.ok(run.args.includes(`permissions.infinite_member.filesystem={":root"="read",${tomlString(run.scratch)}="write"}`));
  assert.ok(run.prompt?.endsWith(INSTRUCTIONS), `the prompt ends with the instructions: ${run.prompt}`);
  assert.ok(run.prompt?.includes(`${PROMPT}\n\n`));
  assert.equal(run.session.initialPrompt, PROMPT, "the session record keeps the prompt the team gave");
});

test("a Claude delivery member starts with the read-only command rules allowed", { timeout: 120000 }, async () => {
  const run = await launch("claude", "delivery", scratch => ({ member: { scratch, instructions: INSTRUCTIONS } }));
  const rules = deliveryReadRules(run.cwd);
  const at = run.args.flatMap((arg, index) => arg === "--allowedTools" ? [index] : []);
  assert.ok(at.some(index => rules.every((rule, offset) => run.args[index + 1 + offset] === rule)), `argv: ${run.args.join(" ")}`);
  assert.ok(rules.every(rule => !/git (push|commit)|gh pr (create|merge|edit|close)/.test(rule)));
});

test("a retry with the same request returns the existing session, with or without the member scope", { timeout: 120000 }, async () => {
  const run = await launch("codex", "reviewer", scratch => ({ member: { scratch, instructions: INSTRUCTIONS } }), 1);
  assert.equal(run.again[0]!.id, run.session.id);
  assert.equal(run.bare!.id, run.session.id, "a session made before the scope existed still matches its retry");
});

test("a launch without a member scope has no member profile, rules or instructions", { timeout: 120000 }, async () => {
  const codex = await launch("codex", "reviewer", () => ({}));
  assert.ok(!codex.args.some(arg => arg.includes("infinite_member")));
  assert.equal(codex.prompt, PROMPT);
  const claude = await launch("claude", "delivery", () => ({}));
  assert.ok(!claude.args.some(arg => arg.startsWith("Bash(gh pr") || arg.startsWith("Read(./.git")));
  assert.equal(claude.prompt, PROMPT);
});

test("a member scope with a relative scratch directory, empty instructions or oversized instructions is refused", { timeout: 120000 }, async () => {
  const bad: object[] = [
    { member: { scratch: "scratch/relative", instructions: INSTRUCTIONS } },
    { member: { scratch: "/tmp/abs", instructions: "" } },
    { member: { scratch: "/tmp/abs", instructions: "x".repeat(4097) } },
    { member: { scratch: "/tmp/abs", instructions: "a\0b" } },
  ];
  for (const header of bad) {
    await assert.rejects(launch("codex", "reviewer", () => header), error => (error as { status?: number }).status === 400, JSON.stringify(header).slice(0, 80));
  }
});
