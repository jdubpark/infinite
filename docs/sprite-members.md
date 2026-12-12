# Team members in Sprites

This design runs background team members in Fly Sprites 2 virtual machines. The host stays the control plane: it keeps every journal, makes every permission decision, integrates every result, and holds every provider login. A Sprite runs only the provider process and its tools.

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

Each member Sprite is forked from a golden checkpoint. The checkpoint is keyed by:

- the host build commit;
- the repository's lockfile hash;
- the provider CLI versions.

The checkpoint contains:

- Node, the provider CLIs and the project toolchain, installed for use by the agent account;
- the host's built `packages/host/dist`;
- the repository with dependencies installed.

Its Sprite config sets `auto_idle` to `false` before the checkpoint, because forks copy the source's config. Without that, a member Sprite warm-stops 30 seconds after the host's last connection and loses its processes. The image creates an agent account without sudo. The agent owns its home, workspace and scratch directory. Root owns the runner service, its installed code and its private state. The host installs files from `fs/write` under the account that needs them.

## Launch

The team launcher in the API process owns the launch, behind a durable operation:

1. It calls `SpriteBudget.reserve`, which asks the gate and writes the `creating` ledger record in one synchronous step, so the reservation never counts against its own admission. It stores the reserved name on the member record, then forks. While the operation runs, it adds the name to `SpritesService.launches.active`, so the sweep never settles a reservation that is still being created. Startup sets `launches.recovered` only after the operation has resumed or abandoned every reservation it finds. Until then, the sweep settles no pending record. Every create and fork carries `SpritesService.ownerLabel`, without which the sweep never deletes an orphan. A retry after an API restart finds the reserved name and reuses the Sprite if it exists, so it never forks twice. `markLive` refuses a reservation the sweep already settled, and the operation then deletes the Sprite it created.
2. It streams the repository to the Sprite over exec standard input into `git fetch` from a bundle. The bundle runs from the golden commit to the member's base commit, plus any uncommitted state the member's host workspace carries for a replacement member. Streaming has no 16 MiB limit.
3. It installs the team context for the agent and writes a private `launch.json` for the runner. The launcher supplies these fields.
   - the provider argv from a Sprite launch builder. The builder removes the sudo shape, names the Sprite's Node and dist paths in place of `process.execPath` and the relay path, and leaves out host-only paths such as the repository graph;
   - the Sprite working directory and scratch directory;
   - a Sprite-only environment from an explicit allowlist. It carries the gateway variables from [Sprite subscriptions](sprites-subscriptions.md) and never the host's `HOME`, `PATH`, egress proxy, GitHub grant or GitHub proxy;
   - the terminal size, the agent account and a Sprite-local hook token.
4. It registers the runner as a Sprites service with `restart: always`, waits for the runner's `started` record, and only then creates the host session. The manager's 4-second startup wait therefore never covers Sprite setup. A setup failure is recorded as a launch failure, not as a member that exited without a report.
5. The worker receives the Sprite name and a Sprites token attenuated to that one Sprite through its bootstrap. It never sees the organization token.

## Runner

`dist/sprites/runner.js` runs inside the Sprite as root. The runner uses Node, `node-pty` for the terminal and Zod for the launch and link formats. Before spawning it runs a fixed `/bin/sh` check as the provider account. The shell receives the candidate paths as arguments and checks for a regular file with execute access. Only the PTY starts the provider.

`runner serve --dir D` reads `D/launch.json`. Pass `--argv-file F` to read the same JSON object from another file. The launcher supplies a private directory under a runner-controlled parent and writes the file with mode `0600`. Before it reads that file, the runner verifies that `D` is a real directory owned by its effective uid. It refuses a symlink or any group or other permission bits.

| Field | Value |
| --- | --- |
| `argv` | A nonempty array of strings. The first string names the executable. |
| `cwd`, `env` | An absolute Sprite working directory and a map of environment names to strings. The launcher builds the allowlist. The runner adds `TERM`, `INFINITE_HOOK_URL` and `INFINITE_HOOK_TOKEN`. For Claude it also sets `INFINITE_TRUSTED_WORKSPACE` to `cwd`. |
| `user` | Production launches supply `{uid, gid, home, name}`. The numeric IDs are positive, `home` is absolute and `name` is the agent account name. The runner requires root and sets `HOME`, `USER` and `LOGNAME` from this object. Omitting it runs the provider as the runner account. That mode is for tests only and is unsafe in production. |
| `cols`, `rows` | Initial terminal dimensions, each an integer from 1 through 65535. |
| `provider` | Set this to `claude` or `antigravity` for a member. Claude needs a Sprite `HOME` for the workspace trust CLI. A test provider can omit this field. |
| `scratch` | An optional absolute Sprite directory for `TMPDIR`. |
| `hookToken` | An optional Sprite bearer token of at least 32 URL-safe characters. The runner generates a random token when omitted and writes the token to `D/hook.token` with mode `0600`. |
| `hookWaitMs` | An optional offline wait of 1 through 5000 milliseconds. The default is 5000. |
| `silenceMs` | An optional attachment silence timeout in milliseconds. The default is 15000. |

`runner serve --dir D` is the service. It does these things:

- Starts the provider under a pseudo-terminal with the configured uid and gid. Claude workspace trust runs first under the same account with a 10 second timeout. The runner passes the same child process settings to the exit step.
- Serves `http://127.0.0.1:PORT/hook` for the provider's hooks and report tools.
- Is the only writer of `D/out.jsonl`.
- Accepts host attachments on a Unix socket `D/attach.sock`. The runner binds under umask `0077` and sets the socket mode to `0600`. Only a valid handshake can replace the current attachment.
- Runs the exit step before it records an exit. The current step skips the transcript drain. The integration step will run `hook-relay.js drain` and wait for the terminal output tail.
- At startup, removes leftover `in.json.<uuid>` temporary files, truncates a partial last line of `out.jsonl` and recovers the last sequence. If the provider had started and no exit was recorded, it records a lost exit and does not relaunch.

`runner attach --dir D` runs as the runner account in a Sprites exec session opened by the host. It only relays bytes between that session and `attach.sock`. An exec session dies about 30 seconds after its client disconnects. The service and `out.jsonl` survive, so nothing durable is lost.

### Link protocol

The host link carries newline-delimited UTF-8 JSON frames in both directions. Each line can hold up to 4 MiB before its newline. The runner returns HTTP 413 for hook bodies over 256 KiB and 503 if another pending request would exceed the handshake limit.

**Handshake.** The host sends `{"hello":{"v":1,"epoch":1,"outFrom":0,"inNext":1}}`. The caller persists and increments a positive `epoch` for each new client instance. Reconnects reuse that value. The runner rejects missing or unknown versions, cursors ahead of its durable history and epochs below the highest accepted epoch. It saves a higher epoch in `D/in.json` before accepting the host. The previous attachment stays active until the new handshake passes these checks.

`inNext` is the first host sequence without an acknowledgment. The reply has the shape `{"hello":{"lastApplied":0,"pending":[]}}`. Each pending item is an `h` frame for a caller still waiting for an answer. The runner then replays every record after `outFrom` and streams new records. The host uses `lastApplied` to resume the input sequence even when the previous acknowledgment was lost.

**Errors.** The runner sends `{"e":{"code":"frame","message":"Invalid Sprite link frame"}}` before closing a rejected attachment. Codes are `frame`, `version`, `epoch` and `cursor`. The client reports `{state: "error", code, message}` through `onState`. Three consecutive rejections of the same frame stop retries and produce `{state: "failed", code, message}`. Normal transitions report `{state: "up"}` or `{state: "down", error?}`.

**Liveness.** While attached, the host sends `{"p":T}` every 5 seconds, where `T` is a Unix timestamp in milliseconds. The runner immediately echoes `{"q":T}`. Neither heartbeats nor errors consume sequence numbers. After 15 seconds without inbound data the client reconnects or the runner detaches, whichever side detects the silence. Tests can set client `pingMs` and `silenceMs` and launch `silenceMs`.

**Durable records** (`out.jsonl`, numbered from 1 by the runner, each with a timestamp `t` in Unix milliseconds):

| `k` | Fields | Meaning |
| --- | --- | --- |
| `started` | `pid`, `cols`, `rows` | The provider started. `pid` is the Sprite process ID; the host stores it apart from host process IDs. |
| `o` | `d` (base64) | Terminal output. |
| `x` | `code`, `signal`, `lost`, `tailComplete`, `drain` and optional `failed`, `error` | The provider exited, was lost with the runner, or failed to start on relaunch. |

The exit signal is a number or `null`. A lost exit has a null code and signal and sets `tailComplete` to false. The exit step reports `drain` as `complete`, `failed` or `skipped`. The isolated runner uses a placeholder that returns `tailComplete: true` and `drain: "skipped"` for a normal exit. It cannot certify the terminal tail until the drain step is connected.

A failed relaunch adds one `x` without a preceding `started`. It has `failed: "start"`, a fixed error message of at most 200 characters, null code and signal, `lost: false`, `tailComplete: false` and `drain: "skipped"`. The runner never copies child stderr, argv or exception text into the message. It acknowledges the attempt so later frames can proceed.

**Host commands** carry a sequence number `n`. The runner applies only the next number. It skips duplicates and gaps. For each parsed chunk of commands it saves the last applied number once and sends one cumulative `{"ack":N}`. A chunk with only duplicates or gaps gets the current acknowledgment. The checkpoint holds `lastApplied`, `epoch` and the latest applied resize as `size: {cols, rows}` when present. The runner writes `D/in.json` through a private temporary file, flushes it, renames it and syncs the directory before it acknowledges the batch.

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

The wire path starts with `/hook/`. Both bodies are UTF-8 strings. An empty `type` omits the response content type. The runner holds the provider's HTTP request open while a host link exists. When no link exists, it waits up to 5 seconds for one, then answers 503. When the provider's HTTP client gives up, the runner sends `{"k": "hc", "id"}` and drops the request.

On reconnect the host receives only the requests whose callers are still waiting. The host runs the handler once per pending `id` and caches its reply until acknowledgment. At welcome it aborts jobs and drops replies for IDs absent from `pending`. It numbers the remaining unacknowledged commands from `lastApplied + 1`. A buffered cancellation can stop dispatch before the handler starts.

The planned Sprite integration gives `hook-relay` 5 seconds per request and 15 seconds in total.

## Host side

A Sprite member's worker uses a `sprite` session runtime. It does not disguise a remote process as a local one.

- **Process state:** `state.pid` stays unset and the remote process ID is stored separately. The process census, `confirmDeadTeamRuntime`, `inspectTeamRuntime` and the live checks ask the ledger and the Sprites API, not `ps`. Until the Sprite is confirmed gone they answer "unknown", and the member stays unavailable rather than exited.
- **Output and exit:** the `out.jsonl` records drive the same recording, screen tracking and journal paths as local output. The runner already reports output-tail completeness and the transcript drain, so the host skips its own `ptyTails` and its host-side final drain.
- **Hooks:** each hook frame is posted to the worker's own loopback hook server with the worker's real hook token, and the reply goes back as an `hr` frame. The Sprite never sees the worker's hook token.
- **Permission scope:** headless permission requests use the Sprite working directory and Sprite scratch directory as the session root and scratch roots. While a member runs, permission evidence that reads changed files fetches them from the Sprite.
- **Cursors:** the worker stores `spriteOutSeq` in its sealed status only after the journal segment holding that output is flushed. Reconnects, and phase 3 resumes, start from durable coverage.
- **Reconnect versus loss:** a lossless reconnect journals `{"spriteLink": {"from", "to", "lost": false}}`. Real loss, such as a lost exit or a truncated record, journals `lost: true` and marks the output tail incomplete. While the link is down, stall detection pauses its quiet-time clock.

## Results

The host runs a collect step in the Sprite on every path that reads a member's work:

- report and normal consume;
- stop, cancel and block, before `snapshotMemberWork` saves `infinite-wip`;
- stall, provider-limit switch and escalation, before a replacement launches;
- capped reads and search capture.

Collect returns a small manifest: `head`, `baseIsAncestor`, `treeChanged`, `untrackedNested`. When `head` moved or the tree changed, it also streams a bundle of `base..refs/infinite/collect` over exec standard output.

The host applies the result in the member's host workspace through the team command prefix, as the workspace's owner:

1. It fetches the bundle.
2. It mirrors `HEAD` the way the member left it.
3. It updates the working tree with `git read-tree --reset -u`, so deletions apply.

`assertMemberReadOnly`, `assertMemberScope`, `captureMemberResult`, `snapshotMemberWork` and integration then run unchanged against a workspace that matches the Sprite. Nested repositories with uncommitted work are reported in the manifest and refused the same way the host refuses them today.

After the final collect, the host checkpoints the Sprite and retires it in the ledger. The sweep deletes it after the retention period.

## Recovery

| Event | Behaviour |
| --- | --- |
| Host API restart | Workers are detached processes, so they keep their links. The headless permission client retries a closed or missing channel socket for up to 8 seconds within its existing deadlines, so a restart does not deny a waiting tool call. Restore rebuilds the permission agent's switched-member set before the channel listens. |
| Network loss | The worker reconnects from `spriteOutSeq` with the same epoch. The provider keeps running. Detachment starts the 5 second offline wait for hooks. |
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
- The Sprite-local hook token authorizes only the runner's loopback server inside that Sprite. The provider receives it only through its environment. The launch file and `D/hook.token` stay private to the runner.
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
