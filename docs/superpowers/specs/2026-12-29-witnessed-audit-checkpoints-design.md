# Independently witnessed audit chain and halt checkpoints

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

## Summary

The host gains three layers that work together:

1. An append-only `audit_chain` table inside `EvidenceStore`. Each row carries a SHA-256 hash over a length-prefixed TLV encoding of deterministic commitments, linked to the previous row. Private text stays in AES-256-GCM row envelopes. Callers append with `appendInTx(tx, entry)` inside the same SQLite transaction as the state they change.
2. A signed checkpoint that binds the chain head to the authority state of `halt.sealed` and `halt-epochs.sealed`. An ordered intent and applied protocol connects the two sealed files to the chain, and a startup reconciliation state machine detects file rollback, repairs it in the safe direction, and holds permission reuse and autonomous release actions. Engaging a halt never waits on any of this.
3. Independent witnesses. Every paired client (phone, Mac app, CLI) stores the highest checkpoint it has verified for each host instance and raises a hard alarm on regression. An optional external anchor receives checkpoints on a fixed cadence. An owner-acknowledged restore ceremony moves a legitimately restored host into a new restore epoch without false alarms and without a silent bypass.

The guarantee is narrow and stated exactly in [Threat model and guarantee](#threat-model-and-guarantee): the design detects rollback past the newest checkpoint that a witness has persisted. It does not prevent rollback, and it does not detect loss of entries written after that checkpoint.

## Current state on 0ac5a92b

These facts come from the baseline and shape every decision below.

- `packages/host/src/halt/record.ts` defines `HALT_FILE = "halt.sealed"` and `HALT_EPOCHS_FILE = "halt-epochs.sealed"`. Both records have `version: 1` and strict zod schemas. Neither carries a revision counter or a reference to any other store.
- `packages/host/src/halt/service.ts` writes the epochs file first (`renewEpoch`) and the halt record second (`persist`) for every scope-changing engage and release. A missing `halt.sealed` reads as "no halt". An unreadable one halts the whole host. A missing epochs file is replaced by a fresh random host epoch (`reloadEpochs`). The service serializes all work through one promise queue (`enqueue`) and retries an unreadable record every 60 seconds.
- `packages/host/src/vault.ts` `writeSealed` writes a temporary file, fsyncs it, renames it over the target, and fsyncs the directory. Each sealed file is atomic on its own. No primitive spans a sealed file and SQLite.
- `packages/host/src/evidence/store.ts` opens one SQLite database at `evidence/evidence.sqlite3`. `write(fn)` runs `BEGIN IMMEDIATE`, refuses nested writes, and refuses transaction control and `PRAGMA` inside callbacks (`checkedSql`). Modules register through `register(module)` and migrate inside a store transaction; `allowedStatements` accepts `CREATE TRIGGER ... BEGIN ... END` bodies. `appendEvent(tx, event)` is the existing pattern for an append that must use the active transaction.
- `packages/host/src/evidence/crypto.ts` derives subkeys with HKDF (`deriveEvidenceKey`, purposes `row-encryption`, `blind-index`, `event-key`), seals rows with AES-256-GCM bound to table and row ID (`sealRow`), and provides `canonicalJson` and `blindIndex`.
- `packages/host/src/server.ts` creates the `EvidenceStore` before the `FuseService` and the `HaltService`. Every `/api` request authenticates a bearer device key against hashed tokens and sets `res.locals.role` and `res.locals.deviceId`. `GET /api/me` returns capabilities for every role. `packages/host/src/remote-access.ts` allowlists `GET /api/me`, `GET /api/halt`, and `GET /api/fuse` for relayed access.
- `packages/host/src/permission-delegation.ts` keeps delegations in `permission-delegations/state.sealed`, outside SQLite. `packages/host/src/fuse/service.ts` keeps launches and trips in `EvidenceStore` tables and writes the owner's `close` through `store.tryWrite`.
- Clients call `/me` from the phone (`apps/mobile/src/features/...`, through `api(connection, "/me")`), the Mac app (`apps/macos/Sources/InfiniteDesktop/AppModel.swift`), and the CLI (`packages/host/src/client.ts`). The phone stores profiles in `expo-secure-store`; the Mac app stores profiles in `UserDefaults`; the CLI reads `client.json` from its config directory.
- `docs/security.md#L211` says the record encryption "does not detect deletion/rollback of a whole valid suffix without an independently anchored checkpoint". `docs/security.md#L972-L975` says the host "does not detect a replayed older copy of its sealed state" and that restoring an older `halt.sealed` lifts a halt.
- `deploy/ubuntu/backups.md` restores `age`-encrypted snapshots that include encrypted Infinite records, and keeps `vault.key` separate.

## Threat model and guarantee

### What a local chain cannot do

A hash chain stored in SQLite rolls back with SQLite. If an operator or attacker restores an older `evidence.sqlite3` together with older sealed files, the older chain verifies from genesis and the host has no record that newer rows ever existed. A chain also says nothing about files it does not cover. Today, restoring an older `halt.sealed` lifts a halt, and restoring an older `halt-epochs.sealed` can make a verdict reached before a later halt applicable again. No check inside one machine can tell a consistent older copy of every file from the current state.

### Events in scope

| Event | Detected by |
| --- | --- |
| `halt.sealed` restored from an older copy, alone | Layer 2 startup reconciliation |
| `halt-epochs.sealed` restored from an older copy, alone or with `halt.sealed` | Layer 2 startup reconciliation |
| `halt.sealed` deleted while the chain records an active halt | Layer 2 startup reconciliation |
| `evidence.sqlite3` restored from an older copy while the sealed files stay current | Layer 2 (files ahead of chain) |
| `evidence.sqlite3` deleted while the sealed files reference an instance | Layer 2 (`chainRef` present, chain missing) |
| A row edited, removed from the middle, or renumbered | Layer 1 `verifyFromGenesis` |
| Every file restored together to a consistent older state (disk snapshot, backup restore) | Layer 3 witnesses and anchor |
| A legitimate disaster recovery restore | Layer 3 restore ceremony |

### Out of scope

- An attacker who holds `vault.key` and controls the running host can forge any sealed file, any row commitment, and any checkpoint signature from that point on. Witnesses still catch a regression below what they have seen, because the attacker cannot make a phone forget its stored checkpoint, but the attacker can show different extensions to different witnesses (a fork) when they never compare notes.
- Rows written after the newest witnessed checkpoint and lost in a rollback stay undetected. The design bounds this window; it cannot remove it.
- Detection does not undo effects. A verdict delivered or a merge published before a rollback stays done.
- Receipt-only changes in `halt.sealed` (idempotent engage receipts, `settled` flags) are outside the halt digest. Rolling them back can repeat an idempotent pause pass. It cannot lift a halt or revive an epoch.
- The first boot after upgrade adopts the current files as the chain baseline. A rollback performed before that boot is not detected locally.

### Guarantee

The host and its witnesses detect any rollback of `audit_chain`, `halt.sealed`, or `halt-epochs.sealed` to a state older than the newest checkpoint that at least one witness has verified and persisted, provided the host software that computes checkpoints is the released code. Detection takes one of two forms: the host enters a held state at startup, or a witness raises a hard alarm on its next refresh. A rollback that removes only state newer than every witnessed checkpoint is not detected.

### Maximum unwitnessed interval

The unwitnessed interval is the time from the first row after the newest witnessed checkpoint to now. The host measures it and reports it at `GET /api/audit/status`.

| Configuration | Bound |
| --- | --- |
| External anchor healthy | 600 seconds or 64 rows, whichever comes first, plus the anchor timeout of 10 seconds. Every halt transition is anchored at once. |
| No anchor, Mac app running | 60 seconds while the app runs and reaches the host |
| No anchor, phone in the foreground | 300 seconds, plus every app foreground and every `/me` call |
| No anchor, CLI only | The time between CLI commands |
| No witness reachable | Unbounded. The host reports the interval and raises an owner attention item once it passes `audit.witness.maxUnwitnessedSeconds` (default 3600). |

With `audit.witness.enforce: true`, the host adds the hold reason `unwitnessed-interval` when the interval exceeds `maxUnwitnessedSeconds`, which holds permission reuse and autonomous release actions until a witness or the anchor catches up. The default is `false`, because a host whose owner sleeps with the phone closed would otherwise stop delegated work every night.

## Design overview

```mermaid
flowchart LR
  subgraph Host
    Callers["Permission delivery, delegation, fuse, delivery, halt"] -->|"appendInTx(tx, entry)"| Chain["audit_chain in EvidenceStore"]
    Halt["halt.sealed v2"] --> Recon["Startup reconciliation"]
    Epochs["halt-epochs.sealed v2"] --> Recon
    Chain --> Recon
    Recon --> Gate["AuditGate"]
    Chain --> Ckpt["Signed checkpoint"]
    Halt --> Ckpt
    Epochs --> Ckpt
  end
  Ckpt -->|"/api/me and /api/audit/checkpoint"| Phone["Phone witness"]
  Ckpt --> Mac["Mac witness"]
  Ckpt --> CLI["CLI witness"]
  Ckpt -->|"put every 600 s or 64 rows"| Anchor["Optional external anchor"]
  Phone -->|"POST /api/audit/witness"| Gate
  Anchor -->|"latest at startup"| Recon
```

## Layer 1: the audit chain

### Module and tables

A new file `packages/host/src/evidence/audit-chain.ts` defines the `AuditChain` class and registers an evidence module named `audit-chain`, version 1, read version 1. The module approach keeps `STORE_VERSION` at 1, so an older host still opens the store and ignores the new tables.

```sql
CREATE TABLE audit_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE audit_chain (
  seq              INTEGER PRIMARY KEY CHECK (seq >= 1),
  hash_version     INTEGER NOT NULL CHECK (hash_version = 1),
  created_at       TEXT    NOT NULL CHECK (length(created_at) = 27),
  action           TEXT    NOT NULL,
  actor_ref        BLOB    CHECK (actor_ref IS NULL OR length(actor_ref) = 32),
  object_ref       BLOB    CHECK (object_ref IS NULL OR length(object_ref) = 32),
  detail_digest    BLOB    NOT NULL CHECK (length(detail_digest) = 32),
  prev_hash        BLOB    CHECK (prev_hash IS NULL OR length(prev_hash) = 32),
  hash             BLOB    NOT NULL UNIQUE CHECK (length(hash) = 32),
  run_key          TEXT,
  encrypted_detail TEXT,
  shredded_at      TEXT,
  CHECK ((seq = 1) = (prev_hash IS NULL)),
  CHECK ((encrypted_detail IS NULL) = (shredded_at IS NOT NULL)),
  CHECK (shredded_at IS NULL OR run_key IS NOT NULL)
);
CREATE INDEX audit_chain_by_action ON audit_chain (action, seq);
CREATE INDEX audit_chain_by_run ON audit_chain (run_key, seq) WHERE run_key IS NOT NULL;

CREATE TRIGGER audit_chain_append_only_update
BEFORE UPDATE ON audit_chain
WHEN NEW.seq IS NOT OLD.seq OR NEW.hash_version IS NOT OLD.hash_version
  OR NEW.created_at IS NOT OLD.created_at OR NEW.action IS NOT OLD.action
  OR NEW.actor_ref IS NOT OLD.actor_ref OR NEW.object_ref IS NOT OLD.object_ref
  OR NEW.detail_digest IS NOT OLD.detail_digest OR NEW.prev_hash IS NOT OLD.prev_hash
  OR NEW.hash IS NOT OLD.hash OR NEW.run_key IS NOT OLD.run_key
  OR (OLD.encrypted_detail IS NULL AND NEW.encrypted_detail IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'audit_chain is append-only');
END;

CREATE TRIGGER audit_chain_append_only_delete
BEFORE DELETE ON audit_chain
BEGIN
  SELECT RAISE(ABORT, 'audit_chain is append-only');
END;

CREATE TABLE audit_witness_acks (
  device_key    TEXT    PRIMARY KEY,
  restore_epoch INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  head_hash     BLOB    NOT NULL CHECK (length(head_hash) = 32),
  acked_at      TEXT    NOT NULL
);

CREATE TABLE audit_anchor_receipts (
  restore_epoch INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  head_hash     BLOB    NOT NULL CHECK (length(head_hash) = 32),
  anchored_at   TEXT    NOT NULL,
  receipt       TEXT,
  PRIMARY KEY (restore_epoch, seq)
);
```

`audit_meta` holds two keys: `instance_id` (a lowercase UUID minted at genesis) and `restore_epoch` (a decimal integer, 0 at genesis). `run_key` is `tx.index("run", runId)` and is never hashed. `device_key` is a blind index of the device ID. The triggers stop host code paths from editing history. They do not stop anyone who can write the database file; the hash chain and the witnesses handle that case.

The two witness tables are informational. They roll back with SQLite, and the host uses them only to measure the unwitnessed interval.

### Commitments and keys

`crypto.ts` gains two HKDF purposes on the existing derivation: `audit-commitment` and `audit-signing`. Both use the existing salt and info format, so `EVIDENCE_KEY_VERSION` stays unchanged.

- `commitKey = deriveEvidenceKey(vaultKey, "audit-commitment")`.
- `actorRef = HMAC-SHA256(commitKey, "actor\0" + actor.kind + "\0" + actor.id)`.
- `objectRef = HMAC-SHA256(commitKey, "object\0" + object.kind + "\0" + object.id)`.
- `detailDigest = HMAC-SHA256(commitKey, "detail\0" + canonicalJson(detail))`.

The commitments are keyed so that a paired device that downloads proof rows cannot test guesses of device IDs, project IDs, or low-entropy detail values. The host can recompute every commitment from the decrypted envelope. The plaintext actor, object, and detail live only in `encrypted_detail`, sealed with `tx.seal("audit_chain", String(seq), { actor, object, detail })`.

### Hash encoding

Infinite has one encoding, `hash_version = 1`, modeled on Buzz hash version 2 ([hash.rs](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-audit/src/hash.rs)). The preimage is the 18-byte domain prefix `"infinite:audit:v1\0"` followed by TLV fields in ascending tag order. Each field is one tag byte, an unsigned 64-bit big-endian byte length, and the value. An absent optional field is omitted. A present empty value keeps its tag and a zero length.

| Tag | Field | Value bytes | Presence |
| --- | --- | --- | --- |
| 1 | `instanceId` | UTF-8 lowercase UUID, 36 bytes | Required |
| 2 | `seq` | unsigned 64-bit big-endian | Required |
| 3 | `createdAt` | UTF-8 `YYYY-MM-DDTHH:MM:SS.ffffffZ`, exactly 27 bytes, UTC | Required |
| 4 | `action` | UTF-8 action name from the closed catalog | Required |
| 5 | `actorRef` | 32 bytes | Optional |
| 6 | `objectRef` | 32 bytes | Optional |
| 7 | `detailDigest` | 32 bytes | Required |
| 8 | `prevHash` | 32 bytes | Omitted at `seq = 1` only |

`hash = SHA-256(preimage)`.

`createdAt` always has six fractional digits. Buzz had to truncate timestamps because `to_rfc3339()` emits a variable number of digits; the fixed width removes that failure. The host forms the value from `performance.timeOrigin + performance.now()` and stores the exact string it hashed, so no round trip can change it. The chain does not require `createdAt` to increase, because wall clocks step backward. Ordering comes from `seq`.

Test vectors, which `packages/remote/test-vectors/audit-hash-v1.json` carries for Node, React Native, and Swift:

| Case | Input | Preimage bytes | `hash` |
| --- | --- | --- | --- |
| Genesis | instanceId `00000000-0000-4000-8000-000000000001`, seq 1, createdAt `2026-12-29T14:30:35.123456Z`, action `chain.genesis`, detailDigest 32 bytes of `0x11` | 179 | `5a037eabf9c23807961c80ac6a3bc077c0283d420e56e542c5f644b606709ea7` |
| Second row | same instance, seq 2, createdAt `2026-12-29T14:30:36.000001Z`, action `halt.engage.intent`, actorRef 32 bytes of `0x22`, objectRef 32 bytes of `0x33`, detailDigest 32 bytes of `0x44`, prevHash = genesis hash | 307 | `c078321a070cc7f3f1de23789cd45548a9249f304505a795f168d25a2272a60e` |
| Skipped seq (must fail verification) | the second row with seq 3 and the same prevHash | 307 | `7395dfa9c6467b73b47012c61ef5e031a1e28f12a308739ced9de9519766cb4f` |

The third vector hashes correctly on its own. A verifier that checks only `prevHash` linkage accepts a chain of rows 1 and 3, which is the first Buzz flaw this design fixes.

### The `appendInTx` contract

```ts
export const AUDIT_ACTIONS = [
  "chain.genesis",
  "chain.resolved",
  "restore.declared",
  "restore.acknowledged",
  "witness.regression",
  "witness.lost-head",
  "halt.engage.intent",
  "halt.engage.applied",
  "halt.release.intent",
  "halt.release.applied",
  "halt.intent.abandoned",
  "halt.observed",
  "halt.reinstated",
  "halt.epochs.minted",
  "halt.epochs.observed",
  "halt.epochs.reminted",
  "permission.delivery.intent",
  "permission.delivery.receipt",
  "permission.delivery.refusal",
  "permission.delivery.uncertain",
  "permission.delivery.stale",
  "permission.delegation.intent",
  "permission.delegation.applied",
  "fuse.close",
  "delivery.publish.intent",
  "delivery.publish.result",
  "authority.advanced",
  "authority.rollback-detected",
  "sprite.retire.discard",
  "sprite.idle-breaker.cleared",
  "ci.signals.reset",
  "blackboard.entry.withdrawn",
  "device.enrolled",
  "device.upgraded-v2",
  "device.protocol-latched",
  "device.revoked",
  "device.enrollment-minted",
  "device.enrollment-aborted",
] as const;
export type AuditAction = typeof AUDIT_ACTIONS[number];

export type AuditActorKind = "device" | "host" | "permission-agent" | "coordinator" | "member" | "operator";
export type AuditObjectKind =
  | "halt-scope" | "permission-decision" | "delegation" | "fuse-scope" | "run" | "restore" | "device"
  | "authority-scope" | "sprite" | "project" | "blackboard-entry";

export type AuditEntryInput = {
  action: AuditAction;
  actor?: { kind: AuditActorKind; id: string };
  object?: { kind: AuditObjectKind; id: string };
  runId?: string;
  detail: Record<string, unknown>;
};

export type AuditAppend = { seq: number; hash: string; prevHash: string | null; createdAt: string };

export class AuditChain {
  constructor(options: { store: EvidenceStore; vaultKey: Buffer; now?: () => number });
  appendInTx(tx: EvidenceTx, entry: AuditEntryInput): AuditAppend;
  head(db?: EvidenceDb): { instanceId: string; restoreEpoch: number; seq: number; hash: string } | undefined;
  verifyFromGenesis(): AuditVerification;
  verifyRange(fromSeq: number, toSeq: number): AuditVerification;
  proof(afterSeq: number, limit: number): AuditProofPage;
}
```

`appendInTx` rules:

1. `tx` must be the transaction of the current `EvidenceStore.write` call. The store exposes the same check it uses for `appendEvent` (`tx === this.activeTx`) through a new `assertActiveTx(tx)` method; any other value throws `TypeError`.
2. The module must be `ready` in `store.status().modules`. Otherwise `appendInTx` throws `EvidenceError("unavailable")` and the caller's whole transaction rolls back.
3. `detail` must pass `canonicalJson` and be at most 8 KiB after canonical encoding. `action` must be in `AUDIT_ACTIONS`. An `actor.id` or `object.id` must be 1 to 512 characters.
4. Inside the transaction it reads `SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1`. On an empty table it first writes the genesis row (see [Genesis](#genesis)). It computes `seq = head.seq + 1` and `prevHash = head.hash`. `BEGIN IMMEDIATE` already holds the database write lock, which serves the role of Buzz's `pg_advisory_xact_lock`.
5. It inserts the row and requires `changes === 1`. It then reads the row back and requires the stored `seq` and `prev_hash` to equal the computed values, as Buzz's `append` does in [audit_log.rs](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/audit_log.rs).
6. It returns hex strings. It performs no I/O outside the transaction and no `await`.

`appendInTx` never retries. A failure rolls back the caller's state change with it, which is the property the callers need.

### Genesis

The first append, or the first call to `AuditChain.ensureGenesis()` at startup, writes row 1 inside the same transaction:

- `audit_meta.instance_id` is a fresh `randomUUID()`; `audit_meta.restore_epoch` is `0`.
- Action `chain.genesis`, actor `{ kind: "host", id: "host" }`, detail `{ v: 1, restoreEpoch: 0, baseline: { haltRevision, haltDigest, haltEpochRevision, haltEpochDigest }, previous?: { instanceId, restoreEpoch, seq, headHash, reason } }`.

`baseline` records the sealed files as they read at that moment. `previous` is present only after a chain repair.

### Verification

`verifyFromGenesis()` reads the chain in pages of 10,000 rows ordered by `seq` and checks, for every row:

1. `row.seq === expectedSeq`, with `expectedSeq` starting at 1 and increasing by exactly 1. A first row with `seq = 2` fails. A gap fails. This is the check Buzz's `verify_from_genesis` lacks.
2. `row.prevHash` equals the previous row's `hash` exactly, and is `NULL` only for `seq = 1`.
3. `hash_version = 1` and `SHA-256(preimage(row)) === row.hash`, with `instanceId` from `audit_meta`.
4. For every `halt.*`, `chain.*`, and `restore.*` row: `encrypted_detail` is present, opens with the row key, and `HMAC(commitKey, "detail\0" + canonicalJson(detail)) === detail_digest`. Halt rows cannot be shredded.

It returns `{ ok: true, head: { seq, hash }, halt: ChainHaltView, restoreEpoch } | { ok: false, failure: "gap" | "linkage" | "hash" | "detail" | "unreadable", seq }`. `ChainHaltView` is the halt state the chain records (see [Reconciliation rules](#reconciliation-rules)).

`verifyRange(fromSeq, toSeq)` loads the row at `fromSeq - 1` first and seeds `expectedPrev` with its hash. Buzz's `verify_chain` starts with `expected_prev = None` and so never checks the `prev_hash` of the first row in a range, which is the second Buzz flaw. This design refuses a range whose first row does not link to its stored predecessor.

Cost target: full verification of 1,000,000 rows in at most 3 seconds on the reference cloud runner, measured by a new `bench:audit-verify` script on a generated chain of that size. Startup verification runs on every boot. Engage stays available while it runs.

### Retention and shredding

`EvidenceStore.deleteRun` and `sweep` call the module's `deleteRun(tx, runId)`, which runs `UPDATE audit_chain SET encrypted_detail = NULL, shredded_at = ? WHERE run_key = ? AND encrypted_detail IS NOT NULL`. The trigger permits only this change. The row keeps its commitments and hash, so the chain still verifies, and the private detail is gone. The module does not implement `runIds`, so a chain row never keeps a run alive.

The chain grows without pruning. At 5,000 rows per day and about 400 bytes per row, one year adds about 730 MB before SQLite overhead. Open question 2 covers a size cap.

## Layer 2: unified checkpoint over SQLite and both sealed files

### Sealed record version 2

`halt/record.ts` gains version 2 of both records. Readers accept version 1 and version 2. Writers write version 2 only.

```ts
type ChainRef = { instanceId: string; restoreEpoch: number; seq: number };

type HaltReceiptV2 = HaltReceipt & { revision?: number; audit?: "recorded" | "deferred" };
type HaltRecordV2 = {
  version: 2;
  revision: number;
  chainRef?: ChainRef;
  halts: HaltEntry[];
  receipts: HaltReceiptV2[];
};

type HaltEpochsV2 = {
  version: 2;
  revision: number;
  chainRef?: ChainRef;
  host: string;
  hostGen: number;
  projects: Record<string, string>;
  projectGens: Record<string, number>;
};
```

The authority fencing spec (`docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`) also upgrades `halt-epochs.sealed` to version 2 and adds `hostGen` and `projectGens`. Both specs share this one version 2 schema: the authority fencing spec owns the generation fields, and this spec owns `revision` and `chainRef`. Whichever pull request lands first adds the whole schema, and a version 1 file reads as `revision: 0`, `hostGen: 1`, and `projectGens[id] = 1` for every key in `projects`.

- A version 1 record reads as `revision: 0` and no `chainRef`.
- `HaltRecordV2.revision` increases by 1 on every change to the `halts` array. Receipt-only writes and `settled` updates keep the revision.
- `HaltEpochsV2.revision` increases by 1 on every write.
- `chainRef.seq` is the `seq` of the intent row for this change, or the last head the service knew when the chain was unavailable.
- A receipt written for a scope-changing engage or release carries the `revision` it produced, and `audit: "recorded"` when its intent row committed or `"deferred"` when the chain was unavailable.

### Digests

```text
haltProjection  = { revision, halts: halts.map(h => ({ haltId, scope, projectId?, requestId, at })) sorted by haltId }
haltDigest      = SHA-256("infinite:halt-digest:v1\0" + canonicalJson(haltProjection))

epochProjection = { revision, host, hostGen, projects, projectGens }
haltEpochDigest = SHA-256("infinite:halt-epoch-digest:v1\0" + canonicalJson(epochProjection))
```

The halt projection leaves out `reason`, `by`, and `settled`, which do not change authority. Each halt has a random UUID `haltId` and each epoch is a random UUID, so the digests reveal nothing a paired device could test against guesses. The empty halt record at revision 0 has `haltDigest = 94eb0df174ca3fdf8592b3db2915d316e1c5ac2ff234cc8e1d6ea941641fcd44`.

Lifting an active halt changes `halts` and the revision, so it changes `haltDigest`. Replaying an older epochs file lowers `revision`, so it changes `haltEpochDigest` and fails the monotonic check.

### Checkpoint payload and signature

```ts
type AuditCheckpoint = {
  version: 1;
  instanceId: string;
  restoreEpoch: number;
  seq: number;
  headHash: string;
  haltRevision: number;
  haltDigest: string;
  haltEpochRevision: number;
  haltEpochDigest: string;
  state: "consistent" | "held";
  recordedAt: string;
};

type SignedCheckpoint = {
  checkpoint: AuditCheckpoint;
  signature: string;
  publicKey: string;
};
```

The payload contains the seven fields the item requires plus four more:

- `restoreEpoch` lets a witness tell a ceremony from a regression.
- `haltRevision` and `haltEpochRevision` let a witness check monotonic progress without decrypting anything.
- `state` lets a witness show that the host itself reports an inconsistency.

`headHash` and both digests are lowercase hex. `recordedAt` uses the 27-byte audit time format; no party orders checkpoints by it. The halt fields carry the values the chain records (`ChainHaltView`), which equal the file values when `state` is `consistent`.

The host signs with Ed25519. The 32-byte seed is `deriveEvidenceKey(vaultKey, "audit-signing")`; Node builds the key with `createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" })`. The signed message is `"infinite:checkpoint:v1\0" + canonicalJson(checkpoint)`. `signature` and `publicKey` are base64url without padding; `publicKey` is the raw 32-byte key.

Deriving the seed from `vault.key` keeps the host identity stable across a restore that uses the same vault key, and needs no new secret file. A host with a new vault key has a new identity, and witnesses treat it as such.

The host caches the signed checkpoint per `(restoreEpoch, seq, haltRevision, haltEpochRevision, state)` and recomputes it when any of those change.

### Ordered write protocol

SQLite and a sealed file cannot share one transaction. The protocol orders the writes so that every crash leaves a state the reconciliation rules classify without owner help.

#### Engage (scope-changing)

| Step | Action | On failure |
| --- | --- | --- |
| E0 | Inside the halt queue, resolve any pending intent by running reconciliation for the halt files. Compute the next epochs (revision `e + 1`) and the next halt record (revision `h + 1`). | Continue. Engage never waits. |
| E1 | `store.write(tx => audit.appendInTx(tx, { action: "halt.engage.intent", ... }))` with detail `HaltTransitionDetail`. | Mark the receipt `audit: "deferred"` and continue. |
| E2 | `writeHaltEpochs` with `chainRef`. | Throw `write-failed` as today. |
| E3 | `writeHaltRecord` with `chainRef` and the receipt. | Throw `write-failed` as today. |
| E4 | `store.write(tx => audit.appendInTx(tx, { action: "halt.engage.applied", ... }))`. | Add the transient hold reason `chain-lag`; the retry timer appends the row later through reconciliation. |
| E5 | Existing `finishEngage` pause pass and `settle`. Push the checkpoint to the anchor. | As today. |

An idempotent engage of an existing halt writes no chain row and keeps the revision.

#### Release

| Step | Action | On failure |
| --- | --- | --- |
| R0 | Resolve any pending intent as in E0. | Refuse with `503 audit-unavailable` if it cannot be resolved. |
| R1 | Append `halt.release.intent`. | Refuse with `503 audit-unavailable`. Nothing changed. |
| R2 | `writeHaltEpochs` (revision `e + 1`). | Throw `write-failed`; the intent becomes `abandoned` at the next reconciliation. |
| R3 | `writeHaltRecord` (revision `h + 1`, halt removed). | Throw `write-failed`; same. |
| R4 | Append `halt.release.applied`. | Leave the receipt unsettled and add `chain-lag`. |
| R5 | `finishRelease` resume pass, only after R4 committed and only while `AuditGate` allows `autonomous-release`. Otherwise the receipt stays unsettled and the existing `finishUnsettled` retry resumes the work later. | As today. |

A release is an owner act that loosens a boundary, so it requires a recorded intent. An engage tightens a boundary, so it proceeds even when the evidence store is unavailable, corrupt, or held.

#### Transition detail

```ts
type HaltSide = { haltRevision: number; haltDigest: string; haltEpochRevision: number; haltEpochDigest: string };
type HaltTransitionDetail = {
  v: 1;
  requestId: string;
  kind: "engage" | "release" | "reinstate" | "observe" | "abandon" | "epochs";
  target?: { scope: "host" } | { scope: "project"; projectId: string };
  entry?: HaltEntry;
  epochs?: HaltEpochsV2;
  intentSeq?: number;
  from: HaltSide;
  to: HaltSide;
  reason?: "missing" | "rollback" | "restore" | "crash" | "deferred";
};
```

`entry` carries the full `HaltEntry`, including the private `reason`, inside the encrypted envelope, so reconciliation can reinstate a halt that a rolled back file dropped. `epochs` carries the epochs record the transition wrote, so a remint can set every generation above the highest value the chain has seen.

#### Epoch mint

When `reloadEpochs` finds the file missing, it writes a fresh epochs file at revision `ChainHaltView.haltEpochRevision + 1` (or 1 without a chain) and appends `halt.epochs.minted` with `reason: "missing"`. A fresh random epoch retires every undelivered verdict, so a missing file never causes a hold.

#### Permission delegation

`PermissionDelegationService` uses the same pattern around `state.sealed`: `permission.delegation.intent` before the write, `permission.delegation.applied` after it, with detail `{ v: 1, requestId, projectIds, act, fromDigest, toDigest }`. Grants and revocations need a recorded intent. Reconciliation for `state.sealed` follows the halt rules for a file that is ahead, behind, or at a pending intent. The checkpoint does not bind the delegation digest in version 1 (open question 1).

### Startup reconciliation state machine

```mermaid
stateDiagram-v2
  [*] --> opening
  opening --> chainUnavailable: store or module unavailable
  opening --> verifying: module ready
  chainUnavailable --> verifying: retry every 60 s succeeds
  verifying --> held: verification fails (chain-corrupt)
  verifying --> reconciling: chain verifies
  reconciling --> consistent: files match or honest crash repaired
  reconciling --> held: rollback, missing chain, or anchor regression
  consistent --> held: witness regression, chain-lag, unwitnessed-interval
  held --> consistent: transient reason cleared or owner resolution
  held --> reconciling: retry timer
```

| State | Engage | Owner release | Permission reuse | Autonomous release | Checkpoint `state` |
| --- | --- | --- | --- | --- | --- |
| `opening`, `verifying`, `reconciling` | Allowed, files only | Refused (`503 audit-reconciling`) | Held | Held | Not served |
| `chainUnavailable` | Allowed, `audit: "deferred"` | Refused (`503 audit-unavailable`) | Held | Held | Not served |
| `consistent` | Allowed | Allowed | Allowed | Allowed | `consistent` |
| `held` | Allowed | Allowed when the chain is writable and verified | Held | Held | `held` |

Reconciliation runs inside the `HaltService` queue, so it never interleaves with an engage or a release. `server.ts` runs `audit.reconcile()` after the evidence store opens and before `halt.start()`, the permission pipeline, the permission agent, and the team, mission, goal, and routine schedulers start.

### Reconciliation rules

Inputs:

- `C`, the `ChainHaltView` from verification: the last recorded halt side, the halt set the chain records, and any pending intent (an intent row with no later `applied` or `abandoned` row that names it).
- `F_h = (h_f, dH_f)` and `F_e = (e_f, dE_f)`, read and digested from the files. A missing halt file reads as revision 0 with no halts.

Halt file rules, applied in order:

| # | Condition | Action | Result |
| --- | --- | --- | --- |
| H1 | `F_h` equals `C` | None | Match |
| H2 | Pending intent and `F_h` equals `intent.to` | Append `halt.*.applied` with `reason: "crash"` | Match |
| H3 | Pending intent and `F_h` equals `intent.from` | Append `halt.intent.abandoned` | Match |
| H4 | `h_f > C.haltRevision`, and receipts in the file cover every revision in `(C.haltRevision, h_f]` with `action: "engage"`, `changed: true`, `audit: "deferred"`, and the file halt set contains the chain halt set | Append one `halt.observed` row per covered revision with `reason: "deferred"` | Match |
| H5 | `h_f > C.haltRevision` otherwise | Keep the file state, which is newer | Hold `halt-ahead-unverified` (suggests an older SQLite) |
| H6 | `h_f < C.haltRevision`, or equal revision with a different digest, or the file is missing while `C` has halts | Reinstate, see below | Hold `halt-rollback` |
| H7 | File unreadable | Existing behavior: the host is halted | Hold `halt-unreadable` |

Reinstatement writes a new halt record at revision `max(h_f, C.haltRevision) + 1` whose halts are the union of the chain halt set and the file halt set, with a receipt `{ action: "engage", by: { deviceId: "host", label: "Audit reconciliation" } }`. It renews the epoch of every scope in the union, then appends `halt.reinstated`. The union can bring back a halt that the owner released after the rolled back copy was made. That outcome is the safe one; the owner releases again.

Epoch file rules:

| # | Condition | Action | Result |
| --- | --- | --- | --- |
| P1 | `F_e` equals `C` or the pending intent's `to` | Fold into the halt rule's row | Match |
| P2 | `e_f > C.haltEpochRevision` | Append `halt.epochs.observed`. A newer epoch only retires verdicts. | Match |
| P3 | File missing | Mint as in [Epoch mint](#epoch-mint) | Match |
| P4 | `e_f < C.haltEpochRevision`, or equal revision with a different digest | Remint: write a new file at revision `max + 1` with a fresh host epoch and a fresh epoch for every project, set `hostGen` and every `projectGens` entry to one more than the highest value in the file or the chain, and append `halt.epochs.reminted` with `reason: "rollback"` | Hold `epoch-rollback` |
| P5 | File unreadable | Existing behavior: the permission agent is unready | Hold `epoch-unreadable` |

After P4 no verdict bound to any earlier epoch value can apply, because every epoch value is new. The hold stays until the owner resolves it, because a replayed file means someone wrote to the state directory.

Chain and identity rules:

| # | Condition | Result |
| --- | --- | --- |
| K1 | The chain is empty and neither file carries a `chainRef` | Write genesis with the current files as baseline. Match. |
| K2 | The chain is empty and a file carries a `chainRef` | Write genesis with `previous` absent, then hold `chain-missing` |
| K3 | A file's `chainRef.instanceId` differs from `audit_meta.instance_id`, or its `chainRef.restoreEpoch` is greater than `audit_meta.restore_epoch` | Hold `chain-missing` |
| K4 | A file's `chainRef.restoreEpoch` equals the current restore epoch and its `chainRef.seq` is greater than the chain head | Hold `halt-ahead-unverified` |

A `chainRef` from an earlier restore epoch is accepted: the restore or repair that raised the epoch already recorded its baseline.
| K5 | Anchor configured and its latest checkpoint has a higher `restoreEpoch`, a higher `seq`, or a different `headHash` at a `seq` the chain holds | Hold `anchor-regression` |
| K6 | Anchor unreachable within 10 seconds | Status reports `anchor-unreachable`; no hold |

### `AuditGate`

```ts
export type AuditHoldReason =
  | "chain-unavailable" | "chain-reconciling" | "chain-lag" | "chain-corrupt" | "chain-missing"
  | "halt-rollback" | "halt-ahead-unverified" | "halt-unreadable"
  | "epoch-rollback" | "epoch-unreadable"
  | "witness-regression" | "anchor-regression"
  | "restore-unacknowledged" | "unwitnessed-interval" | "authority-rollback";

export type AuditGateState =
  | { state: "consistent" }
  | { state: "held"; reasons: AuditHoldReason[] };

export type AuditCapability = "permission-reuse" | "autonomous-release";

export interface AuditGate {
  state(): AuditGateState;
  allows(capability: AuditCapability): boolean;
}
```

Transient reasons clear when reconciliation succeeds: `chain-unavailable`, `chain-reconciling`, `chain-lag`, `halt-unreadable`, `epoch-unreadable`, and `unwitnessed-interval`. `restore-unacknowledged` and `authority-rollback` clear only through the restore ceremony. Every other reason clears through owner resolution (`chain.resolved`) or the restore ceremony.

`authority-rollback` mirrors the `authority-rollback-detected` latch of the authority fencing spec: when its `AuthorityCoordinator` latches a scope, it appends `authority.rollback-detected` through `appendInTx` and the gate adds this reason.

`permission-reuse` covers every permission answer that the owner does not give at that moment: permission agent verdicts, replayed verdicts, decisions under the repository-level coordinator delegation, and any automatic redelivery. The permission pipeline checks `allows("permission-reuse")` immediately before Commit 1 of a host-decided delivery (see the atomic permission delivery spec). A held request goes to the owner. The owner's own answers are unaffected, and the owner's five interrupt classes keep needing the owner's answer as before.

`autonomous-release` covers the resume pass after a halt release (`finishRelease`), automatic delivery publication and merge, and automatic restart of goals, missions, and routines after a release. New launches are not held by the gate; a rolled back halt is reinstated, so the halt itself holds launches where it should.

Engage is outside the gate in every state.

## Layer 3: independent witnesses

### Wire changes

`GET /api/me` gains an `audit` block for every role:

```ts
type MeAudit = {
  version: 1;
  signed?: SignedCheckpoint;
  status: "consistent" | "held" | "reconciling" | "unavailable";
  holdReasons: AuditHoldReason[];
};
```

`signed` is absent while the state is `opening`, `verifying`, `reconciling`, or `chainUnavailable`.

New routes, all behind the existing device key authentication and added to the `remote-access.ts` allowlist:

| Route | Roles | Purpose |
| --- | --- | --- |
| `GET /api/audit/checkpoint` | all | Returns `SignedCheckpoint` or `503` with `{ code: "audit-unavailable" }` |
| `GET /api/audit/proof?after=<seq>&limit=<n>` | all | Proof rows after `after`, `limit` 1 to 1000 (default 500) |
| `POST /api/audit/witness` | all | Witness acknowledgment, regression report, or lost head |
| `GET /api/audit/status` | owner | Gate state, unwitnessed interval, anchor status, last witness per device |
| `GET /api/audit/restore/current` | all | The current restore epoch's declaration and acknowledgment summary |
| `POST /api/audit/restore/declare` | owner | Declares a restore from a paired owner device |
| `POST /api/audit/restore/ack` | owner | Acknowledges a declared restore |
| `POST /api/audit/holds/resolve` | owner | Resolves non-transient hold reasons |

Proof page:

```ts
type AuditProofRow = {
  seq: number;
  createdAt: string;
  action: AuditAction;
  actorRef?: string;
  objectRef?: string;
  detailDigest: string;
  prevHash?: string;
  hash: string;
};
type AuditProofPage = {
  instanceId: string;
  restoreEpoch: number;
  rows: AuditProofRow[];
  head: { seq: number; hash: string };
  more: boolean;
};
```

A proof row carries commitments and the action name. It reveals the volume and timing of audited actions to paired devices, which already see sessions, halts, and permission logs.

Witness request:

```ts
type WitnessRequest = {
  requestId: string;
  kind: "ack" | "regression" | "lost-head";
  seen: SignedCheckpoint;
  observed?: SignedCheckpoint;
  alarm?: WitnessAlarm;
};
```

- `ack` upserts `audit_witness_acks` when `seen` verifies under the host's own key and matches the current chain at `seen.checkpoint.seq`. It writes no chain row.
- `regression` verifies `seen` under the host's own key. When `seen.seq` exceeds the head, or `seen.headHash` differs from the chain row at that `seq`, or `seen.restoreEpoch` exceeds the current one, the host appends `witness.regression` with the device's actor commitment and the seen checkpoint, and adds the hold `witness-regression`. A report whose signature fails is refused with `400 witness-invalid` and changes nothing, so a paired viewer device cannot hold the host with an invented checkpoint.
- `lost-head` appends `witness.lost-head` with the seen checkpoint after a restore the owner acknowledged.

Restore and resolution requests:

```ts
type RestoreDeclareRequest = { requestId: string; reason: string; seen?: SignedCheckpoint };
type RestoreAckRequest = { requestId: string; restoreId: string; seen?: SignedCheckpoint; confirm: "restored-from-backup" };
type HoldsResolveRequest = { requestId: string; reasons: AuditHoldReason[]; note?: string };
```

Every owner request is idempotent by `requestId` and uses the same fingerprint rule as halt receipts: a reused ID with a different body returns `409 request-conflict`.

### Client witness record

```ts
type WitnessRecord = {
  version: 1;
  connection: string;
  instanceId: string;
  publicKey: string;
  restoreEpoch: number;
  signed: SignedCheckpoint;
  seenAt: string;
  alarm?: WitnessAlarm;
  pendingProofFrom?: number;
};

type WitnessAlarm = {
  code:
    | "identity-changed" | "instance-changed" | "signature-invalid"
    | "restore-epoch-regressed" | "restore-unacknowledged"
    | "seq-regressed" | "head-diverged" | "fork"
    | "halt-reverted" | "epoch-reverted" | "halt-changed-without-chain-entry";
  raisedAt: string;
  observed: SignedCheckpoint;
};
```

Storage, one record per connection and instance:

- Phone: `expo-secure-store` key `infinite.witness.v1.<connectionKey>` with `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, as profiles use today.
- Mac app: a JSON file `witness-v1.json` in the app's Application Support container with mode 0600, written through a temporary file and an atomic replace.
- CLI: `witness.json` next to `client.json`, mode 0600, written through a temporary file and rename.

The shared verifier lives in `packages/remote/src/audit-witness.ts`, pure TypeScript, used by the phone and the CLI. It uses `@noble/hashes` for SHA-256 and `@noble/curves` for Ed25519, added to `packages/remote/package.json`. The Mac app implements the same algorithm in `apps/macos/Sources/InfiniteCore/AuditWitness.swift` with CryptoKit (`SHA256`, `Curve25519.Signing.PublicKey`). All three run the vectors in `packages/remote/test-vectors/`.

### Comparison algorithm

Given the stored record `W` (or none) and a newly received `S = SignedCheckpoint` with payload `C`:

1. Verify `S.signature` over the signed message with `S.publicKey`. Failure raises `signature-invalid`.
2. With no `W`, pin `S.publicKey` and `C.instanceId` for this connection, store `S`, and post an `ack`. This first contact trusts the host (see [Limits](#limits)).
3. `S.publicKey` differs from `W.publicKey`: raise `identity-changed`.
4. `C.instanceId` differs from `W.instanceId`: raise `instance-changed`.
5. `C.restoreEpoch < W.restoreEpoch`: raise `restore-epoch-regressed`.
6. `C.restoreEpoch > W.restoreEpoch`: run the [restore path](#restore-ceremony).
7. Same restore epoch, `C.seq < W.seq`: raise `seq-regressed`.
8. Same restore epoch, `C.seq === W.seq`:
   - `C.headHash !== W.headHash`: raise `head-diverged`.
   - Any halt revision or digest differs: raise `halt-changed-without-chain-entry`.
   - Otherwise nothing changed; refresh `seenAt`.
9. Same restore epoch, `C.seq > W.seq`:
   - `C.haltRevision < W.haltRevision`, or equal revisions with different digests: raise `halt-reverted`.
   - `C.haltEpochRevision < W.haltEpochRevision`, or equal revisions with different digests: raise `epoch-reverted`.
   - Fetch proof pages from `after = W.seq`. The first row must have `seq = W.seq + 1` and `prevHash = W.headHash`. Each row must have `seq` one more than the last, `prevHash` equal to the last `hash`, and a recomputed `hash` that matches. The last row must have `seq = C.seq` and `hash = C.headHash`. Any failure raises `fork`.
   - When `C.haltRevision > W.haltRevision`, the proof must contain at least one row with action `halt.engage.applied`, `halt.release.applied`, `halt.observed`, or `halt.reinstated`. When `C.haltEpochRevision > W.haltEpochRevision`, it must contain one of those or a `halt.epochs.*` row. Otherwise raise `halt-changed-without-chain-entry`.
   - On success, replace `W` with `S` and post an `ack`.
10. A proof longer than 20,000 rows on the phone, or 200,000 on the Mac and CLI, is verified across refreshes. The client stores `pendingProofFrom` and keeps `W` unchanged until it reaches `C.seq`.

An alarm is hard:

- The client keeps `W` unchanged, stores the alarm, and posts a `regression` report.
- The alarm stays until the owner completes the restore ceremony or the client sees a checkpoint that verifies as an extension of `W`.
- The phone and the Mac app show a full-width banner on every screen for that host, and the phone sends a local notification.
- The CLI prints the alarm to stderr on every command and exits with status 3 from `infinite audit status`.
- Clients keep working, so the owner can still engage a halt. The phone and the Mac app ask for an extra confirmation before the owner answers a permission request on a host in alarm.

Refresh cadence: the phone on connect, on foreground, every 300 seconds in the foreground, and after every halt action; the Mac app every 60 seconds while running; the CLI on every command that already calls `/me`.

### External anchor

Configuration in the host config:

```json
{
  "audit": {
    "witness": { "maxUnwitnessedSeconds": 3600, "enforce": false },
    "anchor": {
      "command": ["/usr/local/bin/infinite-audit-anchor"],
      "intervalSeconds": 600,
      "maxEntries": 64,
      "timeoutMs": 10000
    }
  }
}
```

The host runs the command without a shell, with an empty environment except `PATH`, and with a 10 second timeout:

- `put`: the signed checkpoint as canonical JSON on stdin. Exit 0 with an optional receipt string on stdout records a row in `audit_anchor_receipts`. The anchor must refuse to overwrite an existing `(instanceId, restoreEpoch, seq)` and must keep history; a bucket with object lock in compliance mode, or a second machine that only appends, meets this.
- `latest`: prints the newest signed checkpoint for the instance, or nothing.

The host pushes after every halt transition, after every `restore.*` row, and otherwise every `intervalSeconds` or `maxEntries` rows. It verifies the anchor's `latest` at startup (rule K5).

The backup script in `deploy/ubuntu/` adds the current signed checkpoint to the archive as `audit-checkpoint.json`, read from `GET /api/audit/checkpoint` before it freezes services. A backup cannot witness state written after it was taken; the restore ceremony uses its checkpoint to name the state the restore returns to.

### Restore ceremony

A legitimate restore returns every file to an older consistent state. Witnesses that saw later checkpoints would alarm. The ceremony turns that event into a recorded restore epoch.

Path A, declared on the host before services start:

1. The operator restores the archive per `deploy/ubuntu/backups.md` and, before starting `infinite.service`, runs the host CLI command `audit declare-restore --reason "<text>" [--checkpoint <audit-checkpoint.json>]`. It reads `vault.key`, writes `audit-restore.sealed` (scope `audit-restore`) with `{ version: 1, restoreId, declaredAt, reason, backupCheckpoint? }`, and exits.
2. At startup, after verification and before reconciliation, the host finds the marker. In one transaction it appends `restore.declared` with detail `{ v: 1, restoreId, reason, priorRestoreEpoch: r, restoreEpoch: r + 1, base: { seq, headHash }, backupCheckpoint?, declaredBy: "operator" }` and sets `audit_meta.restore_epoch` to `r + 1`.
3. It engages a host halt with reason "Restored from backup", through the normal engage protocol, and remints every epoch (`halt.epochs.reminted`, `reason: "restore"`).
4. It adds the hold `restore-unacknowledged` and deletes the marker. A crash before the delete leaves the marker; the host finds the existing `restore.declared` row with the same `restoreId` and only deletes the marker.

Path B, declared from an owner device after an alarm:

1. The owner's phone shows `seq-regressed` (or another regression) and offers "This host was restored from a backup".
2. It posts `POST /api/audit/restore/declare` with the stored `seen` checkpoint.
3. The host verifies `seen` under its own key, appends `restore.declared` with `declaredBy: "device"`, then `restore.acknowledged` for the same device in the same transaction, raises the restore epoch, engages the host halt, and remints every epoch.

Acknowledgment:

1. An owner device that sees `C.restoreEpoch > W.restoreEpoch` loads `GET /api/audit/restore/current`. It shows the restore reason, the declaration time, the base `seq`, and the number of rows it saw that the restore removed (`W.seq - base.seq` when positive).
2. The owner types the confirmation. The device posts `POST /api/audit/restore/ack` with its `seen` checkpoint.
3. The host verifies `seen`, appends `restore.acknowledged` with `{ v: 1, restoreId, device: actorRef, lostHead?: seen.checkpoint, lostRows }`, and clears `restore-unacknowledged`. The lost head is now part of the new chain.
4. The host halt stays engaged until the owner releases it.

Restore path on every witness (step 6 of the comparison):

1. Fetch `GET /api/audit/restore/current` and proof pages from `base.seq`. Verify linkage from the base row to `C.headHash`. The rows must include `restore.declared` and, for acceptance, `restore.acknowledged` by an owner device.
2. If `W.seq <= base.seq` and the chain at `W.seq` matches `W.headHash` (verified by a proof from `W.seq` to `base.seq`), the device lost nothing. It re-baselines to `S` and shows a notice.
3. If the device saw rows beyond the base, it posts a `lost-head` witness request, shows a persistent notice with the number of lost rows, and re-baselines to `S`.
4. With no owner acknowledgment yet, a non-owner device raises `restore-unacknowledged` and an owner device prompts for acknowledgment. Neither re-baselines.

Nothing in this path is silent. An attacker with host access can declare a restore, but the host halts itself, holds permission reuse and autonomous release, and every witness keeps alarming until an owner device acknowledges on screen.

### Chain repair

If verification fails (`chain-corrupt`), the owner restores from a backup through the ceremony, or runs the host CLI command `audit repair --confirm` with services stopped:

1. The command copies every row to `audit_chain_archive_<restoreEpoch>`, created with the same columns.
2. It drops and recreates `audit_chain` and its triggers inside one transaction, which it runs directly on the database outside `checkedSql`.
3. It keeps `audit_meta.instance_id`, sets `audit_meta.restore_epoch` to `r + 1`, and writes a new genesis at `seq = 1` whose detail includes `previous: { instanceId, restoreEpoch: r, seq, headHash, reason: "chain-repair" }` and the current files as baseline.

At the next startup the host treats the repair as a declared restore: halt, remint, and `restore-unacknowledged`.

### Owner resolution of holds

`POST /api/audit/holds/resolve` appends `chain.resolved` with `{ v: 1, reasons, note? }` and clears the listed non-transient reasons. It cannot clear `restore-unacknowledged` or `authority-rollback`, which only the restore ceremony clears. It does not release halts that reconciliation reinstated.

## Integration points

| Caller | File | Change |
| --- | --- | --- |
| Permission delivery | `packages/host/src/permission-delivery.ts` | Commit 1 appends `permission.delivery.intent`; Commit 2 appends `receipt`, `refusal`, or `uncertain`. Both use the transaction the atomic permission delivery spec defines. Host-decided deliveries check `allows("permission-reuse")` before Commit 1. |
| Permission delegation | `packages/host/src/permission-delegation.ts` | Intent and applied rows around `state.sealed` writes; reconciliation at startup. |
| Fuse close | `packages/host/src/fuse/service.ts` | `close` appends `fuse.close` inside its existing `tryWrite` transaction. |
| Delivery publication | team delivery path that calls `assertReviewedDelivery` in `packages/host/src/delivery-review.ts` | `delivery.publish.intent` in an evidence write before the push or merge, `delivery.publish.result` after it. Automatic publication checks `allows("autonomous-release")`. Owner-started publication does not. |
| Halt | `packages/host/src/halt/service.ts`, `halt/record.ts` | Version 2 records, the engage and release protocol, a `HaltAudit` dependency, and `snapshot()` returning revisions and digests. |
| Server wiring | `packages/host/src/server.ts` | Construct `AuditChain` after `EvidenceStore`, pass it to `HaltService`, `FuseService`, the delegation service, and the permission pipeline; run `audit.reconcile()` before the services start; add the `audit` block to `/api/me` and the new routes. |
| Remote access | `packages/host/src/remote-access.ts` | Allowlist the new routes. |
| Clients | `packages/remote/src/audit-witness.ts`, `apps/mobile/src/api/witness.ts`, `apps/macos/Sources/InfiniteCore/AuditWitness.swift`, `packages/host/src/client.ts` | Witness store, comparison, alarms, and the restore screens. |

```ts
export interface HaltAudit {
  intent(transition: HaltTransitionDetail): { recorded: true; seq: number } | { recorded: false };
  applied(transition: HaltTransitionDetail): { recorded: true; seq: number } | { recorded: false };
  gate: AuditGate;
}
```

`HaltService` calls `intent` and `applied` synchronously inside its queue. They wrap `store.write` and catch `EvidenceError`, so a busy or unavailable store returns `{ recorded: false }` and never throws into an engage.

## Migration and compatibility

- First boot after upgrade: the module migration creates the tables. Reconciliation finds an empty chain and version 1 files without `chainRef` (rule K1), and writes genesis with the current files as baseline at revision 0. It then rewrites both files as version 2, still at revision 0, with `chainRef` pointing at the genesis row. The digests do not change, so no further row and no hold result.
- Downgrade to a host older than this release: the older host cannot parse version 2 sealed files. It treats `halt.sealed` as unreadable and halts every launch, and its permission agent stays unready because the epochs file is unreadable. This is the existing fail closed behavior. The release notes tell the operator to keep version 2 files and upgrade again, or to restore the version 1 files from the pre-upgrade backup.
- An older host that runs against an upgraded store ignores the `audit-chain` module and appends nothing. After upgrading again, the chain shows no gap, because the older host wrote no rows; halt changes made by the older host show up as files ahead of the chain (rule H5) and hold until the owner resolves them.
- Clients without witness support ignore the `audit` block. The host does not require a witness.
- `docs/security.md#L211` and `docs/security.md#L972-L975` change in the implementing pull request to describe the detection this design adds and its limits.

## Verification plan

All checks run on the enrolled cloud runner through `npm run check` or `python3 scripts/cloud-check.py -- COMMAND`. Swift checks are blocked until a macOS runner exists.

### Seeded simulator

`tests/audit-chain-sim.test.ts` follows the pattern of `tests/outcome-projector-sim.test.ts`. It prints its seed, reads `SIM_SEED` to replay one, and runs 500 seeds of 200 steps in `npm run check`.

The model uses a real `EvidenceStore` and real sealed files in a temporary state directory. It injects faults through writer seams: `HaltService` gains `writeRecord` and `writeEpochs` options like `PermissionDelegationService.writeState`, and `EvidenceStore` takes an `open` override that can fail. Three simulated witnesses use the shared verifier with in-memory storage, and a simulated anchor keeps history in memory.

Operations:

- Engage host or project, release host or project, idempotent engage.
- Permission delivery Commit 1 and Commit 2, a delegation grant or revoke, fuse close.
- Crash at each cut point: before E1 or R1, after E1 or R1, after E2 or R2, after E3 or R3, during E4 or R4.
- Restart the host. Make the store unavailable for a window, then available again.
- Witness refresh, anchor up or down.
- Take a snapshot of the state directory.
- Restore a snapshot in four ways: every file, SQLite only, `halt.sealed` only, `halt-epochs.sealed` only. Delete `halt.sealed` or `halt-epochs.sealed`.
- Declare and acknowledge a restore through path A or path B.

Invariants, checked after every step:

| ID | Invariant |
| --- | --- |
| I1 | After honest operations, `verifyFromGenesis` returns `ok` and the head equals the last append. |
| I2 | Every engage succeeds in every host state, including `chainUnavailable`, `held`, and `reconciling`, and the halt covers its scope afterward. |
| I3 | After any restore of every file to a snapshot older than the newest checkpoint some witness persisted, the host holds at startup or every such witness alarms at its next refresh. |
| I4 | After `halt.sealed` is restored or deleted, the effective halt set before any service starts contains every halt the chain records as active. |
| I5 | After `halt-epochs.sealed` is restored, no verdict bound to an epoch value from before the restore is applicable. |
| I6 | While the gate is held, the model counts zero permission reuse deliveries and zero autonomous release actions. |
| I7 | Every effective release has a `halt.release.intent` row with a lower `seq`, and either an `applied` row or a pending intent. |
| I8 | After a restore and an owner acknowledgment, every witness accepts the new restore epoch without an alarm, and each witness that saw rows beyond the base has its lost head in the chain. |
| I9 | A restore epoch increase without an owner acknowledgment leaves every witness in alarm or prompt. |
| I10 | Every served checkpoint verifies under the host key and equals the checkpoint recomputed from the chain and the files. |
| I11 | After a crash at any cut point and a restart with no file tampering, reconciliation reaches `consistent` without owner action. |
| I12 | Seq is contiguous from 1 in the stored chain after every step. |

Red mutants. The simulator must fail on each mutant within the 500 seeds, and a fixed scenario test exercises each one directly so the catch does not depend on a seed:

| Mutant | Change | Caught by |
| --- | --- | --- |
| M1 suffix rollback | The witness comparison accepts `C.seq < W.seq` | I3, scenario: snapshot, three engages, witness refresh, restore every file |
| M2 `halt.sealed` rollback | Reconciliation rule H6 adopts the file state without reinstatement | I4, scenario: engage, release, engage, restore `halt.sealed` to after the first release |
| M3 `halt-epochs.sealed` rollback | Reconciliation rule P4 accepts the lower revision without a remint | I5, scenario: verdict under epoch A, engage and release, restore epochs file to A |
| M4 skipped seq | `verifyFromGenesis` drops the `row.seq === expectedSeq` check | I12 and the third hash vector: a chain of rows 1 and 3 with valid hashes |
| M5 range seed | `verifyRange` starts with no expected previous hash | Fixture: a range whose first row names a wrong predecessor |
| M6 engage gated | Engage refuses when the intent append fails | I2 |
| M7 release unrecorded | Release writes files before its intent row | I7 |
| M8 silent ceremony | A witness accepts a higher restore epoch without an owner acknowledgment row | I9 |
| M9 hold leak | The permission pipeline ignores `allows("permission-reuse")` | I6 |
| M10 digest omits epochs | `haltEpochDigest` is left out of the signed checkpoint | I10 and I3 (epochs restore with the chain restored) |
| M11 crash misclassified | Rule H2 is removed, so a crash after E3 holds | I11 |

### Example tests

These cover behavior a simulator cannot reach:

- `tests/audit-me-route.test.ts`: `GET /api/me` carries `audit.signed` for each role, and the new routes enforce owner roles.
- `tests/audit-remote-allowlist.test.ts`: the relayed allowlist accepts the new routes and nothing wider.
- `tests/audit-anchor-command.test.ts`: a real child process anchor with a timeout, a refused overwrite, and an empty environment.
- Shared vector tests in `packages/remote` for the hash, the digests, and an Ed25519 checkpoint signature from a fixed seed.
- `apps/macos` Swift vector tests (blocked until a macOS runner exists).

## Cross-spec touchpoints

- Atomic permission delivery (`docs/superpowers/specs/2026-12-29-atomic-permission-delivery-design.md`): Commit 1 and Commit 2 call `appendInTx` with the actions `permission.delivery.intent`, `receipt`, `refusal`, `uncertain`, or `stale`. That spec types the call through a structural `AuditChainPort` with `actor: "host:permission-delivery" | "host:permission-headless"`, `objectId = decisionId`, and a secret-free detail `{ decisionId, requestId?, sessionId?, attempt?, channel, kind, choice?, rejectCode? }`. A wrapper `permissionAuditPort(chain)` maps that shape onto `AuditEntryInput`: the actor becomes `{ kind: "host", id: "permission-delivery" }` or `{ kind: "host", id: "permission-headless" }`, and `objectId` becomes `{ kind: "permission-decision", id: decisionId }`. The wrapper drops any caller `at`, because the chain stamps `createdAt` itself inside the transaction. `AuditAppend` satisfies the port's `{ seq, hash }` return. That spec owns the transaction; this spec owns the row format and the gate check `allows("permission-reuse")` before Commit 1 for host-decided answers.
- Captured authority generations (`docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`): both specs share one `halt-epochs.sealed` version 2 schema, and `haltEpochDigest` covers its generation fields. `AuthorityCoordinator` appends `authority.advanced` and `authority.rollback-detected` through its optional `appendAuditInTx(tx, entry)` hook, which is `AuditChain.appendInTx`. The gate maps the latch to `authority-rollback`, which clears only through the restore ceremony. Epoch remint on rollback (rule P4) advances every halt generation. A checkpoint version 2 can bind a digest of the authority ledger, as open question 1 describes for delegations.
- Trace conformance checks (`docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`): the conformance tracer can replay `audit_chain` rows for halt and permission delivery as observations, and the `perm.commit1` and `perm.commit2` steps carry the `audit` result of `appendInTx`. The action catalog is the shared vocabulary.
- Sprite cost containment (`docs/superpowers/specs/2026-12-29-sprite-cost-containment-design.md`): the owner's `retire-sprite` with `discardUncollectedWork: true` appends `sprite.retire.discard`, and clearing `sprites-idle-breaker.sealed` appends `sprite.idle-breaker.cleared`, each through the intent and applied pattern when the state lives in a sealed file.
- Push generations and CI signals (`docs/superpowers/specs/2026-12-29-push-generations-and-ci-signals-design.md`): the owner's CI streak reset appends `ci.signals.reset` inside the transaction that resets the streak.
- Remote v2 and device enrollment (Item 7b): pairing can carry the checkpoint public key so the first contact no longer trusts the host blindly.

## Limits

- First contact trusts the host. A client that pairs after a rollback adopts the rolled back state. Pairing through Item 7b removes this for new devices.
- Reinstalling the phone app or deleting the CLI witness file erases that witness's memory.
- Witnesses do not compare notes with each other, so a host that serves different chains to different devices is caught only by the anchor, and only when the anchor is configured and the host compares honestly.
- Entries written after the newest witnessed checkpoint can be lost without detection. The status endpoint shows how many.
- The host holds `vault.key` in memory. Anyone who reads it can sign checkpoints.

## Open questions

1. Should checkpoint version 1 also bind a digest of `permission-delegations/state.sealed`? A rolled back delegation file can restore a revoked delegation. Default: no in version 1; reconciliation already holds on a delegation file that is behind its chain rows, and checkpoint version 2 binds it together with the authority generations from the authority fencing spec.
2. Should the chain have a size cap with signed compaction? Default: no cap; measure growth for 30 days after release and decide from the measured rows per day.
3. Should `audit.witness.enforce` default to `true` when an anchor is configured? Default: no; an anchor outage would then hold delegated work, and the owner should choose that trade.
4. Should the restore ceremony accept acknowledgment from any owner device or require two? Default: any one owner device. Halt release works the same way today.
5. Should the phone block permission answers on a host in alarm instead of asking for an extra confirmation? Default: extra confirmation, so the owner can still answer a request that blocks a halt or an urgent fix.
