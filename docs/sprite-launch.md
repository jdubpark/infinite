# Sprite launch

`SpritesService.golden.ensure()` prepares a checkpoint. `SpritesService.operations.launch()` returns `started` with the first durable runner record, `held` with a budget reason, or `failed` with a setup reason. The caller creates a host session only after `started`. The [member design](sprite-members.md) covers placement and worker attachment.

## Prepare a golden

Set `sprites.golden.claudeVersion` to an exact release. `nodeVersion` defaults to `22.23.1`. To install Antigravity, set both `agy.version` and `agy.installer`. The installer is an argv array that runs as `agent`. Include the literal `{version}` in an argument. The installer must put `agy` on the guest path. Use only public arguments. Exec can put command arguments and environment variables in a URL.

Pass `{ commit, lockHash }` and a function that opens a fresh readable stream of a full Git bundle advertising that commit. Use the trusted host build commit and the SHA-256 of its committed `package-lock.json`. The commit must include the runner. The host hashes these inputs with the recipe version, Node and CLI versions and optional installer argv. The checkpoint ID is `golden-` plus the first 16 hex digits. Concurrent requests for one key share the build. Reuse checks the source's owner label and checkpoint list.

Root installs Node under `/usr/local` and creates `agent` with a private group. The agent installs the pinned CLIs, fetches the checkout into `/home/agent/work`, checks its lockfile and runs `npm ci --ignore-scripts`. It rebuilds `node-pty` and builds attention, remote and host in order. The guest uses a copy of `scripts/cloud-check/npm-shell.sh` as both npm's script shell and the first `sh` on its path. A sibling `t` symlink points to the checkout so the wrapper can verify the Git root before it runs package scripts in place.

Root copies the build to `/opt/infinite` and removes write access for other accounts. The agent checks that the copy can open a PTY. The host sets `auto_idle: false` before checkpointing. Both the source and its forks can accrue charges while the host is down. The ledger caches the agent UID and GID. A new golden supersedes the previous source. The sweep waits for deletion of its last member before it retires and deletes that source.

## Start a member

The API process owns one `SpritesService` per state directory. Supply `onReserved`, `openSeed` and any `startedTimeoutMs` override as constructor options before startup. The service starts recovery with its budget monitor and sweep. Call `operations.recover()` to await recovery explicitly.

Pass a `LaunchRequest` with the team member owner, golden Sprite name in `source`, `seed`, JSON team `context`, and a `SpriteLaunchSpec`. Use the golden result's `user`, an absolute guest `cwd` and `scratch`, provider argv, terminal size and a fresh Sprite-local hook token. Use the [subscription settings](sprites-subscriptions.md) for the chosen provider. The schema accepts only the guest environment keys in `launch-spec.ts`. Claude's OAuth placeholder is the literal `placeholder`. The host sets the guest path and npm script shell. Keep credentials out of the bundle, context, argv and environment.

The pair of run ID and member ID identifies one launch. A retry uses its original inputs and returns its recorded outcome. Each transition replaces a sealed file under `stateDir/sprite-launches`. A terminal record drops the spec and team context.

| Phase | Host action |
| --- | --- |
| `reserved` | The budget gate reserves the name. The ledger binds the source. The optional `onReserved(owner, name)` callback saves the name on the member before the fork. It must tolerate replay. A hold writes nothing and keeps the member queued. |
| `forked` | The host looks up the reserved name before forking. It applies the owner label and marks the reservation live. A denied label override uses inheritance and an immediate update. If the ledger refuses the transition, the host deletes the fork. |
| `seeded` | The host streams the Git delta and any working tree changes as `agent`. |
| `written` | The agent writes `.git/infinite-team-context.json`. Root writes `launch.json` in `/var/lib/infinite-runner/MEMBER`. Both files use exec stdin and mode `0600`. Root owns the runner directory with mode `0700`. |
| `started` | The host registers `member-runner` with `restart: always` unless it already exists. The service runs Node as root and passes `serve --dir D` to the runner, which reads `D/launch.json`. Only the provider runs as the account in the spec. The host polls the first 64 KiB of `out.jsonl` for a complete record for up to 60 seconds by default. |
| `failed` | The host records cleanup before it performs it. If startup fails, it reads the last 4 KiB of service logs, retains only a recognized diagnostic, retires the Sprite and requests service deletion. The sweep removes the retired Sprite. |

The caller supplies `seed.baseCommit`. When it differs from the golden commit, `openSeed({ owner, goldenCommit, baseCommit })` must return a readable Git bundle for that range with a ref at the base commit. The agent spools it to a temporary file for Git, checks `FETCH_HEAD` and checks out that commit. Equal commits need no bundle.

For a replacement, include `seed.changes = { snapshot, deleted }`. A second call to `openSeed` includes `snapshot` and must return a tar stream of changed files. Paths are relative to the checkout. The guest applies deletions first and rejects paths through Git metadata or symlink parents. The caller keeps the immutable snapshot available through recovery. If the source cannot be reopened, the operation fails and retires the fork.

The sweep protects active names and leaves pending reservations alone until recovery finishes. Recovery abandons interrupted golden builds and reservations without a saved operation. An unreadable sealed file keeps the recovery flag false. Worker bootstrap and issuance of the single-Sprite token belong to the caller.

## Run the host smoke

Use an enrolled host with a built checkout that includes the launch code, the link client and the member runner. Set `INFINITE_SPRITES_TOKEN_FILE` to the absolute path of the [protected token](sprites.md#set-up-the-token) and `INFINITE_SPRITES_PREFIX` to a dedicated prefix. Run `node scripts/sprites-smoke.mjs` manually. The script creates billable resources. It uses a temporary ledger and a separate owner label. It never sweeps the host's prefix.

Set `INFINITE_CONFIG` to use the host's pricing, limits and pinned toolchain. Otherwise the isolated smoke checks usage freshness and limits itself to two Sprites. It has no dollar estimate without pricing. Its default Claude CLI pin is `2.1.325`.

The smoke uses committed HEAD, launches a fake provider and waits for the recorded start. It attaches to answer one smoke hook, checks the nonzero UID, file contents and exit, and prints phase timings. Cleanup runs on success and failure. If deletion cannot be confirmed, the script names the affected Sprite and exits unsuccessfully.
