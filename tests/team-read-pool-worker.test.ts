import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import type { TeamAssignment } from "../packages/host/src/team-types.js";
import { waitFor } from "./helpers.js";
import { fixture, mixedLineup } from "./team-fixture.js";

test("direct CLI reports get corrections in the same Antigravity and OpenCode sessions before a receipt is recorded", { timeout: 120000 }, async () => {
  const lineup = { ...mixedLineup, coordinator: { id: "coordinator", label: "Coordinator", provider: "antigravity" as const,
    model: "gemini-4-neon-xhigh", effort: "xhigh" as const } };
  const f = await fixture("mcp", lineup, {}, { noServer: true });
  try {
    f.host.config.agents.antigravity = f.host.config.agents.demo;
    const service = await f.openTeamService();
    const run = await service.create(f.create());
    const capabilityFile = join(f.receipts, "mcp-capability.json");
    const caller = async (role: string, previous?: string) => {
      const member = await waitFor(async () => {
        if (!existsSync(capabilityFile)) return;
        const binding = JSON.parse(readFileSync(capabilityFile, "utf8")).assignment as TeamAssignment;
        return service.get(run.id).members.find(item => item.role === role && item.memberId === binding.memberId &&
          item.memberId !== previous && item.status === "running");
      }, Boolean, 30000);
      assert.ok(member);
      const capability = JSON.parse(readFileSync(capabilityFile, "utf8"));
      const env = { ...process.env, INFINITE_HOOK_URL: capability.url, INFINITE_HOOK_TOKEN: capability.token,
        INFINITE_TEAM_ASSIGNMENT: JSON.stringify(capability.assignment) };
      const report = (body: unknown, cwd = member.cwd) => new Promise<string>((done, reject) => {
        const cli = execFile(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("packages/host/src/team-report.ts")],
          { cwd, env, timeout: 15000 }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : done(stdout));
        cli.stdin!.end(JSON.stringify(body));
      });
      return { member, report };
    };
    const request = (agentProfileId: string) => ({ kind: "read", summary: "Inspect files", phases: [{ id: "inventory", steps: [
      { id: "files", title: "List files", instructions: "List the source files", output: "list", agentProfileId },
    ] }] });
    const pm = await caller("project-manager");
    assert.equal(pm.member.provider, "antigravity");
    const callerDir = join(f.receipts, "cli-caller");
    mkdirSync(join(callerDir, ".git"), { recursive: true });
    const context = JSON.parse(readFileSync(join(pm.member.cwd, ".git", "infinite-team-context.json"), "utf8"));
    context.readGrant.profiles.push("unapproved");
    writeFileSync(join(callerDir, ".git", "infinite-team-context.json"), JSON.stringify(context));
    await assert.rejects(pm.report(request("unapproved"), callerDir), /unknown-profile at phases\[0\]\.steps\[0\]\.agentProfileId/);
    assert.equal(service.get(run.id).reads, undefined);
    assert.match(await pm.report(request("spark-high")), /Team report recorded/);

    const scout = await caller("scout");
    assert.equal(scout.member.provider, "opencode");
    const findings = { summary: "Observed the source", evidence: [{ source: "original.txt", observation: "The file exists" }] };
    await assert.rejects(scout.report({ kind: "read-result", output: "findings", partial: false, ...findings }), /assigned.*list/);
    await assert.rejects(scout.report({ kind: "findings", ...findings }), /assigned.*list/);
    const found = await scout.report({ kind: "read-result", output: "list", partial: false,
      summary: "One source file", items: [{ key: "original", title: "Original file", source: "original.txt" }] });
    assert.match(found, /Team report recorded/);

    const next = await caller("project-manager", pm.member.memberId);
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(next.report(request("unapproved")), /unknown-profile/);
    const last = await next.report(request("unapproved"));
    assert.match(last, /Team report recorded/);
    const corrected = await caller("project-manager", next.member.memberId);
    const feedback = JSON.parse(readFileSync(join(corrected.member.cwd, ".git", "infinite-team-context.json"), "utf8")).feedback;
    assert.match(feedback, /unknown-profile/);
    assert.equal(service.get(run.id).reads?.requests.length, 1);
    assert.equal(service.get(run.id).members.filter(member => member.role === "scout").length, 1);
  } finally { await f.close(); }
});
