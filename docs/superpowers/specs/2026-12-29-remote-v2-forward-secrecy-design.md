# Forward secrecy for infinite-remote-v2 and authorized device enrollment

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

## Summary and boundary separation

Infinite encrypts remote WebSocket traffic across Node.js, React Native, and macOS clients with static pre-shared keys derived from `SHA-256(token)`. Every encrypted request also carries the raw bearer `token` inside its inner JSON payload (`packages/remote/src/protocol.ts#L25-L48`, `docs/security.md#L378-L380`). Compromising a paired device key or reading `config.tokens[].hash` from host configuration exposes past captured transport sessions and allows device impersonation. Initial pairing transfers static bearer secrets manually.

This specification defines two independent, composable contracts:

| Contract | Scope | Primary files | Can ship independently |
| --- | --- | --- | --- |
| Part A: `infinite-remote-v2` transport protocol | Ephemeral X25519 forward secrecy, mutual Ed25519 transcript signatures, removal of raw `token` from inner frames, loopback session bridge, and per-device `minProtocolVersion` downgrade latch. | `packages/remote/package.json`, `packages/remote/src/protocol.ts`, `packages/remote/src/index.ts`, `packages/host/src/remote-crypto.ts`, `packages/host/src/remote-access.ts`, `packages/host/src/device-registry.ts`, `packages/host/src/server.ts`, `packages/host/src/terminal-stream.ts`, `apps/macos/Sources/InfiniteCore/RemoteCipher.swift`, `apps/macos/Sources/InfiniteCore/RemoteClient.swift`, `apps/mobile/src/api/client.ts` | Yes. Part A operates immediately with public keys registered via `infinite device-add --public-key-file` or in-place v1 client key upgrades. |
| Part B: Authorized device enrollment (`infinite-enroll-v1`) | Explicit enrollment tickets minted by the host CLI or a paired `owner` device, ephemeral X25519 key exchange over the existing blind relay, 6-digit HKDF-SHA-256 Short Authentication String (SAS), dual-consent gate prior to public-key commit, and lost-acknowledgment reconciliation. | `packages/remote/src/enrollment.ts`, `packages/host/src/device-enrollment.ts`, `packages/host/src/remote-access.ts`, `packages/host/src/machine-cli.ts`, `apps/mobile/src/features/pair/Pair.tsx`, `apps/macos/Sources/InfiniteCore/Enrollment.swift` | Builds on Part A's `HostDeviceRegistry` without coupling ongoing transport sessions to the enrollment ceremony. |

Reviewers can evaluate and approve Part A and Part B separately. Part A has zero dependency on QR rendering, SAS prompts, or enrollment tickets. Part B outputs one committed Ed25519 device public key into Part A's `HostDeviceRegistry` and never transfers a private key across the network.

## Observed baseline at origin/main (0ac5a92b)

Static inspection of `origin/main` (`0ac5a92b`) establishes eight implementation constraints that govern both parts:

1. **Symmetric PSK derivation and stored verifier equivalence**: `packages/remote/src/protocol.ts#L75-L83` derives the transport key as `tokenKey(token) = sha256(utf8(token))` and loads host candidates via `keyFromHash(device.hash)` (`packages/host/src/remote-access.ts#L214`). `RemoteHandshake` in `apps/macos/Sources/InfiniteCore/RemoteCipher.swift#L12` computes the same `SHA256.hash(data: Data(token.utf8))`. `config.tokens[].hash` (`packages/host/src/config.ts#L207-L216`) equals the handshake and HKDF input key, so a leak of `config.json` enables passive decryption of recorded sessions and active impersonation of every paired device.
2. **Handshake and `Refusal` framing**: `packages/remote/src/protocol.ts#L22-L24,L125-L132` defines `ClientHello` (`type: "hello", version: 1`), `ServerHello` (`type: "welcome", version: 1`), and `Refusal` (`type: "refused", version: 1`). When no token hash matches `ClientHello`, `packages/host/src/remote-access.ts#L383-L387` sends `createRefusal()` and delays socket close by `REFUSAL_LINGER_MS` (`1000` ms). `packages/remote/src/index.ts#L171-L174` maps `isRefusal(frame)` to `RemoteError` with code `"device-refused"`, which `apps/mobile/src/api/client.ts#L95` watches to trigger re-pair UI. `apps/macos/Sources/InfiniteCore/RemoteClient.swift#L111-L120` currently passes the server frame straight to `RemoteHandshake.accept`, which rejects `"refused"` as generic `"identity-failed"`.
3. **Inner bearer `token` forwarding to loopback services**: `RemoteRequest`, `RemoteTerminalCommand`, and `RemoteEventsCommand` each include `token: string` (`packages/remote/src/protocol.ts#L26-L45`, `packages/remote/src/index.ts#L244,L271,L294,L299,L309,L328`, `apps/macos/Sources/InfiniteCore/RemoteClient.swift#L222,L287`). `packages/host/src/remote-access.ts` uses that inner `token` for three loopback hops:
   - `receive()` at line 396 re-hashes `request.token`, compares it to `authenticatedKey`, and calls `authorized()`.
   - `events()` at line 253 calls `fetch("http://127.0.0.1:${address.port}/api/events?...", { headers: { Authorization: "Bearer ${command.token}" } })`.
   - `terminal()` at line 326 opens `ws://127.0.0.1:${address.port}/api/sessions/${command.sessionId}/terminal?...` and sends `{ token: command.token, clientId: command.clientId }` to `connectTerminals` (`packages/host/src/terminal-stream.ts#L129,L304`).
   - `forward()` at line 347 calls `fetch("http://127.0.0.1:${address.port}${path}", { headers: { Authorization: "Bearer ${request.token}" } })`.
4. **Live 1-second revocation recheck**: `packages/host/src/remote-access.ts#L222,L237-L241,L250` runs a 1,000 ms `setInterval` plus a check in `reply()` and `receive()` against `config.tokens`. On removal, it closes the channel and aborts active HTTP controllers, terminal WebSockets, and SSE streams within 1 second. `GET /api/events` (`packages/host/src/server.ts#L1413-L1435`) also tracks per-device stream counts (`MAX_EVENTS_STREAMS = 4`) under `res.locals.authCredentialHash` and rechecks `authenticateRequest(req)` before every SSE write.
5. **Actor derivation and local CLI dependencies on `token`**: `controlActor` (`packages/host/src/device-control.ts#L6-L10`) computes `sha256("${device.hash}\0${instance}")`. Direct non-relayed laptop CLI commands (`packages/host/src/client-api.ts#L16-L19,L192-L202`, `packages/host/src/client-transport.ts#L92-L98`) use `Authorization: Bearer ${token}` over private HTTPS or loopback for native provider gateways and binary workspace transfers. `localDraftStore` (`packages/host/src/client-draft-store.ts#L42-L45`) derives its local draft encryption key via HKDF from `identity.token`.
6. **React Native randomness injection**: `packages/remote/src/protocol.ts#L64-L67` defaults to `globalThis.crypto.getRandomValues`, while `apps/mobile/src/api/client.ts#L32` injects `{ randomBytes: Crypto.getRandomBytes }` from `expo-crypto`. `packages/remote/package.json#L16-L19` depends only on `@noble/ciphers` `2.4.0` and `@noble/hashes` `2.4.0`.
7. **Node and Swift native crypto paths**: `packages/host/src/remote-crypto.ts#L7-L37` accelerates AES-256-GCM and hex conversion through `node:crypto` and matches `@noble/ciphers` byte-for-byte in `tests/remote-crypto.test.ts`. `apps/macos/Package.swift` targets `.macOS(.v14)` with zero external Swift dependencies and relies on Apple `CryptoKit` and `Security` (`RemoteCipher.swift`, `Profiles.swift`). `JSON.swift#L4,L32-L35` models numbers as `Double` and encodes objects with `[.withoutEscapingSlashes, .sortedKeys]`.
8. **Blind relay invariants**: `packages/host/src/relay.ts#L107-L156` routes `/relay/hosts/:machineId` (authenticated by per-machine registration token hash; duplicate host sockets receive `409`) and `/relay/clients/:machineId` (60 upgrades/minute per IP or IPv6 `/64`, 4 concurrent sockets per client address when proxied, 16 per machine, 128 frames/second per client). The relay holds zero paired-device credentials and persists zero frames.

---

## Part A: infinite-remote-v2 transport protocol

### A.1 Security goals and threat model

Part A establishes six transport properties on single-tenant Infinite hosts:

1. **Forward secrecy**: Compromise of the host's static private key, a paired device's static private key, or both after a connection closes cannot decrypt any past captured WebSocket session. Ephemeral X25519 private keys exist only in volatile working memory during handshake execution and are zeroized immediately after HKDF key derivation.
2. **Leak-safe host configuration and device registry**: Host configuration and `HostDeviceRegistry` store only device Ed25519 public keys, device UUIDs, labels, roles, and `minProtocolVersion`. Reading `config.json` or `stateDir/remote/device-registry.sealed` reveals zero secret material, cannot impersonate any client device, cannot impersonate the host, and cannot decrypt past or future sessions.
3. **Mutual cryptographic authentication bound to `machineId`**: Both client and host sign the complete 10-field handshake transcript with static Ed25519 keys. The client verifies the host's signature against the `hostPublicKey` pinned to `machineId`. The host verifies the client's signature against the enrolled `devicePublicKey` for `deviceId`.
4. **Elimination of inner bearer tokens**: Encrypted inner frames (`request`, `terminal-*`, `events-*`) carry no credential strings. Session identity `(deviceId, role)` binds to the connection at handshake completion and bridges to loopback routes through an ephemeral per-connection in-memory capability.
5. **Sub-second revocation parity**: Revoking a device closes active v2 WebSocket sessions, aborts in-flight forwarded HTTP requests, and terminates open terminal and event streams within 1 second.
6. **Active downgrade resistance**: Once a device enrolls under v2 or completes one valid v2 handshake, the host durably latches `minProtocolVersion = 2` for that `deviceId` before sending `ServerHelloV2` or opening the cipher channel, permanently refusing v1 handshakes for that device.

**Explicit non-goals for Part A**:
- Part A does not protect plaintext inside a compromised host root account, a compromised host API process, or a compromised client device after unlock (`docs/security.md#L469-L471`).
- Part A does not provide confidential-VM hardware attestation (`docs/multi-tenant.md`).
- Part A does not hide traffic timing, payload lengths, or `machineId` routing metadata from the blind relay or TLS edge proxy.

### A.2 Credential model and HostDeviceRegistry

#### Host static Ed25519 identity keypair

Each remote-enabled host owns one static Ed25519 identity keypair bound to `config.machine.id`:

- **Storage path**: `config.remote.hostKeyFile` (optional in `config.json`). When omitted, the path defaults to `join(dirname(config.keyFile), "remote-host-ed25519.key")`.
- **File permissions and isolation**: Mode `0600`, validated at startup by `assertPrivateCredentialFile` (`packages/host/src/config.ts#L345-L353`) so it never resides inside `stateDir`, `runDir`, `socketDir`, `teams.workspaceDir`, or any project checkout. Separating `remote-host-ed25519.key` from `vault.key` keeps network-facing signing isolated from at-rest SQLite and `.sealed` storage encryption.
- **File schema**:
  ```json
  {
    "version": 2,
    "machineId": "4f8c2e10-9a3b-4d7e-8c12-5f6a7b8c9d0e",
    "publicKey": "ed54a59fb1ac3a51239351362941b868e85a60e3d7b2485d828821dc7a69c279",
    "privateKeySeed": "1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30",
    "createdAt": "2026-12-29T00:00:00.000Z"
  }
  ```
- **Startup validation**: When `config.remote?.enabled` is true, `readConfig` (`packages/host/src/config.ts`) generates this file atomically (`flag: "wx", mode: 0o600`) if absent during `init` or `connect-relay`, and fails closed at `serve` startup if the file is missing, if `machineId !== config.machine.id`, if `publicKey` is a small-order Ed25519 point, or if `ed25519.getPublicKey(privateKeySeed)` does not equal `publicKey`.
- **Inspection**: `infinite machine-info` includes `"hostPublicKey": "<64-lowercase-hex>"` and `"remoteProtocols": [1, 2]` (or `[2]` once v1 is disabled).

#### Per-device static Ed25519 keypairs

Each client device generates its own 32-byte Ed25519 `privateKeySeed` locally using its platform CSPRNG and stores it exclusively in platform-protected storage:

- **Phone (`apps/mobile`)**: Stored inside `ExpoSecureStore` (`PROFILES_KEY = "infinite.machines.v2"` with `WHEN_UNLOCKED_THIS_DEVICE_ONLY` in `apps/mobile/src/store/connection.ts#L33-L35`).
- **Mac (`apps/macos`)**: Stored inside macOS Keychain (`DeviceKeychain`, `kSecAttrService = "dev.infinite.desktop.device"`, `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` in `apps/macos/Sources/InfiniteCore/Profiles.swift#L26-L36`).
- **Laptop CLI (`packages/host/src/client.ts`)**: Stored inside the mode-`0600` client configuration JSON file (for example `/private/infinite/client.json` or `--client-config`).

No device private key ever leaves the generating device.

#### Host device registry (`config.devices` and `device-registry.sealed`)

To preserve compatibility with static `config.json` deployments while supporting live `minProtocolVersion` latching, Part B runtime enrollment, and sub-second revocation without API restarts, `HostDeviceRegistry` (`packages/host/src/device-registry.ts`) merges static config declarations with an atomic vault-sealed state file at `join(config.stateDir, "remote", "device-registry.sealed")` (sealed via `writeSealed` / `unsealWith` under vault scope `"remote-device-registry-v2"`):

```ts
export type ProtocolVersion = 1 | 2;

export interface PublicDeviceEntry {
  id: string; // canonical lowercase UUID
  label: string; // 1 to 80 chars, control chars stripped
  role: "owner" | "controller" | "viewer";
  publicKey: string; // 64 lowercase hex chars (32-byte Ed25519 public key)
  minProtocolVersion: ProtocolVersion; // always 2 for newly enrolled v2 devices
  createdAt: string; // ISO-8601 UTC
  enrolledVia?: "cli" | "ticket" | "v1-upgrade";
  ticketId?: string;
}

export interface DeviceRegistryOverlay {
  schemaVersion: 1;
  updatedAt: string;
  enrolledDevices: PublicDeviceEntry[];
  upgradedV1Devices: Record<string, {
    publicKey: string;
    minProtocolVersion: ProtocolVersion;
    upgradedAt: string;
    latchedAt?: string;
  }>;
  revokedDevices: Record<string, {
    revokedAt: string;
    revokedBy: string; // actor deviceId or "host-cli"
  }>;
}
```

**Resolution and safety rules**:
1. `config.json` adds an optional `devices: PublicDeviceEntry[]` array alongside legacy `tokens`. `tokens` becomes optional when `devices` contains at least one `"owner"` entry (`configSchema` requires at least one non-revoked `"owner"` across `tokens` and `devices`).
2. `revokedDevices[id]` overrides both `config.tokens` and `config.devices` immediately. Revocation refuses to remove the last active `"owner"` principal (`409 last-owner-device`).
3. `HostDeviceRegistry` checks `statSync(registryPath).mtimeMs` during the existing 1,000 ms revocation tick (and reloads immediately on in-process API mutations) so `infinite device-revoke` run from the host CLI revokes active sockets within 1 second without requiring a process restart.
4. If `device-registry.sealed` exists on disk and fails AES-256-GCM authentication or schema validation at startup or reload, `HostDeviceRegistry` fails closed: it refuses new remote handshakes and drops active remote sessions rather than falling back to an older unlatched or unrevoked `config.json` snapshot.

### A.3 Handshake and wire specification (`v2`)

#### Handshake flow (1.0 RTT to client readiness)

A 2-message handshake cannot include the server's fresh nonce and ephemeral public key inside the client's signature. `infinite-remote-v2` therefore uses a 3-message SIGMA-style handshake (`ClientHelloV2` -> `ServerHelloV2` -> `ClientAuthV2`). Because the client verifies `ServerHelloV2`, sends `ClientAuthV2`, and pipelines its first encrypted `CipherFrame` (`seq: 0`) in the same write turn, client readiness still completes in 1.0 network round trip and the first RPC response still completes in 2.0 round trips. This schedule preserves v1 latency.

```mermaid
sequenceDiagram
  participant C as Client (Phone, Mac, CLI)
  participant R as Blind Relay (optional)
  participant H as Host (remote-access.ts)

  C->>H: 1. ClientHelloV2 {type:"hello", version:2, machineId, deviceId, clientNonce, clientEphemeralPub}
  Note over H: Check version, machineId, deviceId active.<br/>Generate serverNonce + serverEphemeral.<br/>Compute transcriptHash & Ed25519 serverSig.
  H->>C: 2. ServerHelloV2 {type:"welcome", version:2, machineId, serverNonce, serverEphemeralPub, serverSig}
  Note over C: Verify machineId & Ed25519 serverSig against pinned hostPublicKey.<br/>Compute X25519 shared secret (reject all-zero) & HKDF keys.<br/>Zeroize clientEphemeralPriv.<br/>Compute Ed25519 clientSig over full transcriptHash.
  C->>H: 3a. ClientAuthV2 {type:"auth", version:2, clientSig}
  C->>H: 3b. CipherFrame {type:"ciphertext", seq:0, data:"..."} (pipelined)
  Note over H: Recheck deviceId active.<br/>Verify Ed25519 clientSig against devicePublicKey.<br/>Persist minProtocolVersion=2 latch if unlatched.<br/>Derive X25519 + HKDF keys, zeroize serverEphemeralPriv.<br/>Open seq:0 and dispatch via RemoteLoopbackBridge.
  H->>C: 4. CipherFrame {type:"ciphertext", seq:0, data:"..."}
```

#### Handshake frame schemas

Every frame is a UTF-8 JSON text WebSocket frame with strict exact-key validation (extra or duplicate keys are rejected):

```ts
export const REMOTE_VERSION_V1 = 1;
export const REMOTE_VERSION_V2 = 2;
export const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const HEX_32 = /^[0-9a-f]{64}$/;
export const HEX_64 = /^[0-9a-f]{128}$/;

export type RefusalReason =
  | "device-refused"
  | "unsupported-version"
  | "downgrade-refused";

export interface ClientHelloV2 {
  type: "hello";
  version: 2;
  machineId: string;          // LOWER_UUID (never empty in v2)
  deviceId: string;           // LOWER_UUID
  clientNonce: string;        // HEX_32 (32 random bytes)
  clientEphemeralPub: string; // HEX_32 (32-byte X25519 public key)
}

export interface ServerHelloV2 {
  type: "welcome";
  version: 2;
  machineId: string;          // LOWER_UUID (must equal ClientHelloV2.machineId)
  serverNonce: string;        // HEX_32 (32 random bytes)
  serverEphemeralPub: string; // HEX_32 (32-byte X25519 public key)
  serverSig: string;          // HEX_64 (64-byte Ed25519 signature by hostPrivateKey)
}

export interface ClientAuthV2 {
  type: "auth";
  version: 2;
  clientSig: string;          // HEX_64 (64-byte Ed25519 signature by devicePrivateKey)
}

export interface RefusalV2 {
  type: "refused";
  version: 1 | 2;
  reason?: RefusalReason;
}
```

#### Canonical transcript, signatures, and key schedule

All hexadecimal and UUID strings in `v2` frames are restricted to lowercase ASCII before parsing succeeds. The canonical transcript `T` is the compact UTF-8 JSON array serialization (zero whitespace) of 10 elements binding protocol domain, version, machine identity, device identity, both static Ed25519 public keys, both random nonces, and both ephemeral X25519 public keys:

```text
T = UTF8(JSON.stringify([
  "infinite-remote-v2",
  2,
  machineId,
  deviceId,
  hostPublicKey,
  devicePublicKey,
  clientNonce,
  serverNonce,
  clientEphemeralPub,
  serverEphemeralPub
]))

transcriptHash    = SHA-256(T)                           // 32 bytes
transcriptHashHex = hex_lower(transcriptHash)            // 64 ASCII chars

serverSignInput   = UTF8(JSON.stringify([
  "infinite-remote-v2",
  "server-sig",
  transcriptHashHex
]))

clientSignInput   = UTF8(JSON.stringify([
  "infinite-remote-v2",
  "client-sig",
  transcriptHashHex
]))

serverSig = Ed25519_Sign(hostPrivateKeySeed, serverSignInput)     // 64 bytes
clientSig = Ed25519_Sign(devicePrivateKeySeed, clientSignInput)   // 64 bytes
```

Including both static public keys (`hostPublicKey` and `devicePublicKey`) alongside `machineId` and `deviceId` in `T` prevents Unknown Key-Share (UKS) and cross-machine relay misbinding attacks. Including `"server-sig"` and `"client-sig"` role labels prevents reflection even under synthetic test setups that reuse keys.

**Point and signature validation rules**:
1. **Ed25519 public key check**: Reject non-canonical field encodings (`y >= 2^255 - 19`) and all 8 small-order torsion points on Curve25519 at key registration and load time.
2. **Ed25519 signature verification**: Enforce strict RFC 8032 canonical verification (`S < L`, canonical `R` and `A`, and small-order point rejection). In `@noble/curves/ed25519.js`, callers MUST pass `{ zip215: false }` to `ed25519.verify(sig, msg, pub, { zip215: false })` so verification matches OpenSSL (`node:crypto`) and Apple `CryptoKit` (`Curve25519.Signing`).
3. **X25519 shared secret check (RFC 7748 Section 6.1)**: Compute `x25519Shared = X25519(ownEphemeralPriv, peerEphemeralPub)` (32 bytes) and immediately reject the handshake if `equalBytes(x25519Shared, new Uint8Array(32))` (all-zero output from low-order X25519 inputs).
4. **Directional session key derivation**:
   ```text
   keyMaterial    = HKDF-SHA256(
                      ikm    = x25519Shared,
                      salt   = transcriptHash,
                      info   = UTF8("infinite-remote-v2:directional-keys"),
                      length = 64
                    )
   clientWriteKey = keyMaterial[0..32]   // client -> server AES-256-GCM key
   serverWriteKey = keyMaterial[32..64]  // server -> client AES-256-GCM key
   ```
5. **Mandatory zeroization**: Immediately zeroize `ownEphemeralPriv`, `x25519Shared`, and `keyMaterial` in memory once `clientWriteKey` and `serverWriteKey` are extracted. On `channel.destroy()` or socket close, zeroize `clientWriteKey`, `serverWriteKey`, and `transcriptHash`.

#### Directional AEAD framing

Encrypted frames retain the outer `CipherFrame` wire shape `{ "type": "ciphertext", "seq": <integer>, "data": "<lowercase-hex>" }` with protocol v2 domain binding:

- **Counter bounds**: Separate 64-bit monotonic counters `sent` and `received` start at `0`. Valid sequence numbers satisfy `0 <= seq <= 9_007_199_254_740_991` (`Number.MAX_SAFE_INTEGER`, `2^53 - 1`) so JSON numbers remain exact across JavaScript and Swift parsers. Reaching `Number.MAX_SAFE_INTEGER` closes the channel and requires a fresh handshake.
- **96-bit AES-GCM IV**: `12` bytes consisting of 4 zero bytes (`0x00000000`) followed by the 64-bit unsigned big-endian encoding of `seq`.
- **Associated Authenticated Data (AAD)**:
  ```text
  aad(direction, seq) = UTF8('["infinite-remote-v2","' + transcriptHashHex + '","' + direction + '",' + DecimalASCII(seq) + ']')
  ```
  where `direction` is `"client"` for frames encrypted under `clientWriteKey` and `"server"` for frames encrypted under `serverWriteKey`. Constructing AAD from validated ASCII tokens avoids floating-point number formatting in Swift's `JSON.number(Double)` (`apps/macos/Sources/InfiniteCore/RemoteCipher.swift#L55`).
- **Replay and gap rejection**: `open(frame)` requires `frame.seq === received` before calling AES-256-GCM decrypt. Any duplicate `seq`, skipped `seq`, direction swap, truncated tag (`data.length < 32`), uppercase hex, or authentication tag mismatch throws `"Invalid or replayed remote frame"` and immediately closes the WebSocket without advancing `received`.
- **Refusal acceptance window**: Clients accept plaintext `RefusalV2` frames only while `conn.state === "connecting"` or while `conn.state === "open"` with zero server `CipherFrame` messages opened yet (`received === 0` covers an immediate server refusal of `ClientAuthV2`). Once `received > 0`, any non-`ciphertext` frame is rejected as an integrity failure so a relay cannot inject forged `"device-refused"` frames mid-session to clear client pairing state.

### A.4 Inner frame contracts and RemoteLoopbackBridge

#### Inner frames without raw `token`

In `infinite-remote-v2`, inner decrypted payloads omit `token` completely. The host's v2 parsers (`parseRequestV2`, `parseTerminalCommandV2`, `parseEventsCommandV2` in `packages/host/src/remote-access.ts`) reject any v2 inner payload that includes a `"token"` key:

```ts
export interface RemoteRequestV2 {
  type: "request";
  id: string; // /^[1-9][0-9]{0,15}$/, strictly increasing per connection
  method: RemoteMethod;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export type RemoteTerminalCommandV2 =
  | { type: "terminal-open"; id: string; sessionId: string; clientId: string; after: number; snapshot: boolean }
  | { type: "terminal-send"; id: string; streamId: string; message: TerminalInput }
  | { type: "terminal-close"; id: string; streamId: string };

export type RemoteEventsCommandV2 =
  | { type: "events-open"; id: string; topics: string[]; after: number }
  | { type: "events-close"; id: string; streamId: string };
```

#### In-process loopback session bridge (`RemoteLoopbackBridge`)

Because the host stores no device bearer secret for v2 devices and receives no `token` in inner frames, `createApp` (`packages/host/src/server.ts`) instantiates an in-memory `RemoteLoopbackBridge` shared strictly among `server.ts`, `connectTerminals` (`packages/host/src/terminal-stream.ts`), and `connectRemoteAccess` (`packages/host/src/remote-access.ts`):

```ts
export interface RemoteSessionPrincipal {
  readonly capability: string; // 32-byte CSPRNG base64url, never persisted or logged
  readonly deviceId: string;
  readonly protocolVersion: ProtocolVersion;
}

export interface RemoteLoopbackBridge {
  openSession(deviceId: string, protocolVersion: ProtocolVersion): string;
  resolve(capability: string): PairedDevice | undefined;
  revokeSession(capability: string): void;
}
```

**Loopback enforcement and coexistence rules**:
1. **Session lifecycle**: When `ClientAuthV2` (or `ClientHello` v1) succeeds for an active device, `remote-access.ts` calls `cap = bridge.openSession(device.id, 2)` and revokes `cap` inside `peer.close()`.
2. **Loopback-only HTTP header**: `forward()` and `events()` in `remote-access.ts` send `Authorization: InfiniteRemote ${cap}` to `http://127.0.0.1:${address.port}`. `authenticateRequest(req)` in `packages/host/src/server.ts#L626-L640` accepts `InfiniteRemote <cap>` ONLY when `req.socket.remoteAddress` is a literal loopback address (`"127.0.0.1"`, `"::1"`, or `"::ffff:127.0.0.1"`) and `req.headers.origin` is absent. Non-loopback or Origin-bearing requests with `InfiniteRemote` fail with `401`. Unprivileged local accounts on the host (such as the eval grader account in `docs/security.md#L334`) cannot guess the 256-bit in-memory `cap`.
3. **Loopback terminal WebSocket auth**: `terminal()` in `remote-access.ts` sends `{ remoteCapability: cap, clientId: command.clientId }` as the opening frame to `connectTerminals` (`packages/host/src/terminal-stream.ts#L304`), which accepts `{ remoteCapability, clientId }` only on loopback sockets without `Origin`.
4. **Live registry resolution**: `bridge.resolve(cap)` looks up `deviceId` live in `HostDeviceRegistry` on every call. This check runs on every `stillAuthenticated()` evaluation in `GET /api/events` (`packages/host/src/server.ts#L1432`) and every `authorized()` check in `remote-access.ts`. Revoking `deviceId` in `HostDeviceRegistry` immediately invalidates `bridge.resolve(cap)` without waiting for socket teardown.
5. **Principal identity for `controlActor` and stream limits**:
   - `devicePrincipalKey(device)` returns `device.hash ?? "ed25519:" + device.publicKey`.
   - `controlActor` (`packages/host/src/device-control.ts#L6-L10`) hashes `${devicePrincipalKey(device)}\0${instance}`. This derivation preserves existing v1 actor IDs byte-for-byte and supports hash-free v2 devices.
   - `GET /api/events` keys `eventStreamCounts` by `device.id` (`MAX_EVENTS_STREAMS = 4` per paired device) rather than `authCredentialHash`. A dual-stack device therefore cannot open 8 concurrent streams across v1 and v2.
6. **Direct-HTTP bearer coexistence and CLI draft store**:
   - Direct `Authorization: Bearer <token>` requests to `server.ts` and `{ token, clientId }` frames to `connectTerminals` continue unchanged for direct-paired laptop CLI sessions (`infinite pair https://HOST --token-file FILE` without `--machine`). Native Codex/OpenCode gateways and binary workspace transfers continue to operate over that direct path.
   - `localDraftStore` (`packages/host/src/client-draft-store.ts#L42-L45`) accepts `secretMaterial: string` (`config.token` for direct/v1 CLI configs, or `config.auth.privateKeySeed` for v2 relay CLI configs) as HKDF input key material for local Ctrl+E crash-recovery drafts.

### A.5 Version negotiation, downgrade latch, and v1 migration

#### Refusal handling and version checks

1. **Unrecognized version**: If `frame.type === "hello"` and `frame.version` is neither `1` nor `2` (or `1` when host `remote.minProtocolVersion === 2`), the host immediately sends `{ "type": "refused", "version": 2, "reason": "unsupported-version" }`, waits `REFUSAL_LINGER_MS` (`1000` ms), and closes the socket.
2. **Client refusal parsing (including macOS fix)**:
   - `@infinite/remote` (`packages/remote/src/protocol.ts` and `index.ts`) updates `isRefusal(value)` to accept `version: 1 | 2` and optional `reason: RefusalReason`. It maps `"unsupported-version"` to `RemoteError("This machine requires a newer Infinite client. Update the app.", 0, undefined, "unsupported-version")`, `"downgrade-refused"` to `RemoteError("This device is upgraded to v2 encrypted transport. Reconnect with v2 credentials.", 0, undefined, "downgrade-refused")`, and `"device-refused"` (or omitted `reason` from a `0ac5a92b` v1 host) to code `"device-refused"`.
   - `apps/macos/Sources/InfiniteCore/RemoteClient.swift` checks `welcome["type"].string == "refused"` before calling `handshake.accept(welcome)`. It throws `DesktopError(..., code: welcome["reason"].string.isEmpty ? "device-refused" : welcome["reason"].string)` instead of `"identity-failed"`.
3. **Client version pinning**: A client profile holding v2 credentials (`auth.version === 2`) sends ONLY `ClientHelloV2` and never falls back to v1 on refusal, timeout, or disconnect.

#### Per-device `minProtocolVersion` latch

During dual-stack migration, a legacy v1 device upgrades in place without manual re-pairing:

1. **Authenticated key registration (`POST /api/devices/self/upgrade-v2`)**:
   - Admitted on `allowedPath()` (`packages/host/src/remote-access.ts`) for all paired roles (`owner`, `controller`, `viewer`).
   - The upgraded client generates a fresh device-only Ed25519 keypair `(privateKeySeed, publicKey)`, signs `UTF8(JSON.stringify(["infinite-device-upgrade-v2", machineId, deviceId, publicKey, requestId]))`, and submits `{ requestId, publicKey, signature }` over its existing v1 session.
   - The host verifies `signature` against `publicKey`, checks `publicKey` is non-small-order and unique across `HostDeviceRegistry`, records `upgradedV1Devices[deviceId] = { publicKey, minProtocolVersion: 1, upgradedAt }` in `device-registry.sealed` (idempotent on retry with the same `(deviceId, publicKey)`), and returns `{ deviceId, machineId, hostPublicKey, minProtocolVersion: 1 }`.
   - The client commits `{ version: 2, deviceId, privateKeySeed, publicKey, hostPublicKey }` alongside `machineId` to SecureStore / Keychain / `0600` config. It retains the old v1 token only until its first v2 connection succeeds.
2. **Irreversible v2 latch at first `ClientAuthV2`**:
   - On the client's next connection (or immediate reconnect), it handshakes with `infinite-remote-v2`.
   - As soon as the host verifies `clientSig` in `ClientAuthV2` for `deviceId`, `HostDeviceRegistry.latchProtocolV2(deviceId)` atomically persists `minProtocolVersion: 2` and `latchedAt` to `device-registry.sealed` BEFORE opening the `CipherChannel` or processing `seq: 0`.
   - **Crash and packet-loss safety**: The client produces a valid `ClientAuthV2` only after committing its v2 Ed25519 private key locally. A dropped `CipherFrame(seq: 0)` or a crash after the latch never strands the legitimate client because its retry also uses v2. Pre-response latching blocks an active MITM from suppressing server responses to keep v1 usable.
   - Once `minProtocolVersion === 2` is latched for `deviceId`, `remote-access.ts` excludes `deviceId` from v1 `tokenKeys()` candidate matching (`if (matchesClientHello(v1Key, hello))` for a latched device immediately replies `{ type: "refused", version: 2, reason: "downgrade-refused" }` and closes!). Upon receiving its first v2 response, the client wipes its legacy v1 `token` string from SecureStore / Keychain.

#### Four-phase deprecation and rotation roadmap

| Phase | Host behavior | Client behavior | Rollback / operator action |
| --- | --- | --- | --- |
| Phase 1: Dual-stack launch | Host supports v1 and v2 on `/api/remote` and relay. New Part B enrollments and `infinite device-add` default to v2 public keys (`minProtocolVersion: 2`). Existing `config.tokens` remain `minProtocolVersion: 1` until upgraded. | Updated Phone, Mac, and relay CLI auto-call `POST /api/devices/self/upgrade-v2` after connecting on v1, reconnect on v2, latch `minProtocolVersion: 2`, and wipe local v1 tokens. | Legacy un-updated clients continue on v1 until updated. |
| Phase 2: PSK hash scrub | Operator runs `infinite device-scrub-v1 --config FILE` (or automatic host scrub for latched remote-only devices) to remove `config.tokens[].hash` entries whose `minProtocolVersion === 2` and promote them into `config.devices`. | All active Phone and Mac clients operate exclusively on v2. Direct loopback/Tailscale CLI tokens carry `"directOnly": true` and are excluded from `remote-access.ts`. | Un-upgraded v1 remote devices are listed by `infinite device-list` before scrubbing. |
| Phase 3: Remote v1 default-off | `config.remote.allowLegacyV1` defaults to `false`. `remote-access.ts` refuses all `version: 1` handshakes with `{ type: "refused", version: 2, reason: "unsupported-version" }`. | Clients retain only v2 handshake code for remote WebSockets. | Temporary opt-in `remote.allowLegacyV1: true` for emergency migration of offline devices, removed in Phase 4. |
| Phase 4: Remove v1 remote code | Delete `REMOTE_VERSION_V1` HMAC handshake from `packages/remote` and `RemoteCipher.swift`; update `docs/security.md` and `ADR-0002`. | Pure `infinite-remote-v2` transport across all clients. | None; v1 is retired. |

### A.6 Cross-runtime cryptography and shared JSON test vectors

#### Exact runtime dependency and implementation matrix

| Runtime | Package / module | Primitives used | CSPRNG & acceleration details |
| --- | --- | --- | --- |
| Shared TS (`@infinite/remote`, Node + React Native Hermes) | `packages/remote/package.json`: add exact pin `"@noble/curves": "2.0.1"` alongside `"@noble/ciphers": "2.4.0"` and `"@noble/hashes": "2.4.0"` | `ed25519` and `x25519` from `@noble/curves/ed25519.js`; `hkdf` from `@noble/hashes/hkdf.js`; `sha256` from `@noble/hashes/sha2.js`; `gcm` from `@noble/ciphers/aes.js` | Every keygen helper accepts `random: RandomBytes = systemRandomBytes` and calls `random(32)` explicitly (never `@noble/curves` internal `randomSecretKey()`). This contract preserves `Crypto.getRandomBytes` injection in `apps/mobile/src/api/client.ts#L32`. |
| Node.js 22.14+ host & CLI (`@infinite/host`) | `packages/host/src/remote-crypto.ts`: export `nodeRemoteCrypto` implementing `RemoteCryptoProvider` (extends `CipherAead`) | `node:crypto`: `sign(null, ...)`, `verify(null, ...)`, `diffieHellman`, `hkdfSync`, `createCipheriv("aes-256-gcm")`, `createDecipheriv("aes-256-gcm")` | Wraps raw 32-byte keys with fixed RFC 8410 ASN.1 DER prefixes (`302e020100300506032b657004220420` / `302a300506032b6570032100` for Ed25519; `302e020100300506032b656e04220420` / `302a300506032b656e032100` for X25519) for native OpenSSL execution with zero npm additions. |
| macOS 14+ (`InfiniteCore`) | `apps/macos/Sources/InfiniteCore/RemoteCipher.swift` (`Package.swift` unchanged, zero external SPM dependencies) | Apple `CryptoKit`: `Curve25519.Signing`, `Curve25519.KeyAgreement`, `HKDF<SHA256>`, `SHA256`, `AES.GCM`; `Security`: `SecRandomCopyBytes` | Checks `!sharedSecret.withUnsafeBytes({ Data($0) }).allSatisfy({ $0 == 0 })` before `HKDF<SHA256>.deriveKey`. Exposes deterministic seed/nonce initializer `internal` for vector tests in `InfiniteCoreTests`. |

#### Mandatory shared JSON test vectors (`packages/remote/test-vectors/remote-v2.vectors.json`)

A single canonical fixture file `packages/remote/test-vectors/remote-v2.vectors.json` MUST be loaded and asserted by:
1. `tests/remote-crypto.test.ts` (testing both pure `@noble/*` default provider and `nodeRemoteCrypto`, plus cross-provider client/server combinations), and
2. `apps/macos/Tests/InfiniteCoreTests/TransportSafetyTests.swift` (testing `RemoteHandshakeV2` and `RemoteCipher`).

The positive golden vector below is computed against RFC 8032, RFC 7748, RFC 5869, and NIST AES-256-GCM:

```json
{
  "schemaVersion": 1,
  "positive": [
    {
      "name": "v2-mutual-ed25519-x25519-aes256gcm-golden",
      "machineId": "4f8c2e10-9a3b-4d7e-8c12-5f6a7b8c9d0e",
      "deviceId": "d290f1ee-6c54-4b01-90e6-d701748f0851",
      "hostPrivateKeySeed": "1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30",
      "hostPublicKey": "ed54a59fb1ac3a51239351362941b868e85a60e3d7b2485d828821dc7a69c279",
      "devicePrivateKeySeed": "3132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f50",
      "devicePublicKey": "6c28fd058c18c88c6cce2af981d2d11c851b123ed5b69b7876773ed099ea3f83",
      "clientEphemeralPriv": "5152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f70",
      "clientEphemeralPub": "0233f006ef4bed144ea0a5bb46c7067c7c2acec5f8cc811f3df59fdcd5ac7614",
      "serverEphemeralPriv": "7172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f90",
      "serverEphemeralPub": "d214723afdfe2cddbdc929b18a5e43017e44445fc5d6c8fcf88b1868c53f395c",
      "clientNonce": "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
      "serverNonce": "c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedf",
      "x25519Shared": "cc5d7ecb3b4b01fb75d7a12c3a3f0f71db0d133176561f624769647d09057a28",
      "transcript": "[\"infinite-remote-v2\",2,\"4f8c2e10-9a3b-4d7e-8c12-5f6a7b8c9d0e\",\"d290f1ee-6c54-4b01-90e6-d701748f0851\",\"ed54a59fb1ac3a51239351362941b868e85a60e3d7b2485d828821dc7a69c279\",\"6c28fd058c18c88c6cce2af981d2d11c851b123ed5b69b7876773ed099ea3f83\",\"a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf\",\"c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedf\",\"0233f006ef4bed144ea0a5bb46c7067c7c2acec5f8cc811f3df59fdcd5ac7614\",\"d214723afdfe2cddbdc929b18a5e43017e44445fc5d6c8fcf88b1868c53f395c\"]",
      "transcriptHash": "af05cce6514cf7dea3af1b2f66673f35125f09715c833bbbc5a66645ae15903c",
      "serverSig": "fb03e19598845aafad6d3fbf6612eec45024bffb0249777746c01230b1180419fda217280b138b1222d8dd37e64248fa8017dfb7d58626d654503f98b850a90e",
      "clientSig": "67da041d442b3e39ac04cf5dd786e6eb154ef90d6cf2283694570bf27a21b2ef120b978b50f250caa0e24d29850f1d2fee9fade0e77039e02cd9f30a9fad2a0a",
      "clientWriteKey": "4ef421235512a4769ed7f3e705d5492a604ccd8cd3176c3a54d3ce308802a59a",
      "serverWriteKey": "3b7bb9f3b7d5f5b9a4c1b1450a511753091aacc80b20877949fec2bd41466e43",
      "frames": [
        {
          "direction": "client",
          "seq": 0,
          "iv": "000000000000000000000000",
          "aad": "[\"infinite-remote-v2\",\"af05cce6514cf7dea3af1b2f66673f35125f09715c833bbbc5a66645ae15903c\",\"client\",0]",
          "plaintext": { "type": "request", "id": "1", "method": "GET", "path": "/api/me" },
          "ciphertextHex": "2b9d22e0e33b27d4843e1ebd03e442d5df8d50ae3b8af421f1c700216a555453e9749a1119bd6518a8769711912e75d2573e87877a9d22cc509a192467e04c9b77d1fe4e846c92c188acf0"
        },
        {
          "direction": "server",
          "seq": 0,
          "iv": "000000000000000000000000",
          "aad": "[\"infinite-remote-v2\",\"af05cce6514cf7dea3af1b2f66673f35125f09715c833bbbc5a66645ae15903c\",\"server\",0]",
          "plaintext": { "type": "response", "id": "1", "status": 200, "body": { "role": "owner" } },
          "ciphertextHex": "49451cff54475c600bc30df0ee5a49538f5e988845a9dc5b4389669e46518d321a16ee88503169cb694d4394fb95c769b45906e644ac91951835b70b502c51a163f675950b0f8fdcac11d106ce694abc08"
        }
      ]
    }
  ]
}
```

**Mandatory negative test vectors in `remote-v2.vectors.json`**:
Every runtime test suite MUST execute and assert rejection on each of these 11 negative cases:

| Case ID | Mutation against golden vector | Expected failure layer |
| --- | --- | --- |
| `neg-malformed-extra-key` | Add `"extra": 1` to `ClientHelloV2`, `ServerHelloV2`, `ClientAuthV2`, or `CipherFrame` | Strict frame schema check (`Object.keys(frame).length`) |
| `neg-uppercase-uuid-or-hex` | Uppercase one character in `machineId`, `deviceId`, `clientNonce`, or `ciphertextHex` | Regex validation (`LOWER_UUID`, `HEX_32`, lowercase hex) |
| `neg-wrong-machine-id` | Server signs transcript with different `machineId`, or client connects to wrong `machineId` | `machineId` equality check and Ed25519 signature verification |
| `neg-role-swapped-signature` | Replace `clientSig` with Ed25519 signature over `"server-sig"` label using `devicePrivateKey` | Ed25519 `clientSignInput` verification failure |
| `neg-low-order-x25519` | Set `clientEphemeralPub` or `serverEphemeralPub` to `0000...0000` (all zeros) or `e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800` | RFC 7748 all-zero X25519 shared secret rejection |
| `neg-small-order-ed25519` | Set `devicePublicKey` to identity point `0100000000000000000000000000000000000000000000000000000000000000` | Canonical non-small-order Ed25519 public key check |
| `neg-frame-replay` | Deliver `frames[0]` (`seq: 0`) twice to `server.open()` | Monotonic counter check (`frame.seq !== received`) |
| `neg-sequence-gap` | Deliver `seq: 1` when `received === 0` | Monotonic counter check (`frame.seq !== received`) |
| `neg-direction-reflection` | Pass `client -> server` `frames[0]` into `client.open()` | AES-256-GCM tag failure (wrong key and `"server"` vs `"client"` AAD) |
| `neg-version-downgrade` | Send `ClientHello` v1 for a device with `minProtocolVersion === 2`, or return `ServerHello` v1 to a v2 client | Host emits `RefusalV2("downgrade-refused")`; v2 client rejects v1 `welcome` |
| `neg-inner-token-forbidden` | Seal `{ "type": "request", "id": "1", "token": "aaaa...", "method": "GET", "path": "/api/me" }` on v2 | Host `parseRequestV2` rejects forbidden `token` field and closes socket |

---

## Part B: Authorized device enrollment (NIP-AB-inspired QR and SAS ceremony)

### B.1 Design adaptation from Block Buzz NIP-AB and security bounds

Block Buzz specifies `NIP-AB` ([`docs/nips/NIP-AB.md`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/nips/NIP-AB.md), [`docs/formal/nip-ab/NIP-AB.spthy`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/formal/nip-ab/NIP-AB.spthy), [`crates/buzz-pair-relay/src/lib.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-pair-relay/src/lib.rs), and [`crates/buzz-core/src/pairing/`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-core/src/pairing/session.rs)) to transfer an existing user private key (`nsec`) between peers over an unauthenticated ephemeral Nostr relay (`kind:24134`). Infinite adapts `NIP-AB`'s strongest ceremony primitives while fixing its credential-model mismatch:

| Dimension | Block Buzz `NIP-AB` (`ec6cdf1e2d32`) | Infinite `infinite-enroll-v1` (Part B) |
| --- | --- | --- |
| Secret material on wire | Transfers a long-term private key (`nsec`) inside NIP-44 v2 ciphertext; both devices hold the same key afterward. | Transfers **zero private keys**. The candidate (`Target`) device generates and keeps its own Ed25519 private key locally and registers only its 32-byte `devicePublicKey`. |
| Enrollment authority | Unauthenticated relay; possession of the source keypair implies authority. | Explicit host authority: only the host CLI (`infinite device-add --enroll`) or an authenticated paired `owner` device can mint a short-lived single-use `EnrollmentTicket` bound to `(ticketId, machineId, role, label, expiresAt)`. |
| Relay transport | Dedicated `buzz-pair-relay` sidecar speaking Nostr `REQ`/`EVENT` `kind:24134` with secp256k1 + NIP-44 v2. | Reuses Infinite's existing blind `relay.ts` (`/relay/clients/:machineId`) and direct `/api/remote` socket with zero `relay.ts` persistence or auth changes. Ceremonies encrypt payloads with X25519 + HKDF-SHA-256 + AES-256-GCM from Part A. |
| Dual-consent commit gate | `NIP-AB.spthy` proves `target_decrypts_payload_only_after_dual_consent` for target import; source sends payload before target user approves. | Enforces dual consent **before host public-key commit**: `Authorizer` confirms SAS first (`sas-confirm`), `Target` verifies `transcriptHash` AND confirms SAS second (`target-confirm` carrying `targetCommitSig`), and only then does the host atomically consume the ticket and commit `devicePublicKey`. |
| Lost completion ack | `complete` is advisory; `NIP-AB.md#L502-L517` leaves source in an ambiguous UI state if `complete` drops. | Deterministic reconciliation: `POST /commit` is digest-idempotent for the `Authorizer`, and `Target` reconciles a lost `complete` frame by running a Part A `infinite-remote-v2` handshake and calling `GET /api/me`. |

#### Explicit security bounds and threat disclosures

1. **SAS 20-bit computational collision bound**: As noted in [`NIP-AB.spthy#L84-L90`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/formal/nip-ab/NIP-AB.spthy#L84-L90), symbolic proofs model SAS comparison as ideal key agreement, whereas a 6-digit decimal SAS (`10^6` values) provides `log2(1,000,000) ~= 19.93` bits of collision resistance per online active MITM attempt. An attacker who captures the QR code (`sessionSecret` and `authorizerEphemeralPub`) and races the legitimate `Target` to submit the first `offer` has a `1 / 1,000,000` probability of producing a matching 6-digit SAS. Three protocol rules prevent online brute-force amplification of that bound:
   - Each `EnrollmentTicket` accepts **at most one valid `offer`** (`offer-locked` to the first valid `targetEphemeralPub`) and expires hard after `120` seconds.
   - Any SAS denial (`user_denied`), transcript mismatch (`sas_mismatch`), or invalid commit signature permanently aborts the ticket (`state = "aborted"`).
   - At most `3` active unexpired enrollment tickets may exist concurrently on a host (`429 enrollment-busy`), and minting requires host CLI access or an already-paired `owner` session.
2. **Physical verification assumption**: SAS defense converts network MITM prevention into visual comparison across two physical screens by the human operator. An attacker with simultaneous control of both displays, or an operator who clicks Approve without comparing the 6 digits and role label, bypasses SAS protection.
3. **Blind relay metadata visibility**: `relay.ts` and any TLS-terminating proxy (such as Cloudflare) observe `machineId`, client IP / `/64` prefix, WebSocket open/close timing, and encrypted frame sizes (padded/bounded under 16 KiB), and can drop or delay frames (causing clean 30 s step timeout or 120 s session expiry). The relay never sees `sessionSecret`, `sasCode`, `devicePublicKey`, `role`, `label`, or `deviceId`.
4. **Cloudflare Access gate interaction**: When Cloudflare Access protects the public relay (`docs/security.md#L376`), WebSocket upgrades to `/relay/clients/:machineId` require `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers before traffic reaches `relay.ts`. The QR URI intentionally NEVER embeds Cloudflare Access secrets (exposing a long-lived edge flood-gate secret in a photographed QR code would outlive the 120 s ticket). On an Access-protected relay, the user enters or pastes the Access service token once in `Pair.tsx` / Mac pairing settings before scanning the enrollment QR code.
5. **No hardware attestation claim**: Enrollment authenticates that the human operator holding an `owner` credential or host shell approved the exact candidate device keypair for `(machineId, role)`. It does not attest confidential-VM guest measurements or protect against a compromised host OS.

### B.2 Enrollment authority and durable ticket state machine

#### Initiation paths

Only two authorities can start an enrollment:

1. **Paired `owner` device (`POST /api/devices/enrollments`)**:
   - Admitted on `allowedPath()` (`packages/host/src/remote-access.ts`) and `server.ts` strictly with `requireRole(["owner"])` (`controller` and `viewer` receive `403`).
   - Request schema:
     ```ts
     export interface CreateEnrollmentTicketRequest {
       requestId: string;              // LOWER_UUID, idempotency key
       role: "owner" | "controller" | "viewer";
       label: string;                  // trimmed 1 to 80 chars, no control chars
       sessionId: string;              // HEX_32 = HKDF(sessionSecret, "", "infinite-enroll-session-id-v1")
       authorizerEphemeralPub: string; // HEX_32 (32-byte X25519 public key)
     }
     ```
   - Notice the `Authorizer` generates `sessionSecret` (32 random non-zero bytes) and `(authorizerEphemeralPriv, authorizerEphemeralPub)` locally and sends ONLY the derived `sessionId` and `authorizerEphemeralPub` to the host. Even a passive memory read of `enrollments.sealed` does not contain `sessionSecret`.
   - Response (`201 Created`):
     ```ts
     export interface EnrollmentTicketResponse {
       ticketId: string;            // LOWER_UUID
       deviceId: string;            // pre-allocated LOWER_UUID for the candidate device
       machineId: string;           // LOWER_UUID
       machineLabel: string;
       hostPublicKey: string;       // HEX_32 (Part A transport Ed25519 public key)
       checkpointPublicKey?: string; // HEX_32 (optional Item 7c audit-checkpoint Ed25519 public key)
       role: "owner" | "controller" | "viewer";
       label: string;
       connectOrigin: string;       // config.remote.relay?.url ?? config.origin
       relayed: boolean;
       expiresAt: string;           // ISO-8601 UTC (createdAt + 120_000 ms)
       hostGrantSig: string;        // HEX_64 Ed25519 signature by hostPrivateKey
     }
     ```
   - `hostGrantSig` signs `UTF8(JSON.stringify(["infinite-enroll-grant-v1", ticketId, deviceId, machineId, hostPublicKey, checkpointPublicKey ?? null, role, label, sessionId, authorizerEphemeralPub, expiresAt]))` with `hostPrivateKey`.
2. **Host CLI (`infinite device-add`)**:
   - **Interactive QR/SAS mode** (`infinite device-add --enroll --role controller --name Phone [--config FILE]`): Requires the host API to be running (`serve`) so the enrollment mailbox is reachable; mints an `EnrollmentTicket` with `createdBy: "host-cli"`, renders the QR code in the terminal (Unicode half-block matrix plus printable `infinitepair://...` URI for headless/SSH copy-paste), displays the 6-digit SAS when `offer` arrives, prompts `Approve enrollment of <role> "<label>" showing SAS <6-digits>? [y/N]`, waits for `target-confirm`, and commits atomically.
   - **Offline public-key mode** (`infinite device-add --role controller --name Laptop --public-key-file FILE [--config FILE]`): For scripted or SSH-only laptop setup without a ceremony. The client runs `infinite device-keygen --out client-key.json` locally and prints its 64-hex `publicKey`. The host operator registers `publicKey` directly into `HostDeviceRegistry` (`minProtocolVersion: 2`) and prints `{ deviceId, machineId, hostPublicKey }`. Zero private keys ever leave the client.

#### Durable ticket storage (`stateDir/remote/enrollments.sealed`)

The host persists active and recently settled tickets in `join(config.stateDir, "remote", "enrollments.sealed")` with `writeSealed` (`vault.ts`, scope `"remote-enrollments-v1"`). It retains settled tickets for 24 hours (capped at 256 records) to answer idempotent commit retries and reconciliation queries:

```ts
export type EnrollmentTicketState =
  | "waiting-offer"
  | "offer-locked"
  | "committed"
  | "aborted"
  | "expired";

export interface StoredEnrollmentTicket {
  ticketId: string;
  requestId: string;
  requestDigest: string; // SHA-256 of canonical CreateEnrollmentTicketRequest
  deviceId: string;
  machineId: string;
  role: "owner" | "controller" | "viewer";
  label: string;
  sessionId: string;
  authorizerDeviceId: string; // paired owner deviceId or "host-cli"
  authorizerEphemeralPub: string;
  lockedTargetEphemeralPub?: string;
  committedPublicKey?: string;
  committedTranscriptHash?: string;
  abortReason?: "sas_mismatch" | "user_denied" | "timeout" | "protocol_error" | "revoked";
  state: EnrollmentTicketState;
  createdAt: number; // epoch ms
  expiresAt: number; // createdAt + 120_000
  settledAt?: number;
}
```

**Ticket invariants**:
- Every read, mailbox frame, and commit call sweeps tickets with `now >= ticket.expiresAt` and `state` in `("waiting-offer", "offer-locked")` to `state = "expired"` before evaluating admission.
- If the `authorizerDeviceId` is itself revoked while a ticket is `"waiting-offer"` or `"offer-locked"`, the ticket transitions immediately to `"aborted"` (`abortReason: "revoked"`) and cannot commit.
- Reusing `requestId` on `POST /api/devices/enrollments` with an identical `requestDigest` returns the existing ticket response; reusing `requestId` with a different `requestDigest` returns `409 enrollment-request-conflict`.

### B.3 QR URI format and ephemeral relay ceremony (`infinite-enroll-v1`)

#### QR URI format

```text
infinitepair://<authorizerEphemeralPubHex>?secret=<sessionSecretHex>&url=<percentEncodedOrigin>&machine=<machineId>&v=1
```

**Strict URI validation rules (modeled on [`crates/buzz-core/src/pairing/qr.rs#L105-L214`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-core/src/pairing/qr.rs#L105-L214))**:
1. Total URI length MUST NOT exceed `2048` ASCII characters.
2. Scheme MUST be `infinitepair://`.
3. `<authorizerEphemeralPubHex>` MUST be 64 lowercase hex characters (`[0-9a-f]{64}`) and MUST NOT be all zeros.
4. `secret` query parameter MUST appear once, be 64 lowercase hex characters, and MUST NOT be all zeros (`00..00`).
5. `url` query parameter MUST appear once and percent-decode to a bare `https://` origin (no username, password, path other than `/`, query, or fragment; `http://127.0.0.1:<port>` or `http://localhost:<port>` allowed only in local development).
6. `machine` query parameter MUST appear once and match `LOWER_UUID`. `relayed=1` (optional boolean query parameter, `1` when `url` is a relay origin so Target connects to `/relay/clients/<machineId>`, `0` or omitted when `url` is a direct host origin `/api/remote`).
7. `v` query parameter MUST equal `"1"`. An unrecognized `v` value MUST surface `"This pairing QR code requires a newer version of Infinite."` and abort without connecting. Unknown extra query parameters are ignored.

#### Ephemeral relay mailbox framing and limits

Both `Authorizer` and `Target` open an enrollment WebSocket to `/relay/clients/<machineId>` (when `relayed=1`) or `/api/remote` (when direct). `relay.ts` forwards the connection transparently as an ordinary client channel. `remote-access.ts` identifies an enrollment channel when its first frame has `type === "enroll-subscribe"` or `type === "enroll-send"` and routes it to the host's in-memory `EnrollmentMailbox` instead of `CipherChannel`:

| Constant | Value | Enforcement point |
| --- | --- | --- |
| `ENROLL_SESSION_TIMEOUT_MS` | `120_000` (120 s) | Hard connection and ticket deadline from ticket creation; closes socket and wipes keys on expiry |
| `ENROLL_STEP_TIMEOUT_MS` | `30_000` (30 s) | Per-state timer on `Authorizer` and `Target` waiting for next peer message |
| `ENROLL_MAX_FRAME_BYTES` | `16_384` (16 KiB) | Rejects oversized frames before decryption |
| `ENROLL_MAX_FRAMES_PER_CONN` | `8` | Hard per-connection frame cap (ceremony uses at most 4 frames per side) |
| `ENROLL_DEDUP_TTL_MS` | `300_000` (300 s) | Global `msgId` deduplication window (`DEDUP_CAP = 1024`, fails closed when full after eviction; see [`buzz-pair-relay/src/lib.rs#L84-L93`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-pair-relay/src/lib.rs#L84-L93)) |

Outer mailbox frames visible to `remote-access.ts` (and encrypted inside TLS on the wire, opaque to `relay.ts`):

```ts
export type EnrollmentWireFrame =
  | {
      type: "enroll-subscribe";
      version: 1;
      sessionId: string;        // HEX_32 (must match an active unexpired ticket on host)
      subscriberPub: string;    // HEX_32 (authorizerEphemeralPub or locked targetEphemeralPub)
    }
  | {
      type: "enroll-send";
      version: 1;
      sessionId: string;        // HEX_32
      msgId: string;            // HEX_32 (32 random bytes per message for single-use dedup)
      senderPub: string;        // HEX_32
      recipientPub: string;     // HEX_32
      nonce: string;            // 24 lowercase hex chars (12-byte random AES-GCM IV)
      ciphertext: string;       // lowercase hex AES-256-GCM(enrollPairKey, nonce, plaintext, aad)
    };
```

`EnrollmentMailbox` verifies `sessionId` belongs to an active unexpired `EnrollmentTicket`, allows at most one live subscriber for `authorizerEphemeralPub` and one live subscriber for `targetEphemeralPub` (locked on the first delivered `enroll-send` to `authorizerEphemeralPub`), deduplicates `msgId` atomically, and forwards matching `enroll-send` frames to the single subscriber for `recipientPub`.

#### Ceremony key derivations and verified test vector

Given `sessionSecret` (32 bytes), `authorizerEphemeral` (X25519), `targetEphemeral` (X25519), and `devicePublicKey` (32-byte Ed25519 generated fresh on `Target`):

```text
sessionId      = HKDF-SHA256(ikm = sessionSecret, salt = "",            info = "infinite-enroll-session-id-v1", L = 32)
enrollShared   = X25519(ownEphemeralPriv, peerEphemeralPub)             // 32 bytes; MUST reject all-zero
sasInput       = HKDF-SHA256(ikm = enrollShared,  salt = sessionSecret, info = "infinite-enroll-sas-v1",        L = 32)
sasCode        = ZeroPad6(uint32_be(sasInput[0..4]) mod 1_000_000)      // e.g. "960884"
enrollPairKey  = HKDF-SHA256(ikm = enrollShared,  salt = sessionSecret, info = "infinite-enroll-aead-v1",       L = 32)

enrollAad(frame) = UTF8(JSON.stringify([
  "infinite-enroll-aead-v1",
  frame.sessionId,
  frame.msgId,
  frame.senderPub,
  frame.recipientPub
]))

enrollTranscript = sessionId || authorizerEphemeralPub || targetEphemeralPub || devicePublicKey || sasInput // 160 bytes
enrollTranscriptHash = HKDF-SHA256(
  ikm  = enrollTranscript,
  salt = sessionSecret,
  info = "infinite-enroll-transcript-v1",
  L    = 32
)
```

`enrollTranscript` binds `devicePublicKey` directly alongside `sessionId`, both ephemeral X25519 public keys, and `sasInput` so both sides commit to the exact long-term Ed25519 key being enrolled.

**Normative Part B test vector (`packages/remote/test-vectors/enroll-v1.vectors.json`)**:
- `ticketId`: `"7b9e1a44-3c12-4e89-a5d0-81c2b3a4e5f6"`
- `machineId`: `"4f8c2e10-9a3b-4d7e-8c12-5f6a7b8c9d0e"`
- `deviceId`: `"d290f1ee-6c54-4b01-90e6-d701748f0851"`
- `hostPublicKey`: `"ed54a59fb1ac3a51239351362941b868e85a60e3d7b2485d828821dc7a69c279"`
- `devicePrivateKeySeed`: `"3132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f50"`
- `devicePublicKey`: `"6c28fd058c18c88c6cce2af981d2d11c851b123ed5b69b7876773ed099ea3f83"`
- `sessionSecret`: `"a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2"`
- `authorizerEphemeralPriv`: `"102030405060708090a0b0c0d0e0f000112233445566778899aabbccddeeff01"`
- `authorizerEphemeralPub`: `"9e561235afe72d85b648882c922f335f37fa4df5abd7db3b5bbbee3ca8097428"`
- `targetEphemeralPriv`: `"2030405060708090a0b0c0d0e0f000012233445566778899aabbccddeeff0002"`
- `targetEphemeralPub`: `"162083b24e7d84abdab6a2355744bff3060291727e3f41641893ebc9a0ac3e30"`
- `enrollShared`: `"526861b2d0985596493e8e117c94ef6d6ab82181b8ba3a9632e00164f9e58255"`
- `sessionId`: `"09924cd4c7cbeea835561310e03d700d87cec5303eff2accfa964951c5dfacd6"`
- `sasInput`: `"68e6df3460eb2629a8224734ae67fb8196c12b3c0e746962c3efcd246560d7ab"`
- `sasCode`: `"960884"`
- `enrollPairKey`: `"bc202871c069bddb68ab45f9819196d5b1312f37503e11cc5b08f4af002b8821"`
- `enrollTranscriptHash`: `"272c0bafda89e912a211342a97987423036ad5cdef107993755a7f896b1420be"`
- `deviceProofSig`: `"7cc9359199574529ce5bd041135d2237dd32b1a2deda6fa84badc1e1ef5bb0055e0a7babdc08f0d8fde8411f4ee71b0f759e20f10a684755ad565fa50399c10b"`
- `targetCommitSig` (`role = "controller"`): `"efc7a0cf195947bbd59e19074083b3c641dc746d8a370b12a97fd610fe32868b631b03433ba852144975b656531833ebc0888342ed891bb22cce38435c451008"`

#### Five-step dual-consent protocol and commit gate

Encrypted inner messages (`offer`, `sas-confirm`, `target-confirm`, `complete`, `abort`) travel inside `enroll-send.ciphertext`. Out-of-order message types for the current state are silently discarded without emitting `abort`. This rule blocks relay state-probing (see [`NIP-AB.md#L254-L269`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/nips/NIP-AB.md#L254-L269)):

```mermaid
sequenceDiagram
  participant A as Authorizer (Owner Device or Host CLI)
  participant M as Host EnrollmentMailbox & Registry
  participant T as Target (New Device)

  A->>M: POST /api/devices/enrollments (mints ticketId, 120s TTL)
  A->>M: enroll-subscribe(sessionId, authorizerEphPub)
  Note over A,T: Display & scan QR: infinitepair://authorizerEphPub?secret=...
  T->>M: enroll-subscribe(sessionId, targetEphPub)
  T->>A: 1. enroll-send("offer": {version:1, sessionId, devicePublicKey, deviceProofSig})
  Note over A: Lock to targetEphPub (ignore further offers).<br/>Verify deviceProofSig & sessionId.<br/>Display role, label, machine & 6-digit SAS.
  Note over T: Display 6-digit SAS (awaiting sas-confirm + user approval).
  Note over A: [Consent 1: User approves SAS on Authorizer]
  A->>T: 2. enroll-send("sas-confirm": {transcriptHash, ticketId, deviceId, machineId, machineLabel, hostPublicKey, role, label, expiresAt, hostGrantSig})
  Note over T: Constant-time verify transcriptHash & Ed25519 hostGrantSig.<br/>Show granted role + machineLabel alongside SAS.
  Note over T: [Consent 2: User approves SAS on Target]
  Note over T: Save profile as "pending-verify" in SecureStore/Keychain.<br/>Sign targetCommitSig over ticket + transcriptHash.
  T->>A: 3. enroll-send("target-confirm": {transcriptHash, targetCommitSig})
  A->>M: 4. POST /api/devices/enrollments/:ticketId/commit {deviceId, devicePublicKey, transcriptHash, targetCommitSig}
  Note over M: Verify ticket active & unexpired, targetCommitSig valid.<br/>Atomically mark ticket "committed" + insert PublicDeviceEntry(minProtocolVersion:2).
  M-->>A: 200 OK {committed: true, deviceId}
  A->>T: 5. enroll-send("complete": {success: true, deviceId})
  T->>M: Verify via Part A infinite-remote-v2 handshake + GET /api/me -> promote profile to "active"
```

1. **Step 1 (`offer`, `Target -> Authorizer`)**:
   - `Target` generates `(devicePrivateKeySeed, devicePublicKey)` and signs `deviceProofSig = Ed25519_Sign(devicePrivateKeySeed, UTF8(JSON.stringify(["infinite-enroll-proof-v1", sessionIdHex, authorizerEphemeralPub, targetEphemeralPub, devicePublicKey])))`.
   - Encrypted payload: `{ "type": "offer", "version": 1, "sessionId": "<64-hex>", "devicePublicKey": "<64-hex>", "deviceProofSig": "<128-hex>" }`.
   - `Authorizer` verifies `equalBytes(sessionId)` in constant time, validates `devicePublicKey` and `deviceProofSig`, locks strictly to `targetEphemeralPub`, and displays the confirmation prompt: *"Enroll `<label>` with `<role>` access on `<machineLabel>`? Confirm the new device displays: **960884**"* with **Approve** and **Deny** actions.
2. **Step 2 (`sas-confirm`, `Authorizer -> Target`, Consent 1)**:
   - On **Deny**, `Authorizer` sends `{ "type": "abort", "reason": "user_denied" }`, calls `POST /api/devices/enrollments/:ticketId/abort`, zeroizes ephemeral secrets, and terminates.
   - On **Approve**, `Authorizer` sends `{ "type": "sas-confirm", "transcriptHash": "<64-hex>", "grant": { ticketId, deviceId, machineId, machineLabel, hostPublicKey, role, label, expiresAt, hostGrantSig } }`.
   - `Target` checks `equalBytes(receivedTranscriptHash, expectedTranscriptHash)` in constant time and verifies `hostGrantSig` against `grant.hostPublicKey` and `grant.machineId === qr.machineId`. On mismatch, `Target` sends `{ "type": "abort", "reason": "sas_mismatch" }`, discards all keys, and terminates.
3. **Step 3 (`target-confirm`, `Target -> Authorizer`, Consent 2)**:
   - Only after `transcriptHash` and `hostGrantSig` pass does `Target` enable its **Approve** button and display the exact `grant.role` and `grant.machineLabel` alongside the 6-digit SAS. Until the user taps **Approve** on `Target`, no credential is saved to SecureStore / Keychain and no commit signature is produced.
   - When the user approves on `Target`, `Target` signs `targetCommitSig = Ed25519_Sign(devicePrivateKeySeed, UTF8(JSON.stringify(["infinite-enroll-commit-v1", ticketId, machineId, hostPublicKey, deviceId, role, transcriptHashHex])))`, saves the profile in platform secure storage with `enrollmentState: "pending-verify"`, and sends `{ "type": "target-confirm", "transcriptHash": "<64-hex>", "targetCommitSig": "<128-hex>" }`.
4. **Step 4 (Atomic host commit)**:
   - `Authorizer` verifies `targetCommitSig` against `devicePublicKey` and posts `POST /api/devices/enrollments/:ticketId/commit` `{ requestId, sessionId, deviceId, devicePublicKey, transcriptHash, targetCommitSig }`.
   - The host acquires its device-registry write lock and validates in one synchronous check:
     - `ticket` exists, `ticket.authorizerDeviceId` matches caller (and caller is still an active `owner` or `"host-cli"`),
     - `now < ticket.expiresAt` and `ticket.state` is `"waiting-offer"` or `"offer-locked"` (or already `"committed"` with identical `(deviceId, devicePublicKey, transcriptHash)` for idempotent retry),
     - `devicePublicKey` is a canonical non-small-order Ed25519 key not already active in `HostDeviceRegistry`,
     - `targetCommitSig` verifies under `devicePublicKey` over `["infinite-enroll-commit-v1", ticket.ticketId, ticket.machineId, hostPublicKey, ticket.deviceId, ticket.role, transcriptHash]`.
   - The host writes `device-registry.sealed` (adding the `PublicDeviceEntry` with `minProtocolVersion: 2`) and `enrollments.sealed` (`state: "committed"`, `settledAt: now`) before acknowledging `200 OK`. Because `device-registry.sealed` is the authoritative runtime device list, a crash between the two sealed writes is reconciled at startup: if `device-registry.sealed` already holds `PublicDeviceEntry` with `ticketId`, startup recovery marks `enrollments.sealed[ticketId].state = "committed"` idempotently.
5. **Step 5 (`complete` and zeroization)**:
   - `Authorizer` sends `{ "type": "complete", "success": true, "deviceId": "<uuid>" }` (or `success: false` if commit returned a terminal `4xx` refusal). Both devices close their enrollment sockets and zeroize `sessionSecret`, ephemeral private keys, and `enrollPairKey`.

### B.4 Failure, expiry, and lost-acknowledgment reconciliation

| Boundary / fault | Authorizer outcome | Host durable state | Target outcome & reconciliation |
| --- | --- | --- | --- |
| MITM captures QR and sends `offer` first | Locks to MITM `targetEphemeralPub`; displays MITM-derived SAS that disagrees with user's physical `Target` screen; user taps **Deny**. | Ticket marked `"aborted"` (`user_denied`); zero device keys added. | Legitimate `Target` receives no `sas-confirm` within 30 s (`ENROLL_STEP_TIMEOUT_MS`), zeroizes keys, prompts for new QR. |
| User abandons ceremony or closes app before Step 4 | Ticket timer expires. | Swept to `"expired"` at `createdAt + 120_000` ms; zero device keys added. | Unapproved `Target` stores nothing. |
| Crash or disconnect after Step 3 (`Target` Consent 2) BEFORE Host Step 4 commit finishes | `Authorizer` did not receive `200 OK`; if ticket still `< 120 s` and reconnects, can retry `POST /commit` idempotently; otherwise ticket expires. | Ticket reaches `"expired"`; `devicePublicKey` is NOT in `HostDeviceRegistry`. | `Target` misses `complete` (30 s timeout) and runs **Part A reconciliation** (`infinite-remote-v2` handshake + `GET /api/me`). Host returns `RefusalV2("device-refused")`. `Target` deletes `"pending-verify"` profile and reports `"Enrollment did not complete. Scan a new QR code."` |
| Host commits Step 4, then `200 OK` HTTP response to `Authorizer` drops | `Authorizer` receives `delivery-unknown` and retries `POST /api/devices/enrollments/:ticketId/commit` (or `GET /api/devices/enrollments/:ticketId`) with the same payload. | Exact `(deviceId, devicePublicKey, transcriptHash)` match returns idempotent `200 OK { committed: true, deviceId }`; mismatched payload returns `409 ticket-already-consumed`. | Once `Authorizer` reconciles `200 OK` (or directly via `Target`'s own Part A check below), `Target` activates. |
| Host commits Step 4, `Authorizer` sends Step 5 `complete`, and relay drops `complete` | `Authorizer` shows `"Enrolled <label> (<role>)."` | `devicePublicKey` is active in `HostDeviceRegistry` (`minProtocolVersion: 2`). | `Target` hits 30 s timeout waiting for `complete` and automatically runs **Part A reconciliation** (`ClientHelloV2` -> `ServerHelloV2` -> `ClientAuthV2` -> `GET /api/me`). `GET /api/me` succeeds (`200 OK`, `machine.id` and `role` match). `Target` promotes profile from `"pending-verify"` to `"active"` without re-pairing! |
| Network goes completely offline after Step 3 (`Target` Consent 2) | `Authorizer` instructs owner to check `infinite device-list` or Devices settings once online. | Either `"committed"` or `"expired"` depending on whether Step 4 landed before outage. | `Target` Part A reconciliation fails with `"offline"` (distinct from `"device-refused"`). `Target` keeps `"pending-verify"` state with an explicit **Verify connection** button and **Discard** button until network returns. |

---

## Verification, seeded simulator, and cross-spec touchpoints

### Cloud verification and seeded simulator contract

Per `AGENTS.md`, all verification runs on an enrolled cloud runner via `npm run check` (plus `npm run lint -w @infinite/mobile`, `npm run typecheck -w @infinite/mobile`, and macOS `InfiniteCoreTests` when a dedicated macOS runner is provisioned):

1. **Cross-runtime vector suite (`tests/remote-crypto.test.ts` and `TransportSafetyTests.swift`)**:
   - Execute `packages/remote/test-vectors/remote-v2.vectors.json` (positive golden handshake + bidirectional frames + all 11 negative mutations) and `packages/remote/test-vectors/enroll-v1.vectors.json` across `@noble/*`, `nodeRemoteCrypto`, and Swift `CryptoKit`.
   - Assert byte-for-byte identical ciphertexts and handshake frames between `@noble/*` and `nodeRemoteCrypto` in all four client/server combinations (`noble<->noble`, `noble<->node`, `node<->noble`, `node<->node`).
2. **End-to-end integration tests (`tests/remote-access.test.ts`)**:
   - Verify `infinite-remote-v2` over `relay.ts` for HTTP RPC (`GET /api/me`, session creation, control leases), terminal streams (`openTerminal`), and live event streams (`openEvents`). Assert that relay wire captures contain zero `token`, zero `devicePublicKey`, zero `sessionId`, and zero plaintext paths.
   - Verify live 1-second revocation teardown on v2 channels, `RemoteLoopbackBridge` rejection of non-loopback or Origin-bearing `InfiniteRemote` headers, and direct-HTTP `Bearer` coexistence.
   - Verify `POST /api/devices/self/upgrade-v2` -> v2 reconnect -> `minProtocolVersion: 2` latch -> refusal of subsequent v1 `ClientHello` with `"downgrade-refused"`.
3. **Seeded durable-state simulator (`tests/remote-enrollment-and-latch-sim.test.ts`)**:
   - Because `device-registry.sealed` and `enrollments.sealed` persist durable security state across restarts, a seeded fault-injection simulator generates randomized sequences of v1 connects, v2 upgrades, v2 connects, downgrade attempts, ticket mints, adversarial MITM offers, SAS denials, clock advances past 120 s, crash cuts between `device-registry.sealed` and `enrollments.sealed`, lost `POST /commit` responses, lost `complete` frames, revocations, and host restarts from a printed seed.
   - Named invariants checked after every step, each paired with one mandatory red mutant that the simulator MUST catch:

| Invariant | Property asserted after every step | Mandatory red mutant |
| --- | --- | --- |
| `I1_NoDowngradeAfterLatch` | Once any v2 handshake succeeds for `deviceId` (or `deviceId` enrolled via v2), no v1 handshake for `deviceId` ever succeeds across restarts or crashes. | Skip writing `latchedAt` to `device-registry.sealed` before `ServerHelloV2` / `CipherChannel` open, or fall back to `config.tokens` on reload. |
| `I2_SingleUseTicket` | Each `ticketId` produces at most one enrolled `deviceId` and `publicKey`; replay with a different `publicKey` or after `"aborted"` / `"expired"` never adds a device. | Allow `POST /commit` when `ticket.state === "committed"` without comparing `committedPublicKey` and `committedTranscriptHash`. |
| `I3_DualConsentRequired` | No `PublicDeviceEntry` enters `HostDeviceRegistry` without a valid `targetCommitSig` over `(ticketId, machineId, hostPublicKey, deviceId, role, transcriptHash)` AND an active unrevoked `Authorizer` at commit time. | Omit `Authorizer` active-owner recheck or `targetCommitSig` verification during `POST /commit`. |
| `I4_LastOwnerPreserved` | At least one non-revoked `"owner"` device always remains in `HostDeviceRegistry`. | Permit `revoke` when remaining `"owner"` entries exist only in `revokedDevices`. |
| `I5_CrashReconciliationConvergence` | Any crash between writing `device-registry.sealed` and `enrollments.sealed`, or any dropped `complete` frame, converges on restart + `Target` Part A `/api/me` probe to exact agreement between `HostDeviceRegistry` and `Target` profile state. | Skip startup reconciliation of `enrollments.sealed` from `device-registry.sealed.ticketId` so a committed ticket remains re-consumable or reports expired. |

### Cross-spec touchpoints and documentation updates

1. **Item 7c (`docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md`)**:
   - `HostDeviceRegistry` mutations (`device.enrolled`, `device.upgraded-v2`, `device.protocol-latched`, `device.revoked`) and enrollment ticket settlements (`device.enrollment-minted`, `device.enrollment-aborted`) invoke `AuditChain.appendInTx(tx, { action, actor: { kind, id }, object: { kind: "device", id: deviceId }, detail })` with opaque `deviceId`, `role`, `publicKeySha256`, and zero secret strings.
   - `EnrollmentTicketResponse`, `POST /api/devices/self/upgrade-v2`, and `infinite device-add` carry optional `checkpointPublicKey` inside the host-signed grant so newly enrolled and upgraded v2 clients pin Item 7c's audit-checkpoint Ed25519 verification key alongside `hostPublicKey` without trust on first contact.
2. **Item 5 (`docs/superpowers/specs/2026-12-29-live-change-hints-and-outbox-design.md`) and Item 2 (`docs/superpowers/specs/2026-12-29-blackboard-reconciliation-design.md`)**:
   - Part A removes `token` from `events-open` and `events-close` at the transport layer and keeps inner `events-open` payload fields orthogonal so LiveFeed v2's multi-topic `cursors` map layers directly inside `RemoteEventsCommandV2`.
   - `RemoteLoopbackBridge` populates `res.locals.deviceId` and `res.locals.role` on every forwarded request so Item 2's Blackboard sync tokens (`viewerDeviceId`, `viewerRole`) work unchanged without inner bearer tokens.
   - Part B's `POST /api/devices/enrollments` and `POST /api/devices/enrollments/:ticketId/commit` enforce Item 5's `requestId` + `requestDigest` correlation rules (`409` on mismatched payload reuse and authoritative reconciliation reads on `delivery-unknown`).
3. **Item 6 (`docs/superpowers/specs/2026-12-29-push-generations-and-ci-signals-design.md`)**:
   - `RemoteLoopbackBridge` supplies `res.locals.deviceId` for `POST /api/devices/push` (`PushStore.add`) and `DELETE /api/devices/push` (`PushStore.removeForDevice`). Revoking `deviceId` in `HostDeviceRegistry` invokes `PushStore.retainDevices` to purge push registrations for the revoked `deviceId`.
4. **Item 3 (`docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`) and Item 4 (`docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`)**:
   - Device revocation advances the `device-auth:<deviceId>` monotonic authority generation, invokes `EffectGate.fenceAfterDurableCommit` to drain admitted pre-revocation effects, and aborts open `EnrollmentTicket` records authored by `deviceId`.
   - `HostDeviceRegistry` and `DeviceEnrollmentService` accept an optional `ConformanceTracer` (`NOOP_TRACER` by default) and emit space-free steps inside `if (tracer.enabled) tracer.record("remote-enrollment", entityId, kind, payload)` for simulator trace replay.
5. **Tracked documentation updates at implementation time**:
   - Update `docs/adr/0002-remote-encrypted-channel-and-sync-contracts.md` Decision 1 (this spec supersedes the v1 non-forward-secret channel decision), `docs/security.md#remote-machine-transport`, `docs/remote-machines.md`, and `docs/desktop.md` to document `infinite-remote-v2`, public-key storage, and `infinitepair://` QR/SAS enrollment.
