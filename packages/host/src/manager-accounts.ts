import type { RuntimeProcess } from "./team-retirement.js";
import type { TeamModelProfile } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { AgentProfile, Config, Project, Provider } from "./types.js";
import { prepareProviderLaunchEnv } from "./credential-bindings.js";
import { ProviderAccountRegistry, resolveConfiguredProfileScope, type ResolvedProviderLaunch } from "./provider-accounts.js";

export function mergeRecordedRuntimeTree(known: RuntimeProcess[], current: RuntimeProcess[]): RuntimeProcess[] {
  const prior = new Map(known.map(row => [row.pid, row]));
  const observed = new Map(current.map(row => [row.pid, row]));
  for (const row of known) {
    const now = observed.get(row.pid);
    if (now && now.born !== row.born) throw new TeamError(409, "runtime-identity-changed", "A recorded process ID now belongs to a different process.");
  }
  const roots = new Set(known.filter(row => {
    const now = observed.get(row.pid);
    return now?.born === row.born && !now.state.startsWith("Z");
  }).map(row => row.pid));
  for (;;) {
    const before = roots.size;
    for (const row of current) if (roots.has(row.parent)) roots.add(row.pid);
    if (roots.size === before) break;
  }
  for (const row of current) if (roots.has(row.pid)) {
    if (row.pid <= 1 || row.pid === process.pid) throw new TeamError(409, "runtime-identity-changed", "The runtime tree contains an unsafe process identity.");
    const old = prior.get(row.pid);
    if (old && old.born !== row.born) throw new TeamError(409, "runtime-identity-changed", "A discovered process ID now belongs to a different process.");
    prior.set(row.pid, row);
  }
  return [...prior.values()];
}

export function resolveSessionAccountGate(
  config: Config,
  key: Buffer,
  existingRegistry: ProviderAccountRegistry | undefined,
  input: {
    provider: Provider;
    project: Project;
    accountId?: string;
    providerInstanceId?: string;
    teamModelProfile?: TeamModelProfile;
  },
): { registry?: ProviderAccountRegistry; selection?: ResolvedProviderLaunch } {
  const accountId = input.accountId ?? input.teamModelProfile?.accountId;
  const providerInstanceId = input.providerInstanceId ?? input.teamModelProfile?.providerInstanceId;
  const quotaPoolId = input.teamModelProfile?.quotaPoolId;
  if (
    !existingRegistry
    && !config.providerAccounts
    && input.project.authorizedAccounts === undefined
    && accountId === undefined
    && providerInstanceId === undefined
  ) {
    return {};
  }
  const registry = existingRegistry ?? new ProviderAccountRegistry(config, key);
  const selection = registry.resolveLaunchSelection({
    provider: input.provider,
    project: input.project,
    accountId,
    providerInstanceId,
    ...(quotaPoolId !== undefined ? { quotaPoolId } : {}),
  });
  return { registry, selection };
}

export function resolveManagerProfileScope(
  config: Config,
  registry: ProviderAccountRegistry | undefined,
  provider: Provider,
  projectId: string,
  profile?: Pick<TeamModelProfile, "accountId" | "providerInstanceId" | "quotaPoolId">,
): { accountId?: string; providerInstanceId?: string; quotaPoolId?: string } {
  const project = config.projects.find(item => item.id === projectId);
  if (registry) {
    return registry.peekQuotaScope({
      provider,
      ...(project ? { project } : {}),
      ...(profile?.accountId !== undefined ? { accountId: profile.accountId } : {}),
      ...(profile?.providerInstanceId !== undefined ? { providerInstanceId: profile.providerInstanceId } : {}),
      ...(profile?.quotaPoolId !== undefined ? { quotaPoolId: profile.quotaPoolId } : {}),
    });
  }
  return resolveConfiguredProfileScope(config, projectId, provider, profile);
}

export function materializeSessionAccountProfile(
  config: Config,
  profile: AgentProfile,
  selection: ResolvedProviderLaunch | undefined,
): { profile: AgentProfile; providerAccountEnv?: Record<string, string> } {
  if (!selection) return { profile };
  const prepared = prepareProviderLaunchEnv(config, selection);
  const override = selection.instance.agentOverride;
  const mergedProfile: AgentProfile = override
    ? {
        ...profile,
        ...(override.command ? { command: override.command } : {}),
        ...(override.args ? { args: [...override.args] } : {}),
        ...(override.appServerCommand ? { appServerCommand: override.appServerCommand } : {}),
        ...(override.appServerArgs ? { appServerArgs: [...override.appServerArgs] } : {}),
      }
    : profile;
  return { profile: mergedProfile, providerAccountEnv: prepared.env };
}
