# Team members in Sprites

This design runs background team members in Fly Sprites 2 virtual machines. The host stays the control plane: it keeps every journal, makes every permission decision, integrates every result, and holds every provider login. A Sprite runs the member runner, the provider and its tools. The runner and launch operation are implemented in isolation. Placement, worker attachment, collection and team integration below describe the target behavior.

[Sprites](sprites.md) covers the host's Sprites API client, ledger, budget gate and sweep. [Sprite subscriptions](sprites-subscriptions.md) covers how a member reaches its model without a login in the Sprite.

## Scope

Phase 1 runs Claude Code and Antigravity members entirely inside a Sprite. It covers scouts, project managers, implementers, reviewers and integrators. Three kinds of session stay on the host:

- delivery, because it publishes through the host's GitHub proxy;
- permission coordinators and mission coordinators, because they decide for other sessions;
- interactive sessions.

Phase 2 moves Codex members. Codex keeps its conversation and ChatGPT login in an app-server on the host and runs tools in the Sprite through `codex exec-server`, using the host's existing Codex executor path. Phase 3 reattaches running members after the worker process or the host machine dies.

## Placement

A member's placement is `host` or `sprite`. It is decided once, when the member is created, from configuration alone:

- the host has Sprites configured;
- the project allows Sprite placement;
- the role and provider are in scope.

The budget gate does not change placement. A gate hold keeps a Sprite member `queued` with the hold's reason, the way the spend fuse holds launches today. It never switches a member to a paid API key.

The session keeps `executionLocation: "cloud"`, so clients see no new value. Its `runtime.transport` becomes `sprite`, and the session records the Sprite name and the Sprite-side working directory.

## Golden image

Each member Sprite forks a [golden checkpoint](sprite-launch.md#prepare-a-golden). The key covers the caller's build commit, repository lockfile hash, toolchain inputs and recipe version. The image includes nftables, Node, the provider CLIs and the repository with dependencies installed. Root owns the runner's copy of the host dist, Zod and node-pty under `/opt/infinite`. The agent owns its home, workspace and scratch directory and has no sudo.

The golden build runs the same lockdown and agent probes as the runner before checkpointing. It sets `auto_idle: false` and cold stops the source after checkpointing. Forks copy the source's current config. With automatic idle stops disabled, members keep running while the host is disconnected.

## Launch

The API process owns a [durable launch operation](sprite-launch.md#start-a-member). The planned team launcher uses it as follows.

1. It calls `SpriteBudget.reserve`, which asks the gate and writes the `creating` ledger record in one synchronous step, so the reservation never counts against its own admission. The caller's replayable reservation callback has 30 seconds to store the name on the member record before the fork. While the operation runs, it adds the name to `SpritesService.launches.active`, so the sweep never settles a reservation that is still being created. Startup sets `launches.recovered` after it handles readable records and isolates unreadable ones. Until then, the sweep holds creating records. After recovery it still holds a creating reservation whose launch record is quarantined. The host requires `SpritesService.ownerLabel` on creates and forks. A fork can inherit that label from the golden when an override is denied. The sweep checks ownership before deletion. A retry after an API restart finds the reserved name and reuses the Sprite if it exists, so it never forks twice. `markLive` refuses a reservation the sweep already settled, and the operation then deletes the Sprite it created.
2. It checks out the member's base commit. Only a missing commit needs a Git bundle over exec stdin. A replacement member can also receive a working tree overlay.
3. It installs the team context for the agent and writes a private `launch.json` for the runner. The launcher supplies these fields.
   - The provider argv uses the Sprite's Node and dist paths. The builder omits sudo and host-only paths such as the repository graph.
   - The working directory and scratch directory belong to the agent.
   - The environment allowlist excludes the host's `HOME`, `PATH`, egress proxy, GitHub grant and GitHub proxy. Separate [gateway bindings](sprites-subscriptions.md) select the connector for each provider URL.
   - The launcher sets the terminal size, the agent account and a Sprite-local hook token.
4. It registers `member-runner` with `restart: always`. Sprites starts services as `sprite`, so the service uses `/usr/bin/sudo -n /usr/local/bin/node /opt/infinite/packages/host/dist/sprites/runner.js serve --dir D`. The caller waits for the runner's `started` record before creating the host session. The manager's 4-second startup wait therefore never covers Sprite setup. The operation records a setup failure as a launch failure.
5. The worker receives the Sprite name and a Sprites token attenuated to that one Sprite through its bootstrap. It never sees the organization token.

## Runner

`runner serve --dir D` reads `D/launch.json`. Pass `--argv-file F` to read another private file. The runner checks the directory and opens the launch file without following symlinks. Both must belong to its effective UID and exclude group and other access. Production uses mode `0700` for D and `0600` for the file. Root requires every ancestor of both paths to be a real directory owned by root without group or other write bits. Attach checks D and its parents too.

### Threat model

The runner trusts the guest kernel, platform services and the root-owned runtime. Treat the provider, its workspace and every process with the agent UID as untrusted. Each member has its own Sprite and agent account.

- `agent` can write its home, workspace and scratch files. It can use the runner's loopback hooks with its local token and call the selected gateway connectors. The platform resolver on `127.0.0.1:53`, over UDP and TCP, and ordinary egress remain available subject to platform policy. The world-writable `/.sprite/log` pipe permits log injection.
- With lockdown in force, `agent` cannot use the platform API socket, reach the management or private network prefixes, or connect to a DNAT TCP port on any address. This blocks direct access to the platform gateway and service routes. The account cannot run passwordless sudo, alter the trusted runner, read the private member directory or attach to the runner. The platform protects its notify socket under `/.fly/run/system` with mode `0700`.
- On the default image a warm stop and wake changed the boot ID and reset uptime. The API socket returned on a new inode as `root:root 0666`. The firewall table and IPv4 dial port survived that cycle. A cold stop preserves only files. The runner repeats lockdown at service startup in both cases. A change during a session can expose access until the next watchdog check. The guest has no Yama ptrace setting, so the runner removes surviving agent processes before probing.

### Lockdown and startup

The runner verifies the configured UID and GID against the agent account before its first lockdown. On every service start and host relaunch it clears supplementary groups and kills processes under those IDs. Root then performs the following steps.

1. Set `/.sprite/api.sock` to `root:sprite 0660`. Read the complete `nft -j list ruleset`. Require the IPv4 `s2dial` output route for `198.18.0.0/15`. Every DNAT must have a supported TCP destination prefix and a port on `127.0.0.1` or `::1`. The default image also routes `fdaa::/16` through `s2fly`.
2. Replace `inet infinite` in one transaction. At output priority 10, reject the agent UID's original IPv4 and IPv6 destinations in each matched prefix. Reject TCP to every distinct DNAT port regardless of address. Read back the installed filter and routes.
3. As the agent, require connection failure at `198.18.0.1:80`, one address in each IPv6 prefix on port 80 and every DNAT port on both loopbacks and the first non-loopback IPv4 address. A write-open of the API socket must fail with `EACCES`. The probe checks its effective IDs and requires a failed `/usr/bin/sudo -n true`.

The runner uses absolute command paths and a fixed environment. A failed lockdown triggers another kill of the verified account. A failed start writes `Sandbox lockdown failed` and leaves the host link available. The runner buffers early provider output until it has recorded the start and bound the link.

Every five seconds the runner checks the socket's owner, group, mode, device and inode, the set of DNAT routes and the installed filter. Checks and relaunches share the runner command queue. On drift or a read failure the runner stops accepting output from the old PTY, kills agent processes, reapplies lockdown and writes `Sandbox changed`. If repair fails it retries protection without starting a provider. Only an explicit host relaunch can start one.

### Launch fields

| Field | Value |
| --- | --- |
| `argv` | A nonempty array of strings. The first string names the executable. |
| `cwd`, `env` | An absolute Sprite working directory and a map of environment names to strings. The launcher builds the allowlist. The runner adds `TERM`, `INFINITE_HOOK_URL` and `INFINITE_HOOK_TOKEN`. For Claude it also sets `INFINITE_TRUSTED_WORKSPACE` to `cwd`. |
| `user` | Production launches supply `{uid, gid, home, name}`. The numeric IDs are positive, `home` is absolute and `name` is the agent account name. The runner requires root and sets `HOME`, `USER` and `LOGNAME` from this object. Root refuses a launch without this field. |
| `testOwnAccount` | A non-root runner requires the literal `true` and no `user` to run a test provider in its own account. Root and the host launch schema reject this field. |
| `gateways` | Optional array of `{env, connector, suffix?}` bindings. The runner sets each variable to the [loopback gateway URL](sprites-subscriptions.md) before spawning. |
| `cols`, `rows` | Initial terminal dimensions, each an integer from 1 through 65535. |
| `provider` | Set this to `claude` or `antigravity` for a member. Claude needs a Sprite `HOME` for the workspace trust CLI. A test provider can omit this field. |
| `scratch` | An optional absolute Sprite directory for `TMPDIR`. |
| `hookToken` | An optional Sprite bearer token of at least 32 URL-safe characters. The runner generates a random token when omitted and writes the token to `D/hook.token` with mode `0600`. |
| `hookWaitMs` | An optional offline wait of 1 through 5000 milliseconds. The default is 5000. |
| `silenceMs` | An optional attachment silence timeout in milliseconds. The minimum is 10000, twice the 5000 millisecond ping interval. The default is 15000. |

The runner owns the PTY, the local HTTP server and the durable logs.

- A single 10 second start budget covers lockdown, executable access, Claude workspace trust and the check before PTY spawn. Children start in `/` with the configured UID and GID. A fixed shell command changes into the workspace under that identity and executes the supplied argv. The executable check and trust step run under the same identity as the provider.
- The HTTP server listens on loopback. It sends `/hook/...` requests over the host link and streams `/gateway/...` requests directly to allowlisted connectors. Gateway requests never enter the hook queue or the host link.
- The runner holds `D/lock.sock` and is the only writer of `D/out.jsonl`. It checks for a live listener before removing a stale socket.
- The runner accepts host attachments on a Unix socket `D/attach.sock`. The runner binds under umask `0077` and sets the socket mode to `0600`. Only a valid handshake can replace the current attachment.
- The runner runs the exit step before it records an exit. The current step skips the transcript drain. The integration step will run `hook-relay.js drain` and wait for the terminal output tail.
- At startup, the runner removes leftover `in.json.<uuid>` temporary files, truncates a partial last line of `out.jsonl` and recovers the last sequence. If the provider had started and no exit was recorded, it records a lost exit and does not relaunch.

`runner attach --dir D` runs as root in a new non-TTY Sprites exec session for each connection. Reattaching to an old exec would replay its previous stdout. It only relays bytes between that session and `attach.sock`. An exec session dies about 30 seconds after its client disconnects. The service and `out.jsonl` survive, so nothing durable is lost.

### Link protocol

The host link carries newline-delimited UTF-8 JSON frames in both directions. Each line can hold up to 4 MiB before its newline. The runner returns HTTP 413 for hook bodies over 256 KiB and 503 if another pending request would exceed the handshake limit.

**Handshake.** The host sends `{"hello":{"v":2,"epoch":1,"instance":"00000000-0000-4000-8000-000000000001","outFrom":0,"inNext":1}}`. The caller persists and increments a positive `epoch` for each new client instance. The client generates a random UUID for `instance`. Reconnects reuse both values. Both endpoints reject a missing or incompatible version with `version`. The runner also rejects cursors ahead of its durable history and epochs below the highest accepted epoch. At the current epoch a different instance gets an `epoch` rejection. A legacy checkpoint without an instance needs a higher epoch. The runner saves a higher epoch and its instance in `D/in.json` before accepting the host. The previous attachment stays active until the new handshake passes these checks.

`inNext` is the first host sequence without an acknowledgment. The reply has the shape `{"hello":{"v":2,"lastApplied":0,"pending":[]}}`. Each pending item is an `h` frame for a caller still waiting for an answer. The runner then replays every record after `outFrom` and streams new records. The host uses `lastApplied` to resume the input sequence even when the previous acknowledgment was lost.

**Errors.** The runner sends `{"e":{"code":"frame","message":"Invalid Sprite link frame"}}` before closing a rejected attachment. Codes are `frame`, `version`, `epoch` and `cursor`. The client reports `{state: "error", code, message}` through `onState`. Three consecutive rejections of the same frame stop retries and produce `{state: "failed", code, message}`. Normal transitions report `{state: "up"}` or `{state: "down", error?}`.

**Liveness.** After hello, including while the runner queues a welcome behind a slow start, the host sends `{"p":T}` every 5 seconds, where `T` is a Unix timestamp in milliseconds. The runner immediately echoes `{"q":T}`. Neither heartbeats nor errors consume sequence numbers. After 15 seconds without inbound data the client reconnects or the runner detaches, whichever side detects the silence. The client requires `silenceMs` of at least twice its `pingMs`. The runner exits if a queued checkpoint operation fails so that a restart can recover from disk.

**Durable records** (`out.jsonl`, numbered from 1 by the runner, each with a timestamp `t` in Unix milliseconds):

| `k` | Fields | Meaning |
| --- | --- | --- |
| `started` | `pid`, `cols`, `rows` | The provider started. `pid` is the Sprite process ID; the host stores it apart from host process IDs. |
| `o` | `d` (base64) | Terminal output. |
| `x` | `code`, `signal`, `lost`, `tailComplete`, `drain` and optional `failed`, `error` | The provider exited, was lost with the runner, or failed to start. |

The exit signal is a number or `null`. A lost exit has a null code and signal and sets `tailComplete` to false. The exit step reports `drain` as `complete`, `failed` or `skipped`. The isolated runner uses a placeholder that returns `tailComplete: true` and `drain: "skipped"` for a normal exit. It cannot certify the terminal tail until the drain step is connected.

A failed first launch or relaunch adds one `x` without a preceding `started`. It has `failed: "start"`, a fixed error message of at most 200 characters, null code and signal, `lost: false`, `tailComplete: false` and `drain: "skipped"`. The runner never copies child stderr, argv or exception text into the message. It serves the link after a failed first attempt. On restart the record prevents another automatic start. A failed relaunch still receives an acknowledgment. The watchdog uses this same record with `error: "Sandbox changed"`. It can end an active provider or record drift while idle. The runner ignores late output and exit callbacks from the detached PTY.

**Host commands** carry a sequence number `n`. The runner applies only the next number. It skips duplicates and gaps. For each parsed chunk of commands it saves the last applied number once and sends one cumulative `{"ack":N}`. A chunk with only duplicates or gaps gets the current acknowledgment. The checkpoint holds `lastApplied`, `epoch`, `instance` and the latest applied resize as `size: {cols, rows}` when present. The runner writes `D/in.json` through a private temporary file, flushes it, renames it and syncs the directory before it acknowledges the batch.

A relaunch after exit first saves the preceding input number and the current output sequence as `relaunchAfter`. The runner queues later commands and handshakes while it awaits Claude trust. Heartbeats, HTTP requests and output can still flow. A relaunch during a running provider or its exit step consumes its input number without writing an intent. Terminal operations that encounter a closing PTY also consume their input numbers.

| `k` | Fields | Meaning |
| --- | --- | --- |
| `i` | `d` (base64) | Terminal input. |
| `z` | `cols`, `rows` | Keep the size for the next launch, including across runner restarts. Resize the live PTY unless it is finishing. |
| `s` | `signal` | Send one of `SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGKILL`, `SIGTERM`, `SIGUSR1`, `SIGUSR2`, `SIGCONT`, `SIGSTOP`, `SIGTSTP`, `SIGWINCH` or `SIGALRM`. |
| `relaunch` | `argv` | Start the provider again, for a headless permission resume. |
| `hr` | `id`, `status`, `type`, `body` | The answer to hook request `id`. |

**Hook requests are not durable.** A request travels as a live frame `{"k": "h", "id", "path", "body"}`, outside the `out.jsonl` sequence. It keeps:

- the full path, including `permission-check/<run>` and `permission-request/<run>`;
- the body;
- and, when answered, the HTTP status and content type, such as `204` with no body or a `text/plain` refusal.

The wire path starts with `/hook/`. Both bodies are UTF-8 strings. An empty `type` omits the response content type. The runner holds the provider's HTTP request open while a host link exists. After detachment the runner waits up to `hookWaitMs` for a link, then answers 503. A half-open connection can first take `silenceMs` to detach. The combined default wait is up to 20 seconds. When the provider's HTTP client gives up, the runner sends `{"k": "hc", "id"}` and drops the request.

On reconnect the host receives only the requests whose callers are still waiting. The host runs the handler once per pending `id` and caches its reply until acknowledgment. At welcome it aborts jobs and drops replies for IDs absent from `pending`. It numbers the remaining unacknowledged commands from `lastApplied + 1`. A buffered cancellation can stop dispatch before the handler starts.

The planned Sprite integration gives `hook-relay` 5 seconds per request and 15 seconds in total.

## Host side

The following worker behavior is planned. A Sprite member's worker uses a `sprite` session runtime. It does not disguise a remote process as a local one.

- **Process state:** `state.pid` stays unset and the remote process ID is stored separately. The process census, `confirmDeadTeamRuntime`, `inspectTeamRuntime` and the live checks ask the ledger and the Sprites API, not `ps`. Until the Sprite is confirmed gone they answer "unknown", and the member stays unavailable rather than exited.
- **Output and exit:** the `out.jsonl` records drive the same recording, screen tracking and journal paths as local output. The runner already reports output-tail completeness and the transcript drain, so the host skips its own `ptyTails` and its host-side final drain.
- The worker must verify that the hook belongs to this member's run before forwarding it to the worker's loopback hook server. It supplies its own hook token and returns the reply in an `hr` frame. The Sprite never sees the worker's hook token.
- **Permission scope:** headless permission requests use the Sprite working directory and Sprite scratch directory as the session root and scratch roots. While a member runs, permission evidence that reads changed files fetches them from the Sprite.
- **Cursors:** the worker stores `spriteOutSeq` in its sealed status only after the journal segment holding that output is flushed. Reconnects, and phase 3 resumes, start from durable coverage.
- **Reconnect versus loss:** a lossless reconnect journals `{"spriteLink": {"from", "to", "lost": false}}`. Real loss, such as a lost exit or a truncated record, journals `lost: true` and marks the output tail incomplete. While the link is down, stall detection pauses its quiet-time clock.

## Results

The host collects a Sprite member's work before it reads the workspace for a report, a capped read, a search result or a permission decision. It also collects before a replacement inherits the workspace after a stall, provider limit, escalation or answer. When the team stops, cancels or blocks, the host collects before saving unfinished work to `infinite-wip`.

The guest runs Git as the agent in the Sprite workspace. It stages the working tree in a temporary index outside the repository. It includes untracked files and respects Git ignore rules. It leaves the agent's index and `HEAD` in place.

The host validates the manifest fields `head`, `tree`, `baseIsAncestor`, `treeChanged` and `untrackedNested`. It rejects rewritten history and dirty nested repositories. If the working tree differs from `HEAD`, the guest writes a commit with parent `HEAD` to `refs/infinite/collect`. The guest streams a bundle from the assigned base to that ref, or to `HEAD` for committed work alone. The host skips the transfer for an unchanged base or a repeat of the last applied head and tree. Concurrent readers share one collect. The manifest has a 64 KiB limit and a 60 second deadline. The bundle has a 64 MiB limit and a 120 second deadline.

The host runs Git as the workspace owner through the team command prefix. It fetches the bundle, checks the commit, ancestry and tree, mirrors the member's `HEAD` and applies deletions with `git read-tree --reset -u`. The existing read-only, scope, result and integration checks use this workspace. A failed collect stops the read.

Permission evidence can include scripts from scratch. Each live collect replaces the member's host scratch directory with regular files from the Sprite. It skips links and devices and limits the copy to 1,024 files and 4 MiB in 30 seconds.

After the provider stops, the host snapshots the work and saves the final head and tree in the team record. Later reads verify the saved snapshot. The host checkpoints the Sprite, stops it cold and marks it retiring in the ledger. After an API restart the host retries pending retirements and reuses an existing final checkpoint. The sweep deletes retired Sprites after the team's member retention period.

## Recovery

| Event | Behaviour |
| --- | --- |
| Host API restart | Workers are detached processes, so they keep their links. The headless permission client retries a closed or missing channel socket for up to 8 seconds within its existing deadlines, so a restart does not deny a waiting tool call. Restore rebuilds the permission agent's switched-member set before the channel listens. |
| Network loss | The worker reconnects from `spriteOutSeq` with the same epoch and instance. The provider keeps running. Detachment starts the 5 second offline wait for hooks. |
| Runner restart during relaunch | If the log has advanced past `relaunchAfter`, a start or start failure reached disk and the runner counts that input as applied. Otherwise the host retries it. The runner resolves the intent before it adds a lost exit for an unmatched start. |
| Mid-launch API restart | The launch operation resumes from the reserved Sprite name. |
| Worker process death (phase 1) | The member is unavailable. The Sprite keeps running, its ledger record stays live, and the owner or the run settles it. |
| Worker process death (phase 3) | The host starts a worker in resume mode from `spriteOutSeq` and the journal's sequence. |
| Sprite lost | The attach fails and the API reports the Sprite missing. The host records a lost exit and treats it like any other member exit. |

## Security

- The golden image creates an agent account without sudo and preinstalls the toolchain. The runner service runs as root. The provider, Claude trust and any drain command run as the agent. The provider owns its home and workspace and cannot read the runner directory, change the logs or connect to `attach.sock`.
- Docker checks run in separate check Sprites. The member account has no Docker access.
- **Logins:** no provider login, host token or GitHub credential enters a Sprite, because the Sprite environment is built from an allowlist. Gateway connectors hold the subscription credentials, and their access policy admits only the host's Sprite name prefix.
- **Sprite token:** the worker's Sprites token is attenuated to its one Sprite.
- The Sprite-local hook token authorizes only the runner's loopback server inside that Sprite. The provider receives it through its environment. The launch file and `D/hook.token` stay private to the runner.
- **Egress:** the host's egress proxy does not cover Sprite traffic. Network policy for member Sprites is follow-up work.
- **Spend:** the budget gate is an estimated launch limit, and both it and the sweep need a running host. While the host is down, nothing stops a member Sprite with `auto_idle` off, and it keeps accruing charges until the host returns and settles it or the owner stops it.

## Delivery order

1. Host fixes that also help host members today:
   - headless permission channel retry across an API restart;
   - restoring the switched-member set before the channel listens;
   - the `sprite` session transport in stored-session validation.
2. The runner and its link protocol, tested in isolation with a fake provider.
3. The launch builder, Sprite environment allowlist, launch operation, and collect, with a team run of two implementers on real Sprites.
4. Codex through the host app-server and a Sprite exec-server (phase 2).
5. Worker resume after the worker process or the host dies (phase 3).
