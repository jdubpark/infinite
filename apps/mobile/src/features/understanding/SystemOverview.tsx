import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { Connection } from "../../api/client";
import { workspaceApi } from "./WorkspaceAccess";
import type { KnowledgeRepositoryBrief, UnderstandingArtifact, UnderstandingCitation, UnderstandingPlan, UnderstandingRepository, WorkspaceUnderstanding } from "@infinite/remote";
import { Button } from "../../components/Button";
import { Sheet, SheetRow } from "../../components/Glass";
import { SearchField } from "../../components/SearchField";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { Clamp, Disclosure } from "../teams/parts";
import { DiagramView } from "./diagram/DiagramView";

type Page<T> = { items: T[]; next: string | null };
const MAX_PLANNED_PAGES = 20;
function initialSource(data: WorkspaceUnderstanding) {
  const recorded = new Set(data.knowledge?.briefs?.map(brief => brief.repositoryId));
  const mapped = new Set(data.knowledge?.components.filter(item => !item.retired).flatMap(item => item.repositoryIds));
  return data.repositories.find(repo => recorded.has(repo.id) || repo.current.length)?.id
    ?? data.repositories.find(repo => mapped.has(repo.id))?.id
    ?? data.repositories[0]?.id;
}

export function SystemOverview({ connection, workspaceId, data, offline, initialRepository, onOpenComponent }: {
  connection: Connection; workspaceId: string; data: WorkspaceUnderstanding; offline: boolean;
  initialRepository?: string; onOpenComponent: (componentId: string) => void;
}) {
  const [selected, setSelected] = useState(() => initialRepository ?? initialSource(data));
  const { repositories } = data;
  const repo = repositories.find(item => item.id === selected) ?? repositories[0];
  if (!repo) return <Text style={s.note}>This workspace has no repositories yet.</Text>;
  return <View style={s.stack}>
    {selected && selected !== repo.id ? <Text style={s.notice}>The selected repository is unavailable. Showing {repo.name}.</Text> : null}
    {repositories.length > 1 ? <RepositoryPicker repositories={repositories} selected={repo} onSelect={setSelected} />
      : repo.name !== data.workspace.name ? <Text style={s.singleRepo}>{repo.name}</Text> : null}
    <RepositorySections key={repo.id} repo={repo} connection={connection} workspaceId={workspaceId} data={data} offline={offline} onOpenComponent={onOpenComponent} />
  </View>;
}

function RepositoryPicker({ repositories, selected, onSelect }: {
  repositories: UnderstandingRepository[];
  selected: UnderstandingRepository;
  onSelect: (id: string) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const closePicker = () => { setChoosing(false); setQuery(""); };
  const matches = repositories.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={`Repository: ${selected.name}. Choose from ${repositories.length} repositories`}
      accessibilityState={{ expanded: choosing }} onPress={() => setChoosing(true)}
      style={({ pressed }) => [s.picker, pressed && s.pressed]}>
      <Glyph name="folder" size={theme.icon.action} color={theme.colors.secondaryInk} />
      <Text style={s.repoName} numberOfLines={2}>{selected.name}</Text>
      <Text style={s.meta}>{repositories.indexOf(selected) + 1} of {repositories.length}</Text>
      <Glyph name="down" size={theme.icon.small} color={theme.colors.forest} />
    </Pressable>
    <Sheet visible={choosing} title="Repositories" onClose={closePicker}>
      <ScrollView keyboardShouldPersistTaps="handled">
        {repositories.length >= 8 || query ? <SearchField label="Find a repository" value={query} onChange={setQuery} /> : null}
        {!matches.length ? <Text style={s.note}>No matching repositories.</Text> : null}
        {matches.map(item => <SheetRow key={item.id} label={item.name} glyph="folder" selected={item.id === selected.id}
          detail={`${item.checkoutIds.length} ${item.checkoutIds.length === 1 ? "checkout" : "checkouts"} · ${item.state}`}
          onPress={() => { onSelect(item.id); closePicker(); }} />)}
      </ScrollView>
    </Sheet>
  </>;
}

function RepositorySections({ connection, workspaceId, repo, data, offline, onOpenComponent }: {
  connection: Connection; workspaceId: string; repo: UnderstandingRepository; data: WorkspaceUnderstanding;
  offline: boolean; onOpenComponent: (componentId: string) => void;
}) {
  const base = `/project-groups/${encodeURIComponent(workspaceId)}/understanding`;
  const knowledge = data.knowledge;
  const brief = newestBrief(knowledge?.briefs ?? [], repo.id);
  const artifacts = [...repo.current].sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  const source = brief ?? artifacts[0];
  const claims = source?.brief.architecture ?? [];
  const systemMap = (brief?.diagrams ?? source?.brief.diagrams)?.find(diagram => diagram.kind === "system");
  const components = knowledge?.components.filter(item => !item.retired && item.repositoryIds.includes(repo.id)) ?? [];
  const componentMap = knowledge?.diagrams?.find(item => item.id === `components:${repo.id}` && item.nodes.length > 0);
  const diagram = systemMap?.parseError && componentMap ? componentMap : systemMap ?? componentMap;
  const covered = new Set(systemMap?.nodes.map(node => node.componentId).filter(Boolean));
  const stateLine = repoStateLine(repo, brief);
  const coverage = [...new Set([...data.coverage, ...repo.coverage, ...(source?.coverage ?? []), ...(knowledge?.coverage ?? [])])];
  const partial = coverage.some(line => line.includes("shown here"));
  const preview = (!diagram || diagram.parseError) && components.length > 0;
  const remaining = preview ? components.slice(3) : components;
  const componentLink = (item: typeof components[number]) =>
    <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={`Open component ${item.name}`} onPress={() => onOpenComponent(item.id)}
      style={({ pressed }) => [s.picker, pressed && s.pressed]}>
      <Glyph name="stack" size={theme.icon.small} color={theme.colors.secondaryInk} />
      <Text style={s.repoName}>{item.name || "Component"}</Text>
      <Glyph name="forward" size={theme.icon.inline} color={theme.colors.forest} />
    </Pressable>;
  const warnings = [...new Set([stateLine, ...repo.warnings].filter(Boolean))];
  const summary = source?.brief.summary.trim();
  return <View style={s.repo}>
    {warnings.map(line => <Text key={line} style={s.notice}>{line}</Text>)}
    {brief?.state === "stale" ? <Text style={s.notice}>This brief describes an earlier commit.</Text> : null}
    {summary ? <Clamp text={summary} lines={4} style={s.summary} /> : !diagram && !claims.length && !components.length && !warnings.length
      ? <Text style={s.note}>No architecture brief yet. The owner can request an update in Maintenance.</Text> : null}
    {source ? <Text style={s.meta}>{source.head ? `Commit ${short(source.head)} · ` : ""}{brief ? `observed ${relative(brief.observedAt)}` : `generated ${relative(source.generatedAt)}`}</Text> : null}
    {diagram && !diagram.parseError ? <DiagramView diagram={diagram} onOpenComponent={onOpenComponent} nodeTapAction="open-component" /> : null}
    {preview ? <View>
      <Text style={s.sectionTitle} accessibilityRole="header">Components</Text>
      {components.slice(0, 3).map(componentLink)}
    </View> : null}
    {claims.length ? <View style={s.explanation}>
      <Text accessibilityRole="header" style={s.sectionTitle}>How it works</Text>
      {claims.slice(0, 2).map((claim, index) => <Clamp key={index} text={claim.text} lines={4} style={s.body} />)}
      {claims.length > 2 ? <Disclosure title={`More about the architecture (${claims.length - 2})`}>
        {claims.slice(2).map((claim, index) => <Text selectable key={index} style={s.body}>{claim.text}</Text>)}
      </Disclosure> : null}
    </View> : null}
    <View style={s.links}>
      {remaining.length ? <Disclosure title={`${preview ? "More components" : "Components"} (${remaining.length})`}>
        {diagram === systemMap && componentMap && components.some(item => !covered.has(item.id))
          ? <DiagramView diagram={componentMap} onOpenComponent={onOpenComponent} nodeTapAction="open-component" /> : null}
        {remaining.map(componentLink)}
      </Disclosure> : null}
      <Changes base={base} workspaceId={workspaceId} connection={connection} repo={repo} brief={brief} artifacts={artifacts} offline={offline} />
      {repo.planned.length ? <Planned base={base} workspaceId={workspaceId} connection={connection} repo={repo} offline={offline} /> : null}
      {partial ? <Text style={s.note}>This overview shows part of the workspace. See source coverage for details.</Text> : null}
      {systemMap?.parseError ? <Disclosure title="Diagram unavailable"><DiagramView diagram={systemMap} /></Disclosure> : null}
      {diagram?.parseError && diagram !== systemMap ? <Disclosure title="Component map unavailable"><DiagramView diagram={diagram} /></Disclosure> : null}
      {source || coverage.length ? <Disclosure title="Sources and coverage">
        {source ? <Text selectable style={s.meta}>Generated {date(source.generatedAt)} · revision {source.head ?? "not recorded"}</Text> : null}
        {claims.filter(claim => claim.citations.length).map((claim, index) => <Claim key={index} {...claim} />)}
        {source?.brief.unknowns.map((line, i) => <Text key={i} style={s.note}>{line}</Text>)}
        {coverage.map(line => <Text key={line} style={s.note}>{line}</Text>)}
        <Text style={s.note}>Code and work records alone cannot confirm deployment or approval.</Text>
      </Disclosure> : null}
    </View>
  </View>;
}

function Changes({ base, workspaceId, connection, repo, brief, artifacts, offline }: {
  base: string; workspaceId: string; connection: Connection; repo: UnderstandingRepository; brief: KnowledgeRepositoryBrief | undefined; artifacts: UnderstandingArtifact[]; offline: boolean;
}) {
  const [earlier, setEarlier] = useState<UnderstandingArtifact[]>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const shown = new Set([...artifacts, ...earlier].map(artifact => artifact.id));
  const loadEarlier = async () => {
    setBusy(true); setError("");
    try {
      const cursor = next ? `&cursor=${encodeURIComponent(next)}` : "";
      const page = await workspaceApi<Page<UnderstandingArtifact>>(connection, workspaceId, `${base}/briefs?repository=${encodeURIComponent(repo.id)}${cursor}`);
      setEarlier(previous => [...previous, ...page.items.filter(item => !shown.has(item.id))]);
      setNext(page.next);
    } catch {
      setError("Earlier briefs could not be loaded. Try again.");
    } finally { setBusy(false); }
  };
  const claims = brief?.brief.changes ?? [];
  const empty = !claims.length && !artifacts.length;
  return <Disclosure title="Changes and earlier briefs">
    {claims.map((claim, index) => <Claim key={`change-${index}`} text={claim.text} citations={claim.citations} meta={brief ? `Generated ${date(brief.generatedAt)}` : undefined} />)}
    {[...artifacts, ...earlier].map(artifact => <ArtifactRow key={artifact.id} artifact={artifact} />)}
    {empty && next === undefined ? <Text style={s.note}>Nothing recorded since the first observation.</Text> : null}
    {next !== null ? <Button title="Show earlier briefs" secondary compact busy={busy} disabled={offline} onPress={() => void loadEarlier()} /> : <Text style={s.note}>No earlier briefs.</Text>}
    {error ? <Text accessibilityRole="alert" style={s.error}>{error}</Text> : null}
  </Disclosure>;
}

function ArtifactRow({ artifact }: { artifact: UnderstandingArtifact }) {
  return <View style={s.row}>
    <Text style={s.rowTitle}>{artifact.head ? short(artifact.head) : "Revision not recorded"} · {artifact.sourceKind === "team" ? "team run" : "repository"}</Text>
    <Text style={s.meta}>Generated {date(artifact.generatedAt)}</Text>
    <Text selectable style={s.body}>{artifact.brief.summary}</Text>
    {artifact.brief.changes.map((claim, index) => <Claim key={`artifact-change-${index}`} text={claim.text} citations={claim.citations} />)}
    <Disclosure title={`System shape · ${artifact.brief.architecture.length}`}>
      {artifact.brief.architecture.length ? artifact.brief.architecture.map((claim, index) => <Claim key={`architecture-${index}`} text={claim.text} citations={claim.citations} />) : <Text style={s.note}>No architecture claims are included in this brief.</Text>}
    </Disclosure>
    <Disclosure title={`Review questions · ${artifact.brief.review.length}`}>
      {artifact.brief.review.length ? artifact.brief.review.map((question, index) => <View key={`review-${index}`} style={s.review}>
        <Text style={s.label}>{question.area} · {question.priority} priority</Text>
        {question.why ? <Text style={s.body}>{question.why}</Text> : null}
        <Text selectable style={s.body}>{question.question}</Text>
        {question.citations.length ? <Text selectable style={s.evidence}>Sources: {question.citations.map(citation => `${citation.source}:${citation.line}`).join(" · ")}</Text> : null}
      </View>) : <Text style={s.note}>No review questions are included in this brief.</Text>}
    </Disclosure>
    <Disclosure title={`Guidance · ${artifact.brief.guidance.length}`}>
      {artifact.brief.guidance.length ? artifact.brief.guidance.map((guidance, index) => <View key={`guidance-${index}`} style={s.review}>
        <Text style={s.label}>{guidance.basis === "documented" ? "Documented" : "Proposed"} guidance</Text>
        <Text selectable style={s.body}>{guidance.text}</Text>
        {guidance.citations.length ? <Text selectable style={s.evidence}>Sources: {guidance.citations.map(citation => `${citation.source}:${citation.line}`).join(" · ")}</Text> : null}
      </View>) : <Text style={s.note}>No agent guidance is included in this brief.</Text>}
    </Disclosure>
    <Disclosure title="Revision details">
      <Text selectable style={s.evidence}>Source project: {artifact.sourceProjectId}</Text>
      <Text selectable style={s.evidence}>Head: {artifact.head || "not recorded"}</Text>
      <Text selectable style={s.evidence}>Comparison base: {artifact.base || "not recorded"}</Text>
    </Disclosure>
    {artifact.evidence.length ? <Disclosure title={`Evidence · ${artifact.evidence.length}`}>
      {artifact.evidence.map((entry, index) => <Text selectable key={`evidence-${index}`} style={s.evidence}>{entry.source}:{entry.line} · {entry.text}</Text>)}
    </Disclosure> : null}
  </View>;
}

function Planned({ base, workspaceId, connection, repo, offline }: { base: string; workspaceId: string; connection: Connection; repo: UnderstandingRepository; offline: boolean }) {
  const [full, setFull] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const readFull = async (plan: UnderstandingPlan) => {
    setBusy(plan.workId); setError("");
    try {
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PLANNED_PAGES; page++) {
        const result: Page<UnderstandingPlan> = await workspaceApi<Page<UnderstandingPlan>>(connection, workspaceId, `${base}/planned?repository=${encodeURIComponent(repo.id)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        const match = result.items.find(item => item.workId === plan.workId);
        if (match) { setFull(previous => ({ ...previous, [plan.workId]: match.text })); return; }
        if (!result.next) break;
        cursor = result.next;
      }
      setError("The full request could not be found.");
    } catch {
      setError("The full request could not be loaded. Try again.");
    } finally { setBusy(""); }
  };
  return <Disclosure title={`Planned work (${repo.planned.length})`}>
    {repo.planned.map((plan, index) => {
      const text = full[plan.workId] ?? plan.text;
      return <View key={`${plan.workId}/${index}`} style={s.row}>
        <Text style={s.rowTitle}>{plan.title}</Text>
        <Text style={s.meta}>{plan.status} · recorded {date(plan.updatedAt)}</Text>
        <Text selectable style={s.body}>{text}</Text>
        {plan.excerpt && full[plan.workId] === undefined ? <Button title="Read full request" secondary compact busy={busy === plan.workId} disabled={offline || Boolean(busy)} onPress={() => void readFull(plan)} /> : null}
      </View>;
    })}
    {error ? <Text accessibilityRole="alert" style={s.error}>{error}</Text> : null}
  </Disclosure>;
}

function Claim({ text, citations, meta }: { text: string; citations: UnderstandingCitation[]; meta?: string }) {
  return <View style={s.claim}>
    <Text selectable style={s.body}>{text}</Text>
    {citations.length ? <Text selectable style={s.meta}>{citations.map(citation => `${citation.source}:${citation.line}`).join(" · ")}</Text> : null}
    {meta ? <Text style={s.meta}>{meta}</Text> : null}
  </View>;
}

function newestBrief(briefs: KnowledgeRepositoryBrief[], repositoryId: string) {
  return briefs.filter(brief => brief.repositoryId === repositoryId).sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))[0];
}

function repoStateLine(repo: UnderstandingRepository, brief: KnowledgeRepositoryBrief | undefined): string {
  if (repo.state === "updating") return "Updating now";
  if (repo.state === "failed") return repo.warnings[0] ?? "The latest refresh failed";
  if (repo.state === "empty") return brief || repo.current.length ? "" : "Waiting for the first observation";
  if (repo.state === "unavailable") return "Source unavailable on the host";
  return "";
}

function short(value: string | null) { return value ? (value.length > 8 ? value.slice(0, 8) : value) : "not recorded"; }
function date(value: string) { const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? "time not recorded" : parsed.toLocaleString(); }
function relative(value: string) {
  const parsed = new Date(value).getTime();
  if (Number.isNaN(parsed)) return "at an unknown time";
  const minutes = Math.max(0, Math.round((Date.now() - parsed) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const s = StyleSheet.create({
  stack: { gap: theme.space.inset },
  repo: { gap: theme.space.row },
  picker: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.target, paddingVertical: theme.space.iconGap, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  repoName: { flex: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.secondaryInk },
  singleRepo: { ...theme.type.compact, fontWeight: "600", color: theme.colors.secondaryInk },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  summary: { ...theme.type.body, color: theme.colors.ink },
  explanation: { gap: theme.space.compact, paddingTop: theme.space.iconGap },
  links: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  sectionTitle: { ...theme.type.body, fontWeight: "700", color: theme.colors.ink },
  body: { ...theme.type.compact, color: theme.colors.ink, flexShrink: 1 },
  meta: { ...theme.type.label, color: theme.colors.mutedInk },
  note: { ...theme.type.label, color: theme.colors.mutedInk },
  evidence: { ...theme.type.label, color: theme.colors.secondaryInk, paddingLeft: theme.space.compact },
  claim: { gap: theme.space.tight },
  label: { ...theme.type.label, fontWeight: "700", color: theme.colors.secondaryInk },
  review: { gap: theme.space.tight, paddingVertical: theme.space.compact, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  row: { gap: theme.space.tight, paddingVertical: theme.space.compact, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  rowTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  notice: { ...theme.type.label, color: theme.colors.warningInk, backgroundColor: theme.colors.warningSurface, padding: theme.space.compact, borderRadius: theme.radius.panel },
  error: { ...theme.type.label, color: theme.colors.error },
});
