---
name: verify-infinite
description: Launch a disposable private Infinite host on a free port from this checkout, check it, read its state through the owner API or a paired CLI, keep logs under .local/verify, and clean it up. Use when a task needs proof that the host starts, enforces device keys, and serves sessions, teams, or goals, or when the CLI needs a throwaway host to pair with. The skill has a rehearsal host and fixture-agent hosts for teams and goals. The phone app and Mac app have their own docs (see the end of this file).
---

# Verify Infinite

Run this entire workflow, including the host and cleanup, inside the same owner-operated cloud checkout. From the workstation, pass the complete run as one command to `scripts/cloud-check.py`. For interactive work and retained evidence, use a standing cloud checkout at the verified revision. Store exported evidence outside tracked source.

Use this skill to run a disposable Infinite host from this checkout, check it, and keep the evidence. The host serves only its API. A request outside `/api` returns HTTP 404 with a notice that the host has no browser client. The launch block starts a development host. Its config lists the demo provider, which the clients call **Rehearsal**, beside the default commands for five real providers. Rehearsal is a local test process that does not call a model. Do not start any other provider from a verification run.

## Conventions

Every shell block below assumes these variables. Shell state does not persist between tool calls, so set them again in each block that needs them. `ROOT` comes from the checkout that contains the shell's current directory, and a new shell can start in a different checkout (for example the primary one). Start each block with `cd` into the checkout you are verifying, and confirm the `checkout` line that the launch prints.

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
RUN=$(cat "$ROOT/.local/verify/LAST-RUN")
INST="$ROOT/.local/verify/$RUN/instance"
EVID="$ROOT/.local/verify/$RUN/evidence"
PORT=$(node -p "require('$INST/config.json').port")
```

- `instance/` holds what the host owns: `config.json`, `devices.json` (the owner, controller, and viewer keys), the vault key, state, the workspace, and the PID file. Cleanup deletes it.
- `evidence/` holds JSON and text logs, including `cleanup.log`. Cleanup never deletes it.
- `.local/` is git-ignored. Evidence contains local paths from the server log. Redact before copying anything into a tracked file.

## Launch

1. Build once. Skip this if `packages/host/dist/cli.js` already exists. Build again after changing `packages/`, because the host imports the built shared packages and the CLI doctor runs `packages/host/dist`.

   ```sh
   ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
   cd "$ROOT" && npm run build
   ```

2. Pick a free port, create the run, and start the host. Run the whole block in one shell call, because the variables do not carry over. The candidates start at 4781: 4780 is the README default, but on some development machines it is a tunnel to another host, so this skill never uses it. The block skips any port with a listener and never touches a process it did not start. The first start initializes an empty instance: config, device keys, vault key, and the demo workspace.

   The run directory is under `/tmp`, which is also the host's own default run directory. The session workers listen on Unix sockets inside it, and short socket paths are the portable choice (the macOS header limits `sun_path` to 104 bytes). `npm run dev` wraps `tsx`; this block runs the same entry point directly, so the recorded PID is the API process.

   ```sh
   ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel) && echo "checkout: $ROOT ($(git -C "$ROOT" rev-parse --abbrev-ref HEAD) $(git -C "$ROOT" rev-parse --short HEAD))"
   PORT=""
   for CANDIDATE in 4781 4782 4783 4784 4785 4786 4787; do
     if [ -z "$(lsof -nP -iTCP:$CANDIDATE -sTCP:LISTEN 2>/dev/null)" ]; then PORT=$CANDIDATE; break; fi
   done
   [ -n "$PORT" ] || { echo "no free port in 4781-4787"; exit 1; }
   RUN="verify-$(date -u +%Y%m%dT%H%M%SZ)"
   INST="$ROOT/.local/verify/$RUN/instance"
   EVID="$ROOT/.local/verify/$RUN/evidence"
   RUNDIR=$(mktemp -d /tmp/iv-XXXXXX)
   mkdir -p "$INST" "$EVID"
   printf '%s\n' "$RUN" > "$ROOT/.local/verify/LAST-RUN"
   printf '%s\n' "$RUNDIR" > "$INST/run-dir"
   cd "$ROOT"
   nohup node --import tsx packages/host/src/cli.ts dev \
     --config "$INST/config.json" --port "$PORT" \
     --state-dir "$INST/data" --run-dir "$RUNDIR" \
     --project "$INST/workspace" --name "Verification host" \
     > "$EVID/server.log" 2>&1 &
   echo $! > "$INST/server.pid"
   echo "run $RUN on port $PORT"
   curl --retry 30 --retry-connrefused --retry-delay 1 -s -o /dev/null -w 'api %{http_code}\n' "http://127.0.0.1:$PORT/api/me"
   ```

   Expected last line: `api 401`. An anonymous `/api/me` returns 401, which means the API is up and authentication is enforced. Curl's own retry delay waits for the start, so no shell sleep is needed.

   Any other result after 30 seconds means the start failed. Read `evidence/server.log` and run cleanup before starting again with a new run. A port conflict appears there as `listen EADDRINUSE`; the block above should prevent that, so check whether something else started on the port in the meantime.

## Doctor

Run the doctor before using the host, and whenever something looks wrong. Both commands are read-only.

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
RUN=$(cat "$ROOT/.local/verify/LAST-RUN")
INST="$ROOT/.local/verify/$RUN/instance"
EVID="$ROOT/.local/verify/$RUN/evidence"
node "$ROOT/.agents/skills/verify-infinite/scripts/drive.mjs" doctor --instance "$INST"
cd "$ROOT" && npm run --silent host -- doctor --config "$INST/config.json" > "$EVID/doctor-cli.txt" 2>&1; echo "cli doctor exit=$?"; cat "$EVID/doctor-cli.txt"
```

The first command checks that the recorded PID is this instance's process (its arguments contain this instance's config path), that the port's listener is that PID, that anonymous API calls are refused, that the owner key is accepted, that the session list is readable, and that the host build exists. It exits 1 on any failure.

The second command is the CLI's own doctor. It prints provider versions and warnings. The warnings about `/etc/claude-code/managed-settings.json` and `/etc/codex/requirements.toml` are expected on a development host. Those ceilings are installed on the cloud host by `deploy/ubuntu/install-ceilings.sh`.

## Teams and goals host

The rehearsal instance above has teams and goals disabled, so checks of teams or goals need their own instance. Teams and goals read host configuration at startup, so the instance is claimed, initialized without starting, configured, and only then started. One script does all of it, and any failed step stops the launch:

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
sh "$ROOT/.agents/skills/verify-infinite/scripts/launch-profile.sh" teams   # or: goals
```

The script prints `run NAME port PORT` and writes `.local/verify/LAST-RUN`, so the Doctor, Read state, CLI, and Cleanup blocks in this file read this run. Expected last line: `api 401`. If it exits non-zero, run cleanup on `LAST-RUN` before starting again.

What each step does and refuses:

- `claim` creates the instance directory, which must be new or empty, and a fresh `/tmp/iv-` run directory, and writes `ownership.json` with a token, the real instance path, the run directory, the port, and the profile. It refuses port 4780 and any port that has a listener.
- `init --local` writes the config and device keys without starting the API. `--port` must be passed so the config records the port the API uses.
- `configure` runs once, and only on an instance that `claim` created. It refuses a missing, copied, or already-configured receipt; a symlinked instance, config, state, key, or project path; any path that resolves outside the instance; a run directory other than the claimed one; a placeholder workspace that is missing or not empty; a project, teams, or receipts directory that already exists; a live `server.pid`; and any listener on the config port. It then replaces the agents with fixture agents and checks that every agent command is a fixture under `tests/fixtures`. It writes a throwaway git project and the team workspace only inside the instance.

Profiles:

- Teams profile: `teams.workspaceDir` and a `demo` agent running `tests/fixtures/team-agent.mjs` (scenario `success`), with `enableDemo` on. The fixture's tasks name no agent profile, so a configured lineup would refuse them. Start a team with the single provider `demo`, as the CLI section below does.
- Goals profile: a lineup with a strong coordinator and reviewer (goals are off without one), `claude` and `codex` agents running `tests/fixtures/goal-agent.mjs` (scenario `cycles`), and `release-first-plan` written into the receipts directory. That fixture holds its first plan until the file exists; the goal tests write it by hand to inspect a held cycle, and `configure` releases it up front. Set `VERIFY_HOLD_FIRST_PLAN=1` when launching to keep the plan held.
- Both profiles set `teams.publishHeads` to false, so no head is pushed to GitHub, and set the throwaway project's required check to `check.mjs`.

The `goal-agent.mjs` fixture writes its plan brief on every plan, so a goal needs no `plan-brief` receipt. The `plan-brief` receipt is a `team-agent.mjs` switch for runs that are not goals.

## Read state

Read the host's state through the owner API with the owner key from `devices.json`. Never print the key. This block passes it to curl on standard input, so it does not appear in the process list, and saves each response in the evidence directory:

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
RUN=$(cat "$ROOT/.local/verify/LAST-RUN")
INST="$ROOT/.local/verify/$RUN/instance"
EVID="$ROOT/.local/verify/$RUN/evidence"
PORT=$(node -p "require('$INST/config.json').port")
KEY=$(node -p "require('$INST/devices.json').owner")
for NAME in me sessions teams goals; do
  printf 'header = "Authorization: Bearer %s"\n' "$KEY" | curl -s -K - -o "$EVID/$NAME.json" -w "$NAME %{http_code}\n" "http://127.0.0.1:$PORT/api/$NAME"
done
unset KEY
```

Expected output: `200` for each name.

- `GET /api/me` reports the role, the environment, the projects, and whether `teams.enabled` and `goals.enabled` are true.
- `GET /api/sessions` lists sessions with each one's status. A session also carries its process `pid` when the host can read it and, while a device holds the control lease, `control`. `GET /api/sessions/:id` returns one session.
- `GET /api/teams` and `GET /api/teams/:id` report a team run's `status`, `revision`, and `review`.
- `GET /api/goals` and `GET /api/goals/:id` report a goal's `status`, `objective`, `allowedPaths`, and `cycles`. Each cycle names its `teamId`.

A goal with status `limit-reached` stopped on its budget and can lack a reviewed result. Count a goal as passed only when it is `ready-for-review` and its cycle's team has `review.verdict` `approved`.

## CLI

The paired CLI can read the disposable host and start a team on it. [docs/cli.md](../../../docs/cli.md) documents every command used here. This block needs the `infinite` command on `PATH`. "Install and pair another laptop" in that document installs it from a built checkout with `node scripts/install-client.mjs`, which copies the built client into the user's application data and points `~/.local/bin/infinite` at that copy. Run it again after each build.

Always pass `--client-config` with a file inside the instance directory. Without it, `pair` replaces the machine's own pairing in `~/.config/infinite/client.json`. Cleanup deletes the instance's file with the instance.

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
RUN=$(cat "$ROOT/.local/verify/LAST-RUN")
INST="$ROOT/.local/verify/$RUN/instance"
EVID="$ROOT/.local/verify/$RUN/evidence"
PORT=$(node -p "require('$INST/config.json').port")
node -p "require('$INST/devices.json').owner" | infinite pair "http://127.0.0.1:$PORT" --token-file - --client-config "$INST/client.json"
infinite list --json --client-config "$INST/client.json" > "$EVID/cli-list.json"; echo "list exit=$?"
```

On a teams profile instance, start a team on the throwaway project and read its status:

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
RUN=$(cat "$ROOT/.local/verify/LAST-RUN")
INST="$ROOT/.local/verify/$RUN/instance"
infinite team start "Write matching revision files for the verification project." --provider demo --project verify-team --client-config "$INST/client.json"
infinite team status --client-config "$INST/client.json"
```

Repeat `infinite team status` until the run settles, then confirm `ready-for-review` through `GET /api/teams/:id`. Do not run `infinite claude`, `infinite codex`, or another provider launch against this host.

## Evidence

Proof standards:

- Exercise the real user path: use the paired CLI for actions and the owner API only to read state. Do not use internal setters, test-only endpoints, or a pre-seeded session as the thing being proved.
- Capture the action and the resulting state, not only the final state. For access, that is the anonymous request refused with 401 and the owner key accepted, which `doctor` checks.
- Check side effects next to what the CLI shows. Compare the CLI's list with `GET /api/sessions` or `GET /api/teams`.
- Use no mocks. The demo provider is a real local process under the real session worker, but it does not call a model.

Before cleanup, confirm the evidence exists and that the owner key is not in it. The check reads the key as a pattern on standard input, so the key is not in the process list and a key that starts with `-` is not read as an option. It prints only file names and a verdict. It exits 0 only when the key is absent, and 1 when the key is found, cannot be read, or the search fails:

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
RUN=$(cat "$ROOT/.local/verify/LAST-RUN")
INST="$ROOT/.local/verify/$RUN/instance"
EVID="$ROOT/.local/verify/$RUN/evidence"
ls "$EVID"
KEY=$(node -e 'const key = require(process.argv[1]).owner; if (typeof key !== "string" || !key) process.exit(1); process.stdout.write(key)' "$INST/devices.json") || { echo "owner key could not be read: evidence not checked"; exit 1; }
printf '%s\n' "$KEY" | grep -rlF -f - "$EVID" && FOUND=0 || FOUND=$?
unset KEY
case "$FOUND" in
  0) echo "owner key found in evidence: fix before sharing"; exit 1 ;;
  1) echo "owner key not in evidence" ;;
  *) echo "evidence check failed: grep exit $FOUND"; exit 1 ;;
esac
```

Every run has `server.log`. The blocks above add `doctor-cli.txt`, `me.json`, `sessions.json`, `teams.json`, `goals.json`, and `cli-list.json`. The teams and goals launch adds `init.log`. Cleanup adds `cleanup.log`. `doctor` prints its result to standard output, so redirect it to a file when you need to keep it.

## Cleanup

Run cleanup after every attempt, including failed ones, before starting another run:

```sh
ROOT=$(cd "${CHECKOUT:-.}" && git rev-parse --show-toplevel)
RUN=$(cat "$ROOT/.local/verify/LAST-RUN")
INST="$ROOT/.local/verify/$RUN/instance"
EVID="$ROOT/.local/verify/$RUN/evidence"
PORT=$(node -p "require('$INST/config.json').port" 2>/dev/null || echo 4781)
node "$ROOT/.agents/skills/verify-infinite/scripts/drive.mjs" cleanup --instance "$INST"
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN || echo "port $PORT is free"
ls "$EVID"
```

Cleanup does this, and logs each step to `evidence/cleanup.log`:

1. Finds this instance's processes. A session worker is a `packages/host/src/worker.ts` (or `dist/worker.js`) process that holds a unix socket under this instance's run directory. Its agent process is any descendant of the worker. Nothing else is included: a shell or editor with a file open in the instance directory is never signalled. Each process's start time and command line are recorded when it is found.
2. If the API is this instance's process (its arguments contain this instance's config path), stops each running or starting session through `POST /api/sessions/:id/stop` as the owner. It then cancels each goal and each standalone team run that is not finished, through `POST /api/goals/:id/cancel` and `POST /api/teams/:id/cancel`, and logs the HTTP status. Goals are cancelled first, and a team run that belongs to a goal gets no team cancel call. A finished run gets no call. When nothing is left to cancel, the log says `active team runs: none` and `active goals: none`.
3. Gives those processes 10 seconds to exit, sends TERM to any still alive, and sends KILL after a further 5 seconds.
4. Stops the API the same way: TERM, a wait of up to 10 seconds, then KILL. Then it checks again for late instance processes and stops them.
5. Removes the `/tmp/iv-*` run directory and the instance directory. It keeps the evidence directory.

Workers are detached and outlive the API by design, so cleanup finds and stops them whether or not the API is still up. It does not match by process name (no `pkill`). It signals only the processes found by the checks above, and before every TERM or KILL it checks that the PID still has the start time and command line recorded in the same `ps` snapshot that established ownership (the API must also carry this instance's config path), so a PID reused by another process is not signalled. Two limits remain: `lstart` has one-second resolution, so the same command line restarted on the same PID within one second looks unchanged, and macOS cannot make the check and the signal one step.

If cleanup reports a PID it could not stop, check its arguments and working directory before doing anything by hand. Do not kill by name, and do not kill a process whose arguments do not contain this instance's paths.

## Helpers

`scripts/drive.mjs` is executable and runs with `node`. Its commands:

- `doctor --instance DIR [--port PORT]`: read-only checks listed under Doctor.
- `claim --instance DIR --profile teams|goals --port PORT`: creates and records an instance directory for `configure`. `launch-profile.sh` calls it.
- `configure --instance DIR --profile teams|goals`: writes the teams or goals host configuration into an instance that `claim` created and `init --local` initialized, before its first start (Teams and goals host).
- `cleanup --instance DIR [--evidence DIR]`: teardown under Cleanup.

`--port` defaults to the port in `DIR/config.json`. A different value is refused, except by `claim`, which runs before the config exists. `--evidence` defaults to `DIR/../evidence`.

`scripts/launch-profile.sh teams|goals` launches a teams or goals host (Teams and goals host).

## Other surfaces

This skill does not drive the phone app or the Mac app, and neither app can pair with the hosts it launches. Both connect through the host's remote endpoint (`/api/remote`), which exists only while the host's config has `remote.enabled`, and both launch blocks leave it off. Read their own docs:

- Phone app (`apps/mobile`, React Native with Expo): `apps/mobile/AGENTS.md`, and the "Phone App" section of `README.md`. Run `npm run android -w @infinite/mobile` against an emulator.
- Mac app (`apps/macos`): `docs/desktop.md`. Build and install with `npm run desktop:install`.
- CLI and TUI: `docs/cli.md` has the commands beyond the ones in the CLI section above.

## Known limits

- No client flow is scripted. `drive.mjs` launches nothing in a client and asserts nothing about one.
- The skill has no command that starts a Rehearsal session or a goal. The CLI's launch commands start real providers only, and the phone app and the Mac app cannot pair with these hosts (see Other surfaces).
- The team fixture agents check the workflow and the host's status reporting, not that code was written.
- The cleanup path with a live session was tested with demo sessions started through the owner API on throwaway instances. Both orders were tested: API stopped through cleanup, and API killed first with a worker still running.
- The host binds to `127.0.0.1` only. Cloud, relay, and Tailscale access are out of scope.
- Teams and goals hosts write their runs, worktrees, and the throwaway project only under the instance directory, which cleanup removes. The fixture agents are the only agents configured, so no provider runs.
