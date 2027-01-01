# Remote machines

Infinite provides one phone and Mac interface for independently paired machines. Select a machine, choose a configured project and agent, then create or steer its sessions. An owner key permits creation, resumption, and termination; a controller key permits steering; a viewer key permits monitoring. CmuxControl remains an independent cmux controller and is not a dependency.

A machine can be a cloud host or an online laptop. The laptop must be awake, connected, and running Infinite. Closing a client or disconnecting a phone leaves its sessions running. Laptop sleep does not move a laptop process to the cloud. Codex's separate [laptop execution mode](hybrid-execution.md) has its own preparation and handoff requirements; selecting a machine in these clients does not enable that flow.

## Set up a machine

Use Node.js 22.14+ and install/authenticate the desired providers on that machine. Run these commands from the Infinite repository. Use the compiled host CLI for setup. The [installed terminal CLI](cli.md#install-and-pair-another-laptop) can pair directly or through the relay.

```sh
npm ci
npm run build
node packages/host/dist/cli.js init --local --name Laptop --cmux --remote --project /srv/projects/example --config /private/infinite/config.json
node packages/host/dist/cli.js machine-info --config /private/infinite/config.json
node packages/host/dist/cli.js serve --config /private/infinite/config.json
```

The paths above are placeholders. Choose private configuration/key storage and an actual project directory. `--local` allows a loopback origin. For a cloud runner, omit it and provide its private HTTPS `--origin`. Omit `--cmux` on machines without cmux. Add `remote: {"enabled": true}` to an existing single-tenant config to enable encrypted direct access; `connect-relay` also enables it. Existing configs receive a stable machine ID derived from their vault key; `machine-info` reports it. New configs store a random ID explicitly.

The machine owns provider credentials and configured project directories. A session created from a phone runs in the selected machine's project; it does not copy the phone's files or silently select another machine. Separate projects/worktrees are required for independent concurrent writers.

```sh
node packages/host/dist/cli.js project-add example /srv/projects/example --name Example --config /private/infinite/config.json
node packages/host/dist/cli.js device-add --enroll --role owner --name Phone --config /private/infinite/config.json
node packages/host/dist/cli.js device-keygen --out /private/laptop-v2.json
node packages/host/dist/cli.js device-add --role controller --name Laptop --public-key-file /private/laptop-v2.pub.json --config /private/infinite/config.json
node packages/host/dist/cli.js install-service --config /private/infinite/config.json
```

Use a new project ID when adding to an existing configuration. `init --remote` and `connect-relay` generate the host's static Ed25519 identity key (`remote-host-ed25519.key`, mode `0600`) beside `vault.key`, and `machine-info` prints `hostPublicKey` and `remoteProtocols`. Existing direct remote-enabled hosts upgrading to `infinite-remote-v2` provision their static host key once with `node packages/host/dist/cli.js host-key-init --config /private/infinite/config.json` (preserving the existing `machine.id` and refusing to overwrite an existing key). `device-add --enroll` mints a single-use 120-second enrollment ticket, prints a terminal QR matrix and an `infinitepair://` URI for the phone or Mac client, displays a 6-digit SAS code after the candidate connects, and commits the device's Ed25519 public key into `stateDir/remote/device-registry.sealed` (`minProtocolVersion: 2`) only after both screens confirm. For scripted or SSH-only setup, generate a keypair locally with `device-keygen` (which writes the private keypair to `--out` and a separate public-only `.pub.json` file) and register only the public-only file with `device-add --public-key-file`. Legacy `device-add --token-file` remains available for direct CLI bearer pairing and v1 clients, which upgrade in place via `POST /api/devices/self/upgrade-v2` and latch `minProtocolVersion: 2` on their first v2 handshake. Use `device-list` to inspect active devices and `device-scrub-v1` to promote latched v2 devices out of `config.tokens`.

`install-service` installs one current-user login service on macOS or Linux, using the compiled checkout and current Node/PATH. Keep that checkout available. It does not keep a laptop awake or authenticate providers. `uninstall-service` removes the service. Machine-level service behavior should be verified on the deployment platform before relying on unattended restarts.

To revoke a device, run `device-revoke DEVICE_ID --config /private/infinite/config.json` with the compiled host CLI. Revocation writes to `device-registry.sealed`, which the running host reloads on its 1-second revocation tick so active v2 channels, terminals, and live event streams close within 1 second without requiring a host restart. At least one active owner device must remain.

## Access from any network

Direct access works over private HTTPS, such as Tailscale Serve, while every client can reach that private network. For a phone or laptop without that VPN, run a separate relay behind public HTTPS. The runner opens an outbound connection, so the laptop needs no inbound port forwarding. The [phone access guide](../deploy/ubuntu/public-relay.md) publishes the relay through Cloudflare Tunnel and gates it with a Cloudflare Access service token, so unauthenticated traffic stops before it reaches the server.

On the relay machine:

```sh
node packages/host/dist/cli.js relay-init --port 4790 --proxy-socket /private/relay-proxy.sock --client-address-header cf-connecting-ip --config /private/relay.json
node packages/host/dist/cli.js relay-add --machine MACHINE_UUID --token-file /private/registration.key --config /private/relay.json
node packages/host/dist/cli.js relay-serve --config /private/relay.json
```

Replace `MACHINE_UUID` with `machine-info`'s ID. Transfer the registration file privately to that machine. The relay stores only its hash; each machine needs a distinct registration. Restart the relay after registration changes. Publish the relay through a tunnel or reverse proxy on the same machine that forwards WebSocket upgrades. With `--proxy-socket`, the proxy connects to that Unix socket. The relay makes it mode 0600 under its own account, so the proxy must run as root (as cloudflared's installed service does) or as the relay account. Client channels are then accepted only there, and the relay reads `--client-address-header` (which the proxy must set on every request) only there, to limit upgrade attempts and concurrent channels per client address (four by default, per /64 for IPv6). The loopback port then serves only runner registrations. Without a proxy socket, publish the loopback port directly; every proxied client then shares one address. The relay serves only `/health`, `/relay/hosts/:machineId`, and `/relay/clients/:machineId`. It does not serve the web client or expose the runner's ordinary HTTP API.

On the runner:

```sh
node packages/host/dist/cli.js connect-relay https://relay.example.com --token-file /private/registration.key --config /private/infinite/config.json
```

When the relay runs on the runner's own machine, use its loopback address, such as `http://127.0.0.1:4790`, so the runner's registration does not pass through the public proxy, and pass `--public-origin https://relay.example.com` (stored as `remote.relay.publicUrl`) so enrollment QR codes advertise the public relay HTTPS origin to phones and Macs. Restart the runner API. In phone **Add machine**, enter the relay HTTPS origin, machine ID, and that machine's paired device key, plus the Access client ID and secret when Cloudflare Access protects the relay. Leave machine ID empty for a direct host connection. Direct and relayed phone connections use the encrypted socket and require remote access enabled on that host. The phone does not fall back to bearer HTTPS if the encrypted endpoint is unavailable. Native credentials live in platform secure storage. The dedicated [Mac client](desktop.md) uses the same Infinite endpoint and additionally supports separately enrolled direct cmux connections.

The relay serves no browser client. A relay that supplied browser code would make its operator a trusted supplier of executable code, and browsers cannot send the Access headers on a WebSocket upgrade. See [security](security.md#remote-machine-transport).

## Sessions and cmux

Mobile and macOS share the same host sessions and lifecycle controls, while specializing their views (see the [three-client capability matrix](diagrams/understanding-and-clients.svg)): the phone client provides Board, Decision Queue (`/decisions`), Goal Reported numbers curves, Sessions Brief (read-only screen plus steering without xterm PTY), Understand & diagrams, read-only project file previews, and Expo push; the Mac client provides WKWebView xterm terminals, split panes, Files & Sync, Understand, Resources, and direct cmux connections. Drafts, caches, routes, and input ownership are scoped by machine and session. Switching machine never transfers control. Notifications identify the exact paired machine; notifications for an unpaired machine do not open a different host's session. Dictation uses native speech recognition (`ExpoSpeechRecognition`) on the phone, optionally cleaned through `POST /api/dictation/cleanup`, and never sends automatically.

The cmux backend supports Claude Code and Codex. Discovery uses cmux's workspace tree, Vault history, hook session records, and pending Feed items. Only sessions inside configured project roots are imported. cmux must provide the relevant JSON RPC methods and maintain provider hooks/history. `cmux.command` can select its executable; `cmux.hooksDir` can override its hook directory. Missing cmux or unverifiable foreground state disables input rather than sending text to a shell.

An existing native conversation receives a stable Infinite ID. Imported sessions remain owned by cmux; Infinite does not move their process under a worker. New cmux sessions use the configured provider command and project in a new cmux workspace. A current remote input lease, matching surface, and verified foreground provider process are required before mutation. Local keyboard input and CmuxControl are outside Infinite's lease boundary and can still change the screen. Infinite rechecks prompts before answering, refuses normal chat while a decision or unfinished local draft is present, and never approves provider permissions automatically.

A yes-or-no answer on a cmux screen sends the letter, reads the screen for up to half a second, and sends Enter only if the screen is unchanged or shows only that letter after the question. Otherwise the receipt stays uncertain. Authenticated Feed questions accept explicit text, including one answer per line for multiple questions. Plan feedback without an approval choice rejects the plan. An unavailable Feed keeps a known unresolved decision blocked until a fresh Feed observation resolves it. Unsupported screen-only questions must be answered in native cmux on the machine; Infinite Terminal does not bypass an open decision. An exited Infinite recording does not hide a live cmux continuation of the same conversation.

For cmux, Terminal shows periodically captured plain screen snapshots at the observed viewport size. It is not a lossless PTY recording and does not resize the cmux window. Chat reads available native transcript entries with an opaque cursor. Infinite worker Chat shows submitted input with confirmed delivery and explicit provider message/tool signals; it may omit output that only exists in Terminal. Chat delivery is not proof that a model accepted or executed a request.

Files accepts a project-relative path, resolves symlinks, and rejects files outside the selected session directory. Previews are bounded to 1 MiB of text or 2 MiB of supported images. It is a convenience within the trusted runner, not a sandbox against a malicious local account changing the filesystem. Hybrid workspace previews are refused because the actual executor can differ from the host directory; inspect the executor or obtain an explicit recovery copy.

Explicit Resume is available after confirmed exit when a supported native conversation ID was recorded. Infinite worker resume creates a new runtime and recording with a new request ID; concurrent requests for the same recorded conversation attach to its existing continuation. Each request retains its result across API restarts and process exit. A fresh request is required to start a later continuation, and an unreachable continuation blocks another launch. cmux resume launches the recorded conversation in a new workspace. Neither resends the initial prompt. An unavailable process cannot safely be treated as exited. Grok worker resume and automatic process recovery after host reboot are not implemented.

Concurrent cmux observations share queued work. Each queue admits at most eight waiting observations or eight waiting mutations; controls run before queued observations, and observations expire after five seconds waiting. Busy reads return an explicit unavailable state or a retryable busy error. Admitted mutations still perform fresh permission, foreground, and lease checks and retain their delivery receipts.

## Request and failure contract

`GET /api/me` returns `machine`, enabled `backends`, and `backendProviders`. `POST /api/sessions` accepts optional `backend: "infinite" | "cmux"` and a stable `requestId`. Session records include `machineId` and `backend`. Additional endpoints are:

| Operation | Endpoint | Contract |
| --- | --- | --- |
| Session list | `GET /api/sessions?since=` | Optional version held; answers `{ version, unchanged: true }` or `{ version, sessions }` ([architecture](architecture.md)) |
| Chat | `GET /api/sessions/:id/messages` | Optional opaque `after` and bounded `limit`; returns messages, cursor, more, source |
| File preview | `GET /api/sessions/:id/file?path=` | Project-relative text or supported image |
| Resume | `POST /api/sessions/:id/resume` | Owner, stable requestId, explicit native continuation |

The shared `@infinite/remote` client carries authenticated HTTP RPC over encrypted WebSocket frames, multiplexes bounded terminal streams (`openTerminal()` / `terminal-open`), and multiplexes live event streams (`events-open`, bridging `GET /api/events`).

The host's `allowedPath()` allowlist (`packages/host/src/remote-parsers.ts`) admits sessions, teams (including `context-usage` and blackboard `entries` reads), goals, missions (including `progress`), Board, Decision Queue, Swarm graph and context reads, and the routine list. It also admits Understanding (including `work/:workId` reads and `work/:workId/refresh` posts), behaviors, permission reviews and marks, halt and fuse status, usage, costs, plans, repair loops, interrupted tasks, dictation cleanup, push registration, project groups, `sync/apply`, project file transfers and machine resource reads.

The host checks the paired device's role on each request. Owners, controllers and viewers can read `GET /api/goals/:id/record` and `GET /api/goals/:id/verdicts`. Owners and controllers can read `GET /api/permissions/status`. Only owners can correct a goal with `POST /api/goals/:id/record`, extend its time with `POST /api/goals/:id/extend`, rate a task with `POST /api/teams/:id/tasks/:taskId/rating` or refresh a GitHub-backed project with `POST /api/projects/:id/source/refresh`.

The relay refuses blackboard entry withdrawal, halt release and fuse close. It also excludes native provider gateways, arbitrary forwarding and arbitrary native launch arguments. Prompt checks and device-bound leases still apply. The installed terminal CLI uses the same encrypted client when you [pair through the relay](cli.md#pair-through-the-relay) with `--machine`. Commands outside the allowlist require a direct connection. See the [desktop protocol extension](desktop.md#remote-api-extension).

A response to a `GET` that is larger than 4 MiB is refused with `413` and code `response-too-large`. The team list is the one exception: when `GET /api/teams` in full exceeds the limit, the channel answers `GET /api/teams?view=list` in its place ([teams](teams.md)). For every other method the host has already handled the request, so the channel answers `502` with code `delivery-unknown`.

Reconnect never replays pending mutations. A lost receipt is uncertain even if the connection returns. Explicit retry keeps the same request ID and payload. New session creation records durable intent before spawning; an ambiguous outcome cannot silently create a second process. A creation response with HTTP 400 and code `invalid-create` rejects the request before launch, so the form can be corrected. Pending creation and lifecycle receipts survive navigation within the running client and settle only their matching request. A fresh confirmed process exit retires an unconfirmed End request and exposes explicit Resume, while still reporting that End delivery was unconfirmed. Cached, unavailable, and recording-error observations cannot do this. An offline machine is unavailable; other paired machines remain independently usable. No component infers task completion from silence or an idle terminal.
