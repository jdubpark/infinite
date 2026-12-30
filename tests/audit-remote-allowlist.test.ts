import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRemoteClient, RemoteError, type SignedCheckpoint } from "@infinite/remote";
import { nodeRemoteAead } from "../packages/host/src/remote-crypto.js";
import { inProcessHost } from "./helpers.js";

test("remote-access allowlist accepts the eight audit routes and refuses anything wider", async () => {
  const host = await inProcessHost({
    configure: config => {
      config.remote = { enabled: true };
      config.machine = { id: randomUUID(), label: "Audit test host" };
    },
  });
  const client = createRemoteClient(
    { url: host.origin, token: host.tokens.owner },
    { aead: nodeRemoteAead, requestTimeoutMs: 10_000 },
  );
  try {
    const ckpt = await client.request<SignedCheckpoint>("/audit/checkpoint");
    assert.equal(ckpt.checkpoint.version, 1);

    const proof = await client.request<{ rows: unknown[] }>("/audit/proof?after=0&limit=10");
    assert.ok(Array.isArray(proof.rows));

    const status = await client.request<{ state: string }>("/audit/status");
    assert.equal(status.state, "consistent");

    const restore = await client.request<{ restore: unknown }>("/audit/restore/current");
    assert.equal(restore.restore, null);

    const ack = await client.request<{ recorded: boolean }>("/audit/witness", {
      method: "POST",
      body: { requestId: randomUUID(), kind: "ack", seen: ckpt },
    });
    assert.equal(ack.recorded, true);

    const resolve = await client.request<{ gate: { state: string } }>("/audit/holds/resolve", {
      method: "POST",
      body: { requestId: randomUUID(), reasons: ["witness-regression"] },
    });
    assert.equal(resolve.gate.state, "consistent");

    const declare = await client.request<{ restore: { restoreId: string } }>("/audit/restore/declare", {
      method: "POST",
      body: { requestId: randomUUID(), reason: "Remote restore drill", seen: ckpt },
    });
    assert.ok(declare.restore.restoreId);

    await assert.rejects(
      () => client.request("/audit/restore/ack", {
        method: "POST",
        body: {
          requestId: randomUUID(),
          restoreId: declare.restore.restoreId,
          confirm: "restored-from-backup",
          seen: ckpt,
        },
      }),
      (error: unknown) => error instanceof RemoteError && error.status === 409 && error.code === "restore-already-acknowledged",
      "POST /audit/restore/ack must pass the remote allowlist and reach the host handler",
    );

    const deniedCases: Array<{ method: "GET" | "POST" | "PUT" | "DELETE"; path: string; body?: unknown }> = [
      { method: "POST", path: "/audit/checkpoint", body: {} },
      { method: "DELETE", path: "/audit/checkpoint" },
      { method: "POST", path: "/audit/proof", body: {} },
      { method: "GET", path: "/audit/witness" },
      { method: "GET", path: "/audit/restore/declare" },
      { method: "POST", path: "/audit/restore/other", body: {} },
      { method: "PUT", path: "/audit/holds/resolve", body: {} },
      { method: "GET", path: "/audit/unknown" },
    ];
    for (const c of deniedCases) {
      await assert.rejects(
        () => client.request(c.path, { method: c.method, ...(c.body !== undefined ? { body: c.body } : {}) }),
        (error: unknown) => error instanceof RemoteError && error.status === 403 && error.code === "remote-endpoint-denied",
        `${c.method} ${c.path} must be refused`,
      );
    }
  } finally {
    client.close();
    await host.stop();
  }
});
