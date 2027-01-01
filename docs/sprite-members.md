# Team members in Sprites

Infinite can launch a Claude Code or Antigravity team member in its own Fly Sprite. The host owns the journal, permission decisions and provider logins. The Sprite runs the provider and its tools. The host collects the member's Git work into a private working copy before reading results or replacing the member.

[Sprites](sprites.md) covers the host's Sprites API client, ledger, budget gate and sweep. [Sprite subscriptions](sprites-subscriptions.md) covers how a member reaches its model without a login in the Sprite.

## Scope

Phase 1 runs Claude Code and Antigravity members entirely inside a Sprite. It covers scouts, project managers, implementers, reviewers, integrators and optional intent checkers. Three kinds of session stay on the host:

- ordinary delivery, which uses the host GitHub proxy.
- permission coordinators and mission coordinators, because they decide for other sessions.
- interactive sessions.

A clean optimization relay can place a Claude Code delivery member in a Sprite. Codex reviewers and intent checkers can use a read-only Sprite viewer. Both paths require the [clean relay settings](#clean-relay-roles).

## Placement

The team launcher chooses placement at the first launch. Omit `sprites.members` to keep every member on the host. Set `sprites.members.projects` to a list of project IDs. The optional `roles` list defaults to `project-manager`, `scout`, `implementer`, `integrator` and `reviewer`.

Add `intent-checker` to the explicit roles list to isolate read-only plan checks. The checker skips member setup. A clean optimization relay requires an isolated checker whenever the project requires a plan check. If the check cannot finish, the host holds the plan. A clean relay never falls back to a host worker.

The member's provider overrides the run's provider. Claude Code requires `connectors.claude`. Antigravity requires `connectors.agyCloudCode`, `connectors.agyUserInfo` and a ready host token refresher. Replays and ordinary Codex members stay on the host.

The launcher translates the composed prompt and team context before it saves a placement. Routes, shell redirects and documentation links can contain absolute paths. If the translated text still names a private host directory, the member runs on the host and the run records the reason. The launcher checks the host state, run and socket directories, the team workspace root, every project root and the host account's home. It checks both configured and resolved paths.

The launcher saves the guest working directory and scratch directory on `member.sprite` before reservation. It checks the text again after a golden image or budget hold. The reservation callback adds the name. Retries of an existing operation reuse its saved plan.

A replacement for a Sprite member can inherit the placement even if the project or role no longer opts in. The launcher still requires the Sprites service and checks the replacement's provider and connectors. If they are unavailable, the run records the reason and the replacement uses the collected host workspace.

The host keeps `member.scratchDirectory` in the run's `scratch/<memberId>` directory beside the integration workspace. On the next launch or collect, the host replaces a legacy guest value there with the host path. The launch plan translates references to this path and the predecessor's scratch path to `SPRITE_SCRATCH`. Each member has its own evidence directory.

The budget gate does not change placement. A gate hold keeps a Sprite member `queued` with the hold's reason, the way the spend fuse holds launches today. It never switches a member to a paid API key.

The session keeps `executionLocation: "cloud"`, so clients see no new value. Its `runtime.transport` becomes `sprite`, and the runtime records the Sprite name and both guest directories. The session's `cwd` remains the host working copy where the host applies collected work.

### Clean relay roles

Only a clean goal cycle can use these paths. The owner must separately approve the metric profile. Preserve the enrolled reviewer, coordinator and permission settings. Include the project in `sprites.members.projects` and list every required role under `sprites.members.roles`. An explicit list replaces the defaults. The host checks the golden image against its current runtime before launch.

**Codex review.** The model runs in an ephemeral host app-server thread. A fresh Sprite exposes the assigned Git snapshot and team context. The only model tools are `inspect` and `report`. The viewer reads committed content without a shell tool. An approval requires all context pages and the whole unfiltered diff. A missing page, changed assignment or interrupted turn prevents approval. The viewer receives no ChatGPT login.

A new cycle that assigns Codex requires a verified login. The host keeps an admitted worker queued if the login is unavailable before launch. A busy login cannot invalidate a completed review. Changing either digest in the host configuration still stops delivery.

Only one thread uses the dedicated login at a time. A second worker can wait up to 31 minutes and reports confirmed contention every three minutes. The host can retain an existing verification for at most 36 minutes during contention. A busy login cannot establish the first verification.

The owner must approve the Linux installation.

1. Keep the existing standard Codex profile for `gpt-6.3-astra` at `xhigh`, strong tier, without a fallback. Include `reviewer` and, when required, `intent-checker` in the roles.
2. Install the stock 0.179.0 executable at `/opt/infinite-codex-reviewer/bin/codex`. Use the [wrapper](../deploy/ubuntu/codex-reviewer.sh) from the same release as the host. Omit `sprites.codexReviewer.wrapper` for the default path `/usr/local/libexec/infinite/codex-reviewer`. If the service hides that directory, keep it hidden and install the wrapper at `/usr/local/libexec/infinite-codex-reviewer`. Select that path with `sprites.codexReviewer.wrapper` set to `"standalone"`. The host checks only the selected path.
3. Root must own both files and their parent directories. No group or other user may write them. Grant the host service one sudo rule to run only the selected wrapper with no arguments as the separate `infinite-codex-reviewer` user.
4. Have the owner sign in separately to the approved ChatGPT account. Use the wrapper's dedicated file login directory and mode checks. Never copy an active provider home, share refresh tokens or add project rules there. The wrapper creates a fresh working directory, home, temporary files and database for each process.
5. Pin the executable's SHA-256 in `sprites.codexReviewer.binarySha256`. Pin `accountSha256` in the same object to the lowercase SHA-256 of the UTF-8 bytes of `JSON.stringify([userId, account.workspaceName, account.planType])` from the approved `account/read` response. Keep both digests in private host configuration. The host checks the wrapper, binary, account, model and restricted thread before it offers the role.

**Delivery.** Add `delivery` only for a strong Claude Code coordinator on a merge project. The source and delivery repository and base branch must agree. Enable host head publication, remove remote overrides and use the matching [GitHub proxy](../scripts/github-proxy.mjs) on the configured loopback boundary. A successful challenge proves that the proxy speaks the expected protocol. GitHub still decides whether the app may act on the repository.

After checks and independent approval, the host can create the run branch at the reviewed head. The delivery member can request inspection, PR creation or merge through the `publication` tool. The host derives the target from the sealed assignment. It sends no GitHub credentials to the member. It records each write attempt before sending it and refuses to adopt an unexpected PR.

If the host loses a create reply, the member must report a blocker. The owner must check the repository for an existing PR and resolve it manually. This cycle cannot adopt an unconfirmed PR or retry creation. After a lost merge reply, the member can inspect the recorded PR once to confirm the merge. The host also requires a delivery report and validates the resulting commit against the project mirror.

For a clean cycle with delegated permissions, the worker acknowledges each current one-shot allow. This receipt proves only that the worker received the decision. A pending request, a refusal, an owner interrupt, a missing receipt or a change of authority blocks publication. Delivery still requires the approved project policy and independent review. A cycle with any recorded permission decision cannot supply the history for another clean handoff.

The host waits for a successful GitHub check summary on the reviewed commit. Repositories without GitHub checks cannot use this merge path. The host also requires a clean, mergeable PR without a merge queue. It rechecks the base and submits the reviewed head as GitHub's merge precondition. The base can still move during the write. Keep branch protection enabled. A conflicting result blocks the next cycle. The host bounds rebase verification to 32 commits.

Inspect `relayReadiness.roleBlockers` in the [project status](cli.md) before starting a new goal. A missing role, unverified account or unavailable publisher keeps the ordinary goal policy in effect. Drain any active clean cycle before changing these settings.

## Golden image

Each member Sprite forks a [golden checkpoint](sprite-launch.md#prepare-a-golden). The host sends its installed runtime and the assigned project's Git history in separate streams. A built checkout or a release directory without Git metadata can supply the runtime. The Sprite verifies the runtime archive's SHA-256 digest and builds node-pty for its own Node installation. Root owns the compiled host, Zod and node-pty under `/opt/infinite`. The image also includes nftables and the provider CLIs. The agent owns its home, workspace and scratch directory and has no sudo.

The first member starts a background build. The stepper leaves members queued with a reason while they wait. The image key covers the project ID, runtime digest, toolchain and recipe version. When setup runs, the key also covers the command, its arguments and a SHA-256 digest of the tracked setup inputs at the member's base commit.

The default inputs are the root files `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `requirements.txt`, `poetry.lock`, `uv.lock`, `go.sum` and `Cargo.lock`. The host skips missing files. Set `sprites.members.setupInputs` to replace the list with repository-relative file paths. Include nested manifests and setup scripts whose changes require a rebuild. An empty list makes setup independent of file changes.

The host checks the member's working copy against the run's workspace root and uses the run's command prefix to bundle the assigned commit. The agent checks out that commit in `SPRITE_WORK`. The agent runs the command for the project ID in [`sprites.members.setup`](sprites.md#sprites-on-the-host), or the project's `team.setup` if there is no override. The override applies only to image builds. Host workspaces keep their own setup rules. Without either command the agent installs no project dependencies. A failed setup stops the build before the checkpoint.

The host looks for a live checkpoint with the same key whose commit equals the member's base or is an ancestor of it. It tries current images first, then superseded images. Two branches can keep their own checkpoints without rebuilding on each switch. Reuse leaves the supersession flags unchanged. The host builds a fresh image if no checkpoint fits.

The fork receives the Git objects between the checkpoint commit and the assigned base. The agent installs the project's `scripts/cloud-check/npm-shell.sh` when present and refreshes or removes the copy after a change of base.

Root restricts cron and at to root and masks the agent's systemd user manager. The build refuses scheduled jobs, user units and shell startup files after setup. Root repeats lockdown after the checkout check, audits the image again and makes the agent's home accessible only to root for checkpointing. The host sets `auto_idle: false` and cold stops the source. Forks inherit the source's current config.

## Launch

The API process owns a [durable launch operation](sprite-launch.md#start-a-member). The team launcher composes the prompt from shared project context and the member's instructions before it requests a launch.

1. It calls `SpriteBudget.reserve`, which asks the gate and writes the `creating` ledger record in one synchronous step, so the reservation never counts against its own admission. The caller's replayable reservation callback has 30 seconds to store the name on the member record before the fork. While the operation runs, it adds the name to `SpritesService.launches.active`, so the sweep never settles a reservation that is still being created. Startup sets `launches.recovered` after it handles readable records and isolates unreadable ones. Until then, the sweep holds creating records. After recovery it still holds a creating reservation whose launch record is quarantined. The host requires `SpritesService.ownerLabel` on creates and forks. A fork can inherit that label from the golden when an override is denied. The sweep checks ownership before deletion. A retry after an API restart finds the reserved name and reuses the Sprite if it exists, so it never forks twice. `markLive` refuses a reservation the sweep already settled, and the operation then deletes the Sprite it created.
2. A new member checks out the assignment's base commit. A replacement starts from the current host copy of the assignment. The host records the seed's HEAD and tree before reservation. It sends a Git bundle over exec stdin if the guest lacks that commit. For uncommitted changes it also sends a bundle for `refs/infinite/collect` with the seed HEAD as parent. The guest verifies the parent and tree, applies the files and restores the index to HEAD. This preserves edits, deletions and untracked files that Git includes. The assignment keeps its original base for scope and result checks.
3. It installs the team context for the agent and writes a private `launch.json` for the runner. The launcher supplies these fields.
   - The provider argv uses the Sprite's Node and dist paths. The builder omits sudo and host-only paths such as the repository graph.
   - The agent owns the working directory, scratch directory and a separate temporary directory. The launcher reduces host executables in a `command` field to their program name. It allows absolute paths in working and scratch directories, commands, check and setup arguments and environment values only under `SPRITE_HOME`, `/opt/infinite`, `/usr`, `/bin` or `/tmp`.
   - The environment allowlist excludes the host's `HOME`, `PATH`, egress proxy, GitHub grant and GitHub proxy. Separate [gateway bindings](sprites-subscriptions.md) select the connector for each provider URL.
   - The launcher sets the terminal size, the agent account and a Sprite-local hook token.
4. It registers `member-runner` with `restart: always`. Sprites starts services as `sprite`, so the service uses `/usr/bin/sudo -n /usr/local/bin/node /opt/infinite/packages/host/dist/sprites/runner.js serve --dir D`. The caller waits for the runner's `started` record before creating the host session. The manager's 4-second startup wait therefore never covers Sprite setup. The operation records a setup failure as a launch failure.
5. The manager checks the ledger owner, runner directory and recorded start. It calls `POST /v1/tokens/attenuate` for seven days of `read` and `exec` on this Sprite alone. It passes that token, the name, the runner directory, API connection settings and the link epoch through worker stdin. The organization token stays in the API process.

The launcher reserves a host session slot before starting a provider or attaching to a recorded start. The manager counts a recovered member reservation once against `maxSessions` until the session takes its place. Admission reads local session and ledger state. It makes no Sprites API calls. An unavailable member with an unresolved Sprite continues to occupy a slot.

While a launch is pending the host seals the context, provider arguments and permission channel settings beside the operation. After an API restart it uses that snapshot to attach to the recorded start. It discards the snapshot after a hold, failure or successful session handoff.

## Runner

`runner serve --dir D` reads `D/launch.json`. Pass `--argv-file F` to read another private file. The runner checks the directory and opens the launch file without following symlinks. Both must belong to its effective UID and exclude group and other access. Production uses mode `0700` for D and `0600` for the file. Root requires every ancestor of both paths to be a real directory owned by root without group or other write bits. Attach checks D and its parents too.

### Threat model

The runner trusts the guest kernel, platform services and the root-owned runtime. Treat the provider, its workspace and every process with the agent UID as untrusted. Each member has its own Sprite and agent account.

- `agent` can write its home, workspace and scratch files. It can use the runner's loopback hooks with its local token and call the selected gateway connectors. The platform resolver on `127.0.0.1:53`, over UDP and TCP, and ordinary egress remain available subject to platform policy. The world-writable `/.sprite/log` pipe permits log injection.
- With lockdown in force, `agent` cannot use the platform API socket, reach the management or private network prefixes, or connect to a DNAT TCP port on any address. This blocks direct access to the platform gateway and service routes. The account cannot run passwordless sudo, alter the trusted runner, read the private member directory or attach to the runner. The platform protects its notify socket under `/.fly/run/system` with mode `0700`.
- On the default image a warm stop and wake changed the boot ID and reset uptime. The API socket returned on a new inode as `root:root 0666`. The firewall table and IPv4 dial port survived that cycle. A cold stop preserves only files. The runner repeats lockdown at service startup in both cases. A change during a session can expose access until the next watchdog check. The guest has no Yama ptrace setting, so the runner removes surviving agent processes before probing.

### Lockdown and startup

On a fresh fork the first guest command runs the root-owned lockdown program. Root checks the home and scheduled jobs again before returning the home to the agent. The launcher runs this sequence before seeding and before writing launch files, including on recovery. This order relies on the platform starting only trusted services before the first guest command.

Before each agent command on a member Sprite, the host waits for the same root lockdown program in fork mode. This includes each seed and launch file command, the Git manifest and bundle, and scratch reads. The worker also runs it before every attachment, including reconnects. The host and worker use the agent IDs from the sealed launch or source image record. A running status alone cannot establish that lockdown finished on this boot.

The runner and the root program serialize lockdown with a guest file lock. A recheck that finds the socket and firewall already protected verifies the rules and runs the probes without replacing the filter or killing the live provider. A missing filter or reset socket requires full lockdown. Root never reopens the home during a collect or attachment.

The runner verifies the configured UID and GID against the agent account and clears supplementary groups. On a service start or a fresh fork it completes steps 1 and 2 before running even the agent process cleanup helper. On explicit relaunch and watchdog repair it kills surviving agent processes first.

1. Set `/.sprite/api.sock` to `root:sprite 0660`. Read the complete `nft -j list ruleset`. Require the IPv4 `s2dial` output route for `198.18.0.0/15`. Every DNAT must have a supported TCP destination prefix and a port on `127.0.0.1` or `::1`. The default image also routes `fdaa::/16` through `s2fly`.
2. Replace `inet infinite` in one transaction. At output priority 10, reject the agent UID's original IPv4 and IPv6 destinations in each matched prefix. Reject TCP to every distinct DNAT port regardless of address. Read back the installed filter and routes.
3. As the agent, require connection failure at `198.18.0.1:80`, one address in each IPv6 prefix on port 80 and every DNAT port on both loopbacks and the first non-loopback IPv4 address. A write-open of the API socket must fail with `EACCES`. The probe checks its effective IDs and requires a failed `/usr/bin/sudo -n true`.

The runner uses absolute command paths and a fixed environment. If lockdown fails after agent helpers can run, the runner attempts to kill processes under the verified account. A failed start writes `Sandbox lockdown failed` and leaves the host link available. The runner buffers early provider output until it has recorded the start and bound the link.

If lockdown fails, the host refuses the command and records a run event. A launch failure retires the fork. A failed collect or attachment calls for a cold stop and preserves the member's work. The worker closes the link and leaves a sealed stop request for the host. Its token still grants only read and exec. The host checks the assignment and ownership label before stopping the Sprite. Pending stops block reads and attachments, and the host retries them after a restart.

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
| `scratch` | The runner uses this field for `TMPDIR`. Member launches set it to the `tmp` directory under `SPRITE_HOME`. The host never collects it. |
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

`inNext` is the first host sequence without an acknowledgment. The reply has the shape `{"hello":{"v":2,"lastApplied":0,"lastOut":0,"pending":[]}}`. Each pending item is an `h` frame for a caller still waiting for an answer. The runner then replays every record after `outFrom` and streams new records. The host uses `lastApplied` to resume the input sequence even when the previous acknowledgment was lost.

The runner snapshots its latest output sequence in `lastOut` when it sends the welcome. Matching the journal prefix lets the worker forward pending hooks. The worker refuses new answers and terminal input until it has rendered the replay through `lastOut`, including any further output it received during replay. Older version 2 runners omit `lastOut`. The worker still records output, forwards hooks and accepts stops on those links. It refuses answers and terminal writes because it cannot verify the screen.

The worker refuses answers while offline. It checks the link and the reviewed prompt again before each answer key. After a loss of an established link, the worker can queue ordinary input against the last verified output sequence. On reconnect it first checks `lastApplied`. It drops unconfirmed keys if the runner's output advanced or the welcome lacks `lastOut`. Those requests stay uncertain even when the runner reuses their frame numbers.

The worker journals the request digest and each frame number before transmission, including any new number it assigns at reconnect. Raw keystrokes, individual keys and offline requests return as soon as the worker queues them. The response carries `accepted: true` with `state: "uncertain"`. The terminal can send the next key immediately. Online text, answers and stops can wait up to 750 milliseconds for confirmation outside the worker's request queue. The CLI keeps a draft until the runner confirms its insertion.

An acknowledgment through the last frame changes the receipt to `delivered`, even if it arrives after the caller stopped waiting. It confirms that the runner consumed the sequence. Only the provider can establish what it did with that input. A stop that retires a waiting deferred call locally and an empty write that sends no frame complete locally. The worker records those receipts as delivered without waiting for the runner.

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

The current `hook-relay` request timeout is 1.5 seconds. The proposed limits of 5 seconds per request and 15 seconds in total remain follow-up work.

## Host side

The worker attaches as root over a fresh exec WebSocket. It opens a link to the existing member runner. Only the isolated Codex viewer uses a provider process on the host.

The worker records the remote PID as `spritePid` and leaves `pid` unset. A missing worker does not prove the member exited. The host requires a matching ledger record and a Sprite lookup that confirms absence. An unresolved reservation retains its session slot. If the ledger has no record for the Sprite, admission releases the slot and the worker closes the link without reporting a provider exit. The worker retries an unreadable ledger. Local process inspection and retirement skip these sessions.

The worker sends output through the local journal and terminal screen tracker. It saves `spriteEpoch` and only advances `spriteOutSeq` in sealed status after it flushes the corresponding output. It records `lost` and `tailComplete` on exit and skips the host PTY tail check and final drain. The runner currently skips the transcript drain.

The worker checks the team run ID on reports and entries and the current provider run number on permission paths. It sends accepted requests to its loopback hook server with the worker's token and replies with an `hr` frame. The Sprite never receives the worker's hook token. Headless permission requests use the guest working directory and scratch directory. Reading changed files for permission evidence requires separate Sprite integration.

On reconnect the worker journals `spriteLink` with the disconnect time, reconnect time and a loss flag. Session activity shows both times. A lost exit or an exit with a partial UTF-8 character marks the output tail incomplete. The worker pauses the quiet clock while disconnected. A network reconnect keeps the same epoch and instance.

### Worker recovery

An interrupted Codex viewer cannot resume its review thread. The host checks the failed worker and assignment, blocks the run and requests a cold stop of the owned Sprite. It reads the Sprite status again even if the stop reply was lost. A confirmed stop records a failed exit with incomplete output. An unconfirmed stop retains the session slot. The host retries after 30 seconds or checks again after restart. Confirmed absence follows the loss path.

The API checks for missing workers when it first lists sessions at startup and on later session reads. If the worker socket does not answer, the host checks the worker's process identity, the current assignment and the sealed team record. It requires a live reservation for the same run and member, a started launch operation and an organization lookup of the same owned Sprite. Confirmed absence follows the loss path. A stopped, settled, lost or retiring member cannot resume.

The host locks each session while it decides whether to start a worker. On the first launch it saves a starting status at sequence zero before it publishes the session metadata. It seals the retry count, guest profile and hook settings in the session directory. Before it sends the bootstrap, it records the worker PID, process start time and host boot ID. Another API process can then recognize a worker that has yet to open its socket. The worker uses the existing session slot and a fresh scoped token. It starts no provider.

The new worker reads the sealed status and rebuilds its terminal from the encrypted journal. It continues at the next journal sequence. It saves the next `spriteEpoch` before it attaches with a fresh instance and `outFrom` set to the saved `spriteOutSeq`. The runner rejects a new instance at the previous epoch. If the old worker flushed output before it saved the cursor, the new worker checks that text against the replay and appends only the remaining output. It records the gap from the last known activity to the new handshake. A gap alone does not imply output loss.

The runner sends hook requests whose callers are still waiting. The worker waits until the replay matches the journal before it forwards these requests. It restores report and entry receipts and preserves the member's entry limits. It checks the same assignment and permission channel as on the original link. If the journal shows an outstanding deferred permission that the worker cannot reconstruct, recovery stops without answering it.

A replacement worker compares each recorded final frame with the runner's `lastApplied`. It confirms applied input even if the acknowledgment never reached the old worker. It marks other numbered requests uncertain before the link can reuse their numbers. A repeat of an applied answer returns its original receipt. The replacement never resends ordinary input or answer keys. If the team repeats an unconfirmed stop, the worker can send the signal once. It still waits for the runner to report an exit.

A replacement has 20 seconds to establish the link and match the recorded prefix. The host counts a failed worker once, after confirming that the process died. It waits 2 seconds after the first failure and 4 after the second. A worker that dies within its first minute of continuous connection still counts. A full minute on the link clears consecutive worker failures for the next recovery. The host also limits each member to ten replacement starts in a rolling hour. It saves the start time with the worker identity. A stable connection still counts toward that limit. The host checks the limit before requesting the next token.

The host tracks preparation failures separately. These include Sprites API outages, invalid saved state, process census errors and failures to start a worker. The host waits 5, 10, 20 and 40 seconds, then 60 seconds between attempts. Session reads and team updates retry after each delay. All three limits survive API restarts.

After three consecutive failed workers, ten consecutive preparation failures or a request for an eleventh replacement within an hour, the host leaves the member unavailable in its original slot. It records one run event with the reason and skips further automatic starts. The owner can reset an eligible member only after the host records the exhaustion event. A reset cannot shorten an active backoff. The owner sends `POST /api/sessions/:id/resume` with a fresh UUID in `requestId` to clear the failure counts and hourly start history. The route returns the same session, which can remain unavailable until the worker connects. Repeating a request ID cannot reset a later failure. This action also works for a mission's Sprite member and grants no direct control over it.

## Results

The host collects a Sprite member's work before it reads the workspace for a report, a capped read, a search result or a permission decision. It also collects before a replacement inherits the workspace after a stall, provider limit, escalation or answer. When the team stops, cancels or blocks, the host collects before saving unfinished work to `infinite-wip`.

The guest runs Git as the agent in the Sprite workspace. It stages the working tree in a temporary index outside the repository. It includes untracked files and respects repository ignore rules. It leaves the agent's index and `HEAD` in place. A replacement keeps its verified overlay at `refs/infinite/seed`. When the overlay added a gitlink, the guest retains that link in the temporary index while its directory remains empty. Removing the directory removes the link on the next collect.

The host validates the manifest fields `head`, `tree`, `baseIsAncestor`, `treeChanged` and `untrackedNested`. It rejects rewritten history and dirty nested repositories. If the working tree differs from `HEAD`, the guest writes a commit with parent `HEAD` to `refs/infinite/collect`. The guest streams a bundle from the assigned base to that ref, or to `HEAD` for committed work alone. The host skips the transfer for an unchanged base or a repeat of the last applied head and tree. Concurrent readers share one collect. The manifest has a 64 KiB limit and a 60 second deadline. The bundle has a 64 MiB limit and a 120 second deadline.

Each reader can cancel its own wait. When the last reader leaves, the host cancels any remaining transfer. The six minute transfer deadline rejects waiting readers with `sprite-read-failed`. A final collect waits for any earlier live collect to finish and reads the stopped member again.

A collect repeats a read that fails for a passing reason: a lost connection, a timeout, HTTP 429 or a server error. It waits 1, 4 and 16 seconds between the tries and then ends with `sprite-read-failed`. The host does not repeat anything else. `sprite-unavailable` covers a refusal, such as a closed host or a Sprite that the host does not hold as live for this member, and also a malformed answer or a failed save. A repeated manifest gives the collect commit the date of `HEAD`, so it writes the same commit again and changes nothing in the Sprite.

After a Sprite member has exited, the run holds back its report until the final collect is complete. The collect runs in the background, and no workspace operation is open. The run goes on with other members' reports, permission requests and launches, and the owner can pause, resume, steer or cancel it. After `sprite-read-failed` the host tries the whole collect again after 30, 60, 120 and 240 seconds, so a run survives an outage of about nine minutes. One run event records the first failure and another records the recovery, each with the member's title. The host keeps the tries in memory, so a restart begins them again. After the last try, and at once after any other failure, the run blocks with the code of that failure. An implementer's result is not due while an earlier task of the plan is not integrated, and until then the host goes on with a try every 240 seconds and keeps any other failure. When the result becomes due, the next try keeps its planned time, which is up to 240 seconds later. Lost work still blocks the run at once. No workspace operation is open when the run blocks. The owner can use Continue after `sprite-read-failed`, except in a goal run, a mission or a handoff. The host then goes on trying to save the member's work once a minute. A failed Git command of the host in the member's working copy is the one exception. The run then processes the report, and that operation collects again and keeps its automatic recovery. A member that exits without a report, a permission decision and the collect before a replacement have only the short waits.

Nothing retires a Sprite while the run holds back its member's report. A cancel or a steer lets a collect in progress finish, and the host retires the Sprite after the collect is complete. An owner's request to discard the work waits for a collect in progress.

If the connection breaks during a lockdown command, the host does not repeat the command. It cannot tell whether the lockdown holds, so it stops the Sprite and the collect ends with `sprite-lockdown-failed`. If the transfer deadline passes or the last reader leaves during a lockdown command, the host does not stop the Sprite. The next collect applies the lockdown again before it reads.

Recovery needs no connection to the Sprite of an integrated member. The host integrates a result only after a complete final collect, and `member.sprite.collected` records that collect. Recovery then uses the host's copy. A member without that record still blocks the recovery when its Sprite cannot be read.

The host runs Git as the workspace owner through the team command prefix. It verifies the fetched commit, ancestry and tree. For comparisons with the guest, the host sets `core.excludesFile=/dev/null` so account ignore rules cannot hide files. It checks for unstaged changes and untracked files outside repository ignore rules, then reads the real index with `git write-tree`. This keeps uninitialized gitlinks in the comparison. On unexplained drift the host preserves the files and blocks the active run with `sprite-workspace-changed`.

The host uses the same index check for a replacement after a Sprite member. Only a host predecessor needs a temporary index to capture the working files. If the host index contains a distinct staged version, the host preserves its tree at `refs/infinite/seed-index` before it aligns the index with the seed. The files stay in place.

The host accepts a HEAD and index tree that match the incoming manifest as already applied. Otherwise it requires the seed, the last applied pair or an interrupted apply that the saved state explains. Before changing the workspace it saves the incoming pair in `member.sprite.applying` and checks for cancellation and shutdown. Once it starts the Git commands, it finishes the index reset, HEAD update and checkout even if the last reader cancels. The host saves `applied` and clears `applying` together. After a restart the marker also covers a HEAD that moved while the index and files still match the prior tree.

After applying Git work the host copies regular files from `SPRITE_SCRATCH` for permission evidence. It skips links and devices. It copies whole files that fit within 1,024 files and 4 MiB, with a 30 second guest read limit. The evidence records any truncation. If the copy fails, the host excludes stale scratch evidence and records the limitation. The Git work remains available.

After the provider stops, the host snapshots the work and saves the final head and tree in the team record. Later reads verify the saved snapshot. The host checkpoints the Sprite, stops it cold and marks it retiring in the ledger. After an API restart the host retries pending retirements and reuses an existing final checkpoint. The sweep deletes retired Sprites after the team's member retention period.

## Loss and retirement

When the organization API confirms that a live member Sprite is absent, the host records any uncollected work as lost before marking the ledger entry deleted. The run event and `member.savedWork` distinguish a missing Sprite from an owner discard. A verified final snapshot remains usable. The sweep checks live member records, confirms absence with an individual lookup and retires owned Sprites whose runs are gone or whose members have finished and settled. An API error leaves the record pending. The budget counts creating, live and retiring Sprites until deletion.

Retention still snapshots and publishes unfinished work in the host copy of a lost member when the run has a publication target. It keeps the loss in `member.savedWork` and records the separate host save in `member.sprite.hostSave`. If the latest member on a shared workspace is lost, the host saves that workspace directly. An earlier member's final snapshot can predate the last collected changes.

After three consecutive Git or workspace refusals the host pauses automatic final collection and stops the Sprite cold. A failed stop retries after one minute. The reservation stays live and the sweep still checks for absence. A later collect wakes the Sprite with the root lockdown command before running Git. Automatic collection resumes after an API restart or a successful read. The host never discards work automatically after a failed collect.

If a final collect cannot succeed, the owner can discard uncollected work with `POST /api/teams/:id/members/:memberId/retire-sprite`. This route also serves teams owned by goals and missions. Supply the current run `revision`, the member's `sessionId` and `discardUncollectedWork: true`. The member must be stopped, waiting on a reported question or unavailable. Wait for active team commands, launches and work saves to finish. The host keeps the `infinite-final` checkpoint for the retention period and stops the Sprite cold. It records the loss before retiring the Sprite. If the checkpoint or stop fails, refresh the run and retry the request.

## Recovery

| Event | Behaviour |
| --- | --- |
| Host API restart | Workers are detached processes, so they keep their links. The headless permission client asks again for up to 4 seconds when the channel socket is closed or missing. That covers a planned restart and not a crash, after which the service manager waits before it starts the API. The first call of a restored run switches that run to the permission agent. |
| Network loss | The worker reconnects from `spriteOutSeq` with the same epoch and instance. The provider keeps running. Detachment starts the 5 second offline wait for hooks. |
| Runner restart during relaunch | If the log has advanced past `relaunchAfter`, a start or start failure reached disk and the runner counts that input as applied. Otherwise the host retries it. The runner resolves the intent before it adds a lost exit for an unmatched start. |
| Mid-launch API restart | The launch operation resumes from the reserved Sprite name. |
| Worker process death or host reboot (phase 3) | The host handles isolated Codex viewers as described in [worker recovery](#worker-recovery). It resumes each other eligible worker once in its original session. The runner replays output after `spriteOutSeq` and resends pending hooks. Session activity labels the gap. The run keeps the assignment. The worker checks input receipts against the runner. The worker holds terminal control until replay catches up. When a failure budget or the hourly replacement limit stops recovery, one run event gives the reason and the owner retry route. |
| Scoped token returns 404 | The worker keeps retrying. It checks the matching run and member in the sealed host ledger before reconnecting. A scoped 404 cannot establish loss. |
| Sprite lost | The host confirms absence with the organization token. The worker observes the deleted ledger entry and reports a lost exit. Explicit host retirement also ends reconnection. |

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
   - switching a restored run to the permission agent on its first call;
   - the `sprite` session transport in stored-session validation.
2. The runner and its link protocol, tested in isolation with a fake provider.
3. The launch builder, Sprite environment allowlist, launch operation, and collect, with a team run of two implementers on real Sprites.
4. Clean Codex reviews through the host app-server and a read-only Sprite viewer.
5. Worker recovery after process death or a host reboot (phase 3). The host reattaches to the same runner, continues the encrypted journal and retains the member's assignment and session slot. It waits for replay before accepting answers and checks input delivery against the runner. It counts preparation failures, consecutive worker failures and hourly starts separately.
