# Blackboard incremental reconciliation and centralized visibility

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b, post-#597). Companion research: docs/research/buzz-communication-stack.md.

## Intent

Blackboard entries store host receipts, owner directions, and agent claims inside `EvidenceStore` (`evidence/evidence.sqlite3`). Creation sequence numbers (`entries.seq`) never change, while `withdraw()` and `settleSupersedes()` mutate `entries.state` in place and `deleteRun()` removes rows without leaving a sync boundary. Paired clients work around those invisible updates with periodic 50 to 100 row tail polling or full-history sweeps. Search Mode visibility predicates are repeated across `packages/host/src/evidence/entry-reads.ts` and `packages/host/src/evidence/blackboard.ts` and omitted on owner API reads and `FeedProjector`. Same-attempt `supersedes` fails until the 1,000 ms ingest tick writes the target row to SQLite. Mission-level Blackboard reads remain unbuilt despite `entries.mission_id` and `entries_by_mission` already existing in the schema.

This specification defines five cohesive parts that close those gaps on `origin/main` (`0ac5a92b`) without breaking existing `PRODUCT.md` invariants, running detached session workers, or `launchSeq` semantics:

1. A transactional `entry_changes` journal (schema v3; `BLACKBOARD_READ_VERSION` stays `2`) written inside the same `BEGIN IMMEDIATE` transaction across every Blackboard write site.
2. Owner and paired-client policy-fenced incremental sync (`POST /api/teams/:id/entries/sync`) and explicit ID revalidation (`POST /api/teams/:id/entries/current`), adapted from Block Buzz `NIP-AR` HTTP incremental sync ([`crates/buzz-relay/src/api/artifact_sync.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-relay/src/api/artifact_sync.rs), [`docs/nips/NIP-AR.md`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/nips/NIP-AR.md)).
3. A single centralized Search Mode visibility module (`packages/host/src/evidence/entry-visibility.ts`), modeled on Buzz's centralized read-privacy classification ([`crates/buzz-core/src/kind.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-core/src/kind.rs)), consulted by every read, count, lookup, supersession, projection, and sync path.
4. Same-attempt pending `supersedes` target reconstruction in detached workers with atomic host-ingest revalidation and explicit unresolved-dependency handling at the 400-entry run cap, while keeping fail-closed `readEntryRun()` in detached workers.
5. A read-only mission-level Blackboard projection over existing `scope='run'` rows indexed by `mission_id`, gated on verified subteam linkage, per-run Search Mode filters, repository enrollment, Slack workspace audience, and directional `ProjectContext` relationships.

## Current state on origin/main (0ac5a92b, post-#597)

Static inspection of `0ac5a92b` establishes these exact baselines:

- **Storage layout (`packages/host/src/evidence/blackboard.ts`)**: `Blackboard` registers module `"blackboard"` with `BLACKBOARD_VERSION = 2` and `BLACKBOARD_READ_VERSION = 2` in `EvidenceStore` (`packages/host/src/evidence/store.ts`). Table `entries` stores immutable `seq INTEGER PRIMARY KEY AUTOINCREMENT`, `entry_id TEXT NOT NULL UNIQUE`, `scope`, `run_id`, `mission_id`, `revision`, `at`, `kind`, `author`, `authority`, `author_member_id`, `task_key` (HMAC blind index via `EvidenceDb.index("task", taskId)`), `state`, `body_bytes`, `supersedes`, `encrypted_head`, and `encrypted_body`. Table `member_scopes` stores per-member launch metrics, `launch_seq`, `read_seq`, and `encrypted_scope`. Indexes are `entries_by_run (run_id, seq)`, `entries_by_task (run_id, task_key, seq)`, `entries_by_mission (mission_id, seq) WHERE mission_id IS NOT NULL`, `entries_by_supersedes (supersedes) WHERE supersedes IS NOT NULL`, `entries_member_kinds (run_id) WHERE kind IN (...)`, and `entries_active_by_run (run_id, seq) WHERE scope='run' AND state='active' AND kind IN (ADDRESSED_KIND_SQL)`.
- **PR `#597` findings routing and launch context (`0ac5a92b`)**:
  - `packages/host/src/evidence/entry-reads.ts` defines `sharedFinding(head)` (`kind === "finding" && taskId === undefined && paths.length === 0`) and routes `contract`, `blocker`, and `finding` entries in `addressedTo()` by `taskId`, `dependsOn`, overlapping `paths`, or unaddressed run scope. Scouts with assigned paths receive overlapping findings, contracts, and blockers; scouts without paths receive file-targeted contracts and blockers. `addressedHeads()` places targeted findings before shared findings. `entryDigest()` counts all addressed heads (including shared findings) in `counts`, omits shared findings from launch `heads`, and sets `more: true` when shared findings exist. `listForMember()` accepts `{ shared: true }` (enforced in `packages/host/src/evidence/member-entry.ts`) to page current shared findings from other members using `entries_active_by_run`.
  - `packages/host/src/team-launch-context.ts` runs `writeLaunchContext()` for non-Sprite `implementer` and `scout` members when `context.entries` has `"heads"` (board ready). It calls `resolveTaskFindings()` (`packages/host/src/outcome-findings.ts`) and falls back to `matchingReadMembers()` (`packages/host/src/team-read-pool.ts`) if any citation is unresolved or matches no local scout. When splitting saves at least 512 bytes, it writes omitted `memberReports`, older `tasks[].summary`, and non-cited `discovery.tasks` to `.git/infinite-team-context-reports.json` (or `reports-<memberId>` for shared read workspaces) and keeps the full file when `entries.state === "unavailable"`.
- **In-place mutations without change tracking (`blackboard.ts`)**:
  - `insert()` (`blackboard.ts:511-537`) runs `INSERT ... ON CONFLICT(entry_id) DO NOTHING` and ignores `changes`.
  - `insertMember()` (`blackboard.ts:329-356`) checks `inserted.changes === 1` and calls `settleSupersedes()`.
  - `withdraw()` (`blackboard.ts:312-327`) updates `entries.state = 'withdrawn'` in place without advancing `seq`.
  - `settleSupersedes()` (`blackboard.ts:633-688`) runs up to four `UPDATE entries SET state='superseded'` statements covering forward explicit `supersedes`, out-of-order reverse explicit `supersedes`, forward multi-row `handoff` supersession, and out-of-order reverse `handoff` self-supersession, all without advancing `seq`.
  - `deleteRun()` (`blackboard.ts:565-567`) deletes `entries` and `member_scopes` for `run_id` and leaves no journal tombstone.
- **Workarounds across paired clients**:
  - `packages/host/src/team-watch-board.ts` (`syncBoardEntryCache`, lines 412 to 461) polls `GET /api/teams/:id/entries?limit=100&since=...` and every 5 ticks (`BOARD_REVALIDATE_EVERY_TICKS = 5`) re-fetches the last 100 cached entries (`BOARD_TAIL_REVALIDATE_ENTRIES = 100`).
  - `packages/host/src/mission-watch.ts` (lines 685 to 715) re-fetches the last 50 cached entries (`REFRESH_WINDOW_ENTRIES = 50`) on every poll tick after initial sync.
  - `packages/host/src/swarm-cli.ts` (`readBoard`, lines 102 to 120) calls `syncBoardEntryCache` and adds an extra `GET /api/teams/:id/entries/:entryId` every 5 ticks whenever the displayed entry sits behind the 100-entry tail.
  - `apps/mobile/src/features/teams/TeamEvidenceSection.tsx` (lines 140 to 200) and `apps/mobile/src/features/swarm/board-model.ts` run a separate 30 s full-history revalidation sweep from `since = 0`.
  - Any withdrawal or supersession outside CLI tail windows remains stale in the client cache.
- **Scattered and missing visibility checks**:
  - `privateSearchAuthors(run)` and `searchAuthorVisible()` live in `packages/host/src/team-search-visibility.ts`.
  - `privateEntryFilter()` in `entry-reads.ts:31-42` runs separately inside `addressedHeads`, `listForMember`, `getForMember`, and `supersedeTarget`. It allows a private contestant to read its own non-`report` entries when `author.revision !== undefined`.
  - `settleSupersedes()` in `blackboard.ts:635-640` builds its own SQL clause for private vs visible posters.
  - `Blackboard.list()`, `Blackboard.get()`, `Blackboard.activeEntryIds()`, `server.ts` `/api/teams/:id/entries*`, and `packages/host/src/feed-projector.ts` (`FeedProjector.sync`) perform no Search Mode visibility filtering.
- **Pending `supersedes` and detached worker reads**:
  - `packages/host/src/team-entry-route.ts` stores only `{ entry: { entryId, state: "pending" } }` in its in-memory `accepted` map. `packages/host/src/sprites/worker-recording.ts:109-113` restores only `entries.posts.set(requestId, entry.body)` from the session journal. Consequently, superseding a post made in the same attempt fails with `404 entry-not-found` until the host's 1,000 ms `EntryIngestQueue` tick (`packages/host/src/team-entry-ingest.ts`) writes the target into SQLite.
  - On every read or supersede check, `team-entry-route.ts` calls `options.readRun()`, wired in `packages/host/src/worker.ts:309` to `readEntryRun(stateDir, key, session.team, session.id)` (`team-search-visibility.ts:62-73`), which reads and decrypts `teams/<runId>.sealed` and verifies `run.id`, `run.revision`, unique `memberId`, `member.runId`, `member.revision`, `member.sessionId`, `member.role`, and `member.taskId` fail-closed.
- **Mission projection absence**:
  - `packages/host/src/mission-read-routes.ts` serves `/api/missions`, `/api/missions/:id`, and `/api/missions/:id/progress` only. No `/api/missions/:id/entries*` route exists.
  - Cross-project context rules live in `packages/host/src/project-context.ts` (`ProjectContexts`, which binds saved links to canonical `root`, `companyGeneration`, `projectGeneration`, repository identity, and Slack `organizationScope`), `packages/host/src/repo-enrollment.ts` (`RepoEnrollmentService`), and `packages/host/src/intake-audience.ts` (`createIntakeAudienceGuard`).

## Goals and invariants

1. **Preserve immutable creation `seq`**: `entries.seq` never changes after insert. `launchMark(runId)`, `member_scopes.launch_seq`, `entryDigest()`, and `direction` filtering (`head.seq > scope.launchSeq`) keep exact `0ac5a92b` behavior.
2. **Preserve zero-disruption detached worker compatibility**: Schema migration bumps `BLACKBOARD_VERSION` from `2` to `3` and keeps `BLACKBOARD_READ_VERSION = 2`. Already-running detached session workers continue reading `entries` and `member_scopes` without failing closed on version mismatch.
3. **Preserve `EvidenceStore` privacy and single-writer boundaries**: Plaintext columns in new tables store only opaque UUIDs, closed enum tokens, monotonic integers, and ISO-8601 UTC timestamps. Never write summaries, bodies, task IDs, paths, or secret material in plaintext. Keep `EvidenceStore` single-writer inside the host process (`BEGIN IMMEDIATE`, `synchronous=FULL`).
4. **Preserve `PRODUCT.md` honesty and context boundaries**: Entries remain typed evidence (`receipt`, `claim`, `direction`). Mission projections remain read-only; no agent chat or coordinator mission-entry write path is added. Cross-project surfacing never infers sharing from parent folders, Linear mappings, or project groups without an explicit, currently verified owner `ProjectContext` link and current repository enrollment.
5. **Keep member reads off `entry_changes`**: Detached worker tools (`entry_list`, `entry_get`) continue reading `entries` directly so hidden Search Mode contestants' supersessions never create sequence gaps or timing signals for other members.
6. **Keep fail-closed `readEntryRun()` in detached workers**: Do not introduce a `.sealed` authorization cache in this design.

## Architecture overview

```mermaid
flowchart TD
  W["Detached worker (team-entry-route.ts)"] -->|"journal team-entry + pending target map"| J["Session journal (sealed)"]
  W -->|"read-only EvidenceReader (readVersion=2)"| E["entries + member_scopes"]
  W -->|"fail-closed readEntryRun()"| S["teams/<runId>.sealed"]
  H["Host ingest & mirror (Blackboard)"] -->|"single BEGIN IMMEDIATE tx"| E
  H -->|"atomic change rows (changes === 1)"| C["entry_changes + sync_meta"]
  V["Centralized visibility (entry-visibility.ts)"] -->|"sqlFilter + rowVisible + visibilityGeneration"| H
  V -->|"same helper"| W
  V -->|"same helper"| SYNC["Owner/paired-client sync & current API"]
  S -->|"privateSearchAuthors(run)"| V
  PC["ProjectContexts + RepoEnrollment + IntakeAudience"] -->|"enrollment & link gate"| MP["Read-only mission projection"]
  E --> SYNC
  C --> SYNC
  E --> MP
  C --> MP
  V --> MP
```

---

## Part 1: Transactional `entry_changes` journal and schema v3

### Schema DDL

`Blackboard` bumps `BLACKBOARD_VERSION` from `2` to `3` and keeps `BLACKBOARD_READ_VERSION = 2`. `SCHEMA_V3` adds four tables and indexes inside `packages/host/src/evidence/blackboard.ts`:

```sql
CREATE TABLE entry_changes (
  change_seq  INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL,
  mission_id  TEXT,
  entry_id    TEXT,
  op          TEXT NOT NULL CHECK (op IN ('insert', 'withdraw', 'supersede', 'run-deleted')),
  at          TEXT NOT NULL
);

CREATE INDEX entry_changes_by_run
  ON entry_changes (run_id, change_seq);

CREATE INDEX entry_changes_by_mission
  ON entry_changes (mission_id, change_seq)
  WHERE mission_id IS NOT NULL;

CREATE INDEX entry_changes_by_entry
  ON entry_changes (run_id, entry_id, change_seq)
  WHERE entry_id IS NOT NULL;

CREATE TABLE blackboard_sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE entry_dropped_targets (
  run_id    TEXT NOT NULL,
  entry_id  TEXT NOT NULL,
  reason    TEXT NOT NULL CHECK (reason IN ('cap-400', 'host-refused')),
  at        TEXT NOT NULL,
  PRIMARY KEY (run_id, entry_id)
);

CREATE TABLE entry_unresolved_supersedes (
  run_id          TEXT NOT NULL,
  entry_id        TEXT NOT NULL,
  target_entry_id TEXT NOT NULL,
  reason          TEXT NOT NULL CHECK (reason IN ('target-dropped-at-cap', 'target-host-refused')),
  at              TEXT NOT NULL,
  PRIMARY KEY (run_id, entry_id, target_entry_id)
);
```

Column privacy and sizing properties:

- Every column holds an opaque UUID (`run_id`, `mission_id`, `entry_id`, `target_entry_id`), a closed enum (`op`, `reason`), an integer (`change_seq`), or an ISO-8601 UTC timestamp (`at`). No member text, path, task ID, or author member ID enters these tables.
- `blackboard_sync_meta` holds two keys:
  - `'journal_epoch'`: UUID generated once during v3 migration. Rotates only if the database is recreated or rebuilt.
  - `'journal_floor_seq'`: decimal non-negative integer string (initially `'0'`). Tracks the highest pruned `change_seq`.
- `entry_dropped_targets` is bounded per run at `MAX_DROPPED_TARGET_RECORDS = 512` rows per `run_id`. Once a run holds 512 dropped target rows, `Blackboard.ingest()` stops inserting additional rows into `entry_dropped_targets`. Because `MEMBER_COUNT_SQL >= 400` already rejects new member inserts at that point, any post whose `supersedes` target is absent from `entries` when the dropped-target cap is full increments `counts.unresolvedSupersedes`. `deleteRun()` removes every row for `run_id` from both `entry_dropped_targets` and `entry_unresolved_supersedes`.

### Migration and backfill from v2

Inside `storageModule().migrate(tx, from)` (which `EvidenceStore.register()` executes inside one `BEGIN IMMEDIATE` transaction alongside `schema_modules` update):

1. When `from < 3`, execute `SCHEMA_V3`.
2. Insert initial metadata rows:
   ```sql
   INSERT INTO blackboard_sync_meta (key, value) VALUES ('journal_epoch', ?);
   INSERT INTO blackboard_sync_meta (key, value) VALUES ('journal_floor_seq', '0');
   ```
3. Backfill one `entry_changes` row per existing `entries` row in exact `entries.seq` order:
   ```sql
   INSERT INTO entry_changes (run_id, mission_id, entry_id, op, at)
   SELECT
     run_id,
     mission_id,
     entry_id,
     CASE state
       WHEN 'withdrawn' THEN 'withdraw'
       WHEN 'superseded' THEN 'supersede'
       ELSE 'insert'
     END,
     at
   FROM entries
   ORDER BY seq ASC;
   ```
4. Commit atomically with `schema_modules (version = 3, read_version = 2)`. If any statement fails or the host crashes before commit, SQLite rolls back the transaction and leaves the v2 schema untouched.

### Transactional journaling across all five write sites

Every write site uses one helper inside the active `EvidenceTx`:

```ts
function recordEntryChange(
  tx: EvidenceTx,
  change: {
    runId: string;
    missionId: string | null;
    entryId: string | null;
    op: "insert" | "withdraw" | "supersede" | "run-deleted";
    at: string;
  },
): number {
  const result = tx.run(
    "INSERT INTO entry_changes (run_id, mission_id, entry_id, op, at) VALUES (?, ?, ?, ?, ?)",
    change.runId,
    change.missionId,
    change.entryId,
    change.op,
    change.at,
  );
  return result.lastInsertRowid;
}
```

`at` is always the host's write timestamp (`new Date(this.now()).toISOString()`), computed once per transaction. `change_seq` is the authoritative total order.

1. **Host entry insert (`Blackboard.insert(tx, item, nowIso)`)**:
   - Capture `const inserted = tx.run("INSERT INTO entries (...) VALUES (...) ON CONFLICT(entry_id) DO NOTHING", ...)`.
   - Call `recordEntryChange(tx, { runId: entry.runId, missionId: entry.missionId ?? null, entryId: item.id, op: "insert", at: nowIso })` **only when `inserted.changes === 1`**.
   - Re-mirroring an existing host entry hits `ON CONFLICT(entry_id) DO NOTHING` (`inserted.changes === 0`) and writes zero `entry_changes` rows.
2. **Member entry insert (`Blackboard.insertMember(tx, run, member, record, entry, nowIso)`)**:
   - Capture `const inserted = tx.run("INSERT INTO entries (...) VALUES (...) ON CONFLICT(entry_id) DO NOTHING", ...)`.
   - **Only when `inserted.changes === 1`**:
     1. Call `recordEntryChange(tx, { runId: run.id, missionId: run.missionId ?? null, entryId: id, op: "insert", at: nowIso })`.
     2. Call `settleSupersedes(tx, run, member, id, nowIso)` inside the same transaction.
   - Duplicate replay of an existing `entry_id` skips insertion (`changes === 0`) and writes zero `entry_changes` rows.
3. **Owner withdrawal (`Blackboard.withdraw(runId, entryId)`)**:
   - Inside `this.store.tryWrite(tx => ...)`:
     1. Query `SELECT state, mission_id FROM entries WHERE run_id=? AND entry_id=?`.
     2. Return `undefined` if no row exists.
     3. Return `"unchanged"` if `row.state === "withdrawn"` (writes zero `entry_changes` rows).
     4. Execute `const updated = tx.run("UPDATE entries SET state='withdrawn' WHERE run_id=? AND entry_id=? AND state!='withdrawn'", runId, entryId)`.
     5. **Only when `updated.changes === 1`**, call `recordEntryChange(tx, { runId, missionId: row.mission_id, entryId, op: "withdraw", at: nowIso })` and set `outcome.value = "withdrawn"`.
   - Withdrawing a `'superseded'` row transitions `state` to `'withdrawn'` (`updated.changes === 1`) and appends one `'withdraw'` journal row.
4. **Supersession settlement (`settleSupersedes(tx, run, member, id, nowIso)`)**:
   - Build `policy = buildEntryVisibility(run, { kind: "settle-supersedes", posterMemberId: member.memberId, posterRevision: member.revision })` (Part 3).
   - Define helper `markSuperseded(tx, runId, rows, nowIso)`:
     - Takes candidate rows `{ entry_id: string; mission_id: string | null }[]` already ordered by `seq ASC`.
     - For each row, executes `const updated = tx.run("UPDATE entries SET state='superseded' WHERE run_id=? AND entry_id=? AND state='active'", runId, row.entry_id)`.
     - **Only when `updated.changes === 1`**, calls `recordEntryChange(tx, { runId, missionId: row.mission_id, entryId: row.entry_id, op: "supersede", at: nowIso })`.
   - Run the four supersession steps in deterministic order inside the same transaction:
     1. **Forward explicit `supersedes`**: When `row.supersedes !== null`, select matching active row (`SELECT entry_id, mission_id FROM entries WHERE run_id=? AND entry_id=? AND state='active' AND author='member' AND kind=? AND (author_member_id=? OR (task_key IS NOT NULL AND task_key=?)) ${filter.sql} ORDER BY seq ASC`) and pass to `markSuperseded()`.
     2. **Reverse (out-of-order) explicit self-supersession**: Select `id` if it is still `'active'` and an existing row `X` in `entries` satisfies `X.run_id=? AND X.supersedes=entries.entry_id AND X.kind=entries.kind AND (X.author_member_id=entries.author_member_id OR (entries.task_key IS NOT NULL AND X.task_key=entries.task_key)) ${reverseFilter.sql}` and pass to `markSuperseded()`.
     3. **Forward multi-row `handoff` supersession**: When `row.kind === "handoff" && row.task_key !== null`, select all matching active older handoffs (`SELECT entry_id, mission_id FROM entries WHERE run_id=? AND kind='handoff' AND task_key=? AND state='active' AND (at < ? OR (at = ? AND entry_id < ?)) ${filter.sql} ORDER BY seq ASC`) and pass to `markSuperseded()`. Each superseded handoff receives its own distinct, strictly increasing `change_seq`.
     4. **Reverse (out-of-order) `handoff` self-supersession**: When `row.kind === "handoff" && row.task_key !== null`, select `id` if it is still `'active'` and a newer matching handoff `L` exists (`L.at > entries.at OR (L.at = entries.at AND L.entry_id > entries.entry_id)`) under `newerFilter.sql`, and pass to `markSuperseded()`.
   - When out-of-order self-supersession fires (step 2 or step 4), `id` gets `'insert'` at `change_seq = k` and `'supersede'` at `change_seq = k + 1` inside the same transaction. No reader ever observes `id` without its settled state.
5. **Run deletion (`storageModule().deleteRun(tx, runId)`)**:
   - Before deleting rows, read `missionId`:
     ```sql
     SELECT mission_id FROM entries WHERE run_id=? AND mission_id IS NOT NULL LIMIT 1
     ```
     Fall back to `SELECT mission_id FROM member_scopes WHERE run_id=? AND mission_id IS NOT NULL LIMIT 1` if no entry carries `mission_id`.
   - Delete live rows and prior per-entry change rows for `runId`:
     ```sql
     DELETE FROM entries WHERE run_id=?;
     DELETE FROM member_scopes WHERE run_id=?;
     DELETE FROM entry_dropped_targets WHERE run_id=?;
     DELETE FROM entry_unresolved_supersedes WHERE run_id=?;
     DELETE FROM entry_changes WHERE run_id=?;
     ```
   - Append one terminal tombstone row:
     `recordEntryChange(tx, { runId, missionId, entryId: null, op: "run-deleted", at: nowIso })`.
   - Clear in-memory maps (`this.known.delete(runId)`, `this.failedAt.delete(runId)`, `this.unreadAt.delete(runId)`).
   - **Critical sweep contract**: `storageModule().runIds(db)` MUST continue querying `SELECT run_id FROM entries UNION SELECT run_id FROM member_scopes` only. It MUST NOT include `entry_changes` tombstones, otherwise `EvidenceStore.sweep()` would delete tombstoned runs repeatedly on every hourly pass.

### Tombstone retention and `journal_floor_seq`

`Blackboard.pruneTombstones(maxAgeMs = 30 * 24 * 60 * 60 * 1000)` runs during the host's hourly evidence maintenance sweep (after `evidence.sweep()`):

1. Inside one `this.store.tryWrite(tx => ...)` transaction, compute `cutoffIso = new Date(this.now() - maxAgeMs).toISOString()`.
2. Query `SELECT MAX(change_seq) AS max_seq FROM entry_changes WHERE op='run-deleted' AND at < ?`.
3. If `max_seq` is non-null:
   - Delete expired tombstones: `DELETE FROM entry_changes WHERE op='run-deleted' AND change_seq <= ? AND at < ?`.
   - Advance `journal_floor_seq`:
     ```sql
     UPDATE blackboard_sync_meta
     SET value = CAST(MAX(CAST(value AS INTEGER), ?) AS TEXT)
     WHERE key = 'journal_floor_seq'
     ```
4. Deleting a single run does NOT advance the global `journal_floor_seq`, so clients syncing unrelated runs never suffer spurious `retention-gap` resyncs. Only pruning expired tombstones (or an explicit journal compaction) advances `journal_floor_seq`.

`storageModule().counts(db)` keeps all six existing keys (`entries`, `scopes`, `memberEntries`, `refused`, `dropped`, `invalid`) and adds `changes`, `tombstones`, and `unresolvedSupersedes`.

---

## Part 2: Owner and paired-client policy-fenced incremental sync (`NIP-AR` HTTP pattern)

### Key derivation and signed continuation tokens

Add `"sync-token"` to `EvidenceKeyPurpose` in `packages/host/src/evidence/crypto.ts`:

```ts
export type EvidenceKeyPurpose = "row-encryption" | "blind-index" | "event-key" | "sync-token";
```

`Blackboard` derives a 32-byte HMAC key via `deriveEvidenceKey(vaultKey, "sync-token")` (exposed through an `EvidenceStore` helper `signToken(domain, payload)` / `verifyToken(domain, token)` so raw key material stays encapsulated inside `EvidenceStore` and is zeroed on `close()`). Because the key derives from `vaultKey`, committed checkpoints survive host restarts without forcing unnecessary resyncs when `journal_epoch`, policy, and visibility are unchanged.

Token encoding matches `buzz-relay/src/api/artifact_sync.rs:88-126`:

- Canonical JSON bytes of the token payload encoded as URL-safe base64 without padding, followed by `.`, followed by URL-safe base64 without padding of `HMAC-SHA256(syncTokenKey, "infinite:blackboard:sync:v1\0" || payloadBytes)`.
- Reject tokens longer than `16_384` bytes before base64 decoding. Verify HMAC with `crypto.timingSafeEqual`.

```ts
export type SyncResyncReason =
  | "initial"
  | "policy-changed"
  | "visibility-changed"
  | "retention-gap"
  | "run-deleted"
  | "invalid-cursor";

export type EntrySyncFilter = {
  kinds?: EntryKind[];                           // 1 to 8 unique known EntryKind values
  taskId?: string;                               // /^[a-z][a-z0-9-]{0,39}$/
  states?: ("active" | "superseded" | "withdrawn")[]; // 1 to 3 unique values; omitted means all states
  includePrivateSearch?: boolean;                // owner role only; default false
};

export type RunSyncTokenPayload = {
  v: 1;
  scope: "run";
  kind: "cursor" | "checkpoint";
  phase: "initial" | "delta";
  runId: string;
  journalEpoch: string;
  viewerDeviceId: string;
  viewerRole: "owner" | "controller" | "viewer";
  filterDigest: string;          // lowercase hex SHA-256 of canonicalJson(normalizedFilter)
  policyDigest: string;          // lowercase hex SHA-256 of canonicalJson({ viewerRole, includePrivateSearch, accessVersion: 1 })
  visibilityGeneration: string;  // from buildEntryVisibility(run, viewer).visibilityGeneration
  snapshotHeadChangeSeq: number; // fixed upper change_seq of this pass (or committed watermark on checkpoint)
  snapshotHeadEntrySeq: number;  // fixed upper entries.seq for phase="initial" (0 on phase="delta" / checkpoint)
  scannedChangeSeq: number;      // progress in entry_changes (equals snapshotHeadChangeSeq on checkpoint)
  scannedEntrySeq: number;       // progress in entries during phase="initial" (0 on phase="delta" / checkpoint)
  issuedAtMs: number;
};
```

Token lifetimes and bounds:

- `CHECKPOINT_TTL_MS = 30 * 24 * 60 * 60 * 1000` (30 days; matches tombstone retention).
- `CURSOR_TTL_MS = 10 * 60 * 1000` (10 minutes for an in-progress multi-page pass).
- `SYNC_DEFAULT_LIMIT = 50`, `SYNC_MAX_LIMIT = 100`.
- `SYNC_SCAN_ROWS = 256` raw SQLite rows per HTTP request (bounds work per request and guarantees progress through empty filtered pages).
- `SYNC_RESPONSE_BYTES = 512 * 1024` (512 KiB; fits cleanly inside `remote-access.ts` `MAX_RESPONSE_BYTES` with headroom for remote encryption framing).
- `CURRENT_MAX_IDS = 100` unique UUIDs per explicit ID revalidation request.

### HTTP routes and wire contracts

All existing routes (`GET /api/teams/:id/entries`, `GET /api/teams/:id/entries/:entryId`, `POST /api/teams/:id/entries/:entryId/withdraw`) remain available for CLI one-shot reads and backward compatibility. Two additive routes serve single-run incremental sync and ID revalidation:

#### 1. `POST /api/teams/:id/entries/sync`

Request schema (Zod `.strict()`):

```ts
export const entrySyncRequestSchema = z.object({
  filter: z.object({
    kinds: z.array(z.enum(ENTRY_KINDS)).min(1).max(8)
      .refine(kinds => new Set(kinds).size === kinds.length).optional(),
    taskId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional(),
    states: z.array(z.enum(["active", "superseded", "withdrawn"])).min(1).max(3)
      .refine(states => new Set(states).size === states.length).optional(),
    includePrivateSearch: z.boolean().optional(),
  }).strict().optional(),
  checkpoint: z.string().min(1).max(16_384).optional(),
  cursor: z.string().min(1).max(16_384).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict().refine(req => !(req.checkpoint !== undefined && req.cursor !== undefined), {
  message: "Supply either checkpoint or cursor, not both.",
});
```

Response (`200 OK`):

```ts
export type EntrySyncChange =
  | { type: "upsert"; entryId: string; changeSeq: number; head: EntryHead }
  | { type: "remove"; entryId: string; changeSeq: number };

export type EntrySyncResponse = {
  version: 1;
  runId: string;
  headChangeSeq: number;
  visibilityGeneration: string;
  resync: { required: false } | { required: true; reason: SyncResyncReason };
  changes: EntrySyncChange[];
  more: boolean;
  nextCursor: string | null;
  checkpoint: string | null;
};
```

Invariants on `nextCursor`, `checkpoint`, and `more`:

- When `resync.required === true` and `resync.reason !== "initial"`: `changes` is `[]`, `more` is `false`, `nextCursor` is `null`, and `checkpoint` is `null`.
- When `more === true` (in-progress page, including `"initial"` page 1): `nextCursor` is a non-null signed token with `kind: "cursor"` and `checkpoint` is `null`.
- When `more === false` and the pass succeeded (`resync.required === false` or `resync.reason === "initial"`): `nextCursor` is `null` and `checkpoint` is a non-null signed token with `kind: "checkpoint"`.
- A client MUST save `checkpoint` only after applying every page of the pass and completing any required `current` revalidation. A failed HTTP call preserves the previous `checkpoint`.

#### 2. `POST /api/teams/:id/entries/current`

Request schema (Zod `.strict()`):

```ts
export const entryCurrentRequestSchema = z.object({
  filter: entrySyncRequestSchema.shape.filter,
  entryIds: z.array(z.uuid()).min(1).max(100)
    .refine(ids => new Set(ids).size === ids.length, "Use each entryId once"),
}).strict();
```

Response (`200 OK`):

```ts
export type EntryCurrentItem =
  | { type: "upsert"; entryId: string; head: EntryHead }
  | { type: "remove"; entryId: string };

export type EntryCurrentResponse = {
  version: 1;
  runId: string;
  headChangeSeq: number;
  visibilityGeneration: string;
  results: EntryCurrentItem[]; // Exact 1-to-1 match in request order
};
```

Authorization and error statuses for both endpoints:

- `401`: missing or invalid paired device key.
- `403`: `filter.includePrivateSearch === true` when `res.locals.role !== "owner"`, or remote endpoint denied.
- `400 sync-invalid`: schema violation, duplicate `entryIds`, empty `entryIds`, > 100 `entryIds`, or supplying both `checkpoint` and `cursor`.
- `404 team-not-found`: `runId` does not exist on the host (`!teams.hasRecordFile(runId)`) AND the caller did not supply a valid host-signed token bound to `(runId, viewerDeviceId)`. This prevents probing deleted or unknown run UUIDs.
- `413 sync-limit`: a single serialized entry head or a `current` batch response exceeds `SYNC_RESPONSE_BYTES`. The server never silently truncates a `current` batch; the client splits `entryIds` into smaller batches.
- `503 evidence-unavailable`: `EvidenceStore` or `"blackboard"` module unavailable. Does not advance client progress.

### Server evaluation order and `resync` decision table

Every `POST /api/teams/:id/entries/sync` call executes in this exact order:

1. **Auth and schema check**: Authenticate device (`deviceId = res.locals.deviceId`, `role = res.locals.role`). Parse body with `entrySyncRequestSchema`. If `filter?.includePrivateSearch === true && role !== "owner"`, return `403`.
2. **Decode supplied token (if any)**:
   - If `cursor` or `checkpoint` is provided, verify HMAC and parse `RunSyncTokenPayload`.
   - If verification fails, `token.v !== 1`, `token.scope !== "run"`, `token.runId !== runId`, `token.viewerDeviceId !== deviceId`, or `token.kind` disagrees with the field name (`cursor` vs `checkpoint`):
     - If `!teams.hasRecordFile(runId)`, return `404 team-not-found`.
     - Otherwise return `200` with `resync: { required: true, reason: "invalid-cursor" }`.
3. **Check run existence (`run-deleted`)**:
   - Load live `TeamRun` via `teams.readRunForEntries(runId)` (reads in-memory `records.get(runId)?.run` or `sealedRun(runId)`, and rejects `run.replay === true`).
   - If the run does not exist (`!run` or `!teams.hasRecordFile(runId)`):
     - If the caller supplied a **valid host-signed token for `(runId, deviceId)`**, return `200` with `resync: { required: true, reason: "run-deleted" }`, `headChangeSeq: 0`, `visibilityGeneration: ""`, `changes: []`, `more: false`, `nextCursor: null`, `checkpoint: null`.
     - Otherwise return `404 team-not-found`.
4. **Compute current policy and visibility stamps**:
   - Normalize `filter` (sort `kinds` and `states`, default `includePrivateSearch = false`) and compute `filterDigest`.
   - Compute `policyDigest = sha256(canonicalJson({ viewerRole: role, includePrivateSearch, accessVersion: 1 }))`.
   - Build `visibility = buildEntryVisibility(run, { kind: "paired-client", role, includePrivateSearch })` and read `visibilityGeneration = visibility.visibilityGeneration`.
5. **Validate token fences inside one `EvidenceStore.read(db => ...)` snapshot**:
   - Read `journalEpoch`, `journalFloorSeq`, `runHeadChangeSeq = COALESCE(MAX(change_seq), 0) FROM entry_changes WHERE run_id=?`, and `runHeadEntrySeq = COALESCE(MAX(seq), 0) FROM entries WHERE run_id=?`.
   - Check in exact precedence order when a token was supplied:
     1. If `token.filterDigest !== filterDigest`, return `resync: "invalid-cursor"` (the client paired a token with a different query filter).
     2. If `token.policyDigest !== policyDigest || token.viewerRole !== role`, return `resync: "policy-changed"`.
     3. If `token.visibilityGeneration !== visibilityGeneration`, return `resync: "visibility-changed"`.
     4. If `token.journalEpoch !== journalEpoch`, return `resync: "retention-gap"`.
     5. If `token.kind === "cursor" && nowMs - token.issuedAtMs > CURSOR_TTL_MS` or `token.kind === "checkpoint" && nowMs - token.issuedAtMs > CHECKPOINT_TTL_MS`, return `resync: "retention-gap"`.
     6. If `token.scannedChangeSeq < journalFloorSeq`, return `resync: "retention-gap"`.
     7. If `token.snapshotHeadChangeSeq > runHeadChangeSeq || token.scannedChangeSeq > runHeadChangeSeq || token.snapshotHeadEntrySeq > runHeadEntrySeq || token.scannedEntrySeq > runHeadEntrySeq`, return `resync: "invalid-cursor"` (this protects clients when SQLite rolls back to an older backup).
     8. If a `'run-deleted'` row exists in `entry_changes` for `runId` at `change_seq > token.scannedChangeSeq`, return `resync: "run-deleted"`.
6. **Execute one bounded page**:
   - **Initial pass (`!token` or `token.phase === "initial"`)**:
     - Fix `(snapshotHeadEntrySeq, snapshotHeadChangeSeq)` on page 1 (`!token`) inside this read transaction; reuse from `token` on continuation pages.
     - Scan up to `SYNC_SCAN_ROWS` rows from `entries WHERE run_id=? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?` (index `entries_by_run`).
     - Apply centralized `visibility.rowVisible(row)` AND `filter` (`kinds`, `taskId` via `db.index("task", filter.taskId)`, `states`).
     - Append matching rows as `{ type: "upsert", entryId, changeSeq: snapshotHeadChangeSeq, head }` up to `limit` items or `SYNC_RESPONSE_BYTES - 32_768` bytes.
     - **Advance `nextScannedEntrySeq` across filtered-out rows**:
       - If stopped by `limit` or byte cap, `nextScannedEntrySeq` equals the last included row's `seq`.
       - Otherwise (all scanned rows processed, even if `changes.length === 0`), `nextScannedEntrySeq` equals the last scanned row's `seq` (or `snapshotHeadEntrySeq` if fewer than `SYNC_SCAN_ROWS` rows were returned).
     - `more = nextScannedEntrySeq < snapshotHeadEntrySeq`.
     - If `more`: mint `nextCursor` (`kind: "cursor"`, `phase: "initial"`, `scannedEntrySeq: nextScannedEntrySeq`, `scannedChangeSeq: 0`).
     - If `!more`: mint `checkpoint` (`kind: "checkpoint"`, `phase: "delta"`, `scannedChangeSeq: snapshotHeadChangeSeq`, `snapshotHeadChangeSeq`, `scannedEntrySeq: 0`, `snapshotHeadEntrySeq: 0`).
   - **Delta pass (`token.kind === "checkpoint"` starting a new pass, or `token.kind === "cursor" && token.phase === "delta"`)**:
     - If `token.kind === "checkpoint"`, set `snapshotHeadChangeSeq = runHeadChangeSeq` and `scannedChangeSeq = token.scannedChangeSeq`. If `scannedChangeSeq === snapshotHeadChangeSeq`, return immediately with `changes: []`, `more: false`, `nextCursor: null`, and a refreshed `checkpoint`.
     - Scan up to `SYNC_SCAN_ROWS` rows from `entry_changes WHERE run_id=? AND change_seq > ? AND change_seq <= ? ORDER BY change_seq ASC LIMIT ?` (index `entry_changes_by_run`).
     - Maintain `emitted = new Set<string>()` within the page. For each scanned change row:
       - If `row.op === "run-deleted"`: immediately return `resync: { required: true, reason: "run-deleted" }`.
       - If `row.entry_id === null` or `emitted.has(row.entry_id)`: advance `lastScanned = row.change_seq` and continue.
       - Load current row from `entries WHERE run_id=? AND entry_id=?`.
       - Evaluate visibility and filter:
         - **Not found OR `!visibility.rowVisible(entryRow)`**: do NOT emit `remove` (prevents revealing hidden Search Mode entries that were never in scope). Advance `lastScanned = row.change_seq` and continue.
         - **Visible AND fails static immutable predicates (`kinds` or `taskId`)**: row was never in scope for this filter. Advance `lastScanned = row.change_seq` and continue.
         - **Visible AND matches static predicates AND matches `states` (or `states` omitted)**: build `{ type: "upsert", entryId: row.entry_id, changeSeq: row.change_seq, head }`.
         - **Visible AND matches static predicates AND fails mutable `states` predicate**: build `{ type: "remove", entryId: row.entry_id, changeSeq: row.change_seq }`. This covers both entries that exited the requested state filter and entries inserted then withdrawn between two client polls; deleting an unknown ID is idempotent on the client and reveals nothing outside the viewer's existing single-entry read access.
       - Check `changes.length < limit` and byte budget (`bytes <= SYNC_RESPONSE_BYTES - 32_768`). If full: if `changes.length === 0` return `413 sync-limit`, else stop before this row without advancing `lastScanned` past it.
       - Push change, add `row.entry_id` to `emitted`, and set `lastScanned = row.change_seq`.
     - If the loop processed all scanned rows without hitting `limit`/bytes and returned fewer than `SYNC_SCAN_ROWS` rows, set `lastScanned = snapshotHeadChangeSeq`.
     - `more = lastScanned < snapshotHeadChangeSeq`.
     - Mint `nextCursor` (`kind: "cursor"`, `phase: "delta"`, `scannedChangeSeq: lastScanned`) when `more === true`, or `checkpoint` (`kind: "checkpoint"`, `phase: "delta"`, `scannedChangeSeq: snapshotHeadChangeSeq`) when `more === false`.

```mermaid
sequenceDiagram
  participant C as "Paired client"
  participant H as "Host (/entries/sync & /current)"
  C->>H: "POST /entries/sync { filter }"
  H-->>C: "resync: initial, changes (page 1), nextCursor"
  C->>H: "POST /entries/sync { filter, cursor }"
  H-->>C: "resync: none, changes (page 2), checkpoint C1"
  Note over C: "Commit entries + C1"
  C->>H: "POST /entries/sync { filter, checkpoint: C1 }"
  H-->>C: "resync: none, changes (withdraw/supersede upserts), checkpoint C2"
  Note over H: "Search Mode winner integrates (visibilityGeneration changes)"
  C->>H: "POST /entries/sync { filter, checkpoint: C2 }"
  H-->>C: "resync: visibility-changed, checkpoint: null"
  C->>H: "POST /entries/sync { filter } (fresh initial pass -> C3)"
  C->>H: "POST /entries/current { filter, entryIds: unseenCachedIds }"
  H-->>C: "results: upsert | remove per ID"
  Note over C: "Remove disappeared IDs, commit reconciled map + C3"
```

### Paired-client migration (replacing tail polling)

- **`packages/host/src/team-watch-board.ts`**:
  - Replace `BoardEntryCache` fields `{ entries, cursor, ticks }` with `{ entries, checkpoint: string | null, legacyCursor: number, syncSupported: boolean }`.
  - Remove `BOARD_TAIL_REVALIDATE_ENTRIES = 100` and `BOARD_REVALIDATE_EVERY_TICKS = 5`.
  - `syncBoardEntryCache()` calls `POST /teams/:id/entries/sync` with `{ checkpoint }` and pages through `nextCursor` up to `MAX_SYNC_PAGES = 100`.
  - On `resync.required === true`:
    - For `"run-deleted"`: return an explicit deleted marker so `runTeamWatch` / `swarm-cli` clears the board view.
    - For `"policy-changed"`, `"visibility-changed"`, `"retention-gap"`, or `"invalid-cursor"`: snapshot `previousIds`, run a fresh initial pass, revalidate any `previousIds` absent from the new pass via `POST /teams/:id/entries/current` in chunks of 100, then commit the reconciled map and new `checkpoint`.
  - If the host responds `404` or `405` to `/entries/sync` (older host during rolling upgrade), set `syncSupported = false` and fall back to legacy `GET /teams/:id/entries`.
- **`packages/host/src/mission-watch.ts`**:
  - Remove `REFRESH_WINDOW_ENTRIES = 50` tail re-fetching (lines 685 to 715).
  - Switch `entriesByTeam` to share the same `syncBoardEntryCache` helper (using `/teams/:id/entries/sync` + `/current`), and add optional mission-wide board view consuming `/missions/:id/entries/sync` (Part 5).
- **`packages/host/src/swarm-cli.ts`**:
  - Remove the special-case `old && cache.ticks % BOARD_REVALIDATE_EVERY_TICKS === 0` single-entry detail refetch in `readBoard()` (lines 113 to 120).
  - Refresh a cached entry detail from `GET /teams/:id/entries/:entryId` only when its body is uncached or when `syncBoardEntryCache` returns an `upsert` or `remove` for `head.entryId`.
- **Mobile (`apps/mobile/src/features/teams/TeamEvidenceSection.tsx`, `apps/mobile/src/features/swarm/board-model.ts`)**:
  - Adopt the same `/teams/:id/entries/sync` and `/current` flow to retire the 30 s full-history `revalidate` sweep. Legacy `GET /teams/:id/entries` stays available as a fallback against older hosts.
- **`packages/host/src/feed-projector.ts`**:
  - Migrate `FeedProjector.sync()` from `blackboard.list(team.id, { since, limit: 100 })` to an in-process `blackboard.syncRun(run, ...)` under `{ kind: "feed-projector" }` visibility so Feed posts observe Search Mode integration transitions and withdrawals without leaking unintegrated search drafts.
- **`packages/host/src/remote-access.ts`**:
  - Extend `allowedPath()` under `raw[1] === "teams"` to permit `POST /api/teams/:id/entries/sync` and `POST /api/teams/:id/entries/current` (`raw.length === 5 && raw[3] === "entries" && (raw[4] === "sync" || raw[4] === "current") && method === "POST"`).

---

## Part 3: Centralized Search Mode visibility module

Create `packages/host/src/evidence/entry-visibility.ts` as the single authoritative visibility module for all Blackboard queries, mutations, counts, and sync endpoints. It builds on `privateSearchAuthors(run)` and `searchAuthorVisible()` from `packages/host/src/team-search-visibility.ts` without duplicating the Search Mode integration rule.

### Module interface

```ts
export type EntryVisibilityViewer =
  | { kind: "member"; memberId: string }
  | { kind: "paired-client"; role: "owner" | "controller" | "viewer"; includePrivateSearch?: boolean }
  | { kind: "feed-projector" }
  | { kind: "mission-projection" }
  | { kind: "settle-supersedes"; posterMemberId: string; posterRevision: number };

export type NormalizedSearchAuthor = {
  memberId: string;
  revision: number | null;
};

export type EntrySqlPredicate = {
  sql: string;
  params: (string | number)[];
};

export type EntryVisibilityRow = {
  scope: string;
  state: string;
  kind: string;
  revision: number;
  authorMemberId: string | null;
};

export type EntryVisibilityPolicy = {
  readonly viewer: EntryVisibilityViewer;
  readonly privateAuthors: readonly NormalizedSearchAuthor[];
  readonly includeWithdrawn: boolean;
  readonly requireRunScope: boolean;
  readonly visibilityGeneration: string;
  sqlFilter(prefix?: string): EntrySqlPredicate;
  rowVisible(row: EntryVisibilityRow): boolean;
};

export function normalizeSearchAuthors(authors: readonly SearchAuthor[]): readonly NormalizedSearchAuthor[];
export function buildEntryVisibility(run: TeamRun, viewer: EntryVisibilityViewer): EntryVisibilityPolicy;
export function buildEntryVisibilityFromAuthors(
  authors: readonly SearchAuthor[],
  viewer: EntryVisibilityViewer,
): EntryVisibilityPolicy;
```

### Exact visibility matrix

| Viewer | `scope` | `withdrawn` | Unintegrated Search Mode contestant entries | Contestant self-read |
| --- | --- | --- | --- | --- |
| `member` | `'run'` only | Hidden | Hidden from all other members | Allowed for own non-`report` entries when `author.revision !== null`; own private `report` stays hidden; fails closed (all kinds hidden) when `author.revision === null` |
| `paired-client` (default, `includePrivateSearch: false`) | `'run'` or `'mission'` | Visible (audit history) | Hidden until task integrates | Not applicable |
| `paired-client` (`role: "owner"`, `includePrivateSearch: true`, single-run only) | `'run'` or `'mission'` | Visible | Visible for explicit owner debugging | Not applicable |
| `feed-projector` | `'run'` only | Hidden | Hidden until task integrates | Not applicable |
| `mission-projection` | `'run'` only | Visible (paired-client audit) | Hidden per run until task integrates | Not applicable |
| `settle-supersedes` (private poster) | `'run'` only | Handled by `state='active'` guard | Restricted strictly to `author_member_id = posterMemberId AND revision = posterRevision` | Own same-revision entries only |
| `settle-supersedes` (visible poster) | `'run'` only | Handled by `state='active'` guard | Excluded (visible poster never supersedes private contestant entries) | Not applicable |

### Normalization and generation rules

1. `normalizeSearchAuthors(authors)` converts `{ memberId, revision }` to `{ memberId, revision: revision ?? null }`. If any entry for `memberId` has `revision === null` (missing or ambiguous member record in `run.members`), collapse all entries for that `memberId` to the single stricter `{ memberId, revision: null }` rule. Sort deterministically by `memberId` ascending, then `revision` (`null` first, then numeric ascending).
2. `visibilityGeneration` is `"vis1:" + sha256(canonicalJson({ mode, includeWithdrawn, requireRunScope, privateAuthors }))`, where `mode` is `"owner-all"` when `viewer.kind === "paired-client" && viewer.role === "owner" && viewer.includePrivateSearch === true`, and otherwise `viewer.kind` (excluding `memberId` for non-member viewers). Because the hash covers `privateAuthors` inside a SHA-256 digest, it never discloses whether a live search is running or how many contestants exist.
3. `sqlFilter(prefix)` and `rowVisible(row)` enforce the exact same boolean predicate. The SQL layer pushes visibility before `LIMIT` and `COUNT(*)`. `rowVisible(row)` re-checks every fetched row before returning it to any caller, which closes direct ID lookups on `get` and `current` under the same rule as Buzz `RESULT_GATED_KINDS`.

### Mandatory call sites

Every Blackboard read, lookup, count, supersession, and sync path takes an `EntryVisibilityPolicy` built by `buildEntryVisibility()` (or `buildEntryVisibilityFromAuthors()`):

- `packages/host/src/evidence/blackboard.ts`:
  - `list(run, query, viewer)` (paired-client legacy GET)
  - `get(run, entryId, viewer)` (paired-client GET)
  - `count(run, query, viewer)` (viewer-visible entry count; distinct from physical storage quota `MEMBER_COUNT_SQL`, which continues counting all 400 physical member rows regardless of Search Mode visibility so live searches cannot bypass the storage cap)
  - `activeEntryIds(run, revision, viewer)` (called by `FeedProjector`)
  - `memberDigest(run, member, launchSeq, scoutPaths)`
  - `settleSupersedes(tx, run, member, id, nowIso)`
  - `syncRun(run, request, viewer)` and `currentRunEntries(run, request, viewer)`
  - `syncMission(...)`, `listMission(...)`, and `currentMissionEntries(...)`
- `packages/host/src/evidence/entry-reads.ts`:
  - `addressedHeads(db, scope, policy)`
  - `listForMember(db, scope, query, scanRows, policy)`
  - `getForMember(db, scope, entryId, policy)`
  - `supersedeTargetState(db, scope, entryId, policy)`
  - Remove inline `privateEntryFilter()` logic from `entry-reads.ts` (keep a thin wrapper delegating to `buildEntryVisibilityFromAuthors(..., { kind: "member", memberId }).sqlFilter(prefix)` only if an external test imports it during transition, then remove it).
- `packages/host/src/server.ts`:
  - `GET /api/teams/:id/entries`, `GET /api/teams/:id/entries/:entryId`, `POST /api/teams/:id/entries/sync`, and `POST /api/teams/:id/entries/current` load the live `TeamRun` via `teams.readRunForEntries(runId)` and pass `buildEntryVisibility(run, { kind: "paired-client", role: res.locals.role, includePrivateSearch })`.
  - Accept optional `includePrivateSearch=1` on `GET /api/teams/:id/entries` and `GET /api/teams/:id/entries/:entryId` for `owner` role only (refuse non-owners with `403`).

---

## Part 4: Same-attempt pending `supersedes` and fail-closed worker reads

### Worker-side target reconstruction from validated journal envelopes

Replace the minimal `{ entryId, state: "pending" }` storage in `packages/host/src/team-entry-route.ts` and `packages/host/src/sprites/worker-recording.ts` with validated target metadata:

```ts
export type PendingPostTarget = {
  entryId: string;
  kind: MemberEntryKind;
  author: "member";
  authorMemberId: string;
  taskId?: string;
  bodyBytes: number;
  reply: HookReply; // { entry: { entryId, state: "pending" } }
};

export type RestoredEntryHistory = {
  posts: ReadonlyMap<string, Extract<MemberEntryEnvelope, { op: "post" }>>;
  readCalls: number;
  servedBytes: number;
};
```

Changes in `packages/host/src/sprites/worker-recording.ts` (`restoreSprite`, lines 109 to 113):

1. When replaying `type === "team-entry"`, parse `data` with `memberEntryEnvelopeSchema.safeParse(data)`.
2. Verify `parsed.success`, `parsed.data.op === "post"`, exact assignment binding (`runId`, `memberId`, `revision` match `session.team`), and `memberEntryId(binding, parsed.data.entry) === parsed.data.requestId`.
3. Throw `"Invalid Sprite entry receipt"` on any mismatch (fail-closed restore).
4. Store `entries.posts.set(parsed.data.requestId, parsed.data)`.

Changes in `packages/host/src/team-entry-route.ts`:

1. Initialize `accepted = new Map<string, PendingPostTarget>()` from `options.history?.posts`, re-checking binding and `memberEntryId` for every restored envelope and deriving `{ entryId: requestId, kind: entry.kind, author: "member", authorMemberId: binding.memberId, taskId: entry.taskId, bodyBytes: bytesOf(entry.body), reply: { entry: { entryId: requestId, state: "pending" } } }`.
2. When handling `envelope.op === "post"` with `supersedes !== undefined`:
   - Always execute the read callback first so `readEntryRun()` validates the `.sealed` assignment and `EvidenceReader` validates store readiness fail-closed:
     ```ts
     type SupersedeLookup =
       | { status: "visible"; target: { kind: EntryKind; author: EntryHead["author"]; authorMemberId?: string; taskId?: string } }
       | { status: "withdrawn" }
       | { status: "absent" };
     ```
   - `supersedeTargetState(db, scope, supersedes, policy)` in `entry-reads.ts` checks:
     1. Query `entries WHERE run_id=? AND scope='run' AND entry_id=?`.
     2. If no row exists, return `{ status: "absent" }`.
     3. If `row.state === "withdrawn"`, return `{ status: "withdrawn" }` (checked before visibility so a member cannot bypass an owner withdrawal of its own earlier entry through its pending map).
     4. Evaluate `policy.rowVisible(row)`. If false, return `{ status: "absent" }` (hides private search contestants' entries identically to unknown IDs).
     5. Open sealed head and return `{ status: "visible", target }`.
   - Resolution in `team-entry-route.ts`:
     - If `lookup.status === "withdrawn"`: refuse with `404 ENTRY_REFUSALS["entry-not-found"]` (do NOT fall back to `accepted`).
     - If `lookup.status === "visible"`: validate `supersedeAllowed(lookup.target, entry, binding.memberId)`; refuse `403 ENTRY_REFUSALS["entry-supersede-forbidden"]` on failure.
     - If `lookup.status === "absent"`: check `const pending = accepted.get(supersedes)`.
       - If `pending === undefined`: refuse with `404 ENTRY_REFUSALS["entry-not-found"]`.
       - Validate `supersedeAllowed(pending, entry, binding.memberId)`; refuse `403 ENTRY_REFUSALS["entry-supersede-forbidden"]` on failure.
   - If accepted, append `"team-entry"` to the session journal, store full `PendingPostTarget` in `accepted`, and return `{ entry: { entryId: requestId, state: "pending" } }`.

This closes three failure modes at once:

- A member can immediately supersede a post it made milliseconds earlier in the same attempt (and across a Sprite worker resume).
- A member cannot supersede a different kind of its own pending post (e.g., superseding a pending `finding` with a `contract` still returns `403`).
- A member cannot resurrect or supersede an entry that the host already ingested and the owner withdrew (`lookup.status === "withdrawn"` blocks fallback to `accepted`).

### Atomic host-ingest revalidation and 400-entry run cap handling

Inside `Blackboard.ingest(run, member, posts, reads)` (`BEGIN IMMEDIATE` transaction):

Extend `IngestOutcome` (`packages/host/src/evidence/blackboard.ts:27`):

```ts
export type IngestOutcome = {
  result: "stored" | "unready" | "held" | "failed";
  stored: number;
  dropped: number;
  invalid: number;
  unresolvedSupersedes: number;
  kept?: ReadonlySet<number>;
};
```

Add `ENTRY_UNRESOLVED_SUPERSEDE_TEXT = "A member entry's supersedes target was dropped at the 400-entry run limit or rejected by the host."` in `packages/host/src/team-entry-ingest.ts`.

Step-by-step atomic processing inside `Blackboard.ingest()` (preserving worker journal `seq` order):

1. `team-entry-ingest.ts` collects `posts` and `refusedIds` (entries filtered out by host-side `readStepRefusal` on read scouts, which previously vanished silently at line 41) and passes both to `Blackboard.ingest()`.
2. Inside `tx`, record any `refusedIds` in `entry_dropped_targets (run_id, entry_id, reason='host-refused', at)` via `ON CONFLICT DO NOTHING`.
3. Compute current member count `let members = tx.get<{ n: number }>(MEMBER_COUNT_SQL, run.id)?.n ?? 0`.
4. For each `record` in `posts` (sorted ascending by `record.seq`):
   - Validate with `checkedPost(run, member, record)`. If invalid, increment `counts.invalid`, record `(run.id, record.envelope.requestId, 'host-refused', nowIso)` in `entry_dropped_targets` when `requestId` is a valid UUID, and continue.
   - If `record.envelope.requestId` already exists in `entries`, increment `counts.stored`, add `record.seq` to `kept`, and continue (idempotent replay).
   - **400-entry run cap reached (`members >= MAX_MEMBER_ENTRIES`)**:
     - Increment `counts.dropped`.
     - Record `(run.id, id, 'cap-400', nowIso)` in `entry_dropped_targets` (`ON CONFLICT DO NOTHING`).
     - Check whether `entry.supersedes` names a target already in `entry_dropped_targets` for `run.id`: if so, increment `counts.unresolvedSupersedes`.
     - Check whether any already-stored entry `D` in `entries` was waiting out-of-order to supersede `id` (`SELECT entry_id FROM entries WHERE run_id=? AND supersedes=?`, using `entries_by_supersedes`): for each `D`, insert `(run.id, D.entry_id, id, 'target-dropped-at-cap', nowIso)` into `entry_unresolved_supersedes` (`ON CONFLICT DO NOTHING`) and increment `counts.unresolvedSupersedes` when `changes === 1`.
     - Continue without inserting `id`.
   - **Within cap (`members < MAX_MEMBER_ENTRIES`)**:
     - Insert `id` via `insertMember(tx, run, member, record, entry, nowIso)` (which writes `entries`, journals `'insert'`, and runs `settleSupersedes` atomically using the centralized visibility helper).
     - Increment `members`, increment `counts.stored`, add `record.seq` to `kept`.
     - **Unresolved-dependency check**: if `entry.supersedes` is set, check `SELECT reason FROM entry_dropped_targets WHERE run_id=? AND entry_id=?`. If a row exists, insert `(run.id, id, entry.supersedes, reason === 'cap-400' ? 'target-dropped-at-cap' : 'target-host-refused', nowIso)` into `entry_unresolved_supersedes` (`ON CONFLICT DO NOTHING`) and increment `counts.unresolvedSupersedes` when `changes === 1`. (The valid post `id` itself stays stored so the member's corrected claim is not discarded, while `settleSupersedes` mutates no unauthorized row and the host explicitly records and surfaces the unresolved dependency.)
5. In `TeamOutbox.ingestRun()` (`packages/host/src/team-outbox.ts`), if `result.unresolvedSupersedes > 0` and `!stored.run.events.some(e => e.text === ENTRY_UNRESOLVED_SUPERSEDE_TEXT)`, append `ENTRY_UNRESOLVED_SUPERSEDE_TEXT` to `stored.run.events` and save `stored`.

Matrix of same-attempt pending `supersedes` outcomes:

| Run count before `A`, `B` (`B.supersedes = A`) | Outcome for `A` | Outcome for `B` | `entry_changes` rows | Unresolved dependency |
| --- | --- | --- | --- | --- |
| `<= 398` | Stored, then `superseded` | Stored, `active` | `insert(A)`, `insert(B)`, `supersede(A)` | None |
| `399` | Stored, `active` (slot 400) | Dropped at cap | `insert(A)` | None (`A` remains active) |
| `400` | Dropped at cap | Dropped at cap | None | `counts.unresolvedSupersedes += 1`, `A` recorded in `entry_dropped_targets` |
| `< 400`, `A` refused by host (`readStepRefusal`) | Refused, in `entry_dropped_targets` | Stored, `active` | `insert(B)` | Row `(B, A, 'target-host-refused')` in `entry_unresolved_supersedes` + run event |
| Out-of-order: `B` stored at slot `<= 400`, `A` arrives at slot `401` | Dropped at cap | Stays stored, `active` | `insert(B)` | Row `(B, A, 'target-dropped-at-cap')` in `entry_unresolved_supersedes` + run event |

### Keeping fail-closed `readEntryRun()` in detached workers

Detached workers (`worker.ts:309`) continue calling `readEntryRun(stateDir, key, session.team, session.id)` on every `entry_list`, `entry_get`, and `supersedes` check.

Do not add a `.sealed` authorization cache in this change. A naive mtime or TTL cache inside a detached worker would create a window where a revised assignment, replaced member, or newly integrated Search Mode winner is misclassified. If future host profiling measures `readEntryRun()` decryption as a bottleneck under concurrent workers, a separate follow-up may replace it only with a host-maintained, generation-fenced authorization snapshot persisted atomically alongside `.sealed` writes and bound to `(runId, memberId, sessionId, role, taskId, revision, visibilityGeneration)`. That snapshot must enforce the viewer-specific private `report` rule and fail closed when missing or stale.

---

## Part 5: Read-only mission-level Blackboard projection

### Scope and design boundary

The mission-level projection is strictly read-only. Mission coordinators receive no new `entry_post` tool and write no `scope='mission'` rows. The host projects across existing `scope='run'` rows whose `mission_id` matches the requested mission. Initial reads use the existing `entries_by_mission` index, and delta sync uses `entry_changes_by_mission`.

### Authorization, linkage, enrollment, and cross-project gates

Before reading or syncing any entry for mission `M`, the host constructs a `MissionProjectionContext` synchronously from authoritative host state (`MissionService`, `TeamService`, `RepoEnrollmentService`, `ProjectContexts`, and `intakeAudience`):

```ts
export type WithheldSubtaskReason =
  | "not-created"
  | "run-missing"
  | "run-mismatched"
  | "enrollment-unverified"
  | "audience-excluded"
  | "binding-review-required"
  | "no-project-context-link";

export type WithheldSubtask = {
  subtaskId: string;
  repoProjectId: string;
  reason: WithheldSubtaskReason;
};

export type MissionEntryHead = EntryHead & {
  missionId: string;
  subtaskId: string;
  repoProjectId: string;
  enrollmentRevision: number;
  contextRelationship?: string;  // Present when surfaced across projects via a verified ProjectContext link
  contextLinksVersion?: number;  // Present when targetProjectId is set
};
```

Gate evaluation for every subtask in `mission.subtasks`:

1. **Subteam linkage gate**:
   - If `!subtask.teamId`, record `"not-created"` and exclude the subtask.
   - Load `run = teams.readRunForEntries(subtask.teamId)`. If missing, record `"run-missing"` and exclude the subtask.
   - Verify `!run.replay && run.id === subtask.teamId && run.missionId === mission.id && run.projectId === subtask.repoProjectId && mission.repoProjectIds.includes(subtask.repoProjectId)`. On mismatch, record `"run-mismatched"` and exclude the subtask.
2. **Repository enrollment gate (`RepoEnrollmentService`)**:
   - Verify `subtask.repoProjectId` exists in `config.projects`, passes `assertProjectPathAllowed`, and matches its saved enrollment canonical path (`enrollment.verifyBinding(projectId)` returns `{ ok: true, revision }` or `{ ok: false }`). On failure, record `"enrollment-unverified"` and exclude the subtask.
3. **Slack workspace audience and `ProjectContexts` binding gate**:
   - Evaluate `projectContexts.bindingSnapshot(subtask.repoProjectId)`:
     - On a Slack-enabled host (`config.intake?.slack !== undefined`), the project MUST belong to `organizationScope.workspaces` and pass `intakeAudience.workspaceBindings()` (`binding.kind === "workspace"`). On failure, record `"audience-excluded"` and exclude the subtask.
     - Otherwise, `binding` must be verified (matching canonical `root`, `companyGeneration`, `projectGeneration`, and repository identifiers; not `"review-required"`). On failure, record `"binding-review-required"` and exclude the subtask.
4. **Cross-project `ProjectContext` relationship gate (when surfacing into `targetProjectId`)**:
   - If `targetProjectId` is supplied (cross-project surfacing into project `T`):
     - `T` itself MUST pass Gates 2 and 3. If `T` fails, return `409 context-binding-review-required` or `403 project-enrollment-unverified` fail-closed.
     - Read `targetLinks = projectContexts.links(T)`. If `targetLinks.binding === "review-required"`, fail closed (`409 context-binding-review-required`).
     - For each subtask with `S = subtask.repoProjectId`:
       - If `S === T`: allowed (same project).
       - If `S !== T`: `targetLinks.links` MUST contain a currently verified direct link with `link.projectId === S`. Relationships are strictly directional (`T -> S` does not authorize `S -> T`) and non-transitive (`T -> M` and `M -> S` do not authorize `T -> S`). If absent, record `"no-project-context-link"` and exclude the subtask.
       - Record `contextRelationship = link.relationship` and `contextLinksVersion = targetLinks.version` on every surfaced `MissionEntryHead` from `S`.
   - If `targetProjectId` is omitted (paired-client mission overview):
     - Gates 1, 2, and 3 apply to every subtask. Every surfaced entry carries explicit `{ missionId, subtaskId, repoProjectId, runId, enrollmentRevision }` provenance and never merges context across projects.
     - For multi-project missions where `requireContextLinks: true` (or any host-internal consumer reading mission entries on behalf of a project), Gate 4 is mandatory.
5. **Per-run Search Mode visibility gate**:
   - For every admitted subteam run `R_i`, build `policy_i = buildEntryVisibility(R_i, { kind: "mission-projection" })`.
   - `includePrivateSearch` is NEVER permitted on mission routes (always `false`; unintegrated live search contestants are always hidden).

### Mission policy and visibility stamps

`MissionSyncTokenPayload` mirrors `RunSyncTokenPayload` with `scope: "mission"`, `missionId`, and:

- `policyDigest`: SHA-256 of canonical JSON over:
  - `{ viewerRole, targetProjectId: targetProjectId ?? null, accessVersion: 1 }`
  - `slackAudienceIdentity(config) ?? null`
  - Sorted array of admitted subteams `{ subtaskId, runId, repoProjectId, enrollmentRevision, bindingDigest, contextRelationship, contextLinksVersion }`
  - Sorted array of withheld subteams `{ subtaskId, repoProjectId, reason }` (so resolving or breaking an enrollment, link, or audience gate always flips `policyDigest`)
- `visibilityGeneration`: `"mvis1:" + sha256(canonicalJson(admittedSubteams.map(s => ({ runId: s.runId, vis: s.policy.visibilityGeneration }))))`.

Any of the following immediately flips `policyDigest` or `visibilityGeneration` and forces a clean `resync`:

- A subteam is created, linked, unlinked, or deleted (`policy-changed`).
- A repository enrollment changes path, revision, or binding (`policy-changed`).
- An owner adds, edits, or revokes a `ProjectContext` link (`policy-changed`).
- Slack `organizationScope` changes (`policy-changed`).
- Any subteam's live Search Mode contestant integrates or widens (`visibility-changed`).

### Mission SQL query plan and HTTP endpoints

- **Initial mission read**: Queries `entries WHERE mission_id=? AND seq > ? AND seq <= ? AND (<per-run SQL visibility union>) ORDER BY seq ASC LIMIT ?` (uses index `entries_by_mission` with at most `MAX_SUBTASKS = 12` parameterized `run_id = ?` branches, zero temp B-tree). Re-verifies every row with `policyByRun.get(row.run_id)!.rowVisible(row)`.
- **Delta mission sync**: Queries `entry_changes WHERE mission_id=? AND change_seq > ? AND change_seq <= ? ORDER BY change_seq ASC LIMIT ?` (uses index `entry_changes_by_mission`).
  - Skips any `run_id` not in `admittedByRun` and advances `scannedChangeSeq`.
  - Re-validates each candidate `entry_id` against `entries`, `policyByRun`, and `filter`. It emits `{ type: "upsert", ... }` with full `MissionEntryHead`, or `{ type: "remove", entryId, runId, changeSeq }` when exiting a mutable `states` filter.
  - Because deleting an admitted subteam run removes it from `admittedSubteams` in `policyDigest`, the fence check in Step 5 catches subteam deletion immediately and triggers `policy-changed` resync so the client revalidates cached IDs via `/api/missions/:id/entries/current` and drops the deleted subteam's entries.
- **Explicit mission ID revalidation (`POST /api/missions/:id/entries/current`)**: Because `entries.entry_id` carries a table-wide `UNIQUE` constraint (`packages/host/src/evidence/blackboard.ts`), each UUID in `entryIds` (1 to 100 unique UUIDs) resolves uniquely via `entries WHERE mission_id=? AND entry_id=?`. For each row, the host checks `admittedByRun.get(row.run_id)`, `policyByRun.get(row.run_id)!.rowVisible(row)`, and `filter`. Matching rows return `{ type: "upsert", entryId, head: MissionEntryHead }`; missing, withheld, or filtered rows return `{ type: "remove", entryId }`.

Routes added in `packages/host/src/mission-read-routes.ts` (and allowlisted in `packages/host/src/remote-access.ts`):

- `GET /api/missions/:id/entries` (query: `kind`, `subtask`, `projectId`, `targetProjectId`, `since`, `limit`; returns `{ missionId, entries: MissionEntryHead[], withheldSubtasks, cursor, more }`)
- `POST /api/missions/:id/entries/sync` (body: `{ filter?: MissionEntrySyncFilter, checkpoint?, cursor?, limit? }`; returns `MissionEntrySyncResponse` including `withheldSubtasks`)
- `POST /api/missions/:id/entries/current` (body: `{ filter?: MissionEntrySyncFilter, entryIds: string[] }` up to 100 unique UUIDs; returns exact 1-to-1 `upsert` or `remove` per requested `entryId`, plus `withheldSubtasks`)

`MissionEntrySyncFilter` extends `EntrySyncFilter` (without `includePrivateSearch`) with optional `subtaskId?: string`, `repoProjectId?: string`, and `targetProjectId?: string`.

---

## Failure modes and crash semantics

| Failure or race | Mechanism and guaranteed outcome |
| --- | --- |
| Crash during `Blackboard.ingest()`, `mirror()`, `withdraw()`, or `deleteRun()` before SQLite `COMMIT` | `BEGIN IMMEDIATE` rolls back both `entries` and `entry_changes`. No partial state or orphan journal row commits. |
| Crash after `Blackboard.ingest()` `COMMIT` and before saving `member.entryCursor` in `.sealed` | Restart replays the same `team-entry` events. `entry_id` uniqueness hits `ON CONFLICT DO NOTHING` (`changes === 0`) and writes zero duplicate `entry_changes` rows. |
| Crash during v2 to v3 migration | `EvidenceStore.register()` rolls back all v3 DDL, backfill rows, and `schema_modules` update atomically. Module stays `unavailable` on v2 without data loss. |
| Host restarts while detached session workers are running | `BLACKBOARD_READ_VERSION` stays `2`. Running workers keep reading `entries` and `member_scopes` without `503 entry-unavailable`. |
| Host restarts while paired clients hold `checkpoint` tokens | `sync-token` key derives from `vaultKey` via HKDF. Valid checkpoints resume without resync unless `journal_epoch`, policy, or visibility changed. |
| Concurrent `withdraw()` or `settleSupersedes()` between page 1 and page 2 of a sync pass | Page 1 fixes `snapshotHeadChangeSeq`. Concurrent writes commit at `change_seq > snapshotHeadChangeSeq` and arrive on the very next delta pass. |
| Search Mode winner integrates between page 1 and page 2 of a sync pass | Page 2 recomputes `visibilityGeneration` from live `.sealed` `TeamRun`, detects mismatch against `token.visibilityGeneration`, and returns `resync: "visibility-changed"` without minting a mixed-generation `checkpoint`. |
| `EvidenceStore` unavailable (`503`) during sync or `current` | Host returns `503 evidence-unavailable`. Client retains prior cache and `checkpoint` unchanged. |
| SQLite database restored from an older backup | Either `journal_epoch` differs (`retention-gap`) or `token.scannedChangeSeq > runHeadChangeSeq` (`invalid-cursor`). Client triggers full resync plus `current` revalidation instead of stalling past the head. |
| Detached worker tries to supersede an entry that the owner withdrew after ingest | `team-entry-route.ts` checks SQLite `supersedeTargetState` first, sees `status: "withdrawn"`, and refuses `404` without falling back to the worker's `accepted` pending map. |
| Sprite worker crashes and resumes before host ingests its posts | `restoreSprite()` parses and validates every `team-entry` journal envelope with `memberEntryEnvelopeSchema` and rebuilds full `PendingPostTarget` metadata (`kind`, `author`, `taskId`). |
| `A` drops at the 400-entry run cap while `B` references `supersedes: A` | Host records `A` in `entry_dropped_targets` (`cap-400`), records unresolved dependency in `entry_unresolved_supersedes` and `IngestOutcome.unresolvedSupersedes`, and emits `ENTRY_UNRESOLVED_SUPERSEDE_TEXT` once. |
| `ProjectContext` link revoked or repository path re-bound while mission sync is active | `missionPolicyDigest` changes immediately on the next request and returns `resync: "policy-changed"`. Client runs initial sync plus `/missions/:id/entries/current`, which returns `remove` for every newly unauthorized entry. |

---

## Verification contract: seeded simulator and red mutants

Implement a deterministic seeded simulator at `tests/blackboard-sync-sim.test.ts` (using the same environment controls as `tests/outcome-projector-sim.test.ts`: `BLACKBOARD_SIM_SEED`, `BLACKBOARD_SIM_SEEDS`, and `BLACKBOARD_SIM_BASE`, with 30 default seeds; it prints the failing seed on failure) alongside unit and route tests for `entry-visibility.ts`, `team-entry-route.ts`, `worker-recording.ts`, and `mission-read-routes.ts`. All checks execute on the enrolled cloud runner via `npm run check` or `python3 scripts/cloud-check.py -- ...`.

### Simulator workload

Each seed generates a random sequence of 150 to 300 steps across 2 to 3 runs in a multi-project mission plus 1 standalone run that interleaves:

- Host `mirror()` updates (`direction`, `report`, `integration`, `check`) including duplicate retries and lock faults.
- Member posts (normal, explicit `supersedes`, same-attempt pending `supersedes` before ingest, cross-member task `supersedes`, multi-row and out-of-order `handoff` batches, `readStepRefusal` rejections, and 400-entry cap saturation).
- Owner `withdraw()` calls on active, superseded, already-withdrawn, and pending-then-ingested entries.
- Live Search Mode transitions (admit, widen, contestant posts and self-supersessions, winner integration).
- Multiple concurrent paired-client sync sessions with varied filters (`kinds`, `taskId`, `states: ["active"]`, `includePrivateSearch`), small `SYNC_SCAN_ROWS` (2 to 5) to force empty filtered pages, concurrent writes mid-pass, simulated `EvidenceStore` close/reopen, and `current` recovery.
- `deleteRun()` and tombstone pruning advancing `journal_floor_seq`.
- Mission-level enrollment mutations, `ProjectContext` link add/revoke/relink cycles, and Slack audience toggles.
- Crash injections: rollback before commit, replay after commit before `entryCursor` save, and `restoreSprite()` worker restart.

### Named invariants checked after every step

- **B1 (Journal exactness and immutable `seq`)**: Every state transition writes exactly one monotonic `entry_changes` row (`changes === 1`); duplicate replays and no-op withdrawals write zero rows; `entries.seq` never mutates.
- **B2 (Client convergence)**: After every completed sync pass (and `current` recovery on resync), every paired client's cached map equals the fresh ground-truth reference projection for `(scope, viewer, filter, visibility)` with zero stale `state` values.
- **B3 (Empty-page progress)**: Every sync pass terminates in bounded pages with strictly increasing `scannedChangeSeq` or `scannedEntrySeq`, even when 100% of rows in a scan slice are filtered out or hidden.
- **B4 (Fence integrity)**: Changing filter, role, `includePrivateSearch`, Search Mode visibility, `journal_epoch`, `journal_floor_seq`, enrollment, `ProjectContext` links, Slack audience, or deleting the run rejects prior tokens with the exact expected `resync.reason` and never emits a `checkpoint` across mixed visibility.
- **B5 (Centralized Search Mode isolation)**: `sqlFilter()` and `rowVisible()` agree on 100% of rows across all viewer types. No hidden search contestant's head, `remove` notice, count, or supersession leaks to other members, `feed-projector`, `mission-projection`, or default paired clients. Private contestants read and supersede their own non-`report` entries while their own private `report` stays hidden.
- **B6 (Pending `supersedes` and 400-cap honesty)**: Same-attempt `supersedes` works before ingest and across `restoreSprite()`, refuses owner-withdrawn targets fail-closed, validates kind/author/task atomically in host ingest, and records explicit `entry_unresolved_supersedes` state when targets drop at the 400-entry cap.
- **B7 (Mission cross-project enforcement)**: Cross-project mission projection surfaces entries from project `S` into target project `T` only when `S === T` or a direct (non-transitive), currently verified `ProjectContext` link `T -> S` exists, both projects pass enrollment and Slack audience checks, and per-run Search Mode filters hold.
- **B8 (Migration compatibility)**: Migrating a populated v2 database to v3 preserves every existing `entries` and `member_scopes` row, backfills `entry_changes` in exact `seq` order, and stays readable by a `readVersion = 2` `EvidenceReader`.

### Mandatory red mutants (one per invariant)

Every invariant has a dedicated mutant fixture in `tests/blackboard-sync-sim.test.ts` that MUST fail the simulator:

| Mutant | Injected defect | Must fail invariant |
| --- | --- | --- |
| `M1-no-changes-guard` | Append to `entry_changes` inside `insert()` even when `inserted.changes === 0`, or omit journaling on secondary rows in multi-row `handoff` `settleSupersedes()`. | `B1`, `B2` |
| `M2-skip-withdraw-journal` | Update `entries.state='withdrawn'` in `withdraw()` without writing an `entry_changes` row. | `B1`, `B2` |
| `M3-stall-empty-page` | Set `nextScannedChangeSeq` from the last emitted change instead of the last scanned row when a filtered page is empty. | `B3` |
| `M4-ignore-vis-gen` | Skip comparing `token.visibilityGeneration` against live `visibilityGeneration` during delta sync or page 2 continuation. | `B4`, `B2` |
| `M5-leak-search-remove` | Emit `{ type: "remove", entryId }` for a hidden Search Mode contestant's entry during delta sync, or allow a private contestant to read its own `report` entry. | `B5` |
| `M6-pending-bypass-withdraw` | Fall back to worker `accepted` pending map when SQLite reports `status: "withdrawn"` for the target entry, or omit `entry_unresolved_supersedes` tracking when a target drops at the 400-entry cap. | `B6` |
| `M7-transitive-mission-link` | Allow transitive `ProjectContext` links (`T -> M -> S`) or skip `enrollment.verifyBinding()` on mission cross-project projection. | `B7` |
| `M8-bump-read-version` | Bump `BLACKBOARD_READ_VERSION` to `3` in migration or omit `ORDER BY seq ASC` during v2 to v3 backfill. | `B8` |

---

## Cross-spec touchpoints

- **Deferred authority fencing (`docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`)**: Mission-level cross-project projection fences on `ProjectContexts` `companyGeneration`, `projectGeneration`, `links.version`, `RepoEnrollmentService` revision, and `slackAudienceIdentity`. When Item 3 lands `AuthorityStamp` (`enrollment`, `context-link`, `context-graph`, `audience-slack`, `device-auth`) and `compareBeforeSink()`, cross-project mission surfacing invokes `compareBeforeSink()` with sink kind `"blackboard-cross-project"` and embeds those monotonic `AuthorityStamp` generations into `missionPolicyDigest` so revoking and re-creating an identical `ProjectContext` link or enrollment always triggers `policy-changed`.
- **Independent trace conformance (`docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`)**: `Blackboard` sync and ingest paths can optionally attach the zero-overhead `ConformanceTracer` (`NOOP_TRACER` in production, guarded by `if (tracer.enabled)`) in simulator runs to cross-check journal write atomicity and `resync` fence transitions.
- **Nonblocking change hints and `LiveFeed` v2 (`docs/superpowers/specs/2026-12-29-live-change-hints-and-outbox-design.md`)**: `WorkChangeBus` post-commit hints and the `blackboard/<runId>` `LiveFeed` v2 topic act as wakeup signals only. Clients receiving a hint invoke `POST /api/teams/:id/entries/sync` with their committed `checkpoint` rather than applying unverified hint payloads. `FeedProjector` consumes `blackboard.syncRun()` under `{ kind: "feed-projector" }` visibility on wakeup hints while retaining periodic reconciliation.
- **`infinite-remote-v2` (`docs/superpowers/specs/2026-12-29-remote-v2-forward-secrecy-design.md`)**: Sync tokens bind `res.locals.deviceId` and `res.locals.role`, which `remote-v2` preserves when removing raw inner `token` strings from encrypted requests. `remote-access.ts` allowlists the new `/entries/sync`, `/entries/current`, and `/missions/:id/entries*` routes identically under v1 and v2.
- **Witnessed audit checkpoints (`docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md`)**: `Blackboard.withdraw()` executes inside `EvidenceStore.tryWrite(tx => ...)` and can invoke `AuditChain.appendInTx(tx, ...)` inside the same transaction without violating `EvidenceStore`'s non-nested write rule. If a legitimate backup restore regresses SQLite `change_seq` below a client's saved checkpoint, the `scannedChangeSeq > runHeadChangeSeq` check returns `invalid-cursor` so paired clients recover cleanly instead of stalling.

## Rollout order

1. **Centralized visibility module (`entry-visibility.ts`)**: Refactor `entry-reads.ts`, `blackboard.ts`, `server.ts`, and `feed-projector.ts` to route every read, lookup, count, and supersession through `buildEntryVisibility()`, with unit tests proving SQL and JS parity.
2. **Schema v3 and transactional `entry_changes` journal**: Add `SCHEMA_V3`, deterministic v2 to v3 backfill, conditional journaling across all five write sites, tombstone pruning with `journal_floor_seq`, and `readVersion = 2` worker compatibility tests.
3. **Same-attempt pending `supersedes`**: Update `sprites/worker-recording.ts`, `team-entry-route.ts`, `team-entry-ingest.ts`, and `blackboard.ts` for validated pending target reconstruction, withdrawn-target precedence, atomic host revalidation, and 400-cap unresolved-dependency tracking.
4. **Single-run incremental sync and ID revalidation**: Add `"sync-token"` HKDF derivation, `POST /api/teams/:id/entries/sync`, `POST /api/teams/:id/entries/current`, `remote-access.ts` allowlist entries, and migrate `team-watch-board.ts`, `mission-watch.ts`, `swarm-cli.ts`, and `feed-projector.ts` (followed by mobile).
5. **Read-only mission-level Blackboard projection**: Add `MissionProjectionContext`, enrollment/`ProjectContext`/audience gates, `GET /api/missions/:id/entries`, `POST /api/missions/:id/entries/sync`, `POST /api/missions/:id/entries/current`, and `remote-access.ts` allowlist rules.
6. **Seeded simulator and red mutants**: Land `tests/blackboard-sync-sim.test.ts` covering invariants `B1` through `B8` and red mutants `M1` through `M8` in `npm run check`.
