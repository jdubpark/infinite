import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  ACCOUNT_ID_REGEX,
  isForbiddenSubscriptionEnvKey,
  providerAccountsConfigSchema,
  type CodexHomeMode,
  type ContinuationDomainConfig,
  type ProviderAccountsConfig,
  type ProviderAccountsResponse,
  type ProviderInstanceConfig,
  type PublicContinuationDomain,
  type PublicProviderInstance,
  type PublicSubscriptionAccount,
  type QuotaPoolConfig,
  type QuotaSnapshot,
  type SubscriptionAccountConfig,
} from "./wave-p0-types.js";
import type { Config, Project, Provider } from "./types.js";
import { unsealWith, writeSealed } from "./vault.js";

const DEFAULT_STALE_AFTER_MS = 5 * 60_000;
const PROVIDER_ACCOUNTS_SCOPE = "provider-accounts";
const PROVIDER_ACCOUNTS_FILE = "provider-accounts.sealed";

function synthesizedId(prefix: "inst-" | "cont-", accountId: string): string {
  const direct = `${prefix}${accountId}`;
  if (direct.length <= 64) return direct;
  const digest = createHash("sha256").update(accountId).digest("hex").slice(0, 8);
  return `${prefix}${accountId.slice(0, 50)}-${digest}`;
}

export class ProviderAccountError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProviderAccountError";
  }
}

export type ResolvedProviderInstance = Omit<ProviderInstanceConfig, "continuationId" | "quotaPoolId"> & {
  continuationId: string;
  quotaPoolId: string;
};

export interface ResolvedQuotaPool {
  id: string;
  provider: Provider;
  label: string;
  accountIds: string[];
  staleAfterMs: number;
  probe?: QuotaPoolConfig["probe"];
}

export interface ResolvedProviderLaunch {
  provider: Provider;
  accountId: string;
  providerInstanceId: string;
  continuationId: string;
  quotaPoolId: string;
  bindingVersion: number;
  account: SubscriptionAccountConfig;
  instance: ResolvedProviderInstance;
  continuation: ContinuationDomainConfig;
}

interface StoredAccountRuntimeState {
  bindingVersion: number;
  authFingerprint?: string;
  authMtimeMs?: number;
  updatedAt: string;
}

interface StoredProviderAccountsState {
  version: 1;
  accounts: Record<string, StoredAccountRuntimeState>;
}

interface DiskAuthFingerprint {
  fingerprint: string;
  mtimeMs: number;
}

const storedAccountSchema = z.object({
  bindingVersion: z.number().int().min(1),
  authFingerprint: z.string().min(1).optional(),
  authMtimeMs: z.number().finite().optional(),
  updatedAt: z.string().min(1),
}).strict();

const isSafeRecordKey = (key: string) =>
  key !== "__proto__" && key !== "constructor" && key !== "prototype" && !(key in Object.prototype);

function parseStoredProviderAccountsState(raw: unknown): StoredProviderAccountsState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid provider account runtime state");
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1 || record.accounts === null || typeof record.accounts !== "object" || Array.isArray(record.accounts)) {
    throw new Error("Invalid provider account runtime state");
  }
  const accounts: Record<string, StoredAccountRuntimeState> = {};
  for (const [accountId, entry] of Object.entries(record.accounts as Record<string, unknown>)) {
    if (!isSafeRecordKey(accountId) || !ACCOUNT_ID_REGEX.test(accountId)) {
      throw new Error("Invalid provider account runtime state");
    }
    const parsed = storedAccountSchema.safeParse(entry);
    if (!parsed.success) {
      throw new Error("Invalid provider account runtime state");
    }
    accounts[accountId] = parsed.data;
  }
  return { version: 1, accounts };
}

function computeAuthFingerprint(authFile: string | undefined): DiskAuthFingerprint | undefined {
  if (!authFile) return undefined;
  try {
    const info = lstatSync(authFile);
    if (!info.isFile()) return undefined;
    const content = readFileSync(authFile);
    return {
      fingerprint: createHash("sha256").update(content).digest("hex"),
      mtimeMs: info.mtimeMs,
    };
  } catch {
    return undefined;
  }
}

export function assertAccountAuthorizedForProject(
  project: Pick<Project, "id" | "authorizedAccounts"> | undefined,
  accountId: string | undefined,
): void {
  if (!project || project.authorizedAccounts === undefined) return;
  if (!accountId || !project.authorizedAccounts.includes(accountId)) {
    throw new ProviderAccountError(
      403,
      "account-not-authorized",
      accountId
        ? `Account "${accountId}" is not authorized for project "${project.id}"`
        : `No authorized provider account was selected for project "${project.id}"`,
    );
  }
}

function validateAndNormalizeConfig(rawConfig: ProviderAccountsConfig | undefined): ProviderAccountsConfig {
  if (!rawConfig) {
    return { accounts: [], instances: [], continuations: [], quotaPools: [] };
  }
  for (const account of rawConfig.accounts ?? []) {
    if (account.kind !== undefined && account.kind !== "subscription") {
      throw new ProviderAccountError(
        400,
        "subscriptions-only",
        `Account "${account.id}" must use kind "subscription"`,
      );
    }
    if (account.env) {
      for (const envKey of Object.keys(account.env)) {
        if (isForbiddenSubscriptionEnvKey(envKey)) {
          throw new ProviderAccountError(
            400,
            "forbidden-subscription-env",
            `Subscription account "${account.id}" cannot configure forbidden environment variable "${envKey}"`,
          );
        }
      }
    }
  }
  const parsed = providerAccountsConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]?.message ?? "Invalid provider accounts configuration";
    throw new ProviderAccountError(400, "invalid-provider-accounts-config", issue);
  }
  const continuationIds = new Set<string>();
  for (const continuation of parsed.data.continuations) {
    if (continuationIds.has(continuation.id)) {
      throw new ProviderAccountError(400, "invalid-provider-accounts-config", `Duplicate continuation domain "${continuation.id}"`);
    }
    continuationIds.add(continuation.id);
  }
  const poolIds = new Set<string>();
  for (const pool of parsed.data.quotaPools) {
    if (poolIds.has(pool.id)) {
      throw new ProviderAccountError(400, "invalid-provider-accounts-config", `Duplicate quota pool "${pool.id}"`);
    }
    poolIds.add(pool.id);
  }
  return parsed.data;
}

interface ProviderAccountIndex {
  accountsList: SubscriptionAccountConfig[];
  accountById: Map<string, SubscriptionAccountConfig>;
  instancesList: ResolvedProviderInstance[];
  instanceById: Map<string, ResolvedProviderInstance>;
  instancesByAccount: Map<string, ResolvedProviderInstance[]>;
  continuationsList: ContinuationDomainConfig[];
  continuationById: Map<string, ContinuationDomainConfig>;
  poolsList: ResolvedQuotaPool[];
  poolById: Map<string, ResolvedQuotaPool>;
}

function failAccount(status: number, code: string, message: string): never {
  throw new ProviderAccountError(status, code, message);
}

function buildProviderAccountIndex(rawConfig: ProviderAccountsConfig | undefined, stateDir: string): ProviderAccountIndex {
  const normalized = validateAndNormalizeConfig(rawConfig);
  const accountsList: SubscriptionAccountConfig[] = [];
  const accountById = new Map<string, SubscriptionAccountConfig>();
  const instancesList: ResolvedProviderInstance[] = [];
  const instanceById = new Map<string, ResolvedProviderInstance>();
  const instancesByAccount = new Map<string, ResolvedProviderInstance[]>();
  const continuationsList: ContinuationDomainConfig[] = [];
  const continuationById = new Map<string, ContinuationDomainConfig>();
  const poolsList: ResolvedQuotaPool[] = [];
  const poolById = new Map<string, ResolvedQuotaPool>();

  const explicitContinuations = new Map(normalized.continuations.map(c => [c.id, { ...c }]));
  const explicitPools = new Map(normalized.quotaPools.map(p => [p.id, { ...p }]));
  const explicitInstancesByAccount = new Map<string, ProviderInstanceConfig[]>();
  for (const instance of normalized.instances) {
    const existing = explicitInstancesByAccount.get(instance.accountId) ?? [];
    existing.push(instance);
    explicitInstancesByAccount.set(instance.accountId, existing);
  }

  const poolAccountsMap = new Map<string, Set<string>>();
  const poolProviderMap = new Map<string, Provider>();
  const continuationMembers = new Map<string, SubscriptionAccountConfig[]>();

  for (const account of normalized.accounts) {
    const clonedAccount: SubscriptionAccountConfig = { ...account, ...(account.env ? { env: { ...account.env } } : {}) };
    accountsList.push(clonedAccount);
    accountById.set(clonedAccount.id, clonedAccount);

    const contId = clonedAccount.continuationId ?? synthesizedId("cont-", clonedAccount.id);
    const explicitCont = explicitContinuations.get(contId);
    if (explicitCont && explicitCont.provider !== clonedAccount.provider) {
      failAccount(400, "continuation-provider-mismatch", `Account "${clonedAccount.id}" (${clonedAccount.provider}) cannot bind to continuation "${contId}" (${explicitCont.provider})`);
    }
    if (explicitCont?.codexHomeMode === "shadow" && clonedAccount.provider !== "codex") {
      failAccount(400, "invalid-provider-accounts-config", `Shadow continuation "${contId}" is only supported for Codex accounts`);
    }
    const contGroup = continuationMembers.get(contId) ?? [];
    contGroup.push(clonedAccount);
    continuationMembers.set(contId, contGroup);

    const explicitPool = explicitPools.get(clonedAccount.quotaPoolId);
    if (explicitPool && explicitPool.provider !== clonedAccount.provider) {
      failAccount(400, "quota-pool-provider-mismatch", `Account "${clonedAccount.id}" (${clonedAccount.provider}) cannot bind to quota pool "${clonedAccount.quotaPoolId}" (${explicitPool.provider})`);
    }
    const prevPoolProvider = poolProviderMap.get(clonedAccount.quotaPoolId);
    if (prevPoolProvider && prevPoolProvider !== clonedAccount.provider) {
      failAccount(400, "quota-pool-provider-mismatch", `Quota pool "${clonedAccount.quotaPoolId}" cannot mix providers`);
    }
    poolProviderMap.set(clonedAccount.quotaPoolId, clonedAccount.provider);
    const poolAccs = poolAccountsMap.get(clonedAccount.quotaPoolId) ?? new Set<string>();
    poolAccs.add(clonedAccount.id);
    poolAccountsMap.set(clonedAccount.quotaPoolId, poolAccs);
  }

  const providersWithExplicitDefault = new Set<Provider>();
  for (const instance of normalized.instances) {
    if (instance.default && instance.enabled && accountById.get(instance.accountId)?.enabled) {
      providersWithExplicitDefault.add(instance.provider);
    }
  }

  const firstSynthesizedDefaultByProvider = new Set<Provider>();
  for (const account of accountsList) {
    const explicitForAccount = explicitInstancesByAccount.get(account.id);
    const candidates: ProviderInstanceConfig[] = explicitForAccount && explicitForAccount.length > 0
      ? explicitForAccount
      : [(() => {
          const defaultInstanceId = synthesizedId("inst-", account.id);
          if (normalized.instances.some(inst => inst.id === defaultInstanceId)) {
            failAccount(400, "invalid-provider-accounts-config", `Default instance identifier "${defaultInstanceId}" collides with an explicit provider instance`);
          }
          const shouldDefault = account.enabled && !providersWithExplicitDefault.has(account.provider) && !firstSynthesizedDefaultByProvider.has(account.provider);
          if (shouldDefault) firstSynthesizedDefaultByProvider.add(account.provider);
          return { id: defaultInstanceId, provider: account.provider, label: account.label, accountId: account.id, enabled: account.enabled, default: shouldDefault };
        })()];

    for (const rawInstance of candidates) {
      const contId = rawInstance.continuationId ?? account.continuationId ?? synthesizedId("cont-", account.id);
      const explicitCont = explicitContinuations.get(contId);
      if (explicitCont && explicitCont.provider !== rawInstance.provider) {
        failAccount(400, "continuation-provider-mismatch", `Instance "${rawInstance.id}" (${rawInstance.provider}) cannot bind to continuation "${contId}" (${explicitCont.provider})`);
      }
      const members = continuationMembers.get(contId) ?? [];
      if (members.some(member => member.provider !== rawInstance.provider)) {
        failAccount(400, "continuation-provider-mismatch", `Continuation "${contId}" cannot mix providers`);
      }
      if (!members.includes(account)) {
        members.push(account);
        continuationMembers.set(contId, members);
      }

      const poolId = rawInstance.quotaPoolId ?? account.quotaPoolId;
      const explicitPool = explicitPools.get(poolId);
      if (explicitPool && explicitPool.provider !== rawInstance.provider) {
        failAccount(400, "quota-pool-provider-mismatch", `Instance "${rawInstance.id}" (${rawInstance.provider}) cannot bind to quota pool "${poolId}" (${explicitPool.provider})`);
      }
      const prevPoolProvider = poolProviderMap.get(poolId);
      if (prevPoolProvider && prevPoolProvider !== rawInstance.provider) {
        failAccount(400, "quota-pool-provider-mismatch", `Quota pool "${poolId}" cannot mix providers`);
      }
      poolProviderMap.set(poolId, rawInstance.provider);
      const poolAccs = poolAccountsMap.get(poolId) ?? new Set<string>();
      poolAccs.add(account.id);
      poolAccountsMap.set(poolId, poolAccs);

      const resolved: ResolvedProviderInstance = {
        ...rawInstance, continuationId: contId, quotaPoolId: poolId,
        ...(rawInstance.models ? { models: [...rawInstance.models] } : {}),
        ...(rawInstance.agentOverride ? { agentOverride: { ...rawInstance.agentOverride } } : {}),
      };
      instancesList.push(resolved);
      instanceById.set(resolved.id, resolved);
      const byAcc = instancesByAccount.get(account.id) ?? [];
      byAcc.push(resolved);
      instancesByAccount.set(account.id, byAcc);
    }
  }

  for (const explicitCont of explicitContinuations.values()) {
    continuationsList.push(explicitCont);
    continuationById.set(explicitCont.id, explicitCont);
  }
  for (const [contId, members] of continuationMembers.entries()) {
    if (continuationById.has(contId)) continue;
    const first = members[0]!;
    const mode: CodexHomeMode | undefined = members.some(m => m.codexHomeMode === "shadow") ? "shadow" : first.codexHomeMode;
    const synthesized: ContinuationDomainConfig = {
      id: contId, provider: first.provider, label: members.length === 1 ? first.label : contId,
      rootDir: join(stateDir, "provider-continuations", contId), ...(mode ? { codexHomeMode: mode } : {}),
    };
    continuationsList.push(synthesized);
    continuationById.set(contId, synthesized);
  }

  for (const explicitPool of explicitPools.values()) {
    const resolvedPool: ResolvedQuotaPool = {
      id: explicitPool.id, provider: explicitPool.provider, label: explicitPool.label,
      accountIds: [...(poolAccountsMap.get(explicitPool.id) ?? [])],
      staleAfterMs: explicitPool.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
      ...(explicitPool.probe ? { probe: { ...explicitPool.probe } } : {}),
    };
    poolsList.push(resolvedPool);
    poolById.set(resolvedPool.id, resolvedPool);
  }
  for (const [poolId, accSet] of poolAccountsMap.entries()) {
    if (poolById.has(poolId)) continue;
    const accountIds = [...accSet];
    const firstAccount = accountById.get(accountIds[0]!)!;
    const synthesized: ResolvedQuotaPool = {
      id: poolId, provider: firstAccount.provider, label: accountIds.length === 1 ? firstAccount.label : poolId,
      accountIds, staleAfterMs: DEFAULT_STALE_AFTER_MS,
    };
    poolsList.push(synthesized);
    poolById.set(poolId, synthesized);
  }

  return { accountsList, accountById, instancesList, instanceById, instancesByAccount, continuationsList, continuationById, poolsList, poolById };
}

function selectProviderLaunchTarget(
  index: ProviderAccountIndex,
  input: { provider: Provider; project?: Pick<Project, "id" | "authorizedAccounts">; accountId?: string; providerInstanceId?: string; quotaPoolId?: string },
): { selectedAccount: SubscriptionAccountConfig; selectedInstance: ResolvedProviderInstance } | undefined {
  const providerAccounts = index.accountsList.filter(acc => acc.provider === input.provider);
  if (providerAccounts.length === 0 && input.project?.authorizedAccounts === undefined && input.accountId === undefined && input.providerInstanceId === undefined) {
    return undefined;
  }

  let selectedInstance: ResolvedProviderInstance;
  let selectedAccount: SubscriptionAccountConfig;

  if (input.providerInstanceId !== undefined) {
    const found = index.instanceById.get(input.providerInstanceId);
    if (!found) {
      if (input.project?.authorizedAccounts !== undefined && input.accountId !== undefined) assertAccountAuthorizedForProject(input.project, input.accountId);
      failAccount(404, "provider-instance-not-found", `Provider instance "${input.providerInstanceId}" is not configured`);
    }
    if (found.provider !== input.provider) failAccount(400, "provider-mismatch", `Provider instance "${found.id}" belongs to "${found.provider}", not "${input.provider}"`);
    if (input.accountId !== undefined && found.accountId !== input.accountId) failAccount(400, "account-instance-mismatch", `Provider instance "${found.id}" is bound to account "${found.accountId}", not "${input.accountId}"`);
    if (input.quotaPoolId !== undefined && found.quotaPoolId !== input.quotaPoolId) failAccount(400, "pool-instance-mismatch", `Provider instance "${found.id}" belongs to quota pool "${found.quotaPoolId}", not "${input.quotaPoolId}"`);
    const account = index.accountById.get(found.accountId) ?? failAccount(404, "account-not-found", `Account "${found.accountId}" for instance "${found.id}" was not found`);
    assertAccountAuthorizedForProject(input.project, account.id);
    if (!account.enabled || !found.enabled) failAccount(409, "account-disabled", `Provider instance "${found.id}" is disabled`);
    selectedInstance = found;
    selectedAccount = account;
  } else if (input.accountId !== undefined) {
    assertAccountAuthorizedForProject(input.project, input.accountId);
    const account = index.accountById.get(input.accountId) ?? failAccount(404, "account-not-found", `Provider account "${input.accountId}" is not configured`);
    if (account.provider !== input.provider) failAccount(400, "provider-mismatch", `Account "${account.id}" belongs to "${account.provider}", not "${input.provider}"`);
    if (!account.enabled) failAccount(409, "account-disabled", `Provider account "${account.id}" is disabled`);
    const candidates = (index.instancesByAccount.get(account.id) ?? []).filter(inst => inst.enabled);
    if (candidates.length === 0) failAccount(409, "account-disabled", `No enabled provider instance exists for account "${account.id}"`);
    const poolFiltered = input.quotaPoolId !== undefined ? candidates.filter(inst => inst.quotaPoolId === input.quotaPoolId) : candidates;
    if (poolFiltered.length === 0) failAccount(400, "pool-instance-mismatch", `Account "${account.id}" has no enabled provider instance in quota pool "${input.quotaPoolId}"`);
    selectedInstance = poolFiltered.find(inst => inst.default) ?? poolFiltered[0]!;
    selectedAccount = account;
  } else {
    const enabledInstances = index.instancesList.filter(inst => inst.provider === input.provider && inst.enabled && Boolean(index.accountById.get(inst.accountId)?.enabled));
    let candidates: ResolvedProviderInstance[];
    if (input.project?.authorizedAccounts !== undefined) {
      const authorizedSet = new Set(input.project.authorizedAccounts);
      candidates = enabledInstances.filter(inst => authorizedSet.has(inst.accountId));
      if (candidates.length === 0) failAccount(403, "account-not-authorized", `No authorized "${input.provider}" account is available for project "${input.project.id}"`);
    } else {
      if (enabledInstances.length === 0) failAccount(409, "account-disabled", `No enabled "${input.provider}" account is available`);
      candidates = enabledInstances;
    }
    if (input.quotaPoolId !== undefined) {
      const poolMatching = candidates.filter(inst => inst.quotaPoolId === input.quotaPoolId);
      if (poolMatching.length === 0) {
        if (input.project?.authorizedAccounts !== undefined && enabledInstances.some(inst => inst.quotaPoolId === input.quotaPoolId)) {
          failAccount(403, "account-not-authorized", `No authorized "${input.provider}" account is available in quota pool "${input.quotaPoolId}" for project "${input.project.id}"`);
        }
        failAccount(400, "pool-instance-mismatch", `No enabled "${input.provider}" provider instance belongs to quota pool "${input.quotaPoolId}"`);
      }
      selectedInstance = poolMatching.find(inst => inst.default) ?? poolMatching[0]!;
    } else {
      selectedInstance = candidates.find(inst => inst.default) ?? candidates[0]!;
    }
    selectedAccount = index.accountById.get(selectedInstance.accountId)!;
    assertAccountAuthorizedForProject(input.project, selectedAccount.id);
  }
  return { selectedAccount, selectedInstance };
}

function peekQuotaScopeFromIndex(
  index: ProviderAccountIndex,
  input: { provider: Provider; project?: Pick<Project, "id" | "authorizedAccounts">; accountId?: string; providerInstanceId?: string; quotaPoolId?: string },
): { accountId?: string; providerInstanceId?: string; quotaPoolId?: string } {
  const fallback = {
    ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
    ...(input.providerInstanceId !== undefined ? { providerInstanceId: input.providerInstanceId } : {}),
    ...(input.quotaPoolId !== undefined ? { quotaPoolId: input.quotaPoolId } : {}),
  };
  try {
    const selected = selectProviderLaunchTarget(index, input);
    if (!selected) return fallback;
    return { accountId: selected.selectedAccount.id, providerInstanceId: selected.selectedInstance.id, quotaPoolId: selected.selectedInstance.quotaPoolId };
  } catch {
    return fallback;
  }
}

export function resolveConfiguredProfileScope(
  config: Pick<Config, "providerAccounts" | "projects">,
  projectId: string,
  provider: Provider,
  profile?: { accountId?: string; providerInstanceId?: string; quotaPoolId?: string },
): { accountId?: string; providerInstanceId?: string; quotaPoolId?: string } {
  const base = {
    ...(profile?.accountId !== undefined ? { accountId: profile.accountId } : {}),
    ...(profile?.providerInstanceId !== undefined ? { providerInstanceId: profile.providerInstanceId } : {}),
    ...(profile?.quotaPoolId !== undefined ? { quotaPoolId: profile.quotaPoolId } : {}),
  };
  if (!config.providerAccounts || config.providerAccounts.accounts.length === 0) return base;
  const project = config.projects?.find(item => item.id === projectId);
  try {
    return peekQuotaScopeFromIndex(buildProviderAccountIndex(config.providerAccounts, "/var/empty"), { provider, ...(project ? { project } : {}), ...base });
  } catch {
    return base;
  }
}

export class ProviderAccountRegistry {
  private readonly stateFile: string;
  private readonly index: ProviderAccountIndex;
  private readonly poolRotationListeners = new Set<(quotaPoolId: string, newPoolBindingVersion: number) => void>();
  private runtimeState: StoredProviderAccountsState;

  constructor(
    config: Pick<Config, "stateDir" | "providerAccounts">,
    private readonly key: Buffer,
  ) {
    this.stateFile = join(config.stateDir, PROVIDER_ACCOUNTS_FILE);
    this.index = buildProviderAccountIndex(config.providerAccounts, config.stateDir);
    this.runtimeState = existsSync(this.stateFile)
      ? unsealWith(this.key, PROVIDER_ACCOUNTS_SCOPE, readFileSync(this.stateFile, "utf8"), parseStoredProviderAccountsState)
      : { version: 1, accounts: {} };
    const changed = this.reconcileRuntimeState();
    if ((changed || !existsSync(this.stateFile)) && this.index.accountsList.length > 0) this.persistRuntimeState();
  }

  private persistRuntimeState(): void {
    writeSealed(this.stateFile, this.key, PROVIDER_ACCOUNTS_SCOPE, this.runtimeState);
  }

  private reconcileRuntimeState(): boolean {
    let changed = false;
    const nowIso = new Date().toISOString();
    for (const account of this.index.accountsList) {
      const wasNew = !this.runtimeState.accounts[account.id];
      if (this.syncAccountEntry(account, nowIso) || wasNew) {
        changed = true;
      }
    }
    return changed;
  }

  private syncAccountEntry(account: SubscriptionAccountConfig, nowIso = new Date().toISOString()): boolean {
    const existing = this.runtimeState.accounts[account.id];
    const disk = computeAuthFingerprint(account.authFile);
    if (!existing) {
      this.runtimeState.accounts[account.id] = {
        bindingVersion: 1,
        ...(disk ? { authFingerprint: disk.fingerprint, authMtimeMs: disk.mtimeMs } : {}),
        updatedAt: nowIso,
      };
      return false;
    }
    if (!disk) return false;
    if (existing.authFingerprint === undefined && existing.authMtimeMs === undefined) {
      existing.authFingerprint = disk.fingerprint;
      existing.authMtimeMs = disk.mtimeMs;
      existing.updatedAt = nowIso;
      return true;
    }
    if (disk.fingerprint !== existing.authFingerprint || disk.mtimeMs !== existing.authMtimeMs) {
      existing.bindingVersion += 1;
      existing.authFingerprint = disk.fingerprint;
      existing.authMtimeMs = disk.mtimeMs;
      existing.updatedAt = nowIso;
      return true;
    }
    return false;
  }

  private poolBindingVersion(pool: ResolvedQuotaPool): number {
    let version = 1;
    for (const accountId of pool.accountIds) {
      version = Math.max(version, this.bindingVersion(accountId));
    }
    return version;
  }

  private notifyPoolsForAccounts(accountIds: Iterable<string>): void {
    if (this.poolRotationListeners.size === 0) return;
    const rotatedSet = new Set(accountIds);
    if (rotatedSet.size === 0) return;
    for (const pool of this.index.poolsList) {
      if (!pool.accountIds.some(id => rotatedSet.has(id))) continue;
      const poolVersion = this.poolBindingVersion(pool);
      for (const listener of this.poolRotationListeners) {
        listener(pool.id, poolVersion);
      }
    }
  }

  onPoolBindingRotated(listener: (quotaPoolId: string, newPoolBindingVersion: number) => void): () => void {
    this.poolRotationListeners.add(listener);
    return () => {
      this.poolRotationListeners.delete(listener);
    };
  }

  attachQuotaStore(store: { invalidatePool(quotaPoolId: string, newBindingVersion: number): void }): () => void {
    return this.onPoolBindingRotated((quotaPoolId, newPoolBindingVersion) => {
      store.invalidatePool(quotaPoolId, newPoolBindingVersion);
    });
  }

  bindingVersion(accountId: string): number {
    const entry = this.runtimeState.accounts[accountId];
    if (entry) return entry.bindingVersion;
    if (!this.index.accountById.has(accountId)) {
      throw new ProviderAccountError(404, "account-not-found", `Unknown provider account "${accountId}"`);
    }
    return 1;
  }

  rotateBinding(accountId: string): number {
    const account = this.index.accountById.get(accountId);
    if (!account) {
      throw new ProviderAccountError(404, "account-not-found", `Unknown provider account "${accountId}"`);
    }
    const existing = this.runtimeState.accounts[accountId];
    const nextVersion = (existing?.bindingVersion ?? 1) + 1;
    const disk = computeAuthFingerprint(account.authFile);
    this.runtimeState.accounts[accountId] = {
      bindingVersion: nextVersion,
      ...(disk ? { authFingerprint: disk.fingerprint, authMtimeMs: disk.mtimeMs } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.persistRuntimeState();
    this.notifyPoolsForAccounts([accountId]);
    return nextVersion;
  }

  syncBindings(): string[] {
    const rotated: string[] = [];
    let touched = false;
    const nowIso = new Date().toISOString();
    for (const account of this.index.accountsList) {
      const before = this.runtimeState.accounts[account.id]?.bindingVersion;
      const updated = this.syncAccountEntry(account, nowIso);
      if (updated) {
        touched = true;
        const after = this.runtimeState.accounts[account.id]?.bindingVersion;
        if (before !== undefined && after !== undefined && after > before) {
          rotated.push(account.id);
        }
      }
    }
    if (touched) {
      this.persistRuntimeState();
    }
    if (rotated.length > 0) {
      this.notifyPoolsForAccounts(rotated);
    }
    return rotated;
  }

  getAccount(accountId: string): SubscriptionAccountConfig | undefined {
    const account = this.index.accountById.get(accountId);
    return account ? { ...account, ...(account.env ? { env: { ...account.env } } : {}) } : undefined;
  }

  getInstance(instanceId: string): ResolvedProviderInstance | undefined {
    const instance = this.index.instanceById.get(instanceId);
    return instance ? { ...instance } : undefined;
  }

  getContinuation(continuationId: string): ContinuationDomainConfig | undefined {
    const continuation = this.index.continuationById.get(continuationId);
    return continuation ? { ...continuation } : undefined;
  }

  resolvePool(quotaPoolId: string): ResolvedQuotaPool | undefined {
    const pool = this.index.poolById.get(quotaPoolId);
    return pool ? { ...pool, accountIds: [...pool.accountIds] } : undefined;
  }

  listAccounts(): SubscriptionAccountConfig[] {
    return this.index.accountsList.map(account => ({ ...account, ...(account.env ? { env: { ...account.env } } : {}) }));
  }

  listInstances(): ResolvedProviderInstance[] {
    return this.index.instancesList.map(instance => ({ ...instance }));
  }

  listContinuations(): ContinuationDomainConfig[] {
    return this.index.continuationsList.map(continuation => ({ ...continuation }));
  }

  listPools(): ResolvedQuotaPool[] {
    return this.index.poolsList.map(pool => ({ ...pool, accountIds: [...pool.accountIds] }));
  }

  peekQuotaScope(input: {
    provider: Provider;
    project?: Pick<Project, "id" | "authorizedAccounts">;
    accountId?: string;
    providerInstanceId?: string;
    quotaPoolId?: string;
  }): { accountId?: string; providerInstanceId?: string; quotaPoolId?: string } {
    return peekQuotaScopeFromIndex(this.index, input);
  }

  resolveLaunchSelection(input: {
    provider: Provider;
    project?: Pick<Project, "id" | "authorizedAccounts">;
    accountId?: string;
    providerInstanceId?: string;
    quotaPoolId?: string;
  }): ResolvedProviderLaunch | undefined {
    const selected = selectProviderLaunchTarget(this.index, input);
    if (!selected) return undefined;
    const { selectedAccount, selectedInstance } = selected;

    const versionBefore = this.bindingVersion(selectedAccount.id);
    if (this.syncAccountEntry(selectedAccount)) {
      this.persistRuntimeState();
      if (this.bindingVersion(selectedAccount.id) > versionBefore) {
        this.notifyPoolsForAccounts([selectedAccount.id]);
      }
    }
    const continuation = this.index.continuationById.get(selectedInstance.continuationId);
    if (!continuation) {
      throw new ProviderAccountError(
        500,
        "continuation-not-found",
        `Continuation domain "${selectedInstance.continuationId}" is missing`,
      );
    }
    const version = this.bindingVersion(selectedAccount.id);

    return {
      provider: input.provider,
      accountId: selectedAccount.id,
      providerInstanceId: selectedInstance.id,
      continuationId: selectedInstance.continuationId,
      quotaPoolId: selectedInstance.quotaPoolId,
      bindingVersion: version,
      account: { ...selectedAccount, ...(selectedAccount.env ? { env: { ...selectedAccount.env } } : {}) },
      instance: { ...selectedInstance },
      continuation: { ...continuation },
    };
  }

  publicView(quotaSnapshots?: readonly QuotaSnapshot[]): ProviderAccountsResponse {
    const snapshotMap = new Map<string, QuotaSnapshot>();
    for (const snapshot of quotaSnapshots ?? []) {
      snapshotMap.set(snapshot.quotaPoolId, {
        ...snapshot,
        accountIds: [...snapshot.accountIds],
        windows: snapshot.windows.map(window => ({ ...window })),
      });
    }

    const accounts: PublicSubscriptionAccount[] = this.index.accountsList.map(account => ({
      id: account.id,
      provider: account.provider,
      label: account.label,
      kind: "subscription",
      quotaPoolId: account.quotaPoolId,
      continuationId: account.continuationId ?? synthesizedId("cont-", account.id),
      bindingVersion: this.bindingVersion(account.id),
      enabled: account.enabled,
      ...(account.codexHomeMode ? { codexHomeMode: account.codexHomeMode } : {}),
      ...(account.planUsd !== undefined ? { planUsd: account.planUsd } : {}),
    }));

    const instances: PublicProviderInstance[] = this.index.instancesList.map(instance => ({
      id: instance.id,
      provider: instance.provider,
      label: instance.label,
      accountId: instance.accountId,
      continuationId: instance.continuationId,
      quotaPoolId: instance.quotaPoolId,
      enabled: instance.enabled,
      default: instance.default,
      ...(instance.models ? { models: [...instance.models] } : {}),
    }));

    const continuations: PublicContinuationDomain[] = this.index.continuationsList.map(continuation => ({
      id: continuation.id,
      provider: continuation.provider,
      label: continuation.label ?? continuation.id,
      ...(continuation.codexHomeMode ? { codexHomeMode: continuation.codexHomeMode } : {}),
      sharedInstanceIds: this.index.instancesList
        .filter(inst => inst.continuationId === continuation.id)
        .map(inst => inst.id),
    }));

    const quotaPools: QuotaSnapshot[] = this.index.poolsList.map(pool => {
      const poolBindingVersion = this.poolBindingVersion(pool);
      const existing = snapshotMap.get(pool.id);
      if (existing && (existing.bindingVersion === undefined || existing.bindingVersion >= poolBindingVersion)) {
        return existing;
      }
      return {
        quotaPoolId: pool.id,
        provider: pool.provider,
        label: pool.label,
        accountIds: [...pool.accountIds],
        status: "unknown",
        source: "estimated",
        windows: [],
        fetchedAt: null,
        staleAfterMs: pool.staleAfterMs,
        bindingVersion: poolBindingVersion,
      };
    });

    return { accounts, instances, continuations, quotaPools };
  }
}
