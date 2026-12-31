# Installation-fenced push registrations and safe CI signal ingestion

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

This design covers item 6 of the companion research. It has two independent parts that ship in either order.

- **Part A** fixes a push registration race. A stale `DeviceNotRegistered` ticket can delete a registration that the phone made while the send was in flight. The fix gives every registration a host-issued `generation`, keeps one registration per device key, and removes a registration only when the exact `(deviceId, token, generation)` tuple that the notifier sent to is still stored.
- **Part B** adds the first producer of the `ci-failure` project signal. It is a separate, opt-in, signed ingestion route. It records only terminal test failures at the current base head of an enrolled repository, attributes each failure to the team run that landed the commit when one did, and limits repeated wakes per check. The base branch scanner and the main check do not change.

All Infinite citations refer to `origin/main` at `0ac5a92b`. All Buzz citations refer to `block/buzz` at `ec6cdf1e2d32d63215cdcd57dd18696476e08d03`.

## Part A: installation-fenced push registrations

### A.1 Current state

`PushStore` keeps one sealed JSON array in `push-devices.sealed` under the host state directory (`packages/host/src/push.ts#L29-L42`). Each row is `{ deviceId, token, platform, addedAt }` (`push.ts#L5`). The parser accepts exactly those four fields, ignores any other field on a row, and rejects a non-array file (`push.ts#L10-L27`).

- `add(deviceId, token, platform)` drops every row with the same `token` and appends a new row (`push.ts#L36-L40`). It never looks at `deviceId`.
- `remove(token)` drops every row with that `token` (`push.ts#L41`).
- `POST /api/devices/push` accepts `{ token, platform }` from any paired role and calls `add` with the caller's device ID (`packages/host/src/server.ts#L1387-L1397`). `DELETE /api/devices/push` accepts `{ token }` from any paired role and calls `remove(token)` without checking which device registered it (`server.ts#L1398-L1405`).
- `Notifier.tick()` reads `store.list()` once, builds one message per due item per row, awaits `this.sender(messages)`, and then calls `store.remove(messages[i].to)` for every ticket whose `details.error` is `DeviceNotRegistered` (`packages/host/src/notifier.ts#L143-L179`). `expoSender` sends chunks of 100 with a 10 second timeout per chunk (`push.ts#L46-L67`), so the await can last many seconds. `tick()` runs on `setInterval` (`notifier.ts#L105`), so two ticks can overlap when one send is slow.
- The notifier reads Expo push tickets only. It never fetches Expo push receipts, so a `DeviceNotRegistered` error that Expo reports only in a receipt never prunes a row.

The phone registers in three places (`apps/mobile/src/push/register.ts`):

- `registerForPush` posts `{ token, platform }` (`register.ts#L332-L371`). `BoardHome` calls it for every saved profile whenever the profile list loads or changes, which includes every cold start (`apps/mobile/src/features/board/BoardHome.tsx#L24-L38`).
- A native token rotation calls `syncRotation`, which asks Expo for the Expo token that matches the new native token and posts it to every registered profile (`register.ts#L197-L230`, `#L305-L307`). It retries 1, 2, 4 and 8 seconds later and again on each return to the foreground while the rotation is pending (`register.ts#L11`, `#L308-L310`).
- `unregisterPush` sends `DELETE` for every token the phone ever used with that profile (`register.ts#L438-L474`).

The phone does not refresh a registration that the host already accepted. A phone that is never cold started and never rotates its token posts nothing.

### A.2 The races

**Race 1: a stale failure deletes a fresh registration of the same token.** Expo can return the same Expo push token after the native device token changes, because `getExpoPushTokenAsync({ devicePushToken })` maps the new native token to the existing Expo token. The sequence on `0ac5a92b`:

```mermaid
sequenceDiagram
  participant N as Notifier.tick
  participant S as PushStore
  participant P as Phone
  participant E as Expo
  N->>S: list() returns {d1, T}
  N->>E: send to T (old native mapping)
  P->>S: POST {T} after rotation, add(d1, T)
  Note over S: row {d1, T} replaced by fresh row {d1, T}
  E-->>N: ticket DeviceNotRegistered for T
  N->>S: remove(T)
  Note over S: fresh row deleted, phone gets no push until its next cold start
```

The same loss happens when two ticks overlap and the earlier tick resolves after a re-registration.

**Race 2: one device key accumulates rows.** A rotation that yields a new Expo token `T2` leaves the old row `{d1, T1}` in place, because `add` filters by token only. The host then sends every notice to both rows. The old row leaves only when a ticket for `T1` says `DeviceNotRegistered`, and never when Expo reports that only in a receipt.

**Race 3: any paired device can delete another device's registration.** `DELETE /api/devices/push` removes by token alone. A viewer key that learns an owner phone's token can stop that phone's pushes.

### A.3 Source pattern

Buzz binds each push lease to an installation, a strictly increasing `generation` per lease address, and an endpoint. Acceptance rejects a replacement whose generation does not exceed the stored one ([`crates/buzz-db/src/store/push.rs#L295-L313`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/push.rs#L295-L313)). A queued wake joins the lease on the same installation, generation and endpoint hash, so a wake for a replaced lease finds nothing ([`push.rs#L1426-L1436`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/push.rs#L1426-L1436)). A permanent provider response disables "exactly the current endpoint generation", and a stale response is a no-op ([`push.rs#L1627-L1635`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/push.rs#L1627-L1635)). The lease carries a mandatory expiration as the backstop for leaks, with a default maximum of 30 days ([`docs/nips/NIP-PL.md`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/nips/NIP-PL.md)). The wake payload is a fixed reconnect instruction, and the client fetches content over its normal authenticated channel.

Infinite adopts the generation fence, the exact-generation removal, one registration per installation, and expiry. It does not adopt encrypted leases, subscriptions, or Buzz's executor protocol. Infinite's device key plays the role of the installation ID: one paired phone holds one device key.

### A.4 PushDevice v2 schema

```ts
export interface PushDevice {
  deviceId: string;            // the paired device key ID that registered (res.locals.deviceId)
  token: string;               // Expo push token, validated by isExpoToken on the route
  platform: "android" | "ios";
  generation: number;          // positive safe integer issued by this host, unique across the store
  addedAt: string;             // ISO 8601, time of this registration
  expiresAt: string;           // ISO 8601, addedAt + registration lifetime
}

export type PushTarget = Pick<PushDevice, "deviceId" | "token" | "generation">;
```

The file stays one sealed JSON array of rows under the same vault purpose, `push-devices`. A v2 row is a v1 row with two added fields. This keeps downgrade safe: the v1 parser at `push.ts#L16-L25` reads the four fields it knows and drops the rest, so an older host reads a v2 file without error.

The v2 parser accepts:

- `deviceId`, `token`, `platform`, `addedAt` exactly as v1 does. A row that fails these checks makes the whole file invalid, as today.
- `generation`: absent, or a safe integer of at least 1. Any other value makes the file invalid.
- `expiresAt`: absent, or a string that `Date.parse` accepts. Any other value makes the file invalid.
- Unknown fields: ignored, for forward compatibility.

A row without `generation` or `expiresAt` is a legacy row. Section A.9 defines how the host normalizes it.

### A.5 Store contract

```ts
export class PushStore {
  constructor(stateDir: string, key: Buffer, options?: { lifetimeDays?: number; now?: () => number });
  list(): PushDevice[];                                  // normalized rows, including expired ones
  targets(): PushTarget[];                               // unexpired rows, a snapshot for one send
  add(deviceId: string, token: string, platform: "android" | "ios"): PushDevice;
  removeIfExact(target: PushTarget): boolean;            // true only when that exact tuple was stored
  removeForDevice(deviceId: string, token: string): boolean;
  retainDevices(deviceIds: ReadonlySet<string>): number; // returns the number of rows removed
  migrate(): boolean;                                    // true when it rewrote the file
}
```

Every method reads the file, changes the array in memory, and writes it with `writeSealed` without an `await` in between. The host API is one Node process and the only writer of its state directory, so each method is atomic with respect to every other method. Every write also drops expired rows.

- **`add`** removes every row whose `deviceId` equals the caller's device ID, and every row whose `token` equals the new token. It appends a new row with the next generation, `addedAt = now`, and `expiresAt = now + lifetime`. It bumps the generation on every call, also when the same device posts the same token again. Race 1 needs this: a re-registration of the same token must get a generation that the in-flight snapshot does not hold.
- **`removeIfExact`** removes the row only when a stored row has the same `deviceId`, `token` and `generation`. Otherwise it writes nothing and returns `false`.
- **`removeForDevice`** removes the row with that `deviceId` and `token`, at any generation. It serves the explicit unregister route, where the phone does not know the generation.
- **`retainDevices`** removes rows whose `deviceId` is not in the given set. The host calls it once at startup with the device IDs in `config.tokens`. The `device-revoke` command takes effect at the next host restart (`packages/host/src/machine-cli.ts#L98-L104`), so the startup call covers every revoked device.
- **`migrate`** normalizes legacy rows (section A.9) and writes the file when anything changed. The host calls it once at startup, before `retainDevices`.
- **`remove(token)`** is deleted. No caller remains.

Store invariants, each checked by the simulator in section A.11:

- **P1** At most one row per `deviceId`.
- **P2** At most one row per `token`.
- **P3** Generations in the store are unique, and every generation that `add` issues is greater than every generation issued earlier by the same process.
- **P4** A removal driven by a send outcome never removes a row whose generation was issued after the send's snapshot.
- **P5** `targets()` never returns a row whose `expiresAt` is at or before `now`.
- **P6** A row that `add` returned stays in `targets()` until a later `add` supersedes it, its exact tuple fails, its device unregisters it, its device is revoked, or it expires.
- **P7** The file parses under the v1 parser at every step.
- **P8** Right after `migrate()`, every legacy row it keeps has `expiresAt` equal to the migration time plus the lifetime.

### A.6 The generation counter

The store keeps a process-local high-water mark `high`. When the store first reads the file, it sets `high` to the largest stored generation. `add` issues `++high`. `high` never decreases while the process runs.

The fence only needs uniqueness against snapshots that are still in flight. Snapshots live in notifier memory and die with the process. Within one process `high` grows without limit, so a generation is never reissued, even after the store becomes empty. After a restart no snapshot survives, and the first new generation exceeds every stored generation. A separate persisted counter file would add a second write and a second recovery case without making any reachable state safer. The simulator includes the mutant that derives the next generation from the stored rows alone. That mutant reissues generation 1 after an unregister empties the store, and invariant P4 catches it.

The design rests on one host API process per state directory. Every sealed store on the host already rests on the same assumption.

### A.7 Notifier contract

`Notifier.tick()` changes in three places:

1. It takes `const targets = this.store.targets()` in place of `this.store.list()`.
2. It builds a parallel array `sentTo: PushTarget[]` with one entry per message, in the same order as `messages`. The existing message order (sprite alerts, sessions, lifecycle, storage, main check, fuse, each crossed with every target) stays the same, so the index arithmetic for main check and fuse acknowledgement at `notifier.ts#L161-L172` stays valid.
3. For each ticket with `details.error === "DeviceNotRegistered"` it calls `this.store.removeIfExact(sentTo[i])`. It calls it once per distinct target per tick.

All other ticket errors keep today's behavior: they are logged as a set and remove nothing. A sender exception still returns before any removal. Reading Expo receipts stays out of scope. Expiry covers the rows that only a receipt would prune.

### A.8 Routes

`POST /api/devices/push` keeps its request schema `{ token, platform }`, strict, and its response `{ ok: true, push: boolean }`. It calls `add(deviceId, token, platform)`. Older phones need no change.

`DELETE /api/devices/push` keeps its request schema `{ token }`, strict, and its response `{ ok: true }`. It calls `removeForDevice(deviceId, token)` with the caller's device ID. A device can no longer delete another device's registration. It still answers `{ ok: true }` when nothing matched, so the response does not reveal whether another device holds the token. `unregisterPush` sends only tokens the phone registered through the same profile, so the phone sees no change.

### A.9 Expiry, migration and refresh cadence

A new host setting `push.registrationDays` sets the registration lifetime: an integer from 7 to 365, default 90. NIP-PL uses 30 days for the maximum lease. Infinite picks 90 because the shipped phone app refreshes only on a cold start, a token rotation, or a pending retry, and an owner who keeps the app in the background for a month must still get a `needs-you` push.

`migrate()` normalizes the file once at startup:

1. It gives each legacy row without `generation` the next generation, in array order.
2. It gives each legacy row without `expiresAt` the value `now + lifetime`. It does not use `addedAt + lifetime`, because that would expire every row older than the lifetime at the moment of the upgrade.
3. It keeps one row per `deviceId`: the row with the highest generation. In a file written by an older host the last row for a device is its newest, because v1 `add` appends.
4. It keeps one row per `token` by the same rule.
5. It drops expired rows.

Downgrade: an older host reads the v2 file, keeps the four v1 fields, and writes v1 rows on its next `add` or `remove`. A later upgrade runs `migrate()` again and gives those rows fresh generations and expiry. No downgrade step loses a registration.

The phone change is optional and separate. In `register.ts`, after a successful post for a profile, the app records the acceptance time with the accepted token. On each return to the foreground it posts the accepted token again for any profile whose acceptance is older than 7 days. This keeps an active phone far from the 90 day expiry. A phone without this change still refreshes on every cold start.

### A.10 Payload privacy

Part A adds nothing to the push payload. `data` keeps exactly `url` and the optional `machineId` in every message builder (`notifier.ts#L196`, `#L250`, `#L270`, `#L280`, `#L355`, `#L378`, `#L386`, `#L400`). The generation, the device ID and the token stay on the host. The phone fetches all detail over its authenticated connection after a tap (`apps/mobile/src/push/handler.ts#L18-L32`). Part A does not change what `push.detail` puts in the title and body. Moving every notice to a fixed text in the NIP-PL style is a separate product decision and is listed under open questions.

### A.11 Tests for Part A

All checks run on an enrolled cloud runner through `npm run check` or `python3 scripts/cloud-check.py -- COMMAND ARG...`.

**Seeded simulator `tests/push-store-sim.test.ts` (new).** The simulator prints its seed and runs 2,000 steps per seed over 3 device IDs, 4 tokens and a fake clock. Operations:

- `add(device, token)` through the store. The model stores the returned row.
- `snapshot`: the notifier starts a send. The model stores `targets()` as one in-flight snapshot. Up to three snapshots overlap.
- `resolve(snapshot)`: each target of the snapshot fails with `DeviceNotRegistered` with probability one half, and the simulator calls `removeIfExact` for each failure.
- `unregister(device, token)` through `removeForDevice`.
- `revoke(device)` through `retainDevices` with that device left out.
- `advance(clock)` by 0 to 40 days.
- `restart`: a new `PushStore` on the same file and key. In-flight snapshots are dropped, as notifier memory is.
- `downgradeWrite`: the file is rewritten as an older host would write it, through the v1 parser and zero to two v1 `add` calls that the model counts as adds, then `migrate()` runs.

After every step the simulator checks P1 through P8 against the model. Each mutant below runs under the same seeds and must produce a failing invariant with a printed seed:

| Mutant | Change | Caught by |
| --- | --- | --- |
| M1 | `removeIfExact` matches on `token` only | P4 |
| M2 | `add` keeps other rows of the same `deviceId` | P1 |
| M3 | `add` keeps the old generation when `deviceId` and `token` match | P4 |
| M4 | the next generation is `max(stored) + 1` with no process high-water mark | P4, after an unregister empties the store |
| M5 | `targets()` returns expired rows | P5 |
| M6 | `migrate()` sets `expiresAt = addedAt + lifetime` | P8 |
| M7 | `removeForDevice` ignores `deviceId` | P6 |
| M8 | `migrate()` keeps the first row per device | P6 |

**Example tests (extend `tests/push.test.ts`).**

- The race 1 replay: a sender that awaits a gate, a re-registration of the same token while the gate is closed, then a `DeviceNotRegistered` ticket. The fresh row survives. On `0ac5a92b` this test fails.
- Overlapping ticks: two ticks in flight, the later re-registration survives both resolutions.
- Payload keys: every message's `data` has only `url` and optionally `machineId`.
- Main check and fuse acknowledgement still map tickets to the right notice with 2 targets.

**Route tests (extend `tests/push-routes.test.ts`).**

- A second `POST` from the same device with a new token leaves one row, with the new token and a higher generation.
- `DELETE` from a viewer for the controller's token answers `{ ok: true }` and leaves the controller's row.
- The request and response shapes stay byte-compatible with the current phone client.
- Startup with a v1 file containing two rows for one device keeps the newer row and gives it an expiry 90 days out.
- Startup after a device is removed from `config.tokens` drops that device's row.

## Part B: safe CI signal ingestion

### B.1 Current state

- `signalKinds` already lists `ci-failure` (`packages/host/src/signals/types.ts#L1`). The signal carries optional `commit`, `runId`, `workflow`, `checkName` and `branch` (`types.ts#L13-L22`). `SignalService.recordAll` validates and seals it (`packages/host/src/signals/service.ts#L231-L273`). `addToPendingWake` coalesces CI signals by `checkName` and `commit` (`types.ts#L43-L74`). `wakeLine` renders `checkName`, `workflow` and `branch` into the run objective (`packages/host/src/goal-standing.ts#L63-L70`).
- Nothing records a `ci-failure` signal. The only producers are `recordScan` for the base branch scanner (`server.ts#L276-L277`) and the owner route `POST /api/projects/:id/signals`, which records only `owner` signals (`server.ts#L1857-L1869`). `docs/teams.md` says so at the `ci-failure` bullet of "Project signals".
- A standing goal drops any signal whose `runId` is one of its own cycles' runs or a run of the same goal (`packages/host/src/goals.ts#L940-L944`). A routine drops signals whose `runId` belongs to one of its goals (`packages/host/src/routines.ts#L310-L322`). A signal with no `runId` passes both filters.
- The signal key memory records one key once per project and kind for 30 days (`service.ts#L276-L294`).
- Every `/api` route requires a paired device key (`server.ts#L630-L641`). Device roles are `owner`, `controller` and `viewer` (`packages/host/src/config.ts#L173`). MCP connector credentials must differ from device keys and are not accepted on `/api` (`config.ts#L401`).
- `scripts/cloud-revision.py` publishes a GitHub commit status per SHA for one enrolled repository. A job ends as `success`, `failure` or `error` (`scripts/cloud-revision.py#L627-L759`). `failure` means the launcher exited non-zero with a verified receipt (`#L716-L720`). `error` covers launcher exceptions, a missing receipt, the retry limit and the two hour stop (`#L659-L667`, `#L721-L726`). A superseded revision gets an `error` status (`docs/cloud-revision-controller.md`). Admission waits and preemptions are not terminal and do not count as attempts (`#L499-L500`, `#L731-L748`). The enrollment digest covers a fixed list of keys (`#L152-L156`).

### B.2 What stays unchanged

- **`BaseScanner`** (`packages/host/src/outcome-scan.ts#L272`) keeps its code and behavior. The CI adapter observes scans through the existing `onApplied` fan-out in `server.ts#L276`, beside `signals.recordScan` and `recordHindsightFromScan`. A failure in the adapter's observer is caught there and never affects the scan.
- **The main check** keeps its code and behavior. `docs/teams.md` states: "The main check never starts an agent, never writes a project signal, and never changes a session, a routine or a team." The CI adapter does not read main check records, and the main check does not call the adapter. A guard test in section B.17 asserts this.
- **Consumers** keep their code. Goals and routines read `ci-failure` signals through `wakeOn` exactly as they read the other kinds, with the same gates, `wakeMinGapMinutes`, and `maxFailedCycles` hold (`goal-standing.ts#L7`).
- **The wake rule** from `docs/superpowers/specs/2026-11-14-wake-primitives-design.md` holds: a source records, a consumer decides, and only the host starts work. A CI report never starts an agent.

### B.3 Overview

```mermaid
flowchart LR
  CR["cloud-revision worker"] -- "signed report" --> R["POST /ci/v1/report"]
  O["owner device"] -- "device key" --> RO["POST /api/projects/:id/ci-signals"]
  R --> G["CiSignalIngest gates"]
  RO --> G
  BS["BaseScanner onApplied"] --> H["ci_base_commits"]
  H --> G
  G -- "one evidence transaction" --> S["project_signals + ci state"]
  S --> GO["standing goals and routines read wakeOn"]
```

A new module `packages/host/src/signals/ci-ingest.ts` holds `CiSignalIngest`. It owns a new evidence module `ci-signals` and records through `SignalService`.

### B.4 Configuration

A new optional top-level host setting. Host configuration is an owner file, so a repository or an agent cannot turn the feature on. The feature is off when the key is absent.

```jsonc
"ciSignals": {
  "allowSameIdentity": false,     // see B.6
  "maxConsecutive": 3,            // 1 to 10
  "minGapMinutes": 30,            // 0 to 1440
  "projects": [
    {
      "projectId": "PROJECT_ID",
      "checks": [
        { "workflow": "cloud-revision", "checkName": "STATUS_CONTEXT" }
      ],
      "producers": [
        { "id": "PRODUCER_ID", "secretFile": "SECRET_FILE", "enrollmentSha256": "ENROLLMENT_DIGEST_64_HEX" }
      ]
    }
  ]
}
```

Schema rules:

- `projectId` names a configured project. Its effective source, as `RepoEnrollmentService` reports it in `RepoEnrollmentView.source` (`packages/host/src/repo-enrollment.ts#L35-L49`), must be `{ mode: "github", repository, baseBranch }`. The repository and the base branch come from there and are not repeated here.
- `checks` lists 1 to 16 `{ workflow, checkName }` pairs. Each string passes the existing CI field rule: 1 to 200 characters, no control characters (`service.ts#L73-L74`). The pairs are distinct.
- `producers` lists 0 to 4 producers with distinct `id` values matching `^[a-z0-9][a-z0-9-]{0,63}$`.
- `secretFile` must be a regular file, not a symlink, owned by the host user, with no group or other permission bits, and at least 32 bytes. It must not sit inside any project path, the team workspace, or a teamwork directory. The host checks this at startup. A producer whose secret fails a check is disabled, and the owner read names the reason. The host never starts with a partly checked producer.
- `enrollmentSha256` is the producer's enrollment digest. For the cloud-revision bridge it is the controller's `config_digest` (`cloud-revision.py#L152-L156`).

### B.5 Wire contract

**Signed producer route.** `POST /ci/v1/report`, mounted before the `/api` device key middleware and outside `/api`. It reads the raw body with a 8 KiB limit. Headers:

```text
X-Infinite-CI-Producer: PRODUCER_ID
X-Infinite-CI-Timestamp: UNIX_SECONDS
X-Infinite-CI-Signature: v1=HEX_HMAC_SHA256
```

The signature is `HMAC-SHA256(secret, "infinite-ci-v1\n" + producer + "\n" + timestamp + "\n" + hex(SHA-256(rawBody)))`. The host compares with `timingSafeEqual`.

**Owner route.** `POST /api/projects/:id/ci-signals` with `requireRole(["owner"])` and the same body. The host treats the report as producer `owner` and skips the signature and enrollment digest checks. Every other gate applies.

**Report body**, strict JSON:

```ts
type CiReport = {
  v: 1;
  reportId: string;                 // UUID chosen by the producer, for its own logs
  projectId: string;
  repository: string;               // "OWNER/REPO", githubRepositorySchema
  ref: string;                      // "refs/heads/" + branch, gitBranchSchema after the prefix
  headSha: string;                  // 40 or 64 lowercase hex
  workflow: string;
  checkName: string;
  executionAttempt: number;         // integer 1 to 1000
  conclusion: "failure" | "success" | "cancelled" | "timed_out" | "skipped" | "neutral"
            | "stale" | "startup_failure" | "action_required" | "error" | "superseded";
  failureClass?: "check-failed";    // required when conclusion is "failure", refused otherwise
  completedAt: number;              // unix seconds
  enrollmentSha256?: string;        // required on the signed route, refused on the owner route
};
```

The body has no `runId`, `branch` or free text field. A body that carries one is refused with 400. The host derives the run and the branch itself.

**Responses.**

| Status | Body | Producer action |
| --- | --- | --- |
| 200 | `{ outcome: "recorded", signalId }` | done |
| 200 | `{ outcome: "duplicate", signalId }` | done |
| 200 | `{ outcome: "suppressed", reason: "revision-recorded" \| "streak-limit" }` | done |
| 200 | `{ outcome: "ignored", reason: "not-terminal-failure" \| "superseded" }` | done |
| 200 | `{ outcome: "cleared" }` | done |
| 400 | `{ code: "invalid-report" }` | drop, log |
| 401 | `{ code: "unauthenticated" }` | drop, log |
| 403 | `{ code: "ci-signals-off" \| "project-not-enrolled" \| "repository-mismatch" \| "ref-not-base" \| "check-not-allowed" \| "enrollment-mismatch" \| "same-identity" }` | drop, log |
| 404 | none | the route is not mounted when `ciSignals` is absent |
| 409 | `{ code: "revision-unknown", retryAfterSeconds: 60 }` | retry |
| 410 | `{ code: "signal-gone" }` | drop |
| 413 | none | drop |
| 429 | `{ code: "cooldown" \| "rate-limited", retryAfterSeconds }` | retry after the given time |
| 503 | `{ code: "evidence-unavailable" \| "signal-inbox-full" \| "attribution-unavailable" }` | retry |

### B.6 Authorization

- Only two callers can report: an owner device, and a configured producer that signs with its secret. The `controller` device role is a phone role for sessions and has no access to either route.
- An agent cannot forge a report. Agents hold no device key and no producer secret. MCP connector credentials fail the `/api` device check, and the signed route accepts no bearer credential at all.
- Separate execution identity is the default requirement. When the host has no `teams.commandPrefix`, agents run as the host user and can read any file the host can read, including producer secrets. In that configuration the host refuses every report with 403 `same-identity` unless `ciSignals.allowSameIdentity` is `true`. The owner read shows the trust mode.
- The timestamp must be within 300 seconds of host time. A replay inside that window reaches the dedup key and records nothing new.
- Each producer has a token bucket of 120 requests per minute. Excess requests get 429 `rate-limited` before signature work. The host logs the first failed signature per producer per hour.
- The relay and remote access paths do not carry `/ci/v1/report` or the owner CI routes.

### B.7 Processing order

`CiSignalIngest.report(input)` runs these gates in this order. The first gate that decides returns. Every gate before step 11 is read-only, so a refused report changes no state.

| Step | Gate | Result when it holds |
| --- | --- | --- |
| 1 | `ciSignals` absent | 404 |
| 2 | rate limit, then signature and timestamp (signed route) | 429 or 401 |
| 3 | body schema | 400 |
| 4 | project in `ciSignals.projects`, producer listed for it, enrollment digest equal | 403 |
| 5 | effective source is GitHub, `repository` equal, `ref` equal to `refs/heads/` plus `baseBranch`, `{ workflow, checkName }` listed | 403 |
| 6 | same identity without `allowSameIdentity` | 403 |
| 7 | conclusion filter (B.8) | 200 ignored |
| 8 | revision currency (B.9) | 200 ignored or 409 |
| 9 | `success` at the current head | reset streak (B.11), 200 cleared |
| 10 | dedup key known | 200 duplicate, or 410 when the earlier signal is no longer kept |
| 11 | revision limit, streak limit, cooldown (B.11) | 200 suppressed or 429 |
| 12 | attribution read (B.10) fails | 503 |
| 13 | record signal and state in one transaction | 200 recorded, or 503 |

### B.8 Terminal failure filter

The host records a signal only for `conclusion: "failure"` with `failureClass: "check-failed"`. That class means the check's own command ran to completion on the revision and reported failure.

- `success` resets the check's streak at step 9 and records nothing.
- Every other conclusion returns `ignored` with reason `not-terminal-failure` and changes nothing. This covers `cancelled`, `superseded` and `stale` runs, `timed_out` and `startup_failure`, and `error`, which is how cloud-revision reports a busy guest, an unreachable runner, a missing receipt, a launcher exception, the retry limit and the two hour stop.

The producer is the first filter and the host is the second. A producer that sends an infrastructure error as `failure` breaks its contract. The host still bounds the effect through the limits in B.11.

### B.9 Revision currency and supersession

The adapter keeps `ci_base_commits`, filled from each applied base scan. For every `AppliedScan` it records the scan's commits with increasing positions and marks `scan.head` as the current head of the project. After a scan that is not continuous (`continuous: false`), it deletes the project's older rows first, because their lineage relative to the new head is unknown. It keeps the newest 2,000 commits per project.

- `headSha` equals the current head: the report is current.
- `headSha` is a known older commit: `ignored` with reason `superseded`. A newer head exists, and its own CI result decides.
- `headSha` is unknown: 409 `revision-unknown`. The mirror has not fetched the commit yet, or the observer write failed. The producer retries. Recording an unknown revision would skip attribution, because the scan that names its landing has not run.

### B.10 Attribution

The host derives `runId`. The report cannot set it.

- When the adapter observes a scan, it reads `scan.recorded`, the landing and revert signals that scan recorded with their `runId` and `commit` (`service.ts#L206-L218`). It stores each landing's `runId` on the `ci_base_commits` row of the landed commit.
- At step 12 the adapter reads the row for `headSha`. A stored `runId` becomes the signal's `runId`. A row with no run leaves the signal unattributed.
- The goal and routine filters then drop the signal for the goal or routine whose run landed the commit, exactly as they drop a `revert` of their own run. Other goals and routines that read `ci-failure` still see it.
- If the read fails, the host answers 503 and records nothing. An unattributed record of an attributable failure would wake the goal that caused it.

### B.11 Dedup and loop suppression

Three tuples:

- The **check tuple** `C = (projectId, repository, ref, workflow, checkName)`.
- The **revision tuple** `R = C + headSha`.
- The **attempt tuple** `A = R + producer + enrollmentSha256 + executionAttempt`.

**Dedup key.** The signal key is `"ci1:" + hex(SHA-256(join("\u0000", producer, enrollmentSha256 or "", repository, ref, headSha, workflow, checkName, String(executionAttempt))))`. It is 68 printable characters, inside the 200 character key limit (`service.ts#L11`). The existing key memory then records each attempt tuple once per project and kind for 30 days. A repeated delivery of the same attempt returns `duplicate` with the earlier signal.

**Limits**, checked at step 11 in this order:

1. **Revision limit.** The host records at most one signal per revision tuple. A later attempt on the same revision raises the stored `max_attempt` and returns `suppressed` with reason `revision-recorded`. A failed retry of the same commit carries no new information for a consumer.
2. **Streak limit.** The host counts recorded signals per check tuple since the last reset. When the count reaches `maxConsecutive` (default 3), it sets the check to held and returns `suppressed` with reason `streak-limit` for every later failure. A `success` report at the current head, or the owner reset route, clears the count and the hold. This bounds the loop where a goal wakes on a failure, delivers a change that does not fix it, and wakes again on the next failing head, whether or not those heads are attributed.
3. **Cooldown.** When the last recorded signal for the check tuple is less than `minGapMinutes` old (default 30), the host returns 429 `cooldown` with the remaining seconds. The producer retries. A retry after main has moved returns `superseded`, so the cooldown never records a stale revision. A host clock that moved backward keeps the cooldown in force until the clock passes the recorded time plus the gap.

The consumers add their own layers on top: `wakeMinGapMinutes` between woken cycles (default 5), coalescing in `addToPendingWake`, and the `repeated-failures` hold after 3 failed cycles. These stay unchanged.

**Owner reset.** `POST /api/projects/:id/ci-signals/reset` with `requireRole(["owner"])` and body `{ requestId: uuid, workflow, checkName }` clears the streak and the hold for one check tuple. It is idempotent by `requestId`.

### B.12 Durable state

The evidence module `ci-signals`, version 1, registers with the same `EvidenceStore` as `signals`. Identifiers that could link a project use `tx.index` blind indexes, and content uses `tx.seal`, as `signals/service.ts` does.

```sql
CREATE TABLE ci_base_commits (
  project_ref TEXT NOT NULL,              -- tx.index("project", projectId)
  commit_ref  TEXT NOT NULL,              -- tx.index("commit", projectId || NUL || commit)
  position    INTEGER NOT NULL,           -- larger is newer within the project
  sealed      TEXT NOT NULL,              -- { projectId, commit, runId? }
  PRIMARY KEY (project_ref, commit_ref)
) WITHOUT ROWID;
CREATE INDEX ci_base_commits_by_position ON ci_base_commits (project_ref, position);

CREATE TABLE ci_heads (
  project_ref TEXT PRIMARY KEY,
  commit_ref  TEXT NOT NULL,
  at          TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE ci_checks (
  check_ref        TEXT PRIMARY KEY,      -- tx.index("ci-check", C joined with NUL)
  project_ref      TEXT NOT NULL,
  streak           INTEGER NOT NULL DEFAULT 0 CHECK (streak >= 0),
  held_at          TEXT,
  last_recorded_at TEXT,
  sealed           TEXT NOT NULL          -- { projectId, repository, ref, workflow, checkName, lastSignalId? }
) WITHOUT ROWID;

CREATE TABLE ci_revisions (
  revision_ref TEXT PRIMARY KEY,          -- tx.index("ci-revision", R joined with NUL)
  check_ref    TEXT NOT NULL,
  signal_id    TEXT,                      -- set when this revision recorded a signal
  max_attempt  INTEGER NOT NULL CHECK (max_attempt >= 1),
  at           TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX ci_revisions_by_at ON ci_revisions (at);

CREATE TABLE ci_reports (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_ref TEXT NOT NULL,
  at          TEXT NOT NULL,
  outcome     TEXT NOT NULL,              -- recorded, duplicate, suppressed, ignored, cleared, refused
  sealed      TEXT NOT NULL               -- { projectId, producer, headSha, workflow, checkName, executionAttempt, conclusion, reason? }
);
CREATE INDEX ci_reports_by_project ON ci_reports (project_ref, seq);

CREATE TABLE ci_resets (
  request_id TEXT PRIMARY KEY,
  at         TEXT NOT NULL
) WITHOUT ROWID;
```

**Atomic record.** `SignalService.recordAll` gains an optional second argument `{ within?: (tx: EvidenceTx, results: RecordResult[]) => void }`. It runs `within` inside the same `tryWrite` after the inserts. When `within` throws, the transaction rolls back and the call returns `unavailable`. The adapter uses it at step 13: it inserts the signal, then updates `ci_checks.streak`, `last_recorded_at`, `held_at`, and `ci_revisions.signal_id` in the same transaction. A recorded `ci-failure` signal therefore exists exactly when the state counts it. Ingestion outcomes other than `recorded` append to `ci_reports` in a separate write that may fail without effect on the decision.

**Retention.** `sweep` deletes `ci_revisions`, `ci_reports` and `ci_resets` rows older than 30 days, the same period as signal key memory, and caps `ci_reports` at 2,000 rows. `ci_checks` rows stay until their check leaves the configuration. Removing a project or check from `ciSignals.projects` deletes its rows at the next startup.

**Unavailable store.** While the evidence store or either module is not ready, every report that passes steps 1 to 7 gets 503 and the observer skips the scan. The producer retries. Readers wait, as they do for other signals.

**Halt.** A halt does not block recording. A signal starts nothing, and a paused goal reads nothing until it resumes, as `docs/teams.md` already says for every kind.

### B.13 Signal content and wake text

The recorded `SignalInput` is:

```ts
{ projectId, kind: "ci-failure", key: dedupKey, commit: headSha, branch: baseBranch,
  workflow: configuredWorkflow, checkName: configuredCheckName, runId?: derivedRunId }
```

`workflow` and `checkName` come from the matched configuration entry and not from the body, so the only text that reaches `wakeLine` and the run objective is text the owner wrote in host configuration. The signal holds no log line, no test name and no output.

### B.14 Owner read

`GET /api/projects/:id/ci-signals` with `requireRole(["owner"])` returns:

```ts
{
  enabled: boolean;
  trust: "separate-identity" | "same-identity-allowed" | "same-identity-refused";
  producers: { id: string; ready: boolean; reason?: string }[];
  head?: string;                                          // current scanned base head
  checks: { workflow: string; checkName: string; streak: number; held: boolean;
            lastRecordedAt?: string; lastSignalId?: string }[];
  recent: { at: string; outcome: string; reason?: string; producer: string; headSha: string;
            workflow: string; checkName: string; executionAttempt: number; conclusion: string }[]; // newest 50
}
```

No push event is added in this slice. A held check shows in the owner read, and the main check, when enabled, already tells the owner when main fails.

### B.15 cloud-revision bridge

The bridge is optional and lives in a new helper `scripts/cloud-revision/signal.py`, installed with the other helpers. The enrollment JSON gains one optional block:

```jsonc
"ciSignal": {
  "url": "https://HOST_API_ORIGIN/ci/v1/report",
  "producer": "PRODUCER_ID",
  "projectId": "PROJECT_ID",
  "workflow": "cloud-revision",
  "secretFile": "SECRET_FILE"
}
```

- `config_digest` keeps its fixed key list (`cloud-revision.py#L153`), so adding or changing `ciSignal` does not change the digest, the status context pin, or the state directory. `checkName` is the enrollment's `context`.
- `load_config` checks `secretFile` with the same rules as `webhookSecretFile`. `url` must use `https`, or `http` to a loopback address.
- When `run_job` publishes a terminal `failure` for a job that is not superseded, it sets `job["ciSignal"] = { "state": "pending", "conclusion": "failure", "attempt": verification_attempts(job), "tries": 0 }` in the same `atomic_json` write that records `publishedResult`. It does the same with `"conclusion": "success"` for a published `success`, including one reused from an identical tree.
- It sets nothing for `error`, for a superseded job, for an admission wait, or for a preemption. Those outcomes never reach the host.
- Each worker pass sends pending reports outside the queue lock, then records the response under the lock. A 200 sets `state` to `delivered` with the outcome. A 409, 429, 503, or a network error schedules a retry with a delay that starts at 30 seconds and doubles to 30 minutes, honoring `retryAfterSeconds`. A 400, 401, 403, 404, 410 or 413 sets `state` to `dropped` with the status. A report still pending 24 hours after its first try is dropped. A job that becomes superseded before delivery drops its pending report without sending.
- The report's `enrollmentSha256` is `config_digest(config)`, and `ref` is the job's base ref. A pull request head never produces a report, because the host accepts only the base branch.

### B.16 Mapping for a later GitHub Actions adapter

This slice ships no GitHub Actions adapter. A later adapter must use this mapping and the same route:

| GitHub field | Report field |
| --- | --- |
| `workflow_run.head_sha` or `check_run.head_sha` | `headSha` |
| `workflow_run.run_attempt` | `executionAttempt` |
| `workflow_run.name`, `check_run.name` | `workflow`, `checkName`, matched against the allowlist |
| conclusion `failure` | `failure` with `failureClass: "check-failed"` |
| conclusion `success` | `success` |
| `cancelled`, `timed_out`, `startup_failure`, `action_required`, `neutral`, `skipped`, `stale` | sent as is and ignored |

Workflow and check names in GitHub come from files in the repository, which agents can change. The allowlist match in step 5 keeps such names out of signals, because the recorded names come from host configuration.

### B.17 Tests for Part B

**Seeded simulator `tests/ci-signal-sim.test.ts` (new).** It prints its seed and runs 1,500 steps per seed on a real `EvidenceStore` in a temporary directory, with a fake clock and a fake scan source. Operations:

- `scan`: advance the base head by 1 to 3 commits. With probability one quarter the last commit is a landing of one of 3 runs. With probability one twentieth the scan is not continuous.
- `report`: a random report. The head is current, older, or unknown. The conclusion is drawn from all eleven values. The attempt is 1 to 3. The check is allowed or not. The signature is valid, wrong, or stale. The producer and enrollment digest match or not.
- `redeliver`: repeat an earlier report byte for byte.
- `reset`: the owner reset for a random check.
- `advance`: move the clock by 0 to 90 minutes, or backward by up to 10 minutes.
- `fault`: make the next evidence write throw, before or inside `within`.
- `restart`: build a new `SignalService` and `CiSignalIngest` on the same store.

Invariants checked after every step:

- **C1** Every recorded `ci-failure` came from a report with `conclusion: "failure"` and `failureClass: "check-failed"`.
- **C2** Every recorded signal's `commit` was the current scanned head at the moment of recording.
- **C3** Each revision tuple has at most one recorded signal.
- **C4** Between resets, each check tuple has at most `maxConsecutive` recorded signals.
- **C5** Two recorded signals on one check tuple are at least `minGapMinutes` apart by the host clock.
- **C6** A recorded signal's `runId` equals the landing run of its commit in the scan model, and is absent when the commit has no landing.
- **C7** A report refused at steps 1 to 6 leaves every `ci-signals` table and `project_signals` unchanged.
- **C8** `ci_revisions.signal_id`, `ci_checks.streak` and the set of recorded `ci-failure` signals agree after every step, including after a fault and a restart.
- **C9** A redelivered attempt returns `duplicate`, `suppressed` or `ignored`, and adds no signal.
- **C10** When every gate allows it, the first failing report at the current head of an allowed check records a signal.

Mutants, each required to fail an invariant with a printed seed:

| Mutant | Change | Caught by |
| --- | --- | --- |
| B1 | `cancelled` treated as `failure` | C1 |
| B2 | currency check skipped | C2 |
| B3 | revision limit removed | C3 |
| B4 | streak not enforced | C4 |
| B5 | streak reset on a `success` for a superseded head | C4 |
| B6 | cooldown removed | C5 |
| B7 | `runId` taken from an extra body field | C6 |
| B8 | signature check skipped | C7 |
| B9 | state update written in a second transaction | C8, after a fault between the writes |
| B10 | dedup key omits `checkName` | C10, two checks failing on one head |
| B11 | unknown head recorded unattributed | C6 |

**Route tests `tests/ci-signal-routes.test.ts` (new).**

- `/ci/v1/report` answers 404 without `ciSignals`.
- An owner device bearer key without a signature gets 401 on `/ci/v1/report`. A `controller` and a `viewer` key get 403 on the owner CI routes. An MCP connector credential gets 401.
- A body with `runId`, `branch`, or any unknown field gets 400. A body over 8 KiB gets 413.
- A secret file with group read permission disables its producer at startup, and the owner read names the reason.
- Without `teams.commandPrefix` and without `allowSameIdentity`, a valid report gets 403 `same-identity`.
- The relay refuses all three CI routes.

**Consumer tests (extend `tests/standing-goals.test.ts`).** A standing goal with `wakeOn: ["ci-failure"]` gets no pending wake for a CI signal attributed to its own cycle's run, and gets one for an unattributed signal. A routine behaves the same way through `runsOfGoals`.

**Unchanged components.** `tests/outcome-signals.test.ts` and `tests/main-check-sim.test.ts` keep passing without edits. A new guard in `tests/main-check-sim.test.ts` gives the main check a `SignalService` spy and asserts that a failing and a passing main check record no signal.

**Atomicity (extend `tests/signals.test.ts`).** `recordAll` with a `within` that throws records nothing and returns `unavailable`.

**Bridge (extend `tests/cloud-revision.test.ts`).** A `failure` produces one signed report with `executionAttempt` equal to `verification_attempts(job)`. An `error`, a superseded job, an admission wait, the retry limit, and the two hour stop produce no report. A reused `success` produces a `success` report. A 409 schedules a retry, a 403 drops the report, and a report pending for 24 hours is dropped. Adding `ciSignal` leaves `config_digest` unchanged.

## Rollout

1. **A1.** `PushStore` v2, notifier fence, route changes, startup `migrate` and `retainDevices`, `push.registrationDays`, simulator and tests.
2. **A2.** Phone foreground refresh after 7 days. Optional, and independent of A1.
3. **B1.** `SignalService.recordAll` `within` hook, the `ci-signals` evidence module, `CiSignalIngest`, the observer in `server.ts`, the three routes, the owner read, simulator and tests. Off by default.
4. **B2.** The cloud-revision bridge and its tests.
5. **Docs.** Update the `ci-failure` bullet in `docs/teams.md` "Project signals", which says nothing records one yet. Add a CI signals section to `docs/teams.md` next to "Main check" that restates that the main check stays separate. Add the bridge to `docs/cloud-revision-controller.md`. Add the producer trust model to `docs/security.md`. Document `push.registrationDays` and the narrower unregister route next to the push settings.

## Decisions and open questions

Decisions in this design:

1. The device key is the installation identity. A device key shared by two phones keeps only the phone that registered last. Pairing gives each phone its own key (`machine-cli.ts#L86-L97`), so this changes nothing for a correctly paired host.
2. The generation counter is a process-local high-water mark over persisted row generations (A.6). It needs no new file and keeps the v1 file format readable.
3. CI ingestion accepts the base branch only. Run branches and pull request heads already run the team's configured checks inside the run.
4. The host derives attribution and check names. A report cannot set `runId`, `branch` or any text.

Open questions, each with the default this design takes:

1. Should the registration lifetime be 30 days as in NIP-PL? Default: 90 days, configurable from 7 to 365, until the phone foreground refresh (A2) has shipped for one release.
2. Should a held check send a push? Default: no new push event; the owner read shows the hold.
3. Should every push move to a fixed wake text with no session title, as NIP-PL requires? Default: out of scope here; `push.detail: "minimal"` stays the default.
4. Should the notifier read Expo receipts to prune rows sooner? Default: no; expiry bounds stale rows.

## Cross-spec touchpoints

- **Item 3, `docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`.** The push generation is one instance of a captured authority generation with exact-tuple removal. When that design adds an enrollment generation, `CiSignalIngest` records it in `ci_checks` and resets streak and hold state when the generation changes, so a re-enrolled repository starts clean.
- **Item 4, `docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`.** Both simulators here can emit `ConformanceTracer` steps under machine names `push-registration` and `ci-ingest` once that tracer exists. Neither part depends on it.
- **Item 5, durable external effects and change hints.** The bridge's pending report is a durable external effect with a retry schedule and a terminal state in the controller's job record. Project signals stay off the remote topic allowlist, as the companion research recommends.
- **Item 7b, remote v2 device enrollment.** Push rows key on `deviceId`. A remote v2 per-device key must keep a stable device ID, or `migrate` must map old IDs to new ones, so registrations survive the upgrade.
- **Item 7c, `docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md`.** CI ingestion writes no audit entry in this slice. If that design adds an audit chain, an owner reset of a CI check is a candidate entry through `appendInTx` inside the reset transaction.
