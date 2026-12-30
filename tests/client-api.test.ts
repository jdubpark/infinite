import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout, type AddressInfo } from "node:net";
import test from "node:test";
import { createClientApi, HttpError, requestSlots, type ClientApi } from "../packages/host/src/client-api.js";
import { askForBrief, olderHost } from "../packages/host/src/team-cli.js";
import { inProcessHost } from "./helpers.js";

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (origin: string) => Promise<void>,
) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test("a client gives each address one second to connect and keeps a longer configured limit", () => {
  const original = getDefaultAutoSelectFamilyAttemptTimeout();
  try {
    for (const [configured, expected] of [[250, 1000], [3000, 3000]] as const) {
      setDefaultAutoSelectFamilyAttemptTimeout(configured);
      createClientApi({ origin: "http://127.0.0.1:1", token: "fixture-token" });
      assert.equal(getDefaultAutoSelectFamilyAttemptTimeout(), expected);
    }
  } finally {
    setDefaultAutoSelectFamilyAttemptTimeout(original);
  }
});

test("ClientApi.json applies the default 15s timeout when omitted and never clamps a caller timeout override", async t => {
  await withServer((req, res) => {
    if (req.url === "/api/ok") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "not-found" }));
  }, async origin => {
    const api = createClientApi({ origin, token: "fixture-token" });
    const spy = t.mock.method(AbortSignal, "timeout");

    assert.deepEqual(await api.json("/ok"), { ok: true });
    assert.deepEqual(spy.mock.calls.map(call => call.arguments), [[15_000]]);

    spy.mock.resetCalls();
    const cancel = new AbortController();
    assert.deepEqual(await api.json("/ok", undefined, cancel.signal), { ok: true });
    assert.deepEqual(spy.mock.calls.map(call => call.arguments), [[15_000]]);

    spy.mock.resetCalls();
    assert.deepEqual(await api.json("/ok", undefined, undefined, undefined, undefined, 180000), { ok: true });
    assert.deepEqual(spy.mock.calls.map(call => call.arguments), [[180000]]);

    spy.mock.resetCalls();
    assert.deepEqual(await api.json("/ok", undefined, cancel.signal, undefined, undefined, 180000), { ok: true });
    assert.deepEqual(spy.mock.calls.map(call => call.arguments), [[180000]]);
  });
});

test("a failed read says why the host refused it and a failed write keeps the advice to look first", async () => {
  await withServer((_req, res) => {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "The usage ledger is unavailable." }));
  }, async origin => {
    const api = createClientApi({ origin, token: "fixture-token" });
    await assert.rejects(api.json("/usage"), { message: "Host returned HTTP 503. The usage ledger is unavailable." });
    await assert.rejects(api.json("/usage", {}), { message: "Host returned HTTP 503. Inspect the current state before retrying a mutation." });
  });
});

test("ClientApi.json enforces per-call timeoutMs, honors caller AbortSignal, and parses non-OK JSON errors", async t => {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  await withServer((req, res) => {
    if (req.url === "/api/slow") {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 250);
      timers.add(timer);
      return;
    }
    if (req.url === "/api/conflict") {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "stale-enrollment-revision" }));
      return;
    }
    if (req.url === "/api/plain-error") {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("raw internal failure detail");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }, async origin => {
    const api = createClientApi({ origin, token: "fixture-token" });
    try {
      await assert.rejects(
        api.json("/slow", undefined, undefined, undefined, undefined, 40),
        (error: unknown) => error instanceof Error && error.name === "TimeoutError",
      );

      assert.deepEqual(await api.json("/slow", undefined, undefined, undefined, undefined, 2000), { ok: true });

      const cancel = new AbortController();
      const abortTimer = setTimeout(() => cancel.abort(new Error("caller-cancelled")), 40);
      try {
        await assert.rejects(
          api.json("/slow", undefined, cancel.signal, undefined, undefined, 5000),
          (error: unknown) => error instanceof Error && error.message === "caller-cancelled",
        );
      } finally {
        clearTimeout(abortTimer);
      }

      const spy = t.mock.method(AbortSignal, "timeout");
      await assert.rejects(
        api.json("/ok", undefined, cancel.signal, undefined, undefined, 180000),
        (error: unknown) => error instanceof Error && error.message === "caller-cancelled",
      );
      assert.equal(spy.mock.calls.length, 0);

      await assert.rejects(
        api.json("/conflict", undefined, undefined, undefined, undefined, 5000),
        (error: unknown) => error instanceof HttpError && error.status === 409 && error.code === "stale-enrollment-revision" && /repository enrollment changed/.test(error.message),
      );

      await assert.rejects(
        api.json("/plain-error", undefined, undefined, undefined, undefined, 5000),
        (error: unknown) => error instanceof HttpError && error.status === 500 && error.code === undefined && !/raw internal failure detail/.test(error.message),
      );

      for (const invalid of [0, -1, 1.5, 2_147_483_648, Number.NaN, Number.POSITIVE_INFINITY]) {
        await assert.rejects(api.json("/ok", undefined, undefined, undefined, undefined, invalid), RangeError);
      }
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  });
});

test("askForBrief uses Api.json with a 180s timeout override and handles non-OK JSON errors and aborts cleanly", async t => {
  let mode: "ready" | "error" | "slow" = "ready";
  let requestCount = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const team = {
    id: "team-1",
    status: "planning",
    title: "Brief timeout check",
    projectId: "workspace",
    workspace: "/work/integration",
    branch: "infinite/team-1",
    revision: 1,
    members: [{ memberId: "pm", sessionId: "session-1", role: "project-manager", revision: 1, title: "Plan", status: "running" }],
  };
  const emptyRows = [{ sessionId: "session-1", status: { state: "empty" } }];

  await withServer((req, res) => {
    if (req.url === "/api/sessions/session-1/summary?after=0") {
      requestCount += 1;
      if (mode === "ready") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "Refreshed brief summary" }));
        return;
      }
      if (mode === "error") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "briefing-unavailable" }));
        return;
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ text: "Late summary" }));
        }
      }, 250);
      timers.add(timer);
      return;
    }
    res.writeHead(404);
    res.end();
  }, async origin => {
    const real = createClientApi({ origin, token: "fixture-token" });
    const guardedApi: ClientApi = {
      request: async () => { throw new Error("askForBrief must use api.json rather than api.request"); },
      json: real.json,
    };
    const shown: string[] = [];
    const spy = t.mock.method(AbortSignal, "timeout");
    try {
      const updated = await askForBrief(guardedApi, team, emptyRows, new AbortController().signal, text => shown.push(text), "12:00:00");
      assert.equal(requestCount, 1);
      assert.equal(updated.length, 1);
      assert.equal(updated[0]!.status.state, "ready");
      assert.equal(updated[0]!.status.summary?.text, "Refreshed brief summary");
      assert.deepEqual(spy.mock.calls.map(call => call.arguments), [[180000]]);
      assert.match(shown[0] ?? "", /Refreshing the Brief/);

      mode = "error";
      const failed = await askForBrief(guardedApi, team, emptyRows, new AbortController().signal, () => {}, "12:00:01");
      assert.equal(failed.length, 1);
      assert.equal(failed[0]!.status.state, "failed");
      assert.match(failed[0]!.status.error ?? "", /Host returned HTTP 503 \(briefing-unavailable\)/);

      mode = "slow";
      const cancel = new AbortController();
      const abortTimer = setTimeout(() => cancel.abort(new Error("user-quit")), 40);
      try {
        await assert.rejects(
          askForBrief(guardedApi, team, emptyRows, cancel.signal, () => {}, "12:00:02"),
          (error: unknown) => error instanceof Error && error.message === "user-quit",
        );
      } finally {
        clearTimeout(abortTimer);
      }
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  });
});

test("olderHost recognizes structured route-not-found and legacy uncoded 404 without misclassifying domain 404s", () => {
  assert.equal(olderHost(new HttpError(404, "Host returned HTTP 404 (route-not-found).", "route-not-found")), true);
  assert.equal(olderHost({ status: 404, code: "route-not-found" }), true);
  assert.equal(olderHost(new HttpError(404, "Host returned HTTP 404.")), true);
  assert.equal(olderHost({ status: 404 }), true);

  for (const domainCode of ["team-not-found", "session-not-found", "mission-not-found", "goal-not-found", "unknown-project", "project-not-found", ""]) {
    assert.equal(olderHost(new HttpError(404, "missing", domainCode)), false, domainCode);
    assert.equal(olderHost({ status: 404, code: domainCode }), false, domainCode);
  }
  for (const other of [null, undefined, "404", new Error("missing"), { status: 403, code: "route-not-found" }, { status: 409 }, { status: 500 }]) {
    assert.equal(olderHost(other), false);
  }
});

test("unknown API routes return structured route-not-found 404s distinct from domain 404s", { timeout: 20000 }, async () => {
  const host = await inProcessHost();
  try {
    for (const [method, path] of [
      ["GET", "/no-such-route"],
      ["POST", "/no-such-route"],
      ["PUT", "/projects/rehearsal/sync/no-such-route"],
    ] as const) {
      const response = await host.fetchApi(path, "owner", method === "GET" ? undefined : {}, {}, method);
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.deepEqual(response.body, { code: "route-not-found", error: "Endpoint not found" });
    }

    const api = createClientApi({ origin: host.origin, token: host.tokens.owner });
    await assert.rejects(
      api.request("/projects/rehearsal/sync/no-such-route", {}, undefined, undefined, "PUT"),
      (error: unknown) => error instanceof HttpError && error.status === 404 && error.code === "route-not-found" && olderHost(error),
    );
    await assert.rejects(
      api.json(`/teams/${randomUUID()}`),
      (error: unknown) => error instanceof HttpError && error.status === 404 && error.code === "team-not-found" && !olderHost(error),
    );
  } finally {
    await host.stop();
  }
});

test("ClientApi includes sync-failed category and detail and sync-in-progress retry seconds in HttpError", async () => {
  await withServer((req, res) => {
    if (req.url === "/api/sync-failed") {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        code: "sync-failed",
        category: "permission",
        error: "The host account cannot read\x1b[31m part of the cloud project.",
        message: "The host account cannot read\x1b[31m part of the cloud project.",
      }));
      return;
    }
    if (req.url === "/api/sync-in-progress-message") {
      res.writeHead(409, { "Content-Type": "application/json", "Retry-After": "142" });
      res.end(JSON.stringify({
        code: "sync-in-progress",
        error: "Another workspace publisher is uploading this project. Retry in about 142 seconds.",
        retryAfterSeconds: 142,
      }));
      return;
    }
    if (req.url === "/api/sync-in-progress-header") {
      res.writeHead(409, { "Content-Type": "application/json", "Retry-After": "37" });
      res.end(JSON.stringify({ code: "sync-in-progress" }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "route-not-found" }));
  }, async origin => {
    const api = createClientApi({ origin, token: "fixture-token" });
    await assert.rejects(
      api.json("/sync-failed", {}),
      (error: unknown) => error instanceof HttpError
        && error.status === 409
        && error.code === "sync-failed"
        && error.category === "permission"
        && /sync-failed: permission/.test(error.message)
        && /The host account cannot read/.test(error.message)
        && !/\x1b/.test(error.message),
    );
    await assert.rejects(
      api.json("/sync-in-progress-message", {}),
      (error: unknown) => error instanceof HttpError
        && error.status === 409
        && error.code === "sync-in-progress"
        && error.retryAfterSeconds === 142
        && /142 seconds/.test(error.message),
    );
    await assert.rejects(
      api.json("/sync-in-progress-header", {}),
      (error: unknown) => error instanceof HttpError
        && error.status === 409
        && error.code === "sync-in-progress"
        && error.retryAfterSeconds === 37
        && /37 seconds/.test(error.message),
    );
  });
});

test("request slots start waiting tasks in order, free a slot when a task fails, and never start a waiter that was aborted", async () => {
  const slots = requestSlots(2);
  const started: string[] = [];
  const gates = new Map<string, { pass: () => void; fail: () => void }>();
  const outcomes = new Map<string, string>();
  const run = (name: string, signal?: AbortSignal) => {
    void slots(() => {
      started.push(name);
      if (name === "x") throw new Error("x threw");
      return new Promise<string>((resolve, reject) => { gates.set(name, { pass: () => resolve(name), fail: () => reject(new Error(`${name} failed`)) }); });
    }, signal).then(value => outcomes.set(name, `done ${value}`), (error: Error) => outcomes.set(name, error.message));
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const running = new AbortController(), dropped = new AbortController(), late = new AbortController();
  late.abort(new Error("f left before waiting"));
  run("a"); run("b"); run("c", running.signal); run("d", dropped.signal); run("e"); run("f", late.signal);
  assert.deepEqual(started, ["a", "b"], "the first two tasks start in the caller's turn");
  dropped.abort(new Error("d left the queue"));
  await settle();
  assert.deepEqual(Object.fromEntries(outcomes), { d: "d left the queue", f: "f left before waiting" });
  gates.get("a")!.fail();
  await settle();
  assert.deepEqual([started, outcomes.get("a")], [["a", "b", "c"], "a failed"], "a failed task frees its slot for the next waiter");
  running.abort(new Error("c was already running"));
  gates.get("b")!.pass();
  await settle();
  assert.deepEqual(started, ["a", "b", "c", "e"], "the aborted waiters never start, and an abort after the start drops nobody");
  run("x");
  gates.get("c")!.pass();
  await settle();
  assert.deepEqual([started, outcomes.get("x")], [["a", "b", "c", "e", "x"], "x threw"]);
  gates.get("e")!.pass();
  await settle();
  run("g"); run("h"); run("i");
  assert.deepEqual(started, ["a", "b", "c", "e", "x", "g", "h"], "two slots are free again, and no more");
  for (const name of ["g", "h"]) gates.get(name)!.pass();
  await settle();
  gates.get("i")!.pass();
  await settle();
  assert.deepEqual(Object.fromEntries(outcomes), {
    d: "d left the queue", f: "f left before waiting", a: "a failed", b: "done b", x: "x threw", c: "done c", e: "done e", g: "done g", h: "done h", i: "done i",
  });
});
