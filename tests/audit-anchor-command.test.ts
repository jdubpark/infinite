import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChildProcessAuditAnchor } from "../packages/host/src/audit/anchor.js";
import { AuditService } from "../packages/host/src/audit/service.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { AuditChain } from "../packages/host/src/evidence/audit-chain.js";
import { HaltService } from "../packages/host/src/halt/service.js";
import type { Config } from "../packages/host/src/types.js";

function makeAnchorScript(dir: string): { scriptPath: string; storeFile: string; envFile: string } {
  const storeFile = join(dir, "anchor-store.json");
  const envFile = join(dir, "anchor-env.json");
  const scriptPath = join(dir, "anchor.mjs");
  const source = [
    `#!${process.execPath}`,
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    `const storeFile = ${JSON.stringify(storeFile)};`,
    `const envFile = ${JSON.stringify(envFile)};`,
    'writeFileSync(envFile, JSON.stringify(Object.keys(process.env).sort()));',
    'const cmd = process.argv[2];',
    'if (cmd === "hang") { setTimeout(() => {}, 30000); }',
    'else if (cmd === "put") {',
    '  const raw = readFileSync(0, "utf8");',
    '  const signed = JSON.parse(raw);',
    '  const c = signed.checkpoint;',
    '  const key = `${c.instanceId}:${c.restoreEpoch}:${c.seq}`;',
    '  const db = existsSync(storeFile) ? JSON.parse(readFileSync(storeFile, "utf8")) : { items: {}, latest: null };',
    '  if (Object.hasOwn(db.items, key)) { process.stderr.write("overwrite-refused\\n"); process.exit(2); }',
    '  db.items[key] = signed;',
    '  db.latest = signed;',
    '  writeFileSync(storeFile, JSON.stringify(db));',
    '  process.stdout.write(`receipt-${key}\\n`);',
    '} else if (cmd === "latest") {',
    '  if (!existsSync(storeFile)) process.exit(0);',
    '  const db = JSON.parse(readFileSync(storeFile, "utf8"));',
    '  if (db.latest) process.stdout.write(JSON.stringify(db.latest));',
    '} else { process.exit(1); }',
  ].join("\n") + "\n";
  writeFileSync(scriptPath, source, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return { scriptPath, storeFile, envFile };
}

function minimalConfig(stateDir: string): Config {
  return {
    port: 0,
    origin: "http://127.0.0.1:0",
    stateDir,
    runDir: stateDir,
    keyFile: join(stateDir, "vault.key"),
    tokens: [{ id: "owner", label: "Owner", role: "owner", hash: "0".repeat(64) }],
    projects: [{ id: "demo", name: "Demo", path: stateDir }],
    agents: {},
    environment: "local",
    enableDemo: false,
    maxSessions: 4,
  };
}

test("ChildProcessAuditAnchor enforces empty env except PATH, refuses overwrite, times out, and drives K5/K6", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-anchor-test-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  const priorSecret = process.env.INFINITE_TEST_SECRET_LEAK;
  process.env.INFINITE_TEST_SECRET_LEAK = "must-not-appear";
  let store1: EvidenceStore | undefined;
  let store2: EvidenceStore | undefined;
  let store3: EvidenceStore | undefined;
  try {
    const { scriptPath, envFile } = makeAnchorScript(dir);
    const anchor = new ChildProcessAuditAnchor({ command: [scriptPath], timeoutMs: 2000 });
    const config = minimalConfig(stateDir);

    store1 = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
    const chain1 = new AuditChain({ store: store1, vaultKey: key });
    const halt1 = new HaltService({ config, key, deferEpochMint: true });
    const audit1 = new AuditService({ stateDir, vaultKey: key, store: store1, chain: chain1, halt: halt1, anchor });
    halt1.useAudit(audit1.haltAudit());
    await audit1.reconcile();

    const ckpt1 = audit1.checkpoint()!;
    const put1 = await anchor.put(ckpt1);
    assert.equal(put1.ok, true);
    if (put1.ok) assert.match(put1.receipt ?? "", /^receipt-/);

    const leakedEnv = JSON.parse(readFileSync(envFile, "utf8")) as string[];
    assert.deepEqual(leakedEnv, ["PATH"]);

    const putDup = await anchor.put(ckpt1);
    assert.equal(putDup.ok, false);

    const latest = await anchor.latest();
    assert.equal(latest.ok, true);
    if (latest.ok) assert.deepEqual(latest.checkpoint, ckpt1);

    const snapshotDir = join(dir, "snap");
    const { cpSync } = await import("node:fs");
    cpSync(stateDir, snapshotDir, { recursive: true });
    rmSync(join(snapshotDir, "evidence", "evidence.sqlite3-shm"), { force: true });

    await halt1.engage({ scope: "host" }, { requestId: randomUUID(), reason: "Advance beyond snapshot" }, { deviceId: "owner", label: "Owner" });
    const ckpt2 = audit1.checkpoint()!;
    assert.ok(ckpt2.checkpoint.seq > ckpt1.checkpoint.seq);
    const deadline = Date.now() + 5000;
    let latestAfterEngage = await anchor.latest();
    while ((!latestAfterEngage.ok || !latestAfterEngage.checkpoint || latestAfterEngage.checkpoint.checkpoint.seq < ckpt2.checkpoint.seq) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
      latestAfterEngage = await anchor.latest();
    }
    assert.equal(latestAfterEngage.ok, true, "automatic anchor push after engage must succeed without manual put fallback");
    if (latestAfterEngage.ok) {
      assert.equal(latestAfterEngage.checkpoint?.checkpoint.seq, ckpt2.checkpoint.seq, "automatic anchor push must land ckpt2 before timeout");
    }
    const manualDup = await anchor.put(ckpt2);
    assert.equal(manualDup.ok, false, "manual put after automatic anchor push must refuse overwrite");
    audit1.stop();
    halt1.stop();
    store1.close();

    rmSync(stateDir, { recursive: true, force: true });
    cpSync(snapshotDir, stateDir, { recursive: true });

    store2 = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
    const chain2 = new AuditChain({ store: store2, vaultKey: key });
    const halt2 = new HaltService({ config, key, deferEpochMint: true });
    const audit2 = new AuditService({ stateDir, vaultKey: key, store: store2, chain: chain2, halt: halt2, anchor });
    halt2.useAudit(audit2.haltAudit());
    await audit2.reconcile();
    const gateK5 = audit2.gate.state();
    assert.equal(gateK5.state, "held");
    if (gateK5.state === "held") assert.ok(gateK5.reasons.includes("anchor-regression"));
    assert.equal(audit2.status().anchor.status, "regression");
    audit2.stop();
    halt2.stop();
    store2.close();

    const hangScript = join(dir, "hang.mjs");
    writeFileSync(hangScript, `#!${process.execPath}\nsetTimeout(() => {}, 30000);\n`, { mode: 0o700 });
    chmodSync(hangScript, 0o700);
    const slowAnchor = new ChildProcessAuditAnchor({ command: [hangScript], timeoutMs: 250 });
    const timedOut = await slowAnchor.latest();
    assert.equal(timedOut.ok, false);
    if (!timedOut.ok) assert.equal(timedOut.reason, "timeout");

    store3 = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
    const chain3 = new AuditChain({ store: store3, vaultKey: key });
    const halt3 = new HaltService({ config, key, deferEpochMint: true });
    const audit3 = new AuditService({ stateDir, vaultKey: key, store: store3, chain: chain3, halt: halt3, anchor: slowAnchor });
    halt3.useAudit(audit3.haltAudit());
    await audit3.reconcile();
    assert.equal(audit3.status().anchor.status, "unreachable");
    const gatePersisted = audit3.gate.state();
    assert.equal(gatePersisted.state, "held", "persisted K5 anchor-regression survives restart even while anchor is unreachable");
    if (gatePersisted.state === "held") assert.ok(gatePersisted.reasons.includes("anchor-regression"));
    audit3.stop();
    halt3.stop();
    store3.close();

    const freshStateDir = join(dir, "fresh-k6");
    mkdirSync(freshStateDir, { recursive: true, mode: 0o700 });
    const freshConfig = minimalConfig(freshStateDir);
    const store4 = new EvidenceStore({ databasePath: evidenceDatabasePath(freshStateDir), vaultKey: key });
    try {
      const chain4 = new AuditChain({ store: store4, vaultKey: key });
      const halt4 = new HaltService({ config: freshConfig, key, deferEpochMint: true });
      const audit4 = new AuditService({ stateDir: freshStateDir, vaultKey: key, store: store4, chain: chain4, halt: halt4, anchor: slowAnchor });
      halt4.useAudit(audit4.haltAudit());
      await audit4.reconcile();
      assert.equal(audit4.status().anchor.status, "unreachable");
      assert.equal(audit4.gate.state().state, "consistent", "K6 unreachable anchor without prior regression does not hold host");
      audit4.stop();
      halt4.stop();
    } finally {
      store4.close();
    }
  } finally {
    if (priorSecret === undefined) delete process.env.INFINITE_TEST_SECRET_LEAK;
    else process.env.INFINITE_TEST_SECRET_LEAK = priorSecret;
    store1?.close();
    store2?.close();
    store3?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
