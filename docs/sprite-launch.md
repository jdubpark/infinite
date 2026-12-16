# Sprite launch

`SpritesService.golden.ensure()` prepares a checkpoint. `SpritesService.operations.launch()` returns `started` with the first durable runner start, `held` with a budget reason, or `failed` with a setup reason. The caller creates a host session only after `started`. The [member design](sprite-members.md) describes placement and the worker integration that remains to be built.

## Prepare a golden

Set `sprites.golden.claudeVersion` to an exact release. Node defaults to `22.23.1`. To install Antigravity, set both `agy.version` and `agy.installer`. The installer runs as `agent` and must put `agy` on the guest path. Include the literal `{version}` in an argument. Use only public arguments because exec can put argv and environment values in a URL.

Pass `{ projectId, commit }` and a source with `openBundle()` and `isAncestor(imageCommit)`. The first opens a full Git bundle advertising the project's base commit. The second verifies that the image commit is an ancestor of that base. Passing the opener alone restricts reuse to an identical commit. When using `setup`, supply its guest command and argument array and a `setupDigest` for the [tracked inputs](sprite-members.md#golden-image). An optional third argument supplies an abort signal for the build.

Recipe version 5 keys each image by project, setup arguments and input digest when present, the runtime archive's SHA-256 digest, Node and CLI versions and any installer arguments. The checkpoint ID is `golden-` plus the first 16 hex digits. Concurrent requests for one key serialize their builds. Reuse requires the same commit or a successful ancestry check against the requested base. The result carries the checkpoint's original commit. The key leaves apt packages and transitive dependencies of the global CLIs unpinned.

The service packs the installed host JavaScript, its package manifest and its copy of Zod at startup. It includes a separate npm lockfile with just the node-pty and node-addon-api versions and integrity hashes from the installation. Both a built checkout and an installed release need `packages/host/dist` and the root `package-lock.json`. The host recomputes the digest before image selection and forking. A mismatch requires a restart. The service streams the startup archive over exec stdin. Root verifies the digest before extraction.

Root installs Node under `/usr/local`, ensures the toolchain includes nftables and creates `agent` with a private group and no sudo. The agent installs the pinned native dependencies and rebuilds node-pty in a staging directory. Root publishes the runtime under `/opt/infinite` and removes the staging directory. The build rejects links, non-root ownership and group or other write access in the published tree. It checks Node and its parent directories, loads the runner and the entry and report clients, and opens a PTY as the agent.

The agent installs the provider CLIs. Root applies [runner lockdown](sprite-members.md#lockdown-and-startup) before the agent fetches the project into `SPRITE_WORK`. The agent checks the fetched commit and checks out the base. If the project includes `scripts/cloud-check/npm-shell.sh`, the agent installs it as the npm script shell and the first `sh` on its path. A sibling `t` symlink points to the checkout for the shell's Git root check.

The agent runs the project's Sprite setup or its fallback `team.setup` in the checkout with the guest home and path and the optional npm shell. Without setup the recipe skips project dependency installation. Setup can leave ignored dependency files. The guest checks for autostart files, verifies HEAD and checks Git status. Root repeats lockdown and audits the image before sealing the agent's home. A failure stops the build before checkpointing.

The host sets `auto_idle: false` at creation and before the checkpoint. It sends `POST /stop` with `{"cold":true}` after checkpointing. It activates the golden only after the terminal `sprite_stopped` event confirms a cold stop. Forks inherit the source's current idle configuration. Reuse checks ownership and checkpoint presence, corrects reported idle drift and requests a cold stop if the source still retains memory.

The ledger stores the agent IDs, project ID, setup command hash, runtime digest and recipe version. A new image supersedes older reservations for the same project and setup. A runtime or recipe change supersedes older images across projects, including legacy images without this identity. Selection tries current images first. It can still reuse a superseded checkpoint with a matching key and compatible commit without changing its flags. The sweep waits until no queued placement holds the image and the last dependent member record has reached `deleted`.

## Start a member

The API process owns one `SpritesService` per state directory. Supply `onReserved`, `openSeed` and any `startedTimeoutMs` override to its constructor. The service starts launch recovery alongside its budget monitor and sweep. Call `operations.recover()` to await recovery explicitly.

Pass a `LaunchRequest` with the team member owner, golden Sprite name in `source`, `seed`, JSON team `context` and a `SpriteLaunchSpec`. Use the golden result's `user`, an absolute guest `cwd` and `scratch`, provider argv, terminal size and a fresh Sprite-local hook token. The host sets the guest path and selects the npm script shell only if the fork has the executable. The environment allowlist in `launch-spec.ts` rejects provider base URLs. Supply [gateway bindings](sprites-subscriptions.md) in `spec.gateways` instead. Keep credentials out of the bundle, context, argv and environment.

The run ID and member ID identify a launch. A retry uses its saved inputs or returns its recorded outcome. Each transition replaces a sealed file under `stateDir/sprite-launches`. Terminal records drop the spec and team context.

| Phase | Host action |
| --- | --- |
| `reserved` | The gate reserves the name and the ledger binds the source. A hold writes nothing. The optional `onReserved(owner, name)` saves the name before forking. The callback must tolerate replay and has 30 seconds to finish. |
| `forked` | The host looks up the name before forking and after a lost reply. It requests the owner label and `infinite-member`. If the override gets HTTP 403, the host accepts inherited labels containing its owner label. It marks the reservation live or schedules deletion if the ledger refuses. |
| `seeded` | The host checks out the base commit and streams any missing Git data and working tree changes as `agent`. |
| `written` | The agent writes `.git/infinite-team-context.json`. Root writes `launch.json` in `D`, a private directory under `/var/lib/infinite-runner` named for the member. Both files arrive through exec stdin with mode `0600`. Root first installs the parent as `root:root 0755`, then creates `D` with mode `0700`. |
| `started` | The host registers `member-runner` with `restart: always` unless it already exists. The service runs `/usr/bin/sudo -n /usr/local/bin/node /opt/infinite/packages/host/dist/sprites/runner.js serve --dir D`. The host polls the first 64 KiB of `out.jsonl` for up to 60 seconds by default. It skips malformed lines and waits for a complete start or start failure. |
| `failed` | The host saves cleanup intent before attempting cleanup. It retains a fixed start error, a safe operation and status, or a phase diagnostic. When the runner fails to report a start, the host looks for known diagnostics in the last 4 KiB of service logs. It retires the Sprite and requests service deletion for runner failures. |

Root applies [lockdown](sprite-members.md#lockdown-and-startup) before it opens the agent's home for seeding. When `seed.baseCommit` differs from the golden commit, the agent checks out a present commit directly. Only a missing commit needs `openSeed({ owner, goldenCommit, baseCommit })`. The host streams a Git bundle with the golden commit as a prerequisite. The agent spools the bundle to a temporary file, checks `FETCH_HEAD` and checks out the commit.

For a replacement, include `seed.changes = { snapshot, deleted }`. A separate call to `openSeed` includes `snapshot` and returns a tar stream. The agent applies deletions first. It rejects absolute paths, parent traversal, Git metadata and symlink parents. The caller keeps the immutable snapshot available through recovery. An unavailable source fails the operation and retires the fork.

## Recovery and cleanup

The host retries transient HTTP 429 and 503 responses with delays of 250 and 500 milliseconds. Fork, checkpoint and stop also retry HTTP 409. The host checks the reserved name before retrying a fork. Before seeding, writing launch files and starting the service, it checks ownership again and rejects a member that reports automatic idle stops. A missing owner label on an existing Sprite causes a warning and stops remote changes. The ledger keeps that Sprite until the host can confirm deletion.

The sweep protects active names and holds creating reservations during recovery. It can retire unused superseded goldens. Recovery abandons interrupted golden builds and member reservations without a saved operation. It converts an authenticated pending operation with an obsolete launch spec into a failure without executing it. The service retries directory or save failures after 10 seconds and cancels the timer at shutdown.

The host renames an unreadable, wrongly owned or incorrectly permissioned launch file from `ID.sealed` to `ID.quarantined` inside the same private directory. It queues one redacted `sprites-hold` push for newly quarantined records and continues recovery. The sweep keeps only the corresponding creating reservations on hold after recovery. A launch retry for that owner cannot replace the record or fork again. To resume, restore a verified sealed record with mode `0600` and the host account as owner, move it back to `ID.sealed` and run recovery again.

A failed remote deletion leaves the failed operation's cleanup pending. Other reservations can finish recovery. A later recovery or launch retry can finish cleanup, and the sweep can remove the retired Sprite. Recovery prunes terminal records with no remaining cleanup after 40 days from both their last write and ledger deletion. A missing ledger record also permits pruning after 40 days. Worker bootstrap and issuance of the single-Sprite token belong to the caller.

## Run the smoke

Use an enrolled host with a built checkout. The smoke uses the installed runtime and bundles the checkout's HEAD as its project. Rebuild the host before testing runtime edits. Set `INFINITE_SPRITES_TOKEN_FILE` to the absolute path of the [protected token](sprites.md#set-up-the-token) and `INFINITE_SPRITES_PREFIX` to a dedicated prefix. Run `node scripts/sprites-smoke.mjs` manually. This creates billable resources.

Set `INFINITE_CONFIG` to use the host's pricing, limits and toolchain. The smoke caps its isolated ledger at two Sprites. Without pricing it checks usage freshness but has no dollar estimate. Its default Claude CLI pin is `2.1.325`.

The smoke prints a `PASS` or `FAIL` line for each check and exits nonzero on failure. It reports whether `cron`, `crond`, `crontab`, `at`, `atd` and `atq` are installed. Before the golden lockdown, root requires that only `/.sprite/api.sock` and `/.sprite/log` are world-writable outside symlinks under `/.sprite` and `/.fly`. The smoke checks that the golden stopped cold and its fork inherited `auto_idle: false`. Root must be able to list services. Once the runner serves the version 2 link, the socket must be `root:sprite 660` and only the log pipe may remain world-writable.

The fake provider checks its identity, home, descriptors, terminal, workspace write and hook response. It requires denials for parent access, the runner directory and attachment, the API socket, writes to the runner, node-pty and the state directory, and passwordless sudo. The `sprite-env service list` diagnostic must say "Permission denied". The provider reads both TCP tables and checks every non-agent listener except the runner's hook on IPv4 loopback, IPv6 loopback and the IPv4 address of eth0. It also checks the management address.

With `INFINITE_SMOKE_CONNECTOR`, the provider requires a 2xx response to `GET /v1/models` through that connector with `anthropic-version: 2023-06-01`. It follows no redirects and prints no response body. Without the variable the gateway check reports `skipped`.

The host checks the initial PID, one hook, the workspace marker and a clean exit. It sends a bodyless warm stop, wakes the member with an exec and checks that the boot ID changed. A new non-TTY attachment uses a higher epoch and the first exit cursor. The host checks the socket and writable paths before it requests a relaunch. The provider repeats its checks with a new marker. The host checks socket ownership and mode again after the second exit.

The smoke gives its Sprites the `infinite-smoke` label and a per-run owner label. It saves a private key and sealed state in `.local/sprites-smoke` before creation. SIGINT and SIGTERM request cancellation and cleanup. The smoke removes its run directory after it confirms deletion.

After an interruption or failed cleanup, use the same checkout, token and prefix with `node scripts/sprites-smoke.mjs --cleanup`. A SQLite transaction prevents overlapping smoke and cleanup runs for that prefix in the checkout. Cleanup visits saved runs and deletes only generated names in their ledgers with both labels. A missing Sprite may still be provisioning. Cleanup keeps the key for a missing creating or retiring record until the Sprite appears or the record has been unchanged for an hour. Retry cleanup after that interval if necessary.
