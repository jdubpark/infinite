# Sprite launch

`SpritesService.golden.ensure()` prepares a checkpoint. `SpritesService.operations.launch()` returns `started` with the first durable runner start, `held` with a budget reason, or `failed` with a setup reason. The caller creates a host session only after `started`. The [member design](sprite-members.md) describes placement and the worker integration that remains to be built.

## Prepare a golden

Set `sprites.golden.claudeVersion` to an exact release. Node defaults to `22.23.1`. To install Antigravity, set both `agy.version` and `agy.installer`. The installer runs as `agent` and must put `agy` on the guest path. Include the literal `{version}` in an argument. Use only public arguments because exec can put argv and environment values in a URL.

Pass `{ commit, lockHash }` and a function that opens a fresh readable stream of a full Git bundle advertising the commit. An optional third argument supplies an abort signal for the build. The caller supplies the trusted build commit and SHA-256 of its committed `package-lock.json`. The guest checks the fetched commit, checkout HEAD and lockfile.

The key hashes those inputs, a SHA-256 manifest of the host's runner modules, recipe version 2, Node and CLI versions and any installer argv. The checkpoint ID is `golden-` plus the first 16 hex digits. Concurrent requests for one key share the build. The built host checks the guest's published runner files against its own JavaScript. A host running from TypeScript compares the source files. Keep the module list in `golden-recipe.ts` current when adding runner imports. The key leaves apt packages and transitive dependencies of the global CLIs unpinned.

Root installs Node under `/usr/local`, ensures the toolchain includes nftables and creates `agent` with a private group and no sudo. Every agent exec supplies a working directory. The agent installs the CLIs, fetches the checkout into `/home/agent/work`, runs `npm ci --ignore-scripts`, rebuilds node-pty and builds attention, remote and host in order. The guest uses `scripts/cloud-check/npm-shell.sh` as npm's script shell and the first `sh` on the agent path. A sibling `t` symlink points to the checkout for the shell's Git root check.

Root publishes the host dist, its package metadata, the host's Zod and the node-pty runtime under `/opt/infinite`. The build rejects links, non-root ownership and group or other write access in that tree. It checks Node and its parent directories, resolves the runner and dependencies in the copy and opens a PTY as the agent. Root then runs the [runner lockdown](sprite-members.md#runner) with the agent UID and GID. A failed probe stops the build before checkpointing.

The host sets `auto_idle: false` at creation and before the checkpoint. It waits for the stop stream's `sprite_stopped` event before activating the golden in the ledger. Forks inherit the source's current idle configuration. The ledger caches the agent IDs. Reuse checks ownership and checkpoint presence, corrects reported idle drift and stops a running source. A new golden supersedes the previous one. The sweep keeps the old source until a sweep after the last dependent member was deleted.

## Start a member

The API process owns one `SpritesService` per state directory. Supply `onReserved`, `openSeed` and any `startedTimeoutMs` override to its constructor. The service starts launch recovery alongside its budget monitor and sweep. Call `operations.recover()` to await recovery explicitly.

Pass a `LaunchRequest` with the team member owner, golden Sprite name in `source`, `seed`, JSON team `context` and a `SpriteLaunchSpec`. Use the golden result's `user`, an absolute guest `cwd` and `scratch`, provider argv, terminal size and a fresh Sprite-local hook token. The host sets the guest path and npm script shell. The environment allowlist in `launch-spec.ts` rejects provider base URLs. Supply [gateway bindings](sprites-subscriptions.md) in `spec.gateways` instead. Keep credentials out of the bundle, context, argv and environment.

The run ID and member ID identify a launch. A retry uses its saved inputs or returns its recorded outcome. Each transition replaces a sealed file under `stateDir/sprite-launches`. Terminal records drop the spec and team context.

| Phase | Host action |
| --- | --- |
| `reserved` | The gate reserves the name and the ledger binds the source. A hold writes nothing. The optional `onReserved(owner, name)` saves the name before forking. The callback must tolerate replay and has 30 seconds to finish. |
| `forked` | The host looks up the name before forking and after a lost reply. It requests the owner label and `infinite-member`. If the override gets HTTP 403, the host accepts inherited labels containing its owner label. It marks the reservation live or schedules deletion if the ledger refuses. |
| `seeded` | The host checks out the base commit and streams any missing Git data and working tree changes as `agent`. |
| `written` | The agent writes `.git/infinite-team-context.json`. Root writes `launch.json` in `D`, a private directory under `/var/lib/infinite-runner` named for the member. Both files arrive through exec stdin with mode `0600`. Root owns `D` with mode `0700`. |
| `started` | The host registers `member-runner` with `restart: always` unless it already exists. The service runs `/usr/bin/sudo -n /usr/local/bin/node /opt/infinite/packages/host/dist/sprites/runner.js serve --dir D`. The host polls the first 64 KiB of `out.jsonl` for up to 60 seconds by default. It skips malformed lines and waits for a complete start or start failure. |
| `failed` | The host saves cleanup intent before attempting cleanup. It retains a fixed start error, a safe operation and status, or a phase diagnostic. When the runner fails to report a start, the host looks for known diagnostics in the last 4 KiB of service logs. It retires the Sprite and requests service deletion for runner failures. |

When `seed.baseCommit` differs from the golden commit, the agent first checks whether the base commit is already present. It checks out a present commit directly, including an ancestor of the golden. Only a missing commit needs `openSeed({ owner, goldenCommit, baseCommit })` to return a readable Git bundle advertising the base. The agent spools the bundle to a temporary file, checks `FETCH_HEAD` and checks out the commit.

For a replacement, include `seed.changes = { snapshot, deleted }`. A separate call to `openSeed` includes `snapshot` and returns a tar stream. The agent applies deletions first. It rejects absolute paths, parent traversal, Git metadata and symlink parents. The caller keeps the immutable snapshot available through recovery. An unavailable source fails the operation and retires the fork.

## Recovery and cleanup

The host retries transient HTTP 429 and 503 responses with delays of 250 and 500 milliseconds. Fork, checkpoint and stop also retry HTTP 409. The host checks the reserved name before retrying a fork. Before seeding, writing launch files and starting the service, it checks ownership again and rejects a member that reports automatic idle stops. A missing owner label on an existing Sprite causes a warning and stops remote changes. The ledger keeps that Sprite until the host can confirm deletion.

The sweep protects active names and waits for recovery before settling pending reservations or retiring superseded goldens. Recovery abandons interrupted golden builds and member reservations without a saved operation. It converts an authenticated pending operation with an obsolete launch spec into a failure without executing it. A corrupt seal or failed save keeps pending reservations protected. The service retries incomplete recovery after 10 seconds and cancels the timer at shutdown.

A failed remote deletion leaves the failed operation's cleanup pending. Other reservations can finish recovery. A later recovery or launch retry can finish cleanup, and the sweep can remove the retired Sprite. Recovery prunes terminal records with no remaining cleanup after 40 days from both their last write and ledger deletion. A missing ledger record also permits pruning after 40 days. Worker bootstrap and issuance of the single-Sprite token belong to the caller.

## Run the smoke

Use an enrolled host with a built checkout whose committed HEAD includes this runner and sandbox. The smoke bundles HEAD, so uncommitted changes do not enter the guest. Set `INFINITE_SPRITES_TOKEN_FILE` to the absolute path of the [protected token](sprites.md#set-up-the-token) and `INFINITE_SPRITES_PREFIX` to a dedicated prefix. Run `node scripts/sprites-smoke.mjs` manually. This creates billable resources.

Set `INFINITE_CONFIG` to use the host's pricing, limits and toolchain. The smoke caps its isolated ledger at two Sprites. Without pricing it checks usage freshness but has no dollar estimate. Its default Claude CLI pin is `2.1.325`.

The smoke checks that the golden stopped and its fork inherited `auto_idle: false`. Root must be able to list services. The smoke uses a fresh non-TTY root attachment, verifies the start PID, answers one hook, checks the agent's workspace file and requires a clean exit. The fake provider checks its account, groups and home. It reports its UID, open descriptors and terminal metadata. It checks that it cannot open its parent's environment, signal its parent, read the runner directory, connect to the attachment socket, list services or connect to the management address.

If `INFINITE_SMOKE_CONNECTOR` is set, the provider sends one GET through the loopback gateway without following redirects. It reports the status and accepts HTTP 200 through 499 unless the runner marked the response as a local rejection. This checks transport only. The provider never prints the response body.

The smoke gives its Sprites the `infinite-smoke` label and a per-run owner label. It saves a private key and sealed state in `.local/sprites-smoke` before creation. SIGINT and SIGTERM request cancellation and cleanup. The smoke removes its run directory after it confirms deletion.

After an interruption or failed cleanup, use the same checkout, token and prefix with `node scripts/sprites-smoke.mjs --cleanup`. A SQLite transaction prevents overlapping smoke and cleanup runs for that prefix in the checkout. Cleanup visits saved runs and deletes only generated names in their ledgers with both labels. A missing Sprite may still be provisioning. Cleanup keeps the key for a missing creating or retiring record until the Sprite appears or the record has been unchanged for an hour. Retry cleanup after that interval if necessary.
