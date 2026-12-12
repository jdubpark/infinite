import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../packages/host/src/types.js";
import {
  ACCOUNT_ID_REGEX,
  AMBIENT_PROVIDER_HOME_ENV_VARS,
  FORBIDDEN_API_KEY_ENV_VARS,
  isForbiddenSubscriptionEnvKey,
  providerAccountsConfigSchema,
  type QuotaWindow,
} from "../packages/host/src/wave-p0-types.js";
import {
  assertAccountAuthorizedForProject,
  ProviderAccountError,
  ProviderAccountRegistry,
} from "../packages/host/src/provider-accounts.js";
import {
  buildWorkerLaunchEnv,
  prepareProviderLaunchEnv,
} from "../packages/host/src/credential-bindings.js";
import { QuotaPoolStore } from "../packages/host/src/quota-pools.js";
import {
  parseAntigravityUsageJson,
  parseClaudeRateLimitEvent,
  parseCodexRateLimitSnapshot,
  parseHttpQuotaPayload,
  parseOpenCodeSubscriptionJson,
  QuotaProbeService,
} from "../packages/host/src/quota-probes.js";

function makeTempConfig(root: string, overrides: Partial<Config> = {}): Config {
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const projectDir = join(root, "workspace");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  return {
    port: 0,
    origin: "http://127.0.0.1:4000",
    stateDir,
    runDir,
    keyFile: join(root, "host.key"),
    tokens: [{ id: "tok-1", label: "Owner", role: "owner", hash: "a".repeat(64) }],
    projects: [{ id: "work-app", name: "Work App", path: projectDir }],
    agents: {},
    environment: "local",
    enableDemo: false,
    maxSessions: 8,
    ...overrides,
  };
}

function writePrivateCred(filePath: string, content: string): string {
  writeFileSync(filePath, content, { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

test("subscriptions-only validation rejects forbidden API keys and ambient provider homes and strips them from worker env", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-sub-env-"));
  const key = randomBytes(32);

  try {
    const forbiddenKeys = [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "MY_CUSTOM_API_KEY",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
    ];

    for (const envKey of forbiddenKeys) {
      assert.equal(isForbiddenSubscriptionEnvKey(envKey), true, `Expected ${envKey} to be forbidden`);
      const raw = {
        accounts: [
          {
            id: "acc-1",
            provider: "claude" as const,
            label: "Claude Sub",
            kind: "subscription" as const,
            quotaPoolId: "pool-1",
            env: { [envKey]: "secret-value" },
          },
        ],
      };
      assert.equal(providerAccountsConfigSchema.safeParse(raw).success, false);
      const config = makeTempConfig(root, { providerAccounts: raw as unknown as Config["providerAccounts"] });
      assert.throws(
        () => new ProviderAccountRegistry(config, key),
        (err: unknown) => err instanceof ProviderAccountError && err.code === "forbidden-subscription-env" && err.status === 400,
      );
    }

    const meteredConfig = makeTempConfig(root, {
      providerAccounts: {
        accounts: [
          {
            id: "acc-metered",
            provider: "codex",
            label: "Metered",
            kind: "metered",
            quotaPoolId: "pool-m",
          },
        ],
        instances: [],
        continuations: [],
        quotaPools: [],
      } as unknown as Config["providerAccounts"],
    });
    assert.throws(
      () => new ProviderAccountRegistry(meteredConfig, key),
      (err: unknown) => err instanceof ProviderAccountError && err.code === "subscriptions-only" && err.status === 400,
    );

    const dirtyBaseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/dev",
      USER: "dev",
      LANG: "en_US.UTF-8",
      MY_CUSTOM_API_KEY: "should-strip",
      UNRELATED_SECRET_TOKEN: "should-strip",
      RANDOM_AMBIENT: "should-strip",
    };
    for (const apiVar of FORBIDDEN_API_KEY_ENV_VARS) {
      dirtyBaseEnv[apiVar] = `bad-${apiVar}`;
    }
    for (const homeVar of AMBIENT_PROVIDER_HOME_ENV_VARS) {
      dirtyBaseEnv[homeVar] = `/tmp/ambient-${homeVar}`;
    }

    const boundHome = join(root, "state", "provider-homes", "claude", "work-claude");
    const built = buildWorkerLaunchEnv({
      baseEnv: dirtyBaseEnv,
      providerAccountEnv: {
        CLAUDE_CONFIG_DIR: boundHome,
        SAFE_ACCOUNT_MODE: "team",
      },
    });

    assert.equal(built.PATH, "/usr/local/bin:/usr/bin");
    assert.equal(built.HOME, "/home/dev");
    assert.equal(built.USER, "dev");
    assert.equal(built.LANG, "en_US.UTF-8");
    assert.equal(built.CLAUDE_CONFIG_DIR, boundHome);
    assert.equal(built.SAFE_ACCOUNT_MODE, "team");
    assert.equal(built.MY_CUSTOM_API_KEY, undefined);
    assert.equal(built.UNRELATED_SECRET_TOKEN, undefined);
    assert.equal(built.RANDOM_AMBIENT, undefined);
    for (const apiVar of FORBIDDEN_API_KEY_ENV_VARS) {
      assert.equal(built[apiVar], undefined);
    }
    for (const homeVar of AMBIENT_PROVIDER_HOME_ENV_VARS) {
      if (homeVar !== "CLAUDE_CONFIG_DIR") {
        assert.equal(built[homeVar], undefined);
      }
    }

    const openCodeEnv = buildWorkerLaunchEnv({
      baseEnv: dirtyBaseEnv,
      openCodeMemberEnv: {
        PATH: "/usr/bin",
        OPENCODE_CONFIG_DIR: "/home/dev/member-cfg",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENAI_API_KEY: "leaked",
        CODEX_HOME: "/bad/codex",
      },
      providerAccountEnv: {
        OPENCODE_DATA_DIR: join(root, "state", "provider-homes", "opencode", "oc-1"),
        ANTHROPIC_API_KEY: "must-strip",
      },
    });
    assert.equal(openCodeEnv.OPENCODE_CONFIG_DIR, "/home/dev/member-cfg");
    assert.equal(openCodeEnv.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    assert.equal(openCodeEnv.OPENCODE_DATA_DIR, join(root, "state", "provider-homes", "opencode", "oc-1"));
    assert.equal(openCodeEnv.OPENAI_API_KEY, undefined);
    assert.equal(openCodeEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(openCodeEnv.CODEX_HOME, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("project authorizedAccounts gate, implicit synthesis, legacy compatibility, and path-free publicView", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-auth-gate-"));
  const key = randomBytes(32);

  try {
    const legacyConfig = makeTempConfig(root);
    const legacyRegistry = new ProviderAccountRegistry(legacyConfig, key);
    assert.equal(legacyRegistry.resolveLaunchSelection({ provider: "claude", project: legacyConfig.projects[0] }), undefined);

    assert.throws(
      () => assertAccountAuthorizedForProject({ id: "empty-proj", authorizedAccounts: [] }, "work-claude"),
      (err: unknown) => err instanceof ProviderAccountError && err.status === 403 && err.code === "account-not-authorized",
    );
    assert.throws(
      () => assertAccountAuthorizedForProject({ id: "work-proj", authorizedAccounts: ["work-claude"] }, undefined),
      (err: unknown) => err instanceof ProviderAccountError && err.status === 403 && err.code === "account-not-authorized",
    );
    assertAccountAuthorizedForProject({ id: "open-proj" }, "personal-claude");
    assertAccountAuthorizedForProject({ id: "work-proj", authorizedAccounts: ["work-claude"] }, "work-claude");

    const config = makeTempConfig(root, {
      providerAccounts: {
        accounts: [
          {
            id: "personal-claude",
            provider: "claude",
            label: "Personal Claude",
            kind: "subscription",
            quotaPoolId: "pool-personal",
            homeDir: join(root, "homes", "personal"),
            authFile: writePrivateCred(join(root, "personal.creds"), "{\"token\":\"p\"}"),
            enabled: true,
            env: { CLAUDE_TELEMETRY: "0" },
          },
          {
            id: "work-claude",
            provider: "claude",
            label: "Work Claude",
            kind: "subscription",
            quotaPoolId: "pool-work",
            enabled: true,
          },
        ],
        instances: [
          {
            id: "claude-personal-default",
            provider: "claude",
            label: "Personal Default",
            accountId: "personal-claude",
            enabled: true,
            default: true,
          },
        ],
        continuations: [],
        quotaPools: [],
      },
    });

    const registry = new ProviderAccountRegistry(config, key);
    const openSelection = registry.resolveLaunchSelection({
      provider: "claude",
      project: { id: "open-proj" },
    });
    assert.ok(openSelection);
    assert.equal(openSelection.accountId, "personal-claude");
    assert.equal(openSelection.providerInstanceId, "claude-personal-default");
    assert.equal(openSelection.continuationId, "cont-personal-claude");
    assert.equal(openSelection.quotaPoolId, "pool-personal");

    const workProject = { id: "corp-proj", authorizedAccounts: ["work-claude"] };
    const autoWork = registry.resolveLaunchSelection({
      provider: "claude",
      project: workProject,
    });
    assert.ok(autoWork);
    assert.equal(autoWork.accountId, "work-claude");
    assert.equal(autoWork.providerInstanceId, "inst-work-claude");
    assert.equal(autoWork.continuationId, "cont-work-claude");
    assert.equal(autoWork.quotaPoolId, "pool-work");

    assert.throws(
      () => registry.resolveLaunchSelection({
        provider: "claude",
        project: workProject,
        accountId: "personal-claude",
      }),
      (err: unknown) => err instanceof ProviderAccountError && err.status === 403 && err.code === "account-not-authorized",
    );
    assert.throws(
      () => registry.resolveLaunchSelection({
        provider: "claude",
        project: workProject,
        providerInstanceId: "claude-personal-default",
      }),
      (err: unknown) => err instanceof ProviderAccountError && err.status === 403 && err.code === "account-not-authorized",
    );
    assert.throws(
      () => registry.resolveLaunchSelection({
        provider: "codex",
        project: workProject,
      }),
      (err: unknown) => err instanceof ProviderAccountError && err.status === 403 && err.code === "account-not-authorized",
    );

    const view = registry.publicView();
    assert.equal(view.accounts.length, 2);
    assert.equal(view.instances.length, 2);
    assert.equal(view.continuations.length, 2);
    assert.equal(view.quotaPools.length, 2);
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes("homeDir"), false);
    assert.equal(serialized.includes("authFile"), false);
    assert.equal(serialized.includes("rootDir"), false);
    assert.equal(serialized.includes("personal.creds"), false);
    assert.equal(serialized.includes("CLAUDE_TELEMETRY"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isolated and codex shadow homes isolate credentials while sharing continuation history and versioned rotation fences stale pools", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-codex-shadow-"));
  const key = randomBytes(32);

  try {
    const credsDir = join(root, "creds");
    mkdirSync(credsDir, { recursive: true, mode: 0o700 });
    const workAuth = writePrivateCred(join(credsDir, "codex-work.json"), "{\"token\":\"work-v1\"}");
    const personalAuth = writePrivateCred(join(credsDir, "codex-personal.json"), "{\"token\":\"personal-v1\"}");
    const isoCodexAuth = writePrivateCred(join(credsDir, "codex-iso.json"), "{\"token\":\"iso-v1\"}");
    const claudeHomeCreds = join(root, "custom-claude-home");
    const sharedContRoot = join(root, "shared-codex-history");

    const config = makeTempConfig(root, {
      providerAccounts: {
        accounts: [
          {
            id: "codex-work",
            provider: "codex",
            label: "Codex Work",
            kind: "subscription",
            quotaPoolId: "pool-codex-work",
            continuationId: "shared-codex",
            authFile: workAuth,
            codexHomeMode: "shadow",
            enabled: true,
          },
          {
            id: "codex-personal",
            provider: "codex",
            label: "Codex Personal",
            kind: "subscription",
            quotaPoolId: "pool-codex-personal",
            continuationId: "shared-codex",
            authFile: personalAuth,
            codexHomeMode: "shadow",
            enabled: true,
          },
          {
            id: "codex-iso",
            provider: "codex",
            label: "Codex Isolated",
            kind: "subscription",
            quotaPoolId: "pool-codex-iso",
            authFile: isoCodexAuth,
            enabled: true,
          },
          {
            id: "claude-main",
            provider: "claude",
            label: "Claude Main",
            kind: "subscription",
            quotaPoolId: "pool-claude",
            homeDir: claudeHomeCreds,
            enabled: true,
          },
          {
            id: "agy-main",
            provider: "antigravity",
            label: "Agy Main",
            kind: "subscription",
            quotaPoolId: "pool-agy",
            enabled: true,
          },
          {
            id: "oc-main",
            provider: "opencode",
            label: "OpenCode Main",
            kind: "subscription",
            quotaPoolId: "pool-oc",
            enabled: true,
          },
        ],
        instances: [],
        continuations: [
          {
            id: "shared-codex",
            provider: "codex",
            label: "Shared Codex Threads",
            rootDir: sharedContRoot,
            codexHomeMode: "shadow",
          },
        ],
        quotaPools: [],
      },
    });

    const badWorkspaceAuth = join(config.projects[0]!.path, "leaked-auth.json");
    writePrivateCred(badWorkspaceAuth, "{\"token\":\"bad\"}");
    const badConfig = makeTempConfig(join(root, "bad-ws"), {
      projects: [{ id: "p1", name: "P1", path: config.projects[0]!.path }],
      providerAccounts: {
        accounts: [
          {
            id: "codex-bad",
            provider: "codex",
            label: "Bad",
            kind: "subscription",
            quotaPoolId: "pool-bad",
            authFile: badWorkspaceAuth,
            enabled: true,
          },
        ],
        instances: [],
        continuations: [],
        quotaPools: [],
      },
    });
    const badRegistry = new ProviderAccountRegistry(badConfig, key);
    const badSel = badRegistry.resolveLaunchSelection({ provider: "codex" })!;
    assert.throws(
      () => prepareProviderLaunchEnv(badConfig, badSel),
      (err: unknown) => err instanceof ProviderAccountError && err.code === "invalid-auth-file",
    );

    const looseAuth = join(credsDir, "loose.json");
    writeFileSync(looseAuth, "{\"token\":\"loose\"}", { mode: 0o644 });
    chmodSync(looseAuth, 0o644);
    assert.throws(
      () => prepareProviderLaunchEnv(config, {
        ...badSel,
        account: { ...badSel.account, authFile: looseAuth },
      }),
      (err: unknown) => err instanceof ProviderAccountError && err.code === "invalid-auth-file",
    );

    const registry = new ProviderAccountRegistry(config, key);
    assert.equal(existsSync(join(config.stateDir, "provider-accounts.sealed")), true);

    const workSel1 = registry.resolveLaunchSelection({ provider: "codex", accountId: "codex-work" })!;
    const personalSel1 = registry.resolveLaunchSelection({ provider: "codex", accountId: "codex-personal" })!;
    const isoSel = registry.resolveLaunchSelection({ provider: "codex", accountId: "codex-iso" })!;
    const claudeSel = registry.resolveLaunchSelection({ provider: "claude", accountId: "claude-main" })!;
    const agySel = registry.resolveLaunchSelection({ provider: "antigravity", accountId: "agy-main" })!;
    const ocSel = registry.resolveLaunchSelection({ provider: "opencode", accountId: "oc-main" })!;

    assert.equal(workSel1.bindingVersion, 1);
    assert.equal(personalSel1.bindingVersion, 1);

    const claudePrepared = prepareProviderLaunchEnv(config, claudeSel);
    assert.equal(claudePrepared.env.CLAUDE_CONFIG_DIR, claudeHomeCreds);
    assert.equal(lstatSync(claudeHomeCreds).mode & 0o777, 0o700);

    const agyPrepared = prepareProviderLaunchEnv(config, agySel);
    assert.equal(agyPrepared.env.ANTIGRAVITY_DATA_DIR, join(config.stateDir, "provider-homes", "antigravity", "agy-main"));
    assert.equal(lstatSync(agyPrepared.env.ANTIGRAVITY_DATA_DIR!).mode & 0o777, 0o700);

    const ocPrepared = prepareProviderLaunchEnv(config, ocSel);
    assert.equal(ocPrepared.env.OPENCODE_DATA_DIR, join(config.stateDir, "provider-homes", "opencode", "oc-main"));
    assert.equal(lstatSync(ocPrepared.env.OPENCODE_DATA_DIR!).mode & 0o777, 0o700);

    const isoPrepared = prepareProviderLaunchEnv(config, isoSel);
    assert.equal(isoPrepared.env.CODEX_HOME, join(config.stateDir, "provider-homes", "codex", "codex-iso"));
    assert.equal(lstatSync(isoPrepared.env.CODEX_HOME!).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(isoPrepared.env.CODEX_HOME!, "auth.json")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(isoPrepared.env.CODEX_HOME!, "auth.json"), "utf8"), "{\"token\":\"iso-v1\"}");

    const workEnv1 = prepareProviderLaunchEnv(config, workSel1);
    const personalEnv1 = prepareProviderLaunchEnv(config, personalSel1);
    const workHomeV1 = workEnv1.env.CODEX_HOME!;
    const personalHomeV1 = personalEnv1.env.CODEX_HOME!;

    assert.equal(workHomeV1, join(config.stateDir, "provider-homes", "codex-shadow", "codex-work-v1"));
    assert.equal(personalHomeV1, join(config.stateDir, "provider-homes", "codex-shadow", "codex-personal-v1"));
    assert.equal(lstatSync(sharedContRoot).mode & 0o777, 0o700);
    assert.equal(lstatSync(workHomeV1).mode & 0o777, 0o700);
    assert.equal(lstatSync(personalHomeV1).mode & 0o777, 0o700);

    assert.equal(lstatSync(join(workHomeV1, "auth.json")).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(personalHomeV1, "auth.json")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(workHomeV1, "auth.json"), "utf8"), "{\"token\":\"work-v1\"}");
    assert.equal(readFileSync(join(personalHomeV1, "auth.json"), "utf8"), "{\"token\":\"personal-v1\"}");

    for (const sharedEntry of ["sessions", "archived_sessions", "history.jsonl"]) {
      const workLink = join(workHomeV1, sharedEntry);
      const personalLink = join(personalHomeV1, sharedEntry);
      assert.equal(lstatSync(workLink).isSymbolicLink(), true);
      assert.equal(lstatSync(personalLink).isSymbolicLink(), true);
      assert.equal(readlinkSync(workLink), join(sharedContRoot, sharedEntry));
      assert.equal(readlinkSync(personalLink), join(sharedContRoot, sharedEntry));
    }

    writeFileSync(join(workHomeV1, "sessions", "thread-42.jsonl"), "{\"id\":\"thread-42\"}\n");
    assert.equal(
      readFileSync(join(personalHomeV1, "sessions", "thread-42.jsonl"), "utf8"),
      "{\"id\":\"thread-42\"}\n",
    );

    const store = new QuotaPoolStore(config, key);
    const baseMs = Date.parse("2026-12-13T00:00:00.000Z");
    assert.equal(store.upsert({
      quotaPoolId: "pool-codex-work",
      provider: "codex",
      label: "Codex Work",
      accountIds: ["codex-work"],
      status: "available",
      source: "provider",
      windows: [{ id: "session", kind: "session", label: "5h session", usedPercent: 25, remainingPercent: 75 }],
      fetchedAt: new Date(baseMs).toISOString(),
      staleAfterMs: 60_000,
      bindingVersion: 1,
    }, 1), true);

    assert.equal(store.get("pool-codex-work", baseMs + 30_000)?.status, "available");
    const staleView = store.get("pool-codex-work", baseMs + 60_001);
    assert.equal(staleView?.status, "stale");
    assert.equal(staleView?.windows.length, 1);
    assert.equal(staleView?.windows[0]?.usedPercent, 25);
    assert.equal(store.list(baseMs + 60_001)[0]?.status, "stale");

    writePrivateCred(workAuth, "{\"token\":\"work-v2\"}");
    const future = new Date(Date.now() + 5000);
    utimesSync(workAuth, future, future);

    const reloadedRegistry = new ProviderAccountRegistry(config, key);
    assert.equal(reloadedRegistry.bindingVersion("codex-work"), 2);
    const v3 = reloadedRegistry.rotateBinding("codex-work");
    assert.equal(v3, 3);

    store.invalidatePool("pool-codex-work", v3);
    assert.equal(store.upsert({
      quotaPoolId: "pool-codex-work",
      provider: "codex",
      label: "Codex Work",
      accountIds: ["codex-work"],
      status: "available",
      source: "provider",
      windows: [{ id: "session", kind: "session", label: "5h session", usedPercent: 99, remainingPercent: 1 }],
      fetchedAt: new Date(baseMs).toISOString(),
      staleAfterMs: 60_000,
      bindingVersion: 1,
    }, v3), false);
    assert.equal(store.upsert({
      quotaPoolId: "pool-codex-work",
      provider: "codex",
      label: "Codex Work",
      accountIds: ["codex-work"],
      status: "available",
      source: "provider",
      windows: [{ id: "session", kind: "session", label: "5h session", usedPercent: 99, remainingPercent: 1 }],
      fetchedAt: new Date(baseMs).toISOString(),
      staleAfterMs: 60_000,
      bindingVersion: 2,
    }), false);
    assert.equal(store.forAccount("codex-work")?.windows.length, 0);

    const workSel3 = reloadedRegistry.resolveLaunchSelection({ provider: "codex", accountId: "codex-work" })!;
    assert.equal(workSel3.bindingVersion, 3);
    const workEnv3 = prepareProviderLaunchEnv(config, workSel3);
    assert.equal(workEnv3.env.CODEX_HOME, join(config.stateDir, "provider-homes", "codex-shadow", "codex-work-v3"));
    assert.equal(readFileSync(join(workEnv3.env.CODEX_HOME!, "auth.json"), "utf8"), "{\"token\":\"work-v2\"}");
    assert.equal(readFileSync(join(workHomeV1, "auth.json"), "utf8"), "{\"token\":\"work-v1\"}");

    const reopenedStore = new QuotaPoolStore(config.stateDir, key);
    assert.equal(reopenedStore.get("pool-codex-work")?.bindingVersion, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("all 5 quota parsers normalize windows accurately", () => {
  const codexWindows = parseCodexRateLimitSnapshot({
    rateLimits: {
      primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1790000000 },
      secondary: { usedPercent: 15.5, windowDurationMins: 10080, resetsAt: "2026-12-20T00:00:00.000Z" },
    },
  });
  assert.equal(codexWindows.length, 2);
  assert.deepEqual(codexWindows[0], {
    id: "session",
    kind: "session",
    label: "5h session",
    usedPercent: 42,
    remainingPercent: 58,
    resetsAt: new Date(1790000000 * 1000).toISOString(),
  });
  assert.deepEqual(codexWindows[1], {
    id: "weekly",
    kind: "weekly",
    label: "7d weekly",
    usedPercent: 15.5,
    remainingPercent: 84.5,
    resetsAt: "2026-12-20T00:00:00.000Z",
  });

  const claudeSingle = parseClaudeRateLimitEvent({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed_warning",
      rateLimitType: "five_hour",
      utilization: 0.72,
      resetsAt: 1790000000,
    },
  });
  assert.equal(claudeSingle.length, 1);
  assert.equal(claudeSingle[0]?.kind, "session");
  assert.equal(claudeSingle[0]?.usedPercent, 72);
  assert.equal(claudeSingle[0]?.remainingPercent, 28);

  const claudeRejected = parseClaudeRateLimitEvent({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      rateLimitType: "seven_day",
      resetsAt: 1790500000,
    },
  });
  assert.equal(claudeRejected[0]?.kind, "weekly");
  assert.equal(claudeRejected[0]?.usedPercent, 100);
  assert.equal(claudeRejected[0]?.remainingPercent, 0);

  const claudeMulti = parseClaudeRateLimitEvent({
    five_hour: { utilization: 35, resets_at: "2026-12-13T05:00:00.000Z" },
    seven_day: { utilization: 18, resets_at: "2026-12-20T00:00:00.000Z" },
    monthly: { usedPercent: 12, resetsAt: "2027-01-01T00:00:00.000Z" },
  });
  assert.deepEqual(claudeMulti.map(w => [w.kind, w.usedPercent, w.remainingPercent]), [
    ["session", 35, 65],
    ["weekly", 18, 82],
    ["monthly", 12, 88],
  ]);

  const agyWindows = parseAntigravityUsageJson(JSON.stringify({
    models: {
      "gemini-4-neon": { remainingFraction: 0.75, resetTime: "2026-12-14T00:00:00.000Z" },
      "gemini-4-hydrogen": { usedPercent: 10, resetsAt: "2026-12-14T01:00:00.000Z" },
    },
  }));
  assert.equal(agyWindows.length, 2);
  assert.equal(agyWindows[0]?.id, "gemini-4-neon");
  assert.equal(agyWindows[0]?.usedPercent, 25);
  assert.equal(agyWindows[0]?.remainingPercent, 75);
  assert.equal(agyWindows[1]?.usedPercent, 10);
  assert.throws(() => parseAntigravityUsageJson("not-json"));

  const openCodeWindows = parseOpenCodeSubscriptionJson({
    subscription: {
      rolling5h: { used: 30, limit: 100, unit: "requests", resetsAt: "2026-12-13T05:00:00.000Z" },
      weekly: { used: 250, limit: 1000, unit: "requests", resetsAt: "2026-12-20T00:00:00.000Z" },
      monthly: { usedPercent: 5, resetsAt: "2027-01-01T00:00:00.000Z" },
    },
  });
  assert.deepEqual(openCodeWindows.map(w => [w.kind, w.usedPercent, w.unit]), [
    ["session", 30, "requests"],
    ["weekly", 25, "requests"],
    ["monthly", 5, undefined],
  ]);

  const httpAccountsWindows = parseHttpQuotaPayload(
    {
      version: 1,
      accounts: [
        {
          id: "other-acc",
          label: "Other",
          windows: [{ id: "session", kind: "session", label: "5h", usedPercent: 99 }],
        },
        {
          id: "target-acc",
          label: "Target",
          windows: [{ id: "session", kind: "session", label: "5h", usedPercent: 40, resetsAt: "2026-12-13T05:00:00.000Z" }],
        },
      ],
    },
    { quotaPoolId: "pool-target", accountIds: ["target-acc"] },
  );
  assert.equal(httpAccountsWindows.length, 1);
  assert.equal(httpAccountsWindows[0]?.usedPercent, 40);
  assert.equal(httpAccountsWindows[0]?.remainingPercent, 60);

  const httpFlatWindows = parseHttpQuotaPayload({
    windows: [{ id: "weekly", kind: "weekly", label: "7d", usedPercent: 60 }],
  });
  assert.equal(httpFlatWindows[0]?.usedPercent, 60);
  assert.equal(httpFlatWindows[0]?.remainingPercent, 40);

  assert.throws(() => parseHttpQuotaPayload(
    { version: 1, accounts: [{ id: "other", label: "Other", windows: [] }] },
    { quotaPoolId: "missing", accountIds: ["target-acc"] },
  ));
});

test("QuotaProbeService single-flight dedupe, cooldowns, mid-flight fencing, passive ingestion, failure preservation, and URL security", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-probe-svc-"));
  const key = randomBytes(32);

  try {
    let nowMs = Date.parse("2026-12-13T00:00:00.000Z");
    let execCalls = 0;
    let shouldFail = false;

    const agyAuth = writePrivateCred(join(root, "agy.creds"), "{\"token\":\"agy\"}");
    const headersFile = writePrivateCred(join(root, "headers.json"), "{\"X-Quota-Key\":\"secret-hdr\"}");
    const observedHeaders: Array<HeadersInit | undefined> = [];

    const config = makeTempConfig(root, {
      environment: "local",
      providerAccounts: {
        accounts: [
          { id: "agy-1", provider: "antigravity", label: "Agy Work", kind: "subscription", quotaPoolId: "pool-agy", authFile: agyAuth, enabled: true },
          { id: "claude-1", provider: "claude", label: "Claude Work", kind: "subscription", quotaPoolId: "pool-claude", enabled: true },
          { id: "http-local", provider: "opencode", label: "OpenCode HTTP", kind: "subscription", quotaPoolId: "pool-http-local", enabled: true },
          { id: "http-insecure", provider: "opencode", label: "OpenCode Insecure HTTP", kind: "subscription", quotaPoolId: "pool-http-insecure", enabled: true },
        ],
        instances: [],
        continuations: [],
        quotaPools: [
          { id: "pool-agy", provider: "antigravity", label: "Agy Work Pool", probe: { kind: "agy-cli" } },
          { id: "pool-claude", provider: "claude", label: "Claude Passive Pool", probe: { kind: "claude-events" } },
          { id: "pool-http-local", provider: "opencode", label: "Local Loopback Pool", probe: { kind: "http-json", url: "http://127.0.0.1:9999/quota", headersFile } },
          { id: "pool-http-insecure", provider: "opencode", label: "Insecure Remote Pool", probe: { kind: "http-json", url: "http://remote.example.com/quota" } },
        ],
      },
    });

    const registry = new ProviderAccountRegistry(config, key);
    const store = new QuotaPoolStore(config, key);
    const service = new QuotaProbeService(config, registry, store, {
      now: () => nowMs,
      execCommand: async () => {
        execCalls += 1;
        if (shouldFail) {
          return { stdout: "", stderr: "agy upstream error", exitCode: 1 };
        }
        return {
          stdout: JSON.stringify({
            windows: [{ id: "session", kind: "session", label: "5h", usedPercent: 33 }],
          }),
          exitCode: 0,
        };
      },
      fetchFn: async (_url, init) => {
        observedHeaders.push(init?.headers);
        return new Response(
          JSON.stringify({ windows: [{ id: "session", kind: "session", label: "5h", usedPercent: 50 }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    let releaseProbe!: () => void;
    const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });
    const gatedService = new QuotaProbeService(config, registry, store, {
      now: () => nowMs,
      execCommand: async () => {
        execCalls += 1;
        await probeGate;
        return {
          stdout: JSON.stringify({
            windows: [{ id: "session", kind: "session", label: "5h", usedPercent: 33 }],
          }),
          exitCode: 0,
        };
      },
    });

    const p1 = gatedService.refreshPool("pool-agy");
    const p2 = gatedService.refreshPool("pool-agy");
    const p3 = gatedService.refreshPool("pool-agy");
    assert.equal(execCalls, 1);
    releaseProbe();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.status, "available");
    assert.equal(r1.windows[0]?.usedPercent, 33);
    assert.deepEqual(r2, r1);
    assert.deepEqual(r3, r1);

    execCalls = 0;
    const freshSnap = await service.refreshPool("pool-agy");
    assert.equal(execCalls, 1);
    assert.equal(freshSnap.status, "available");

    nowMs += 1_000;
    await service.refreshPool("pool-agy");
    assert.equal(execCalls, 1);
    await service.refreshPool("pool-agy", { force: true });
    assert.equal(execCalls, 1);

    nowMs += 2_500;
    await service.refreshPool("pool-agy");
    assert.equal(execCalls, 1);
    await service.refreshPool("pool-agy", { force: true });
    assert.equal(execCalls, 2);

    nowMs += 31_000;
    shouldFail = true;
    const failedSnap = await service.refreshPool("pool-agy");
    assert.equal(execCalls, 3);
    assert.equal(failedSnap.status, "stale");
    assert.equal(failedSnap.lastError, "agy upstream error");
    assert.equal(failedSnap.windows.length, 1);
    assert.equal(failedSnap.windows[0]?.usedPercent, 33);

    nowMs += 35_000;
    shouldFail = false;
    const fencingService = new QuotaProbeService(config, registry, store, {
      now: () => nowMs,
      execCommand: async () => {
        execCalls += 1;
        registry.rotateBinding("agy-1");
        store.invalidatePool("pool-agy", registry.bindingVersion("agy-1"));
        return {
          stdout: JSON.stringify({
            windows: [{ id: "session", kind: "session", label: "5h", usedPercent: 88 }],
          }),
          exitCode: 0,
        };
      },
    });
    const fencedSnap = await fencingService.refreshPool("pool-agy");
    assert.equal(fencedSnap.bindingVersion, 2);
    assert.equal(fencedSnap.windows.length, 0);
    assert.equal(store.get("pool-agy")?.windows.length, 0);

    const passiveWindows: QuotaWindow[] = [
      { id: "five_hour", kind: "session", label: "5h session", usedPercent: 100, remainingPercent: 0 },
    ];
    assert.equal(service.ingestProviderObservation({
      quotaPoolId: "pool-claude",
      source: "observed",
      windows: passiveWindows,
      bindingVersion: 1,
      nowMs,
    }), true);
    assert.equal(store.get("pool-claude", nowMs)?.status, "limited");

    registry.rotateBinding("claude-1");
    assert.equal(service.ingestProviderObservation({
      quotaPoolId: "pool-claude",
      source: "observed",
      windows: [{ id: "five_hour", kind: "session", label: "5h session", usedPercent: 5, remainingPercent: 95 }],
      bindingVersion: 1,
      nowMs,
    }), false);

    const localHttpSnap = await service.refreshPool("pool-http-local");
    assert.equal(localHttpSnap.status, "available");
    assert.equal(localHttpSnap.windows[0]?.usedPercent, 50);
    assert.deepEqual(observedHeaders[0], { Accept: "application/json", "X-Quota-Key": "secret-hdr" });

    const insecureHttpSnap = await service.refreshPool("pool-http-insecure");
    assert.equal(insecureHttpSnap.status, "stale");
    assert.match(insecureHttpSnap.lastError ?? "", /HTTPS/i);

    const allSnaps = await service.refreshAll();
    assert.equal(allSnaps.length, 4);

    const cloudConfig = { ...config, environment: "cloud" as const };
    const cloudService = new QuotaProbeService(cloudConfig, registry, store, {
      now: () => nowMs + 60_000,
      fetchFn: async () => new Response("{}", { status: 200 }),
    });
    const cloudLoopbackSnap = await cloudService.refreshPool("pool-http-local", { force: true });
    assert.equal(cloudLoopbackSnap.status, "stale");
    assert.match(cloudLoopbackSnap.lastError ?? "", /HTTPS/i);
    assert.equal(cloudLoopbackSnap.windows[0]?.usedPercent, 50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("binding rotation invalidation, HTTP pool matching, 64-char synthesized IDs, and passive limit observation", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-p1-fixes-"));
  const key = randomBytes(32);
  try {
    const authFile = writePrivateCred(join(root, "codex.json"), "{\"token\":\"v1\"}");
    const longA = `${"a".repeat(63)}1`;
    const longB = `${"a".repeat(63)}2`;
    const nowMs = Date.parse("2026-12-13T00:00:00.000Z");
    const cfg = makeTempConfig(root, {
      providerAccounts: {
        accounts: [
          { id: longA, provider: "codex", label: "Long A", kind: "subscription", quotaPoolId: "pool-a", authFile, enabled: true },
          { id: longB, provider: "codex", label: "Long B", kind: "subscription", quotaPoolId: "pool-b", enabled: true },
          { id: "acct-x", provider: "opencode", label: "Multi Pool", kind: "subscription", quotaPoolId: "pool-x1", enabled: true },
          { id: "claude-p", provider: "claude", label: "Claude Passive", kind: "subscription", quotaPoolId: "pool-claude-p", enabled: true },
        ],
        instances: [
          { id: "inst-x1", provider: "opencode", label: "X1", accountId: "acct-x", quotaPoolId: "pool-x1", enabled: true, default: true },
          { id: "inst-x2", provider: "opencode", label: "X2", accountId: "acct-x", quotaPoolId: "pool-x2", enabled: true, default: false },
        ],
        continuations: [],
        quotaPools: [
          { id: "pool-a", provider: "codex", label: "Pool A", probe: { kind: "codex-app-server" } },
          { id: "pool-x1", provider: "opencode", label: "Pool X1", probe: { kind: "http-json", url: "http://127.0.0.1:9999/q" } },
          { id: "pool-x2", provider: "opencode", label: "Pool X2", probe: { kind: "http-json", url: "http://127.0.0.1:9999/q" } },
          { id: "pool-claude-p", provider: "claude", label: "Claude Passive", probe: { kind: "claude-events" } },
        ],
      },
    });
    const reg = new ProviderAccountRegistry(cfg, key);
    const selA = reg.resolveLaunchSelection({ provider: "codex", accountId: longA })!;
    const selB = reg.resolveLaunchSelection({ provider: "codex", accountId: longB })!;
    assert.equal(ACCOUNT_ID_REGEX.test(selA.providerInstanceId) && selA.providerInstanceId.length <= 64, true);
    assert.equal(ACCOUNT_ID_REGEX.test(selA.continuationId) && selA.continuationId.length <= 64, true);
    assert.notEqual(selA.providerInstanceId, selB.providerInstanceId);
    assert.equal(reg.publicView().accounts.find(a => a.id === longA)?.continuationId, selA.continuationId);

    const w = (usedPercent: number) => [{ id: "s", kind: "session", label: "5h", usedPercent }];
    assert.equal(parseHttpQuotaPayload({ accounts: [{ id: "pool-a", accountId: "acct-x", windows: w(100) }, { id: "pool-b", accountId: "acct-x", windows: w(10) }] }, { quotaPoolId: "pool-b", accountIds: ["acct-x"] })[0]?.usedPercent, 10);
    assert.equal(parseHttpQuotaPayload({ accounts: [{ quotaPoolId: "pool-a", accountId: "acct-x", windows: w(100) }, { poolId: "pool-b", accountId: "acct-x", windows: w(15) }] }, { quotaPoolId: "pool-b", accountIds: ["acct-x"] })[0]?.usedPercent, 15);
    assert.throws(() => parseHttpQuotaPayload({ accounts: [{ quotaPoolId: "pool-a", accountId: "acct-x", windows: w(90) }] }, { quotaPoolId: "pool-b", accountIds: ["acct-x"] }));
    assert.throws(() => parseHttpQuotaPayload({ accounts: [{ poolId: "pool-a", accountId: "acct-x", windows: w(90) }] }, { quotaPoolId: "pool-b", accountIds: ["acct-x"] }));
    assert.throws(() => parseHttpQuotaPayload({ accounts: [{ id: "pool-a", accountId: "acct-x", windows: w(90) }] }, { quotaPoolId: "pool-b", accountIds: ["acct-x"] }));
    assert.equal(parseHttpQuotaPayload({ accounts: [{ accountId: "acct-x", windows: w(25) }] }, { quotaPoolId: "pool-b", accountIds: ["acct-x"] })[0]?.usedPercent, 25);

    const store = new QuotaPoolStore(cfg, key);
    const seedAvailable = (bindingVersion: number) => assert.equal(store.upsert({ quotaPoolId: "pool-a", provider: "codex", label: "Pool A", accountIds: [longA], status: "available", source: "provider", windows: [{ id: "s", kind: "session", label: "5h", usedPercent: 15, remainingPercent: 85 }], fetchedAt: new Date(nowMs).toISOString(), staleAfterMs: 60_000, bindingVersion }, bindingVersion), true);
    seedAvailable(1);
    reg.rotateBinding(longA);
    assert.equal(reg.publicView(store.list()).quotaPools.find(p => p.quotaPoolId === "pool-a")?.status, "unknown");
    assert.equal(reg.publicView(store.list()).quotaPools.find(p => p.quotaPoolId === "pool-a")?.bindingVersion, 2);

    const svc = new QuotaProbeService(cfg, reg, store, {
      now: () => nowMs,
      fetchFn: async () => new Response(JSON.stringify({ accounts: [{ id: "pool-x1", accountId: "acct-x", windows: w(100) }, { id: "pool-x2", accountId: "acct-x", windows: w(10) }] }), { status: 200 }),
    });
    assert.equal((await svc.refreshPool("pool-x1")).status, "limited");
    assert.equal((await svc.refreshPool("pool-x2")).windows[0]?.usedPercent, 10);
    reg.rotateBinding("acct-x");
    assert.equal(store.get("pool-x1")?.status, "unknown");
    assert.equal(store.get("pool-x2")?.status, "unknown");

    const standaloneStore = new QuotaPoolStore(makeTempConfig(join(root, "s2")).stateDir, key);
    const detach = reg.attachQuotaStore(standaloneStore);
    assert.equal(standaloneStore.upsert({ quotaPoolId: "pool-b", provider: "codex", label: "Pool B", accountIds: [longB], status: "available", source: "provider", windows: [{ id: "s", kind: "session", label: "5h", usedPercent: 12, remainingPercent: 88 }], fetchedAt: new Date(nowMs).toISOString(), staleAfterMs: 60_000, bindingVersion: 1 }, 1), true);
    reg.rotateBinding(longB);
    assert.equal(standaloneStore.get("pool-b")?.status, "unknown");
    detach();

    assert.equal((await svc.refreshPool("pool-a")).bindingVersion, 2);
    assert.equal(store.get("pool-a")?.status, "unknown");
    for (const step of [() => reg.rotateBinding(longA), () => { writePrivateCred(authFile, "{\"token\":\"v2\"}"); utimesSync(authFile, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000)); return reg.syncBindings()[0]; }, () => { writePrivateCred(authFile, "{\"token\":\"v3\"}"); utimesSync(authFile, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000)); return reg.resolveLaunchSelection({ provider: "codex", accountId: longA })?.bindingVersion; }]) {
      const current = reg.bindingVersion(longA);
      seedAvailable(current);
      step();
      assert.equal(store.get("pool-a")?.status, "unknown");
      assert.equal(store.get("pool-a")?.bindingVersion, current + 1);
    }

    assert.equal(svc.observeProviderLimit({ accountId: "claude-p", resetsAt: "2026-12-13T05:00:00.000Z", nowMs }), true);
    assert.equal(store.get("pool-claude-p", nowMs)?.status, "limited");
    assert.equal(store.get("pool-claude-p", nowMs)?.windows[0]?.resetsAt, "2026-12-13T05:00:00.000Z");
    assert.equal((await svc.refreshPool("pool-claude-p")).status, "limited");
    assert.equal(svc.observeProviderLimit({ quotaPoolId: "pool-a", detectedAt: "2026-12-13T02:00:00.000Z" }), true);
    assert.equal(store.get("pool-a", Date.parse("2026-12-13T02:00:00.000Z"))?.status, "limited");
    assert.equal(store.get("pool-a", Date.parse("2026-12-13T02:00:00.000Z"))?.fetchedAt, "2026-12-13T02:00:00.000Z");
    assert.equal(svc.observeProviderLimit({ provider: "codex", quotaPoolId: "pool-claude-p" }), false);
    assert.equal(svc.observeProviderLimit({ accountId: "missing" }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
