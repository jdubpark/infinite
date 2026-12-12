import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimControl, startHost, waitFor } from "./helpers.js";

const attention = { idleAfterMs: 3000, hooks: { claude: true, codex: true } };

test("INF-580 HTTP conversation-snapshot delivers initial window, pinned pendingRequests, delta catch-up, and off-ledger command-output", { timeout: 60000 }, async () => {
  const host = await startHost({ config: { attention } });
  try {
    const id = randomUUID();
    const created = await host.fetchApi("/sessions", "owner", {
      requestId: id,
      provider: "demo",
      projectId: "rehearsal",
      title: "Snapshot Continuity",
      prompt: "hook dialog",
    });
    assert.equal(created.status, 201);

    const detail = await waitFor(
      () => host.fetchApi(`/sessions/${id}`),
      r => r.body.attention?.state === "needs-you" && Boolean(r.body.attention.prompt?.hash),
      15000,
    );
    const promptId = detail.body.attention.prompt.id;

    const initialSnap = await waitFor(
      () => host.fetchApi(`/sessions/${id}/conversation-snapshot`),
      r => r.status === 200 && r.body.source === "transcript" && r.body.messages.length >= 3 && r.body.pendingRequests.length === 1,
      10000,
    );
    assert.equal(initialSnap.body.mode, "snapshot");
    assert.equal(initialSnap.body.synchronized, true);
    assert.equal(initialSnap.body.pendingRequests[0].promptId, promptId);
    assert.ok(initialSnap.body.snapshotSequence > 0);
    assert.ok(initialSnap.body.commandOutput);

    const trimmedSnap = await host.fetchApi(`/sessions/${id}/conversation-snapshot?limit=1`);
    assert.equal(trimmedSnap.status, 200);
    assert.equal(trimmedSnap.body.mode, "snapshot");
    assert.equal(trimmedSnap.body.messages.length, 1);
    assert.equal(trimmedSnap.body.pendingRequests.length, 1);
    assert.equal(trimmedSnap.body.pendingRequests[0].promptId, promptId);
    assert.notEqual(trimmedSnap.body.historyCursor, null);

    const beforeSeq = initialSnap.body.snapshotSequence;
    const control = await claimControl(host, id, "owner");
    const answered = await host.fetchApi(
      `/sessions/${id}/answer`,
      "owner",
      { requestId: randomUUID(), promptId, option: 0 },
      control.headers,
    );
    assert.equal(answered.body.result, "closed");

    const deltaSnap = await waitFor(
      () => host.fetchApi(`/sessions/${id}/conversation-snapshot?afterSequence=${beforeSeq}`),
      r => r.status === 200 && r.body.messages.some((m: { role: string; text: string }) => m.role === "assistant" && /Removed the build directory/.test(m.text)),
      15000,
    );
    assert.equal(deltaSnap.body.mode, "delta");
    assert.equal(deltaSnap.body.synchronized, true);
    assert.equal(deltaSnap.body.pendingRequests.length, 0);
    assert.ok(deltaSnap.body.snapshotSequence > beforeSeq);
    assert.ok(deltaSnap.body.messages.every((m: { seq?: number }) => typeof m.seq === "number" && m.seq > beforeSeq));

    const outPage = await waitFor(
      () => host.fetchApi(`/sessions/${id}/command-output?afterFrame=0`),
      r => r.status === 200 && r.body.frames.length >= 1,
      10000,
    );
    assert.ok(outPage.body.latestFrameSeq >= 1);
    assert.ok(outPage.body.bufferedBytes > 0);

    const emptyDeltaOut = await host.fetchApi(`/sessions/${id}/command-output?afterFrame=${outPage.body.latestFrameSeq}`);
    assert.equal(emptyDeltaOut.status, 200);
    assert.equal(emptyDeltaOut.body.frames.length, 0);

    await host.fetchApi(`/sessions/${id}/stop`, "owner", { requestId: randomUUID() }, control.headers);
  } finally {
    await host.stop();
  }
});

test("INF-581 enforces project authorizedAccounts, strips ambient API keys, isolates Codex shadow homes, and refreshes quota pools over HTTP", { timeout: 60000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "inf-wave-p0-"));
  const quotaServer = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "codex-work",
            label: "Codex Work",
            windows: [
              { id: "5h", kind: "session", label: "5h window", usedPercent: 42, resetsAt: "2026-12-13T12:00:00.000Z" },
              { id: "7d", kind: "weekly", label: "7d window", usedPercent: 18, resetsAt: "2026-12-18T00:00:00.000Z" },
            ],
          },
          {
            id: "codex-personal",
            label: "Codex Personal",
            windows: [
              { id: "5h", kind: "session", label: "5h window", usedPercent: 100, resetsAt: "2026-12-13T08:00:00.000Z" },
            ],
          },
        ],
      }),
    );
  });
  await new Promise<void>(resolve => quotaServer.listen(0, "127.0.0.1", resolve));
  const quotaPort = (quotaServer.address() as { port: number }).port;
  const quotaUrl = `http://127.0.0.1:${quotaPort}/quotas`;

  const authWork = join(scratch, "codex-work-auth.json");
  const authPersonal = join(scratch, "codex-personal-auth.json");
  writeFileSync(authWork, JSON.stringify({ account: "work-sub-token" }), { mode: 0o600 });
  writeFileSync(authPersonal, JSON.stringify({ account: "personal-sub-token" }), { mode: 0o600 });
  chmodSync(authWork, 0o600);
  chmodSync(authPersonal, 0o600);

  const continuationDir = join(scratch, "codex-shared-continuation");
  const workRepo = join(scratch, "work-repo");
  const openRepo = join(scratch, "open-repo");
  mkdirSync(workRepo, { recursive: true });
  mkdirSync(openRepo, { recursive: true });

  const envDumpDir = join(scratch, "dumps");
  mkdirSync(envDumpDir, { recursive: true });
  const fakeCodexScript = join(scratch, "fake-codex.mjs");
  writeFileSync(
    fakeCodexScript,
    [
      'import { writeFileSync, readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const home = process.env.CODEX_HOME || '';",
      "let auth = null;",
      "try { auth = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')).account; } catch {}",
      "const payload = {",
      "  codexHome: home,",
      "  auth,",
      "  openaiKey: process.env.OPENAI_API_KEY ?? null,",
      "  anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,",
      "  claudeDir: process.env.CLAUDE_CONFIG_DIR ?? null,",
      "};",
      `writeFileSync(join(${JSON.stringify(envDumpDir)}, \`\${process.pid}.json\`), JSON.stringify(payload));`,
      "console.log('FAKE_CODEX_READY');",
      "setTimeout(() => process.exit(0), 300);",
    ].join("\n"),
  );

  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.OPENAI_API_KEY = "ambient-openai-must-be-stripped";
  process.env.ANTHROPIC_API_KEY = "ambient-anthropic-must-be-stripped";

  const host = await startHost({
    config: {
      projects: [
        { id: "work", name: "Work Repo", path: workRepo, authorizedAccounts: ["codex-work"] },
        { id: "open", name: "Open Repo", path: openRepo },
      ],
      agents: {
        codex: { command: process.execPath, args: [fakeCodexScript] },
      },
      providerAccounts: {
        continuations: [
          { id: "cont-codex-shared", provider: "codex", label: "Shared Codex Threads", rootDir: continuationDir, codexHomeMode: "shadow" },
        ],
        quotaPools: [
          { id: "pool-work", provider: "codex", label: "Codex Work Pool", probe: { kind: "http-json", url: quotaUrl } },
          { id: "pool-personal", provider: "codex", label: "Codex Personal Pool", probe: { kind: "http-json", url: quotaUrl } },
        ],
        accounts: [
          { id: "codex-work", provider: "codex", label: "Work Codex", kind: "subscription", quotaPoolId: "pool-work", continuationId: "cont-codex-shared", authFile: authWork, codexHomeMode: "shadow", planUsd: 200, enabled: true },
          { id: "codex-personal", provider: "codex", label: "Personal Codex", kind: "subscription", quotaPoolId: "pool-personal", continuationId: "cont-codex-shared", authFile: authPersonal, codexHomeMode: "shadow", planUsd: 20, enabled: true },
        ],
        instances: [
          { id: "inst-codex-work", provider: "codex", label: "Work Codex Default", accountId: "codex-work", continuationId: "cont-codex-shared", quotaPoolId: "pool-work", enabled: true, default: true },
          { id: "inst-codex-personal", provider: "codex", label: "Personal Codex", accountId: "codex-personal", continuationId: "cont-codex-shared", quotaPoolId: "pool-personal", enabled: true, default: false },
        ],
      },
    },
  });

  try {
    const accountsRes = await host.fetchApi("/provider-accounts", "viewer");
    assert.equal(accountsRes.status, 200);
    assert.equal(accountsRes.body.accounts.length, 2);
    assert.equal("authFile" in accountsRes.body.accounts[0], false);
    assert.equal("rootDir" in accountsRes.body.continuations[0], false);

    const refused = await host.fetchApi("/sessions", "owner", {
      requestId: randomUUID(),
      provider: "codex",
      accountId: "codex-personal",
      projectId: "work",
      title: "Blocked Personal On Work",
      prompt: "hello",
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "account-not-authorized");

    const workId = randomUUID();
    const workCreated = await host.fetchApi("/sessions", "owner", {
      requestId: workId,
      provider: "codex",
      projectId: "work",
      title: "Authorized Work Session",
      prompt: "hello",
    });
    assert.equal(workCreated.status, 201);
    assert.equal(workCreated.body.accountId, "codex-work");
    assert.equal(workCreated.body.providerInstanceId, "inst-codex-work");
    assert.equal(workCreated.body.continuationId, "cont-codex-shared");
    assert.equal(workCreated.body.quotaPoolId, "pool-work");

    const personalId = randomUUID();
    const personalCreated = await host.fetchApi("/sessions", "owner", {
      requestId: personalId,
      provider: "codex",
      accountId: "codex-personal",
      projectId: "open",
      title: "Personal On Open Repo",
      prompt: "hello",
    });
    assert.equal(personalCreated.status, 201);
    assert.equal(personalCreated.body.accountId, "codex-personal");
    assert.equal(personalCreated.body.quotaPoolId, "pool-personal");

    const workDone = await waitFor(() => host.fetchApi(`/sessions/${workId}`), r => r.body.status === "exited", 15000);
    const personalDone = await waitFor(() => host.fetchApi(`/sessions/${personalId}`), r => r.body.status === "exited", 15000);

    const workDump = JSON.parse(readFileSync(join(envDumpDir, `${workDone.body.pid}.json`), "utf8"));
    const personalDump = JSON.parse(readFileSync(join(envDumpDir, `${personalDone.body.pid}.json`), "utf8"));
    assert.equal(workDump.openaiKey, null);
    assert.equal(workDump.anthropicKey, null);
    assert.equal(workDump.auth, "work-sub-token");
    assert.equal(personalDump.auth, "personal-sub-token");
    assert.notEqual(workDump.codexHome, personalDump.codexHome);
    assert.equal(statSync(workDump.codexHome).mode & 0o777, 0o700);
    assert.equal(statSync(join(workDump.codexHome, "auth.json")).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(workDump.codexHome, "sessions")).isSymbolicLink(), true);
    assert.equal(
      realpathSync(join(workDump.codexHome, "sessions")),
      realpathSync(join(personalDump.codexHome, "sessions")),
    );

    const refreshed = await host.fetchApi("/quota-pools/refresh", "controller", { force: true });
    assert.equal(refreshed.status, 200);
    const workPool = refreshed.body.quotaPools.find((p: { quotaPoolId: string }) => p.quotaPoolId === "pool-work");
    const personalPool = refreshed.body.quotaPools.find((p: { quotaPoolId: string }) => p.quotaPoolId === "pool-personal");
    assert.equal(workPool.status, "available");
    assert.equal(workPool.source, "provider");
    assert.equal(workPool.windows[0].usedPercent, 42);
    assert.equal(workPool.windows[0].remainingPercent, 58);
    assert.equal(personalPool.status, "limited");

    const usageRes = await host.fetchApi("/usage", "viewer");
    assert.equal(usageRes.status, 200);
    const usageWorkAcct = usageRes.body.accounts.find((a: { id: string }) => a.id === "codex-work");
    assert.ok(usageWorkAcct);
    assert.equal(usageWorkAcct.kind, "subscription");
    assert.equal(usageWorkAcct.quota?.quotaPoolId, "pool-work");
    assert.equal(usageWorkAcct.quota?.windows[0].usedPercent, 42);
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    await host.stop();
    await new Promise<void>(resolve => quotaServer.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  }
});
