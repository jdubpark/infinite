import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import { Agent, type RequestOptions } from "node:https";
import { createConnection, type Socket } from "node:net";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { createDecisionTransport, DECISION_QUESTIONS } from "../packages/host/src/permission-decision-transport.js";

const google = {
  answers: {
    relevant: { type: "noul", noul: 0.8, confidence: 0.8 },
    owner: { type: "noul", noul: 0.2, confidence: 0.8 },
  },
  usage: { total_input_tokens: 27, total_output_tokens: 2, total_tokens: 29 },
};
const jev = {
  model: "jev-1.14.0",
  answers: { relevant: { type: "noul", noul: 0 }, owner: { type: "noul", noul: 1 } },
  usage: { input_tokens: 51, output_tokens: 3 },
};
const keys = { google: "google-placeholder", jev: "jev-placeholder" };
const signal = new AbortController().signal;

function unavailable(error: unknown) {
  assert.ok(error instanceof Error);
  assert.equal(error.message, "Decision unavailable");
  assert.equal(error.cause, undefined);
  return true;
}

async function fixture(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sockets: Socket[] = [];
  const targets: unknown[] = [];
  t.mock.method(Agent.prototype, "createConnection", (options: RequestOptions) => {
    targets.push({ host: options.host, port: Number(options.port), verify: options.rejectUnauthorized });
    const socket = createConnection({ host: "127.0.0.1", port: address.port });
    sockets.push(socket);
    return socket;
  });
  const transport = createDecisionTransport(keys);
  t.after(() => {
    transport.close();
    server.close();
    server.closeAllConnections();
  });
  return { transport, sockets, targets };
}

test("decisions keep provider credentials separate and reuse each provider's socket", async t => {
  const requests: unknown[] = [];
  const { transport, sockets, targets } = await fixture(t, async (req, res) => {
    const body = await text(req);
    const { authorization, host } = req.headers;
    requests.push({
      host, method: req.method, path: req.url, authorization, key: req.headers["x-goog-api-key"],
      contentType: req.headers["content-type"], body: JSON.parse(body),
    });
    res.end(JSON.stringify(host === "api.typesafe.ai" ? jev : google));
  });
  for (const [input, reusedSocket] of [["build", false], ["inspect 日本語", true]] as const) {
    assert.deepEqual(await transport.score("google", input, signal), {
      relevant: 0.8, owner: 0.2, model: "gemini-decision-2", inputTokens: 27, outputTokens: 2, reusedSocket,
      confidence: { relevant: 0.8, owner: 0.8 },
    });
    assert.deepEqual(await transport.score("jev", input, signal), {
      relevant: 0, owner: 1, model: "jev-1.14.0", inputTokens: 51, outputTokens: 3, reusedSocket,
    });
    assert.deepEqual(requests.splice(0), [
      {
        host: "generativelanguage.googleapis.com", method: "POST", path: "/v1beta/decisions",
        key: keys.google, authorization: undefined, contentType: "application/json",
        body: { model: "gemini-decision-2", input, questions: DECISION_QUESTIONS },
      },
      {
        host: "api.typesafe.ai", method: "POST", path: "/v1/systemone",
        key: undefined, authorization: `Bearer ${keys.jev}`, contentType: "application/json",
        body: { model: "jev-latest", state: input, questions: DECISION_QUESTIONS },
      },
    ]);
  }
  assert.deepEqual(targets, [
    { host: "generativelanguage.googleapis.com", port: 443, verify: true },
    { host: "api.typesafe.ai", port: 443, verify: true },
  ]);
  transport.close();
  assert.ok(sockets.every(socket => socket.destroyed));
});

test("decisions reject malformed results without exposing provider data, following redirects or retrying", async t => {
  const good = JSON.stringify(google);
  const answer = (fields: object) => ({ ...google, answers: { ...google.answers, owner: { ...google.answers.owner, ...fields } } });
  const badUtf8 = Buffer.concat([Buffer.from(good.slice(0, -2) + ',"other":"'), Buffer.from([255]), Buffer.from('"}}')]);
  const cases: ["google" | "jev", (res: ServerResponse) => void][] = [
    ["google", res => res.writeHead(307, { Location: "https://api.typesafe.ai/v1/systemone" }).end(good)],
    ["google", res => res.writeHead(429).end(keys.google)],
    ["google", res => res.destroy()],
    ["google", res => res.end(keys.google)],
    ["google", res => res.end(badUtf8)],
    ["google", res => res.end(good.padEnd(20_000))],
    ["google", res => { res.write(good); res.end(" ".repeat(20_000)); }],
    ["google", res => res.writeHead(200, { "Content-Length": good.length + 1, Connection: "close" }).end(good)],
  ];
  for (const bad of [
    answer({ noul: -0.1 }), answer({ noul: "0" }), answer({ confidence: 1.1 }), answer({ type: "choice" }),
    answer({ noul: 0.01, confidence: 0.01 }), answer({ noul: 0.01, confidence: 0.98 }),
    { ...google, answers: { ...google.answers, relevant: { type: "noul", noul: 0.96, confidence: 0.01 } } },
    { ...google, answers: { relevant: google.answers.relevant } }, { ...google, usage: { ...google.usage, total_input_tokens: -1 } },
  ]) cases.push(["google", res => res.end(JSON.stringify(bad))]);
  for (const bad of [
    { ...jev, model: "jev-latest" }, { ...jev, model: `jev-1.14.0 ${keys.jev}` },
    { ...jev, usage: { ...jev.usage, output_tokens: 2.3 } },
    { ...jev, answers: { ...jev.answers, relevant: { type: "noul", noul: 1.01 } } },
  ]) cases.push(["jev", res => res.end(JSON.stringify(bad))]);

  let calls = 0;
  const { transport } = await fixture(t, (req, res) => {
    req.resume();
    const entry = cases[calls++];
    if (entry) entry[1](res);
    else res.destroy();
  });
  for (const [index, [provider]] of cases.entries()) {
    await assert.rejects(transport.score(provider, "private input", signal), unavailable);
    assert.equal(calls, index + 1);
  }
});

test("caller cancellation and the absolute deadline both interrupt a partial body", { timeout: 10_000 }, async t => {
  const { transport, sockets } = await fixture(t, (req, res) => {
    req.resume();
    res.write("{");
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["caller", "deadline"]) {
    const controller = new AbortController();
    const result = transport.score("google", "build", controller.signal);
    const socket = sockets.at(-1)!;
    await once(socket, "data");
    if (mode === "caller") controller.abort(new Error("private reason"));
    else t.mock.timers.tick(15_000);
    await assert.rejects(result, (error: Error) => {
      assert.equal(error.name, mode === "caller" ? "Error" : "TimeoutError");
      return unavailable(error);
    });
    assert.ok(socket.destroyed);
  }
});

test("each pool rejects overflow immediately and shutdown cancels pending work", { timeout: 5_000 }, async t => {
  const { transport, sockets } = await fixture(t, (req, res) => {
    req.resume();
    if (req.headers.host === "api.typesafe.ai") res.end(JSON.stringify(jev));
  });
  await assert.rejects(transport.score("google", "build", AbortSignal.abort()), unavailable);
  await assert.rejects(transport.score("google", "界".repeat(100_000), signal), unavailable);
  assert.equal(sockets.length, 0);
  const pending = Promise.allSettled(Array.from({ length: 4 }, () => transport.score("google", "build", signal)));
  await assert.rejects(transport.score("google", "overflow", signal), (error: Error) => {
    assert.equal(error.name, "QuotaExceededError");
    return unavailable(error);
  });
  assert.equal(sockets.length, 4);
  const scored = await Promise.all(Array.from({ length: 4 }, () => transport.score("jev", "build", signal)));
  assert.ok(scored.every(score => score.model === "jev-1.14.0"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sockets.slice(4).filter(socket => !socket.destroyed).length, 2);
  transport.close();
  for (const result of await pending) {
    assert.equal(result.status, "rejected");
    unavailable(result.reason);
  }
  await assert.rejects(transport.score("jev", "closed", signal), unavailable);
  assert.ok(sockets.every(socket => socket.destroyed));
});
