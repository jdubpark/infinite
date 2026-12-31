import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { verifyCheckpointSignature, type MeAudit, type SignedCheckpoint } from "@infinite/remote";
import { signCheckpointWithSeed } from "../packages/host/src/audit/checkpoint.js";
import { inProcessHost } from "./helpers.js";

test("GET /api/me carries audit.signed for every role and /api/audit/* enforces owner roles and witness signatures", async () => {
  const host = await inProcessHost();
  try {
    let ownerSigned: SignedCheckpoint | undefined;
    for (const role of ["owner", "controller", "viewer"] as const) {
      const res = await host.fetchApi("/me", role);
      assert.equal(res.status, 200);
      const audit = (res.body as { audit?: MeAudit }).audit;
      assert.ok(audit, `${role} /me must include audit`);
      assert.equal(audit.version, 1);
      assert.equal(audit.status, "consistent");
      assert.deepEqual(audit.holdReasons, []);
      assert.ok(audit.signed, `${role} /me must include signed checkpoint`);
      assert.equal(verifyCheckpointSignature(audit.signed), true);
      if (role === "owner") ownerSigned = audit.signed;
    }

    const ckptViewer = await host.fetchApi("/audit/checkpoint", "viewer");
    assert.equal(ckptViewer.status, 200);
    assert.equal(verifyCheckpointSignature(ckptViewer.body as SignedCheckpoint), true);

    const proofViewer = await host.fetchApi("/audit/proof?after=0&limit=10", "viewer");
    assert.equal(proofViewer.status, 200);
    assert.ok(Array.isArray((proofViewer.body as { rows: unknown[] }).rows));

    const restoreViewer = await host.fetchApi("/audit/restore/current", "viewer");
    assert.equal(restoreViewer.status, 200);

    for (const role of ["controller", "viewer"] as const) {
      assert.equal((await host.fetchApi("/audit/status", role)).status, 403);
      assert.equal((await host.fetchApi("/audit/restore/declare", role, {
        requestId: randomUUID(),
        reason: "nope",
      })).status, 403);
      assert.equal((await host.fetchApi("/audit/restore/ack", role, {
        requestId: randomUUID(),
        restoreId: randomUUID(),
        confirm: "restored-from-backup",
      })).status, 403);
      assert.equal((await host.fetchApi("/audit/holds/resolve", role, {
        requestId: randomUUID(),
        reasons: ["witness-regression"],
      })).status, 403);
    }

    const ownerStatus = await host.fetchApi("/audit/status", "owner");
    assert.equal(ownerStatus.status, 200);
    assert.equal((ownerStatus.body as { state: string }).state, "consistent");

    const ackRes = await host.fetchApi("/audit/witness", "viewer", {
      requestId: randomUUID(),
      kind: "ack",
      seen: ownerSigned,
    });
    assert.equal(ackRes.status, 200);
    assert.equal((ackRes.body as { recorded: boolean }).recorded, true);

    const forged = signCheckpointWithSeed(randomBytes(32), {
      ...ownerSigned!.checkpoint,
      seq: ownerSigned!.checkpoint.seq + 99,
    });
    const forgedRes = await host.fetchApi("/audit/witness", "viewer", {
      requestId: randomUUID(),
      kind: "regression",
      seen: forged,
    });
    assert.equal(forgedRes.status, 400);
    assert.equal((forgedRes.body as { code: string }).code, "witness-invalid");

    const statusAfterForge = await host.fetchApi("/audit/status", "owner");
    assert.equal((statusAfterForge.body as { state: string }).state, "consistent");

    const resolveCeremonyOnly = await host.fetchApi("/audit/holds/resolve", "owner", {
      requestId: randomUUID(),
      reasons: ["restore-unacknowledged"],
    });
    assert.equal(resolveCeremonyOnly.status, 409);

    const declareReqId = randomUUID();
    const declared1 = await host.fetchApi("/audit/restore/declare", "owner", {
      requestId: declareReqId,
      reason: "Drill restore",
      seen: ownerSigned,
    });
    assert.equal(declared1.status, 200);
    const declared2 = await host.fetchApi("/audit/restore/declare", "owner", {
      requestId: declareReqId,
      reason: "Drill restore",
      seen: ownerSigned,
    });
    assert.equal(declared2.status, 200);
    assert.deepEqual(declared2.body, declared1.body);

    const conflict = await host.fetchApi("/audit/restore/declare", "owner", {
      requestId: declareReqId,
      reason: "Different reason",
      seen: ownerSigned,
    });
    assert.equal(conflict.status, 409);
  } finally {
    await host.stop();
  }
});
