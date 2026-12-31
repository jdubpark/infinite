import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ContextProvenanceEntry, ProvenanceAuthorityView } from "./authority/provenance.js";
import { AuthorityFenceError, normalizeGenerationFloor, sha256Canonical, sha256Utf8, type AuthorityStamp, type ScopeKey } from "./authority/types.js";
import type { Config } from "./types.js";
import { normalizeRemote, type WorkspaceRepositoryBinding } from "./checkout-identity.js";
import { canonicalJson } from "./evidence/crypto.js";
import { ContentError } from "./session-content.js";
import { unseal, writeSealed } from "./vault.js";

const projectId = z.string().regex(/^[a-z0-9-]{1,80}$/);
const linkSchema = z.object({ projectId, relationship: z.string().trim().min(1).max(300) }).strict();
export const contextLinksRequest = z.object({ expectedVersion: z.number().int().min(0), links: z.array(linkSchema).max(16) }).strict();
const savedBinding = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local"), projectId, companyId: z.string(), companyGeneration: z.string().uuid(), projectGeneration: z.string().uuid(), sourceRepositoryId: z.string().optional(), deliveryRepositoryId: z.string().optional() }).strict(),
  z.object({ kind: z.literal("workspace"), companyId: z.string().min(1), repositoryId: z.string().min(1), companyGeneration: z.string().uuid(), projectGeneration: z.string().uuid() }).strict(),
]);
const epochSchema = z.object({ identity: z.string().min(1), generation: z.string().uuid() }).strict();
const storedLink = linkSchema.extend({ root: z.string(), binding: savedBinding.optional(), linkGen: z.number().int().min(1).optional() });
const storedLinks = z.object({
  version: z.number().int().min(0),
  root: z.string(),
  binding: savedBinding.optional(),
  links: z.array(storedLink).max(16),
  graphGen: z.number().int().min(1).optional(),
  retiredLinks: z.record(projectId, z.number().int().min(1)).optional(),
}).strict();
const storedContext = z.object({
  version: z.number().int().min(0),
  text: z.string().max(24000),
  updatedAt: z.string().optional(),
  root: z.string().optional(),
  binding: savedBinding.optional(),
  contextGen: z.number().int().min(1).optional(),
}).strict();
export interface ContextSource { projectId: string; version: number; relationship?: string }
export interface ContextScopeState {
  generation: number;
  retiredThrough: number;
  active: boolean;
  bindingDigest: string;
}
export interface ContextSnapshotWithProvenance {
  version: number;
  text: string;
  sources: ContextSource[];
  linksVersion: number;
  root: string;
  provenanceEntries: ContextProvenanceEntry[];
  authorityStamp?: AuthorityStamp;
}
export interface ProjectContextHooks {
  onContextChanged?: (event: { projectId: string; generation: number; fromGeneration: number; bindingDigest: string }) => void;
  onLinksChanged?: (event: {
    sourceProjectId: string;
    graphGen: number;
    fromGraphGen: number;
    graphBindingDigest: string;
    links: Array<{ targetProjectId: string; linkGen: number; fromLinkGen: number; active: boolean; bindingDigest: string }>;
  }) => void;
}
type WorkspaceBindings = ReadonlyMap<string, WorkspaceRepositoryBinding>;
type ProjectBinding = z.infer<typeof savedBinding>;
type CurrentProject = { root: string; binding?: ProjectBinding };
type Epoch = z.infer<typeof epochSchema>;
type Operation = { companyIdentity: string; companyEpoch?: Epoch; workspaceBindings?: WorkspaceBindings; bindingsLoaded: boolean; projects: Map<string, CurrentProject> };
type LinkRead = { version: number; graphGen: number; root: string; binding?: "review-required"; links: z.infer<typeof storedLinks>["links"]; retiredLinks: Record<string, number> };
export type ProjectBindingSnapshot =
  | { status: "verified"; root: string; binding: ProjectBinding; bindingDigest: string }
  | { status: "audience-excluded" }
  | { status: "review-required" };

export class ProjectContexts {
  private companyEpoch?: Epoch;
  private companyEpochLoaded = false;
  private readonly projectEpochs = new Map<string, Epoch>();
  private readonly projectEpochsLoaded = new Set<string>();
  private readonly unreadableFiles = new Set<string>();
  private readonly everLoadedContext = new Set<string>();
  private readonly everLoadedLinks = new Set<string>();
  private readonly lastContextRaw = new Map<string, string>();
  private readonly lastLinksRaw = new Map<string, string>();
  private readonly pendingContextRecovery = new Set<string>();
  private readonly pendingLinksRecovery = new Set<string>();
  private hooks: ProjectContextHooks = {};

  constructor(
    private readonly config: Pick<Config, "stateDir" | "projects" | "intake">,
    private readonly key: Buffer,
    private readonly readWorkspaceBindings?: () => WorkspaceBindings | undefined,
  ) {
    this.currentCompanyEpoch(this.companyIdentity());
    for (const project of config.projects) this.currentProjectEpoch(project.id);
  }

  useAuthorityHooks(hooks: ProjectContextHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  root(id: string) {
    projectId.parse(id);
    const matches = this.config.projects.filter(project => project.id === id);
    const project = matches[0];
    if (!project) throw new ContentError("Unknown project", 404);
    if (matches.length !== 1) throw new ContentError("Project identity is ambiguous. Use a unique project ID for each codebase.", 409);
    return realpathSync(project.path);
  }

  private companyIdentity(): string {
    const intake = this.config.intake, slack = intake?.slack;
    if (!slack) return "slack-free";
    if (!slack.appTokenFile || !slack.botTokenFile || !slack.teamId || !slack.ownerUserId || !intake?.mission.groupId || !slack.organizationScope?.workspaces?.length)
      return "slack-incomplete";
    return `slack:${JSON.stringify({ teamId: slack.teamId, ownerUserId: slack.ownerUserId, groupId: intake.mission.groupId })}`;
  }

  private currentCompanyEpoch(identity: string): Epoch | undefined {
    if (!this.companyEpochLoaded) {
      this.companyEpochLoaded = true;
      try {
        const file = join(this.config.stateDir, "project-context-company.sealed");
        if (existsSync(file)) this.companyEpoch = epochSchema.parse(unseal(this.key, "project-context-company", readFileSync(file, "utf8")));
      } catch { this.companyEpoch = undefined; }
    }
    if (this.companyEpoch?.identity === identity) return this.companyEpoch;
    try {
      const file = join(this.config.stateDir, "project-context-company.sealed");
      const next = { identity, generation: randomUUID() };
      writeSealed(file, this.key, "project-context-company", next);
      this.companyEpoch = next;
      return this.companyEpoch;
    } catch { return undefined; }
  }

  private projectIdentity(id: string) {
    const pin = this.config.intake?.slack?.organizationScope?.workspaces?.find(value => value.projectId === id);
    return pin ? `pinned:${JSON.stringify({ path: pin.path, repository: pin.repository?.toLowerCase() ?? null, rootCommit: pin.rootCommit?.toLowerCase() ?? null })}` : "unpinned";
  }

  private currentProjectEpoch(id: string): Epoch | undefined {
    const identity = this.projectIdentity(id);
    const cached = this.projectEpochs.get(id);
    if (cached?.identity === identity) return cached;
    let previous = cached;
    if (!this.projectEpochsLoaded.has(id)) {
      this.projectEpochsLoaded.add(id);
      try {
        const file = join(this.config.stateDir, "project-context-projects", `${id}.sealed`);
        if (existsSync(file)) previous = epochSchema.parse(unseal(this.key, `project-context-project:${id}`, readFileSync(file, "utf8")));
      } catch { previous = undefined; }
    }
    if (previous?.identity === identity) {
      this.projectEpochs.set(id, previous);
      return previous;
    }
    try {
      const next = { identity, generation: randomUUID() };
      writeSealed(join(this.config.stateDir, "project-context-projects", `${id}.sealed`), this.key, `project-context-project:${id}`, next);
      this.projectEpochs.set(id, next);
      return next;
    } catch { return undefined; }
  }

  private operation(): Operation {
    const companyIdentity = this.companyIdentity();
    return { companyIdentity, companyEpoch: this.currentCompanyEpoch(companyIdentity), bindingsLoaded: false, projects: new Map() };
  }

  private workspaceBindings(operation: Operation): WorkspaceBindings | undefined {
    if (!operation.bindingsLoaded) {
      operation.bindingsLoaded = true;
      if (operation.companyIdentity.startsWith("slack:")) {
        try { operation.workspaceBindings = this.readWorkspaceBindings?.(); } catch { operation.workspaceBindings = undefined; }
      }
    }
    return operation.workspaceBindings;
  }

  private project(id: string, operation: Operation): CurrentProject {
    const cached = operation.projects.get(id);
    if (cached) return cached;
    const root = this.root(id);
    const slack = this.config.intake?.slack;
    const pin = slack?.organizationScope?.workspaces?.find(value => value.projectId === id);
    const epoch = operation.companyEpoch;
    const projectEpoch = this.currentProjectEpoch(id);
    let binding: ProjectBinding | undefined;
    if (!slack || !pin) {
      const project = this.config.projects.find(value => value.id === id)!;
      if (epoch && operation.companyIdentity !== "slack-incomplete" && projectEpoch) {
        const repositoryId = (repository: string | undefined) => repository ? normalizeRemote(`https://github.com/${repository}.git`)?.key : undefined;
        const sourceRepositoryId = repositoryId(project.source?.mode === "github" ? project.source.repository : undefined);
        const deliveryRepositoryId = repositoryId(project.team?.delivery?.repository);
        binding = {
          kind: "local", projectId: id, companyId: epoch.identity, companyGeneration: epoch.generation, projectGeneration: projectEpoch.generation,
          ...(sourceRepositoryId ? { sourceRepositoryId } : {}), ...(deliveryRepositoryId ? { deliveryRepositoryId } : {}),
        };
      }
    } else if (operation.companyIdentity.startsWith("slack:")) {
      const verified = this.workspaceBindings(operation)?.get(id);
      if (verified && epoch && projectEpoch) binding = { kind: "workspace", ...verified, companyGeneration: epoch.generation, projectGeneration: projectEpoch.generation };
    }
    const current = { root, ...(binding ? { binding } : {}) };
    operation.projects.set(id, current);
    return current;
  }

  private contextFile(id: string) { return join(this.config.stateDir, "contexts", `${id}.sealed`); }
  private linksFile(id: string) { return join(this.config.stateDir, "context-links", `${id}.sealed`); }
  private readSavedContext(id: string) {
    const file = this.contextFile(id);
    return existsSync(file) ? storedContext.parse(unseal(this.key, `context:${id}`, readFileSync(file, "utf8"))) : undefined;
  }
  private bindingsMatch(saved: ProjectBinding | undefined, current: ProjectBinding | undefined): boolean {
    if (!saved || !current || saved.kind !== current.kind) return false;
    if (saved.kind === "local" && current.kind === "local") return saved.projectId === current.projectId
      && saved.companyId === current.companyId && saved.companyGeneration === current.companyGeneration
      && saved.projectGeneration === current.projectGeneration
      && saved.sourceRepositoryId === current.sourceRepositoryId && saved.deliveryRepositoryId === current.deliveryRepositoryId;
    return saved.kind === "workspace" && current.kind === "workspace"
      && saved.companyGeneration === current.companyGeneration && saved.projectGeneration === current.projectGeneration
      && saved.companyId === current.companyId && saved.repositoryId === current.repositoryId;
  }
  private contextFor(id: string, operation: Operation) {
    const current = this.project(id, operation);
    const value = this.readSavedContext(id);
    if (!value) return current.binding ? { version: 0, text: "", contextGen: 1 } : { version: 0, text: "", contextGen: 1, binding: "review-required" as const };
    const contextGen = value.contextGen ?? Math.max(1, value.version);
    if (value.root !== current.root || !this.bindingsMatch(value.binding, current.binding))
      return { version: value.version, text: "", contextGen, binding: "review-required" as const };
    const { root: _root, binding: _binding, contextGen: _gen, ...context } = value;
    return { ...context, contextGen };
  }

  private bindingId({ root, binding }: CurrentProject) {
    return binding && createHmac("sha256", this.key).update(`project-context-binding:${canonicalJson({ root, binding })}`).digest("base64url");
  }

  context(id: string) {
    const operation = this.operation();
    const { contextGen: _gen, ...publicView } = this.contextFor(id, operation);
    return { ...publicView, bindingId: this.bindingId(this.project(id, operation)) };
  }

  setContext(id: string, text: string, expectedVersion: number, expectedBindingId?: string) {
    const operation = this.operation();
    const current = this.project(id, operation);
    if (!current.binding) throw new ContentError("Workspace enrollment could not be verified. Retry after the repository binding is repaired.", 403);
    const bindingId = this.bindingId(current);
    if (expectedBindingId !== undefined && expectedBindingId !== bindingId)
      throw new ContentError("The repository binding of this project changed after you opened the text. Reload and review the context before saving.", 409);
    const previous = this.readSavedContext(id);
    const previousVersion = previous?.version ?? 0;
    if (previousVersion !== expectedVersion) throw new ContentError("Context changed on another device. Reload before saving.", 409);
    const fromGeneration = previous ? (previous.contextGen ?? Math.max(1, previous.version)) : 0;
    const contextGen = Math.max(fromGeneration + 1, previousVersion + 1);
    const next = storedContext.parse({
      version: previousVersion + 1,
      text,
      root: current.root,
      binding: current.binding,
      contextGen,
      updatedAt: new Date().toISOString(),
    });
    writeSealed(this.contextFile(id), this.key, `context:${id}`, next);
    try {
      this.lastContextRaw.set(id, readFileSync(this.contextFile(id), "utf8"));
      this.everLoadedContext.add(id);
      this.unreadableFiles.delete(this.contextFile(id));
    } catch {}
    const bindingDigest = sha256Canonical({
      projectId: id,
      root: current.root,
      binding: current.binding,
      contentDigest: sha256Utf8(text),
    });
    this.hooks.onContextChanged?.({ projectId: id, generation: contextGen, fromGeneration, bindingDigest });
    const { root: _root, binding: _binding, contextGen: _gen, ...context } = next;
    return { ...context, bindingId };
  }

  private linkAllowed(source: string, target: string, operation: Operation): boolean {
    if (!this.config.intake?.slack) return true;
    const pins = this.config.intake.slack.organizationScope?.workspaces;
    if (!pins?.some(pin => pin.projectId === source) || !pins.some(pin => pin.projectId === target)) return false;
    try {
      return this.project(source, operation).binding?.kind === "workspace"
        && this.project(target, operation).binding?.kind === "workspace";
    } catch { return false; }
  }

  private readRawLinks(id: string): z.infer<typeof storedLinks> | undefined {
    const file = this.linksFile(id);
    return existsSync(file) ? storedLinks.parse(unseal(this.key, `context-links:${id}`, readFileSync(file, "utf8"))) : undefined;
  }

  private readLinks(id: string, operation: Operation): LinkRead {
    const current = this.project(id, operation);
    const saved = this.readRawLinks(id);
    if (!saved) {
      return {
        version: 0,
        graphGen: 1,
        root: current.root,
        ...(!current.binding ? { binding: "review-required" as const } : {}),
        links: [],
        retiredLinks: {},
      };
    }
    const graphGen = saved.graphGen ?? Math.max(1, saved.version);
    const retiredLinks = { ...(saved.retiredLinks ?? {}) };
    if (!current.binding || saved.root !== current.root || !this.bindingsMatch(saved.binding, current.binding))
      return { version: saved.version, graphGen, root: current.root, binding: "review-required", links: [], retiredLinks };
    const links: typeof saved.links = [];
    for (const link of saved.links) {
      if (!this.linkAllowed(id, link.projectId, operation)) continue;
      let target: CurrentProject;
      try { target = this.project(link.projectId, operation); } catch { continue; }
      if (link.root !== target.root || !this.bindingsMatch(link.binding, target.binding)) continue;
      let targetContext: z.infer<typeof storedContext> | undefined;
      try { targetContext = this.readSavedContext(link.projectId); } catch { continue; }
      if (targetContext && (targetContext.root !== target.root || !this.bindingsMatch(targetContext.binding, target.binding))) continue;
      links.push(link);
    }
    return { version: saved.version, graphGen, root: saved.root, links, retiredLinks };
  }

  links(id: string) { return this.readLinks(id, this.operation()); }

  bindingSnapshot(id: string): ProjectBindingSnapshot {
    const operation = this.operation();
    const slack = this.config.intake?.slack;
    if (slack !== undefined) {
      const pins = slack.organizationScope?.workspaces;
      if (!pins?.some(pin => pin.projectId === id)) return { status: "audience-excluded" };
    }
    let current: CurrentProject;
    try {
      current = this.project(id, operation);
    } catch {
      return slack !== undefined ? { status: "audience-excluded" } : { status: "review-required" };
    }
    if (slack !== undefined && current.binding?.kind !== "workspace") return { status: "audience-excluded" };
    if (!current.binding) return { status: "review-required" };
    try {
      const ownContext = this.contextFor(id, operation);
      if ("binding" in ownContext) return { status: "review-required" };
      const ownLinks = this.readLinks(id, operation);
      if (ownLinks.binding === "review-required") return { status: "review-required" };
    } catch {
      return { status: "review-required" };
    }
    const bindingDigest = createHash("sha256")
      .update(canonicalJson({ root: current.root, binding: current.binding }), "utf8")
      .digest("hex");
    return { status: "verified", root: current.root, binding: current.binding, bindingDigest };
  }

  private publicLinks(value: LinkRead) {
    return {
      version: value.version,
      ...(value.binding ? { binding: value.binding } : {}),
      links: value.binding ? [] : value.links.map(({ root: _root, binding: _binding, linkGen: _linkGen, ...link }) => link),
    };
  }

  listLinks(id: string) { return this.publicLinks(this.readLinks(id, this.operation())); }

  setLinks(id: string, input: z.infer<typeof contextLinksRequest>) {
    const body = contextLinksRequest.parse(input);
    const operation = this.operation();
    const source = this.project(id, operation);
    if (!source.binding) throw new ContentError("Workspace enrollment could not be verified. Retry after the repository binding is repaired.", 403);
    const rawSaved = this.readRawLinks(id);
    const previous = this.readLinks(id, operation);
    if (body.expectedVersion !== previous.version) throw new ContentError("Context relationships changed. Reload before saving.", 409);

    const prevByTarget = new Map<string, z.infer<typeof storedLink>>();
    for (const existing of rawSaved?.links ?? []) prevByTarget.set(existing.projectId, existing);
    const retiredLinks: Record<string, number> = { ...(rawSaved?.retiredLinks ?? {}) };
    const nextTargets = new Set<string>();
    const linkEvents: Array<{ targetProjectId: string; linkGen: number; fromLinkGen: number; active: boolean; bindingDigest: string }> = [];

    const links = body.links.map(link => {
      if (link.projectId === id || nextTargets.has(link.projectId)) throw new ContentError("Context relationships must name distinct other projects.", 400);
      if (!this.linkAllowed(id, link.projectId, operation)) throw new ContentError("Context links must stay within the enrolled workspace audience.", 403);
      const target = this.project(link.projectId, operation);
      if (!target.binding) throw new ContentError("The linked workspace binding could not be verified.", 403);
      nextTargets.add(link.projectId);
      const prev = prevByTarget.get(link.projectId);
      const retiredFloor = Object.hasOwn(retiredLinks, link.projectId) ? retiredLinks[link.projectId]! : 0;
      const unchanged = Boolean(
        prev
        && prev.relationship === link.relationship
        && prev.root === target.root
        && this.bindingsMatch(prev.binding, target.binding)
        && (prev.linkGen ?? 1) > retiredFloor,
      );
      const fromLinkGen = Math.max(prev ? (prev.linkGen ?? 1) : 0, retiredFloor);
      const linkGen = unchanged ? (prev!.linkGen ?? 1) : fromLinkGen + 1;
      const linkBindingDigest = sha256Canonical({
        sourceProjectId: id,
        targetProjectId: link.projectId,
        relationship: link.relationship,
        targetRoot: target.root,
        targetBinding: target.binding,
      });
      if (!unchanged) {
        linkEvents.push({
          targetProjectId: link.projectId,
          linkGen,
          fromLinkGen,
          active: true,
          bindingDigest: linkBindingDigest,
        });
      }
      return { ...link, root: target.root, binding: target.binding, linkGen };
    });

    for (const [targetProjectId, prev] of prevByTarget) {
      if (nextTargets.has(targetProjectId)) continue;
      const fromLinkGen = Math.max(prev.linkGen ?? 1, Object.hasOwn(retiredLinks, targetProjectId) ? retiredLinks[targetProjectId]! : 0);
      const retiredGen = fromLinkGen + 1;
      retiredLinks[targetProjectId] = retiredGen;
      linkEvents.push({
        targetProjectId,
        linkGen: retiredGen,
        fromLinkGen,
        active: false,
        bindingDigest: sha256Canonical({ sourceProjectId: id, targetProjectId, active: false, retiredGen }),
      });
    }

    const fromGraphGen = rawSaved ? (rawSaved.graphGen ?? Math.max(1, rawSaved.version)) : 0;
    const graphGen = Math.max(fromGraphGen + 1, previous.version + 1);
    const value = storedLinks.parse({
      version: previous.version + 1,
      root: source.root,
      binding: source.binding,
      links,
      graphGen,
      ...(Object.keys(retiredLinks).length > 0 ? { retiredLinks } : {}),
    });
    writeSealed(this.linksFile(id), this.key, `context-links:${id}`, value);
    try {
      this.lastLinksRaw.set(id, readFileSync(this.linksFile(id), "utf8"));
      this.everLoadedLinks.add(id);
      this.unreadableFiles.delete(this.linksFile(id));
    } catch {}
    const graphBindingDigest = sha256Canonical({
      sourceProjectId: id,
      root: source.root,
      binding: source.binding,
      links: links.map(item => ({ projectId: item.projectId, relationship: item.relationship, linkGen: item.linkGen })),
    });
    this.hooks.onLinksChanged?.({
      sourceProjectId: id,
      graphGen,
      fromGraphGen,
      graphBindingDigest,
      links: linkEvents,
    });
    return this.publicLinks(this.readLinks(id, operation));
  }

  private inspectContextDisk(id: string): { ok: true; saved?: z.infer<typeof storedContext>; recovered: boolean } | { ok: false } {
    const file = this.contextFile(id);
    if (!existsSync(file)) {
      if (this.everLoadedContext.has(id)) {
        this.unreadableFiles.add(file);
        return { ok: false };
      }
      return { ok: true, recovered: this.pendingContextRecovery.has(id) };
    }
    try {
      const raw = readFileSync(file, "utf8");
      const saved = storedContext.parse(unseal(this.key, `context:${id}`, raw));
      const wasUnreadable = this.unreadableFiles.delete(file);
      const prevRaw = this.lastContextRaw.get(id);
      if (wasUnreadable || (prevRaw !== undefined && prevRaw !== raw)) {
        this.pendingContextRecovery.add(id);
      }
      this.lastContextRaw.set(id, raw);
      this.everLoadedContext.add(id);
      return { ok: true, saved, recovered: this.pendingContextRecovery.has(id) };
    } catch {
      this.unreadableFiles.add(file);
      return { ok: false };
    }
  }

  private inspectLinksDisk(id: string): { ok: true; saved?: z.infer<typeof storedLinks>; recovered: boolean } | { ok: false } {
    const file = this.linksFile(id);
    if (!existsSync(file)) {
      if (this.everLoadedLinks.has(id)) {
        this.unreadableFiles.add(file);
        return { ok: false };
      }
      return { ok: true, recovered: this.pendingLinksRecovery.has(id) };
    }
    try {
      const raw = readFileSync(file, "utf8");
      const saved = storedLinks.parse(unseal(this.key, `context-links:${id}`, raw));
      const wasUnreadable = this.unreadableFiles.delete(file);
      const prevRaw = this.lastLinksRaw.get(id);
      if (wasUnreadable || (prevRaw !== undefined && prevRaw !== raw)) {
        this.pendingLinksRecovery.add(id);
      }
      this.lastLinksRaw.set(id, raw);
      this.everLoadedLinks.add(id);
      return { ok: true, saved, recovered: this.pendingLinksRecovery.has(id) };
    } catch {
      this.unreadableFiles.add(file);
      return { ok: false };
    }
  }

  markContextRecoveryChecked(id: string): void {
    this.pendingContextRecovery.delete(id);
  }

  markLinksRecoveryChecked(sourceId: string): void {
    this.pendingLinksRecovery.delete(sourceId);
  }

  markAllRecoveryChecked(): void {
    this.pendingContextRecovery.clear();
    this.pendingLinksRecovery.clear();
  }

  readRawContextGeneration(id: string): { ok: true; generation: number } | { ok: false } {
    const disk = this.inspectContextDisk(id);
    if (!disk.ok) return { ok: false };
    if (!disk.saved) return { ok: true, generation: 0 };
    return { ok: true, generation: disk.saved.contextGen ?? Math.max(1, disk.saved.version) };
  }

  readRawLinksSnapshot(sourceId: string): { ok: true; graphGen: number; linkGens: Map<string, number> } | { ok: false } {
    const disk = this.inspectLinksDisk(sourceId);
    if (!disk.ok) return { ok: false };
    const linkGens = new Map<string, number>();
    if (!disk.saved) return { ok: true, graphGen: 0, linkGens };
    for (const [targetId, gen] of Object.entries(disk.saved.retiredLinks ?? {})) {
      linkGens.set(targetId, gen);
    }
    for (const link of disk.saved.links) {
      const gen = link.linkGen ?? 1;
      linkGens.set(link.projectId, Math.max(linkGens.get(link.projectId) ?? 0, gen));
    }
    return {
      ok: true,
      graphGen: disk.saved.graphGen ?? Math.max(1, disk.saved.version),
      linkGens,
    };
  }

  contextScopeState(id: string): (ContextScopeState & { recovered?: boolean }) | undefined {
    const disk = this.inspectContextDisk(id);
    if (!disk.ok) return undefined;
    try {
      const operation = this.operation();
      const current = this.project(id, operation);
      const saved = disk.saved;
      const bindingValid = Boolean(current.binding) && (!saved || (saved.root === current.root && this.bindingsMatch(saved.binding, current.binding)));
      const norm = normalizeGenerationFloor(saved?.contextGen, Math.max(1, saved?.version ?? 1), bindingValid, bindingValid ? 0 : undefined);
      return {
        generation: norm.generation,
        retiredThrough: norm.retiredThrough,
        active: bindingValid,
        bindingDigest: sha256Canonical({
          projectId: id,
          root: current.root,
          binding: current.binding ?? null,
          contentDigest: sha256Utf8(saved && bindingValid ? saved.text : ""),
        }),
        ...(disk.recovered ? { recovered: true } : {}),
      };
    } catch {
      this.unreadableFiles.add(this.contextFile(id));
      return undefined;
    }
  }

  graphScopeState(id: string): (ContextScopeState & { recovered?: boolean }) | undefined {
    const disk = this.inspectLinksDisk(id);
    if (!disk.ok) return undefined;
    try {
      const operation = this.operation();
      const current = this.project(id, operation);
      const read = this.readLinks(id, operation);
      const active = Boolean(current.binding) && !read.binding;
      const norm = normalizeGenerationFloor(read.graphGen, Math.max(1, read.version), active, active ? 0 : undefined);
      return {
        generation: norm.generation,
        retiredThrough: norm.retiredThrough,
        active,
        bindingDigest: sha256Canonical({
          sourceProjectId: id,
          root: current.root,
          binding: current.binding ?? null,
          links: read.links.map(item => ({ projectId: item.projectId, relationship: item.relationship, linkGen: item.linkGen ?? 1 })),
        }),
        ...(disk.recovered ? { recovered: true } : {}),
      };
    } catch {
      this.unreadableFiles.add(this.linksFile(id));
      return undefined;
    }
  }

  linkScopeState(sourceId: string, targetId: string): (ContextScopeState & { recovered?: boolean }) | undefined {
    const disk = this.inspectLinksDisk(sourceId);
    if (!disk.ok) return undefined;
    try {
      const operation = this.operation();
      const read = this.readLinks(sourceId, operation);
      const activeLink = !read.binding ? read.links.find(item => item.projectId === targetId) : undefined;
      const retiredGen = Object.hasOwn(read.retiredLinks, targetId) ? read.retiredLinks[targetId]! : 0;
      if (activeLink) {
        const norm = normalizeGenerationFloor(activeLink.linkGen, 1, true, retiredGen);
        return {
          generation: norm.generation,
          retiredThrough: norm.retiredThrough,
          active: true,
          bindingDigest: sha256Canonical({
            sourceProjectId: sourceId,
            targetProjectId: targetId,
            relationship: activeLink.relationship,
            targetRoot: activeLink.root,
            targetBinding: activeLink.binding ?? null,
          }),
          ...(disk.recovered ? { recovered: true } : {}),
        };
      }
      const norm = normalizeGenerationFloor(retiredGen > 0 ? retiredGen : undefined, 1, false, retiredGen);
      return {
        generation: norm.generation,
        retiredThrough: norm.retiredThrough,
        active: false,
        bindingDigest: sha256Canonical({ sourceProjectId: sourceId, targetProjectId: targetId, active: false, retiredGen: norm.generation }),
        ...(disk.recovered ? { recovered: true } : {}),
      };
    } catch {
      this.unreadableFiles.add(this.linksFile(sourceId));
      return undefined;
    }
  }

  listKnownLinkScopes(): Array<{ sourceId: string; targetId: string; state: ContextScopeState }> {
    const results: Array<{ sourceId: string; targetId: string; state: ContextScopeState }> = [];
    const dir = join(this.config.stateDir, "context-links");
    if (!existsSync(dir)) return results;
    let files: string[];
    try { files = readdirSync(dir); } catch { return results; }
    for (const file of files) {
      if (!file.endsWith(".sealed")) continue;
      const sourceId = file.slice(0, -7);
      if (!projectId.safeParse(sourceId).success) continue;
      let parsed: z.infer<typeof storedLinks>;
      try {
        parsed = storedLinks.parse(unseal<unknown>(this.key, `context-links:${sourceId}`, readFileSync(join(dir, file), "utf8")));
      } catch {
        this.unreadableFiles.add(join(dir, file));
        continue;
      }
      const targets = new Set<string>([
        ...parsed.links.map(link => link.projectId),
        ...Object.keys(parsed.retiredLinks ?? {}),
      ]);
      for (const targetId of [...targets].sort()) {
        const state = this.linkScopeState(sourceId, targetId);
        if (state) results.push({ sourceId, targetId, state });
      }
    }
    return results;
  }

  isContextFileReadable(id: string): boolean {
    const file = this.contextFile(id);
    if (!existsSync(file)) return true;
    try {
      storedContext.parse(unseal<unknown>(this.key, `context:${id}`, readFileSync(file, "utf8")));
      return true;
    } catch {
      this.unreadableFiles.add(file);
      return false;
    }
  }

  isLinksFileReadable(id: string): boolean {
    const file = this.linksFile(id);
    if (!existsSync(file)) return true;
    try {
      storedLinks.parse(unseal<unknown>(this.key, `context-links:${id}`, readFileSync(file, "utf8")));
      return true;
    } catch {
      this.unreadableFiles.add(file);
      return false;
    }
  }

  snapshotWithProvenance(id: string, authority?: ProvenanceAuthorityView): ContextSnapshotWithProvenance {
    const operation = this.operation();
    const own = this.contextFor(id, operation);
    if ("binding" in own) throw new ContentError("Saved context has no matching repository binding. Review and save context for this project before launching.", 409);
    const links = this.readLinks(id, operation);
    if (links.binding) throw new ContentError("Context relationships need review for the current repository binding. Relink them before launching.", 409);
    const sources: ContextSource[] = [{ projectId: id, version: own.version }];
    const chunks = own.text ? [own.text] : [];
    const capturedAt = authority ? authority.nowIso() : new Date().toISOString();
    const enrollmentGenOf = (project: string): number => {
      if (!authority) return 1;
      const resolved = authority.resolveScope({ kind: "enrollment", scopeId: project });
      if (!resolved.ok) {
        throw new AuthorityFenceError(resolved.code, resolved.reason, resolved.code === "authority-unavailable");
      }
      if (!resolved.record.active) {
        throw new AuthorityFenceError("enrollment-retired", `Enrollment for ${project} is retired.`);
      }
      return resolved.record.generation;
    };
    const provenanceEntries: ContextProvenanceEntry[] = [{
      sourceKind: "project-context",
      projectId: id,
      enrollmentGen: enrollmentGenOf(id),
      contextGen: own.contextGen,
      contentDigest: sha256Utf8(own.text),
      capturedAt,
    }];
    const scopes: ScopeKey[] = [
      { kind: "project-halt", scopeId: id },
      { kind: "enrollment", scopeId: id },
      { kind: "context-self", scopeId: id },
      { kind: "context-graph", scopeId: id },
    ];
    for (const link of links.links) {
      const source = this.contextFor(link.projectId, operation);
      if ("binding" in source) throw new ContentError("Linked context has no matching repository binding. Its owner must review and save it before use.", 409);
      sources.push({ projectId: link.projectId, version: source.version, relationship: link.relationship });
      if (source.text) chunks.push(`Linked project context ${JSON.stringify({ projectId: link.projectId, version: source.version, relationship: link.relationship })}:\n${source.text}`);
      const linkId = `${id}->${link.projectId}`;
      const linkGen = link.linkGen ?? 1;
      provenanceEntries.push({
        sourceKind: "project-context-link",
        projectId: link.projectId,
        enrollmentGen: enrollmentGenOf(link.projectId),
        contextGen: source.contextGen,
        contentDigest: sha256Utf8(source.text),
        linkId,
        linkGen,
        capturedAt,
      });
      scopes.push(
        { kind: "project-halt", scopeId: link.projectId },
        { kind: "enrollment", scopeId: link.projectId },
        { kind: "context-self", scopeId: link.projectId },
        { kind: "context-link", scopeId: linkId },
      );
    }
    const text = chunks.join("\n\n");
    if (text.length > 48000) throw new ContentError("Linked context exceeds 48000 characters. Shorten project context or remove a relationship.", 409);
    const authorityStamp = authority ? authority.captureStamp(scopes) : undefined;
    return {
      version: own.version,
      text,
      sources,
      linksVersion: links.version,
      root: links.root,
      provenanceEntries,
      ...(authorityStamp ? { authorityStamp } : {}),
    };
  }

  snapshot(id: string) {
    const { provenanceEntries: _entries, authorityStamp: _stamp, ...base } = this.snapshotWithProvenance(id);
    return base;
  }
}
