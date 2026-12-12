import test from "node:test";
import type { Prompt } from "@infinite/attention";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { claimControl, waitFor, type Host } from "./helpers.js";
import { lineupProfiles, teamLineupSchema, type TeamLineup, type TeamModelProfile, type TeamRun } from "../packages/host/src/team-types.js";
import { permissionFollowUpPrompt, refreshReportingInstructions, retargetPrompt, teamPrompt } from "../packages/host/src/team-prompts.js";
import { permissionAuthorityHash, permissionEvidenceHash, permissionReuseKey } from "../packages/host/src/team-permissions.js";
import { collectPermissionEvidence } from "../packages/host/src/team-permission-evidence.js";
import { reportErrorMessage, submitTeamReport } from "../packages/host/src/team-report-client.js";
import { limitLineup as fallbackLineup, mixedLineup, fixture } from "./team-fixture.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { Manager } from "../packages/host/src/manager.js";

function permissionWorkspaceEvidenceHash(prompt: Prompt, cwd: string, changedPaths: string[]) {
  const evidence = collectPermissionEvidence({ prompt, cwd, changedPaths });
  return createHash("sha256").update(JSON.stringify({ changedPaths, evidence: evidence.digest })).digest("hex");
}

test("the stdio MCP report tool validates input, waits for the worker receipt, and deduplicates across helper restarts", { timeout: 60000 }, async () => {
  const f = await fixture("mcp");
  const children: { close: () => Promise<void> }[] = [];
  let releaseResponse: (() => void) | undefined;
  let forwardTarget = "";
  let requests = 0;
  let acknowledge!: () => void;
  const accepted = new Promise<void>(resolve => { acknowledge = resolve; });
  const proxy = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests++;
      const upstream = await fetch(`${forwardTarget}/team-report`, { method: "POST", headers: {
        "Content-Type": "application/json", Authorization: request.headers.authorization ?? "",
      }, body });
      const text = await upstream.text();
      const reply = () => { response.writeHead(upstream.status); response.end(text); };
      if (requests === 1 && upstream.status === 204) {
        releaseResponse = reply;
        acknowledge();
      } else reply();
    } catch { response.writeHead(502).end(); }
  });
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const running = await waitFor(() => f.get(created.body.id), run => run.members.some(member => member.status === "running") && existsSync(join(f.receipts, "mcp-capability.json")), 30000);
    const member = running.members[0];
    await claimControl(f.host, member.sessionId, "owner");
    const capability = JSON.parse(readFileSync(join(f.receipts, "mcp-capability.json"), "utf8"));
    forwardTarget = capability.url;
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const port = (proxy.address() as { port: number }).port;

    function startMcp() {
      const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("packages/host/src/team-mcp.ts")], {
        cwd: f.source, stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, INFINITE_HOOK_URL: `http://127.0.0.1:${port}/hook`,
          INFINITE_HOOK_TOKEN: capability.token, INFINITE_TEAM_ASSIGNMENT: JSON.stringify(capability.assignment) },
      });
      let next = 0;
      const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
      const lines = createInterface({ input: child.stdout });
      lines.on("line", text => {
        let value: any;
        try { value = JSON.parse(text); } catch {
          for (const item of pending.values()) item.reject(new Error("MCP stdout contained a non-JSON message"));
          return;
        }
        const item = pending.get(value.id);
        if (item) { pending.delete(value.id); clearTimeout(item.timer); item.resolve(value); }
      });
      child.stderr.resume();
      child.on("exit", () => {
        for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error("MCP helper exited before replying")); }
        pending.clear();
      });
      const rpc = (method: string, params: unknown = {}) => {
        const id = ++next;
        const response = new Promise<any>((resolve, reject) => {
          const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} did not reply`)); }, 10000);
          pending.set(id, { resolve, reject, timer });
        });
        void response.catch(() => {});
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        return response;
      };
      const initialize = async () => {
        const response = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Infinite boundary test", version: "1" } });
        assert.equal(response.result.protocolVersion, "2025-11-25");
        assert.ok(response.result.capabilities.tools);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      };
      const close = async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
        lines.close();
      };
      const client = { rpc, initialize, close };
      children.push(client);
      return client;
    }

    const client = startMcp();
    await client.initialize();
    const listing = await client.rpc("tools/list");
    assert.equal(listing.result.tools.length, 1);
    assert.equal(listing.result.tools[0].name, "report");
    assert.ok(listing.result.tools[0].inputSchema.properties.report);
    const questionSchema = listing.result.tools[0].inputSchema.properties.report.oneOf.find((branch: any) => branch.properties?.kind?.const === "question");
    assert.deepEqual(questionSchema.properties.answerMode.enum, ["approval", "single", "multiple"], "The MCP schema exposes selectable answer modes");
    assert.ok(questionSchema.required.includes("recommendation"), "The MCP schema requires a recommendation on every question");
    const invalid = await client.rpc("tools/call", { name: "report", arguments: { report: { kind: "plan", summary: "No tasks supplied" } } });
    assert.equal(invalid.result.isError, true);
    const invalidApproval = await client.rpc("tools/call", { name: "report", arguments: { report: { kind: "question", question: "Proceed?", options: ["Approve"], answerMode: "approval", recommendation: { answers: ["Approve"], reason: "Scoped." } } } });
    assert.equal(invalidApproval.result.isError, true, "The MCP boundary enforces approval option cardinality from the refined schema");
    assert.equal((await client.rpc("tools/call", { name: "report", arguments: { report: { kind: "question", question: "Proceed?", options: ["Approve", "Deny"] } } })).result.isError, true, "A question without a recommendation is refused");
    assert.equal(requests, 0, "Malformed report input must not reach the worker");
    const report = { kind: "blocked", summary: "MCP report boundary evidence", blocker: {
      cause: { status: "hypothesis", detail: "The provider may not expose the required tool." },
      issueRefs: ["TASK-123"], sourceRefs: ["packages/host/src/team-prompts.ts@abc123"],
      attemptedFixes: [{ fix: "Checked the assignment's available tools.", outcome: "The required capability remains unavailable." }],
      proposedRecovery: "Request an owner-authorized supported capability.", prevention: "Check provider capabilities before dispatch.",
      validationEvidence: [{ sourceRef: "packages/host/src/team-prompts.ts", observation: "The assignment lists its available tools." }],
    } };
    const forged = await client.rpc("tools/call", { name: "report", arguments: { report, memberId: randomUUID() } });
    assert.equal(forged.result.isError, true);
    assert.equal(requests, 0, "Tool callers cannot substitute an assignment identity");
    let settled = false;
    const delivery = client.rpc("tools/call", { name: "report", arguments: { report } });
    void delivery.then(() => { settled = true; }, () => { settled = true; });
    assert.equal(await Promise.race([accepted.then(() => true), delivery.then(() => false)]), true, "The report must reach the durable worker endpoint");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, "A tool result cannot claim success before the durable endpoint acknowledgment arrives");
    const eventsBeforeAck = await f.host.fetchApi(`/sessions/${member.sessionId}/events`);
    const recorded = eventsBeforeAck.body.events.filter((event: any) => event.type === "team-report");
    assert.equal(recorded.length, 1, "The real worker already journaled the held receipt");
    assert.equal(recorded[0].data.runId, running.id);
    assert.equal(recorded[0].data.memberId, member.memberId);
    assert.equal(recorded[0].data.revision, running.revision);
    assert.deepEqual(recorded[0].data.report.blocker, report.blocker, "the durable worker journal retains structured blocker evidence");
    const release = releaseResponse!;
    releaseResponse = undefined;
    release();
    const delivered = await delivery;
    assert.notEqual(delivered.result.isError, true);
    assert.equal(delivered.result.structuredContent.requestId, recorded[0].data.requestId);
    assert.equal(delivered.result.structuredContent.memberId, member.memberId);
    await client.close();

    const restarted = startMcp();
    await restarted.initialize();
    const repeated = await restarted.rpc("tools/call", { name: "report", arguments: { report: { blocker: report.blocker, summary: report.summary, kind: report.kind } } });
    assert.notEqual(repeated.result.isError, true);
    assert.equal(repeated.result.structuredContent.requestId, delivered.result.structuredContent.requestId, "The same validated report retains its request identity across helper processes");
    const conflict = await restarted.rpc("tools/call", { name: "report", arguments: { report: { ...report, summary: "A conflicting result" } } });
    assert.equal(conflict.result.isError, true);
    const eventsAfterRetry = await f.host.fetchApi(`/sessions/${member.sessionId}/events`);
    assert.equal(eventsAfterRetry.body.events.filter((event: any) => event.type === "team-report").length, 1, "A retry or conflict must not create another recorded report");
    assert.equal(requests, 3);
  } finally {
    releaseResponse?.();
    await Promise.all(children.map(child => child.close()));
    proxy.closeAllConnections(); proxy.close();
    await f.close();
  }
});

test("OpenCode team members journal each step with its tokens and cost", { timeout: 120000 }, async () => {
  const lineup = structuredClone(mixedLineup);
  lineup.implementers = [
    lineup.implementers[0],
    { id: "deepseek-high", label: "DeepSeek implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "high", tier: "light", dataUse: "contributor" },
  ];
  const f = await fixture("usage", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const finished = await f.settled(created.body.id);
    assert.equal(finished.status, "ready-for-review", JSON.stringify(finished));
    const implementers = finished.members.filter(member => member.role === "implementer");
    assert.equal(implementers.length, 2);
    for (const member of implementers) {
      const worker = JSON.parse(readFileSync(join(f.receipts, `${member.memberId}.json`), "utf8"));
      assert.equal(worker.provider, "opencode");
      assert.ok(worker.argv.join(" ").includes("--format json"), "Headless OpenCode must be launched with JSON output");
      const usage: any[] = [];
      for (let after = 0, more = true; more;) {
        const page = await f.host.fetchApi(`/sessions/${member.sessionId}/events?types=usage&after=${after}&limit=200`);
        assert.equal(page.status, 200);
        usage.push(...page.body.events.filter((event: any) => event.type === "usage"));
        ({ cursor: after, more } = page.body);
      }
      assert.equal(usage.length, 2, "Each step-finish is journaled once; text and plain lines are not");
      assert.equal(new Set(usage.map(event => event.data.partId)).size, 2);
      assert.ok(usage.every(event => event.data.messageId === `msg_${member.taskId}` && event.data.modelSource === "requested"));
      const [providerId, modelId] = member.modelProfile!.model.split("/");
      assert.ok(usage.every(event => event.data.providerId === providerId && event.data.modelId === modelId));
      assert.equal(usage.reduce((sum, event) => sum + event.data.tokens.input, 0), 1000);
      assert.equal(usage.reduce((sum, event) => sum + event.data.tokens.output, 0), 500);
      assert.ok(Math.abs(usage.reduce((sum, event) => sum + event.data.reportedCost, 0) - 0.5) < 1e-9);
      const signals = (await f.host.fetchApi(`/sessions/${member.sessionId}/events?types=signal&limit=200`)).body.events.map((event: any) => event.data);
      const tools = signals.filter((data: any) => data.kind === "tool-start" || data.kind === "tool-end");
      assert.deepEqual(tools.map((data: any) => [data.kind, data.tool, data.toolUseId, data.source]),
        [["tool-start", "bash", `call_${member.taskId}`, "protocol"], ["tool-end", "bash", `call_${member.taskId}`, "protocol"]],
        "A finished OpenCode tool call is journaled as activity so a long headless turn is not taken for a stall");
      assert.deepEqual(tools[0].input, {}, "Activity signals do not copy tool input into the journal");
    }
  } finally { await f.close(); }
});

const limitLineup: TeamLineup = {
  coordinator: { id: "astra-coordinator", label: "Astra coordinator", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" },
  integrator: { id: "astra-integrator", label: "Astra integrator", provider: "codex", model: "gpt-6-astra", effort: "high", tier: "strong" },
  reviewer: { id: "astra-reviewer", label: "Astra reviewer", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" },
  implementers: [
    { id: "haiku", label: "Haiku implementer", provider: "claude", model: "claude-haiku-5-5", effort: "medium", tier: "light", limitFallback: "deepseek-light" },
    { id: "astra-light", label: "Astra light implementer", provider: "codex", model: "gpt-6-astra", effort: "low", tier: "light" },
  ],
  fallbacks: [{ id: "deepseek-light", label: "DeepSeek Flash", provider: "opencode", model: "deepseek/deepseek-flash", variant: "high", tier: "light" }],
};
test("lineups accept only Claude permission reviewers and include them in profile resolution", () => {
  const permissionReviewer: TeamModelProfile = { id: "permission-reviewer", label: "Permission reviewer", provider: "claude",
    model: "claude-haiku-5-5", effort: "high", tier: "light" };
  const parsed = teamLineupSchema.parse({ ...fallbackLineup, permissionReviewer });
  assert.equal(lineupProfiles(parsed).at(-1)?.id, permissionReviewer.id);

  for (const invalid of [
    { ...permissionReviewer, provider: "codex", model: "gpt-6-astra" },
    { id: "permission-reviewer", label: "Permission reviewer", provider: "opencode", model: "vendor/model", variant: "high" },
  ]) {
    const result = teamLineupSchema.safeParse({ ...fallbackLineup, permissionReviewer: invalid });
    assert.equal(result.success, false);
    if (!result.success) assert.ok(result.error.issues.some(issue => issue.message === "The permission reviewer profile must use Claude Code."));
  }

  const codexFallback = teamLineupSchema.safeParse({ ...fallbackLineup,
    permissionReviewer: { ...permissionReviewer, limitFallback: "codex-light" } });
  assert.equal(codexFallback.success, false, "A reviewer fallback cannot move review onto a non-Claude profile");
});
const readReceipts = (dir: string) => readdirSync(dir).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(dir, name), "utf8")));
const sessionEvents = async (host: Host, id: string, types: string) => (await host.fetchApi(`/sessions/${id}/events?types=${types}&after=0&limit=200`)).body.events as unknown[];

test("a Claude member that hits a usage limit continues on its fallback with its answers and partial work, and later Claude members launch on the fallback directly", { timeout: 120000 }, async () => {
  const run = await fixture("limit", limitLineup);
  try {
    const created = (await run.host.fetchApi("/teams", "owner", run.create())).body;
    const waiting = await waitFor(() => run.get(created.id), t => t.status === "needs-input" && t.decisions.length === 1, 45000);
    const answer = { requestId: randomUUID(), revision: waiting.revision, text: "Compact" };
    assert.equal((await run.host.fetchApi(`/teams/${waiting.id}/decisions/${waiting.decisions[0].id}/answer`, "controller", answer)).status, 200);
    const team = await run.settled(waiting.id);
    assert.equal(team.status, "ready-for-review", JSON.stringify(team));
    const task = team.tasks.find(t => t.id === "a")!;
    assert.ok(team.decisions.some(decision => decision.answeredBy === "owner" && decision.answer === "Compact"),
      "The owner answered the PM's planning question before implementation was planned");
    assert.equal(task.limitSwitches?.length, 1);
    const [switched] = task.limitSwitches!;
    const limited = team.members.find(m => m.memberId === switched.memberId)!;
    const receipts = readReceipts(run.receipts);
    const expected: string = receipts.find(r => r.memberId === limited.memberId).expectedResetsAt, hhmm = expected.slice(11, 16) + " UTC";
    assert.equal(limited.modelProfile?.id, "haiku");
    assert.equal(switched.fromProfileId, "haiku");
    assert.equal(switched.toProfileId, "deepseek-light");
    assert.equal(switched.resetsAt, expected, "The reset time comes from the provider's notice");
    assert.equal(task.escalation, undefined, "A limit switch does not use the task's escalation");
    const attempts = team.members.filter(m => m.taskId === "a");
    assert.deepEqual(attempts.map(m => m.modelProfile?.id), ["haiku", "deepseek-light"], "The limit switch creates exactly one fallback attempt");
    assert.equal(new Set(attempts.map(m => m.cwd)).size, 1);
    assert.equal(limited.status, "stopped");
    assert.equal(limited.stoppedReason, `Claude Code usage limit, resets ${hhmm}`);
    assert.deepEqual((await sessionEvents(run.host, limited.sessionId, "input-intent") as { data: { op: string } }[]).map(event => event.data.op), ["stop"], "Stopping is the only action the host takes on a limited member");
    assert.ok(team.events.some(e => e.text === `Haiku implementer hit a Claude Code usage limit (resets ${hhmm}); Build the first file continues on DeepSeek Flash with partial work preserved.`), JSON.stringify(team.events));
    assert.equal(team.providerLimits[0]?.provider, "claude");
    assert.equal(team.providerLimits[0]?.runId, team.id);
    assert.equal(team.providerLimits[0]?.expiresAt, expected, "The host entry lasts until the stated reset");
    assert.equal((await run.host.fetchApi("/me")).body.providerLimits[0]?.expiresAt, expected);
    const replacement = receipts.find(r => r.memberId === attempts[1].memberId);
    assert.equal(replacement?.model, "deepseek/deepseek-flash");
    assert.equal(replacement?.sawPartial, true, "The fallback starts in the limited member's working copy");
    const prompt: string = replacement.prompt;
    assert.match(prompt, /Owner answered "Which display label should the first file use\?": Compact/, "The fallback keeps the owner's recorded planning answer");
    assert.match(prompt, /partial edits are present in this working copy and have passed the host's path-scope check/);
    assert.ok(prompt.includes("Pipe a JSON object matching the above schema to this command:") && !prompt.includes("mcp__infinite_team__report"), "The fallback reports the OpenCode way");
    assert.ok(prompt.includes(`Requested runtime profile: ${JSON.stringify(attempts[1].modelProfile)}.`) && !prompt.includes('Requested runtime profile: {"id":"haiku"'));
    assert.equal(readFileSync(join(team.workspace, "a.txt"), "utf8"), "revision 1\n");
    assert.ok(receipts.every(receipt => receipt.trustedWorkspace === undefined && !(receipt.argv ?? []).some((arg: string) => arg.startsWith("projects="))),
      "Without owner trust in the team roots, members must keep their providers' folder prompts");

    const second = await run.settled((await run.host.fetchApi("/teams", "owner", run.create())).body.id);
    assert.ok(second.events.some(e => e.text === `Haiku implementer launched on DeepSeek Flash: Claude Code is limited until ${hhmm}`), JSON.stringify(second.events));
    assert.equal(second.decisions.length, 0, "The PM owner question is asked once across the fixture runs");
    assert.equal(second.members.filter(m => m.modelProfile?.provider === "claude").length, 0);
    assert.equal(second.members.find(m => m.taskId === "a")?.modelProfile?.id, "deepseek-light");
  } finally { await run.close(); }
});

test("a limited Claude integrator continues the same repair with its partial changes", { timeout: 120000 }, async () => {
  const lineup = structuredClone(fallbackLineup);
  lineup.integrator = {
    id: "haiku-integrator", label: "Claude integrator", provider: "claude", model: "claude-haiku-5-5",
    effort: "medium", tier: "light", limitFallback: "deepseek-light",
  };
  const run = await fixture("integrator-limit", lineup);
  try {
    const created = await run.host.fetchApi("/teams", "owner", run.create());
    const team = await run.settled(created.body.id);
    assert.equal(team.status, "ready-for-review", JSON.stringify(team));
    assert.ok(team.checks.some(check => check.status === "failed"), "The integrator starts only after a failed verification run");
    assert.ok(team.checks.some(check => check.status === "passed"), "The fallback finishes the repair and verification passes");
    const original = team.members.find(member => member.role === "integrator" && member.modelProfile?.id === "haiku-integrator")!;
    const fallback = team.members.find(member => member.role === "integrator" && member.modelProfile?.id === "deepseek-light")!;
    assert.match(original.stoppedReason!, /usage limit/);
    const receipts = readdirSync(run.receipts).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(run.receipts, name), "utf8")));
    const fallbackReceipt = receipts.find(receipt => receipt.memberId === fallback.memberId);
    assert.ok(fallbackReceipt?.sawPartial === true, "The fallback sees the limited integrator's partial repair");
    assert.match(fallbackReceipt.prompt, /Configured verification failed/, "The replacement receives the check feedback");
    assert.match(fallbackReceipt.prompt, /team-report\.(?:ts|js)/, "The replacement receives the host's structured report helper");
    assert.doesNotMatch(fallbackReceipt.prompt, /mcp__infinite_team__report/, "OpenCode must not inherit Claude's reporting instructions");
    assert.ok(team.members.some(member => member.role === "reviewer"));
  } finally { await run.close(); }
});

test("a usage limit with no configured fallback blocks the run with its reason and keeps the partial work", { timeout: 90000 }, async () => {
  const lineup = structuredClone(limitLineup);
  delete lineup.implementers[0].limitFallback;
  delete lineup.fallbacks;
  const run = await fixture("limit-no-fallback", lineup);
  try {
    const team = await run.settled((await run.host.fetchApi("/teams", "owner", run.create())).body.id);
    assert.equal(team.status, "blocked", JSON.stringify(team));
    const limited = team.members.find(m => m.modelProfile?.id === "haiku")!;
    const expected: string = readReceipts(run.receipts).find(r => r.memberId === limited.memberId).expectedResetsAt;
    assert.equal(team.reason, `Claude Code usage limit reached at ${team.providerLimits[0]?.detectedAt.slice(11, 16)} UTC, resets ${expected.slice(11, 16)} UTC; no fallback profile is configured for haiku.`);
    assert.equal(team.members.filter(m => m.taskId === "a").length, 1);
    assert.equal(limited.status, "stopped");
    assert.equal(readFileSync(join(limited.cwd, "a.txt"), "utf8"), "partial\n");
  } finally { await run.close(); }
});

test("permission coordinator prompt reviews complete command evidence within the pinned development scope", () => {
  const run = { provider: "codex", revision: 1, objective: "Run the task checks", projectId: "project", permissions: { mode: "coordinator", scope: "Pinned one-time task scope" }, steering: [], tasks: [], checks: [] } as unknown as TeamRun;
  const evidence = JSON.stringify({
    targetChangedPaths: ["src/task.ts"],
    targetChangedPathCount: 1,
    acceptedChecks: [{ command: "npm", args: ["test"] }],
    deliveryAuthority: { policy: "pull-request", branch: "work/topic", headCommit: "reviewed-head", repository: "example/project", review: "approved", checks: "passed" },
  });
  const prompt = teamPrompt(run, "permission-coordinator", undefined, evidence, "claude", limitLineup.coordinator);
  assert.match(prompt, /feedback\.targetChangedPaths, feedback\.targetChangedPathCount, feedback\.acceptedChecks/);
  assert.match(prompt, /feedback\.permissionEvidence/);
  assert.match(prompt, /complete files with SHA-256 hashes plus explicit collection limitations/);
  assert.match(prompt, /A listed changed script or configuration is not automatically disqualifying/);
  assert.match(prompt, /Being outside the provider sandbox alone is not a reason to escalate/);
  assert.match(prompt, /scoped git staging and conflict checks for implementer\/integrator roles only/);
  assert.match(prompt, /A complete literal git staging\/conflict-check chain can be reviewed from its visible arguments/);
  assert.match(prompt, /feedback\.deliveryAuthority explicitly matches the pinned delivery policy, exact reviewed head, branch, repository target, and passing checks/);
  assert.match(prompt, /In pull-request-only mode, do not approve a merge/);
  assert.match(prompt, /require the literal full reviewed commit SHA as the source and the exact pinned destination branch and repository URL/);
  assert.match(prompt, /HEAD, local branch names, implicit refspecs and remote aliases do not bind publication/);
  assert.match(prompt, /Ordinary implementation and review roles must not push or publish/);
  assert.match(prompt, /A reviewer normally has targetTask null/);
  assert.match(prompt, /Routine development operations are the owner's delegation to you: approve them by default/);
  assert.match(prompt, /an uncollected repository file that the member did not change \(absent from feedback\.targetChangedPaths\) and that the visible command merely tests, builds or runs is a limitation to report, not a reason to escalate/);
  assert.match(prompt, /Escalate when an uncollected or omitted file is an executable entrypoint, script or helper that the member changed/);
  assert.match(prompt, /Escalate when the command is a production or staging action \(deploy, promote, roll out, release, publish\)/);
  assert.match(prompt, /Never approve global tool installation, deployment, credential access, global\/account-setting changes/);
  assert.match(prompt, /Owner-authorized permission scope \(pinned for this run\):\nPinned one-time task scope/);
  assert.match(prompt, /host rechecks the exact prompt, evidence snapshot, and current authority and alone applies any answer/);
  assert.ok(prompt.includes(evidence));
});

test("diagnostic evidence requests produce fresh immutable snapshots, then queue bounded PM correction", { timeout: 120000 }, async () => {
  const lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude" as const,
    model: "claude-opus-5-5", effort: "xhigh" as const, tier: "strong" as const } };
  const f = await fixture("permissions-codex-diagnostic-evidence", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const run = await waitFor(() => f.get(created.body.id), current => (current.permissionDecisions?.length ?? 0) >= 3 &&
      current.permissionRecovery?.outcomes.some(outcome => outcome.status === "exhausted") === true &&
      current.recovery?.source.code === "permission-recovery", 60000);
    const [initial, firstRefresh, secondRefresh] = run.permissionDecisions!;
    assert.equal(run.permissionDecisions!.length, 3);
    assert.ok([initial, firstRefresh, secondRefresh].every(decision => decision.purpose === "diagnose" && decision.option === -1 && decision.status === "escalated"));
    assert.deepEqual(new Set(run.permissionDecisions!.map(decision => `${decision.promptId}:${decision.promptHash}`)).size, 1,
      "evidence refreshes retain the exact unrecognized prompt identity");
    assert.equal(new Set(run.permissionDecisions!.map(decision => decision.workspaceEvidenceHash)).size, 3,
      "each evidence refresh launches a distinct complete snapshot review");
    assert.deepEqual(firstRefresh.requestedPaths, ["a.txt"]);
    assert.deepEqual(secondRefresh.requestedPaths, ["a.txt", "original.txt"]);
    assert.equal(initial.recoveryRequestId, firstRefresh.recoveryRequestId, "fresh reports remain attached to the same bounded request");
    assert.equal(initial.requestedPaths, undefined, "the original report keeps its original evidence request identity");
    assert.equal(firstRefresh.recoveryRequestId, secondRefresh.recoveryRequestId);
    assert.equal(run.recovery?.source.memberId, secondRefresh.coordinatorMemberId, "PM correction cites the actual reporting coordinator");
    const outcome = run.permissionRecovery?.outcomes.at(-1);
    assert.equal(outcome?.status, "exhausted");
    assert.equal(outcome?.execution, "unknown");
    assert.equal(outcome?.action, "project-manager-correction");
    assert.ok(run.permissionDecisions!.every(decision => !decision.receipt), "a diagnostic conclusion never sends a provider answer");
    assert.equal(existsSync(join(f.receipts, `${run.id}.permission-answer`)), false);
  } finally { await f.close(); }
});

test("Codex sandbox guidance covers members but excludes the permission coordinator", () => {
  const run = { provider: "codex", revision: 1, objective: "Run task checks", projectId: "project", permissions: { mode: "coordinator", scope: "Pinned scope" }, steering: [], tasks: [], checks: [] } as unknown as TeamRun;
  const member = teamPrompt(run, "implementer", undefined, undefined, "codex", limitLineup.implementers[1]);
  assert.match(member, /may restrict network access, local listeners, IPC sockets, and Git metadata writes/);
  assert.match(member, /request one-time execution of the complete command within your assigned role and pinned owner scope/);
  assert.match(member, /repository inspection, scoped staging, test planning, builds, tests, and local browser checks/);
  assert.match(member, /delivery still requires its separate pinned policy/);
  assert.match(member, /Never request persistent approval or switch tools to bypass a denial/);
  assert.match(member, /Report skipped checks and why; the host runs accepted checks after integration/);
  const coordinator = teamPrompt(run, "permission-coordinator", undefined, "evidence", "codex", limitLineup.coordinator);
  assert.doesNotMatch(coordinator, /Codex sandbox guidance:/);
  const switchedCoordinator = retargetPrompt(
    teamPrompt(run, "permission-coordinator", undefined, "evidence", "claude", limitLineup.coordinator),
    { provider: "codex", profile: limitLineup.coordinator, role: "permission-coordinator", entryTools: false },
  );
  assert.doesNotMatch(switchedCoordinator!, /Codex sandbox guidance:/);
});

test("retargeting a member prompt keeps its answers, swaps reporting and profile, and refuses an unrecognized prompt", () => {
  const run = { provider: "codex", revision: 1, objective: "Create a.txt", baseCommit: "base", headCommit: "head", steering: [], tasks: [], checks: [], lineup: limitLineup } as unknown as TeamRun;
  const [haiku, astra] = limitLineup.implementers, deepseek = limitLineup.fallbacks![0];
  const answered = (provider: TeamModelProfile["provider"], profile: TeamModelProfile) => `${teamPrompt(run, "implementer", undefined, undefined, provider, profile)}\n\nUser answered: Compact`;
  assert.equal(retargetPrompt(answered("claude", haiku), { provider: "opencode", profile: deepseek, role: "implementer", entryTools: false }), answered("opencode", deepseek));
  const oldHelper = teamPrompt(run, "implementer", undefined, undefined, "opencode", astra);
  const refreshed = refreshReportingInstructions(oldHelper, "codex", "implementer");
  assert.match(refreshed, /report tool of the infinite_team MCP server/);
  assert.doesNotMatch(refreshed, /Pipe a JSON object matching the above schema to this command:/);
  assert.equal(retargetPrompt(oldHelper, { provider: "codex", profile: astra, role: "implementer", entryTools: false }), teamPrompt(run, "implementer", undefined, undefined, "codex", astra));
  assert.match(retargetPrompt(oldHelper, { provider: "codex", profile: astra, role: "implementer", entryTools: false })!, /Codex sandbox guidance:/);
  const older = oldHelper.replace(/to this command: [^\n]+?\. The helper/, "to this command: 'node' 'dist/team-report.js'. The helper");
  assert.notEqual(older, oldHelper);
  assert.equal(refreshReportingInstructions(`${older}\n\nUser answered: Compact`, "codex", "implementer"), `${refreshed}\n\nUser answered: Compact`);
  assert.equal(retargetPrompt(answered("claude", haiku), { provider: "codex", profile: astra, role: "implementer", entryTools: false }), answered("codex", astra));
  const oldCodex = teamPrompt(run, "implementer", undefined, undefined, "codex", astra).replace(/Codex sandbox guidance:[^\n]+\n\nWorking rule for tools:[^\n]+\n\n/, "");
  assert.match(retargetPrompt(oldCodex, { provider: "codex", profile: astra, role: "implementer", entryTools: false })!, /Codex sandbox guidance:/, "an older accumulated Codex prompt gains the current paragraph");
  const switchedAway = retargetPrompt(answered("codex", astra), { provider: "opencode", profile: deepseek, role: "implementer", entryTools: false });
  assert.equal(switchedAway, answered("opencode", deepseek));
  assert.doesNotMatch(switchedAway!, /Codex sandbox guidance:/);
  assert.equal(retargetPrompt("Do the work and say when you are done.", { provider: "opencode", profile: deepseek, role: "implementer", entryTools: false }), undefined);
});

test("project-manager prompts list configured setup and checks and forbid unauthorized verification", () => {
  const run = { provider: "demo", revision: 1, projectId: "example-project", objective: "Implement a small feature", baseCommit: "base", headCommit: "base", steering: [], tasks: [], checks: [] } as unknown as TeamRun;
  const configuredProject = {
    setup: { command: "npm", args: ["ci"] },
    checks: [{ command: "npm", args: ["run", "check"] }],
  };
  const prompt = teamPrompt(run, "project-manager", undefined, undefined, "demo", undefined, configuredProject);
  assert.ok(prompt.includes(JSON.stringify(configuredProject)));
  assert.match(prompt, /checks run after integration and are fixed/);
  assert.match(prompt, /plan MUST NOT include verification/);
  assert.match(prompt, /say so in the summary and have tasks run additional commands \(such as a workspace's lint or typecheck\) themselves and report results/);
});

test("read-only prompts forbid repository outputs while delivery keeps its pinned Git authority", () => {
  const base = { provider: "demo", revision: 1, projectId: "example-project", objective: "Inspect and implement a small feature", baseCommit: "a".repeat(40), headCommit: "b".repeat(40), steering: [], tasks: [], checks: [], members: [] };
  const run = base as unknown as TeamRun;
  for (const role of ["project-manager", "scout", "reviewer"] as const) {
    const prompt = teamPrompt(run, role);
    assert.match(prompt, /Read-only roles must leave every tracked and untracked repository file unchanged/);
    assert.match(prompt, /Do not run commands, scripts, or options that auto-fix, format in place, generate tracked or untracked repository outputs/);
    assert.match(prompt, /write reports or temporary files inside the repository/);
    assert.match(prompt, /Read-only Git metadata operations, including fetches used for inspection, remain allowed/);
    assert.match(prompt, /does not prohibit separately approved delivery Git operations/);
  }
  const delivery = teamPrompt({ ...run, branch: "infinite/team-example", delivery: { mode: "pr", repository: "example/app", baseBranch: "main" } } as TeamRun, "delivery");
  assert.match(delivery, /Use approved Git\/GitHub tools, including an approved CLI when available/);
  assert.match(delivery, /Push infinite\/team-example to the pinned repository/);
  assert.match(delivery, /Never merge the pull request/);
  assert.doesNotMatch(delivery, /Read-only roles must leave every tracked and untracked repository file unchanged/);
});

test("a rejected team report exposes the host's actionable 4xx response", async () => {
  const message = "Plan rejected: remove verification and submit a corrected plan.";
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => response.writeHead(409, { "Content-Type": "text/plain; charset=utf-8" }).end(message));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const env = {
      INFINITE_HOOK_URL: `http://127.0.0.1:${port}/hook`,
      INFINITE_HOOK_TOKEN: "fixture-token",
      INFINITE_TEAM_ASSIGNMENT: JSON.stringify({ runId: randomUUID(), memberId: randomUUID(), revision: 1 }),
    } as NodeJS.ProcessEnv;
    await assert.rejects(submitTeamReport({ kind: "result", summary: "Fixture report" }, env), error => {
      assert.equal(reportErrorMessage(error), message);
      return true;
    });
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("an unanswered report stays unconfirmed: a refused connection or a lost acknowledgement names the sandbox and requires inspection", async () => {
  const env = (port: number) => ({
    INFINITE_HOOK_URL: `http://127.0.0.1:${port}/hook`,
    INFINITE_HOOK_TOKEN: "fixture-token",
    INFINITE_TEAM_ASSIGNMENT: JSON.stringify({ runId: randomUUID(), memberId: randomUUID(), revision: 1 }),
  } as NodeJS.ProcessEnv);
  const unconfirmed = (error: unknown) => {
    const message = reportErrorMessage(error);
    assert.match(message, /delivery was not confirmed/);
    assert.match(message, /sandbox or network policy may block local connections, or the acknowledgement was lost/);
    assert.match(message, /inspect this member's recorded report before retrying the identical report, and do not bypass/);
    return true;
  };
  const closed = createServer();
  await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = (closed.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => closed.close(error => error ? reject(error) : resolve()));
  await assert.rejects(submitTeamReport({ kind: "result", summary: "The fixture could not reach its closed endpoint." }, env(closedPort)), unconfirmed);
  let received = 0;
  const lost = createServer((request, response) => { request.resume(); request.on("end", () => { received++; response.destroy(); }); });
  await new Promise<void>(resolve => lost.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(submitTeamReport({ kind: "result", summary: "The fixture lost its acknowledgement." }, env((lost.address() as { port: number }).port)), unconfirmed);
    assert.equal(received, 1);
  } finally { lost.closeAllConnections(); await new Promise<void>(resolve => lost.close(() => resolve())); }
});

for (const limited of [false, true])
test(`a report written during a stall stop wins over replacement${limited ? " and a provider limit" : ""}`, async () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0];
    const report = { kind: "question", question: "Which scope should this assignment use?", options: ["Keep the current scope"] };
    f.manager.events = (read => (id: string, after: number, limit: number, types?: Set<string>) => read(id, after, after ? limit : 1, types))(f.manager.events);
    f.manager.stopTeamSession = async () => {
      if (f.state.status !== "exited") {
        if (limited) f.journal.append("signal", { kind: "provider-limit", limit: "usage", confidence: "corroborated", provider: "demo", source: "protocol", message: "Usage exhausted" });
        const envelope = { requestId: randomUUID(), runId: f.run.id, memberId: member.memberId, revision: member.revision, report };
        const other = (question: string) => ({ ...report, question });
        f.journal.append("team-report", { ...envelope, runId: randomUUID(), report: other("Which scope should another run use?") });
        f.journal.append("team-report", { ...envelope, memberId: randomUUID(), report: other("Which scope should another member use?") });
        f.journal.append("team-report", { ...envelope, revision: member.revision + 1, report: other("Which scope should the next attempt use?") });
        f.journal.append("team-report", envelope);
        f.journal.append("lifecycle", { status: "exited" });
        f.state.status = "exited";
        f.journal.append("usage-coverage", { coverage: "none", records: 0, provider: "demo" });
      }
      return f.manager.state();
    };
    f.writeTeam();
    const teams = f.openTeam(); teams.start();
    const result = await waitFor(async () => teams.get(f.run.id), run => run.decisions.length > 0 || run.members.length > 1 || run.status === "blocked");
    assert.equal(result.members.length, 1, "A final report must prevent a replacement launch");
    assert.deepEqual(result.members[0].report, report, "The member must hold the report naming this run, member and attempt");
    assert.equal(result.members[0].stalledAt, undefined);
    assert.equal(result.members[0].stoppedReason, undefined);
    assert.equal(result.status, "needs-input");
    assert.equal(result.decisions[0].question, report.question, "The ordinary reported path must consume the late report");
  } finally { f.close(); }
});

test("a stall stop's own pass pages through the journal and records the report before any later pass", async () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0];
    const report = { kind: "question", question: "Which scope should this assignment use?", options: ["Keep the current scope"] };
    f.manager.events = (read => (id: string, after: number, limit: number, types?: Set<string>) => read(id, after, after ? limit : 1, types))(f.manager.events);
    f.writeTeam();
    const teams = f.openTeam();
    let closing: Promise<void> | undefined;
    f.manager.stopTeamSession = async () => {
      if (f.state.status !== "exited") {
        f.journal.append("signal", { kind: "notice", type: "fixture" });
        f.journal.append("team-report", { requestId: randomUUID(), runId: f.run.id, memberId: member.memberId, revision: member.revision, report });
        f.journal.append("lifecycle", { status: "exited" });
        f.state.status = "exited";
        f.journal.append("usage-coverage", { coverage: "none", records: 0, provider: "demo" });
        closing = teams.close();
      }
      return f.manager.state();
    };
    teams.start();
    await waitFor(async () => closing !== undefined, Boolean);
    await closing;
    const saved = f.readRecord<{ run: TeamRun }>("team", f.run.id).run.members[0];
    assert.equal(saved.status, "reported", "The stop's pass must page past the first entry; the closed host runs no later pass");
    assert.deepEqual(saved.report, report);
  } finally { f.close(); }
});

for (const protection of ["activity", "needs-you", "pending-limit"] as const)
test(`a refused stall stop rechecks ${protection} after the human lease is released`, async () => {
  const f = schedulerFixture();
  try {
    let stops = 0;
    f.manager.stopTeamSession = async () => {
      stops++;
      throw Object.assign(new Error("Input control is held"), { code: "control-busy" });
    };
    f.writeTeam();
    const teams = f.openTeam(); teams.start();
    const refused = await waitFor(async () => teams.get(f.run.id), run => run.members[0].status === "unavailable");
    assert.equal(stops, 1);
    assert.equal(refused.members[0].stalledAt, undefined, "A refused stop must not authorize a later stop");
    assert.equal(refused.members[0].stoppedReason, undefined);
    if (protection === "activity") f.state.attention.lastActivityAt = new Date().toISOString();
    if (protection === "needs-you") f.state.attention.state = "needs-you";
    if (protection === "pending-limit") f.state.attention.limit = { limit: "usage", confidence: "single-source", since: new Date().toISOString(), message: "Limit pending" };
    f.manager.stopTeamSession = async () => { stops++; f.state.status = "exited"; return f.manager.state(); };
    const reads = f.reads();
    await waitFor(async () => f.reads(), value => value >= reads + 2);
    const current = teams.get(f.run.id);
    assert.equal(stops, 1, "Releasing the lease must not override current eligibility");
    assert.equal(current.members.length, 1);
    assert.equal(f.state.status, "running");
  } finally { f.close(); }
});

for (const [protection, earlierStop, refusal] of [
  ["activity", false, "manager"], ["needs-you", false, "manager"],
  ["activity", true, "manager"], ["needs-you", true, "manager"], ["activity", true, "lease"],
] as const)
test(`a ${refusal} pre-delivery refusal with ${protection} ${earlierStop ? "retains an earlier uncertain stop" : "requires fresh eligibility"}`, async () => {
  const f = schedulerFixture();
  try {
    let stops = 0;
    const member = f.run.members[0];
    f.manager.stopTeamSession = async () => {
      stops++;
      if (earlierStop && stops === 1) throw new Error("Worker response timed out; delivery may be uncertain");
      if (refusal === "lease") throw Object.assign(new Error("Input control is held"), { code: "control-busy" });
      return Manager.prototype.stopTeamSession.call({
        meta: () => ({ session: { team: member } }),
        state: async () => ({ ...await f.manager.state(), status: "unavailable" }),
      } as unknown as Manager, member.sessionId, member.stopRequestId, member);
    };
    f.writeTeam();
    const teams = f.openTeam(); teams.start();
    await waitFor(async () => teams.get(f.run.id), run => run.members[0].status === "unavailable");
    if (protection === "activity") f.state.attention.lastActivityAt = new Date().toISOString();
    else f.state.attention.state = "needs-you";
    if (earlierStop) {
      await waitFor(async () => stops, count => count >= 2);
      assert.ok(teams.get(f.run.id).members[0].stalledAt, "An uncertain earlier delivery cannot be undone by a later preflight refusal");
    } else {
      assert.equal(teams.get(f.run.id).members[0].stalledAt, undefined);
      assert.equal(teams.get(f.run.id).members[0].stoppedReason, undefined);
      f.manager.stopTeamSession = async () => { stops++; f.state.status = "exited"; return f.manager.state(); };
      const reads = f.reads();
      await waitFor(async () => f.reads(), count => count >= reads + 2);
      assert.equal(stops, 1, "Manager sent no stop, so eligibility must be checked again");
      assert.equal(f.state.status, "running");
      assert.equal(teams.get(f.run.id).members.length, 1);
    }
  } finally { f.close(); }
});

test("promptOwner says who a member's prompt waits on: the coordinator, the owner, or a review not yet started", async () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0];
    const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No, and tell Codex what to do differently (esc)", role: "reject-with-feedback" }] };
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of the accepted checks.", maxDecisions: 2 };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
    f.writeTeam();
    const teams = f.openTeam();
    assert.equal(teams.promptOwner(member.sessionId, prompt), "undecided", "a delegated run may still start the review");
    assert.equal(teams.promptOwner(randomUUID(), prompt), "user", "a session outside any run is the owner's");
    assert.equal(teams.promptOwner(member.sessionId, { ...prompt, pinned: false }), "user", "incomplete one-shot evidence stays with the owner");
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, tier: "light" },
      permissionReviewer: { id: "permission-reviewer", label: "Permission reviewer", provider: "claude", model: "claude-haiku-5-5", effort: "high", tier: "light" } };
    f.writeTeam();
    assert.equal(f.openTeam().promptOwner(member.sessionId, prompt), "undecided", "a configured reviewer does not require a strong coordinator fallback");
    const decision = { id: randomUUID(), revision: 1, policyHash: "a".repeat(64), targetMemberId: member.memberId, targetSessionId: member.sessionId,
      targetCwd: member.cwd, promptId: 1, promptHash: prompt.hash!, evidenceHash: "c".repeat(64), option: 0, prompt,
      authorityHash: permissionAuthorityHash(f.run.permissions, []),
      expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), answerRequestId: randomUUID(), status: "reviewing" as const };
    for (const [status, owner] of [["pending", "coordinator"], ["reviewing", "coordinator"], ["approved", "coordinator"], ["answering", "user"],
      ["escalated", "user"], ["uncertain", "user"], ["answered", "user"], ["stale", "user"]] as const) {
      f.run.permissionDecisions = [{ ...decision, status }];
      f.writeTeam();
      assert.equal(f.openTeam().promptOwner(member.sessionId, prompt), owner, status);
    }
    f.run.permissionDecisions = [{ ...decision, id: randomUUID(), promptId: 7, status: "answered" }, { ...decision, id: randomUUID(), promptId: 8, status: "answered" }];
    f.writeTeam();
    assert.equal(f.openTeam().promptOwner(member.sessionId, prompt), "user", "a run that spent its decisions cannot act");
    f.run.permissionDecisions = [];
    f.run.permissionsRevokedAt = new Date().toISOString();
    f.writeTeam();
    assert.equal(f.openTeam().promptOwner(member.sessionId, prompt), "user", "revoked delegation leaves the prompt with the owner");
  } finally { f.close(); }
});

test("permission reuse keys ignore prompt identity but bind the selected option and changed paths", () => {
  const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
    title: "Run command?", detail: "npm run check", options: [{ index: 0, label: "Allow once", role: "accept" }] };
  const input = { policyHash: "b".repeat(64), prompt, option: 0, targetTaskId: "task-a", changedPaths: ["z.ts", "a.ts", "z.ts"], acceptedChecks: null };
  const key = permissionReuseKey(input);
  assert.equal(permissionReuseKey({ ...input, prompt: { ...prompt, id: 99, hash: "c".repeat(64) }, changedPaths: ["a.ts", "z.ts"] }), key);
  assert.notEqual(permissionReuseKey({ ...input, option: 1 }), key);
  assert.notEqual(permissionReuseKey({ ...input, changedPaths: ["a.ts"] }), key);
});

test("a reviewer follow-up prompt repeats the owner's current steering and answers", () => {
  const bare = permissionFollowUpPrompt("{\"decisionId\":\"d\"}");
  assert.doesNotMatch(bare, /User steering and answers/);
  const directed = permissionFollowUpPrompt("{\"decisionId\":\"d\"}", ["Keep to the API package.", "Owner answered \"Run the check again?\": No. Do not run that command again."]);
  assert.match(directed, /User steering and answers \(current; they bind this request\):\nKeep to the API package\.\n\nOwner answered "Run the check again\?": No\. Do not run that command again\./);
  assert.ok(directed.indexOf("User steering and answers") < directed.indexOf("Recorded permission request"), "direction precedes the untrusted evidence");
  assert.match(directed, /^You are the team's permission-coordinator\./m);
});

test("an owner answer retires outstanding permission decisions so no verdict given before it can deliver", async () => {
  const f = schedulerFixture();
  try {
    const at = new Date().toISOString(), target = f.run.members[0];
    const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] };
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
    f.run.decisions = [{ id: randomUUID(), memberId: target.memberId, revision: 1, question: "Run the check again?", options: ["Yes", "No"], createdAt: at }];
    const base = { revision: 1, policyHash: createHash("sha256").update(JSON.stringify(f.run.permissions)).digest("hex"), targetMemberId: target.memberId,
      targetSessionId: target.sessionId, targetCwd: target.cwd, promptId: prompt.id, promptHash: prompt.hash!, evidenceHash: permissionEvidenceHash(prompt), prompt,
      option: 0, expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), answerRequestId: randomUUID(), coordinatorMemberId: randomUUID(),
      authorityHash: permissionAuthorityHash(f.run.permissions, []) };
    const coordinatorQuestion = { id: randomUUID(), memberId: target.memberId, revision: 1, question: "Which file first?", options: ["a", "b"], createdAt: at };
    f.run.decisions.push(coordinatorQuestion);
    f.run.permissionDecisions = [{ ...base, id: randomUUID(), status: "pending" as const }, { ...base, id: randomUUID(), status: "reviewing" as const },
      { ...base, id: randomUUID(), status: "approved" as const }, { ...base, id: randomUUID(), status: "answered" as const }];
    const fences: [string, string][] = [];
    (f.manager as any).invalidateTeamPermission = async (sessionId: string, decisionId: string) => { fences.push([sessionId, decisionId]); return "invalidated"; };
    f.writeTeam();
    const teams = f.openTeam();
    const stored = (teams as unknown as { record(id: string): { run: TeamRun } }).record(f.run.id);
    const inFlight = { ...base, id: randomUUID(), status: "answering" as const };
    stored.run.permissionDecisions!.push(inFlight);

    await teams.answer(f.run.id, coordinatorQuestion.id, { requestId: randomUUID(), revision: 1, text: "a" }, undefined, "coordinator");
    assert.deepEqual(teams.get(f.run.id).permissionDecisions?.map(decision => decision.status), ["pending", "reviewing", "approved", "answered", "answering"]);
    assert.deepEqual(fences, []);

    await teams.answer(f.run.id, f.run.decisions[0].id, { requestId: randomUUID(), revision: 1, text: "No. Do not run that command again." });
    const run = teams.get(f.run.id);
    assert.deepEqual(run.permissionDecisions?.map(decision => decision.status), ["stale", "stale", "stale", "answered", "uncertain"]);
    assert.ok(run.permissionDecisions?.filter(decision => decision.status !== "answered").every(decision => /owner answered a team question/.test(decision.reason ?? "")));
    assert.deepEqual(fences, [[target.sessionId, inFlight.id]], "the in-flight answer is fenced at its target session");
  } finally { f.close(); }
});

test("permission decisions recorded before owner-authority pinning are retired on restore and refused at delivery", async () => {
  const f = schedulerFixture();
  try {
    const target = f.run.members[0];
    const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] };
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
    const legacy = { revision: 1, policyHash: createHash("sha256").update(JSON.stringify(f.run.permissions)).digest("hex"), targetMemberId: target.memberId,
      targetSessionId: target.sessionId, targetCwd: target.cwd, promptId: prompt.id, promptHash: prompt.hash!, evidenceHash: permissionEvidenceHash(prompt), prompt,
      option: 0, expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), answerRequestId: randomUUID(), coordinatorMemberId: randomUUID() };
    f.run.permissionDecisions = [{ ...legacy, id: randomUUID(), status: "reviewing" as const }, { ...legacy, id: randomUUID(), status: "answered" as const }];
    f.writeTeam();
    const teams = f.openTeam();
    const run = teams.get(f.run.id);
    assert.deepEqual(run.permissionDecisions?.map(decision => decision.status), ["stale", "answered"], "only outstanding legacy reviews are retired");
    assert.match(run.permissionDecisions?.[0].reason ?? "", /before owner authority was pinned/);
    const scheduler = teams as unknown as { record(id: string): { run: TeamRun }; permissions: { permissionAnswerInvalidReason(stored: unknown, decision: unknown): Promise<string | undefined> } };
    const stored = scheduler.record(f.run.id);
    const approvedWithoutHash = { ...legacy, id: randomUUID(), status: "approved" as const };
    assert.match(await scheduler.permissions.permissionAnswerInvalidReason(stored, approvedWithoutHash) ?? "", /predates owner-authority pinning/);
  } finally { f.close(); }
});

test("an owner answer during the delivery recheck stops a reused approval before any answer is sent", async () => {
  const f = schedulerFixture();
  try {
    const target = f.run.members[0], at = new Date().toISOString();
    const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] };
    const priorPrompt = { ...prompt, id: 99, hash: "c".repeat(64) };
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
    f.state.attention.state = "needs-you"; f.state.attention.prompt = prompt;
    const policyHash = createHash("sha256").update(JSON.stringify(f.run.permissions)).digest("hex");
    const prior = { id: randomUUID(), revision: 1, policyHash, targetMemberId: target.memberId, targetSessionId: target.sessionId,
      targetCwd: target.cwd, promptId: priorPrompt.id, promptHash: priorPrompt.hash!, evidenceHash: permissionEvidenceHash(priorPrompt),
      workspaceEvidenceHash: permissionWorkspaceEvidenceHash(priorPrompt, target.cwd, []),
      reuseKey: permissionReuseKey({ policyHash, prompt: priorPrompt, option: 0, changedPaths: [], acceptedChecks: null }), prompt: priorPrompt,
      reviewerProfileHash: createHash("sha256").update(JSON.stringify(f.run.lineup.coordinator)).digest("hex"), authorityHash: permissionAuthorityHash(f.run.permissions, []),
      option: 0, expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), coordinatorMemberId: randomUUID(),
      answerRequestId: randomUUID(), status: "answered" as const, verdict: "approve-once" as const };
    f.run.permissionDecisions = [prior]; f.writeTeam();
    const teams = f.openTeam();
    const scheduler = teams as unknown as { record(id: string): { run: TeamRun }; maybeStartPermissionReview(stored: unknown, member: typeof target): Promise<boolean> };
    const stored = scheduler.record(f.run.id);
    (f.manager as any).meta = () => ({ session: { cwd: target.cwd, team: { runId: f.run.id, memberId: target.memberId,
      revision: target.revision, role: target.role } } });
    let stateReads = 0;
    const baseState = f.manager.state;
    (f.manager as any).state = async (...args: unknown[]) => {
      if (++stateReads === 2) stored.run.decisions.push({ id: randomUUID(), memberId: target.memberId, revision: 1, question: "Run the check again?",
        options: ["Yes", "No"], createdAt: at, answer: "No. Do not run that command again.", answeredBy: "owner", answeredAt: at });
      return (baseState as (...inner: unknown[]) => Promise<unknown>)(...args);
    };
    let deliveries = 0;
    (f.manager as any).answerTeamPermission = async () => { deliveries++; return { state: "delivered", result: "closed", seq: 1 }; };
    assert.equal(await scheduler.maybeStartPermissionReview(stored, target), true);
    const result = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[1]?.status === "escalated");
    assert.equal(deliveries, 0, "nothing reviewed before the owner's answer may deliver");
    assert.equal(result.permissionDecisions?.[1].reusedFromDecisionId, prior.id);
    assert.match(result.permissionDecisions?.[1].reason ?? "", /steering or answers changed/);
  } finally { f.close(); }
});
