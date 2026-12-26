import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import * as Crypto from "expo-crypto";
import type { GeneratedCatalogPage, GeneratedPlan, GeneratedProject, KnowledgeBehavior, KnowledgeCatalog, KnowledgeComponent, KnowledgeDelivery, KnowledgeFeature, KnowledgeFeatureInput, KnowledgeMaintenance, KnowledgePlan, KnowledgePlanInput, KnowledgePolicy, KnowledgeProject, KnowledgeProjectInput, KnowledgeRelationship, UnderstandingRepository, UnderstandingWork, WorkspaceKnowledge } from "@infinite/remote";
import { useRouter } from "expo-router";
import { ApiError, connectionKey, type Connection, type Me } from "../../api/client";
import { Button } from "../../components/Button";
import { Chip, Segmented, Sheet, SheetRow, type SegmentOption } from "../../components/Glass";
import { SearchField } from "../../components/SearchField";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { workspaceApi } from "./WorkspaceAccess";
import { Clamp } from "../teams/parts";
import { BehaviorPanel, type BehaviorChecks, type PendingRuns } from "./BehaviorPanel";

type Area = "catalog" | "components" | "delivery" | "maintenance";
type CatalogTab = "projects" | "features" | "plans";
type Fields = Record<string, string>;
type Mutation = { collection: string; id?: string; requestId: string; revision: number; action: "create" | "update" | "archive"; value?: unknown };
type ComponentsIndex = { components: Pick<KnowledgeComponent, "id" | "name" | "description" | "repositoryIds" | "pinned" | "retired" | "redirectTo">[]; coverage: string[] };
export type ComponentDetail = { component: KnowledgeComponent; relationships: KnowledgeRelationship[]; coverage: string[]; behaviors?: KnowledgeBehavior[] };
type GeneratedFromWork = Pick<GeneratedCatalogPage, "projects" | "plans" | "coverage"> & { note?: string };

export function KnowledgePanel({ connection, workspaceId, knowledge, readGeneration, area, detail, repositories, work, offline, suspended, onBeginEdit, onCatalogSaved, navigateComponent }: {
  connection: Connection;
  workspaceId: string;
  knowledge?: WorkspaceKnowledge;
  readGeneration: string;
  area: Area;
  detail?: ComponentDetail;
  repositories: UnderstandingRepository[];
  work: UnderstandingWork[];
  offline: boolean;
  suspended: boolean;
  onBeginEdit: () => void;
  onCatalogSaved?: () => void;
  navigateComponent: (id: string) => void;
}) {
  const router = useRouter();
  const [catalog, setCatalog] = useState<KnowledgeCatalog | null>(knowledge?.catalog ?? null);
  const [maintenance, setMaintenance] = useState<KnowledgeMaintenance | null>(knowledge?.maintenance ?? null);
  const [index, setIndex] = useState<ComponentsIndex | null>(null);
  const [generated, setGenerated] = useState<GeneratedFromWork | null>(null);
  const [generatedError, setGeneratedError] = useState("");
  const [role, setRole] = useState<Me["role"] | null>(null);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Mutation | null>(null);
  const [conflict, setConflict] = useState(false);
  const [review, setReview] = useState<{ catalog: KnowledgeCatalog; component?: ComponentDetail }>();
  const [pendingRuns, setPendingRuns] = useState<PendingRuns>({});
  const [catalogTab, setCatalogTab] = useState<CatalogTab>("projects");
  const [selectedProject, setSelectedProject] = useState("");
  const [editor, setEditor] = useState<{ collection: string; id?: string; values: Fields; baseRevision: number } | null>(null);
  const readSequence = useRef(0);
  const reviewSequence = useRef(0);
  const receiveCatalog = useCallback((next: KnowledgeCatalog) => {
    setCatalog(current => current && current.revision > next.revision ? current : next);
  }, []);
  const invalidateReview = useCallback(() => { reviewSequence.current++; }, []);
  useEffect(() => invalidateReview, [connection, invalidateReview, suspended, workspaceId]);
  const shownComponent = useRef<string | undefined>(undefined);
  useEffect(() => {
    shownComponent.current = detail?.component.id;
    return () => { shownComponent.current = undefined; };
  }, [detail]);
  const hasPendingOrConflict = useRef(false);
  useEffect(() => { hasPendingOrConflict.current = Boolean(pending) || conflict; }, [conflict, pending]);
  const invalidateReads = useCallback(() => { readSequence.current++; }, []);

  const base = `/project-groups/${encodeURIComponent(workspaceId)}/understanding`;
  const clearDeniedState = useCallback(() => {
    invalidateReads();
    invalidateReview();
    hasPendingOrConflict.current = false;
    setCatalog(null); setIndex(null); setGenerated(null); setGeneratedError(""); setMaintenance(null); setRole(null);
    setPending(null); setConflict(false); setReview(undefined); setEditor(null); setPendingRuns({});
    setReadError("");
    setError("This device cannot make that change. Pull to refresh access.");
  }, [invalidateReads, invalidateReview]);
  const loadConflict = async (request: Mutation) => {
    const sequence = ++reviewSequence.current;
    setError("");
    try {
      const latest = await workspaceApi<KnowledgeCatalog>(connection, workspaceId, `${base}/catalog`);
      const component = request.collection === "components" && request.id
        ? await workspaceApi<ComponentDetail>(connection, workspaceId, `${base}/components/${encodeURIComponent(request.id)}`)
        : undefined;
      if (sequence !== reviewSequence.current) return;
      if (component && component.component.id !== request.id) throw new Error("The host returned a different component.");
      receiveCatalog(latest);
      setReview({ catalog: latest, component });
    } catch (cause) {
      if (sequence !== reviewSequence.current) return;
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) clearDeniedState();
      else setError("The current record could not be loaded. Reload before resubmitting your draft.");
    }
  };
  const refreshReads = useCallback(async () => {
    const sequence = ++readSequence.current;
    try {
      const [nextCatalog, nextIndex, me, nextGenerated] = await Promise.all([
        workspaceApi<KnowledgeCatalog>(connection, workspaceId, `${base}/catalog`),
        workspaceApi<ComponentsIndex>(connection, workspaceId, `${base}/components`),
        workspaceApi<Me>(connection, workspaceId, "/me"),
        area === "catalog" ? loadGenerated(connection, workspaceId, base) : null,
      ]);
      if (sequence !== readSequence.current) return;
      receiveCatalog(nextCatalog);
      setIndex(nextIndex);
      if (nextGenerated?.data) { setGenerated(nextGenerated.data); setGeneratedError(""); }
      else if (nextGenerated) setGeneratedError(`From work could not be refreshed: ${nextGenerated.error}`);
      setRole(me.role);
      setReadError("");
      if (!hasPendingOrConflict.current) setError("");
    } catch (cause) {
      if (sequence !== readSequence.current) return;
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) clearDeniedState();
      else setReadError(cause instanceof Error ? cause.message : "Workspace knowledge could not be loaded.");
    }
  }, [area, base, clearDeniedState, connection, receiveCatalog, workspaceId]);

  useEffect(() => {
    let current = true;
    void Promise.resolve().then(() => {
      if (!current) return;
      if (suspended) { setRole(null); setCatalog(null); setIndex(null); setGenerated(null); return; }
      void refreshReads();
    });
    return () => { current = false; invalidateReads(); };
  }, [invalidateReads, readGeneration, refreshReads, suspended]);
  useEffect(() => {
    let current = true;
    void Promise.resolve().then(() => {
      if (current && knowledge) setMaintenance(knowledge.maintenance);
    });
    return () => { current = false; };
  }, [knowledge]);

  const owner = role === "owner";
  const canEdit = owner && !busy && !pending && !offline;
  const reviewedCatalog = review?.catalog;
  const reviewedRevision = reviewedCatalog?.revision ?? null;
  const newerRevisionArrived = conflict && reviewedRevision !== null && catalog !== null && catalog.revision > reviewedRevision;
  const needsConflictReload = conflict && (reviewedRevision === null || newerRevisionArrived);
  const conflictNote = busy ? "The workspace changed. Loading the saved record…"
    : !reviewedCatalog ? "The workspace changed. Reload the catalog before resubmitting."
    : "The workspace changed. Review the saved record before resubmitting your draft.";
  const effectiveDetail = review?.component ?? applyComponentOverride(detail, catalog);
  const mutate = async (request: Mutation) => {
    if (busy) return;
    invalidateReview();
    setBusy(true); setError(""); setConflict(false); setReview(undefined);
    try {
      const suffix = `${base}/catalog/${request.collection}${request.id ? `/${encodeURIComponent(request.id)}` : ""}`;
      const body = { requestId: request.requestId, revision: request.revision, action: request.action, ...(request.value === undefined ? {} : { value: request.value }) };
      const next = await workspaceApi<KnowledgeCatalog>(connection, workspaceId, suffix, { method: "POST", body });
      invalidateReads();
      hasPendingOrConflict.current = false;
      receiveCatalog(next); setPending(null); setConflict(false); setReview(undefined); setEditor(null);
      onCatalogSaved?.();
      await refreshReads();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        clearDeniedState();
        return;
      }
      if (cause instanceof ApiError && cause.status === 409) {
        hasPendingOrConflict.current = true;
        setPending(request); setConflict(true);
        await loadConflict(request);
      } else if (cause instanceof ApiError && cause.status === 0) {
        hasPendingOrConflict.current = true;
        setPending(request);
        setError("Delivery is uncertain. Retry sends the same request ID and form contents, so the host can safely return the recorded result.");
      } else {
        hasPendingOrConflict.current = false;
        setError(cause instanceof Error ? cause.message : "This change could not be saved.");
        setPending(null);
      }
    } finally { setBusy(false); }
  };
  const submit = async (collection: string, action: Mutation["action"], id?: string, value?: unknown, baseRevision = catalog?.revision ?? -1) => {
    if (!catalog || !owner || !canEdit) return;
    await mutate({ collection, id, action, value, requestId: Crypto.randomUUID(), revision: baseRevision });
  };
  const reloadConflictCatalog = async () => {
    if (busy || !conflict || !pending) return;
    setBusy(true);
    try { await loadConflict(pending); }
    finally { setBusy(false); }
  };

  const refreshSources = async () => {
    if (!owner || busy || !catalog) return;
    setBusy(true); setError("");
    try {
      setMaintenance(await workspaceApi<KnowledgeMaintenance>(connection, workspaceId, `${base}/refresh`, { method: "POST", body: {} }));
      await refreshReads();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) clearDeniedState();
      else setError(cause instanceof Error ? cause.message : "Refresh could not be requested.");
    }
    finally { setBusy(false); }
  };

  const openEditor = (collection: string, id?: string, value?: unknown) => {
    setEditor({ collection, id, values: editorFields(collection, value), baseRevision: catalog?.revision ?? -1 });
    onBeginEdit();
  };
  const editComponent = async (id: string) => {
    if (!canEdit) return;
    setBusy(true); setError("");
    try {
      const { revision } = await workspaceApi<KnowledgeCatalog>(connection, workspaceId, `${base}/catalog`);
      const { component } = await workspaceApi<ComponentDetail>(connection, workspaceId, `${base}/components/${encodeURIComponent(id)}`);
      if (shownComponent.current !== id || component.id !== id) return;
      setEditor({ collection: "components", id: component.id, values: editorFields("components", component), baseRevision: revision });
      onBeginEdit();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) clearDeniedState();
      else setError("The current component could not be loaded. Try again.");
    } finally { setBusy(false); }
  };
  const submitEditor = (value: unknown) => {
    if (!editor) return;
    const action = editor.collection === "policy" ? "update" : editor.id ? "update" : "create";
    void submit(editor.collection, action, editor.id, value, editor.baseRevision);
  };
  const catalogOptions: SegmentOption<CatalogTab>[] = [
    { value: "projects", label: "Projects", count: (catalog?.projects.filter(item => !item.archived).length ?? 0) + (generated?.projects.length ?? 0) },
    { value: "features", label: "Features", count: catalog?.features.filter(item => !item.archived).length },
    { value: "plans", label: "Plans", count: (catalog?.plans.filter(item => !item.archived).length ?? 0) + (generated?.plans.length ?? 0) },
  ];

  if (suspended) return null;
  return <View style={k.wrap}>
    {error || readError ? <View accessibilityRole="alert" style={k.error}><Text style={k.errorText}>{error || readError}</Text></View> : null}
    {offline ? <Text style={k.note}>Offline · changes and refresh are disabled.</Text> : !owner ? <Text style={k.note}>{role ? "Read only · only the owner can edit or refresh." : "Checking access…"}</Text> : null}
    {pending ? <View style={k.pending}>
      {conflict ? <Text accessibilityRole="alert" style={k.errorText}>{conflictNote}</Text>
        : <Text style={k.note}>Unconfirmed save · retry uses the same request.</Text>}
      {conflict ? <Text style={k.note}>Latest catalog revision: {newerRevisionArrived ? catalog.revision : reviewedRevision ?? "not loaded"} · draft revision: {pending.revision}. Resubmitting replaces the saved record with your draft.</Text> : null}
      {newerRevisionArrived ? <Text style={k.errorText}>Newer catalog revision (r{catalog.revision}) arrived. Reload catalog to review it before resubmitting.</Text> : null}
      {conflict && reviewedCatalog ? <CurrentSavedRecord catalog={reviewedCatalog} collection={editor?.collection ?? pending.collection} id={editor?.id ?? pending.id} repositories={repositories} components={index?.components ?? []} work={work} /> : null}
      <View style={k.actions}>
        <Button compact title={busy ? "Saving…" : conflict ? "Resubmit draft" : "Retry same save"} disabled={busy || offline || !catalog || !owner || needsConflictReload} onPress={() => {
          if (!conflict) { void mutate(pending); return; }
          if (needsConflictReload || reviewedRevision === null) return;
          const nextValue = !editor && pending.collection === "policy" && reviewedCatalog?.policy && pending.value && typeof pending.value === "object"
            ? {
              enabled: Boolean((pending.value as Partial<KnowledgePolicy>).enabled),
              synthesis: reviewedCatalog.policy.synthesis,
              delivery: reviewedCatalog.policy.delivery,
              intervalMinutes: reviewedCatalog.policy.intervalMinutes,
              dailyJobLimit: reviewedCatalog.policy.dailyJobLimit,
            } satisfies Pick<KnowledgePolicy, "enabled" | "synthesis" | "delivery" | "intervalMinutes" | "dailyJobLimit">
            : pending.value;
          void mutate({ ...pending, value: nextValue, requestId: Crypto.randomUUID(), revision: reviewedRevision });
        }} />
        {needsConflictReload ? <Button compact secondary title="Reload catalog" disabled={busy || offline} onPress={() => void reloadConflictCatalog()} /> : null}
        <Button compact secondary title="Discard draft" disabled={busy} onPress={() => { invalidateReview(); hasPendingOrConflict.current = false; setPending(null); setConflict(false); setReview(undefined); setEditor(null); setError(""); }} />
      </View>
    </View> : null}
    {editor && owner ? <CatalogEditor collection={editor.collection} id={editor.id} values={editor.values}
      setValues={update => setEditor(prev => prev && { ...prev, values: update(prev.values) })}
      catalog={catalog} repositories={repositories} components={index?.components ?? []} work={work} onCancel={() => setEditor(null)} onSave={submitEditor} busy={busy} locked={Boolean(pending)} offline={offline} /> : null}
    <View style={[k.wrap, editor && owner && !conflict && k.closed]}>
    {area === "catalog" ? <>
      <Segmented options={catalogOptions} value={catalogTab} onChange={setCatalogTab} />
      {catalogTab === "features" ? <Text style={k.intro}>The owner assesses each feature’s status.</Text> : null}
      {catalogTab === "projects" ? <><GeneratedProjects note={generatedError || generated?.note} items={generated?.projects ?? []} plans={generated?.plans ?? []} repositories={repositories} /><ProjectList items={catalog?.projects ?? []} repositories={repositories} canEdit={canEdit} onSelect={id => { setSelectedProject(id); setCatalogTab("features"); }} onCreate={() => openEditor("projects")} onEdit={item => openEditor("projects", item.id, item)} onArchive={item => confirmArchive(item.name, () => void submit("projects", "archive", item.id))} /></> : null}
      {catalogTab === "features" ? <FeatureList items={catalog?.features ?? []} catalog={catalog} work={work} components={index?.components ?? []} projectId={selectedProject} onClearProject={() => setSelectedProject("")} onOpenComponent={navigateComponent} canEdit={canEdit} onOpenWork={item => router.push({ pathname: item.kind === "mission" ? "/mission/[id]" : item.kind === "team" ? "/team/[id]" : "/goal/[id]", params: { id: item.sourceId, machine: connectionKey(connection) } })} onCreate={() => openEditor("features")} onEdit={item => openEditor("features", item.id, item)} onArchive={item => confirmArchive(item.title, () => void submit("features", "archive", item.id))} /> : null}
      {catalogTab === "plans" ? <><GeneratedPlans note={generatedError || generated?.note} items={generated?.plans ?? []} canEdit={canEdit} onPromote={plan => openEditor("plans", undefined, { title: plan.title, text: plan.objective, repositoryIds: plan.repositoryIds, workId: plan.workId, status: "proposed" })} /><PlanList items={catalog?.plans ?? []} canEdit={canEdit} onCreate={() => openEditor("plans")} onEdit={item => openEditor("plans", item.id, item)} onArchive={item => confirmArchive(item.title, () => void submit("plans", "archive", item.id))} /></> : null}
      <Coverage lines={[...(catalog?.coverage ?? []), ...(generated?.coverage ?? [])]} />
    </> : null}
    {area === "components" ? <ComponentArea index={index} repositories={repositories} detail={effectiveDetail} checks={{ pendingRuns, setPendingRuns, paused: Boolean(editor) }} onSelect={navigateComponent} canEdit={canEdit} onAccessDenied={clearDeniedState} connection={connection} workspaceId={workspaceId} onEdit={item => void editComponent(item.id)} /> : null}
    {area === "delivery" ? <DeliveryArea delivery={knowledge?.delivery ?? []} /> : null}
    {area === "maintenance" ? <MaintenanceArea knowledge={knowledge} maintenance={maintenance} catalog={catalog} canEdit={canEdit} owner={owner} busy={busy} onRefresh={refreshSources} onToggleUpdates={policy => void submit("policy", "update", undefined, { enabled: !policy.enabled, synthesis: policy.synthesis, delivery: policy.delivery, intervalMinutes: policy.intervalMinutes, dailyJobLimit: policy.dailyJobLimit } satisfies Pick<KnowledgePolicy, "enabled" | "synthesis" | "delivery" | "intervalMinutes" | "dailyJobLimit">)} onEditPolicy={() => openEditor("policy", undefined, catalog?.policy)} /> : null}
    </View>
    {!catalog && !error && !readError ? <ActivityIndicator color={theme.colors.forest} style={{ marginTop: theme.space.inset }} /> : null}
  </View>;
}

function applyComponentOverride(detail: ComponentDetail | undefined, catalog: KnowledgeCatalog | null): ComponentDetail | undefined {
  if (!detail) return undefined;
  const override = catalog?.componentOverrides?.find(item => item.id === detail.component.id);
  if (!override) return detail;
  return {
    ...detail,
    component: {
      ...detail.component,
      name: override.name,
      description: override.description,
      repositoryIds: override.repositoryIds,
      redirectTo: override.redirectTo,
      pinned: override.pinned,
    },
  };
}

function CurrentSavedRecord({ catalog, collection, id, repositories, components, work }: {
  catalog: KnowledgeCatalog;
  collection: string;
  id?: string;
  repositories: UnderstandingRepository[];
  components: ComponentsIndex["components"];
  work: UnderstandingWork[];
}) {
  const repoNames = (ids: string[]) => ids.length ? ids.map(repoId => repositories.find(repo => repo.id === repoId)?.name ?? repoId).join(", ") : "None";
  const componentNames = (ids: string[]) => ids.length ? ids.map(componentId => components.find(component => component.id === componentId)?.name ?? componentId).join(", ") : "None";
  const workNames = (ids: string[]) => ids.length ? ids.map(workId => work.find(entry => entry.id === workId)?.title ?? workId).join(", ") : "None";
  const header = <Text style={k.label}>Current saved record (r{catalog.revision})</Text>;
  if (collection === "policy") {
    const policy = catalog.policy as KnowledgePolicy | undefined;
    return <View style={k.savedRecord}>
      {header}
      {policy ? <>
        <Text style={k.body}>Automatic updates {policy.enabled ? "on" : "off"} · explanations {policy.synthesis ? "on" : "off"} · delivery {policy.delivery ? "on" : "off"}</Text>
        <Text style={k.meta}>Every {policy.intervalMinutes} min · daily limit {policy.dailyJobLimit}</Text>
        {policy.editedAt ? <Text style={k.meta}>Edited {date(policy.editedAt)}</Text> : null}
      </> : <Text style={k.note}>Policy is unavailable in r{catalog.revision}.</Text>}
    </View>;
  }
  if (collection === "projects") {
    const item = id ? catalog.projects.find(project => project.id === id) : undefined;
    return <View style={k.savedRecord}>
      {header}
      {!id ? <Text style={k.note}>Creating a new project. Active projects: {catalog.projects.filter(project => !project.archived).length}.</Text>
        : !item ? <Text style={k.note}>This project is not in r{catalog.revision}.</Text>
          : <>
            <Text style={k.title}>{item.name}{item.archived ? " · Archived" : ""}</Text>
            {item.description ? <Text style={k.body}>{item.description}</Text> : null}
            <Text style={k.meta}>Repositories: {repoNames(item.repositoryIds)}</Text>
            <Text style={k.meta}>Record r{item.revision} · updated {date(item.updatedAt)}</Text>
          </>}
    </View>;
  }
  if (collection === "features") {
    const item = id ? catalog.features.find(feature => feature.id === id) : undefined;
    return <View style={k.savedRecord}>
      {header}
      {!id ? <Text style={k.note}>Creating a new feature. Active features: {catalog.features.filter(feature => !feature.archived).length}.</Text>
        : !item ? <Text style={k.note}>This feature is not in r{catalog.revision}.</Text>
          : <>
            <Text style={k.title}>{item.title}{item.archived ? " · Archived" : ""}</Text>
            <Text style={k.meta}>{featureStatus(item.status)} · Project: {catalog.projects.find(project => project.id === item.projectId)?.name ?? "None"}</Text>
            {item.description ? <Text style={k.body}>{item.description}</Text> : null}
            <Text style={k.meta}>Repositories: {repoNames(item.repositoryIds)} · Components: {componentNames(item.componentIds)}</Text>
            <Text style={k.meta}>Related work: {workNames(item.workIds)}</Text>
            {item.sourceUrl ? <Text style={k.meta}>Source: {item.sourceUrl}</Text> : null}
            <Text style={k.meta}>Record r{item.revision} · updated {date(item.updatedAt)}</Text>
          </>}
    </View>;
  }
  if (collection === "plans") {
    const item = id ? catalog.plans.find(plan => plan.id === id) : undefined;
    return <View style={k.savedRecord}>
      {header}
      {!id ? <Text style={k.note}>Creating a new plan. Active plans: {catalog.plans.filter(plan => !plan.archived).length}.</Text>
        : !item ? <Text style={k.note}>This plan is not in r{catalog.revision}.</Text>
          : <>
            <Text style={k.title}>{item.title}{item.archived ? " · Archived" : ""}</Text>
            <Text style={k.meta}>{item.status} · Component: {componentNames([item.componentId])}</Text>
            {item.text ? <Text style={k.body}>{item.text}</Text> : null}
            <Text style={k.meta}>Repositories: {repoNames(item.repositoryIds)}</Text>
            {item.workId ? <Text style={k.meta}>Related work: {workNames([item.workId])}</Text> : null}
            {item.sourceUrl ? <Text style={k.meta}>Source: {item.sourceUrl}</Text> : null}
            <Text style={k.meta}>Record r{item.revision} · updated {date(item.updatedAt)}</Text>
          </>}
    </View>;
  }
  const override = id ? (catalog.componentOverrides ?? []).find(item => item.id === id) : undefined;
  return <View style={k.savedRecord}>
    {header}
    {!override ? <Text style={k.note}>No saved component override in r{catalog.revision}.</Text> : <>
      <Text style={k.title}>{override.name}{override.pinned ? " · Pinned" : ""}</Text>
      {override.description ? <Text style={k.body}>{override.description}</Text> : null}
      <Text style={k.meta}>Repositories: {repoNames(override.repositoryIds)}</Text>
      <Text style={k.meta}>Redirect: {override.redirectTo ? componentNames([override.redirectTo]) : "None"}</Text>
      <Text style={k.meta}>Record r{override.revision} · updated {date(override.updatedAt)}</Text>
    </>}
  </View>;
}

async function loadGenerated(connection: Connection, workspaceId: string, base: string): Promise<{ data: GeneratedFromWork; error?: undefined } | { data: null; error: string }> {
  const found: GeneratedFromWork = { projects: [], plans: [], coverage: [] };
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    try {
      const result: GeneratedCatalogPage = await workspaceApi<GeneratedCatalogPage>(connection, workspaceId, `${base}/generated${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      found.projects.push(...result.projects); found.plans.push(...result.plans);
      found.coverage = [...new Set([...found.coverage, ...result.coverage])];
      cursor = result.next;
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) throw cause;
      if (page === 0) return { data: null, error: cause instanceof Error ? cause.message : "unavailable" };
      found.note = "Some plans could not be loaded.";
      return { data: found };
    }
    if (!cursor) return { data: found };
  }
  found.note = "Showing the first 50 pages of plans.";
  return { data: found };
}

function GeneratedProjects({ note, items, plans, repositories }: { note?: string; items: GeneratedProject[]; plans: GeneratedPlan[]; repositories: UnderstandingRepository[] }) {
  if (!items.length && !note) return null;
  return <View style={k.stack}>
    <Text style={k.heading}>From work · {items.length}</Text>
    {note ? <Text style={k.note}>{note}</Text> : null}
    {items.map(item => <KnowledgeDisclosure key={item.id} title={item.name} detail={`${item.planIds.length} ${item.planIds.length === 1 ? "plan" : "plans"}`}>
      <Text style={k.meta}>Repositories: {item.repositoryIds.length ? item.repositoryIds.map(id => repositories.find(repo => repo.id === id)?.name ?? id).join(", ") : "none"}</Text>
      {item.planIds.map(id => <Text key={id} style={k.body}>{plans.find(plan => plan.id === id)?.title ?? id}</Text>)}
    </KnowledgeDisclosure>)}
  </View>;
}

function GeneratedPlans({ note, items, canEdit, onPromote }: { note?: string; items: GeneratedPlan[]; canEdit: boolean; onPromote: (item: GeneratedPlan) => void }) {
  if (!items.length && !note) return null;
  return <View style={k.stack}>
    <Text style={k.heading}>From work · {items.length}</Text>
    {note ? <Text style={k.note}>{note}</Text> : null}
    {items.map(item => <KnowledgeDisclosure key={item.id} title={item.title} detail={`${item.kind} · ${item.status}`}>
      {item.objective ? <Clamp text={item.objective} style={k.body} /> : null}
      {item.links.map((link, i) => <SafeLink key={`${link.kind}/${i}`} label={`${link.kind === "pr" ? "Pull request" : "Issue"} · ${link.label}`} url={link.url} />)}
      <Text style={k.note}>Promote this plan to compare it with the current source.</Text>
      <View style={k.actions}><Button compact secondary title="Promote to owner record" disabled={!canEdit} onPress={() => onPromote(item)} /></View>
    </KnowledgeDisclosure>)}
  </View>;
}

function ProjectList({ items, repositories, canEdit, onSelect, onCreate, onEdit, onArchive }: { items: KnowledgeProject[]; repositories: UnderstandingRepository[]; canEdit: boolean; onSelect: (id: string) => void; onCreate: () => void; onEdit: (item: KnowledgeProject) => void; onArchive: (item: KnowledgeProject) => void }) {
  const active = items.filter(item => !item.archived);
  return <View style={k.stack}>
    <View style={k.sectionHead}><Text style={k.heading}>Owner projects · {active.length}</Text><Button compact title="New project" disabled={!canEdit} onPress={onCreate} /></View>
    {items.map(item => <KnowledgeDisclosure key={item.id} title={item.name}
      detail={item.archived ? ["Archived", item.description].filter(Boolean).join(" · ") : item.description || undefined}>
      <Text style={k.meta}>Repositories: {item.repositoryIds.length ? item.repositoryIds.map(id => repositories.find(repo => repo.id === id)?.name ?? id).join(", ") : "none selected"}</Text>
      <Text style={k.meta}>Revision {item.revision} · updated {date(item.updatedAt)}</Text>
      {!item.archived ? <Button compact secondary title="View features" onPress={() => onSelect(item.id)} /> : null}
      {!item.archived ? <View style={k.actions}><Button compact secondary title="Edit" disabled={!canEdit} onPress={() => onEdit(item)} /><Button compact destructive title="Archive" disabled={!canEdit} onPress={() => onArchive(item)} /></View> : null}
    </KnowledgeDisclosure>)}
    {!active.length ? <Text style={k.note}>No active projects are recorded.</Text> : null}
  </View>;
}

function FeatureList({ items, catalog, work, components, projectId, onClearProject, onOpenComponent, canEdit, onOpenWork, onCreate, onEdit, onArchive }: { items: KnowledgeFeature[]; catalog: KnowledgeCatalog | null; work: UnderstandingWork[]; components: ComponentsIndex["components"]; projectId: string; onClearProject: () => void; onOpenComponent: (id: string) => void; canEdit: boolean; onOpenWork: (item: UnderstandingWork) => void; onCreate: () => void; onEdit: (item: KnowledgeFeature) => void; onArchive: (item: KnowledgeFeature) => void }) {
  const [filter, setFilter] = useState("");
  const matching = items.filter(item => !item.archived && (!projectId || item.projectId === projectId) && (!filter.trim() || `${item.title} ${item.description}`.toLowerCase().includes(filter.trim().toLowerCase())));
  const statuses: KnowledgeFeature["status"][] = ["planned", "active", "blocked", "completed", "cancelled", "failed"];
  return <View style={k.stack}>
    <View style={k.sectionHead}><Text style={k.heading}>Features · {matching.length}</Text><Button compact title="New feature" disabled={!canEdit} onPress={onCreate} /></View>
    {projectId ? <View style={k.actions}><Text style={k.note}>Project filter · {catalog?.projects.find(project => project.id === projectId)?.name ?? projectId}</Text><Button compact secondary title="Clear filter" onPress={onClearProject} /></View> : null}
    {items.length >= 8 || filter ? <SearchField label="Filter features" value={filter} onChange={setFilter} /> : null}
    {statuses.map(status => {
      const group = matching.filter(item => item.status === status);
      if (!group.length) return null;
      return <View key={status} style={k.group}><Text style={k.label}>{featureStatus(status)} · {group.length}</Text>{group.map(item =>
        <KnowledgeDisclosure key={item.id} title={item.title} detail={item.description || undefined}>
          <Text style={k.meta}>{catalog?.projects.find(project => project.id === item.projectId)?.name ?? "No project selected"} · updated {date(item.updatedAt)}</Text>
        <Text style={k.meta}>Repositories {item.repositoryIds.length} · related components {item.componentIds.length} · work records {item.workIds.length}</Text>
        {item.componentIds.length ? <View style={k.chips}>{item.componentIds.map(id => <Chip key={id} label={components.find(component => component.id === id)?.name ?? id} onPress={() => onOpenComponent(id)} accessibilityLabel={`Open related component ${components.find(component => component.id === id)?.name ?? id}`} />)}</View> : null}
        {item.workIds.length ? <View style={k.group}><Text style={k.label}>Related work timeline</Text>{item.workIds.map(id => work.find(entry => entry.id === id || entry.sourceId === id)).filter((entry): entry is UnderstandingWork => Boolean(entry)).map(entry => <Pressable key={entry.id} accessibilityRole="button" onPress={() => onOpenWork(entry)} style={k.edge}><Text style={k.title}>{entry.title}</Text><Text style={k.meta}>{entry.kind} · {entry.status} · updated {date(entry.updatedAt)}</Text>{entry.reportedSummary ? <Text numberOfLines={3} style={k.body}>{entry.reportedSummary}</Text> : null}{entry.links.map((link, linkIndex) => <SafeLink key={`${link.kind}/${linkIndex}`} label={`${link.kind === "pr" ? "Pull request" : "Issue"} · ${link.label}`} url={link.url} />)}</Pressable>)}</View> : null}
        {item.sourceUrl ? <SafeLink label="Open feature source" url={item.sourceUrl} /> : null}
        <View style={k.actions}><Button compact secondary title="Edit" disabled={!canEdit} onPress={() => onEdit(item)} /><Button compact destructive title="Archive" disabled={!canEdit} onPress={() => onArchive(item)} /></View>
      </KnowledgeDisclosure>)}</View>;
    })}
    {!matching.length ? <Text style={k.note}>{items.some(item => !item.archived) ? "No features match this project and filter." : "No features are recorded."}</Text> : null}
  </View>;
}

function PlanList({ items, canEdit, onCreate, onEdit, onArchive }: { items: KnowledgePlan[]; canEdit: boolean; onCreate: () => void; onEdit: (item: KnowledgePlan) => void; onArchive: (item: KnowledgePlan) => void }) {
  const active = items.filter(item => !item.archived);
  return <View style={k.stack}>
    <View style={k.sectionHead}><Text style={k.heading}>Owner plans · {active.length}</Text><Button compact title="New plan" disabled={!canEdit} onPress={onCreate} /></View>
    {active.map(item => <KnowledgeDisclosure key={item.id} title={item.title}
      detail={`${item.status === "accepted" ? "Accepted plan" : item.status === "superseded" ? "Superseded plan" : "Proposed plan"} · ${item.componentId}`}>
      <Clamp text={item.text} style={k.body} /><Text style={k.meta}>Repositories {item.repositoryIds.length} · revision {item.revision}</Text>
      {item.sourceUrl ? <SafeLink label="Open plan source" url={item.sourceUrl} /> : null}
      <View style={k.actions}><Button compact secondary title="Edit / change status" disabled={!canEdit} onPress={() => onEdit(item)} /><Button compact destructive title="Archive" disabled={!canEdit} onPress={() => onArchive(item)} /></View>
    </KnowledgeDisclosure>)}
    {!active.length ? <Text style={k.note}>No component plans are recorded.</Text> : null}
  </View>;
}

function ComponentArea({ index, repositories, detail, checks, onSelect, canEdit, onAccessDenied, connection, workspaceId, onEdit }: { index: ComponentsIndex | null; repositories: UnderstandingRepository[]; detail?: ComponentDetail; checks: BehaviorChecks; onSelect: (id: string) => void; canEdit: boolean; onAccessDenied: () => void; connection: Connection; workspaceId: string; onEdit: (item: KnowledgeComponent) => void }) {
  const [query, setQuery] = useState("");
  const entries = index?.components ?? [];
  const repoNames = new Map(repositories.map(repo => [repo.id, repo.name]));
  const belonging = (ids: string[]) => ids.length === 1 ? repoNames.get(ids[0]!) || "1 repository" : `${ids.length} repositories`;
  const term = query.trim().toLowerCase();
  const matches = term ? entries.filter(item => [item.name, componentDescription(item.description), ...item.repositoryIds.map(id => repoNames.get(id) ?? "")].some(text => text.toLowerCase().includes(term))) : entries;
  if (detail) return <ComponentDetailView key={detail.component.id} detail={detail} repository={belonging(detail.component.repositoryIds)}
    components={entries} canEdit={canEdit} onAccessDenied={onAccessDenied} connection={connection} workspaceId={workspaceId} checks={checks}
    onEdit={() => onEdit(detail.component)} onSelect={onSelect} />;
  return <View style={k.stack}>
    {!index ? <Text style={k.note}>Loading components…</Text> : null}
    {entries.length >= 8 || query ? <SearchField label="Find a component" value={query} onChange={setQuery} /> : null}
    {entries.length && !matches.length ? <Text style={k.note}>No matching components.</Text> : null}
    {matches.map(item => <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={`Open ${item.name || "component"}`} onPress={() => onSelect(item.id)} style={({ pressed }) => [k.componentRow, pressed && k.selected]}>
      <View style={{ flex: 1, gap: theme.space.tight }}><Text style={k.title}>{item.name || "Component"}{item.pinned ? " · Pinned" : ""}{item.retired ? " · Retired" : ""}</Text>{componentDescription(item.description) ? <Text numberOfLines={2} style={k.meta}>{componentDescription(item.description)}</Text> : null}{repositories.length > 1 ? <Text style={k.meta}>{belonging(item.repositoryIds)}</Text> : null}</View>
      <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
    </Pressable>)}
    {index && !entries.length ? <Text style={k.note}>No components yet. The owner can refresh sources in Maintenance.</Text> : null}
    {index?.coverage.length ? <KnowledgeDisclosure title="Source coverage"><Coverage lines={index.coverage} /></KnowledgeDisclosure> : null}
  </View>;
}

function ComponentDetailView({ detail, checks, repository, components, canEdit, onAccessDenied, connection, workspaceId, onEdit, onSelect }: { detail: ComponentDetail; checks: BehaviorChecks; repository: string; components: ComponentsIndex["components"]; canEdit: boolean; onAccessDenied: () => void; connection: Connection; workspaceId: string; onEdit: () => void; onSelect: (id: string) => void }) {
  const { component, relationships } = detail;
  const nameOf = (id: string) => (id === component.id ? component.name : components.find(item => item.id === id)?.name) || "Unavailable component";
  const latestObservation = component.current.sources.map(source => source.observedAt).sort().at(-1);
  const coverage = [...new Set([...component.coverage, ...detail.coverage])];
  const showPlans = component.planned.length > 0 || component.difference.state === "review-needed" || component.difference.claims.length > 0;
  return <View style={k.componentDetail}>
    <View style={k.group}>
      <Text style={k.componentTitle} accessibilityRole="header">{component.name || "Component"}</Text>
      {componentDescription(component.description) && component.description !== component.current.summary ? <Clamp text={component.description} style={k.body} lines={3} /> : null}
      <Text style={k.meta}>{repository}{component.pinned ? " · Pinned" : ""}{component.retired ? " · Retired" : ""}</Text>
    </View>
    <View style={k.group}>
      <Text style={k.sectionTitle}>Current · {component.current.state}</Text>
      <Clamp text={component.current.summary || "Current source summary is unavailable."} lines={5} style={k.body} />
      <Text style={k.meta}>Observed {date(latestObservation ?? "")}</Text>
    </View>
    {showPlans ? <KnowledgeDisclosure title={`Plans (${component.planned.length}) · ${component.difference.state}`}>
      {component.planned.length ? component.planned.map(plan => <View key={plan.id} style={k.plan}><Text style={k.title}>{plan.title} · {plan.status === "accepted" ? "Accepted" : plan.status === "superseded" ? "Superseded" : "Proposed"}</Text><Text selectable style={k.body}>{plan.text}</Text><Text style={k.meta}>Updated {date(plan.updatedAt)}</Text></View>) : <Text style={k.note}>No recorded plans are linked to this component.</Text>}
      <Text style={k.sectionTitle}>Planned vs current</Text>
      <Text selectable style={k.body}>{component.difference.summary}</Text>
      <Text style={k.meta}>Compared {component.difference.planRevisions.length} {component.difference.planRevisions.length === 1 ? "plan" : "plans"} · generated {date(component.difference.generatedAt ?? "")}</Text>
    </KnowledgeDisclosure> : null}
    <BehaviorPanel key={`${component.id}:${(detail.behaviors ?? []).map(item => `${item.id}:${item.revision}`).join("|")}`} connection={connection} workspaceId={workspaceId} componentId={component.id} currentSourceSnapshotId={component.current.snapshotId} currentSourceState={component.current.state} behaviors={detail.behaviors} {...checks} canRun={canEdit} onAccessDenied={onAccessDenied} />
    {relationships.length ? <View style={k.group}>
      <Text style={k.sectionTitle}>Relationships · {relationships.length}</Text>
      {relationships.map(edge => {
        const neighbor = edge.from === component.id ? edge.to : edge.from;
        const fromName = nameOf(edge.from);
        const toName = nameOf(edge.to);
        const summary = edge.summary.startsWith("Static import map reports a file-level dependency from ") ? "" : edge.summary.split(edge.from).join(fromName).split(edge.to).join(toName);
        return <View key={edge.id} style={k.edge}>
          <Pressable accessibilityRole="button" accessibilityLabel={`${fromName} ${edge.kind} ${toName}. Open ${nameOf(neighbor)}.`} onPress={() => onSelect(neighbor)} style={k.relationshipLink}>
            <View style={k.relationshipRow}>
              <Text style={[k.body, { flex: 1 }]}><Text style={k.title}>{fromName}</Text> {edge.kind} <Text style={k.title}>{toName}</Text></Text>
              <Glyph name="forward" size={theme.icon.small} color={theme.colors.forest} />
            </View>
            {summary ? <Text style={k.body}>{summary}</Text> : null}
            <Text style={k.meta}>{edge.basis} evidence</Text>
          </Pressable>
          <KnowledgeDisclosure title="Relationship evidence"><Text selectable style={k.note}>{edge.summary}</Text>{edge.evidence.map((item, i) => <EvidenceItem key={i} evidence={item} />)}</KnowledgeDisclosure>
        </View>;
      })}
    </View> : null}
    {component.current.claims.length || component.current.brief ? <KnowledgeDisclosure title="Current evidence and brief">
      {component.current.claims.map((claim, i) => <EvidenceClaim key={`current-${i}`} title={`Current · ${claim.basis}`} text={claim.text} evidence={claim.evidence} />)}
      {component.current.brief ? <View style={k.group}>{component.current.brief.summary !== component.current.summary ? <Text selectable style={k.body}>{component.current.brief.summary}</Text> : null}{component.current.brief.changes.map((claim, i) => <EvidenceClaim key={`change-${i}`} title="Reported change" text={claim.text} evidence={claim.citations.map(c => ({ repositoryId: "", source: c.source, line: c.line, text: undefined }))} />)}{component.current.brief.unknowns.map((line, i) => <Text key={i} style={k.note}>Gap · {line}</Text>)}</View> : null}
    </KnowledgeDisclosure> : null}
    {component.difference.claims.length ? <KnowledgeDisclosure title="Comparison evidence">{component.difference.claims.map((claim, i) => <EvidenceClaim key={`difference-${i}`} title={`Planned vs current · ${claim.basis}`} text={claim.text} evidence={claim.evidence} />)}</KnowledgeDisclosure> : null}
    {component.files.length ? <KnowledgeDisclosure title={`Observed files · ${component.files.length}`}>
      {component.files.map((file, i) => <Text selectable key={i} style={k.evidence}>{file.repositoryId} / {file.path} · {file.lines} lines · fingerprint {file.hash}</Text>)}
    </KnowledgeDisclosure> : null}
    <KnowledgeDisclosure title="Source details">
      <Text style={k.meta}>Generated {date(component.current.generatedAt ?? "")}</Text>
      {!showPlans ? <Text style={k.note}>No linked plans. {component.difference.summary}</Text> : null}
      {!relationships.length ? <Text style={k.note}>No relationships are recorded.</Text> : null}
      {!component.files.length ? <Text style={k.note}>No file inventory was recorded.</Text> : null}
      {!detail.behaviors?.length ? <Text style={k.note}>No behavior checks linked.</Text> : null}
      <Text selectable style={k.evidence}>Component ID · {component.id}</Text>
      <Text selectable style={k.evidence}>Current record · {component.current.snapshotId || "not recorded"}</Text>
      {component.current.sources.map((source, i) => <Text selectable key={i} style={k.evidence}>{source.repositoryId} · revision {source.head || "unavailable"} · fingerprint {source.fingerprint} · observed {date(source.observedAt)}</Text>)}
      {component.paths.map((path, i) => <Text selectable key={`path-${i}`} style={k.evidence}>Source path · {path.repositoryId} / {path.path}</Text>)}
      <Text selectable style={k.evidence}>Compared record · {component.difference.snapshotId || "not recorded"}</Text>
      <Text selectable style={k.evidence}>Compared plan revisions · {component.difference.planRevisions.map(plan => `${plan.id} r${plan.revision}`).join(", ") || "none"}</Text>
    </KnowledgeDisclosure>
    {component.history.length ? <KnowledgeDisclosure title={`History · ${component.history.length}`}>{component.history.map((item, i) => <View key={i} style={k.group}><Text style={k.meta}>{date(item.at)}</Text><Text selectable style={k.body}>{item.summary}</Text><Text selectable style={k.evidence}>Record · {item.snapshotId}</Text></View>)}</KnowledgeDisclosure> : null}
    {coverage.length ? <KnowledgeDisclosure title="Source coverage"><Coverage lines={coverage} /></KnowledgeDisclosure> : null}
    {canEdit ? <View style={k.actions}><Button compact secondary title="Edit component" glyph="edit" onPress={onEdit} /></View> : null}
  </View>;
}

function KnowledgeDisclosure({ title, detail, children }: { title: string; detail?: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return <View style={k.disclosure}>
    <Pressable accessibilityRole="button" accessibilityLabel={detail ? `${title}, ${detail.slice(0, 130)}` : title} accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)} style={({ pressed }) => [k.disclosureToggle, pressed && k.selected]}>
      <View style={k.disclosureText}>
        <Text style={k.disclosureTitle}>{title}</Text>
        {detail && (!expanded || detail.length < 120) ? <Text style={k.meta} numberOfLines={expanded ? undefined : 2}>{detail}</Text> : null}
      </View>
      <Glyph name={expanded ? "down" : "forward"} size={theme.icon.small} color={theme.colors.mutedInk} />
    </Pressable>
    {expanded ? <View style={k.group}>
      {detail && detail.length >= 120 ? <Clamp text={detail} style={k.body} /> : null}
      {children}
    </View> : null}
  </View>;
}

function componentDescription(description: string) {
  return description === "Deterministic repository-layout component map; description has not been owner-verified." ? "" : description;
}

function DeliveryArea({ delivery }: { delivery: KnowledgeDelivery[] }) {
  return <View style={k.stack}>
    <Text style={k.intro}>GitHub reports pull requests and deployments separately.</Text>
    {!delivery.length ? <Text style={k.note}>Delivery data is unavailable for this host or workspace.</Text> : null}
    {delivery.map((item, i) => <View key={`${item.repositoryId}/${i}`} style={k.card}>
      <Text style={k.title}>{item.repositoryId}</Text>
      {item.state === "unavailable" ? <>
        <Text style={k.body}>No delivery observations yet.</Text>
        <Coverage lines={item.coverage.slice(0, 1)} />
      </> : <>
        <Text style={k.body}>Open pull requests {item.pullRequests.filter(pr => pr.state === "open").length} · merged recently {item.pullRequests.filter(pr => pr.state === "merged").length}</Text>
        <Text style={k.meta}>Observed {date(item.observedAt ?? "")}</Text>
        {item.pullRequests.map(pr => <View key={`${pr.repositoryId}/${pr.number}`} style={k.plan}><SafeLink label={`#${pr.number} ${pr.title} · ${pr.state} · checks ${pr.checks.filter(check => check.conclusion === "success").length}/${pr.checks.length}`} url={pr.url} />{pr.checks.map((check, j) => <View key={j} style={k.edge}><Text style={k.label}>{check.name} · {check.status}{check.conclusion ? ` · ${check.conclusion}` : ""}</Text>{check.url ? <SafeLink label="Open check" url={check.url} /> : null}</View>)}</View>)}
        {item.environments.map((env, j) => <View key={`${env.environment}/${j}`} style={k.plan}><Text style={k.label}>{env.environment}: {env.status} at {env.revision.slice(0, 7)}</Text>{env.url ? <SafeLink label="Open environment" url={env.url} /> : null}</View>)}
        {!item.pullRequests.length && !item.environments.length ? <Text style={k.note}>No pull requests or environments were reported.</Text> : null}
        <Coverage lines={item.coverage} />
      </>}
    </View>)}
  </View>;
}

function maintenanceStatus(maintenance: KnowledgeMaintenance | undefined): string {
  if (!maintenance) return "The host did not provide maintenance details.";
  switch (maintenance.state) {
    case "idle": return "Up to date";
    case "queued": return "Refresh queued";
    case "running": return "Refreshing now";
    case "budget-limited": return `Daily refresh limit reached (${maintenance.dailyJobLimit}). Resumes at 00:00 UTC.`;
    case "disabled": return "Automatic updates are off for this workspace.";
    default: return maintenance.message ?? "The host did not provide maintenance details.";
  }
}

function MaintenanceArea({ knowledge, maintenance, catalog, canEdit, owner, busy, onRefresh, onToggleUpdates, onEditPolicy }: { knowledge?: WorkspaceKnowledge; maintenance: KnowledgeMaintenance | null; catalog: KnowledgeCatalog | null; canEdit: boolean; owner: boolean; busy: boolean; onRefresh: () => void; onToggleUpdates: (policy: KnowledgePolicy) => void; onEditPolicy: () => void }) {
  const currentMaintenance = maintenance ?? knowledge?.maintenance;
  const policy = catalog?.policy;
  return <View style={k.stack}>
    <Text style={k.intro}>Automatic updates observe the code, write the explanation, and read delivery status.</Text>
    <View style={k.card}>
      <Text style={k.title}>Saved policy</Text>
      {policy ? <>
        <Text style={k.body}>Automatic updates {policy.enabled ? "on" : "off"} · explanations {policy.synthesis ? "on" : "off"} · delivery status {policy.delivery ? "on" : "off"}</Text>
        <Text style={k.meta}>Every {policy.intervalMinutes} minutes · up to {policy.dailyJobLimit} refreshes a day</Text>
        {policy.editedAt ? <Text style={k.meta}>Edited {date(policy.editedAt)}{policy.editedBy === "owner" ? " by an owner" : policy.editedBy === "migration" ? " by a migration" : ""}</Text> : null}
      </> : <Text style={k.note}>Policy is unavailable.</Text>}
      {policy ? <Pressable disabled={!canEdit} accessibilityRole="switch" accessibilityLabel="Automatic updates" accessibilityState={{ checked: policy.enabled, disabled: !canEdit }} onPress={() => onToggleUpdates(policy)} style={k.toggle}><View style={[k.toggleCheck, policy.enabled && k.toggleSelected]}>{policy.enabled ? <Glyph name="check" size={theme.icon.small} color={theme.colors.white} /> : null}</View><Text style={k.body}>Automatic updates</Text></Pressable> : null}
      <Button compact secondary title="Edit saved policy" disabled={!canEdit} onPress={onEditPolicy} />
      {!owner ? <Text style={k.note}>{catalog ? "Only workspace owners can change policy." : "Policy is read-only until the workspace is available."}</Text> : null}
    </View>
    <View style={k.card}>
      <Text style={k.title}>Status</Text>
      <Text style={k.body}>{maintenanceStatus(currentMaintenance)}</Text>
      <Text style={k.meta}>Last observed {date(currentMaintenance?.lastObservedAt ?? "")} · last explained {date(currentMaintenance?.lastPublishedAt ?? "")}</Text>
      {currentMaintenance?.nextAttemptAt ? <Text style={k.meta}>Next attempt {date(currentMaintenance.nextAttemptAt)}</Text> : null}
      <Text style={k.meta}>Refreshes used today {currentMaintenance?.jobsToday ?? 0} of {currentMaintenance?.dailyJobLimit ?? "unknown"}</Text>
      <Text style={k.meta}>Refreshes run {policy ? `every ${policy.intervalMinutes} minutes` : "on a schedule"}, after a merge, and when the GitHub source moves.</Text>
      <Button compact title={busy ? "Requesting…" : "Refresh now"} disabled={!canEdit || busy} onPress={onRefresh} />
      {!owner ? <Text style={k.note}>Only owners can request a refresh.</Text> : null}
    </View>
    <Coverage lines={knowledge?.coverage ?? []} />
  </View>;
}

function editorFields(collection: string, initial?: unknown): Fields {
  const item = initial as Record<string, unknown> | undefined;
  return {
    name: String(item?.name ?? ""), description: String(item?.description ?? ""), repositoryIds: list(item?.repositoryIds),
    projectId: String(item?.projectId ?? ""), title: String(item?.title ?? ""), workIds: list(item?.workIds), componentIds: list(item?.componentIds), status: String(item?.status ?? (collection === "features" ? "planned" : "proposed")), sourceUrl: String(item?.sourceUrl ?? ""),
    componentId: String(item?.componentId ?? ""), text: String(item?.text ?? ""), workId: String(item?.workId ?? ""),
    redirectTo: String(item?.redirectTo ?? ""), pinned: String(item?.pinned ?? false), enabled: String(item?.enabled ?? false), synthesis: String(item?.synthesis ?? false), delivery: String(item?.delivery ?? false), intervalMinutes: String(item?.intervalMinutes ?? 60), dailyJobLimit: String(item?.dailyJobLimit ?? 20),
  };
}

type FieldOption = { id: string; label: string };

function CatalogChoice({ label, options, value, multiple, disabled, onChange }: {
  label: string; options: FieldOption[]; value: string; multiple: boolean; disabled: boolean; onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const selected = multiple ? split(value) : [value];
  const names = selected.map(id => options.find(option => option.id === id)?.label ?? id).filter(Boolean);
  const matches = options.filter(option => option.label.toLowerCase().includes(query.trim().toLowerCase()));
  const close = () => { setOpen(false); setQuery(""); };
  const choose = (id: string) => {
    if (disabled) return;
    if (multiple) onChange((selected.includes(id) ? selected.filter(old => old !== id) : [...selected, id]).join(", "));
    else { onChange(id); close(); }
  };
  const summary = names.length ? names.join(", ") : options.length ? "None selected" : "None available";
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}, ${summary}`} disabled={disabled || !options.length}
      accessibilityState={{ expanded: open, disabled: disabled || !options.length }} onPress={() => setOpen(true)}
      style={({ pressed }) => [k.disclosureToggle, pressed && k.selected]}>
      <View style={k.disclosureText}>
        <Text style={k.meta}>{label}</Text>
        <Text style={k.title} numberOfLines={2}>{summary}</Text>
      </View>
      {options.length && !disabled ? <Glyph name="down" size={theme.icon.small} color={theme.colors.forest} /> : null}
    </Pressable>
    {open ? <Sheet visible onClose={close} title={label}>
      <ScrollView keyboardShouldPersistTaps="handled">
        {options.length >= 8 || query ? <SearchField label={`Find in ${label}`} value={query} onChange={setQuery} /> : null}
        {matches.map(item => <SheetRow key={item.id} label={item.label} selected={selected.includes(item.id)} disabled={disabled}
          onPress={() => choose(item.id)} />)}
        {!matches.length ? <Text style={k.note}>No matches.</Text> : null}
      </ScrollView>
      {multiple ? <Button secondary title="Done" onPress={close} /> : null}
    </Sheet> : null}
  </>;
}

function CatalogEditor({ collection, id, values, setValues, catalog, repositories, components, work, onCancel, onSave, busy, locked, offline }: { collection: string; id?: string; values: Fields; setValues: (update: (prev: Fields) => Fields) => void; catalog: KnowledgeCatalog | null; repositories: UnderstandingRepository[]; components: ComponentsIndex["components"]; work: UnderstandingWork[]; onCancel: () => void; onSave: (value: unknown) => void; busy: boolean; locked: boolean; offline: boolean }) {
  const repositoryChoices = repositories.map(repo => ({ id: repo.id, label: repo.name }));
  const componentChoices = components.filter(component => !component.retired).map(component => ({ id: component.id, label: component.name }));
  const projectChoices = catalog?.projects.filter(project => !project.archived).map(project => ({ id: project.id, label: project.name })) ?? [];
  const workChoices = work.map(entry => ({ id: entry.id, label: `${entry.title} · ${entry.kind} · ${entry.status}` }));

  const field = (key: string, label: string, multiline = false, hint?: string) => <View key={key} style={k.inputGroup}><Text style={k.label}>{label}</Text><TextInput accessibilityLabel={label} value={values[key] ?? ""} onChangeText={text => setValues(old => ({ ...old, [key]: text }))} editable={!busy && !locked} multiline={multiline} autoCapitalize="sentences" placeholder={hint} placeholderTextColor={theme.colors.mutedInk} style={[k.input, multiline && k.multiline, (busy || locked) && k.inputLocked]} /></View>;
  const toggle = (key: string, label: string) => <Pressable key={key} disabled={busy || locked} accessibilityRole="checkbox" accessibilityState={{ checked: values[key] === "true", disabled: busy || locked }} onPress={() => setValues(old => ({ ...old, [key]: old[key] === "true" ? "false" : "true" }))} style={k.toggle}><View style={[k.toggleCheck, values[key] === "true" && k.toggleSelected]}>{values[key] === "true" ? <Glyph name="check" size={theme.icon.small} color={theme.colors.white} /> : null}</View><Text style={k.body}>{label}</Text></Pressable>;
  const choose = (key: string, label: string, options: FieldOption[], multiple = true) =>
    <CatalogChoice key={key} label={label} options={options} value={values[key] ?? ""} multiple={multiple}
      disabled={busy || locked} onChange={value => setValues(old => ({ ...old, [key]: value }))} />;
  const chooseOne = (key: string, label: string, options: FieldOption[]) => choose(key, label, options, false);
  const submit = () => {
    if (collection === "policy") return onSave({ enabled: values.enabled === "true", synthesis: values.synthesis === "true", delivery: values.delivery === "true", intervalMinutes: Number(values.intervalMinutes), dailyJobLimit: Number(values.dailyJobLimit) } satisfies KnowledgePolicy);
    if (collection === "projects") return onSave({ name: values.name.trim(), description: values.description.trim(), repositoryIds: split(values.repositoryIds) } satisfies KnowledgeProjectInput);
    if (collection === "features") return onSave({ projectId: values.projectId.trim() || null, title: values.title.trim(), description: values.description.trim(), repositoryIds: split(values.repositoryIds), workIds: split(values.workIds), componentIds: split(values.componentIds), status: values.status as KnowledgeFeature["status"], sourceUrl: values.sourceUrl.trim() || null } satisfies KnowledgeFeatureInput);
    if (collection === "plans") return onSave({ componentId: values.componentId.trim(), repositoryIds: split(values.repositoryIds), title: values.title.trim(), text: values.text.trim(), status: values.status as KnowledgePlan["status"], sourceUrl: values.sourceUrl.trim() || null, workId: values.workId.trim() || null } satisfies KnowledgePlanInput);
    return onSave({ name: values.name.trim(), description: values.description.trim(), repositoryIds: split(values.repositoryIds), pinned: values.pinned === "true", redirectTo: values.redirectTo.trim() || null });
  };
  return <View style={k.editor}>
    <Text style={k.sectionTitle}>{editorTitle(collection, Boolean(id))}</Text>
    {collection === "policy" ? <>
      {toggle("enabled", "Automatic updates")}{toggle("synthesis", "Write explanations with the summary writer")}{toggle("delivery", "Read pull requests and deployments")}
      {field("intervalMinutes", "Refresh interval in minutes")}{field("dailyJobLimit", "Daily job limit")}
    </> : collection === "projects" ? <>{field("name", "Project name")}{field("description", "Description", true)}{choose("repositoryIds", "Repositories", repositoryChoices)}</>
      : collection === "features" ? <>{field("title", "Feature name")}{field("description", "Description", true)}{chooseOne("projectId", "Project", [{ id: "", label: "No project" }, ...projectChoices])}{chooseOne("status", "Owner assessment", ["planned", "active", "blocked", "completed", "cancelled", "failed"].map(value => ({ id: value, label: featureStatus(value as KnowledgeFeature["status"]) })))}{choose("repositoryIds", "Repositories", repositoryChoices)}{choose("workIds", "Related work records", workChoices)}{choose("componentIds", "Related components", componentChoices)}{field("sourceUrl", "Feature source URL")}</>
        : collection === "plans" ? <>{field("title", "Plan title")}{field("text", "Plan description", true)}{chooseOne("componentId", "Component", componentChoices)}{chooseOne("status", "Plan status", ["proposed", "accepted", "superseded"].map(value => ({ id: value, label: value === "accepted" ? "Accepted" : value === "superseded" ? "Superseded" : "Proposed" })))}{choose("repositoryIds", "Repositories", repositoryChoices)}{chooseOne("workId", "Related work record (optional)", [{ id: "", label: "None" }, ...workChoices])}{field("sourceUrl", "Plan source URL (optional)")}</>
          : <>{field("name", "Component name")}{field("description", "Description", true)}{choose("repositoryIds", "Repositories", repositoryChoices)}{toggle("pinned", "Pin component in the index")}{chooseOne("redirectTo", "Redirect after rename (optional)", [{ id: "", label: "None" }, ...componentChoices.filter(component => component.id !== id)])}</>}
    {locked ? <Text style={k.note}>This form is the exact draft awaiting retry or conflict resolution. Resolve the pending request above before editing it.</Text> : null}
    <View style={k.actions}><Button title={busy ? "Saving…" : "Save"} disabled={busy || locked || offline} onPress={submit} /><Button secondary title="Cancel" disabled={busy || locked} onPress={onCancel} /></View>
  </View>;
}

function EvidenceClaim({ title, text, evidence }: { title: string; text: string; evidence: { repositoryId: string; source: string; line: number | null; text?: string }[] }) {
  return <View style={k.evidenceClaim}><Text style={k.label}>{title}</Text><Text selectable style={k.body}>{text}</Text>{evidence.map((item, i) => <EvidenceItem key={i} evidence={item} />)}</View>;
}
function EvidenceItem({ evidence }: { evidence: { repositoryId: string; source: string; line: number | null; text?: string } }) {
  return <Text selectable style={k.evidence}>{evidence.repositoryId ? `${evidence.repositoryId} · ` : ""}{evidence.source}{evidence.line === null ? "" : `:${evidence.line}`}{evidence.text ? ` · ${evidence.text}` : ""}</Text>;
}
function Coverage({ lines }: { lines: string[] }) { return lines.map((line, i) => <Text key={`${i}/${line}`} style={k.note}>Coverage · {line}</Text>); }
function SafeLink({ label, url }: { label: string; url: string }) {
  const open = () => { try { const parsed = new URL(url); if (parsed.protocol === "https:" && !parsed.username && !parsed.password) void Linking.openURL(parsed.toString()); } catch {} };
  return <Pressable accessibilityRole="link" onPress={open} style={k.linkTarget}><Text style={k.link}>{label}</Text></Pressable>;
}
function confirmArchive(name: string, onConfirm: () => void) { Alert.alert(`Archive ${name}?`, "This hides the record from active lists and keeps its history.", [{ text: "Cancel", style: "cancel" }, { text: "Archive", style: "destructive", onPress: onConfirm }]); }
function editorTitle(collection: string, edit: boolean) { const label = collection === "policy" ? "maintenance policy" : collection.slice(0, -1); return `${edit ? "Edit" : "Create"} ${label}`; }
function split(value: string) { return value.split(",").map(item => item.trim()).filter(Boolean); }
function list(value: unknown) { return Array.isArray(value) ? value.join(", ") : ""; }
function date(value: string | null) { if (!value) return "not recorded"; const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? "not recorded" : parsed.toLocaleString(); }
function featureStatus(status: KnowledgeFeature["status"]) { return status.charAt(0).toUpperCase() + status.slice(1); }

const k = StyleSheet.create({
  disclosureText: { flex: 1, gap: theme.space.tight },
  componentDetail: { gap: theme.space.group }, componentTitle: { ...theme.type.title, fontWeight: "600", color: theme.colors.ink }, relationshipLink: { gap: theme.space.compact, minHeight: theme.size.target, justifyContent: "center" }, disclosure: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule }, disclosureToggle: { minHeight: theme.size.target, paddingVertical: theme.space.compact, flexDirection: "row", alignItems: "center", gap: theme.space.row }, disclosureTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  wrap: { gap: theme.space.row }, closed: { display: "none" }, stack: { gap: theme.space.row }, group: { gap: theme.space.compact, paddingTop: theme.space.compact },
  intro: { ...theme.type.label, color: theme.colors.secondaryInk }, heading: { ...theme.type.body, fontWeight: "700", color: theme.colors.ink }, sectionTitle: { ...theme.type.body, fontWeight: "700", color: theme.colors.ink, marginTop: theme.space.tight }, label: { ...theme.type.label, fontWeight: "700", color: theme.colors.secondaryInk },
  sectionHead: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact }, card: { gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule }, title: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink }, body: { flexShrink: 1, ...theme.type.compact, color: theme.colors.ink }, note: { ...theme.type.label, color: theme.colors.mutedInk }, meta: { ...theme.type.label, color: theme.colors.mutedInk }, evidence: { ...theme.type.caption, color: theme.colors.secondaryInk }, linkTarget: { minHeight: theme.size.target, justifyContent: "center" }, link: { ...theme.type.label, fontWeight: "600", color: theme.colors.forest, textDecorationLine: "underline" },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact, marginTop: theme.space.tight }, componentRow: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule }, selected: { borderColor: theme.colors.forest, backgroundColor: theme.colors.secondarySurface }, detail: { gap: theme.space.compact, padding: theme.space.row, borderRadius: theme.radius.panel, backgroundColor: theme.colors.secondarySurface }, plan: { gap: theme.space.tight, paddingTop: theme.space.compact, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule }, edge: { gap: theme.space.tight, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule }, evidenceClaim: { gap: theme.space.tight, paddingVertical: theme.space.tight },
  relationshipRow: { flexDirection: "row", alignItems: "center", gap: theme.space.row },
  error: { borderRadius: theme.radius.panel, padding: theme.space.row, backgroundColor: theme.colors.warningSurface }, errorText: { color: theme.colors.warningInk, ...theme.type.label }, pending: { gap: theme.space.compact, padding: theme.space.row, borderRadius: theme.radius.panel, backgroundColor: theme.colors.warningSurface }, savedRecord: { gap: theme.space.tight, padding: theme.space.compact, borderRadius: theme.radius.panel, backgroundColor: theme.colors.paper, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule }, editor: { gap: theme.space.compact, padding: theme.space.row, borderRadius: theme.radius.panel, backgroundColor: theme.colors.secondarySurface }, inputGroup: { gap: theme.space.tight }, input: { minHeight: theme.size.target, paddingHorizontal: theme.space.row, paddingVertical: theme.space.compact, borderRadius: theme.radius.panel, color: theme.colors.ink, backgroundColor: theme.colors.white, borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule, ...theme.type.compact }, inputLocked: { opacity: 0.8 }, multiline: { minHeight: theme.size.shortEditor, textAlignVertical: "top" }, chips: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.iconGap }, toggle: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact }, toggleCheck: { width: theme.icon.tab, height: theme.icon.tab, alignItems: "center", justifyContent: "center", borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.small }, toggleSelected: { backgroundColor: theme.colors.forest, borderColor: theme.colors.forest },
});
