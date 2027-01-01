# Ubuntu commissioning

![Ubuntu Privilege, Network, Credential and Tenant Isolation Boundaries](../../docs/diagrams/security-boundaries.svg)

This template runs an owner-controlled, single-tenant host. The pilot installation and verified limits are recorded in [Host commissioning](commissioning.md). For multi-tenant development, use the [synthetic-only Proxmox profile](../proxmox/README.md). Operator-confidential multi-tenancy requires the separate [managed tenant architecture](../../docs/multi-tenant.md).

These files describe the deployment template; the commissioning record distinguishes checks performed on the actual server from outstanding work. No paid infrastructure is created by these scripts.

For a separately commissioned second service instance with its own accounts, workspaces, runtime state, and release, follow the [second-instance commissioning runbook](instances.md).

### Related Ubuntu runbooks

- **Isolation & proxies:** [provider ceilings](ceilings.md) · [agent egress proxy & nftables](egress.md) · [GitHub App refresher](github-app.md) · [GitHub credential proxy](github-proxy.md)
- **Evaluation accounts:** [isolated eval trial account](eval.md) · [isolated grader account](grader.md)
- **Access, backups & instances:** [public phone relay](public-relay.md) · [encrypted backups](backups.md) · [secondary instances & boundary timer](instances.md)

## Prepare the host

1. Select and approve the actual server, region, final price, backup destination, and recovery policy. For this workload, consult the [server comparison](../../docs/hosting.md) when choosing new hardware.
2. Install Ubuntu 24.04 LTS. Establish and verify encrypted storage mounted at `/srv/infinite-data`. On bare metal, arrange LUKS unlock and keep recovery material off-host. Verify encryption independently; a mount point alone does not prove it. Use encrypted swap or disable swap. Do not format a disk containing existing data as part of application installation.
3. Install Node.js 22.14+ from a verified upstream package, npm, build-essential, Python 3, Git, sudo, acl, Bubblewrap, and Tailscale. Confirm the actual Node path and update `ExecStart` if it differs from `/usr/local/bin/node`.
4. Enroll Tailscale through the owner's account, approve only the owner's devices, and configure narrow SSH/HTTPS access. Keep provider-console recovery available before closing public SSH. Deny public inbound API access. Port 4780 stays bound to loopback.

## Separate identities and directories

Create a control user `infinite-host` with home `/srv/infinite-data/control-home` and an agent user `infinite-agent` with home `/srv/infinite-data/agent-home`. These are distinct Unix accounts. Preserve the existing administrator login; never run the API as an account with administrator or LXD privileges. The `infinite-workspace` group grants both accounts access to approved workspaces. Do not add the agent user to Docker's group or allow sudo.

| Path | Owner | Mode / purpose |
| --- | --- | --- |
| `/opt/infinite` | root | Application code and dependencies; no agent write access |
| `/etc/infinite/config.json` | infinite-host | 0600, hashes and configured paths |
| `/srv/infinite-data/control` | infinite-host | 0700, encrypted records |
| `/srv/infinite-data/agent-home` | infinite-agent | 0700, provider auth and native history on encrypted storage |
| `/srv/infinite-data/workspaces` | infinite-host:infinite-workspace | 2750, host controls workspace creation and removal |
| `/srv/infinite-data/workspaces/hybrid` | infinite-host:infinite-workspace | 2750 with default ACL, host controls session directories |
| `/srv/infinite-data/workspaces/PROJECT` | infinite-host:infinite-workspace | 2770 with default ACL, a configured project; workspace sync replaces it on each apply |
| `/run/infinite` | infinite-host | 0700, worker sockets |
| `/run/infinite-key` | infinite-host | 0700, runtime key directory |
| `/run/infinite-key/vault.key` | infinite-host | 0600, 32 raw random bytes restored from owner-held recovery material |

After creating both accounts, provision workspace access as an administrator:

```sh
sudo groupadd --system --force infinite-workspace
sudo usermod --append --groups infinite-workspace infinite-host
sudo usermod --append --groups infinite-workspace infinite-agent
sudo install -d -o infinite-host -g infinite-workspace -m 2750 \
  /srv/infinite-data/workspaces /srv/infinite-data/workspaces/hybrid
sudo setfacl -m d:u::rwx,d:g::rwx,d:m::rwx,d:o::--- \
  /srv/infinite-data/workspaces/hybrid
sudo setfacl -d -m g::rwx,m::rwx /srv/infinite-data/workspaces
sudo install -d -o infinite-host -g infinite-workspace -m 2770 \
  /srv/infinite-data/workspaces/project-a
sudo setfacl -d -m g::rwx,m::rwx /srv/infinite-data/workspaces/project-a
```

Repeat the last two commands for each configured project directory. Workspace sync applies a laptop generation by building the new tree in a private stage beside the project directory and renaming it into place, so the applied tree inherits the default ACL of `/srv/infinite-data/workspaces`, not of the directory it replaces. The default ACL on that parent adds no access to the parent itself; the agent still cannot create or rename entries in it. Because the parent is setgid, the host materializes synced trees for the shared group: directories 2770, files group read/write, executables group executable. `sync.sharedGroup: true` in the config forces the same modes when the parent is not setgid. Keep `.infinite/` inside a project owned by `infinite-host` or group-writable: Linux moves a directory to a new parent only when the mover can write the directory itself, and each apply carries `.infinite/` into the new tree.

Allow both accounts to traverse the encrypted mount's parent directories, without granting the agent write access to those directories. The agent must not be able to rename or replace the workspace root. Keep control state, provider homes, runtime sockets, and keys private. Do not apply workspace ownership or ACLs recursively to `/srv/infinite-data`. End existing sessions and restart the service after changing group membership; surviving workers retain their old supplementary groups.

Setgid directories preserve the workspace group. The default ACL preserves group access for ordinary new files even though the service and provider wrappers use `umask 077`. Programs that explicitly create mode 0600 files or remove group access can still make recovery fail; the host must report that failure. See [Linux default ACL inheritance](https://man7.org/linux/man-pages/man5/acl.5.html#OBJECT_CREATION_AND_DEFAULT_ACLs).

Session directories and preparation roots remain mode 2700 while files are prepared. At cloud selection, only the selected preparation root becomes 2770 and its session directory becomes 2750. Interior execution directories use 2770 and files grant the workspace group read/write access, plus execute access for executable files. Other prepared generations remain inaccessible to the agent.

Git also requires an ownership exception because materialized repositories belong to the host account. As an administrator, add a protected global setting for the agent account, scoped to the workspace directory:

```sh
sudo -H -u infinite-agent git config --global --add safe.directory \
  '/srv/infinite-data/workspaces/*'
```

Keep the trailing wildcard quoted. This trusts repositories beneath that directory, which covers synced project directories and hybrid trees; do not replace it with an unrestricted `*`. Use Git 2.46 or newer: older Ubuntu Git packages can reject repositories despite this scoped setting. The [Git installation guide](https://git-scm.com/install/linux) lists the upstream Ubuntu package source. Verify access with the account-specific checks below. See [Git safe.directory](https://git-scm.com/docs/git-config/2.46.0#Documentation/git-config.txt-safedirectory).

This group is a single-tenant trust boundary. Agent processes sharing the account and group can access other active workspaces in that group. Separate directories prevent accidental concurrent edits; they do not isolate active projects from one another.

Install provider tools as an unprivileged build user into a staging prefix, then install that prefix at `/opt/infinite-agents/v1`, owned by `infinite-agent` so the agent can replace its own CLIs. Install `agent-wrapper.sh` under `/usr/local/libexec/infinite/` as `claude`, `codex`, `codex-app-server`, `grok`, `opencode`, `agy`, and optionally `demo`. The prepared Codex backend is built and installed below. The wrappers set encrypted home/cache/temp paths and `SHELL=/bin/bash` for provider tool commands; the service account's login shell can remain disabled. The Codex wrapper sets `npm_config_prefix` to that install so `npm install -g` updates the binary it launches. Use a new version directory when an upgrade must leave existing sessions on the old binaries. Install `transcript-drain.sh` as `/usr/local/libexec/infinite/transcript-drain`, owned `root:root`, mode `0755`, beside the provider wrappers; it runs the final transcript drain after a sudo session exits. Without it, sudo sessions report `finalDrain: "skipped"`. Install `process-census.sh` as `/usr/local/libexec/infinite/process-census`, owned `root:root`, mode `0755`, beside it; the sudoers rule permits it, and the host uses it to look for processes left by an earlier API process. Without it, that check reports that it could not finish. When Sprite members use Antigravity, install `agy-access-token.sh` as `/usr/local/libexec/infinite/agy-access-token`, owned `root:root`, mode `0755`; the sudoers rule permits it, and the host runs it to keep the Sprites connectors' Antigravity access token current ([Sprite subscriptions](../../docs/sprites-subscriptions.md)). When using repository briefings or repository graphs, also install `jevcode-wrapper.sh` as `/usr/local/libexec/infinite/jevcode` and `repository-graph-wrapper.py` as `/usr/local/libexec/infinite/repository-graph` (`root:root`, `0755`); `infinite.sudoers` permits both under `infinite-agent`.

Authenticate each provider as `infinite-agent` on the server. Do not forward a laptop-only credential and expect it to survive the laptop going offline. Keep project credentials narrow and verify the installed CLI version and default permission mode.

Install the current production `agy` wrapper before enabling Antigravity as a Mission coordinator. The host installs the report tool and its read-only guard as a workspace plugin. Mission startup checks the provider account for inherited settings, hooks, plugins, MCP servers, and project overrides. Use a dedicated provider account if ordinary sessions need those customizations. For ordinary Antigravity team runs, configure the provider to permit the assigned report and entry helper commands in print mode.

For standalone Antigravity sessions, merge this entry into the provider account's global Antigravity `hooks.json` (under its Gemini `config` directory). Use the host installation's own relay path on each instance. The relay binds the conversation ID for native resume and reads transcript messages as the agent account. In `agy 1.5.22`, standalone transcripts omit token counts, so standalone token usage is unmeasured. Managed team launches receive counts in the `stream-json` output.

```json
{
  "infinite-transcript": {
    "SessionStart": [{"type": "command", "command": "node /opt/infinite/packages/host/dist/hook-relay.js antigravity"}],
    "PreInvocation": [{"type": "command", "command": "node /opt/infinite/packages/host/dist/hook-relay.js antigravity"}],
    "Stop": [{"type": "command", "command": "node /opt/infinite/packages/host/dist/hook-relay.js antigravity"}]
  }
}
```

On Ubuntu 24.04, check Bubblewrap's namespace support before a Codex tool run. Install `bubblewrap`, `apparmor-profiles`, and `apparmor-utils`. If no loaded profile already attaches to `/usr/bin/bwrap`, install the distribution's `/usr/share/apparmor/extra-profiles/bwrap-userns-restrict` as `/etc/apparmor.d/bwrap-userns-restrict` and load it with `apparmor_parser -r`. Avoid duplicate profiles for that executable. Check a harmless sandbox command as the agent account from an accessible workspace, then verify a real Codex file edit through Infinite. Keep `kernel.apparmor_restrict_unprivileged_userns=1` and Codex sandboxing enabled. [OpenAI Linux sandbox prerequisites](https://learn.chatgpt.com/docs/sandboxing?sandbox-os=ubuntu-debian).

Install `deploy/ubuntu/infinite.sudoers` as `/etc/sudoers.d/infinite` after checking it with `visudo -cf`. Its `env_keep` lines pass the per-session hook listener address and token through to the agent account; without them Claude Code and Codex hooks, and the chat transcript they carry, never reach the worker, and sessions fall back to screen heuristics. `INFINITE_TRUSTED_WORKSPACE` lets the Claude wrapper record folder trust for team members when `teams.trustWorkspaces` is on. `INFINITE_MISSION_ASSIGNMENT` carries the owner-authorized mission assignment through sudo to its worker. `INFINITE_GITHUB_GRANT` and `INFINITE_GITHUB_PROXY` carry a session's GitHub grant when the [GitHub credential proxy](github-proxy.md) is configured. Existing sessions keep their old environment; end and recreate them after installing the file.

The proxy variables in that file serve the optional [agent egress proxy](egress.md), which routes sessions through a loopback proxy that records each destination by project and can refuse unlisted hosts. It stays off until its runbook is followed.

## Provider ceilings

The owner installs root-owned provider ceilings with `deploy/ubuntu/install-ceilings.sh`. They limit what Claude Code and Codex may do on their own, and the agent account cannot change them. Read [provider ceilings](ceilings.md) before installing, and run `install-ceilings.sh --check` and `infinite doctor` after.

## Session environment files

For member launches the provider wrappers load owner-managed files from `/usr/local/libexec/infinite`: sorted `secrets/*.env` files first, then `android.env`, then `projects/PROJECT_ID.env` for a safe project ID. Later values override earlier values. The host sets `INFINITE_PROJECT_ID` from the session's project; the wrapper uses it only to select that project's file. Create `secrets/` and `projects/` as `root:infinite-agent` mode `0750`, and keep files `root:infinite-agent` mode `0640` so the agent can read them without changing them.

Each non-comment line is `KEY=value`. Values are literal text after the first `=`: the loader does not expand variables, process quotes, or evaluate shell syntax. `PATH_APPEND` appends its value to the wrapper's `PATH`. The loader skips unreadable files silently and skips non-regular files, files not owned by root or the agent, and world-writable files with a one-line warning. It never accepts `PATH`, `HOME`, `SHELL`, `TMPDIR`, `LD_*`, `XDG_*`, `INFINITE_*`, `SUDO_*`, wrapper-owned variables, `OPENCODE_SERVER_*`, `OPENCODE_CONFIG_CONTENT`, any key starting with `_`, any variable the host already set in the session (files are additive), or shell-interpreted names (`IFS`, `OPTIND`, `PS1`..`PS4`, `PWD`, `ENV`, `BASH_ENV`, `CDPATH`, locale variables) from files; a trailing carriage return is stripped. Any assignment a shell would reject (readonly or arithmetic names) is probed in a subshell first and skipped with a warning, so no file line can abort a launch. The installer never executes or parses a wrapper to decide where the hook goes: it patches a wrapper only when its first lines, through `export SHELL=/bin/bash`, are byte-identical to the shipped `deploy/ubuntu/agent-wrapper.sh` (`deploy/ubuntu/agent-anchor.sh`), and inserts the hook right after that known straight-line prefix. Drift after the anchor is allowed; a wrapper that differs before the anchor is refused with a message to reconcile it by hand. The patched copy is re-verified the same way before it replaces the original, and owner, group and mode are preserved.

The loader rejects runtime startup and code-loading settings in all three file locations, including root-owned files. The following names are denied.

- Node and OpenCode — `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_*`, `OPENCODE_BIN_PATH`.
- Python, Ruby and Perl — `PYTHONSTARTUP`, `PYTHONPATH`, `PYTHONHOME`, `PYTHONUSERBASE`, `PYTHONBREAKPOINT`, `RUBYOPT`, `RUBYLIB`, `PERL5OPT`, `PERL5LIB`, `PERLLIB`, `PERL5DB`.
- Java and .NET — `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`, `DOTNET_STARTUP_HOOKS`, `DOTNET_ADDITIONAL_DEPS`, `CORECLR_PROFILER*`, `COR_PROFILER*`.
- Toolchains and native libraries — `GOFLAGS`, `RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER`, `OPENSSL_CONF`, `OPENSSL_ENGINES`, `OPENSSL_MODULES`, `LD_*`, `DYLD_*`.
- Git — `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_PROXY_COMMAND`, `GIT_EXTERNAL_DIFF`, `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`, `GIT_CONFIG`, `GIT_CONFIG_*`.

After updating the release checkout, run `sudo sh deploy/ubuntu/install-agent-env.sh`. It installs the loader and patches member wrappers offline. It replaces the previous loader hook, keeps a timestamped backup, and leaves a current hook in place on subsequent runs. Reviewer turns skip the loader entirely. Reinstall the complete shipped wrappers and sudoers policy to enable them. [Permission reviewer CLIs](#permission-reviewer-clis)

The shipped `infinite.sudoers` keeps `INFINITE_PROJECT_ID` in `env_keep`. After you install it, validate the policy with `visudo -cf` and restart the host service for new sessions to receive the ID. Existing sessions retain their original environment until recreated.

## Configure Infinite

Build a release from this checkout using `npm ci --workspace @infinite/host --include-workspace-root` and `npm run build`. Build as an unprivileged build user, then install the resulting tree under `/opt/infinite` with root-owned files. Keep the pinned lockfile. Mobile dependencies are unnecessary on the execution server.

For an immutable, versioned install placed directly below a directory that
holds releases, mark each release directory after copying the build and before
switching the service to it. The marker is a regular file named
`.infinite-release.json`; it tells the permission agent to protect the shared
release root. Do not put it in a source checkout or in the directory holding
releases. A release placed directly below `/` keeps only its own directory
protected. If the release already has the file, keep it. Otherwise create it,
with `RELEASE_DIR` set to the absolute path of the release being installed:

```sh
marker="$RELEASE_DIR/.infinite-release.json"
[ -e "$marker" ] || [ -L "$marker" ] || (set -C; printf '{}\n' >"$marker")
```

`set -C` makes the redirect refuse a file that appears between the check and
the write.

Prepare the Codex backend on the target operating system as the unprivileged build user. The build pins stock Codex `0.162.0` (`scripts/build-codex-handoff.mjs`) independently of newer stock Codex CLIs used for ordinary interactive sessions, and requires rustup with Rust 1.95.0 installed, plus tar, patch, pkg-config, libssl-dev, libcap-dev, and `codex` on the build user's `PATH`. From the checkout, run:

```sh
npm run prepare:codex
```

Preparation builds the pinned alternate app-server and fetches its matching `codex-code-mode-host` companion from the official npm distribution, then qualifies the complete bundle before publishing it under `.local/codex-handoff/bin/`. Qualification uses real Codex executors with a fixture model to check direct and code-mode tools, environment changes within and between turns, and refusal before command dispatch. It does not use model credentials or replace stock Codex. Keep stock Codex installed for the native interface and execution server.

After preparation succeeds, install the backend and its wrapper as an administrator:

```sh
sudo install -d -o root -g root -m 0755 \
  /opt/infinite-agents/v1/bin /usr/local/libexec/infinite
sudo install -o root -g root -m 0755 \
  .local/codex-handoff/bin/codex-code-mode-host \
  /opt/infinite-agents/v1/bin/codex-code-mode-host
sudo install -o root -g root -m 0755 \
  .local/codex-handoff/bin/codex-app-server \
  /opt/infinite-agents/v1/bin/codex-app-server
sudo install -o root -g root -m 0755 deploy/ubuntu/agent-wrapper.sh \
  /usr/local/libexec/infinite/codex-app-server
```

OpenCode 2 needs both the isolation in the same wrapper and the host-wide managed policy in `/etc/opencode/opencode.json` (`/usr/bin/python3` must also be present so the host can verify `/etc/opencode` has no extended access ACLs). Install `agent-wrapper.sh` as the `opencode` launcher, create the empty configuration directory it points at, and install `deploy/ubuntu/opencode.json` as the sole file in `/etc/opencode`; the wrapper activates only for launches that carry `--standalone`, and OpenCode 1 launches are unchanged.

```sh
sudo install -o root -g root -m 0755 deploy/ubuntu/agent-wrapper.sh \
  /usr/local/libexec/infinite/opencode
sudo install -d -o root -g root -m 0555 /usr/local/libexec/infinite/opencode-config
sudo install -d -o root -g root -m 0755 /etc/opencode
sudo install -o root -g root -m 0644 deploy/ubuntu/opencode.json /etc/opencode/opencode.json
```

Keep `/etc/opencode` free of symlinks, extra files, and extended access ACLs. Until the wrapper, empty configuration directory, and `/etc/opencode/opencode.json` are all in place, the host refuses OpenCode 2 members and reviewer turns before `opencode debug config --standalone` runs.

### Permission reviewer CLIs

On a host that launches members through sudo, configure `permissionAgent.isolation` to run Claude Code and OpenCode reviews under a dedicated Unix account. This keeps the reviewer's provider login and process streams separate from team members. Without this block, sudo reviews still use the member account and its writable home.

Create `infinite-reviewer` with no login shell and its own `0700` home. Keep it out of the agent and workspace groups. Give it traversal access through the parent directories of its home and the turn directory. The host owns the `0710` work root. Assign it to the reviewer's private group. Only root or the host may own its ancestors. Neither the work root nor any ancestor may be a symlink or allow group or other writes. Leave the host's private `TMPDIR` unchanged.

```sh
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin \
  --home-dir /srv/infinite-data/reviewer-home infinite-reviewer
sudo install -d -o infinite-reviewer -g infinite-reviewer -m 0700 /srv/infinite-data/reviewer-home
sudo install -d -o infinite-host -g infinite-reviewer -m 0710 /srv/infinite-data/reviewer-turns
sudo install -d -o root -g root -m 0755 /usr/local/libexec/infinite/reviewer
for provider in claude opencode; do
  sudo install -o root -g root -m 0755 deploy/ubuntu/reviewer-wrapper.sh "/usr/local/libexec/infinite/reviewer/$provider"
done
```

All instances use the administrator-installed CLI tree under `/opt/infinite-reviewer/v1/bin`. OpenCode's version probe, configuration check, tool check and final run use the same launcher. OpenCode 2 also requires the managed policy described above and the empty `opencode-config` directory in each reviewer release.

Build the approved provider versions as the unprivileged build user in a fresh staging directory.

```sh
STAGING=$(mktemp -d)
npm install -g --prefix "$STAGING" "@anthropic-ai/claude-code@${CLAUDE_VERSION:?}" "opencode-ai@${OPENCODE_VERSION:?}"
```

Publish the entire prefix, including the packages that the executable links resolve into. Keep provider releases under `/usr/local/lib/infinite-reviewer` so they survive application upgrades. Use a staging directory under the administrator's control during the copy.

```sh
set -e
reviewer_store=/usr/local/lib/infinite-reviewer
sudo install -d -o root -g root -m 0755 "$reviewer_store"
release=$(sudo mktemp -d "$reviewer_store/release.XXXXXXXX")
sudo cp -RP "${STAGING:?}/." "$release/"
sudo chown -hR root:root "$release"
sudo chmod -R a+rX,go-w "$release"
sudo install -d -o root -g root -m 0555 "$release/opencode-config"
sudo ln -s "$release" "$release.next"
sudo mv -Tf "$release.next" "$reviewer_store/v1"

runtime_root=/opt/infinite-reviewer
if [ ! -e "$runtime_root" ] && [ ! -L "$runtime_root" ]; then
  sudo ln -sT "$reviewer_store" "$runtime_root"
fi
if [ "$(readlink -f "$runtime_root")" != "$reviewer_store" ] && [ "$(readlink "$runtime_root/v1")" != "$reviewer_store/v1" ]; then
  sudo ln -sT "$reviewer_store/v1" "$runtime_root/v1"
fi

for provider in claude opencode; do
  sudo install -o root -g root -m 0755 deploy/ubuntu/agent-wrapper.sh "/usr/local/libexec/infinite/$provider"
done
sudo visudo -cf deploy/ubuntu/infinite.sudoers &&
  sudo install -o root -g root -m 0440 deploy/ubuntu/infinite.sudoers /etc/sudoers.d/infinite
```

As an administrator, run each provider's login command with `sudo -H -u infinite-reviewer` and its executable under `/opt/infinite-reviewer/v1/bin`. Keep the login in the reviewer's home. The wrapper reads no environment files and creates a private temporary directory there.

Merge this block into the host configuration before restarting the service. Keep the existing reviewer profiles. Each provider you use for isolated reviews needs a sudo member profile.

```json
{
  "permissionAgent": {
    "isolation": {
      "user": "infinite-reviewer",
      "launcherDir": "/usr/local/libexec/infinite/reviewer",
      "workRoot": "/srv/infinite-data/reviewer-turns"
    }
  }
}
```

For a [named instance](instances.md) such as `work`, use `infinite-work-reviewer`, the launcher directory `/usr/local/libexec/infinite-work/reviewer` and separate home and turn directories under `/srv/infinite-data/instances/work`. Use the instance's host account and the reviewer name from its rendered sudoers policy. For names of 15 or 16 characters the renderer uses `inf-NAME-reviewer` to fit the 32-character limit. The name `reviewer` is reserved for the shared CLI prefix.

Grant the reviewer traversal through the instance root without adding it to the workspace group.

```sh
sudo setfacl -m u:infinite-work-reviewer:--x /srv/infinite-data/instances/work
```

Writes to either configured directory outside the session require the owner. A change to the reviewer account, either directory or the shipped reviewer wrapper requires a new [readiness replay](../../docs/cli.md#check-readiness-and-replay).

The sudoers rule uses `NOSETENV` and keeps `INFINITE_REVIEWER` in `env_keep`. Install the reviewer wrapper unchanged for every instance. When updating it, update `SHIPPED_REVIEWER_WRAPPER_SHA256` in `packages/host/src/reviewer-isolation.ts`. The member wrapper has separate default and instance fingerprints. Before each sudo turn the host checks the wrapper and CLI paths, including intermediate symlinks. A failed check returns `unsupported` and the host logs the reason. [Permission reviewer security](../../docs/security.md)

Run initialization as the control user, using the actual tailnet name and an already-created project directory:

```sh
node /opt/infinite/packages/host/dist/cli.js init \
  --config /etc/infinite/config.json \
  --state-dir /srv/infinite-data/control \
  --run-dir /run/infinite \
  --key-file /run/infinite-key/vault.key \
  --origin https://infinite.YOUR-TAILNET.ts.net \
  --project /srv/infinite-data/workspaces/project-a
```

Back up the vault key through a separate owner-controlled channel immediately. Initialization does not overwrite an existing key or configuration. Store the generated owner key on the laptop, controller key in the phone, and viewer key only where read access is intended; remove the delivery copy of plaintext device keys from the server after pairing. The host needs only their hashes. Restoring a key after server reboot is an explicit recovery step in this template.

Copy the `agents` block from `config.example.json` into the generated config, keeping real generated hashes and real project paths. The `sudo -H -u infinite-agent` boundary is essential: generated default profiles run as the control user and are suitable only for local rehearsal. Add a separate project directory for each concurrent writer. Do not blindly point ten sessions at one checkout.

The `codex` wrapper adds `--no-daemon` to every interactive launch, including `resume`: the stock CLI otherwise expects a background app-server daemon that cannot start in the agent account and exits before the UI appears. The service filesystem is read-write. The agent owns its tool prefix, so Codex's in-session update can replace that CLI. The `codex-app-server` wrapper is unaffected. Default local Codex profiles select the prepared backend automatically. This wrapped deployment selects it explicitly through `appServerCommand` and `appServerArgs`, preserving the transition to `infinite-agent`. The sudoers allowlist names the `codex-app-server` wrapper separately. Keep the backend and stock Codex launch settings together when updating the profile.

The Codex profile sets `workspaceDir` to the prepared hybrid directory and enables `sharedWorkspace`. Preparation remains host-private until cloud selection grants access to the selected execution tree. Checkpoint blobs and placement receipts stay in the private control directory. Keep `workspaceDir` outside control state and on encrypted storage.

To let clients ask for a model-written digest of a session's chat, add a `summaries` block: `{"model": "gpt-6-luna", "apiKeyFile": "/etc/infinite/openai.key"}`, with the key outside `stateDir` readable only by the control user (`0600` owned by `infinite-host`, or `0640` `root:infinite-host`; see [security](../../docs/security.md#threats-that-remain)) and, optionally, `baseUrl` for another OpenAI-compatible Responses endpoint. The host sends recorded chat messages to that service with `store: false`; leave the block out to send nothing.

To clean up dictated text, add a `dictation` block such as `{"apiKeyFile": "/etc/infinite/openai.key"}`; `model` defaults to `gpt-6-luna`, and `baseUrl` can point to another OpenAI-compatible Responses endpoint.

Validate and install `infinite.sudoers` using `visudo -cf`; then install `infinite.service`, reload systemd, and start it. Check that the API binds only to 127.0.0.1. The service does not mount the system read-only. Tool prefixes are writable by `infinite-agent`. The vault key, `/etc/infinite/config.json`, and the control directory stay owner-readable only.

Expose it privately:

```sh
tailscale serve --bg http://127.0.0.1:4780
tailscale serve status
```

Use **Serve**, not Funnel. Verify the HTTPS hostname matches `origin`. The systemd unit requires a storage mount and runtime key and deliberately does not auto-create a new key after reboot. API restart keeps workers; host reboot does not. Restart the API only when no team run is active, because a restart while the host prepares an agent or runs a check blocks that run. The unit uses RAM-backed `/tmp` and `/var/tmp`, disables core dumps, and applies initial CPU, memory, and task ceilings. The sudoers policy disables command-argument logging for `infinite-host` because those arguments can contain prompts. Validate these controls on the target OS. [Tailscale Serve reference](https://tailscale.com/docs/reference/tailscale-cli/serve).

## pnpm store and agent temporary files

Repositories with a `pnpm-lock.yaml` or a `packageManager: pnpm@…` field install with `pnpm install --frozen-lockfile`, and check with `pnpm run check`. Other repositories keep npm. The agent wrappers export `npm_config_store_dir=/srv/infinite-data/agent-home/.pnpm-store`, so every workspace installs into one store. pnpm hardlinks identical files from that store, so the store must sit on the same filesystem as the workspaces, which is the state volume here. `COREPACK_HOME` points under the agent home for the same reason.

pnpm must be a real installation on the agent `PATH`, for example `npm install -g pnpm@10` into the Node prefix the agents use. The corepack shim downloads pnpm on first use, and provider sandboxes have no network.

Age out agent temporary files with the tmpfiles rule. Entries under `/srv/infinite-data/tmp/agent` older than three days are removed.

```sh
install -m 0644 deploy/ubuntu/infinite-tmpfiles.conf /etc/tmpfiles.d/infinite.conf
systemd-tmpfiles --clean /etc/tmpfiles.d/infinite.conf
```

Wrappers installed before this change differ from the shipped `agent-wrapper.sh` before its anchor, so the installer reports them as drifted. Reinstall the wrappers by hand to pick up the store and cache exports.

## Acceptance before private work

Run each authenticated provider on a disposable worktree. From cmux, use `ssh -t HOST 'sudo -H -u infinite-host /usr/local/bin/infinite attach SESSION_ID --config /etc/infinite/config.json'`. Native access uses the administrator's SSH identity and an explicit transition to `infinite-host`; a phone needs only its API key and tailnet connection.

Check real prompts, tool approvals, output, and visible context on laptop and phone. Disconnect the laptop's network while an approved operation runs. Confirm progress from the phone, reconnect the laptop, and verify the session ID and native PID are unchanged. Repeat through an API restart. Confirm rejection from an unpaired device and a network outside the tailnet.

Use arrow-key controls and Enter to select native permission-menu options. The prompt composer sends pasted text; a pasted option number may be ignored by the provider while Enter accepts its current default. Inspect the selected scope before confirming, and verify the provider's permission mode afterward.

From an agent-run shell, verify that the control directory, vault key, device key delivery file, and worker sockets are unreadable. Confirm native history, workspace, and temporary project data actually reside on the encrypted filesystem. Test an off-host backup restore with separately held keys. Track completed versus remaining server checks in [commissioning.md](commissioning.md).

For hybrid Codex, verify both account memberships and the default ACL with `id infinite-host`, `id infinite-agent`, and `getfacl /srv/infinite-data/workspaces/hybrid`. In a disposable handoff workspace, confirm the agent can edit a host-materialized file and create a new file under `umask 077`; confirm the host can read both through their absolute paths. Then perform a completed tool operation, wait for a verified checkpoint, disconnect the laptop, and verify a cloud edit and the recovered copy after reconnect. Keep this result separate from a cloud-only session continuity check. Do not claim hybrid acceptance from configuration validation alone.

After handoff, set `HYBRID_REPOSITORY` to the absolute repository path in the selected cloud execution tree, then run:

```sh
sudo -H -u infinite-agent test ! -w /srv/infinite-data/workspaces
sudo -H -u infinite-agent test ! -w /srv/infinite-data/workspaces/hybrid
sudo -H -u infinite-agent git config --global --get-all safe.directory
sudo -H -u infinite-agent git -C "$HYBRID_REPOSITORY" status --short
sudo -H -u infinite-agent git -C "$HYBRID_REPOSITORY" diff --stat
```

Confirm the agent cannot traverse a session's preparation tree before handoff and cannot rename its session directory afterward. The Git commands must succeed through the agent identity without disabling ownership checks globally.

For workspace sync, apply a disposable checkout to a disposable project with `infinite sync`. Set `PROJECT` to that project directory and `FILE` to a file the host materialized there, then run:

```sh
getfacl --omit-header /srv/infinite-data/workspaces "$PROJECT"
sudo -H -u infinite-agent sh -c 'umask 077 && echo check >> "$1/$2" && echo new > "$1/agent-created.txt"' sh "$PROJECT" "$FILE"
sudo -H -u infinite-agent git -C "$PROJECT" status --short
sudo -H -u infinite-host test -r "$PROJECT/agent-created.txt"
```

The agent must edit the host's file, create a new one under `umask 077`, and run `git status`; the host must read the new file. These edits make the next laptop change report `cloud-changed`. Reset the disposable project with `infinite sync --apply --force` and confirm the apply succeeds, which shows the host can remove agent-created files.

Do not enable automatic destructive tool approval to make the acceptance test pass. Configure only the permissions the owner's workload actually needs. Server hardening, per-project isolation, spend limits, alerts, and provider quota handling remain deployment responsibilities.

## Laptop client and backups

Use the [laptop CLI](../../docs/cli.md) to launch native providers, list sessions, reattach, and monitor through private HTTPS. The server keeps the existing owner/controller/viewer roles; raw native input requires an owner bearer credential.

The [backup procedure](backups.md) uses an owner-held age identity, a bounded process freeze, a staging copy on encrypted storage, and authenticated restore verification. The daily timer creates local encrypted snapshots; independent cloud upload requires a separately configured storage destination.
