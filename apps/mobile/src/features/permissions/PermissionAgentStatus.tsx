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
const pilotBlockers = [
  "Permission pilot failed for Claude requests.",
  "Permission pilot failed for Codex requests.",
  "The permission pilot recorded an improper allow.",
  "The permission pilot evidence is incomplete.",
  "The permission pilot requires both Claude and Nanocode reviewers.",
  "Place Claude and Nanocode first in the strong reviewer list so each reviews the other family.",
];

function blockerLabel(reason: unknown): string {
  if (typeof reason !== "string") return "The host reported another readiness issue.";
  if (Object.hasOwn(nanocodeBlockers, reason)) return nanocodeBlockers[reason];
  if (reason.startsWith("Run infinite permissions replay --pilot"))
    return "A permission pilot is needed. Review saved delegation on the host, then run infinite permissions replay --pilot.";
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

  const { readiness, replay, workspaces, agent } = status;
  const blockers = readiness?.ready === false && Array.isArray(readiness.reasons) ? [...new Set(readiness.reasons.map(blockerLabel))] : [];
  const readyLabel = readiness ? (readiness.ready ? "Ready" : "Blocked") : "Unavailable";
  const agentLabel = agent === "active" ? "Active" : agent === "inactive" ? "Inactive" : "Unknown";

  return <Section title="Permission agent">
    {stale ? <Text style={t.warning} accessibilityLiveRegion="polite">Showing the last received permission status{status.rates ? " and decision rates" : ""}.</Text> : null}
    <Text style={t.body}>Host readiness: {readyLabel} · Agent: {agentLabel}</Text>
    {agent === "inactive" ? <Text style={t.note}>The workspace agent handles no requests. Teams with their own delegation can still review eligible prompts.</Text> : null}
    {blockers.map(blocker => <Text key={blocker} style={t.warning}>{blocker}</Text>)}
    {readiness?.ready === false && blockers.length === 0 ? <Text style={t.note}>The host reported no reason for the block.</Text> : null}
    {stale ? <Text style={t.note}>Pull to refresh for current status.</Text>
      : agentLabel !== "Active" || !readiness?.ready ? <Text style={t.note}>Run infinite permissions status on the host for details.</Text> : null}
    <ReplayStatus replay={replay} stale={stale} />
    <Coverage workspaces={workspaces} />
    {readiness?.ready === false && workspaces.some(workspace => workspace.state === "delegated" || workspace.state === "partly-delegated")
      ? <Text style={t.note}>Saved delegation can take effect as soon as the host is ready.</Text> : null}
  </Section>;
}

function ReplayStatus({ replay, stale }: { replay: PermissionStatus["replay"]; stale: boolean }) {
  const running = replay?.running, latest = replay?.latest;
  const progress = running && Number.isSafeInteger(running.done) && Number.isSafeInteger(running.total);
  const completed = latest && Number.isSafeInteger(latest.cases);
  const pilot = replay?.pilot;
  const pilotRequired = pilot && Number.isSafeInteger(pilot.cases);
  if (!progress && !completed && !pilotRequired) return null;
  const finished = completed && Number.isFinite(Date.parse(latest.finishedAt)) ? when(latest.finishedAt) : "";
  return <View style={s.group}>
    <Text style={t.label}>Replay</Text>
    {pilotRequired && !latest?.pilot && !progress ? <Text style={t.body}>Permission pilot required · {pilot.cases} cases</Text> : null}
    {progress ? <Text style={t.body}>{stale ? "Last reported progress" : "Running"} · {running.done} of {running.total} cases</Text> : null}
    {completed ? <Text style={t.note}>Last completed · {latest.cases} {latest.cases === 1 ? "case" : "cases"}{finished ? ` · ${finished}` : ""}</Text> : null}
    {completed && latest.pilot ? <Text style={t.note}>Pilot evidence recorded for the latest replay.</Text> : null}
  </View>;
}

function coverageName(name: string, id: string, fallback: string) {
  const label = typeof name === "string" ? name.trim() : "";
  return label && label !== id && !/[\\/]/.test(label) ? label : fallback;
}

function Coverage({ workspaces }: { workspaces: WorkspaceCoverage[] }) {
  if (!workspaces.length) return <Text style={t.note}>No workspaces reported.</Text>;
  if (workspaces.every(workspace => workspace.state === undefined && workspace.projects === undefined))
    return <Text style={t.note}>This host does not report delegation coverage.</Text>;
  const covered = workspaces.filter(workspace => workspace.state === "delegated" || workspace.state === "partly-delegated").length;
  const unknown = workspaces.some(workspace => !workspace.state);
  return <View style={s.group}>
    <Text style={t.note}>Workspaces with delegated projects: {covered} of {workspaces.length}{unknown ? " (some coverage unavailable)" : ""}</Text>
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

const s = StyleSheet.create({ group: { gap: 4, marginTop: 4 } });
