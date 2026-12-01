import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import test from "node:test";
import { startHookServer } from "../packages/host/src/hooks.js";
import { ask } from "../packages/host/src/permission-hook.js";
import { requesterNotice } from "../packages/host/src/permission-policy.js";

const MAX_BODY = 256 * 1024;

function splitBuffer(frame: Buffer, splitOffsets: readonly number[]): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (const offset of splitOffsets) {
    parts.push(frame.subarray(start, offset));
    start = offset;
  }
  parts.push(frame.subarray(start));
  return parts;
}

function sendSplitRequest(
  url: string,
  token: string,
  body: Buffer,
  splitOffsets: readonly number[],
): Promise<number> {
  const parts = splitBuffer(body, splitOffsets);
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          Authorization: `Bearer ${token}`,
        },
      },
      res => {
        res.resume();
        res.once("end", () => {
          if (!settled) {
            settled = true;
            resolve(res.statusCode ?? 0);
          }
        });
      },
    );
    req.on("socket", socket => socket.setNoDelay(true));
    req.once("error", err => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.flushHeaders();
    const sendNext = (index: number) => {
      if (req.destroyed || settled) return;
      if (index === parts.length - 1) {
        req.end(parts[index]);
        return;
      }
      req.write(parts[index], err => {
        if (err || req.destroyed || settled) return;
        setTimeout(() => sendNext(index + 1), 10);
      });
    };
    sendNext(0);
  });
}

function buildSizedJson(padChar: string, targetBytes: number, template: (pad: string) => unknown): Buffer {
  const emptyBytes = Buffer.byteLength(JSON.stringify(template("")), "utf8");
  const padBytes = targetBytes - emptyBytes;
  const unitBytes = Buffer.byteLength(padChar, "utf8");
  const repeatCount = Math.floor(padBytes / unitBytes);
  const remainder = padBytes % unitBytes;
  const pad = padChar.repeat(repeatCount) + "a".repeat(remainder);
  return Buffer.from(JSON.stringify(template(pad)), "utf8");
}

test("startHookServer decodes multi-byte UTF-8 JSON split mid-codepoint across chunks", async t => {
  const received: { route: string; body: unknown; run?: string }[] = [];
  let errors = 0;
  const server = await startHookServer({
    token: "secret",
    onPayload: (route, body, run) => {
      received.push({ route, body, run });
    },
    onError: () => {
      errors += 1;
    },
  });
  t.after(() => server.close());

  const payload = {
    hook_event_name: "Stop",
    text: "café 日本語 🚀",
  };
  const frame = Buffer.from(JSON.stringify(payload), "utf8");
  const acuteAt = frame.indexOf(Buffer.from("é", "utf8"));
  const hanAt = frame.indexOf(Buffer.from("日", "utf8"));
  const rocketAt = frame.indexOf(Buffer.from("🚀", "utf8"));
  assert.ok(acuteAt > 0 && hanAt > acuteAt && rocketAt > hanAt);

  const status = await sendSplitRequest(
    `${server.url}/claude`,
    "secret",
    frame,
    [acuteAt + 1, hanAt + 1, rocketAt + 2],
  );
  assert.equal(status, 204);
  assert.equal(errors, 0);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], { route: "claude", body: payload, run: undefined });
  assert.ok(!String((received[0]?.body as { text?: unknown }).text).includes("\uFFFD"));
});

test("startHookServer accepts exact MAX_BODY UTF-8 bytes and rejects MAX_BODY + 1 UTF-8 bytes with 413", async t => {
  const received: unknown[] = [];
  let errors = 0;
  const server = await startHookServer({
    token: "secret",
    onPayload: (_route, body) => {
      received.push(body);
    },
    onError: () => {
      errors += 1;
    },
  });
  t.after(() => server.close());

  const exactFrame = buildSizedJson("a", MAX_BODY, pad => ({ pad }));
  assert.equal(exactFrame.length, MAX_BODY);
  const exactStatus = await sendSplitRequest(
    `${server.url}/claude`,
    "secret",
    exactFrame,
    [Math.floor(MAX_BODY / 2)],
  );
  assert.equal(exactStatus, 204);
  assert.equal(errors, 0);
  assert.equal(received.length, 1);
  assert.equal((received[0] as { pad: string }).pad.length, exactFrame.length - Buffer.byteLength(JSON.stringify({ pad: "" }), "utf8"));

  const overFrame = buildSizedJson("日", MAX_BODY + 1, pad => ({ pad }));
  assert.equal(overFrame.length, MAX_BODY + 1);
  const overText = overFrame.toString("utf8");
  assert.ok(overText.length < MAX_BODY);

  const overStatus = await sendSplitRequest(
    `${server.url}/claude`,
    "secret",
    overFrame,
    [Math.floor(overFrame.length / 2)],
  );
  assert.equal(overStatus, 413);
  assert.equal(errors, 1);
  assert.equal(received.length, 1);
});

test("ask decodes multi-byte UTF-8 response split mid-character across chunks", async t => {
  const reason = "café 日本語 🚀";
  const payload = Buffer.from(JSON.stringify({ decision: "deny", reason }), "utf8");
  const acuteAt = payload.indexOf(Buffer.from("é", "utf8"));
  const hanAt = payload.indexOf(Buffer.from("日", "utf8"));
  const rocketAt = payload.indexOf(Buffer.from("🚀", "utf8"));
  assert.ok(acuteAt > 0 && hanAt > acuteAt && rocketAt > hanAt);
  const parts = splitBuffer(payload, [acuteAt + 1, hanAt + 1, rocketAt + 2]);

  const server = createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    req.resume();
    req.once("end", () => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.socket?.setNoDelay(true);
      const sendNext = (index: number) => {
        if (res.destroyed) return;
        if (index === parts.length - 1) {
          res.end(parts[index]);
          return;
        }
        res.write(parts[index], err => {
          if (err || res.destroyed) return;
          setTimeout(() => sendNext(index + 1), 10);
        });
      };
      sendNext(0);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
  });
  const { port } = server.address() as { port: number };

  const answer = await ask("check", JSON.stringify({ tool: "Bash" }), {
    url: `http://127.0.0.1:${port}/hook`,
    token: "secret",
    run: "1",
  });
  assert.deepEqual(answer, { decision: "deny", reason });
  assert.ok(!String(answer.reason).includes("\uFFFD"));
});

test("ask fails closed when UTF-8 response exceeds MAX_BODY bytes even if UTF-16 length is smaller", async t => {
  const overFrame = buildSizedJson("日", MAX_BODY + 1, pad => ({ decision: "allow", reason: pad }));
  assert.equal(overFrame.length, MAX_BODY + 1);
  assert.ok(overFrame.toString("utf8").length < MAX_BODY);

  const server = createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    req.resume();
    req.once("end", () => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(overFrame);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
  });
  const { port } = server.address() as { port: number };

  const answer = await ask("check", JSON.stringify({ tool: "Bash" }), {
    url: `http://127.0.0.1:${port}/hook`,
    token: "secret",
    run: "1",
  });
  assert.deepEqual(answer, { decision: "deny", reason: requesterNotice("unavailable") });
});
