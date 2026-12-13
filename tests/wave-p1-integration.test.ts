import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { demoProfile, inProcessHost, waitFor } from "./helpers.js";

function initDirtyGitRepo(dir: string) {
  const git = (args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git(["init", "-b", "feat/wave-p1-move"]);
  git(["config", "user.name", "Test Developer"]);
  git(["config", "user.email", "dev@example.invalid"]);
  writeFileSync(join(dir, "tracked.txt"), "base line\n");
  writeFileSync(join(dir, "keep.txt"), "keep v1\n");
  git(["add", "tracked.txt", "keep.txt"]);
  git(["commit", "-m", "initial commit"]);
  writeFileSync(join(dir, "tracked.txt"), "staged line\n");
  git(["add", "tracked.txt"]);
  writeFileSync(join(dir, "tracked.txt"), "staged line\nunstaged line\n");
  writeFileSync(join(dir, "untracked.txt"), "fresh untracked note\n");
}

async function startMockSpritesServer() {
  const sprites = new Map<string, { id: string; name: string; state: string; previewUrl: string }>();
  const pushBodies: unknown[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/push") {
      pushBodies.push(body);
      const list = Array.isArray(body) ? body : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: list.map(() => ({ status: "ok", id: randomUUID() })) }));
      return;
    }

    if (req.headers["sprites-api-beta"] !== "2026-12-01") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "missing Sprites-Api-Beta header" }));
      return;
    }

    if (req.method === "GET" && (url.pathname === "/v1/checkpoints" || url.pathname === "/v1/sprites/checkpoints")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ checkpoints: [] }));
      return;
    }

    if (req.method === "POST" && (url.pathname === "/v1/checkpoints" || url.pathname === "/v1/sprites/checkpoints")) {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: `ckpt-${randomUUID().slice(0, 8)}`, createdAt: new Date().toISOString() }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/sprites") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sprites: [...sprites.values()].map(s => ({ ...s, orgSlug: "testorg", previewAuth: "org-private" })) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/sprites") {
      const name = String(body.name);
      const previewUrl = `https://${name}-testorg.sprites.app`;
      const record = { id: `sp-${name}`, name, state: "online", previewUrl };
      sprites.set(name, record);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: record.id, name, state: "online", orgSlug: "testorg", previewUrl, previewAuth: "org-private" }));
      return;
    }

    const match = /^\/v1\/sprites\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(url.pathname);
    if (match) {
      const name = decodeURIComponent(match[1]!);
      const sub = match[2];
      const subId = match[3];
      const found = sprites.get(name);
      if (req.method === "GET" && !sub) {
        if (!found) { res.writeHead(404); res.end("{}"); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: found.id, name: found.name, state: found.state, previewUrl: found.previewUrl, previewAuth: "org-private" }));
        return;
      }
      if ((req.method === "PUT" || req.method === "POST") && (sub === "preview" || sub === "url")) {
        const previewUrl = `https://${name}-testorg.sprites.app`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ previewUrl, auth: "org-private" }));
        return;
      }
      if (req.method === "POST" && (sub === "keep-awake" || sub === "leases")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ leaseId: `lease-${randomUUID().slice(0, 8)}`, spriteName: name, acquiredAt: new Date().toISOString() }));
        return;
      }
      if (req.method === "DELETE" && (sub === "keep-awake" || sub === "leases")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, leaseId: subId ?? "released" }));
        return;
      }
      if (req.method === "POST" && sub === "sleep") {
        if (found) found.state = "cold";
        for (const client of wss.clients) client.close(1001, "sleeping");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: found?.id ?? `sp-${name}`, name, state: "cold", previewUrl: found?.previewUrl }));
        return;
      }
      if (req.method === "POST" && sub === "wake") {
        if (found) found.state = "online";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: found?.id ?? `sp-${name}`, name, state: "online", previewUrl: found?.previewUrl }));
        return;
      }
      if (req.method === "DELETE" && !sub) {
        sprites.delete(name);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `unhandled ${req.method} ${url.pathname}` }));
  });

  httpServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const existingId = reqUrl.searchParams.get("id") ?? `exec-${randomUUID().slice(0, 8)}`;
      ws.send(JSON.stringify({ type: "session", execSessionId: existingId }));
      ws.send("Sprite sandbox ready\r\n> ");
      ws.on("message", rawMsg => {
        const text = typeof rawMsg === "string" ? rawMsg : rawMsg.toString("utf8");
        ws.send(`echo:${text}\r\n> `);
      });
    });
  });

  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    pushEndpoint: `http://127.0.0.1:${port}/push`,
    pushBodies,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    },
  };
}

test("Wave P1 HTTP integration: threads, switching, follow-up queue with halt pause, and dirty Git detached-worktree move", { timeout: 60000 }, async () => {
  const host = await inProcessHost({
    configure(config) {
      const accountsDir = join(config.stateDir, "..", "accounts");
      mkdirSync(join(accountsDir, "demo-a"), { recursive: true, mode: 0o700 });
      mkdirSync(join(accountsDir, "demo-b"), { recursive: true, mode: 0o700 });
      mkdirSync(join(accountsDir, "cont"), { recursive: true, mode: 0o700 });
      config.agents = { demo: demoProfile(), claude: demoProfile(), codex: demoProfile() };
      config.attention = { idleAfterMs: 1000, limitConfirmMs: 30000, hooks: { claude: false, codex: false } };
      config.projects[0]!.authorizedAccounts = ["claude-sub", "codex-sub"];
      config.providerAccounts = {
        continuations: [
          { id: "claude-dom", provider: "claude", rootDir: join(accountsDir, "demo-a") },
          { id: "codex-dom", provider: "codex", rootDir: join(accountsDir, "demo-b") },
        ],
        quotaPools: [
          { id: "claude-pool", provider: "claude", label: "Claude Max Pool" },
          { id: "codex-pool", provider: "codex", label: "Codex Pro Pool" },
        ],
        accounts: [
          { id: "claude-sub", provider: "claude", label: "Claude Max", kind: "subscription", quotaPoolId: "claude-pool", continuationId: "claude-dom", homeDir: join(accountsDir, "demo-a"), enabled: true },
          { id: "codex-sub", provider: "codex", label: "Codex Pro", kind: "subscription", quotaPoolId: "codex-pool", continuationId: "codex-dom", homeDir: join(accountsDir, "demo-b"), enabled: true },
        ],
        instances: [
          { id: "claude-inst", provider: "claude", label: "Claude Max", accountId: "claude-sub", continuationId: "claude-dom", quotaPoolId: "claude-pool", enabled: true, default: true },
          { id: "codex-inst", provider: "codex", label: "Codex Pro", accountId: "codex-sub", continuationId: "codex-dom", quotaPoolId: "codex-pool", enabled: true, default: true },
        ],
      };
      initDirtyGitRepo(config.projects[0]!.path);
    },
  });

  try {
    const me = await host.fetchApi("/me", "owner");
    assert.equal(me.status, 200);
    assert.equal(typeof me.body.machine.alwaysOn, "boolean");

    const sessionId = randomUUID();
    const created = await host.fetchApi("/sessions", "owner", {
      requestId: sessionId,
      provider: "claude",
      accountId: "claude-sub",
      projectId: "rehearsal",
      title: "Wave P1 Thread Test",
      prompt: "Inspect workspace architecture",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.threadId, sessionId);

    const threadRes = await host.fetchApi(`/threads/${sessionId}`, "owner");
    assert.equal(threadRes.status, 200);
    assert.equal(threadRes.body.id, sessionId);
    assert.equal(threadRes.body.activeSessionId, sessionId);
    assert.equal(threadRes.body.currentSelection.accountId, "claude-sub");

    const haltRes = await host.fetchApi("/halt", "owner", {
      requestId: randomUUID(),
      scope: "project",
      projectId: "rehearsal",
      reason: "Pause follow-ups during verification",
    });
    assert.equal(haltRes.status, 200);

    const fqCreate = await host.fetchApi(`/sessions/${sessionId}/followups`, "owner", {
      requestId: randomUUID(),
      revision: 1,
      text: "Run check suite after turn settles",
      mode: "queue",
    });
    assert.equal(fqCreate.status, 201);
    assert.equal(fqCreate.body.paused, true);
    assert.equal(fqCreate.body.pauseReason, "owner-halt");
    assert.equal(fqCreate.body.items.length, 1);
    assert.equal(fqCreate.body.items[0].status, "queued");
    const itemId = fqCreate.body.items[0].id as string;

    const fqUpdate = await host.fetchApi(`/sessions/${sessionId}/followups/${itemId}`, "owner", {
      revision: 2,
      text: "Updated queued instruction",
      mode: "steer",
    }, {}, "PUT");
    assert.equal(fqUpdate.status, 200);
    assert.equal(fqUpdate.body.items[0].text, "Updated queued instruction");
    assert.equal(fqUpdate.body.items[0].mode, "steer");
    assert.equal(fqUpdate.body.items[0].status, "queued");

    const fqDelete = await host.fetchApi(`/sessions/${sessionId}/followups/${itemId}`, "owner", undefined, {}, "DELETE");
    assert.equal(fqDelete.status, 200);
    assert.equal(fqDelete.body.items[0].status, "cancelled");

    await host.fetchApi("/halt/release", "owner", {
      requestId: randomUUID(),
      scope: "project",
      projectId: "rehearsal",
    });

    const switched = await host.fetchApi(`/threads/${sessionId}/switch`, "owner", {
      requestId: randomUUID(),
      provider: "codex",
      accountId: "codex-sub",
      effort: "xhigh",
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.previousSessionId, sessionId);
    assert.notEqual(switched.body.activeSessionId, sessionId);
    assert.equal(switched.body.thread.currentSelection.provider, "codex");
    assert.equal(switched.body.thread.currentSelection.accountId, "codex-sub");
    assert.equal(switched.body.receipt.kind, "provider-switched");

    const activeAfterSwitch = switched.body.activeSessionId as string;
    const historyViaContinuation = await host.fetchApi(`/threads/${activeAfterSwitch}/history`, "owner");
    assert.equal(historyViaContinuation.status, 200);
    assert.equal(historyViaContinuation.body.threadId, sessionId);

    await waitFor(
      async () => (await host.fetchApi(`/sessions/${activeAfterSwitch}`, "owner")).body,
      body => body.status === "running",
      10000,
    );
    const pingRes = await host.fetchApi(`/sessions/${activeAfterSwitch}/input`, "owner", {
      requestId: randomUUID(),
      text: "Ready check",
    });
    assert.equal(pingRes.status, 200);
    await waitFor(
      async () => (await host.fetchApi(`/sessions/${activeAfterSwitch}`, "owner")).body,
      body => body.status === "running" && ["idle", "turn-finished"].includes(body.attention?.state),
      15000,
    );

    const laptopRefused = await host.fetchApi(`/sessions/${activeAfterSwitch}/move`, "owner", {
      requestId: randomUUID(),
      targetLocation: "laptop",
    });
    assert.equal(laptopRefused.status, 409);
    assert.equal(laptopRefused.body.code, "laptop-executor-required");

    const sourceStatusBefore = execFileSync("git", ["-C", host.config.projects[0]!.path, "status", "--porcelain"], { encoding: "utf8" });
    const moved = await host.fetchApi(`/sessions/${activeAfterSwitch}/move`, "owner", {
      requestId: randomUUID(),
      targetLocation: "cloud",
    });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.detachedWorktree, true);
    assert.deepEqual(
      moved.body.milestones.map((m: { milestone: string }) => m.milestone),
      ["workspace-installed", "conversation-imported", "continuation-dispatched", "continuation-observed"],
    );

    const destStatus = execFileSync("git", ["-C", moved.body.targetCwd, "status", "--porcelain"], { encoding: "utf8" });
    assert.equal(destStatus, sourceStatusBefore);
    assert.equal(readFileSync(join(moved.body.targetCwd, "untracked.txt"), "utf8"), "fresh untracked note\n");

    const departedInput = await host.fetchApi(`/sessions/${activeAfterSwitch}/input`, "owner", {
      requestId: randomUUID(),
      text: "Should be fenced on departing session",
    });
    assert.equal(departedInput.status, 409);
    assert.equal(departedInput.body.code, "departing");

    const ephemeralId = randomUUID();
    const ephemeral = await host.fetchApi("/sessions", "owner", {
      requestId: ephemeralId,
      provider: "claude",
      accountId: "claude-sub",
      projectId: "rehearsal",
      title: "Deletable Thread Session",
      prompt: "Short task",
    });
    assert.equal(ephemeral.status, 201);
    const ephemeralFq = await host.fetchApi(`/sessions/${ephemeralId}/followups`, "owner", {
      requestId: randomUUID(),
      revision: 1,
      text: "Queued before delete",
      mode: "queue",
    });
    assert.equal(ephemeralFq.status, 201);
    await host.fetchApi(`/sessions/${ephemeralId}/stop`, "owner", { requestId: randomUUID() });
    await waitFor(
      async () => (await host.fetchApi(`/sessions/${ephemeralId}`, "owner")).body,
      body => body.status === "exited",
      15000,
    );
    const deleted = await waitFor(
      async () => host.fetchApi(`/sessions/${ephemeralId}`, "owner", undefined, {}, "DELETE"),
      res => res.status !== 409,
      10000,
    );
    assert.equal(deleted.status, 200);
    const threadAfterDelete = await host.fetchApi(`/threads/${ephemeralId}`, "owner");
    assert.equal(threadAfterDelete.status, 404);
  } finally {
    await host.stop();
  }
});

test("Wave P1 Solo Sprite HTTP integration: live WebSocket TTY launch, sleep/wake $0/hr transitions, and budget hold push alert", { timeout: 60000 }, async () => {
  const spritesServer = await startMockSpritesServer();
  const host = await inProcessHost({
    configure(config) {
      config.agents = { demo: demoProfile(), claude: demoProfile() };
      config.soloSprites = {
        enabled: true,
        apiBaseUrl: spritesServer.baseUrl,
        orgSlug: "testorg",
        monthlyBudgetCapUsd: 300,
        maxConcurrentSprites: 1,
        activeHourlyRateUsd: 0.12,
        idleReleaseAfterMs: 60_000,
        previewPort: 8080,
        claudeGatewayUrl: "http://sprite.internal/v1/gateway/anthropic",
        codexGatewayUrl: "http://sprite.internal/v1/gateway/openai",
      };
      config.push = {
        enabled: true,
        endpoint: spritesServer.pushEndpoint,
        detail: "full",
        events: ["needs-you", "sprites-hold"],
      };
    },
  });

  try {
    const pushReg = await host.fetchApi("/devices/push", "owner", {
      token: "ExponentPushToken[spriteshold01]",
      platform: "ios",
    });
    assert.equal(pushReg.status, 200);

    const firstId = randomUUID();
    const first = await host.fetchApi("/sessions", "owner", {
      requestId: firstId,
      provider: "claude",
      executionLocation: "sprite",
      projectId: "rehearsal",
      title: "Solo Sprite One",
      prompt: "Start dev server",
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.executionLocation, "sprite");
    assert.ok(String(first.body.spritePreviewUrl).startsWith("https://solo-"));

    const secondHeld = await host.fetchApi("/sessions", "owner", {
      requestId: randomUUID(),
      provider: "claude",
      executionLocation: "sprite",
      projectId: "rehearsal",
      title: "Solo Sprite Held",
      prompt: "Exceeds 1-sprite concurrency cap",
    });
    assert.equal(secondHeld.status, 409);
    assert.equal(secondHeld.body.code, "sprites-budget-held");
    await waitFor(async () => spritesServer.pushBodies.length, count => count >= 1, 5000);

    const slept = await host.fetchApi(`/solo-sprites/${first.body.spriteName}/sleep`, "owner", {});
    assert.equal(slept.status, 200);
    assert.equal(slept.body.state, "cold");
    assert.equal(slept.body.idleCostPerHourUsd, 0);

    const statusAfterSleep = await host.fetchApi("/solo-sprites/status", "owner");
    assert.equal(statusAfterSleep.status, 200);
    assert.equal(statusAfterSleep.body.activeSprites, 0);
    assert.equal(statusAfterSleep.body.admissionAllowed, true);

    const woken = await host.fetchApi(`/solo-sprites/${first.body.spriteName}/wake`, "owner", {});
    assert.equal(woken.status, 200);
    assert.equal(woken.body.state, "online");
  } finally {
    await host.stop();
    await spritesServer.close();
  }
});
