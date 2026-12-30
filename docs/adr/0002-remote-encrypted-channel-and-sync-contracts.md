# ADR-0002: Remote Encrypted Channel, Wire Contracts, and Data-Only Rendering

- **Status**: Accepted
- **Scope**: `packages/remote/`

## Context

`@infinite/remote` is shared by the React Native phone app and the Node host clients. It implements the end-to-end encrypted WebSocket channel, incremental session-list sync, data-only Markdown/Mermaid parsing and deterministic graph layout, memory wire contracts, and Workspace Understanding schemas.

## Decisions

### 1. Encrypted WebSocket channel (`infinite-remote-v2`), forward secrecy, no-replay, and callback isolation
- **Protocol v2 handshake and forward secrecy**: `infinite-remote-v2` supersedes the v1 pre-shared-key handshake. Each connection performs a three-message SIGMA handshake (`ClientHelloV2`, `ServerHelloV2`, `ClientAuthV2`) combining ephemeral X25519 key agreement with mutual Ed25519 transcript signatures bound to `machineId`, `deviceId`, both static public keys, both random nonces, and both ephemeral public keys. HKDF-SHA-256 derives separate client and server AES-256-GCM write keys from the X25519 shared secret and transcript hash. Both peers reject all-zero X25519 outputs, non-canonical field encodings, and all eight small-order Ed25519 torsion points, and zeroize ephemeral private keys and shared secrets right after key derivation.
- **Public-key host registry and downgrade latch**: Hosts store only Ed25519 public keys and `minProtocolVersion` in `config.devices` and `stateDir/remote/device-registry.sealed`, keeping host configuration free of device bearer secrets. Legacy v1 clients upgrade in place via `POST /api/devices/self/upgrade-v2`; the first verified `ClientAuthV2` durably latches `minProtocolVersion = 2` before opening the cipher channel and refuses later v1 handshakes with `downgrade-refused`.
- **Token-free inner frames and loopback bridge**: Encrypted v2 inner payloads omit raw bearer `token` strings. The host binds each authenticated v2 connection to an ephemeral in-memory capability (`RemoteLoopbackBridge`) accepted only on loopback sockets without an `Origin` header, resolving `(deviceId, role)` live against `HostDeviceRegistry` so revocation closes active channels and streams within 1 second.
- **Authorized device enrollment (`infinite-enroll-v1`)**: New devices generate their own Ed25519 private keys locally in secure storage and pair via single-use 120-second enrollment tickets (`POST /api/devices/enrollments`), `infinitepair://` QR URIs, X25519 ephemeral encryption over the existing blind relay, a 6-digit HKDF-SHA-256 Short Authentication String (SAS), and dual consent prior to atomic public-key commit.
- **Hex framing and shared vectors**: Wire encoding uses lowercase hex instead of Node `Buffer` or native base64 APIs so `@noble/*`, `nodeRemoteCrypto`, and Swift `CryptoKit` share exact byte-for-byte vectors in `packages/remote/test-vectors/remote-v2.vectors.json` and `packages/remote/test-vectors/enroll-v1.vectors.json`.
- **On-demand connect, never replay**: `createRemoteClient` connects on demand on explicit calls only. Disconnected terminals, pending requests, and uncertain input are never replayed automatically. `RemoteTerminal.send` is not a delivery receipt; callers correlate terminal receipts and refusals by `requestId`. Terminal messages preserve the host gateway's input and lease rules.
- **Send-order identity allocation**: Because readiness and `AbortSignal` cancellation can settle out of arrival order, replay-protected request IDs are allocated strictly in actual send order after readiness settles. Locally canceled reads may still produce a response from the runner and are ignored when no longer in `pending`.
- **Callback isolation**: Errors thrown by application callbacks (`onMessage`, `onEvent`, `onClose`) are caught and isolated so renderer bugs never tear down channel integrity.
- **Upgrade headers across runtimes**: Cloudflare Access service tokens (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) are checked by Cloudflare before reaching the relay. Because React Native reads WebSocket upgrade headers from the third constructor argument and Node reads them from the second (each ignoring the other, while browsers cannot send upgrade headers), `createRemoteClient` passes `{ headers }` in both positions.

### 2. Incremental session-list sync (`sessionListReader`)
- Clients retain a bounded, host-validated version token (`[A-Za-z0-9_-]`, max 128 chars) and send `?since=<version>`.
- Hosts supporting `since` return `{ version, unchanged: true }` when rows match, or `{ version, sessions }` on change; older hosts ignore `since` and omit `version`.
- Unreadable responses fall back immediately to a plain `GET /sessions` and re-enable `?since=` on the next read.
- Overlapping reads are ordered by request sequence: a late response older than the currently held rows does not overwrite newer rows, and `unchanged` applies only when its version matches the currently held snapshot. Callers maintain one reader per host.

### 3. Memory wire contract authority and accounting
- Authority for every memory operation comes strictly from the authenticated host context, never from client payload fields.
- Cost and quota microunits cross the wire as canonical nonnegative decimal integer strings. The host validates that form and checks only whether a limit is `"0"`. It does no arithmetic on these amounts.

### 4. Data-only Markdown, Mermaid, and deterministic diagram layout
- Rich text (`WorkBlock`) and diagrams (`Diagram`) are transported and rendered strictly as typed data structures, never as executable HTML, JS, or Mermaid eval.
- Markdown links accept `https:` URLs only; all other schemes degrade to plain text.
- Mermaid parsing rejects trailing statements on the direction header line so nothing is silently discarded, and blocks unsafe `link`/`links` directives while still allowing `link`/`links` as ordinary node or participant identifiers. Original Mermaid text is preserved separately so clients can display raw source when parsing fails.
- Deterministic layout (`diagram-layout.ts`) uses no DOM or Node APIs:
  - Cycle handling reverses only DFS back-edges in the layering graph while keeping rendered edge direction intact.
  - Grouped graphs reserve top header clearance and row spacing for group boxes, run four barycenter sweeps (down, up, down, up; tie-breaking by group ID then input order), and keep same-group members contiguous per layer. Groups whose bounding box across multiple layers would enclose a non-member node omit the box rather than misstating membership.

### 5. Workspace Understanding honesty and provenance contracts
- Generated briefs, work narratives, source observations, and parsed diagrams describe recorded commits, reports, or snapshots; they never certify completion, delivery, or deployment. Execution status comes from the source record, and owner assessments remain independent of execution.
- Source citations use `null` line numbers for file-level observations rather than fabricated line numbers. `observedAt` timestamps record read time without implying external environments were re-checked then.
- Work briefs keep deterministic host/source facts separate from model-generated narrative (`narrative`), mark cached narratives for older heads explicitly as stale, and tag every section with provenance (`source`, `agent`, `owner`, `model`, `host`).
- Behavior verification definitions (`understanding-behavior.ts`) are data-only (no expressions, modules, shell commands, or executable markup); empty property predicates cover every state, and reachability is checked independently of truth.
- Knowledge maintenance runs model writers only when explicitly enabled in workspace config and a host writer is configured; mutations require caller UUID plus catalog revision to guard against replay and concurrent races. Optional fields on `WorkspaceUnderstanding` preserve wire compatibility with older hosts/clients.

## Consequences

- `createRemoteClient` and `sessionListReader` encode their internal lifecycle states as discriminated unions (`ClientConnection` and `Held`), preventing leaked handshake timers, half-open cipher channels, and version/row mismatches at compile time.
- `packages/remote/src/` carries zero prose comments under `scripts/check-comments.mjs`.
