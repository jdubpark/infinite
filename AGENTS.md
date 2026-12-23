# Agent instructions for Infinite

Infinite is a persistent agent host with a React Native phone app, a native Mac app, and a laptop CLI. This file applies to every AI coding agent and assistant working in this repository. `apps/mobile/AGENTS.md` adds Expo-specific rules for that directory.

## Never commit private, personal, or machine-specific information

This repository must stay safe to publish. Nothing that identifies a person, a machine, an account, or a deployed host belongs in code, tests, fixtures, docs, plans, specs, comments, or commit messages.

Do not write any of the following into a tracked file:

- **Local filesystem paths.** No home-directory paths such as `/Users/<name>/…`, `/home/<name>/…`, `~/Library/…`, or `~/Projects/…`, and no temp or scratch paths from the machine you are running on. Use repository-relative paths, or a neutral placeholder such as `/home/dev/projects/infinite` when a test or example needs an absolute path.
- **Personal identifiers.** No real names, usernames, account handles, email addresses, phone numbers, or machine names. This includes handles embedded in app, bundle, or package identifiers.
- **Infrastructure identifiers.** No real IP addresses, hostnames, tailnet or VPN names, SSH host fingerprints, disk or volume UUIDs, release hashes, cloud account or project IDs, or instance names. Use placeholders such as `SERVER_PUBLIC_IP`, `HOST.YOUR-TAILNET.ts.net`, and documentation ranges such as `192.0.2.0/24`.
- **Secrets.** No tokens, device keys, API keys, passwords, private keys, push tokens, or credential file contents, and no instructions that point at a specific private credential file on someone's machine.
- **References to private work.** No paths into other private repositories or projects on the author's machine, and no content copied from private conversations, personal settings, or personal agent configuration.
- **Hardware and environment details that identify the author's machine**, such as an exact laptop model. Give only the figures a design argument needs.

The same rule applies to captured material. Terminal recordings, screenshots, logs, hook payloads, and command output used as fixtures or evidence must be redacted before they are saved in the repository.

When a document needs to say that private material exists, say where it lives in general terms, for example "recorded privately, outside this repository". Do not name the location.

### Before finishing any change

1. Read your own diff for the items above, including generated plans, specs, and reports.
2. Run a scan over what you are about to commit and resolve every hit that is not a documented placeholder:

   ```sh
   git diff --cached | grep -n -I -E '/Users/|/home/[a-z0-9_-]+/|~/(Library|Projects|Documents|Desktop)|\.ts\.net|SHA256:|BEGIN [A-Z ]*PRIVATE KEY|([0-9]{1,3}\.){3}[0-9]{1,3}'
   ```

   Loopback and documentation addresses (`127.0.0.1`, `10.0.2.2`, `192.0.2.x`) are expected hits.
3. Keep runtime state, keys, and local receipts in ignored locations (`.local/`, `.env`, `credentials.txt`). Never force-add an ignored file.

If you find existing private information while working, remove or replace it and say so in your summary. Do not leave it because it was already there.

## Working in this repository

- Use the configured Linear team as the source of truth for product tasks,
  bugs, scope, and resolution. Reuse the relevant issue; keep implementation
  findings and verification evidence there instead of maintaining a second
  backlog in repository documents. Keep workspace URLs and issue bindings in
  private runtime configuration, outside tracked files.
- Record actual progress in Linear. Passing checks and agent approval mean
  ready for review; they do not prove merge, deployment, or product impact.
  If Linear access is unavailable, report the unsynchronized work explicitly
  and preserve its request identity rather than inventing a completed update.

- Run every test and test environment on InfiniteBox or another enrolled owner-operated cloud runner. This covers focused tests, lint, typechecks, builds, browser sessions, Docker, and native simulators in every worktree and agent harness. Local work consists of editing, Git, dispatch and reading results. A Sprite that the team host forks from the project's golden image is also an enrolled runner, for the configured checks of a team run only. Workstation commands still use `scripts/cloud-check.py`, which dispatches to enrolled SSH runners.
- From the checkout, use `npm run check` for host or shared-package work. For individual commands use `python3 scripts/cloud-check.py -- COMMAND ARG...`. The runner captures this worktree, installs the locked dependencies, and returns the command's exit status. Keep the receipt with the result. If the runner or a required tool is unavailable, report the check as blocked.
- For mobile work also run `npm run lint -w @infinite/mobile` and `npm run typecheck -w @infinite/mobile`. Xcode, Swift desktop checks and iOS simulators need a dedicated owner-operated macOS environment. Report them as blocked until one is provisioned. See [cloud verification](README.md#cloud-verification).
- New durable state logic gets a seeded simulator. This covers a record the host writes and reloads, a request receipt, and any state machine that must survive a restart. The simulator generates operations and faults from a printed seed, checks named invariants after every step, and has one mutation per invariant that it must catch. Extend an existing simulator when one covers the module (`tests/outcome-projector-sim.test.ts`, `tests/search-engine-sim.test.ts`). Keep example tests for behaviour a simulator cannot reach, such as a real process or a real socket. Do not delete an existing test to make room for one.
- Compare a rewrite or a port with the code it replaces on generated inputs before the old code is removed. State improvement work as a measured baseline, a numeric target, and the command that measures both.
- Read a test file's result from its exit status, not from the `# tests` count. With `--test-force-exit`, Node can end a file's process before its last reports reach the parent, so the count can run short while the exit status still covers every test. `npm test` does not pass the flag. To show that a particular test ran, find its name in the output, or run the file without the flag under a `timeout`.
- Product, design, and protocol context: `PRODUCT.md`, `DESIGN.md`, `docs/architecture.md`, `docs/security.md`.
- To run a disposable host, read its state, and capture evidence, follow `.agents/skills/verify-infinite/SKILL.md`. `.claude/skills/verify-infinite` is a link to that directory for Claude Code. Edit the `.agents` copy.
- When you review a change, also apply `REVIEW.md`.
- Do not weaken the honesty rules in `PRODUCT.md`: the host never infers task completion or approves a provider permission on its own. A separate permission agent may decide current one-shot requests only under the owner's recorded workspace delegation, with guarded delivery; it never decides its own request, and the owner's five interrupt classes always need the owner's own answer. Until the earlier repository-level delegation is removed, a strong coordinator may decide current one-shot requests of a team run that the permission agent does not serve, only under explicit owner delegation, with recorded scope and guarded delivery.

## Writing

These rules apply to the prose every agent writes for this repository: docs, decision records, plans, specs, skills, commit and pull request text, Linear updates, and summaries for the owner. They remove the patterns that mark text as machine-written.

- Lead with the outcome, finding, or decision. Name the file, command, number, or date that supports it.
- Write whole sentences with their articles and verbs. Put one idea in each sentence. Use active voice and name the actor.
- Use the plain word: "use", not "leverage" or "utilize". Replace an adverb with a number or a mechanism. Hedge a claim once at most, and only when the uncertainty is real.
- Use one name for one thing and repeat it. Do not rotate synonyms.
- Cut a sentence that could appear unchanged in another project's documents. Replace it with a fact specific to Infinite, or delete it.
- Do not write "not X, but Y" contrasts, trailing "-ing" commentary such as "highlighting..." or "ensuring...", groups of three chosen for rhythm, or a colon before a dramatic reveal.
- Do not use metaphors, aphorisms, or figurative nouns such as "flywheel" and "north star". Write the literal phrase.
- Do not attribute a claim to unnamed experts or studies. Name the source or cut the claim.
- Do not open with praise or agreement. Do not close with a recap or an offer such as "Let me know if". End on the last concrete point or the next action.
- Use no em dashes, en dashes, or hyphens as sentence punctuation. Use a period or a comma.
- Use sentence case headings and straight quotes. Use bold and emoji only where they carry meaning. Use a list only for parallel or sequential items.

When you edit text a person wrote, keep that person's meaning and voice. Fix errors and the patterns above, and leave strong sentences alone.

Read your own prose against this list before finishing any change.

## Repository summaries and architecture review

Use Jevcode's headless repository briefing agent for human-facing change summaries, substantial handoffs, and architecture review. The coordinator owns the brief; workers supply scoped evidence. Never invoke another briefing agent from within a briefing run.

Use it to compress agent activity into meaningful changes, explain system responsibilities and boundaries, rank critical code for human inspection, draw the system and change diagrams, and identify constraints that should guide subsequent agent work. Prioritize permissions, session lifecycle, durable state, transport, provider adapters, and shared contracts when affected. Include important unchanged code and unresolved architectural questions.

Configure `JEVCODE_ROOT` outside the repository to a built Jevcode installation on the execution host. Muse Spark 1.3 Contributor writes briefs through OpenCode, with DeepSeek V4.1 Flash as the fallback. Jev (TypeSafe System One) decides when a refresh is worth its cost, which sections are stale, and whether each claim's citations support it.

Briefs refresh automatically. Where the execution host installs Jevcode's Stop hooks, every Claude Code and Codex turn ends with a detached `jevcode auto` check that costs no model tokens when nothing changed. Do not run briefs routinely. At a handoff, or before writing a human-facing summary, request a refresh with your own session transcript and read the result:

```sh
node "$JEVCODE_ROOT/scripts/jevcode.mjs" auto --repo "$PWD" --log "$SESSION_TRANSCRIPT"
node "$JEVCODE_ROOT/scripts/jevcode.mjs" show --repo "$PWD"
```

For a forced full brief over an explicit range, set `REVIEW_BASE` to the comparison commit:

```sh
node "$JEVCODE_ROOT/scripts/jevcode.mjs" brief --repo "$PWD" --base "$REVIEW_BASE"
```

Run from the repository root. The base compares that commit to the current working tree; omitting it only reviews changes since HEAD. Add repeated `--focus` paths and `--log` files only for the assigned scope. Select logs explicitly; do not discover global histories. Keep reports and checkpoints outside tracked source. When the human says a brief was unhelpful, late, or wrong, record it with `jevcode feedback noise|late|wrong [--section NAME]`; Jevcode tunes its timing and claim checks from those outcomes. See the installation's `docs/repo-agent.md` for setup, state, data use, and collection limits.

Lead the human summary with the outcome, system shape, and at most five ranked review questions with source references. Follow with meaningful changes, check evidence, guidance for agents, and gaps. Separate observed code, agent claims, and inference; label proposed guidance as proposed. Historical check logs do not certify the current tree, and a generated brief grants no approval or completion status. Required checks and independent review still apply.

If OpenCode is unavailable, use `--runner codex`. If no allowed writer is available, use Jevcode's `prompt` or `context` command with the approved reviewer. If Jevcode itself is unavailable, report that gap and use the same brief structure directly. Do not install credentials, change provider configuration, or bypass permissions to produce a summary.

Cloud sessions on the host get the same briefs from the host's repository-briefing runtime, which drives `jevcode auto` per session and serves the result at `GET /api/sessions/:id/summary`. Read [repository briefings](docs/repository-briefings.md) when configuring that runtime or inspecting its output.
