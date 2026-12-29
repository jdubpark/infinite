#!/usr/bin/env node
import { handleClientCommand } from "./client.js";
import { handleBareTtyEntry } from "./tui-bridge.js";

const cliArgs = process.argv.slice(2);
const isInternalService = (process.argv[2] === "--laptop-service" || process.argv[2] === "--sync-service") && Boolean(process.send);
if (!isInternalService && !(await handleBareTtyEntry(cliArgs)) && !(await handleClientCommand(cliArgs))) {
  console.log(`Infinite — cloud sessions in your native terminal

infinite pair https://HOST --token-file FILE
infinite pair https://RELAY_ORIGIN --machine MACHINE_UUID --token-file KEY_FILE [--access-id ID --access-secret-file FILE] [--project ID]
infinite cmux [native workspace/terminal commands]
infinite claude|codex|grok|opencode|antigravity [native flags and prompt]
infinite --project ID --title "Task" codex [native flags]
infinite --detach codex [native flags]
infinite --laptop [--include DIR] codex ["Initial prompt"]
infinite --local-ui codex [supported native flags] "Initial prompt"
infinite --local-ui opencode [--model PROVIDER/MODEL] [--prompt "Task"]
infinite list [--json]
infinite resources [--watch] [--json]
infinite usage [projects|project ID|goal ID|models [--role ROLE]] [--json]
infinite usage repairs [--project ID] [--days N] [--json]
infinite usage interrupted [--project ID] [--days N] [--json]
infinite close SESSION_ID [--yes] [--takeover] [--json]
infinite projects [group NAME REPO_ID... | rename ID NAME | hide ID | show ID | primary ID CHECKOUT_ID]
infinite resume [session ID or unique prefix]
infinite monitor [session ID or unique prefix]
infinite recover SESSION_ID [--output NEW_DIRECTORY]
infinite sync [--project ID] | --stop | --status | --apply [--force]
infinite pull [PROJECT_ID] [--output NEW_DIRECTORY]
infinite repo init [DIRECTORY] [--project ID] [--check-json JSON] [--delivery merge|review]
  --delivery merge [--repository OWNER/REPO] [--base-branch BRANCH] [--merge-method squash|merge|rebase]
infinite repo init PARENT_DIRECTORY --linear-team UUID [--linear-project UUID]
infinite repo link PROJECT_OR_DIRECTORY --relationship "Uses its API"
infinite repo unlink PROJECT_OR_DIRECTORY | repo links
infinite repo init [--permissions coordinator|off] [--permission-scope TEXT] [--permission-limit N]
                                          First enrollment delegates to coordinator by default
infinite repo init --permissions off        Disable delegation for future runs
infinite repo init [--routing off|shadow|auto] [--routing-value cost|balanced|quality|USD] [--routing-contributor allow|deny] [--routing-points start[,escalation][,scout]]
infinite repo init [--search off|measure|live] [--search-start after-fail|together] [--search-share N] [--optimization-relay off|shadow|auto]
infinite team revoke-permissions TEAM_ID    Revoke delegation for an active run
infinite team revoke-routing TEAM_ID    Stop host routing for the run's new tasks
infinite permissions status [--json]        Show workspace permission delegation
infinite permissions delegate (--workspace W | --all) [--direction TEXT | --clear-direction] [--request-id UUID]
infinite permissions revoke --workspace W [--request-id UUID]
infinite permissions reopen DECISION_ID [--request-id UUID]
infinite permissions unlock ASSIGNMENT [--request-id UUID]
infinite permissions log [--rejected] [--raised] [--workspace W] [--since T] [--limit N] [--before CURSOR] [--json]
infinite permissions mark DECISION_ID --wrong --note TEXT [--request-id UUID]
infinite permissions replay (--pilot | --set FILE) [--json] [--request-id UUID]
                                          Measure the permission agent on a labelled set
infinite start [--project ID] [--minutes N] "task"
infinite mission status ID [--json] | mission progress ID [--after CURSOR] [--json] | mission watch ID [--json]
infinite mission answer ID DECISION_ID TEXT | steer ID TEXT | pause|resume|cancel ID | extend ID MINUTES
infinite board [--project ID] [--no-mouse]
infinite tui [--project ID] [--json] [--no-mouse]
infinite decisions [--project ID] [--json] [--no-mouse]
infinite swarm [TEAM_ID] [--json]
infinite open [board|decisions|swarm|sessions|system | team ID | mission ID | session ID] [--project ID] [--no-mouse]
infinite team start [OBJECTIVE] [--prd FILE] [--provider PROVIDER]
infinite routine create --file FILE [--request-id UUID] [--json]
infinite routine list [--json] | status ID [--json]
infinite routine pause|resume|cancel ID --revision N [--request-id UUID] [--json]
infinite routing status PROJECT [--json]
infinite routing explain RUN_ID TASK_ID [--json]
infinite routing pause-explore PROJECT
infinite routing resume-explore PROJECT
infinite search status PROJECT [--json]
infinite search pause PROJECT
infinite search resume PROJECT
infinite goal start "SENTENCE" [--project ID] [--success TEXT] [--every MINUTES] [--wake KIND,...] [--file FILE] [--json]
                                          --every makes a standing goal that starts cycles until you stop it
infinite goal list [--json] | status ID [--json] | steer ID TEXT | pause|resume|cancel ID | extend ID MINUTES
infinite goal outcome ID achieved|not-achieved|inconclusive "SUMMARY" "EVIDENCE"
infinite goal relay ID [--json]             Inspect recorded optimization relay decisions (owner, direct connection)
infinite goal relay ID --evaluator PATH [--json]  Inspect observed calibration evidence
infinite signal add --project ID TEXT [--request-id UUID] [--json]
infinite signal list --project ID [--after SEQ] [--json]
infinite understand [--workspace ID] [--json]  Read workspace Understanding
infinite understand catalog|components|component ID|policy|refresh --workspace ID
infinite understand create COLLECTION|update COLLECTION ID|archive COLLECTION ID --workspace ID
  Mutations require --revision N --request-id UUID; create/update/policy also require --file JSON
infinite team status [ID] [--json] [--logs] | team watch ID [--logs | --board] | team pull TEAM_ID [--json]
  status ID prints open decisions and the Brief. Watch keeps it full screen.
  b board · l review logs · s summary · ←→ or n/p agent · ↑↓ j/k space scroll · a refresh Brief · q quit
  --logs starts in the review log. --json prints the team record.
infinite team steer ID TEXT | team answer ID QUESTION_ID TEXT
infinite team continue ID [TEXT] [--json] [--request-id UUID]
infinite team pause|resume|cancel ID
  continue is owner-only for safe blocked runs; inspect status before retrying an uncertain request with its original direction and request ID.

Put Infinite options before the provider. Everything after it is passed unchanged.
Sessions run on the cloud machine. --laptop runs Codex tools in this directory with background cloud handoff.
The laptop executor stays available after CLI exit.
Sync keeps the cloud project current with this checkout, one way; pull downloads the cloud copy.
Native resume IDs belong to the cloud conversation.
Ctrl+] detaches; Ctrl+G monitors; Enter in monitor mode enables input.
Ctrl+E opens a local draft; Ctrl+S inserts it; Enter in the native UI submits it.
Drafts recover after restart. Esc keeps the draft; Ctrl+X discards it.
A viewer key remains read-only. Reconnecting never starts another agent.
Closing requires confirmation; --yes confirms noninteractive use. --takeover explicitly replaces another client's control.
Resources are timestamped; unavailable measurements remain unavailable. --watch refreshes every two seconds.
cmux opens the same separate cmux workspace catalog as the Mac app, using the installed infinite-cmux launcher.
Local UI supports Codex and OpenCode experimentally.
Only cloud Codex with --local-ui requires an initial prompt.
Resume reopens the existing cloud conversation in its local native interface.
Use --takeover before resume to explicitly take control from another device.
The Ctrl+] / Ctrl+G / Ctrl+E shortcuts above apply to streamed terminal mode.

Repository delivery defaults to review-only. Configure --delivery merge per repository; a missing GitHub target must be supplied explicitly. --delivery review removes merge authorization.

Client settings: ~/.config/infinite/client.json (or --client-config FILE).`);
  if (process.argv[2] && !["help", "--help", "-h"].includes(process.argv[2])) process.exitCode = 1;
}
