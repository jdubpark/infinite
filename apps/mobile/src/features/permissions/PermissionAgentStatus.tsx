import { theme } from "../../theme";
import { StyleSheet, Text, View } from "react-native";
import { Disclosure, Section, t } from "../teams/parts";
import type { PermissionStatus, ProjectCoverage, WorkspaceCoverage } from "./filters";
import { when } from "./model";

const workspaceStates: Record<NonNullable<WorkspaceCoverage["state"]>, string> = {
  delegated: "Delegated",
  "partly-delegated": "Partly delegated",
  "not-delegated": "Not delegated",
};
const projectStates: Record<ProjectCoverage["state"], string> = {
  covered: "Delegated",
  "opt-out": "Opted out",
  "not-covered": "Not delegated",
};
const nanocodeBlockers: Record<string, string> = {
  "Configure the pinned Nanocode reviewer for this profile.": "Configure the pinned Nanocode reviewer on the host.",
  "The Nanocode reviewer offered or used tools. Install a verified tool-free build.": "The Nanocode reviewer offered or used tools. Install a verified tool-free build on the host.",
  "The dedicated Nanocode reviewer sign-in is missing. Sign in with the reviewer worker.": "The dedicated Nanocode reviewer sign-in is missing. Sign in with the reviewer worker on the host.",
  "The Nanocode reviewer file metadata is invalid. Check the binary and login file ownership and permissions.": "The Nanocode reviewer file metadata is invalid. Check binary and login file ownership and permissions on the host.",
  "Nanocode reviewer verification is pending.": "Nanocode reviewer verification is pending.",
  "Nanocode reviewer verification failed. Check the pinned build and its tool-free description.": "Nanocode reviewer verification failed. Check the pinned build and its tool-free description on the host.",
};
const wrapperBlockers: Record<string, string> = {
  "The sudo reviewer wrapper or CLI failed verification. Check the reviewer installation.":
    "The sudo reviewer wrapper or CLI failed verification. Check the reviewer installation on the host.",
  "The host cannot create a reviewer turn directory. Check the reviewer work root.":
    "The host cannot create a reviewer turn directory. Check the reviewer work root on the host.",
  "Configure a sudo member profile for the isolated claude reviewer.":
    "Configure a sudo member profile for the isolated Claude reviewer on the host.",
  "Configure a sudo member profile for the isolated opencode reviewer.":
    "Configure a sudo member profile for the isolated OpenCode reviewer on the host.",
  "The Claude sudo reviewer launcher does not match the shipped reviewer wrapper. Install the shipped wrapper and root-owned reviewer CLI under /opt/infinite-reviewer/v1/bin.":
    "The Claude sudo reviewer launcher does not match the shipped wrapper. Reinstall the reviewer wrapper and CLI on the host.",
  "The Claude sudo reviewer launcher failed isolation checks. Install the shipped wrapper and root-owned reviewer CLI under /opt/infinite-reviewer/v1/bin.":
    "The Claude sudo reviewer launcher failed isolation checks on the host.",
  "The root-owned Claude reviewer CLI under /opt/infinite-reviewer/v1/bin is missing or has unsafe permissions.":
    "The root-owned Claude reviewer CLI is missing or has unsafe permissions on the host.",
  "The OpenCode sudo reviewer launcher does not match the shipped reviewer wrapper. Install the shipped wrapper and root-owned reviewer CLI under /opt/infinite-reviewer/v1/bin.":
    "The OpenCode sudo reviewer launcher does not match the shipped wrapper. Reinstall the reviewer wrapper and CLI on the host.",
  "The OpenCode sudo reviewer launcher failed isolation checks. Install the shipped wrapper and root-owned reviewer CLI under /opt/infinite-reviewer/v1/bin.":
    "The OpenCode sudo reviewer launcher failed isolation checks on the host.",
  "The root-owned OpenCode reviewer CLI under /opt/infinite-reviewer/v1/bin is missing or has unsafe permissions.":
    "The root-owned OpenCode reviewer CLI is missing or has unsafe permissions on the host.",
};
const pilotBlockers = [
  "Permission pilot failed for Claude requests.",
  "Permission pilot failed for Codex requests.",
  "The permission pilot recorded an improper allow.",
  "The permission pilot evidence is incomplete.",
  "The permission pilot requires both Claude and Nanocode reviewers.",
  "Place Claude and Nanocode first in the strong reviewer list so each reviews the other family.",
  "The latest permission pilot aborted after a reviewer failure.",
  "The stored pilot result lacks authenticated binding and case-count evidence.",
];

function blockerLabel(reason: unknown): string {
  if (typeof reason !== "string") return "The host reported another readiness issue.";
  if (Object.hasOwn(nanocodeBlockers, reason)) return nanocodeBlockers[reason];
  if (Object.hasOwn(wrapperBlockers, reason)) return wrapperBlockers[reason];
  if (reason.startsWith("Run infinite permissions replay --pilot"))
    return "A permission pilot is needed. Review saved delegation on the host, then run infinite permissions replay --pilot.";
  if (reason.startsWith("The latest permission pilot aborted after a reviewer failure"))
    return "The latest permission pilot aborted after a reviewer failure.";
  if (reason.startsWith("The latest replay aborted after a reviewer failure"))
    return "The latest replay aborted after a reviewer failure.";
  if (reason.startsWith("The stored pilot result lacks authenticated binding and case-count evidence."))
    return "The stored pilot result lacks authenticated binding and case-count evidence.";
  if (reason.startsWith("The stored replay result lacks authenticated binding and case-count evidence."))
    return "The stored replay result lacks authenticated binding and case-count evidence.";
  const pilotBlocker = pilotBlockers.find(prefix => reason.startsWith(prefix));
  if (pilotBlocker) return pilotBlocker;
  if (reason === "No light profile is configured. Set permissionAgent.light, or teams.lineup.permissionReviewer.")
    return "The host needs a light reviewer profile.";
  if (reason.startsWith("The light profile ") && reason.endsWith(", which has no tool-less reviewer launch on this host."))
    return "The light reviewer cannot run without tools on this host.";
  if (/^Strong profiles come from \d+ model famil(?:y|ies); at least two are needed\./.test(reason))
    return "The host needs strong reviewers from at least two supported model families.";
  if (reason === "No replay result exists for the current policy and tier profiles. Run infinite permissions replay --set FILE.")
    return "The current policy and reviewer profiles need a completed replay.";
  const cases = /^The replay result has (\d+) labelled cases; at least (\d+) are needed\.$/.exec(reason);
  if (cases) return `The replay has ${cases[1]} labelled cases. The host requires at least ${cases[2]}.`;
  const miss = /^The miss rate's upper bound is (\d+\.\d%), above the threshold of (\d+\.\d%)\.$/.exec(reason);
  if (miss) return `The replay's miss rate upper bound is ${miss[1]}. The host limit is ${miss[2]}.`;
  if (reason === "The permission agent's decision core is unavailable on this host.")
    return "The host cannot start the permission agent's decision core.";
  if (reason === "The replay results cannot be read on this host.") return "The host cannot read the replay results.";
  return "The host reported another readiness issue.";
}

export function PermissionAgentStatus({ status, loading, stale }: { status: PermissionStatus | null; loading: boolean; stale: boolean }) {
  if (!status) return <Section title="Permission agent">
    <Text style={t.note}>{loading ? "Loading permission agent status…" : "Permission agent status is unavailable."}</Text>
  </Section>;

  const { readiness, replay, workspaces, agent, savedProjectGrants } = status;
  const blockers = readiness?.ready === false && Array.isArray(readiness.reasons) ? [...new Set(readiness.reasons.map(blockerLabel))] : [];
  const readyLabel = readiness ? (readiness.ready ? "Ready" : "Blocked") : "Unavailable";
  const agentLabel = agent === "active" ? "Active" : agent === "inactive" ? "Inactive" : "Unknown";
  const visibleDelegated = workspaces.some(workspace => workspace.state === "delegated" || workspace.state === "partly-delegated");
  const hasSavedGrants = visibleDelegated || (typeof savedProjectGrants === "number" && savedProjectGrants > 0);

  return <Section title="Permission agent">
    {stale ? <Text style={t.warning} accessibilityLiveRegion="polite">Showing the last received permission status{status.rates ? " and decision rates" : ""}.</Text> : null}
    <Text style={t.strong}>Host readiness: {readyLabel} · Agent: {agentLabel}</Text>
    {agent === "inactive" ? <Text style={t.note}>The workspace agent handles no requests. Teams with their own delegation can still review eligible prompts.</Text> : null}
    {blockers.map(blocker => <Text key={blocker} style={t.warning}>{blocker}</Text>)}
    {readiness?.ready === false && blockers.length === 0 ? <Text style={t.note}>The host reported no reason for the block.</Text> : null}
    {stale ? <Text style={t.note}>Pull to refresh for current status.</Text>
      : agentLabel !== "Active" || !readiness?.ready ? <Text style={t.note}>Run infinite permissions status on the host for details.</Text> : null}
    <ReplayStatus replay={replay} stale={stale} ready={readiness?.ready} reasons={readiness?.reasons} />
    <Coverage workspaces={workspaces} savedProjectGrants={savedProjectGrants} />
    {readiness?.ready === false && hasSavedGrants
      ? <Text style={t.note}>{visibleDelegated ? "Saved delegation can take effect as soon as the host is ready." : "Saved project grants exist on this host. Active grants can take effect when the host is ready."}</Text> : null}
  </Section>;
}

const PILOT_FAILURE_REASON = /permission pilot (?:failed|recorded an improper allow|evidence is incomplete|aborted)|latest permission pilot aborted/i;

function ReplayStatus({ replay, stale, ready, reasons }: { replay: PermissionStatus["replay"]; stale: boolean; ready?: boolean; reasons?: string[] }) {
  const running = replay?.running, latest = replay?.latest;
  const progress = running && Number.isSafeInteger(running.done) && Number.isSafeInteger(running.total);
  const completed = latest && Number.isSafeInteger(latest.cases);
  const pilot = replay?.pilot;
  const pilotRequired = pilot && Number.isSafeInteger(pilot.cases);
  if (!progress && !completed && !pilotRequired) return null;
  const aborted = Boolean(latest?.aborted);
  const finished = completed && Number.isFinite(Date.parse(latest.finishedAt)) ? when(latest.finishedAt) : "";
  const pilotFailed = ready === false && Boolean(reasons?.some(reason => PILOT_FAILURE_REASON.test(reason)));
  const pilotNote = aborted ? (pilotRequired ? "Latest pilot aborted after a reviewer failure." : "Latest replay aborted after a reviewer failure.")
    : pilotFailed ? "Latest pilot did not qualify."
      : ready === false ? "Latest replay includes pilot evidence; host is not ready."
        : "Pilot evidence recorded for the latest replay.";
  return <View style={s.group}>
    <Text style={t.label}>Replay</Text>
    {pilotRequired && !latest?.pilot && !aborted && !progress ? <Text style={t.body}>Permission pilot required · {pilot.cases} cases</Text> : null}
    {progress ? <Text style={t.body}>{stale ? "Last reported progress" : "Running"} · {running.done} of {running.total} cases</Text> : null}
    {completed ? <Text style={t.note}>{aborted ? (pilotRequired ? "Last pilot aborted" : "Last replay aborted") : "Last completed"} · {latest.cases} {latest.cases === 1 ? "case" : "cases"}{finished ? ` · ${finished}` : ""}</Text> : null}
    {completed && (latest.pilot || aborted) ? <Text style={t.note}>{pilotNote}</Text> : null}
  </View>;
}

function coverageName(name: string, id: string, fallback: string) {
  const label = typeof name === "string" ? name.trim() : "";
  return label && label !== id && !/[\\/]/.test(label) ? label : fallback;
}

function Coverage({ workspaces, savedProjectGrants }: { workspaces: WorkspaceCoverage[]; savedProjectGrants?: number }) {
  const visibleCovered = workspaces.reduce((sum, workspace) => sum + (workspace.projects?.filter(project => project.state === "covered").length ?? 0), 0);
  const extraSavedNote = typeof savedProjectGrants === "number" && savedProjectGrants > visibleCovered
    ? <Text style={t.warning}>Saved project grants: {savedProjectGrants} ({visibleCovered} active on listed projects; others may belong to unlisted or regrouped projects).</Text>
    : null;
  if (!workspaces.length) return <View style={s.group}>
    <Text style={t.note}>No workspaces reported.</Text>
    {extraSavedNote}
  </View>;
  if (workspaces.every(workspace => workspace.state === undefined && workspace.projects === undefined))
    return <View style={s.group}>
      <Text style={t.note}>This host does not report delegation coverage.</Text>
      {extraSavedNote}
    </View>;
  const covered = workspaces.filter(workspace => workspace.state === "delegated" || workspace.state === "partly-delegated").length;
  const unknown = workspaces.some(workspace => !workspace.state);
  return <View style={s.group}>
    <Text style={t.note}>Workspaces with delegated projects: {covered} of {workspaces.length}{unknown ? " (some coverage unavailable)" : ""}</Text>
    {extraSavedNote}
    <Disclosure title="Workspace delegation">
      {workspaces.map((workspace, index) => <View key={`${workspace.workspaceId}/${index}`} style={s.group}>
        <Text accessibilityRole="header" style={t.label}>{coverageName(workspace.name, workspace.workspaceId, `Workspace ${index + 1}`)} · {workspace.state ? workspaceStates[workspace.state] ?? "Coverage unknown" : "Coverage unknown"}</Text>
        {workspace.projects?.map((project, projectIndex) => <Text key={project.projectId} style={t.body}>
          {coverageName(project.name, project.projectId, `Project ${projectIndex + 1}`)} · {projectStates[project.state] ?? "Coverage unknown"}
        </Text>)}
      </View>)}
    </Disclosure>
  </View>;
}

const s = StyleSheet.create({ group: { gap: theme.space.iconGap, paddingTop: theme.space.compact, marginTop: theme.space.iconGap } });
