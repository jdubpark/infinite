# Confidentiality boundary

![Ubuntu Privilege, Network, Credential and Tenant Isolation Boundaries](diagrams/security-boundaries.svg)

Managed multi-tenant operation requires confidentiality from the service operator. The current implementation does not provide it. The [managed tenant contract](multi-tenant.md) defines the required confidential execution, attestation, client, keys, and recovery design. The development host lacks confidential VM support; it currently runs the owner's single-tenant pilot and cannot host operator-confidential tenants. The [commissioning record](../deploy/ubuntu/commissioning.md) identifies the deployed controls and remaining checks.

An unattended agent's execution environment must read the files, credentials, and model context it uses. On an ordinary VM, the host administrator can potentially access that environment. Disk encryption, a VPN, containers, and application encryption do not solve that boundary. A properly attested confidential runtime can move trust away from the host operator, but still trusts the measured guest software, hardware/attestation chain, and user device. It does not protect plaintext from a compromised agent or guest software already authorized to read it.

## Implemented protection

The optional [MCP request connector](mcp.md) uses a dedicated bearer credential
and explicit project allowlist on a separate loopback listener. Expose only its
`/mcp` path through a dedicated HTTPS proxy. It grants no paired-device or owner
API access, checks request ownership and current scope, and retains connector
provenance in mission instructions and answers. A Grok Bot name does not isolate
an account-wide App connection. Provider permission approvals remain outside
the connector tools.

Goal and team requirements, decisions, reports, outcomes, and receipts use the
encrypted state and journal. A Goal records approved paths, execution limits,
and requested model profiles. The host validates task ownership and integrated
changes against that scope. Public lifecycle and steering requests for a
goal-owned Team must go through its Goal; decision answers require its current
active cycle, and `POST /api/teams/:id/cancel` is also admitted for a stopped
goal's leftover `blocked` or `paused` run once no queued control, pending
extension, or deadline-extendable cycle remains (routed through
`GoalService.cancelReleasedRun` under the `goalId -> teamId` lock order).
Outcomes require an explicit owner/controller assessment after
work stops. These controls do not establish product success or contain every
possible provider tool effect.

Each member report is bound to its run, member, and revision and is acknowledged
after durable recording. Separate Git copies isolate edits without sandboxing
providers. Git, setup, and check commands must run under the intended agent
identity. Git commands that the host runs in team copies ignore replace refs (`GIT_NO_REPLACE_OBJECTS=1`), so a ref that a member plants in a team copy cannot change what a read returns. Workspace files remain plaintext runtime data. Provider permissions
remain with the owner unless an explicit repository policy delegates bounded
one-shot requests to the strong coordinator. Guarded delivery checks the current
assignment, workspace, prompt, policy, expiry and human input control. Workspace
trust and persistent allow rules remain outside delegation. An owner who sets
`teams.trustWorkspaces` trusts every team root: members then start trusted in
their own folders. Claude team launches load no project or local settings file
(`--setting-sources user`), so hooks, allow rules and MCP servers that an
earlier member committed to `.claude/settings.json` or `.mcp.json` never apply
to a later member. A trusted Codex member does not start while its folder, or
any folder above it up to the Git root, holds a `.codex` entry, so Codex
settings, hooks and MCP servers that an earlier member committed do not reach
it. That check runs just before the launch, so a file written in the moment
between the check and Codex's start is not caught. Both checks cover what the
repository carries, not the agent account's own provider configuration, which
any agent-account process can edit. Headless OpenCode
rejects unmet permissions instead of providing an interactive approval flow. Profile `dataUse` labels disclose
configured contributor use without changing provider terms or retention. See
[Goals and agent teams](teams.md) for scope, routing, limits, and recovery.

### Read-only scouts

Only Claude and Codex scouts with host-enforced read-only launch settings
may share a checkout on the host. Within a run, scouts at the same commit
share `read-bases/<commit>`. The host clones that checkout under a temporary
name, renames it into place, and records the directory's device and inode.
It reuses only a directory with that identity, and only after it checks the
commit and working tree. The identity is needed because Git reports a
planted copy as clean when its edited files are marked `--skip-worktree` or
its `core.worktree` names another checkout. If the checkout is dirty or its
identity differs, the host leaves it as it is and gives the new scout an
isolated copy. The host keeps the identity in memory. After a restart it
trusts no earlier shared checkout: launched scouts keep theirs. A scout that
it launches later at that commit gets an isolated copy, also when the scout
was queued before the restart or replaces a stalled one. The agent account
owns the shared checkout, so the identity does not reveal a process of that
account that edits the checkout in place.
Each scout in a shared checkout reads its assignment from
`.git/infinite-team-context-<memberId>.json`. Separate filenames prevent
concurrent launches from overwriting each other's context. Sprite scouts and
scouts on other providers use isolated read-only copies.

When a member changes files in a read-only checkout, the failure reason names up
to eight of them, and a recovery manager can read that reason. The host checks
each full path with the credential scan before it shortens the name. A path that
the scan refuses appears as "a file with a withheld name". The message about a
frozen path follows the same rule.

The host restricts Claude's tools as described under [Claude Code Mode](#claude-code-mode).
For Codex scouts, it replaces sandbox and approval options with
`--sandbox read-only -c approval_policy="never"` (supported by both interactive
`codex` and `codex exec`). Codex cannot prompt to run outside that sandbox. The
host rejects `--full-auto`, `--approve-for-me`, `--not-so-yolo`, `default_permissions`
overrides, full-access sandboxes and flags that bypass approvals or sandboxing.

Antigravity scouts run with `--print` and no interactive reviewer. The host
disables slash commands and access outside the workspace. It denies
`write_file(*)`, `unsandboxed(*)`, `read_url(*)` and `execute_url(*)`.
It leaves the provider's read and command policies in place because scouts
use a command to submit `team-report`. A blanket `command(*)` denial would
block that report. The host grants no command approvals.

### Claude Code Mode

Claude Code's experimental Code Mode lets the model call several tools from
one program. The top-level `codeMode.claude` setting controls which new
sessions ask for it. Run `infinite code-mode --config FILE` on the host to
inspect the setting. Run `infinite code-mode claude scouts --config FILE` to
select scouts, then restart the host.

| Level | New Claude sessions that request Code Mode |
| --- | --- |
| `off` | None. This is the default when the key is absent. |
| `scouts` | Only read-only team scouts on the host or a Sprite. |
| `headless` | Those scouts and headless sessions the permission channel serves. |
| `all` | The same headless sessions plus interactive owner and team sessions. |

The host records its request. It cannot confirm that Claude Code enabled the
feature. A restricted profile, an older model or a custom API endpoint can
leave Code Mode unavailable.

The host starts Claude scouts with `--print --permission-mode dontAsk`.
Claude denies unapproved calls without prompting. The host limits built-in
tools to `Read`, `Glob` and `Grep` and adds `REPL` only when it requests Code
Mode. The scout can submit a team report and, when the assignment enables
entry tools, post, list and read team entries. The host disables slash
commands and supplies only the team MCP configuration. It grants no shell
or file editing tools.

These pinned scouts run without a permission channel. The host puts the Code
Mode request in the `env` field of `--settings` on both the host and Sprites.
The local worker also sets `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` in the
process environment. Other headless launches need a permission channel to
request Code Mode. In a served session each call inside a program raises its
own permission hooks.

Permission and mission coordinators, permission reviewers, eval sessions,
other providers and launches outside the host worker never request Code Mode.
The host identifies headless sessions from the arguments it passes. A wrapper
that adds `--print` itself or an unrecognized `sudo` profile can look
interactive to the host. At `all` that launch can request Code Mode without a
permission channel.

A Claude team member whose launch asks for Code Mode reads one more paragraph
at the end of its prompt: a working rule for programs. It says to filter and
count inside the program and to print only what the next decision needs. It
says that each call a program makes passes the same permission checks, that a
rejected call is final inside a program too, and that the final report is
submitted on its own. A member that starts without Code Mode reads its prompt
unchanged. The host adds the rule at the launch and does not store it in the
member's prompt or in the session's recorded first prompt.

The mode is part of a member's configuration identity. The prompt version of a
Claude member that started in Code Mode covers the rule, so outcome evidence of
the two modes stays apart, and identities recorded before the mode existed stay
the same. Implementer routing treats `scouts` as off. For the wider levels,
routing assumes the permission channel will admit a headless profile it can
serve. If admission fails, the member starts without Code Mode and routing
counts that member's outcomes as earlier evidence.

A session records whether the host asked for Code Mode. Resuming the same
conversation asks again when the record says so, whatever the setting says by
then, and does not ask when the record says no or the session is older than
this setting. The record is not part of any API response.

Claude Code resumes a Code Mode conversation only with Code Mode on. An owner
resume has no permission channel, so through a headless profile it cannot ask
for Code Mode. The host refuses that resume with a reason and starts nothing. It
goes by its record: it refuses when the record says the host asked, also where
an incompatible profile kept Code Mode from starting. A conversation whose
record says no, or that has no record, resumes as before.

Before setting `all`:

- Claude Code asks for a confirmation once per operating-system account. The
  host does not answer it, and this setting does not accept it in advance.
  Accept it once in a terminal on the account that runs the agents. Until then
  every interactive launch that asks for Code Mode stops at the confirmation.
- The behaviour described here was measured against Claude Code 2.1.330. The
  host does not check the installed version.
- A Code Mode session cannot use Remote Control, Claude in Chrome, or computer
  use.
- An interactive launch carries the request twice: in the environment variable
  `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`, and in the `env` key of a `--settings`
  argument. Where the host passes its hook settings (a session started from the
  phone or desktop app, a team member), the request is part of that
  argument. Where it passes none (hooks switched off, a native launch from the
  CLI, a resume), the host adds one `--settings` argument for the request
  alone. It places that argument ahead of the
  [native arguments](cli.md#native-arguments-and-cloud-workspaces), which stay
  exact. Where agents start through `sudo`, the variable is dropped unless the
  sudoers `env_keep` list names it, and the argument passes, so no sudoers
  entry is needed. Served headless launches carry the request in their
  `--settings` argument alone.
- Claude Code honours only the last `--settings` argument of a launch. With the
  host's hooks on, that is the host's own, and a `--settings` argument in the
  launch profile is not read. Without the hook layer the host adds its argument
  only where the launch brings none, so a profile or a native launch with its
  own `--settings` asks for Code Mode through the variable alone.

On the Ubuntu host, provider wrappers can load owner-managed environment files
for host-wide credentials, Android tooling, and a selected project. Values are
exported literally and never passed through `eval`, so file contents cannot
execute shell substitutions or command syntax during loading. A deny list
protects the launcher's `PATH`, home, shell, temporary and XDG paths, sudo and
Infinite control variables, and wrapper-owned settings from file overrides,
and also rejects the loader's own underscore-prefixed namespace and names the
shell interprets on assignment (`IFS`, `OPTIND`, `PS1`..`PS4`, `PWD`, `ENV`,
`BASH_ENV`, `CDPATH`, locale variables and similar), so a file cannot redirect
project selection or abort the wrapper. A trailing carriage return is dropped.
Files are additive: a variable the host already injected into the session
(sudoers `env_keep`, such as the native token and OpenCode credentials) is
never overridden by a file, and `OPENCODE_SERVER_*` / `OPENCODE_CONFIG_CONTENT`
are denied outright.
This keeps owner-supplied build credentials from changing the execution
identity, launcher paths, or host-to-worker control channel.

For every member launch the loader rejects runtime code-loading settings from
root-owned and agent-owned files alike. These include `NODE_OPTIONS`, `NODE_PATH`,
`NODE_REPL_*`, the Python, Ruby, Perl, Java and .NET startup settings, Go and
Rust wrappers, OpenSSL configuration, Git configuration and executable overrides,
and `LD_*` and `DYLD_*`. The deployment guide lists the exact names and patterns.
[Session environment files](../deploy/ubuntu/README.md#session-environment-files)

Optional Linear tracking sends configured goal and feature details to Linear.
Its API credential stays in a private host file outside runtime and project
roots and is never passed into agent environments. Clients receive issue
snapshots and links.
Those snapshots are visible to the paired tenant roles and belong to the same
private record boundary as goal requirements. Unavailable, closed, or changed
issues block new work. Linear workflow state does not establish local execution
completion, merge, deployment, or product achievement.

Application records are encrypted with AES-256-GCM. Each record has a fresh 96-bit random nonce and authenticated data containing the format version, session ID, and sequence number. This detects content modification and substitution between records or sessions.

For rollback detection across authority state, the host maintains an append-only `audit_chain` table in `evidence/evidence.sqlite3` with length-prefixed TLV SHA-256 commitments and produces Ed25519-signed checkpoints binding the chain head to the digests of `halt.sealed` and `halt-epochs.sealed`. Paired witnesses (phone and CLI; native macOS desktop witness support is tracked as a follow-up) and an optional external anchor store the newest verified checkpoint and alarm on rollback, fork, or unsigned authority changes. The guarantee is bounded to the newest checkpoint a witness or anchor persisted: entries written after that checkpoint and lost in a rollback stay undetected, and an attacker who holds `vault.key` and controls the running host can sign new extensions from that point on.

The 256-bit key is a separate 0600 file outside the data directory, loaded into the API and worker memory. Encrypting a backup of the state directory is useful only if the attacker does not also obtain this key. Back up the key separately through an owner-controlled channel; losing it loses the recording. The local development layout is not a protected production key management system.

Metadata and context use atomic encrypted writes. Workers fsync recording entries, serialize input, and refuse to silently continue after a detected recording error. Output events are durable when their flush returns, and every other event when its append returns. A worker flushes buffered output roughly 40 ms after it arrives, or as soon as about 256 Ki characters are buffered; a flush writes its output events in 8192-character chunks and syncs them once per journal segment. While a snapshot or resize waits for the terminal renderer, the worker queues new output and the session's end. When the renderer drains, or as soon as the queue passes about 2 MiB and the worker gives up that snapshot or resize, the worker replays the whole queue in order through the same flushes and answers state requests between them. Buffered output is not yet durable if the worker or machine dies; this is distinct from client disconnection. While a flush runs, the host can read its output events before they are synced; the same window exists between any single event's write and its sync. If a write or sync fails while the session is running, the worker enters `recording-error` and its sequence number counts only the events of journal segments that were already synced before the failure, and none of the failing segment's events, although events already written can remain readable in the journal. After a failed write or sync, the session's journal takes no more events and ends at the failure, even if the disk recovers; the worker stays in `recording-error`, refuses owner answers and headless resumes, and still saves the child's exit code in its status file when the child exits.

When the provider's terminal closes, the worker reads whatever the terminal still holds and records it before the exit, because Node can report the end of a terminal's output while the kernel still holds some of it. If the worker cannot confirm that it read everything, the exit event and the session's state carry `outputTailIncomplete: true`, and the clients say that the recording may be missing the session's last output. This happens when another process still holds the terminal open after the provider exits, so that node-pty closes it 200 ms later, or when the read stops before the terminal reports that it closed. Output written to the terminal after that is not recorded. The marker covers every terminal the session has run, so a resumed session's final exit still reports an earlier terminal's unconfirmed tail; an end that the permission channel forces while a terminal is alive leaves that terminal out, because the ended session records no later output by design. On Windows the worker does not read the terminal this way and sets no marker.

Owner context is bound to a project ID, its canonical checkout path, and its verified repository enrollment (`local` company/project epochs and GitHub source/delivery repository IDs; when Slack intake is configured, `workspace` bindings matching `organizationScope.workspaces`). Reusing an ID for another path or repository enrollment does not import its saved text, and saving context or links without a verified enrollment binding is refused (`403`). `GET /api/projects/:id/context` returns a `bindingId`, a keyed digest of the checkout path and the enrollment. A save must send it back as `expectedBindingId`. The host refuses a save without it (`400`), and refuses a save whose ID no longer matches (`409`) before it writes anything. Legacy context without a codebase binding is withheld until the owner saves context for the current project. While saved text is withheld, the host starts no new session for the project (`409`). The owner ends this state by saving new or empty text, for example in the Context tab of one of the project's sessions in the phone app, which opens an empty editor and never shows the withheld text. The host keeps the withheld text sealed until that save replaces it. A project without a workspace pin that returns to its earlier repository before the save can read its text again. A pinned project cannot. Sessions retain source project IDs, context versions, relationship purposes, and the relationship version used at creation. Two projects sharing a directory still have separate context records.

Only an owner can create a directed context relationship. It shares the source project's owner-authored text with future managed sessions in the consuming project; it does not import conversations, follow the source's links, or authorize filesystem access. When Slack intake is configured, cross-project links and reads are restricted to projects within the enrolled workspace audience (`403`). A changed source path, repository, or enrollment binding blocks retrieval (`review-required`, `409` on launch) until the relationship is reviewed. Removing a link affects future snapshots, including team members launched later; it cannot erase text already delivered to a provider or saved in a session. Native CLI launches record this snapshot but preserve their existing no-injection behavior.

Fresh native launches reject recognized conversation-selection arguments. Use Infinite's recorded-session resume operation, which retains the original project and verifies its checkout binding. This is application context routing, not an OS sandbox or a complete provider argument policy. Provider accounts retain their configured filesystem/network access, credentials, global instructions, and native interactive commands. A provider's permission to read another checkout does not grant the team permission to use its context. Separate execution identities or containers are needed for filesystem-level isolation.

The laptop CLI also saves its Ctrl+E drafts with authenticated encryption and private file permissions. The encryption key is derived from the high-entropy paired device key with HKDF, scoped to the origin, session, project, and runtime. Draft ciphertext alone does not reveal the text; someone who obtains the paired client configuration can derive its key. This is local crash recovery, not protection from a compromised laptop. No draft is uploaded before explicit insertion, and unconfirmed insertions remain blocked on recovery.

The native Mac app's local prompt composer has its own AES-GCM draft store and a
device-only Keychain key. Draft identity is authenticated with the ciphertext;
pending submission identities survive recovery and are not automatically
resubmitted. Editing the composer does not send keystrokes to the host. Explicit
terminal typing (**Type in terminal**) is a separate input mode. Neither mode supplies provider
approval decisions automatically.

The HTTP listener is loopback-only. Host and Origin checks, a paired device key on every API request, role checks, bounded request bodies, and a restrictive CSP cover the private control interface. Native release clients require HTTPS and keep their key in platform secure storage. Decrypted log export is an explicit download to the owner's device.

The experimental native Codex gateway grants owner-level provider access and requires a bearer key plus the worker's device-bound control lease. Controller and viewer roles cannot connect. Both provider listeners and the laptop relay bind only to loopback and require per-run capabilities; the local TUI receives a relay capability, not the owner's device key. The worker fences each native request after takeover and never supplies an approval response itself. Conversation pinning prevents accidental session switching; it is not a sandbox against an owner or an agent that can execute commands. The observer capability and provider state stay inside the same trusted tenant runtime.

OpenCode's native HTTP gateway has the same owner/control boundary. Every request receives a single-use worker capability; streamed reads close after control is lost. The worker fixes the cloud directory and rejects session creation, forks, deletion, lifecycle/configuration changes, and unrelated permission/question replies. Request bodies are limited to 8 MiB and buffered responses to 32 MiB. Native provider access is still a trusted owner capability, not isolation between projects or tenants. The local interface can read provider configuration returned by OpenCode; do not treat this endpoint as a restricted viewer API.

Codex `--laptop` execution additionally requires a single-tenant host, a paired owner bearer, and a separate random per-session executor capability. The worker receives only the capability hash through private bootstrap; public session records omit the secret. The detached laptop service receives credentials through private IPC and opens an outbound connection. The actual exec-server binds to loopback with its own bearer; neither the model nor the local native interface receives the owner key. Origin-bearing browser connections cannot attach. Channels and buffers are bounded. The service polls pairing/session status and stops on confirmed revocation or exit.

Codex execution environment placements persist in AES-256-GCM sealed `codex-environments.sealed` (`packages/host/src/codex-environment-store.ts`, mode `0600`, ≤2 MiB verified before atomic write), and tool dispatch runs through the loopback `CodexToolFence` WebSocket proxy (`packages/host/src/codex-environment-fence.ts`). The fence rejects Origin-bearing upgrades, requires per-endpoint random proxy bearer tokens, and blocks non-probe tool RPCs unless the executor has completed validated registration and matches a verified placement generation. During `thread/start` and `thread/resume` startup discovery, the fence admits only read-only `fs/getMetadata` and `fs/readFile` paths contained within verified workspace roots (enforcing symlink containment for local roots) while blocking writes, command execution, and root escapes. Queued pre-handshake frames carry the authorization generation and are revoked across reselections, and provider restarts restore saved threads through `thread/resume` plus `thread/read` placement confirmation in `native-codex.ts` and `worker.ts`, failing closed on drift or unreadable state.

The selected cwd and roots describe Codex's workspace, not a filesystem isolation boundary. Laptop shell tools retain the selected provider sandbox and the local account's authority. Closing the tunnel, fencing tool dispatch, or cleaning up the supervisor does not establish containment of arbitrary already-spawned tool descendants. Automatic handoff requires a verified prepared tree, a settled recorded executor boundary and qualified provider selection. An unresolved operation pauses. Publication epochs reject late local updates; they do not revoke arbitrary detached descendants or external effects. A failed connection never authorizes replay or a provider approval. Captures record stable reads over an observation span, not an atomic database or filesystem snapshot. Returning files go into a new recovery directory without overwriting the laptop copy.

Selected-root files, content-addressed blobs and materialized checkpoints are plaintext runtime data with private permissions; keep them on encrypted storage. The selected roots include ignored files and repository metadata, including any credentials stored inside that scope. Source transfer does not copy the entire home. The owner-only workspace export endpoint returns verified checkpoint data; controller/viewer keys and browser-origin requests cannot use it. A separate execution identity needs the dedicated shared data directory in the Ubuntu template, while receipts, blobs, keys and control sockets stay private.

A provider-limit observation and a usage total are records of what the host
saw. Neither carries a credential, and neither is an inference about completion
or product impact. They never substitute for a member's report. The host's only
action toward a limited member is stopping it. It never sends that member input
or answers a provider dialog, and the relaunch on a fallback is a new member.
Price tables stay in private host configuration. Budget amounts, aggregated
totals, and limit observations reach clients.

## Evidence store at rest

The evidence database follows the at-rest rule of contract C1 in the self-improving teams design. Its file is private (`0600`) in a private directory (`0700`). The host narrows a wider file mode on open, after the key check passes. Each payload is sealed with AES-256-GCM under a key that HKDF-SHA-256 derives from the vault key. The seal binds a payload to its table and row ID, so a payload copied into another row does not open.

A plain column holds only an opaque ID, an enumeration, a number, or a time. A task ID, a path, and any text from a repository or a run are encrypted. When such a value must be matched, the row stores a blind index: a keyed HMAC-SHA-256 that keeps value classes apart. Event keys are stored the same way. The host refuses an existing file that fails the encrypted key check, an empty file included, and it never falls back to plaintext. Status reasons and log lines never name a path.

Eval capture ([teams](teams.md#eval-capture)) keeps its material only in the evidence store. The capsule, both patches, and the file names are sealed there. They never reach a mirror ref, a tracked file, a log line, an error, or a member's context. Plain columns hold only IDs, states, reason codes, counts, and times, and a project is matched by a blind index. A cancelled run's deletion deletes its eval material with it. The `eval` block of a project's team configuration reaches no member, and the routine approval digest leaves it out.

Mined tasks keep their material the same way. Validation stores file lists sealed, and it stores each expected case only as a SHA-256 hash. No log line names a file, a commit, or a case. See [eval mining and validation](teams.md#eval-mining-and-validation).

## Eval grader account

The grader account runs the focused tests and the guard checks of a replay candidate. It is an account of its own. It has no provider login, no repository credential, and no read access to host state. The host reaches it only through the launcher that [the grader install](../deploy/ubuntu/grader.md) sets up. The launcher admits nine operations, and it confines each one to the grader's root.

Before each task the host probes the account. The probe requires a user id that differs from the host's, a root of mode `0700` that the grader owns, no writable directory above that root, the tools the launcher needs, no readable canary, and a closed metadata address. Any other result is a named state, and no task starts. The probe runs before each task, not during one.

### What a hostile test can reach

| Channel | What the grader can reach | Control |
|---|---|---|
| Host environment | Nothing. A child starts from an empty environment plus a fixed list of ten names. No grant, egress key, hook token, provider login, or proxy variable reaches it. | The launcher sets the environment. The host starts the launcher with `PATH` and `LANG` only. |
| Host files | Nothing that the probe lists. The probe reads the evidence database, the vault key, the state, run, and team workspace directories, each mirror of a GitHub project, and the owner's `canaries`. | A readable canary gives `exposed`. |
| Grader files, read by the host | The host opens no file under the grader's root. It reads reports only through the launcher's `read`, which admits `reports/round-1.xml` to `reports/round-6.tap` and refuses links. A report is at most 8 MiB. | The launcher's read and the host's report parser. |
| Other accounts | No signal, trace, or environment read of host or agent processes. A different user id cannot reach them. | The account's user id, checked by the probe. |
| Loopback services | Reachable. Each one needs a credential that the grader does not hold. See the table below. | The credentials. |
| Metadata address and private networks | Refused by the network rule in [the grader install](../deploy/ubuntu/grader.md#4-the-network-rule). The probe reports `network-open` while the metadata address answers. | The network rule and the probe. |
| Processes after a task | Stopped. The host runs `stop` and checks the process table after each round and each task. A process that survives blocks the job with `grader-processes-alive`. | `stop`, and the process check of the host. |
| Files after a task | Removed. Each task gets a new home and temporary directory. `clean` leaves only the job's base bundle, and the host checks its digest before each task. | `clean` and `remove`, and the digest. |
| Test results | A focused test's exit code never validates a task. Only parsed reports from the reference and base rounds can validate one, and a missing or invalid report leaves the attempt undecided. | The round rules. |

### Loopback services

Each service below runs on loopback, so the grader can open a connection to it. Each one needs the credential in the last column.

| Service | Address | Credential |
|---|---|---|
| API | `127.0.0.1:4780` | A device token |
| Hook listener | The address that each session receives in its hook variables | The hook token |
| Egress proxy | `127.0.0.1:4785` | The egress key, or the session credential that the host gives each session. See [egress](../deploy/ubuntu/egress.md). |
| GitHub credential proxy | `127.0.0.1:8417` | A host-signed grant. See [the GitHub proxy](../deploy/ubuntu/github-proxy.md). |
| Relay | `127.0.0.1:4790` | The relay registration key of the runner. Started with `--proxy-socket`, as [the public relay](../deploy/ubuntu/public-relay.md) installs it, the port refuses relay clients, and only `/health` answers without the key. |
| Egress socket | The same port as the egress proxy | The same as the egress proxy. systemd holds the port while the proxy is down. |

A second instance runs its own listeners on its own ports, with its own credentials; `deploy/ubuntu/verify-instance-boundaries.py` checks account isolation across declared roots and optional `retiredPaths` (locked-down `root`-owned `0700`/`0600` caches inaccessible to every owning and peer account). See [instances](../deploy/ubuntu/instances.md).

### What stays with the owner

These are the owner's choices. The design does not impose them.

- Memory and CPU in a round are bounded only by the time limit and by the host-load check before each task.
- `/proc` shows the grader the command lines of agent processes. The owner can mount `/proc` with `hidepid=invisible` and a `gid=` exemption for the host account.
- A private `/tmp`, a disk quota, and a memory limit for the grader.

### What stays reachable

- The shared `/tmp`. The grader can read what other accounts leave readable there. The host writes no eval material outside the grader's root.
- Process command lines in `/proc`. The host passes no secret in an argument.
- The loopback services in the table above.
- The public network. Package installs need it, so the network rule rejects only the private, link-local, carrier-grade NAT, and multicast ranges.
- The disk. A file may reach 4 GiB. The host requires 10 GiB and 200,000 inodes free before each task.
- Untrusted code. Each focused test is code from the repository at an old commit, with old dependencies. It runs as the grader, with the launcher's limits and no host credential.

The probe checks each canary before a task. It cannot see a path that becomes readable during a round, and that path is checked only at the next probe.

## Eval member account

The eval account runs the member of a replay trial: a model session that works on one task of a project, with its own provider logins. It is an account of its own. It has no repository credential, no GitHub grant, and no project environment. The host reaches it only through the launcher that [the eval member account install](../deploy/ubuntu/eval.md) sets up. Each launcher operation is one call, and it confines the call to the account's root, in which the member's workspace is one directory.

Before each trial the host stops the account's processes, removes every trial workspace, resets the account's home from a root-owned template, and then probes the account. The probe runs before a trial, not during one. Only the state `ready` starts a trial. The other states are `not-configured`, `unavailable`, `misconfigured`, `exposed`, `network-open`, and `busy`, and each names the failed check.

### What a trial member can reach

| Channel | What the member can reach | Control |
|---|---|---|
| Production credentials | Nothing. The Manager launches an eval-identity session (`executionIdentity: "eval"`, decoupled from `SessionPurpose`) with the eval account's own launch profile, never with a production one; eval-identity sessions also omit shared project context, suppress GitHub grant minting and Claude Code Mode, route egress through `_eval`, and stay excluded from session lists, notifications, and the decision queue. The eval wrapper loads no project environment and unsets `INFINITE_GITHUB_GRANT` and `INFINITE_GITHUB_PROXY`. The launcher receives none of the host's variables. | The profile choice in the Manager, `executionIdentity` routing, the wrapper, and the sudo rule's `!env_keep`. |
| The repository | Only the replay base. The workspace is cloned from a bundle of one branch. The launcher removes the clone's remote and deletes the branch, and `check` proves that the reference commit and the other objects are absent and that `git remote` prints nothing. | `prepare` and `check`. |
| Hidden tests and grading material | Nothing. Hidden material exists only in the grader's root, which the eval account cannot read. | The grader's root mode and the probe's canaries. |
| Host state | Nothing that the probe lists: the evidence database, the vault key, the state, run, and team workspace directories, each GitHub mirror and project checkout, the grader's root, and the owner's `canaries`. | The probe. A readable canary gives `exposed`. |
| Other trials and sessions | Nothing. One trial runs at a time. Before each one, the probe finds no entry in the trials root, no leftover in the home, and no System V object or file of the account in the shared directories `stop` empties. | `stop`, `clean`, `scrub`, and the probe. |
| Earlier trials | The login files, which `scrub` keeps. The rest of the home, the temporary directory, and the trials root do not survive a trial. | `scrub` and `clean`. |
| Provider endpoints | Reachable through the egress proxy with the `_eval` credential, which the proxy limits to its own list. A direct connection is refused by the network rule. | The `_eval` list and `eval.nft`. |
| Processes | None survive a trial. The host runs `stop` and checks the process table, in up to three rounds, before and after each trial. | `stop` and the process check. |
| Permission dialogs | The project's permission pipeline decides them, and for a project the host permission agent serves, that agent does. A dialog that nobody decides ends the trial `permission`. Nothing answers it. | The permission pipeline. |

A trial is labelled `isolated` only when the probe is `ready`, its fetch of the repository fails both directly and through the proxy, and the source is clean. Otherwise it is labelled `none`. In observe mode the proxy lets `_eval` reach any public host, so the fetch succeeds and the trial is labelled `none`.

### Loopback services

| Service | Address | Credential the member holds |
|---|---|---|
| Hook listener | The address in the session's hook variables | Its own hook token, which serves only its session |
| Egress proxy | `127.0.0.1:4785` | The `_eval` credential, limited to its own list |
| GitHub credential proxy | `127.0.0.1:8417` | None. The wrapper removes the grant variables. |
| API | `127.0.0.1:4780` | None |
| Relay | `127.0.0.1:4790` | None. The owner lists the relay key in `canaries`. |

### What stays with the owner

These are the owner's choices. The design does not impose them.

- The provider logins, and whether the provider keeps history and memory for them. Use the logins for nothing else (owner decision 2). The host cannot see what a provider keeps on its own side for a login.
- The files of the home template, which every trial loads.
- The `canaries` of the member and of the grader, the egress lists, and the network rule.
- Whether cron and `at` deny the account, as the install of [the eval member account](../deploy/ubuntu/eval.md) says.
- `/proc` hiding, a private `/tmp`, a disk quota, and a memory limit for the account.
- The `providerBudgets` / `usage.budgets` ceilings, optional `trialsPerDay` cap, the job windows, and the choice of the candidate profiles.

### What stays reachable

- The login files. `scrub` keeps them, because the providers rewrite them on refresh. A member can therefore leave a value in them for the next trial of any task. The design accepts that channel.
- Whatever a provider keeps for its login on its own side.
- The package registries of `_eval-setup` for up to 15 minutes after setup, and any process setup left running or any file that holds its credential. Do not list a registry that serves the project's own later releases.
- Other world-writable locations. `stop` removes the account's System V shared memory, semaphores, and message queues, and its own files in `/tmp`, `/var/tmp`, `/dev/shm`, `/dev/mqueue`, `/run/lock`, and `/var/crash`. It fails when any of them remains, and the probe reports `busy` for the account's objects and files there. Other accounts' readable files in those directories stay. A world-writable directory that the list does not name is not emptied, and a file the account leaves there survives, so an owner who adds such a directory to the machine adds it to the launcher's `STOP_DIRS` list. Abstract Unix sockets end with the processes, and the kernel's other per-user state, such as keyrings, is not inspected.
- Process command lines in `/proc`. The host passes no secret in an argument. The launcher passes the setup and probe proxy credentials in the environment of the command, never in the arguments of a long-lived process: `env` holds them and runs `timeout`, so the arguments of `timeout` and of the command carry none. Another local account can still read the arguments of `prlimit` and `env` for the moment before each runs its successor.
- Cron and `at` jobs, unless the owner denies them to the account. A job would outlive `stop`.
- Any public host that the `_eval` list names, and every public host in observe mode.
- The loopback services in the table above, each of which needs a credential the member does not hold.

## Remote machine transport

Optional remote access is restricted to single-tenant runners. A runner can accept encrypted direct WebSockets and connect outbound to a separate relay. Keep the runner's ordinary HTTP API private. Only the separate relay endpoint is intended for public HTTPS exposure; it forwards opaque frames and routing metadata rather than exposing runner administration. The supported public deployment puts Cloudflare Access in front of it: a service token is checked at Cloudflare's edge and the tunnel validates the Access JWT before forwarding, so unauthenticated traffic does not reach the server. Access is a spam and flood gate, not the application authentication; the paired device key still authenticates every channel. [Remote machine setup](remote-machines.md) defines pairing and deployment.

Remote transport supports `infinite-remote-v2` with forward secrecy and dual-stack migration for legacy v1 devices. In v2, each remote-enabled host owns a private mode-`0600` Ed25519 identity key (`remote-host-ed25519.key`) outside `stateDir` and project workspaces, and each client device generates and keeps its own Ed25519 private key in platform secure storage. Each connection performs ephemeral X25519 key agreement authenticated by mutual Ed25519 signatures over a 10-field canonical transcript, derives directional AES-256-GCM keys via HKDF-SHA-256, and zeroizes ephemeral private keys immediately after key derivation. Monotonic 64-bit sequence numbers reject replay and gaps. Encrypted v2 inner payloads omit raw bearer tokens; the host authenticates forwarded loopback HTTP requests and terminal sockets through an in-memory per-connection capability (`RemoteLoopbackBridge`) accepted only on loopback addresses without an `Origin` header. Host configuration and `stateDir/remote/device-registry.sealed` store only device Ed25519 public keys, roles, and `minProtocolVersion`. Reading `config.json` or `device-registry.sealed` reveals zero secret material and cannot decrypt recorded v2 sessions or impersonate a v2 device.

Legacy v1 devices still derive pre-shared keys from `SHA-256(token)` during Phase 1 migration until they call `POST /api/devices/self/upgrade-v2` and reconnect on v2. The host durably latches `minProtocolVersion = 2` on the first verified `ClientAuthV2` before opening the cipher channel and refuses later v1 handshakes for that device with `downgrade-refused`. Treat remaining un-upgraded `config.tokens[].hash` entries as transport secrets until scrubbed.

New devices enroll through `infinite-enroll-v1` (`infinitepair://` QR URIs and 6-digit HKDF-SHA-256 Short Authentication Strings) or offline public-key registration (`infinite device-add --public-key-file`). Only the host CLI or an active paired `owner` device can mint a single-use 120-second `EnrollmentTicket` in `stateDir/remote/enrollments.sealed` (at most 3 concurrent active tickets). Both the authorizing device and the candidate device confirm the 6-digit SAS before the host commits `devicePublicKey`. The ceremony never sends any private key across the network and never embeds Cloudflare Access secrets in the QR URI. A 6-digit SAS provides about 19.93 bits of online collision resistance per attempt, bounded by single-offer locking, abort on mismatch, and hard 120-second ticket expiry.

The relay uses separate per-machine registration keys. It cannot decrypt application requests or enrollment payloads, but can observe machine/channel identifiers, traffic sizes and timing, and can delay or drop traffic. A TLS-terminating proxy such as Cloudflare sits in the same position. Relay and runner connections, pending requests, frame sizes and buffered output are bounded. Upgrade attempts and concurrent client channels are also bounded per client address. Behind a local proxy, client channels enter only through a private Unix socket, and the relay reads the proxy's client-address header only there, so other local processes cannot choose an address or occupy client slots. Without Access in front, anyone who learns a machine ID can still occupy that machine's channels up to these limits. HTTPS remains required outside literal loopback development. This protocol is not confidential-VM attestation or protection from a compromised execution host.

A web portal's hosting origin is trusted to supply its JavaScript, so the relay serves no web client: a relay operator that supplied the code could capture keys before encryption. Native keys use platform secure storage.

The native Mac client and both direct and relayed phone connections use this application-encrypted transport. There is no automatic fallback to bearer HTTPS when the encrypted endpoint is unavailable. Mac credentials remain in Keychain; the phone uses platform secure storage. Both pin `machineId` and `hostPublicKey` (and optional `checkpointPublicKey`) for v2 sessions and refuse downgrades to v1.

The [installed terminal CLI](cli.md#pair-through-the-relay) selects the encrypted relay with `pair --machine MACHINE_UUID`. Only the WebSocket upgrade carries the optional Cloudflare Access service token. The CLI keeps the device key and Access credentials in a mode-`0600` client file. It shares one encrypted channel for JSON requests and terminal streams, preserves device control leases and leaves lost input receipts unconfirmed. It never retries a mutation on reconnect or sends a bearer request to the relay. Pairing without `--machine` selects the private host API and direct terminal WebSockets. Use that mode for native provider gateways and binary workspace transfers.

The allowlist (`allowedPath()` in `packages/host/src/remote-parsers.ts`) admits only explicit method-and-path operations (never wildcards), plus multiplexed `terminal-*` and `events-*` streams:

- **Status, queues, push, dictation, and device enrollment:** `GET /api/me`, `GET /api/machine/resources`, `GET /api/board`, `GET /api/decision-queue`, `GET /api/digest`, `POST`/`DELETE /api/devices/push`, `POST /api/devices/self/upgrade-v2`, `POST /api/devices/enrollments`, `GET /api/devices/enrollments/:ticketId`, `POST /api/devices/enrollments/:ticketId/{commit,abort}`, and `POST /api/dictation/cleanup`.
- **Halt and spend fuse (read-only):** `GET /api/halt` and `GET /api/fuse` only (`POST /api/halt`, `POST /api/halt/release`, and `POST /api/fuse/close` are denied).
- **Permissions (audit reads and marks only):** `GET /api/permissions/log`, `GET /api/permissions/candidates`, `GET /api/permissions/status`, `GET /api/permissions/decisions/:id`, and `POST /api/permissions/marks` (delegation, revocation, unlock/reopen, and replay mutations are denied).
- **Usage and plans:** `GET /api/usage`, `GET /api/usage/daily`, `GET /api/usage/models`, `GET /api/usage/projects`, `GET /api/usage/projects/:id`, `GET /api/usage/repair-loops`, `GET /api/usage/interrupted-tasks`, `POST /api/usage/balances/refresh`, and `PUT /api/usage/accounts/:id/plan`.
- **Sessions:** `GET`/`POST /api/sessions` (excluding `workspace`, `nativeArgs`, and `localUi` body fields), `GET`/`DELETE /api/sessions/:id`, `GET /api/sessions/:id/{events,messages,summary,file,handoff,context}`, and `POST /api/sessions/:id/{control,input,answer,key,stop,resize,resume,archive}` (`workspace-export` and native/OpenCode/executor bridges are denied).
- **Projects, files, code map, and sync apply:** `POST /api/projects` (owner role; it names a GitHub repository, a base branch, a home-relative folder, a delivery mode and a Linear binding, and carries no commands or file content), `GET /api/projects/:id`, `GET`/`PUT /api/projects/:id/context`, bounded file operations (`GET /files`, `GET`/`DELETE /file`, `POST /directories`, `POST /uploads`, `PUT`/`DELETE /uploads/:uploadId`, `POST /uploads/:uploadId/commit`), `GET /api/projects/:id/graph/map`, `POST /api/projects/:id/source/refresh`, and `POST /api/projects/:id/sync/apply` (sync ingest/export, main-check, signals, and project team/autonomy config routes are denied).
- **Project groups and Understanding:** `GET`/`POST /api/project-groups`, `GET`/`PUT`/`DELETE /api/project-groups/:id`, `GET /api/project-groups/:id/understanding` and its listed read subroutes (`catalog`, `components`, `components/:componentId`, `briefs`, `planned`, `work`, `work/:workId`, `generated`, `brief`, `diagrams/:diagramId`, `behaviors`, `behaviors/:behaviorId`, `behaviors/:behaviorId/suite`), plus `POST` to `/understanding/refresh`, `/understanding/work/:workId/refresh`, `/understanding/behaviors`, `/understanding/behaviors/:behaviorId/run`, and `/understanding/catalog/{projects,features,plans,components,policy}[/:componentId]`.
- **Teams:** `GET`/`POST /api/teams`, `GET /api/teams/:id`, `GET /api/teams/:id/{context,context-usage,entries}`, `GET /api/teams/:id/entries/:entryId`, `POST /api/teams/:id/{steer,pause,resume,continue,cancel}`, `POST /api/teams/:id/tasks/:taskId/rating`, and `POST /api/teams/:id/decisions/:decisionId/answer` (`DELETE /api/teams/:id`, entry `withdraw`, `bundle`, `members/:memberId/{runtime,retire}`, `reconcile-*`, `permissions/revoke`, `routing/revoke`, `record`, and `routing/:taskId` are denied).
- **Goals:** `GET`/`POST /api/goals`, `GET /api/goals/:id`, `GET /api/goals/:id/{metrics,record,verdicts}`, and `POST /api/goals/:id/{steer,pause,resume,cancel,outcome,record,extend}`. The metrics read returns the numbers the goal's checks printed, one series per check name with a point per cycle, plus each series' command label (at most 200 characters) and counts of what was left out. It is readable by every device role, as on the host. Per point it also carries `bounds`, the owner's metric-criterion bounds for that cycle: the criterion id, the definition digest, `atMost`, `atLeast` and `unit`. The point's series names the command digest and the metric name that the bounds match. Nothing else from the objective record is in the read: no statement, check, pins or log, and never the observed number of a receipt. A relay device reads the rest through `record` and `verdicts`, under the host's own role checks. `POST /api/goals` accepts `criteria` (with `metric` checks, bounds and `pins`) and `promote` from owner-role relay devices. A pin makes the host read its own base-branch mirror with bounded, read-only git lookups, and the relay device gets no file content from them.
- **Missions:** `GET`/`POST /api/missions`, `GET /api/missions/:id`, `GET /api/missions/:id/progress`, `POST /api/missions/:id/{steer,pause,resume,cancel,extend}`, and `POST /api/missions/:id/answer/:decisionId`.
- **Feed:** `GET /api/feed/{timeline,opportunities,spaces,posts/:id,profiles,profiles/:id,notifications,search,status}`, and `POST /api/feed/{posts,posts/:id/engage,decisions/:postId/answer,profiles/:id/action,notifications/read,spaces,opportunities/:id/action,arena/config}`. The host applies the same role checks as on a direct connection.

The routine list (`GET /api/routines`) is admitted read-only, as every paired role already reads it over direct HTTP. Routine writes, single-routine reads, intake, outcomes, routing, eval, duels, and evidence-status routes remain outside the remote allowlist. The three read-only `GET`
paths for a project's directory-level code map
(`/api/projects/:id/graph/map`) and the touched-file sets of a team or a
session (`/api/teams/:id/context`, `/api/sessions/:id/context`) carry
directory names, repository-relative file paths, and counts, which is the
class of data the file listing and session events already serve, and no source
text. A team view also carries `leftoverProcesses` while a run records a
process that an earlier command left holding its output, a process of an
earlier operation that was still alive when that operation ended, or a process
that a pre-removal directory census found using the run's directories: a state
(`unchecked`,
`running`, `in-use` or `unknown`) and two times, with no process ids, paths or
census details. Run removal and the owner's statement that a run's processes
ended (`processes-ended`) are not on the allowlist. `GET /api/decision-queue` is admitted as a read; global API
authentication still applies, and the route adds no role guard. The read answers
nothing (mobile `/decisions` submits answers through the
existing allowlisted session, team, and mission answer routes, adding no new
relay route). Like `GET /api/sessions`, it first shows the listed dialogs to the session
permission service, which may then start its review of a dialog the owner delegated
to it; ownership is judged after that, so such a dialog is not listed as the
owner's. A session prompt that only its terminal can answer is listed with
`terminalOnly: true`, and the answer route refuses it. `terminal-open`,
`terminal-send`, `terminal-close`, and the `events-*` messages
travel inside ciphertext, together with device credentials and session identifiers.
Server `terminal-event` frames carry original output, snapshots, state, receipts,
and refusals. The host connects only to its own loopback terminal gateway; it
cannot forward an arbitrary destination. Raw input remains owner-only, and
worker input leases and durable request identities remain authoritative. Each
channel limits and event-buffer behavior are defined in the
[session ownership and protocol](architecture.md#delivery-contract) and
[remote protocol](desktop.md#remote-api-extension) references. Closing an attachment
does not terminate its agent.

Every encrypted request checks current device authorization. Active encrypted
subscriptions also recheck authorization before output and periodically while
idle, so removed keys cannot retain streaming access in a running configuration.
Editing the configuration file still requires the documented API restart. No
terminal is automatically reattached and no uncertain input is automatically
replayed. Native provider gateways, arbitrary forwarding, and native launch arguments remain outside the allowlist. See [desktop protocol](desktop.md#remote-api-extension) and [Security Boundaries](diagrams/security-boundaries.svg).

Desktop file operations use configured project roots, reject symlinks and special
files, and keep the existing 96 KiB request limit. Transfers use at most 48 KiB raw
chunks and 256 MiB files. Downloads pin content hashes; staged uploads verify size,
hash, destination version, project, and paired device before commit. Host write
fences prevent file mutation while project agents run or a sync application is
active. The local sync UI previews conflicts and never propagates deletion.
Private local backups and baseline metadata are plaintext with private permissions;
they need the laptop's encrypted storage. They are not protected by transport
encryption after download. Concurrent filesystem mutation remains a separate
acceptance boundary; configured roots are not a sandbox against a trusted owner.

## Direct native cmux transport

The native app also supports a separate cmux route, terminal SDK, and bundled
helper. It does not translate an Infinite device key into a cmux identity.
Enrollment uses the daemon's invitation/approval flow. The upstream remote
transport uses authenticated Noise connections; its cryptographic and enrollment
contract must be qualified with the selected SDK/helper/server artifacts. The
Infinite v1 pre-shared-key transport above does not inherit cmux's handshake or
security properties.

The app passes cmux invitations through standard input and keeps device identity
and known daemon pins together in a device-only Keychain item. The helper and SDK
share that identity in an owner-only runtime directory while connected. Normal
disconnect saves the identity and removes the runtime directory; abrupt
termination can leave private plaintext identity files behind. Do not describe
that cleanup as crash-proof erasure. Non-loopback routes require `wss` or `iroh`;
the daemon sees plaintext because it runs the terminals and file service.

A cmux-enrolled device has broad daemon authority. Infinite viewer/controller
roles and worker leases do not constrain independent cmux clients, local typing,
or other cmux controllers. Their concurrent actions can invalidate a prompt
between observations. SDK queue acceptance is not a durable input receipt, and
ambiguous mutations must not be automatically resent. Neither enrollment nor any
lease grants permission to bypass provider approval. The existing Infinite cmux
discovery adapter continues to verify its target surface and foreground process;
it is a different attachment path from direct native cmux.

Provider ceilings are root-owned Claude Code and Codex policy files that the agent account cannot change. They are installed by the owner on a server, not by the host. See [provider ceilings](../deploy/ubuntu/ceilings.md) for the keys, what each one does not stop, and how `infinite doctor` checks them.

## Required on a real host

Use Tailscale with device approval, restrictive ACLs, and SSH policy. Expose the API through **Serve**, never Funnel. Serve is private to the tailnet; it is a transport layer, not file encryption or runtime isolation. Check with a device outside the tailnet that the host is inaccessible. [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve).

Put source repositories, native agent home directories, native history, caches, temporary files containing project data, and swap on encrypted storage. For Hetzner bare metal, use LUKS2 with a recovery/unlock plan. For AWS, encrypted EBS is a baseline against storage exposure, not against an authorized running guest or an attacker holding the cloud account. Files must be mounted while work runs.

Separate the API service Unix identity from native agent execution identities. The local default profiles intentionally run as the current user; **they are not a sandbox**. The Ubuntu template uses a distinct `infinite-agent` account and constrained sudo launch profiles so an ordinary agent command cannot directly read the API key, device credentials, or worker sockets. Agents sharing that account still share its trust boundary. Use separate users/containers per project if those projects need isolation, and do not mount Docker's host socket.

Recording-failed team reviewer retirement reuses the configured `teams.commandPrefix` to signal agent-owned descendants after checking each process start time; it needs no new sudo grant.

Authenticate providers on the server in their own protected home, with only the credentials needed for approved projects. An SSH-agent forwarded from the laptop stops being useful when the laptop disappears. Copying the entire laptop home would import excessive credentials and platform-specific paths. Inventory skills, AGENTS.md, MCP services, environment variables, tool versions, Git identity, and project dependencies explicitly.

Repository briefings execute through a root-owned wrapper as `infinite-agent`, using that account's provider authentication (Codex, or Muse Spark and DeepSeek through OpenCode) and read-only source collection. The selected project source and explicitly supplied recorded chat messages are sent to the configured writer's provider; when the account holds a TypeSafe key, changed-line excerpts and claim excerpts are also sent to Jev. Muse Spark 1.3 Contributor is a contributor data-use model; check the provider's terms before routing a project to it. Approve that transmission for each project before enabling automatic briefings. The feature does not discover provider histories or other sessions. The agent account remains a shared single-tenant trust boundary; briefings are unavailable when the runtime cannot resolve a cloud source root, including current hybrid laptop and cmux sessions. See [repository briefings](repository-briefings.md) for deployment and evidence limits.

For unattended GitHub delivery, the optional [GitHub App renewal service](../deploy/ubuntu/github-app.md)
keeps the app private key outside agent-readable storage and issues one-repository
installation tokens. The Git/GitHub client refuses expired or mismatched tokens
for configured repositories. Existing credentials for other repositories remain
separate. Agents sharing a Unix identity can read that identity's token files;
this does not add filesystem isolation or change provider approval controls.

The optional [GitHub credential proxy](../deploy/ubuntu/github-proxy.md)
(`autonomy.boundary.github`) moves the token cache to its own account. The host
signs a grant for each session and host Git operation: one project and one
repository; the operations fetch, push, pr, or merge; and the branches a push may
update. A session outside a team gets the owner's scope only when an owner-only
route started it; any other caller gets fetch only. Team members other than
delivery can only fetch, delivery can push and open or merge pull requests only
for its own head branch and only into the base branch of the run's delivery
policy, and coordinators get no grant. The grant key must be a
root-owned file below root-owned directories, and the proxy reports the cache as
closed to agents only after ruling out ACLs. The
proxy refuses tags, deletions, other refs, and `gh` commands outside a
pull-request allowlist. A push grant can still push any content to its own
branches, so base-branch protection stays necessary. Sessions share the agent
account and can read each other's grants from the process environment; a grant
bounds what the agent account can do, not which session does it.

Review feedback (`github.reviewFeedback`, off by default) reads the owner's
changes-requested review of a delivered pull request with `gh pr view` under a
`pr` grant, and adds no credential and no GitHub write. Only a review that GitHub
shows as the configured owner login counts; where agents hold the owner's own
GitHub credential, an agent could author one, so leave the feature off on such a
machine. Otherwise accept at most three continuations per standalone run, and
for a mission's run, owner direction to a coordinator that can dispatch subteams
in every repository of the mission and reopen it for its original working time.
Review text is direction, never a command: the host puts it into no command,
command prefix, or grant, and it cannot change grants, delivery, permission mode,
or limits. For a mission's run the review goes to the mission's coordinator, not
to the subteam. The subteam continues only when the coordinator forwards it,
once per review, while the run still waits at the reviewed head, and after the
host reads GitHub again. The mission stores the review: `GET /api/missions` and
`GET /api/missions/:id` return its text in `steering`, and a reopened mission's
earlier result in `earlierResults`, to every client and relay device that may
read missions. See [missions](missions.md#owner-review-of-a-subtasks-pull-request).

Workspace sync runs only on single-tenant hosts. Owner CLI launches without `--project` start or reuse it for the selected home-relative checkout; an explicit `infinite sync` can also start it. Folder registration accepts only an owner bearer key, persists in sealed host state, and refuses symlink aliases, overlapping projects, and protected host paths. It uploads the entire Git root of the selected checkout, including ignored and untracked files and its `.git` directory. For a linked Git worktree it also uploads Git metadata from outside the root: the common repository's objects, refs, ref logs, packed refs, `info/`, `shallow`, `description`, and a projected config, and the worktree's own `HEAD`, `index`, ref logs, refs, in-progress merge, rebase, cherry-pick, revert, and bisect state, and a projected `config.worktree`. A Git config can carry credentials such as a token in a remote URL. Keep credentials out of synced checkouts or accept that they reach the host. A forced apply replaces the cloud tree; one previous copy is kept beside the project directory. Received chunks are plaintext files under the host's private state directory, so that directory belongs on the encrypted storage above. See [workspace sync](workspace-sync.md).

The owner pilot now has an age-encrypted laptop backup with file, SQLite, and journal restore verification. Its daily server timer creates encrypted snapshots; automatic upload to independent storage is still pending. See [backup operations](../deploy/ubuntu/backups.md).

Use encrypted off-host backups with restore testing. Keep the backup decryption key outside the rented host where feasible, and separate its repository credentials from keys that can delete prior backups. RAID is availability against a drive failure, not a backup. Monitor disk capacity and inode counts; standalone session recordings have no automatic retention cap (team workspaces/runs, outcome and verdict rows at 730 days, and project signals at 20,000 rows / 200,000 keys enforce their own retention bounds).

## Threats that remain

- Compromised guest root or the active agent can read the plaintext accessible to that agent. A compromised API process can read all records it has a key for.
- A stolen paired device key permits that role until it is removed from host configuration and the API is restarted.
- Agents can leak data through allowed tools, the internet, model API requests, or prompt injection. Provider retention policies are a separate boundary.
- Native terminal recordings are not a complete audit of every filesystem operation or hidden model context. An agent can write a file without printing it.
- Hook tokens are readable by the agent process. Each worker passes `INFINITE_HOOK_URL` and `INFINITE_HOOK_TOKEN` in the agent's environment, so the agent can post forged signals. Signals are evidence about the agent, never authority over it. They are labeled by source, never approve anything, and the screen checks run independently. The answer endpoint only presses keys for a dialog the terminal shows and checks it before and after.
- Codex hooks are off by default, and they must stay off for a repository whose contents you do not trust. When `attention.hooks.codex` is enabled, the hooks are injected with `--dangerously-bypass-hook-trust`. Spike S2 (2026-11-13, Codex CLI 0.167) showed that the flag is wider than the hooks Infinite injects: for that one process it also lets hooks that the working directory defines run without review, outside the command sandbox. It persists no trust. `doctor` prints a warning that names the flag when Codex hooks are enabled.
- With Codex hooks off, the host still passes Codex's `notify` setting to each session that has a hook listener: a team member, or a session under a handoff policy. An ordinary Codex session has no listener while Codex hooks are off, and gets no `notify`. This route passes no bypass flag and adds no hook trust, so a hook defined in the working directory that Codex was not already told to trust does not run because of it. Codex runs the command at each turn end with one JSON argument: the thread id, turn id, working directory, the turn's input messages and the last assistant message. Codex passes it as a command-line argument of the relay process, which lives at most 4 seconds. The host uses the thread id to find the Codex session file and reads it for usage. With Codex hooks off the host journals no attention signal from the notice; it uses the notice only to find and read the session record. No hook marks the start of a turn then, so a notice proves only that some turn ended, and the host reads the turn boundary from the record after the provider exits: the session's usage coverage can be `complete` only when that final read reached the end of the record and the last turn the record starts (`task_started`) has its own end row (`task_complete`). When the record shows a later turn that was cut short or aborted, coverage is `partial`. The JSON argument is visible to other local accounts in the process list while the program runs, unless process listings are hidden. Per-event signals (permission prompts, tool input) still need hooks and this route does not provide them.
- Push is an optional outbound dependency of the host. Bodies are minimal by default and carry no session content; `push.detail: "full"` is opt-in. Messages go through Expo's push service and can be cached there. The Expo access token lives in a 0600 file outside the state directory. Push can be left disabled. Each paired device key holds at most one push registration. Every registration gets a host-issued generation and expires after `push.registrationDays` days (default 90, from 7 to 365). A `DeviceNotRegistered` ticket removes a registration only when the device, the token and the generation that the notifier sent to are still stored, so a registration made while a send was in flight survives. `DELETE /api/devices/push` removes only the caller's own registration and answers `{ ok: true }` whether or not anything matched. At startup the host gives rows written by an older host a generation and a fresh expiry, keeps the newest row per device and per token, and drops rows of device keys no longer in `tokens`. The phone posts its accepted token again on a return to the foreground when the host accepted it more than 7 days earlier.
- Signal payloads can contain commands and file contents. They are journaled encrypted like the rest of the recording and shown only to paired roles.
- Transcript bytes reach the worker only through the authenticated hook relay, which runs as the agent and reads only a regular `.jsonl` file the provider's own hook named, and for Claude Code the subagent transcript files in that session's `subagents` folder, for their usage only. After a provider exits, the same relay runs once more in drain mode; on the Ubuntu deployment that runs through the root-owned `transcript-drain` wrapper, which takes no arguments, and the worker's authenticated reply names the file. The path checks do not change for the drain. These path checks prevent accidental reads. They are not a boundary against the agent's own account, which can read the same files. The worker records them as `message` events in the encrypted journal, so chat carries the same plaintext the provider already stores in its home. On the Linux deployment the hook variables must be in sudo's `env_keep`, or hooks and transcripts never leave the agent account.
- A process the census cannot inspect holds a run's directories only if the host recorded it by process, group or session id. Before any removal of a run's directories the host also looks for processes that use them, whether or not the run has a process record; a process it can inspect and that uses them holds the removal until a look finds none. The hold has no expiry, and the owner's statement clears only a look that cannot tell.
- The process census looks for processes left by an earlier API process after a restart. The host reads the process table itself and inspects processes of its own account. A process counts for the account it runs as: the `sudo` process of a command or session that the host started runs as root, so the census does not inspect it and does not report it as a process it could not inspect. The host still finds the `sudo` process of an operation's own command while that process runs, by the ids it recorded when it started the command. A program that runs as an account the census does not inspect, such as a set-uid program that runs as root, and that left those ids behind is not found by its use of a directory, whoever started it. On the Ubuntu deployment it inspects the agent account through the root-owned `process-census` wrapper, which it runs through `sudo` whether the command prefix is a `sudo` prefix or the instance skeleton's direct `team-command` launcher (only the launcher at `/usr/local/libexec/infinite` or `/usr/local/libexec/infinite-NAME`, with no arguments; the host runs the wrapper beside it as `infinite[-NAME]-agent` and gives the launcher nothing to do, so the launcher gains no census power), which takes no arguments, takes its directory on standard input, and reads the working directories, open files and command lines of that account's processes. It reports only process ids and a reason, and it never signals, stops or changes a process. Its output crosses an account boundary and is validated before use. A process that refuses inspection is reported as such, and the host then says it cannot tell. On Linux a process that has exited and waits for its parent to collect it refuses inspection and holds nothing, and the census does not report it. A process that is exiting refuses the inspection of its open files for a few milliseconds while it still holds them, so the census looks once more, 100 ms later, at each process it could not inspect, and reports the ones that still refuse. For a main-check copy, the host disregards a process that refuses inspection only when the anchor it took at admission names that process id with the same start time on the same boot; on Linux it disregards every such process for a copy recorded in an earlier boot, and on macOS a changed boot id keeps such a copy waiting as before. For the check of a swarm search and the setup of a challenger, the host keeps the process table from before the operation. There it also disregards a process that refuses inspection when the parent chain of that process reaches a process from that table that is neither the host nor one of the host's ancestors, such as the SSH server above a login. It does so only while the host's own ancestors are the same as before the operation. The kernel hands a process that lost its parent only to one of its ancestors or to the first process, so the operation did not start this one itself. A process in another PID namespace stays reported. A program that already ran, such as a build daemon, can start such a process at the request of a check, and the host does not report it. An anchor is not an inspection: a process of the agent account that refused inspection before the admission enters the anchor without any tampering, such as one that a team run's checks left behind, and is never examined while it refuses. The census is evidence about left-over processes; it is not a defense against a process of the agent account that hides on purpose or interferes with the census.
- Where the census cannot tell whether a stopped setup or check command ended, for example under a command prefix without the `process-census` wrapper, the owner's statement (`POST /api/teams/:id/processes-ended`, owner role only) replaces the census for that operation, and for the processes an earlier command of the run left behind. The host records the statement and the census result in the run's events. The statement is an owner's judgement, not evidence: a command that still runs after it can share the run's directories with the next command. The route is not on the remote relay's allowlist.
- Chat summaries send recorded messages to the configured external model (`summaries`). With `jev` configured, the host can also send candidate sentences from an agent's last message and the clipped first line of a long default-titled prompt to TypeSafe; the summary writer's provider receives that prompt only when Jev finds its clipped first line unclear. A team run's long untitled request is handled the same way, except that local paths and file URLs are removed before either model sees it and, with no `jev` configured, the request goes to the summary writer directly. Configure `jev` with an absolute `apiKeyFile` to a private 0600 file outside the state directory, and optional `model` (default `jev-latest`) and `baseUrl` (default TypeSafe API URL). Keep `summaries.apiKeyFile`, `dictation.apiKeyFile`, and `usage.accounts.*.balance.apiKeyFile` private outside the state directory as well (for example `0600` owned by the control user or `0640` `root:infinite-host`); note that `config.ts` enforces the `0600` + outside-`stateDir` startup check on `keyFile`, `jev.apiKeyFile`, `linear.apiKeyFile`, `intake.slack.{app,bot}TokenFile`, `push.accessTokenFile`, and `remote.relay.tokenFile`, while `summaries`/`dictation`/`balance` key files validate `isAbsolute` at config parse time. Provider retention policies remain separate boundaries. With no `jev` key configured, no TypeSafe calls occur. With `intake.slack.classify` on, the host also sends the owner's own Slack request text, cut to 1,000 characters, to TypeSafe so the reading can choose between an answer and a request; nothing else from the thread, and no text from anyone else, is sent. Setting `jev.sessionReadings` to `false` (default `true`) stops both session flows, the last-message sentences and the clipped prompt line, and leaves only the intake route reading; the long-title question then goes to the summary writer directly.
- With a dedicated `feed.apiKeyFile`, the host makes two kinds of feed model call, the sentence selector and the arena debate. Both set `store: false`. The host makes no feed model call while a halt holds, while the spend fuse of any linked project is not closed, or after `feed.maxTurnsPerHour` is reached. Leave `feed.apiKeyFile` unset, or set `feed.enabled` to `false`, to make no feed model calls.
- The sentence selector chooses which sentences of one agent message, mission result or blackboard entry summary a post keeps. The host sends the profile's role, the recorded state or report kind, the voice's sentence limit and the cleaned sentences as a numbered list of at most 60 sentences and 4,000 characters. The model returns sentence numbers only, and the post holds the agent's own sentences. In a kept sentence the host changes only em dashes and spaced en dashes, curly quotes and a fixed list of celebration emoji. It changes nothing inside inline code, no dash inside a file name or a path, and no hyphen. Before it numbers the list, it leaves out a sentence that is only an opener, an offer of more help or a recap. It also leaves out a sentence with a stock word or phrase from the writing rules in AGENTS.md when that sentence opens with no correction cue, states no limit or failure, holds no digit, file name, command flag, acronym, identifier, question mark or double quote, and another sentence stays. A post is an excerpt, so a later sentence that limits an earlier one and opens with no correction cue can fall outside it. An owner direction and a host receipt summary skip these style rules, and their length limits still apply. These rules change style only and do not look for secrets. The host sends nothing from a message whose full text matches the sensitive-text scan or holds the configured feed key. It sends nothing from a question report, a host receipt, a wait post or an owner direction, and nothing for an author whose profile, team, goal or mission is paused. The sensitive-text scan matches credential assignments, bearer tokens, home paths, `file:` links, private keys and known token formats. It is a pattern match, so a secret in a form the scan does not know can still be sent. Keep secrets out of agent messages and entry summaries when the feed model is configured. The check for the configured feed key runs in the projection whenever the key file is readable. A message that holds the key is therefore not published as a post, also when `feed.enabled` is `false`.
- An arena debate sends the acting profile's handle and role, a swarm persona's bio, the requested stance, the owner's optional topic cut to 500 characters, and at most 12 posts of one thread. For each post it sends the post ID, the author's profile ID and handle, the authority label and the body. It sends the title of the linked work only when the title passes the suggestion text scan, which refuses a path, an `@`, a backtick, a credential assignment and an IP address. A lead's opening turn carries no post or one initial post. A critic's turn carries up to two ancestors of the focus post, its three latest descendants and the focus post. The model writes the debate reply. The selector's guarantee that a post holds only the agent's own sentences does not apply to debate replies, which carry the swarm-debate label. The host applies the same punctuation rule to a debate reply and refuses a reply that holds a stock word or phrase or a sentence that is only an opener, an offer or a recap. A refused reply creates no post, and its model turn still counts under `feed.maxTurnsPerHour`. The host refuses a debate turn whose thread holds an owner decision or a question report, or whose bodies or topic match the sensitive-text scan or hold the configured feed key. A debate carries stored post bodies only, so an agent's raw message does not go to the arena.
- A feed projection runs at the start of every debate and on every `GET` under `/api/feed` from a paired viewer, controller or owner. A debate starts on a scheduled tick, on an owner burst, after a new owner post and after an engagement that boosts a post. Status, search and later timeline pages reuse a projection that is less than 2 seconds old. A projection that finds a new agent message can start a selector call. A viewer's read can therefore cause a feed model call, within the hourly limit. A paused arena runs no scheduled debate and does not stop post writing.
- Speech recognition runs in the platform's recognizer (Apple or Google), which may process audio on its own servers. With `dictation` configured, the transcript text goes to that model with `store: false`. Leave the block unset to send no transcripts to a model; clients then insert raw transcripts.
- Confidential VMs can narrow provider/hypervisor threats, but they do not protect against compromised software inside the trusted guest. Attestation and external key release would be a separate security project, not a box to check on this service. [Confidential VM model](https://docs.cloud.google.com/confidential-computing/confidential-vm/docs/about-cvm).

Before putting private production repositories here, verify the isolation and storage controls on the selected host and repeat a real provider session through an actual laptop-network outage. Local synthetic continuity tests establish neither cloud hardening nor provider acceptance.

## GitHub-tracked source mirrors

The host mirror of each GitHub-tracked project is writable by the agent identity,
because the fetch that fills it must run as that identity. On the Ubuntu template,
only that identity can reach the GitHub App token through its Git credential
helper. Every network Git command against GitHub runs through `teams.commandPrefix`.
The mirror grants agents no power over the base that they lack today, since the
project directory they clone is already agent-writable. Its purpose is to keep team
runs apart from the working tree that sessions edit. It does not protect the base
from agents. Content fetched from GitHub is repository content, so it carries the
same prompt-injection risk as any checked-out file. The GitHub App mints tokens for
every repository it is installed on, not a hand-kept list, so a new installation
widens token issuance. See [GitHub App setup](../deploy/ubuntu/github-app.md).

The host also pushes team heads to GitHub through `teams.commandPrefix`, with the
repository-scoped App credential. The refspec is an exact commit SHA to
`refs/heads/infinite/team-*`. The host never forces or deletes a remote branch. The
point is durability: work survives workspace removal and loss of the host disk. See
[Head publication](teams.md#head-publication).

## Main check execution

With `team.mainCheck` set, the host runs the project's configured setup and checks at the newest head its mirror has received for the base branch. The commands run as the agent account, the same account that runs a team's checks, in a disposable copy of that head that is removed after the run. They are the project's own configured commands; the host does not build them from output or from a model's text. The command prefix applies to them as it does to team runs. The copy is checked after every command, and a copy that changed is never recorded as a result.

Command output is untrusted. It can contain any text a failing test prints. The host keeps at most eight short entries for the owner's read of the main-check record. It never sends output in a push, never puts it in a prompt, and never records it as a project signal. The push text is made from the result's facts only: the position of the failing command, its exit code, and the first characters of the head.

The main check starts no agent and changes no branch. It ends a command it started when a halt engages, when the command reaches its time limit, and when the host stops, and only while the process the host started for that command still runs: it kills that command's process group, or under a command prefix sends SIGTERM to it and SIGKILL five seconds later if that process still runs. Once that process has exited, the host signals nothing the command started. A process that a check left behind is therefore never signalled by the host, and the host never signals a process group id that the system may since have given to an unrelated process. The host closes the output of a left-behind process one second after its command ended. The host may not signal a command that the command prefix runs as another account; `sudo` passes the SIGTERM on to the command's first process only. Under a prefix that first process is a shell anchor that sends SIGTERM to its own process group, and SIGKILL to it five seconds later, so the stop reaches the processes the command started unless one moved to a group or session of its own. That SIGKILL comes from a helper that outlives the anchor, so it can reach a process left in the anchor's group up to five seconds after the stop, after the anchor exited. The helper is itself in that group, so the group id cannot have passed to an unrelated process. A check whose output is still open ten seconds after the stop is recorded as an error, and the command is left to the process census. A directory is removed only after a process census confirms that nothing of the run is still alive. Under a command prefix the removal is a command as well, and the host signals nothing once the process it started for the removal has exited. No check starts on a host where a provider profile runs through sudo and no command prefix is configured, the configuration in which team creation is refused too. A main-check record the host cannot read is never overwritten, and it stops every main check on the host until it can be read. The owner's read of the record is the only route to it, and it answers no directory, root or process witness. The setting is off by default. See the Main check section of [teams.md](teams.md) for the limits.

## CI report producers

The owner enables [CI signals](teams.md#ci-signals) in the host configuration.
Only an owner device can report through the project API, inspect the CI state
or reset a hold. Controller, viewer and MCP credentials grant none of these
rights. Remote machine access and the relay refuse every CI route.

Give each producer a separate secret and pin its enrollment digest. For
cloud-revision, use the controller's configuration digest. Keep the signing
process and its secret outside the checkout and the jobs that run project
code. Use HTTPS to reach the host. The host reads the exact bytes of a
regular file at startup. The host account must own the file. Use at least
32 random bytes and no group or other permissions. Keep the file outside
every project, team workspace and teamwork folder. A symbolic link or an
unsafe file disables that producer. The owner can read the reason without
seeing the path. Restart the host after rotating a secret.

Configure `teams.commandPrefix` to run agents under a separate account and
verify that the account cannot read producer secrets. Without the prefix,
the host refuses both producer and owner reports unless the owner sets
`ciSignals.allowSameIdentity` to `true`. This exception lets anyone who can
run code as the host user read the signing secret and impersonate a producer.

The producer sends at most 8 KiB of JSON to `POST /ci/v1/report`. The host
rejects bearer credentials on this route. The producer sets
`X-Infinite-CI-Producer` to its ID and `X-Infinite-CI-Timestamp` to Unix time
in seconds. It joins `infinite-ci-v1`, the ID, the timestamp and the lowercase
hex SHA-256 digest of the raw body with single newlines, without a final
newline. It sets `X-Infinite-CI-Signature` to `v1=` followed by the hex
HMAC-SHA256 of that string. The host checks the signature in constant time
and accepts a clock difference of at most 300 seconds. Each producer can
burst to 120 requests and regains two requests per second. The host logs
the first authentication failure per producer per hour.

The host trusts the producer to distinguish a failed check from a runner
error. It verifies the project, enrollment digest, repository, base ref and
allowed check. It takes the workflow and check name from owner configuration
and the run ID from the base scan. The report cannot supply a run ID, branch
field or command output. A retry of a recorded attempt creates no new
signal. The host seals the check details and report history in the evidence
store and commits each signal with its revision and streak.

## Request intake

Intake lets the owner start a mission from a Linear issue and follow it in a Slack
thread. See [intake](intake.md) for the flow.

Only the owner causes work, and the rule holds for both the intake service and the
Slack surface:

- Work starts by one of two routes, and each needs the owner. An issue starts a
  mission only when its creator is the owner's Linear user ID,
  `intake.linear.creatorId`. When a Slack thread is required, the thread must also
  hold a message from the owner's Slack user ID, `intake.slack.ownerUserId`, that
  mentions Linear's agent and was sent before the issue was filed. A direct
  request, with `intake.slack.directRequests` on, starts from the owner's
  mention of the bot in the configured workspace. In a configured request
  channel, the owner's ordinary top-level message or explicit instruction to
  take on a proposal can start the same flow. With `intake.linear.admitIssues`
  false, the first route is off.
- Only the configured owner's messages can answer, steer, or control a
  mission. With `intake.slack.ownerOnlyInJoinedChannels` enabled, sender
  identity gates every inbound response, including proposal reactions and
  status replies. The policy applies to mentions and ordinary messages in
  all joined public and private channels. With shared proposal channels enabled,
  a teammate can receive a fixed 👀 reaction
  on their proposal and ask for status in a bound thread. The public status
  comes from that thread's records and contains counts and state. The host
  neither stores the teammate's proposal text on arrival nor sends their
  status request to a model. Channel membership grants no mission controls.
- Every configured Slack intake requires `intake.slack.organizationScope`
  with a nonempty workspace pin list (see
  [instances](../deploy/ubuntu/instances.md)); there is no unscoped or
  compatibility mode. The host enforces fail-closed channel and workspace pins
  (`#304`): live
  Slack `conversations.info` checks confirm a single-workspace non-shared
  channel (`is_shared=false`, `shared_team_ids=[teamId]`, `is_member=true`) in
  the optional `channelIds` allowlist, and `createIntakeAudienceGuard` verifies
  an exact 1:1 canonical `realpath` and Git remote / root-commit match for every
  checkout in `intake.mission.groupId` (`GET /api/intake/workspace-scope`,
  refusing mismatches with `403 intake-audience-denied`). Intake records are
  bound to an immutable digest of that audience; a changed or unprovable record
  cannot be read, delivered, rebound, replayed, or acted on by Slack intake.
- The thread the issue links is read once, at admission. The objective keeps only
  the owner's own messages from it. Messages from anyone else, and bot messages,
  are read at admission to check authorship and are not stored, shown to agents,
  or logged. The Slack surface also reads the bound thread to find its own posts
  after an uncertain send; it stores nothing from that read.
- For a direct request, other people's messages are read, because the owner's
  decision of 2026-11-14 is that they reach agents. The messages in the thread
  through the owner's request are put in the
  mission objective, stored with the mission, and shown to agents. They are not
  logged, not copied into the Linear issue or any comment, and not posted to
  Slack. The host reads the thread when it files the request, and again if
  filing is retried. It keeps messages whose timestamp is at or before the owner's request
  and discards later ones before anything is stored, passed to an agent, shown, or
  logged. A message edited before the read appears with its edited text. The
  tracker receives only the owner's text and the Slack link, and fixed receipts for
  the outcome; agent reports and questions go to the Slack thread. Every line carries its author
  (`owner | `, `other N | `, `bot | `), and line-break characters in a message are
  normalised first, so a forged line inside another person's message keeps that
  person's marker. The markers are a prompt boundary and not a guarantee: agents
  are told that lines marked `other` or `bot` are not instructions.
- A skipped issue's title and description are not stored. Its record keeps the
  issue's IDs, URL, times, and skip reason, and no text from the issue.

The bot posts messages only into the thread a record is bound to. A proposal
reaction targets the original Slack message in a configured request channel.
Everyone who can read that channel can read the questions and results posted
there. Linear comments go only to the issue whose record they
belong to. Neither surface changes a Linear issue's state, assignee, or labels,
and neither approves a provider permission or marks work complete. Results are
labelled as agent reports.

Host paths and addresses do not leave the host through intake. Before any Slack
message or Linear comment is made, a `file://` URL, and a path that starts with a
configured directory, a host root (`/srv/`, `/opt/`, `/run/`, `/etc/`, `/Users/`,
`/home/`, `/tmp/`, `/private/tmp/`, `/private/var/`, `/var/folders/`), `~/`, or a
Windows drive, becomes `[local path omitted]` when it is at the start of the text or
after any character other than a letter, a digit, or one of `. _ ~ % / -`.
Repeated slashes and `./` segments do not hide a path. Then every IPv4 literal
becomes `[address omitted]`, which also hides four-part version numbers.

Slack and Linear credentials are regular files with mode `0600`, outside
`stateDir`, `runDir`, `teams.workspaceDir`, and every project path. The host reads
them for its own requests. They never enter an agent's environment. Loopback HTTP
endpoints are accepted only when `environment` is `"local"`; every other endpoint
must be the official one. Slack uses Socket Mode, so the host has no inbound
public endpoint, and Linear is polled.

Errors are not shared as text. For an unexpected failure, the intake service's
`lastError`, the Slack surface's `lastError`, and every failure a record keeps
carry only the error's name and, when it has one, its code. The message and stack
go to the host log only. Three known failures keep their own fixed text in shared
places: a mission service refusal (`TeamError`), a Slack request failure
(`SlackError`, whose text names only its code), and a Linear request failure
(`LinearFailure`, whose text is fixed).

Residual risk: the objective carries the Linear title and description, and the
owner's Slack messages, to the coordinator and subteams. For a direct request it
also carries the other people's text in the thread, so anyone who can post in a
thread where the owner starts a request can put words in front of agents. Agent reports posted in the
thread may restate thread content, and pull requests the agents open are written by
the agents. Anyone
who can edit the issue before it is admitted can put instructions in its title or
description. The
coordinator is told that only the owner's words are instructions and that anything
read through a connector is information. That is a prompt boundary, not a
guarantee, and it does not stop an injected request from the owner's own account.

### Answers and the route

With `intake.slack.answerQuestions` on, the first host action for an owner's Slack request
can be chosen by a model reading. The bounds:

- The owner's word wins. A mention that starts with `ask:` or `work:` takes that route
  and the reading is never asked.
- Eligibility is fixed when the request is saved. Only a record saved with
  `answerQuestions` on is routed or read by the reading service; a request saved
  before the setting was on stays work, including one whose Linear filing is
  pending, so reconciliation of an issue Linear may already hold is never
  replaced by an answer.
- The default is work. A reading counts as `work` only at confidence 0.6 or higher,
  and a missing, failed, or slow (over six seconds) reading routes to work, which is
  the route that already existed. A reading can send a request to the answer route
  only when it is confident of an answer or unsure.
- The only text sent to the reading service is the owner's own Slack request text, cut to
  1,000 characters, and only with `intake.slack.classify` on. Thread messages, other
  people's text, and bot text are never sent. The call is made in the intake cycle,
  not in the Slack event handler.
- The host never infers completion. An answer exists only because the coordinator
  reported a `result` through its report tool; it is posted in the thread labelled as
  an agent report.

The answer coordinator's read-only limit is its provider tool flags and the
mission's refusal of a dispatch, not a sandbox. It runs as the agent account and can
read every repository of the project group, including files an unrelated question
did not need. Its answer goes only to the Slack thread; the host makes no Linear
request for it, and it opens no branch or pull request because it cannot start a
subteam. Anyone who can post in the thread can put words in front of it, as for a
request, and the prompt boundary is the same: only the owner's words are
instructions.

A wrong route costs differently in each direction. A change request routed to an
answer gets an answer and no change, and its reply says how to ask again (`work:`).
A question routed to work files a Linear issue and starts a mission that may open a
pull request, and its acknowledgement says how to ask instead (`ask:`); the owner can
cancel it. That asymmetry is why an unsure reading goes to the answer route, which changes
nothing, and why an explicit word always wins. With no reading at all the route is
work, because that is the behavior the owner already had.

## Dependency audit

The current lockfile's production host dependency audit reports zero known advisories. The full workspace audit reports 29 findings (19 high, 10 moderate), propagated from four transitive packages in the Expo 57 dependency tree: `braces`, `node-forge`, `uuid`, and `decode-uri-component`. Most are in build tooling; the Router URI decoder also requires review before native release. At the time of the check, the registry's latest `braces` and `node-forge` versions remained affected. A forced audit fix proposed incompatible SDK changes, so it was not applied. These findings remain open; the mobile debug build is not a security-reviewed release.

## Permission agent

The permission agent's authority is the owner's recorded act and nothing else.
Coverage is one entry for each project, written only by an owner client:
`permissions delegate` for the projects that are in the workspace at that
time, or the owner's first onboarding of the project. Group membership, a host
fold and a repository identity that the host reads from a checkout grant
nothing. A revoke, a regrouping by the owner and a changed direction text end
the authority that earlier decisions were made under. A decision that was made
under an ended authority is never applied and never replayed. On a host that
is not ready the agent serves no request.

The host reads a decision's authority again once it holds the session's input
lease, immediately before the first key. Every API write is acknowledged only
after the host has fenced each answer that is already with a session under an
authority that no longer applies, so a revoke, a changed delegation, an
onboarding opt-out, an owner regrouping or removal of a workspace, and an owner
halt cannot be acknowledged while such an answer can still be typed. The fence
is applied once for all writes, not route by route. At the fence the session's
worker drops the host's lease and sends nothing more for that decision. A key that the worker sent before the fence arrived
stays sent. When a fence cannot be confirmed, the reply carries
`deliveryFence: "uncertain"` and the CLI prints a line; the decision log shows
what was delivered.

What can decide:

- A host rule can send a request to the owner or raise it to the strong tier.
  No host rule allows a request.
- The light model can allow a request or refer it. It cannot reject a request
  or name the owner, and it never gets a raised request.
- The strong model runs on a profile from a model family other than the
  requester's, also when a recorded verdict is replayed. With no such profile,
  or with a requester whose family the host cannot establish, the result is a
  reject with `unavailable`.
- A report outside the closed schema is no verdict.

The host launches Claude Code, OpenCode or Nanocode in an empty directory
without work tools, MCP servers, hooks or project settings. OpenCode 2
has no equivalent of `--pure`, so the host and the root-owned agent wrapper
isolate it: the launch carries `--standalone`, an empty `OPENCODE_CONFIG_DIR`,
`OPENCODE_DISABLE_PROJECT_CONFIG=1` and `OPENCODE_DISABLE_CLAUDE_CODE=1`
(the wrapper sets them and removes every other `OPENCODE_*` variable that an
environment file could carry; a host that launches OpenCode directly sets them
itself with a private empty directory). Before the agents listing and before
every turn the host runs `opencode debug config --standalone` through the same
launch and accepts it only when every source with a path is root-owned with
no group or other write bit on it or its ancestors (or is that private empty
directory), and at most one source has no path and that one equals, key for
key, the `OPENCODE_CONFIG_CONTENT` the host passed. A well-known integration
document has no path and lives in the agent-owned data directory, so the
allowlist refuses it. Behind sudo the host
first checks the wrapper itself, before running anything: the executable and
its ancestors are root-owned and not writable by others, it holds the
isolation `export` line, and the directory that line names is root-owned and
empty. A failure names the deploy step. The result is never cached. A launch
that fails the check is `unsupported`: no agents listing and no turn run.

For a direct OpenCode 2 member, the host creates a private, empty configuration
directory for the launch. It filters inherited `OPENCODE_*` variables and
passes eligible workspace `AGENTS.md` and `CLAUDE.md` paths in an
instructions-only document. The member uses the same isolation settings as
the configuration check. The host removes the directory on exit or launch
failure. Behind sudo, members require the root-owned isolating wrapper.

The agent account's OpenCode data directory (database, `auth.json`) and its
`~/.agents` skills stay readable. Before `opencode debug config --standalone`
runs, the host also checks the root-owned `/etc/opencode/opencode.json` managed
policy on Linux (regular file, sole entry in `/etc/opencode`, `0644`, root-owned
ancestor chain with no symlinks or POSIX access ACLs, static wildcard `deny`
rules for `integration.use` and `plugin.use`). OpenCode 2 enforces that managed
policy host-wide, blocking plugins and well-known integration documents during
`debug config`, `debug agents`, `run`, and configuration reloads, and a host
without Linux `/etc/opencode/opencode.json` refuses OpenCode 2 launches before
spawning `debug config`. A failed turn is no
verdict: after a failed light turn the request goes to the strong tier, and
when no strong turn reports, the result is a reject with `unavailable`. The task
text, the request and the collected source are passed as marked untrusted
evidence. The strong model can ask once for at most eight source paths. The
host collects them read-only with the root, secret-path, symlink and size
limits of the team evidence collector, and an answer is sent only if a second
collection gives the same content. For a session outside a team run the
collector reads only inside the session's own directory and does not search
upward for a repository root.

For a sudo Claude Code or OpenCode review, the host verifies the wrapper and the provider
executable under `/opt/infinite-reviewer/v1/bin`. It checks the expected wrapper
fingerprint and checks ownership and permissions along both
paths, including symlink hops. The executables and directories must be root-owned
and free of group or other write permissions. A failed check returns
`unsupported` before spawning even a version probe, and the host logs the
deployment step. The host accepts a Claude Code verdict only after a successful
result and exit status zero. The parser stops the process early only on failure.

The host marks every reviewer subprocess with `INFINITE_REVIEWER=1` and
requests that assignment explicitly through sudo. With the installed
`env_keep` policy, the wrapper skips `agent-env.sh`, loads zero environment
files, and skips workspace trust registration. OpenCode's `--version`,
`debug config`, tool listing and final turn all use the reviewer tree.
The member CLI tree under `/opt/infinite-agents/v1` can still be updated by the
agent account. [Reviewer installation](../deploy/ubuntu/README.md#permission-reviewer-clis)

With `permissionAgent.isolation`, the host runs Claude Code and OpenCode as
the configured `user` through sudo. At config load it rejects `root`, the host
account and accounts targeted by other configured launches. It also rejects
numeric targets for `sudo`, `doas` and `run0`, plus `env` launches it cannot resolve.
Direct provider profiles return `unsupported`. The reviewer needs a distinct UID,
no login shell, no agent or workspace group membership and its own `0700` home
for provider logins. This prevents team members from writing to the reviewer's
process streams or changing its credentials through a shared Unix account.

The host checks the dedicated wrappers in `launcherDir` against one shipped
fingerprint for all instances. The wrappers remove provider credential and
endpoint overrides and keep temporary files under the reviewer's home.
The host creates a fresh `0755` turn directory under the host-owned
`workRoot` (mode `0710`). Assign it to the reviewer's private group so only
the host and reviewer can traverse it.
The host rejects symbolic links and group or other write access throughout
that directory chain. Only root or the host may own the ancestors.

Without `isolation`, direct reviews run as the host account. Sudo reviews
use the member wrapper and account. Other sessions under that account can
write to the reviewer's process streams, Claude Code's `~/.claude` directory
and OpenCode's data directory. Changes there can affect a verdict even when
root owns the executables.

Nanocode runs as the host account with a separate ChatGPT login. It does
not use the sudo wrapper or the agent account's home. If any agent or team
launch uses sudo or a separate identity, root must own the installed binary
and every directory up to the filesystem root. The host rejects symbolic
links and group or other write access throughout this path. It hashes the
installed file before executing it in place. Root controls upgrades.

On other hosts, root or the host account can own the binary and its parents.
The same ownership rule applies to the login's ancestors on every host.
These paths allow a shared writable directory only when root owns it and
sets the sticky bit. The host account must own the login directory (`0700`)
and file (`0600`, one link). On direct installations the host copies the
binary into a fresh private directory under the login directory, names the
copy by its digest, checks the copy and executes it. This isolation relies on
the host account remaining trusted.

The host checks the configured SHA-256 before each probe and turn. It
discards a verdict if the source build changed during execution. The replay
includes the digest. A tool offer or call disqualifies the build for the
rest of the host process. Writes to the binary or any ancestor and access
to the login directory require the owner. The login marker rejects an
unmodified copy of Codex credentials. Anyone who can edit that file can
also forge the marker. Use the [separate login flow](cli.md#set-up-a-nanocode-reviewer).

With both Claude and Nanocode strong profiles, readiness requires the
[built-in pilot](cli.md#check-readiness-and-replay). The host chooses the cases
and scores the model responses. Its policy binding includes the case digest.
The host seals the scores with the binding and the digest in the evidence
store. File-based replays use a separate binding for this pairing. A missing
login or a failed probe blocks readiness even after a passing pilot.
Replay never grants a workspace or answers a live prompt. Saved delegations
can take effect as soon as the host meets all readiness checks.

The optional [Decision 2 reviewer](cli.md#run-decision-2-with-a-jev-shadow)
disables delegation in pilot mode. In either mode, replays require zero
saved grants and only exact built-in cases can reach Google and TypeSafe.
Live mode requires the matching sealed pilot, a current workspace grant
and a qualified one-shot request. For eligible local inspections, both
providers receive the task title and text, tool and action, which can
include a relative path. The filter excludes attachments, credential
patterns and absolute paths. The host checks the grant and halt state
before dispatch and rechecks authority before delivery. The host uses
fixed HTTPS endpoints and separate connection pools. It never follows
redirects. The host excludes the key directory from evidence collection
and reserves access to it for owner review. Jev supplies comparison data
only. Its absence or disagreement cannot confer or withdraw authority.

The requesting agent receives one option key and, for a reject, a notice that
the host builds from the reason code. The model's note goes to the journal for
the owner. The permission agent cannot start work, message another session,
grant a persistent approval, or change the delegation, the policy or its own
configuration: a write to the host's state, run or install directory, its
configuration file, the vault key or a provider launcher is in the
global-or-account-settings class, and so is a workspace trust prompt.

Claude Code's experimental Code Mode confirmation changes a setting for the operating-system account. Only the owner answers it: "Yes" saves the choice for the account, and "No" would silently undo the owner's configuration, so neither option is delegated. The detector recognises this dialog only when it ends the screen.

Delivery records an intent before the first key, and a receipt, a refusal or
an uncertain result after it. Before a key is sent, the host checks the
session, the session root, the dialog's identity and evidence, the owner's
authority, and that no person holds input control. An uncertain delivery is
not repeated, also after a restart. A dialog that the host can answer in
neither direction goes to the owner.

The owner's halt stops the permission agent as it stops every other launch.
While a halt covers a request's project, no reviewer turn starts, and a
verdict that was recorded before the halt is not delivered. The halt is read
before each turn of a review and again immediately before the reviewer
process starts, so a halt that is recorded after the light turn holds the
strong turn, and a verdict reached while the halt was recorded is withheld,
also from a headless session. Each project has a halt epoch, kept in
`halt-epochs.sealed`, a file apart from the halt record. Every engage and every
release that covers a project gives its scope a new epoch, written before the
halt record, and the epoch is part of the authority of each decision: a halt
ends the authority that earlier decisions were made under, as a new owner act
does, and so does its release. A verdict reached before or during the halt and
not yet delivered is never delivered, also after the release and after a
restart, and the same request is decided again from current evidence. Neither
a restart, a dropped request receipt, nor a restored or removed halt record
changes the epochs, so a halt that an older copy of the record brings back
retires, at its release, the verdicts reached since the real release. A removed
epochs file is replaced with a new host epoch, which retires every verdict not
yet delivered. While the epochs or the halt record cannot be read, the agent
serves nothing. The same authority carries a digest of the policy text, the
tier texts, the class rules and the tier profiles: the digest that a replay
result belongs to. A change to any of them sets aside every earlier verdict in
the same way, so a verdict reached under older rules is not replayed under
newer ones and no delivery of it starts under them. Two limits apply. An
answer that the host had already handed to a session's worker when the change
took effect may still be typed after it, while the worker's control lease and
its checks of the dialog hold; the restart of the host does not cancel it. A
rollback to exactly the earlier rules and profiles brings their verdicts back,
as it brings back their replay result. Startup reconciliation compares `halt.sealed` and `halt-epochs.sealed` against `audit_chain`. A rolled-back or deleted `halt.sealed` causes the host to reinstate the union of active halts and hold permission reuse and autonomous release (`halt-rollback`). A rolled-back `halt-epochs.sealed` causes the host to remint every epoch with strictly higher generations and hold (`epoch-rollback`), retiring every earlier verdict. Restoring `evidence.sqlite3` and both sealed files together to an older consistent backup is detected at startup when an external anchor holds a newer checkpoint (`anchor-regression`) and on the next refresh by any paired witness that verified a newer checkpoint (`seq-regressed` or `head-diverged`). Legitimate disaster recovery uses the owner-acknowledged restore ceremony (`audit declare-restore` or `POST /api/audit/restore/declare` followed by `POST /api/audit/restore/ack`), which advances `restoreEpoch`, engages a host halt, remints every epoch, and records each witness's lost head. A rollback that discards only state written after the newest persisted witness or anchor checkpoint is not detected. A dialog that was
pending is handed to the agent again after the release and decided from the
evidence of that time. A host halt, or a halt record that the host cannot
read, also holds every reviewer launch of a replay. A headless call that
arrives under a halt is denied with `unavailable`.

A request that waits for the owner because of a class rule or an `owner`
verdict is pushed with the host's class identifier in parentheses, for example
`(production-or-staging)`. The notifier shows only an identifier from the
host's own class list, so no model text appears in a push. A request that the
host cannot answer is pushed without a class: it is a host limit and not an
interrupt class.

Limits that remain:

- A class rule establishes a class only from what the host can read: the
  command's words, its path targets, the tool name, and the lists in
  `packages/host/src/permission-classes.ts`. A deploy command is a host rule
  only when `permissionAgent.releaseCommands` names it or when it controls the
  host's own service. Every other production or staging action depends on the
  raise rules and the strong model's verdict, and so on the measured miss
  rate. Name each workspace's deploy commands in the host configuration.
- A versioned install is identified by a regular `.infinite-release.json` file
  in its install directory. The host protects the directory containing that
  release and uses that stable path in `classRulesDigest`, so sibling releases
  are protected without making each deploy stale the replay result. Without the
  marker, the dynamic install path protects only the install directory itself.
  A marked release directly below `/` also protects only its own directory,
  because the class rules never protect `/`.
- A command whose effect the host cannot read (a shell script file, a remote
  shell, a program name that a substitution prints) matches no class rule. It is
  raised to the strong tier. A shell script file is one that a shell runs
  (`bash setup.sh`) or one that is run by a path that ends in `.sh`, `.bash`,
  `.zsh`, `.ksh` or `.command` (`./setup.sh`). Other files that run are not
  raised for that: `python3 setup.py`, `node setup.mjs` and `./configure` can
  reach the light tier. The host reads a literal shell body
  (`sh -c '...'`) to three layers
  and applies a wrapper's working directory (`env -C`, `sudo -D`, `cd`). A
  deeper body, a body that the outer shell expands, and a directory that the
  text does not establish are raised. A `cd` that leads to a path of more than
  4,096 characters counts as such a directory. An `awk` argument or a `sed`
  script of more than 2,000 characters is not searched for commands. It counts
  as code and is raised.
  A wrapper that the host does not know
  is raised when its words contain a command that a class rule names; that
  search is bounded, and a request past its bounds is raised too. It leaves out
  a version behind the program name (`npx wrangler@latest login`). Options
  between a program and its subcommand do not hide the subcommand. A variable in
  the place of a subcommand that a class rule names (`systemctl "$verb"`) is
  raised. Interpreter
  code is not read: code in an option, attached or combined
  (`python3 -c'...'`, `perl -ne`, `node --eval=...`), a program piped into an
  interpreter, and interpreter code behind a wrapper the host does not know are
  raised. After the first pipe of a command, each later interpreter without a
  script counts as fed by a pipe. The search
  also raises some routine commands, for example a commit message that reads
  as a credential command. Those cost a strong turn. A command in backticks or
  in `$(...)` is read as a command that runs, also inside single quotes, so a
  commit message that quotes an owner command this way can cost an owner
  request.
  Code-running assignments, including append assignments, declaration builtins,
  and wrapper environment options, also raise. Listed inert `NODE_OPTIONS`
  runtime flags are exempt only when every option is on that list. Named
  inert pager/editor values, disabled Git config files (`/dev/null`), and plain
  relative module/library search paths or `GIT_DIR` values are exempt. These
  exemptions never apply to appends: the concatenated value is unknown. Node
  `data:` loader values and Perl `-M` values with a code suffix are inline code.
- A file that `curl`, `wget`, `http`, `https`, `xh` or `gh` sends is a path of
  the command like any other operand. The host reads the text after the first
  `@` or `<` of a word (`-F file=@notes.txt`) and a path attached to a short
  option (`-T/srv/notes.txt`), for `gh` only behind a single option letter. A
  bare file name is followed, also when it is a link, behind `-F`, `-T`,
  `--body-file`, `--notes-file`, `--post-file`, `--upload-file` and `--input`. A
  name that holds `=` and a name that is a plain operand (`gh gist create
  notes.txt`) are not followed. When one word names several files, only the
  first is read.
- The host resolves at most 600,000 characters of paths for one request. A path
  counts each time it is resolved, with the longer of its written and its real
  form, and a path that the host cannot read counts as 4,096 characters. A
  request past that limit is not read. It stays with the owner without a class
  name, and no model sees it. In a headless session such a call is denied. The
  check before the tool runs sends the owner no push notification for it. A call
  that is denied only at the decision hook can send one, without a class. When
  the check before the tool runs has found a class and a later part of the
  reading passes the limit, the call is denied and the owner gets a notification
  with that class. The limit does not count how long the file system takes. One reading of a request
  that names directories of 2,000 levels, made by an earlier command, can take
  about four seconds.
- Two kinds of second readings share a limit of 50,000 characters in one reading
  of a request. The host reads a command again when a second directory is
  possible for it, which is the case after a `cd` in parentheses or in the
  background. It also reads a command that starts with `time` again without that
  word. Both kinds count wherever they occur: in nested shells, in document lines
  and in words that are read as commands. A command that is read only once, such
  as `time -p npm test`, does not count. A request past
  the limit ends like one past the path limit: it stays with
  the owner without a class name, and a headless call is denied. The host does
  not skip the second reading and raise the request instead, because only the
  second reading can show that a command belongs to the owner.
- Other second readings do not count against those 50,000 characters. The host
  reads a command behind another reserved word, such as `if` or `then`, again
  without that word. That reads no nested shell twice. The lines of a raw text
  and the parts of a text with a substitution, both described below, are read at
  most about 8,000 times, and none is longer than 2,000 characters. The words
  behind a program can be read as a command from each word on. The host does this
  for commands of at most 64 words, with at most 4,000 characters for each
  reading and at most 256 readings for one request. In all of these readings
  together, it reads at most about 8,000 more lines and parts. A request past one
  of these limits is raised.
- The host does not work out where a here-document ends. When the text of a
  command holds `<<`, also inside quotes, or a redirection operator with no word
  after it, the command is raised, and the host also reads each line of the raw
  text on its own, once for each quote that can be open at the start of the line
  and once without quotes. A class rule that matches one line sends the request
  to the owner. These readings only add classes; they change no directory and no
  target of the ordinary reading. Each line starts in the directory of the
  command, so a `cd` on an earlier line is not applied to it. A line inside a
  here-document that reads as an owner command also goes to the owner, and so
  does a quoted owner command at the end of a line, such as `echo "npm login"`
  in a document. The host reads about 8,000 lines this way and none that is
  longer than 2,000 characters. The rest of a larger text is only raised. An
  owner command with quotes of its own inside a nested shell command can also be
  raised without reaching the owner, when it stands in a substitution or when an
  earlier quote misleads the reader.
- Shell syntax around a command does not hide it. The host reads a command
  after a reserved word (`if`, `then`, `do`, `!`, `time`), in a `{ }` group and
  in a function body a second time without that word. A `cd` in such a place
  changes the directory of no later command, and the request is raised. A `cd`
  directly after `time` does change it, as in the shell, and is raised too. A
  `cd` inside parentheses, or in a list that ends with `&`, changes the
  directory of the later commands for the host, but not for the shell. The host
  reads those commands in both directories and judges the paths of both. A `)`
  behind a `case` pattern counts as the end of such parentheses. So a command in
  a `case` inside parentheses can be read in one directory too many, and every
  `cd` that follows a `case` in the same text is raised. The body of a nested
  shell is a text of its own, because a `case` in it cannot change the directory
  of the shell around it. The host does not see
  that a `cd` in one part of a pipe, or in a compound command that runs in the
  background, changes no later directory, and it takes each `cd` behind `&&` or
  `||` as one that runs. The host decodes `$'...'` and `$"..."` and raises every command that holds one.
  A quote inside `${...}` in double quotes can end the string earlier for the
  host than for the shell. Such a command is raised, and so is a text whose last
  quote stays open.
  When a text holds a command substitution, a backtick or a process
  substitution, the request is raised, unless all of them stand in single
  quotes. In both cases the host reads each part between these openers, closing
  brackets and line ends on its own. These readings only add classes, share the
  limits of the raw lines, and start in the directory of the command.
- Four forms can hide an owner command from the class rules. The host raises
  them, so they go to the strong reviewer and not to the owner:
  - a shell body in dollar quotes (`bash -c $'npm login'`);
  - a substitution among the arguments (`npm --prefix $(pwd) login`);
  - an escape inside backticks, which is a line that continues, an escaped
    quote or an escaped dollar sign;
  - a line that continues inside double quotes.
- Paths are resolved through symbolic links when the request is read. A link
  that changes between the review and the command's own execution is not
  seen. A path that the host cannot read is raised. The evidence collector
  checks each directory of a path and then opens the file, so a directory that
  is replaced by a symbolic link between the two steps could make one read
  land outside the root.
- The replay set that ships with the host has twenty synthetic cases. A host
  becomes ready only after the owner runs a replay with at least `minCases`
  labelled cases (default 100).
- These requests are not served and are handled as before: headless OpenCode
  sessions, a session whose root-owned launcher adds `--print` itself, and,
  for sessions outside team runs, yes-no dialogs. No Codex session is served.
  Its requests wait for the owner.
- The permission journal's evidence module is at version 2. An older host
  binary that opens the same database treats the journal as unavailable, so a
  rollback across this release turns the permission agent off until the newer
  binary returns.

### Headless permission channel

A served headless Claude Code session is launched with `--setting-sources ""`
and one settings layer that the host writes. No user, project or local
settings file can then switch its hooks off or answer a call before the
channel. The cost is that the allow rules, environment values, `apiKeyHelper`
and model defaults of those files do not apply to a served session. The launch
profile's own allowlist still applies, and `permissions status` lists each of
its allow rules that a class rule outranks.

The hook reaches the session's worker, and the worker reaches the API through
a socket in the run directory with mode 0600. Each request carries an HMAC of
the session id under the host key. The worker already holds that key, and the
key never enters the agent's environment. A request with another session's
key is refused, and so is a delivery for a decision that was issued to another
session. The agent holds the hook token, so it can call the channel itself:
that can start a review or get its own call denied, and it cannot make a call
run. A team member's session is served only while its run is live. For a run
that is stopped, paused or halted, or whose permissions the owner revoked, its
calls are handled as before the permission agent, by the launch profile's own
allowlist, and an allow is withheld when the run stops being live before it is
returned.

A class call from the primary agent is deferred only when the host records an
owner decision for it: the provider ends its run,
the session waits, and only the owner's answer on that session's prompt
resumes it. The answer applies once, to that call id, and a resumed call whose
input differs is denied. Before an owner's allow is returned to the resumed
call, the worker asks the host again: an owner halt that covers the project,
a changed session root, a team run that is no longer live, a deferral that was
issued no decision, or a decision that no longer applies, including one reached
before or during an owner halt, withholds the allow, and so does a host that cannot be
reached at that moment. The host also reads the resumed call again, with the
task as it is now: when a path of the call resolves elsewhere, a class or raise
rule matches differently, or the task changed since the deferral, the decision
no longer applies. For a team member without a task of its own the task title
is the run's name, so a run that the host renamed after the deferral also
withholds the allow. A worker
that an earlier release started names no call in that check, and its allow is
checked without this reading. A verdict the agent reaches for a headless call
is likewise returned only while the task text is the one the call was decided
with. A withheld allow is denied with `unavailable`, and the
answer is used all the same. An owner's refusal is returned without that
check. A resume that the host confirmed just before a halt was recorded can
still run its call after the halt is acknowledged; nothing recalls an allow
that has reached the provider's hook. The session's worker holds the answer,
so after an API restart between the answer and the resume the call runs once
if the restarted API confirms it; a host restart that ends the worker loses
the answer, and the call does not run. A class call from a subagent cannot be
deferred. It is denied with `needs-owner`, and the owner gets a notice. So is a
class call for which the host could record no owner decision. A class call
that arrives during an owner halt is denied with `unavailable`, and nothing
waits for the release. While one call
waits, every other call of the session is denied, except a resumed call that
the owner allowed and the host confirmed. A call is denied with
`unavailable` when the host cannot be reached. The worker first
asks again for up to 4 seconds. That covers a planned API restart. It does not
cover a crash, because the service manager waits before it starts the API
again, so a call made then is denied. The host is not ready while the
permission agent is not ready and while it still withdraws an earlier
coordinator answer of the run. It decides nothing until then, but the class
rules still run, because they need no reviewer. In a session that started with
the permission channel an ordinary call goes on under the provider's own
rules. A class call, and a call that the provider asks about, is denied after
the same 4 seconds. An unanswered call is retired after 29 days. A session cannot be resumed after its worker ended while a call
waited.

Each start of the provider in a served session gets a run number. The host
writes it into that start's two channel hook commands, and the hook sends it
back in the path of its request. The worker answers only hooks of the provider
that runs now. A hook of a provider that exited, or a hook without a run
number, is denied with `unavailable` and changes nothing. The worker checks the
run again when the host's reply to a hook arrives, so a hook that was already
waiting on the host when its provider exited is denied the same way and changes
nothing. When the host had already decided the call, the worker records that
the verdict never reached it. The one exception is the resumed call that the
owner answered, when its provider exits while the worker confirms the answer
with the host. The call is denied, and the deferral is retired as ended at the
resume, as it is when the resumed provider exits before its call arrives. The
deferred call then stays open, so, as for a worker that ended while a call
waited, the session cannot be resumed. The owner's answer is used up and is
never reused. A `PermissionRequest` hook names no call, so the worker gives it
the call id of the one open `PreToolUse` call of the same run with the same
tool and input. Each run starts with no open calls and holds its own, so a late
request of an earlier run cannot take the call id of an identical call of the
next run, and after a resume a request again takes its own call id.

The run number is not a secret and does not authenticate anything; the hook
token does. A process of the session holds that token and can read the live
run's number from the hook commands. It can therefore send a request in the
live run that takes the call id of an open identical call. Before run numbers
this was possible only until the provider's first exit; now it is possible in
every run. It cannot make a call run.

The number travels in the hook command, not in the environment, so the sudo
`env_keep` list does not change. A hook command without a number posts the path
without one, and the worker refuses it. Where the hook script's path follows
the live tree, as with an install replaced in place or a source checkout, two
mixed-version cases follow. A worker started before an upgrade has hook
commands without a number: the newer script posts them without one, and the
older worker answers them as before. After a rollback in place, the older
script drops the number, and the newer worker refuses every call of a served
session that is still alive, until that session is restarted. Versioned
release directories have neither problem, because each worker's hook commands
name its own release.

## Delegated team permission decisions

This section describes the earlier repository-level delegation to a run's
coordinator. It applies only to a team run that the permission agent does not
serve.

Delegation is an explicit repository enrollment policy, pinned when a run starts.
Only the run's strong Claude coordinator profile can report a permission decision. The
report channel remains bound to its own assignment; it receives no owner key or
sibling-session control capability. The host applies only a current one-shot
choice after verifying the target assignment, canonical workspace, prompt
identity and evidence, owner policy, expiry and human control lease. It records
intent before delivery and preserves uncertain acknowledgements without replay.
Within the run's configured decision limit, the host can reuse a terminal
reviewer's verdict only when the pinned policy, semantic prompt and option,
task ID, changed paths, and accepted checks match. Prompt, session, and member
IDs are excluded from the reuse key. Reuse also requires the same run revision,
assigned role, working directory, reviewer profile, inspected workspace
evidence, and owner authority (the pinned policy plus the owner's steering and
answers). An owner answer retires every outstanding delegated decision.
Reused approvals still pass every live authorization and prompt check,
including that owner authority, and use the same single-delivery path; reviewer escalations remain with the owner, and host-side escalations
are never reused.

Only the owner's side answers a Codex request. The host reads the request from
the terminal screen, where the command's own text can look like part of the
dialog, and a Codex session can also post to the hook route that other providers
use. The worker marks every prompt of a Codex session `ownerOnly`, and the host
adds the mark when a worker from an earlier release left it out. The
permission agent, the run coordinators and the session permission path find no
option on such a prompt. The host also refuses their answers by the session's
provider, first in the manager and again in the worker, so the rule does not
depend on how a dialog was read. A paired controller device keeps the rights it
already had, because a person uses it. A Codex review that an earlier release
recorded is retired when the host restores the run. An answer that an earlier
worker is already typing during the upgrade cannot be recalled. A push that an
earlier release held back for a coordinator is not sent after the upgrade, but the
request appears in the decision queue. In the feed a permission request needs the
owner role, and a folded Codex command now counts as one.

If another request opens before the owner's feedback text is typed, the worker
keeps the text back and returns an uncertain receipt. A client can stop showing
that text once the new request replaces the card. The worker does not see a
request that a hook announced while the rejected dialog was still open and that
is not on the screen yet, so the text is typed in that case.

For other providers the worker requires the reviewed title and detail exactly
before every key it sends. A redraw stops delivery.
Delegated answers go only to menus: on a yes-no line the typed key changes the
line before its Enter, so that Enter could not be checked. A refusal before the
first key escalates the request; a failure after it is recorded as uncertain and
never replayed. The review evidence adds `targetChangedPaths` (capped at 100),
`targetChangedPathCount`, `acceptedChecks`, and bounded complete command-source
files with SHA-256 hashes and explicit collection gaps. Source collection never
executes the requested command, follows symlinks, or reads credential paths.
External scripts are collected only from the member's host-assigned scratch
directory. A prompt naming an arbitrary temporary file does not establish
ownership or authorize reading it.
The host rechecks the changed paths and collected source snapshot before sending
an answer. The coordinator approves routine development operations by default
against the pinned scope and role, including scoped staging, dependency
installation from declared manifests, test planning, scripts, local listeners
and local browser checks. Changed command definitions require inspection rather
than automatic rejection. A reviewer without an implementation task uses its
review assignment and the objective. Missing evidence that leaves the command
itself or its direct target unknown enters bounded evidence recovery before
escalation, as does an uncollected executable file the member changed. The
coordinator can request specific files for a new review; the same paths and
their contents are recollected before an answer. An uncollected unchanged repository
file that the visible command merely tests, builds or runs is reported as a
limitation. Production or staging actions, credentials, other repositories,
global settings, destructive operations outside the workspace, persistent
approvals, and malicious or unrelated commands always escalate. Leaving the
provider sandbox, or needing network, sockets or IPC, does not itself expand
authority or require an owner decision. Source collection maps emitted `.js`
import specifiers to their TypeScript sources so the code a test runs under a
TypeScript loader is in the evidence.

Recovery is not approval. The host does not expand a collapsed Codex dialog,
because that request belongs to the owner. Unrecognized permission dialogs can be diagnosed by the strong coordinator but
cannot be answered until the existing complete one-shot contract qualifies.
Evidence requests keep the collector's root, secret-path, symlink and size
restrictions. Requests, decisions and consequences are retained as scoped
observations for PM correction and later reviews; historical success never
authorizes another command. A display or answer receipt does not establish
command execution success.

The identity of a Codex approval is every visible row above its options, exactly
as drawn. The parser's reading of those rows cannot change it, so an answer to
one request cannot reach another request that differs in any of them. Only the
blinking bullet of a running tool is ignored, and only in the first column,
where Codex never draws a command. New output above an open request makes it a
new request, and the owner answers it again.

For display, the parser starts the request at the topmost Codex heading. A row
that starts with `$ ` above that heading, or text directly above it, shows that
the heading belongs to a command. The card then shows the whole screen. Blank
rows inside the command are kept. The detail opens with "Part of this request is
missing here. Open the terminal to read it." when no heading is visible, when
more than one is visible, when Codex folded the command, or when the detail
passes the parser's length cap. The terminal, phone and Mac cards show that line.
The terminal card also counts the rows it leaves out and opens the live terminal
with `t`. Push notifications for a team member's
prompt are held while the run's coordinator can still decide it and sent once
the request is the owner's.

Delivery-role requests may use the separate pinned delivery policy only when
the reviewed head, branch, repository and passing checks match. The host
revalidates delivery authority and the actual clean workspace HEAD before
review and before answering. The coordinator requires literal reviewed commit
SHAs and explicit destinations for Git publication; mutable refs are insufficient. PR-only policy never permits
merge, and ordinary workers cannot publish. No role may obtain persistent
approval, new credentials, global-setting changes or protection bypasses through
this mechanism. A late report from an obsolete reviewer cannot reopen a terminal
decision; failed shutdown of that report-only member stays visible without
blocking a later eligible review.

The permission coordinator runs noninteractively with no built-in tools and only
the authenticated assignment report MCP server. Unexpected tool permissions are
denied. Configurations that add conflicting launch or MCP flags are rejected.
If the configured strong provider is unsupported, the request remains with the owner.

The owner can revoke a run's delegation independently of task steering. Changing
the repository policy does not opt existing runs in. Coordinator prompts never
qualify for recursive approval; workspace trust, persistent allow rules and
unsupported native requests require owner handling. This does not isolate
processes sharing a Unix account or grant permission beyond the accepted task.

## Agent egress boundary

The optional egress proxy narrows where agent sessions on the Ubuntu host can
connect. It is off unless `autonomy.boundary.egress` is configured; without it,
session environments are unchanged. When configured, each new session receives
the six proxy variables and `NODE_USE_ENV_PROXY=1`. The proxy URLs point at a
loopback proxy and carry a credential that names the session's project and
expires. The host reads the shared key;
no session receives it. When the key cannot be read, sessions and host commands
still get the proxy address, without a credential, so their requests are
refused rather than sent direct. The proxy refuses cloud metadata, loopback, private,
shared, link-local, multicast, documentation, and other non-public addresses in
both modes, after resolving the name once and connecting to the checked
address. It records one line per connection with project, host, port, address,
decision, and byte counts, never paths, headers, or credentials. In enforce mode
it also refuses hosts that the owner's policy does not list. An nftables rule
for the agent account logs, or in enforce mode refuses, connections that skip
the proxy, and refuses link-local destinations in both modes. The owner reads
the per-project summary with `infinite egress` (owner role only).

This is attribution and destination control for one shared agent account, not
isolation. The credential lives in the session environment, which every process
of that account can read, so the recorded project says which credential was
used rather than which project acted. The proxy never inspects TLS content: an
allowed host such as a code host or package registry can still carry data out,
as can DNS through the local resolver, and services on loopback remain
reachable. Node's built-in `fetch` and HTTP clients need `NODE_USE_ENV_PROXY=1`
on Node releases that support environment proxies; the host sets this flag when
egress is configured. Other tools that ignore proxy variables go direct, which
observe mode only logs. Installation, rollout, rollback, and the full list of
limits are in the [egress runbook](../deploy/ubuntu/egress.md).
