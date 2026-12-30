import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { AuditChain } from "../packages/host/src/evidence/audit-chain.js";

const ROWS = Number(process.env.AUDIT_BENCH_ROWS ?? 1_000_000);
const BATCH = 10_000;

const dir = mkdtempSync(join(tmpdir(), "audit-bench-"));
try {
  const key = randomBytes(32);
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: key });
  const chain = new AuditChain({ store, vaultKey: key });
  const tInsert0 = performance.now();
  let written = 0;
  while (written < ROWS) {
    const count = Math.min(BATCH, ROWS - written);
    store.write(tx => {
      for (let i = 0; i < count; i++) {
        chain.appendInTx(tx, {
          action: "permission.delivery.receipt",
          actor: { kind: "host", id: "permission-delivery" },
          object: { kind: "permission-decision", id: `d-${written + i}` },
          detail: { decisionId: `d-${written + i}`, kind: "receipt" },
        });
      }
    });
    written += count;
  }
  const insertMs = performance.now() - tInsert0;
  const tVerify0 = performance.now();
  const result = chain.verifyFromGenesis();
  const verifyMs = performance.now() - tVerify0;
  store.close();
  if (!result.ok) {
    console.error(`Verification failed: ${JSON.stringify(result)}`);
    process.exitCode = 1;
  } else {
    console.log(
      `audit-verify benchmark: rows=${result.empty ? 0 : result.head.seq} insertMs=${insertMs.toFixed(1)} verifyMs=${verifyMs.toFixed(1)}`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
