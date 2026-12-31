import { z } from "zod";
import { isBuiltInProvider, type AgentProfile, type Config, type Provider } from "./types.js";

const executionClass = z.enum(["interactive-pty", "structured-headless", "api-sdk", "isolated-remote"]);
const billingKind = z.enum(["subscription", "metered", "unpriced"]);
export type ExecutionClass = z.infer<typeof executionClass>;
export type BillingKind = z.infer<typeof billingKind>;

export type DriverProtocolSpec = Readonly<{
  id: string;
  label: string;
  executionClass: ExecutionClass;
  supportsHooks: boolean;
  supportsStructuredStream: boolean;
  supportsResume: boolean;
  observesToolInputs: boolean;
  headlessPermissionChannel: boolean;
  ownerOnlyPrompts: boolean;
}>;

export type HostDriverTrust = Readonly<{
  billing: BillingKind;
  usageCovered: boolean;
  defaultFamily?: string;
  supportsAutoMergeReview: boolean;
  supportsSpritePlacement: boolean;
  readOnlySandboxVerified: boolean;
}>;

export type RegisteredDriver = DriverProtocolSpec & { readonly trust: HostDriverTrust; readonly builtIn: boolean };
type BuiltInId = Provider | "nanocode";
type BuiltInDriver = RegisteredDriver & { readonly builtIn: true; readonly id: BuiltInId };
type Profile = { provider: string; model?: string };

const builtIns = {
  claude: {
    label: "Claude Code", executionClass: "interactive-pty",
    supportsHooks: true, supportsStructuredStream: true, supportsResume: true,
    observesToolInputs: true, headlessPermissionChannel: true, ownerOnlyPrompts: false,
    trust: {
      billing: "subscription", usageCovered: true, defaultFamily: "claude",
      supportsAutoMergeReview: true, supportsSpritePlacement: true, readOnlySandboxVerified: true,
    },
  },
  codex: {
    label: "Codex", executionClass: "interactive-pty",
    supportsHooks: true, supportsStructuredStream: true, supportsResume: true,
    observesToolInputs: true, headlessPermissionChannel: false, ownerOnlyPrompts: true,
    trust: {
      billing: "subscription", usageCovered: true, defaultFamily: "gpt",
      supportsAutoMergeReview: true, supportsSpritePlacement: true, readOnlySandboxVerified: true,
    },
  },
  grok: {
    label: "Grok", executionClass: "interactive-pty",
    supportsHooks: false, supportsStructuredStream: false, supportsResume: false,
    observesToolInputs: false, headlessPermissionChannel: false, ownerOnlyPrompts: false,
    trust: {
      billing: "unpriced", usageCovered: false, defaultFamily: "grok",
      supportsAutoMergeReview: false, supportsSpritePlacement: false, readOnlySandboxVerified: false,
    },
  },
  opencode: {
    label: "OpenCode", executionClass: "interactive-pty",
    supportsHooks: false, supportsStructuredStream: true, supportsResume: true,
    observesToolInputs: false, headlessPermissionChannel: false, ownerOnlyPrompts: false,
    trust: {
      billing: "metered", usageCovered: false,
      supportsAutoMergeReview: true, supportsSpritePlacement: true, readOnlySandboxVerified: false,
    },
  },
  antigravity: {
    label: "Antigravity", executionClass: "interactive-pty",
    supportsHooks: false, supportsStructuredStream: true, supportsResume: true,
    observesToolInputs: false, headlessPermissionChannel: false, ownerOnlyPrompts: false,
    trust: {
      billing: "subscription", usageCovered: true,
      supportsAutoMergeReview: true, supportsSpritePlacement: true, readOnlySandboxVerified: true,
    },
  },
  demo: {
    label: "Demo", executionClass: "interactive-pty",
    supportsHooks: true, supportsStructuredStream: false, supportsResume: false,
    observesToolInputs: false, headlessPermissionChannel: false, ownerOnlyPrompts: false,
    trust: {
      billing: "unpriced", usageCovered: true,
      supportsAutoMergeReview: false, supportsSpritePlacement: false, readOnlySandboxVerified: false,
    },
  },
  nanocode: {
    label: "Nanocode", executionClass: "structured-headless",
    supportsHooks: false, supportsStructuredStream: true, supportsResume: false,
    observesToolInputs: false, headlessPermissionChannel: false, ownerOnlyPrompts: true,
    trust: {
      billing: "metered", usageCovered: false, defaultFamily: "gpt",
      supportsAutoMergeReview: false, supportsSpritePlacement: false, readOnlySandboxVerified: true,
    },
  },
} satisfies Record<BuiltInId, Omit<RegisteredDriver, "id" | "builtIn">>;

const builtInDrivers: BuiltInDriver[] = (Object.keys(builtIns) as BuiltInId[]).map(id =>
  Object.freeze({ ...builtIns[id], id, builtIn: true as const, trust: Object.freeze(builtIns[id].trust) }));
const sessionProviders = Object.freeze(builtInDrivers.map(driver => driver.id).filter((id): id is Provider => id !== "nanocode"));

const MODEL_FAMILIES: ReadonlyArray<readonly [family: string, pattern: RegExp]> = [
  ["claude", /^(?:claude|anthropic)\b|^(?:opus|sonnet|haiku|fable|mythos)(?:\b|$)/i],
  ["gpt", /^(?:gpt|chatgpt|codex|o[1-9])(?:\b|-|$)|^openai\b/i],
  ["deepseek", /^deepseek\b/i],
  ["muse", /^muse\b/i],
  ["grok", /^(?:grok|xai)\b/i],
  ["gemini", /^(?:(?:antigravity-)?gemini|gemma)\b/i],
  ["qwen", /^(?:qwen|qwq)\b/i],
  ["llama", /^llama\b/i],
  ["mistral", /^(?:mistral|codestral|devstral|magistral|ministral|pixtral)\b/i],
  ["kimi", /^(?:kimi|moonshot)\b/i],
  ["glm", /^(?:glm|zai|z-ai)\b/i],
  ["minimax", /^minimax\b/i],
];

export function familyFromModel(model: string | undefined, defaultFamily?: string): string | undefined {
  if (!model) return defaultFamily;
  const segments = model.split("/").filter(Boolean);
  const last = (segments.at(-1) ?? "").replace(/[@:#].*$/, "");
  if (last.toLowerCase() === "auto") return undefined;
  for (const candidate of [last, ...segments.slice(0, -1).reverse()]) {
    const match = MODEL_FAMILIES.find(([, pattern]) => pattern.test(candidate));
    if (match) return match[0];
  }
  return defaultFamily;
}

export const customDriverIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/)
  .refine(id => !Object.hasOwn(builtIns, id) && id !== "constructor" && id !== "prototype", "Reserved driver ID");
export function isCustomDriverId(id: string): boolean {
  return customDriverIdSchema.safeParse(id).success;
}
export function isDirectLaunchableExecutionClass(cls: ExecutionClass): cls is "interactive-pty" | "structured-headless" {
  return cls === "interactive-pty" || cls === "structured-headless";
}
const driverId = customDriverIdSchema;
const command = z.string().max(4096).regex(/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.+-]*|(?:\/[a-zA-Z0-9_.+-]+)+)$/,
  "Use an executable name or an absolute executable path").refine(value => !value.split("/").some(part => part === "." || part === ".."));
const text = z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/).refine(value => value === value.trim());
const family = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const customDriver = z.strictObject({
  command,
  args: z.array(z.string().max(4096).regex(/^[^\x00-\x1f\x7f]*$/)).max(128).default([]),
  executionClass,
  label: text.optional(),
  model: text.optional(),
  family: family.optional(),
  billing: billingKind.optional(),
  supportsHooks: z.boolean().optional(),
  supportsStructuredStream: z.boolean().optional(),
  supportsResume: z.boolean().optional(),
  observesToolInputs: z.boolean().optional(),
});
export const customDriversSchema = z.preprocess((value, context) => {
  if (value && typeof value === "object" && Object.hasOwn(value, "__proto__")) {
    context.addIssue({ code: "custom", message: "Reserved driver ID" });
    return z.NEVER;
  }
  return value;
}, z.record(driverId, customDriver));
const registration = customDriver.extend({ id: driverId });
export type CustomDriverEntry = z.input<typeof customDriver>;
export type CustomDriverInput = z.input<typeof registration>;
export type CustomDriverConfig = Readonly<Omit<z.output<typeof registration>, "args"> & { args: readonly string[] }>;
export type CustomDriver = RegisteredDriver & { readonly builtIn: false; readonly config: CustomDriverConfig };
export type DirectLaunchResolution = Readonly<{
  driver: BuiltInDriver | CustomDriver;
  profile: AgentProfile;
  defaultTransport: "pty" | "headless";
  allowedTransports: readonly ("pty" | "headless")[];
}>;
export type HostDriverVerifier = (config: CustomDriverConfig) => Partial<HostDriverTrust> | undefined;

const certification = z.strictObject({
  billing: billingKind.default("unpriced"),
  usageCovered: z.boolean().default(false),
  defaultFamily: family.refine(id => id !== "unknown" && familyFromModel(id, id) === id).optional(),
  supportsAutoMergeReview: z.boolean().default(false),
  supportsSpritePlacement: z.boolean().default(false),
  readOnlySandboxVerified: z.boolean().default(false),
}).refine(trust => !trust.supportsAutoMergeReview || !!trust.defaultFamily, "Auto-merge review needs a certified family");

export class ProviderRegistry {
  readonly sessionProviders = sessionProviders;
  readonly #drivers = new Map<string, BuiltInDriver | CustomDriver>(builtInDrivers.map(driver => [driver.id, driver]));
  readonly #verify?: HostDriverVerifier;

  constructor(drivers: Record<string, z.input<typeof customDriver>> = {}, verify?: HostDriverVerifier) {
    this.#verify = verify;
    for (const [id, config] of Object.entries(drivers)) this.registerCustomDriver({ ...config, id });
  }

  registerCustomDriver(input: CustomDriverInput): CustomDriver {
    const parsed = registration.parse(input);
    const { id, executionClass } = parsed;
    if (this.#drivers.has(id)) throw new Error("Driver ID already registered: " + id);
    const config = Object.freeze({ ...parsed, args: Object.freeze(parsed.args) });
    const trust = Object.freeze(certification.parse(this.#verify?.(config) ?? {}));
    const driver = Object.freeze({
      id, label: config.label ?? id, executionClass, config, builtIn: false as const, trust,
      supportsHooks: config.supportsHooks ?? false,
      supportsStructuredStream: config.supportsStructuredStream ?? executionClass === "structured-headless",
      supportsResume: config.supportsResume ?? false,
      observesToolInputs: config.observesToolInputs ?? false,
      headlessPermissionChannel: false, ownerOnlyPrompts: true,
    });
    this.#drivers.set(id, driver);
    return driver;
  }

  get(id: string) {
    return this.#drivers.get(id);
  }

  require(id: string) {
    const driver = this.get(id);
    if (!driver) throw new Error("Unknown driver: " + id);
    return driver;
  }

  list() {
    return [...this.#drivers.values()];
  }

  listBuiltIn() {
    return [...builtInDrivers];
  }

  launchProfile(id: string, config: Pick<Config, "agents" | "enableDemo">): DirectLaunchResolution | undefined {
    const driver = this.get(id);
    if (!driver) return undefined;
    if (driver.builtIn) {
      if (!isBuiltInProvider(driver.id)) return undefined;
      if (driver.id === "demo" && !config.enableDemo) return undefined;
      const profile = Object.hasOwn(config.agents, driver.id) ? config.agents[driver.id] : undefined;
      if (!profile) return undefined;
      return { driver, profile, defaultTransport: "pty", allowedTransports: ["pty", "headless"] };
    }
    if (!isDirectLaunchableExecutionClass(driver.executionClass)) return undefined;
    const profile: AgentProfile = { command: driver.config.command, args: [...driver.config.args] };
    return driver.executionClass === "structured-headless"
      ? { driver, profile, defaultTransport: "headless", allowedTransports: ["headless"] }
      : { driver, profile, defaultTransport: "pty", allowedTransports: ["pty", "headless"] };
  }

  isLaunchable(id: string, config: Pick<Config, "agents" | "enableDemo">): boolean {
    return this.launchProfile(id, config) !== undefined;
  }

  capabilitiesFor(id: string) {
    return { observesToolInputs: this.get(id)?.observesToolInputs ?? false };
  }

  familyOf({ provider, model }: Profile): string | undefined {
    const driver = this.get(provider);
    if (!driver) return undefined;
    const pinned = driver.trust.defaultFamily;
    if (!pinned) return driver.builtIn && (provider === "opencode" || provider === "antigravity")
      ? familyFromModel(model) : undefined;
    if (!driver.builtIn && driver.config.model !== undefined) {
      if (model !== undefined && model !== driver.config.model) return undefined;
      model = driver.config.model;
    }
    return familyFromModel(model, pinned) === pinned ? pinned : undefined;
  }

  isUsageCovered(id: string): boolean {
    return this.get(id)?.trust.usageCovered ?? false;
  }

  isMetered(id: string): boolean {
    return this.get(id)?.trust.billing === "metered";
  }

  canDelegatePermissions(id: string): boolean {
    const driver = this.get(id);
    return !!driver?.headlessPermissionChannel && !driver.ownerOnlyPrompts;
  }

  canReviewFamily(reviewer: Profile, authorFamilies: readonly (string | undefined)[] | ReadonlySet<string | undefined>): boolean {
    if (!this.get(reviewer.provider)?.trust.supportsAutoMergeReview) return false;
    const reviewerFamily = this.familyOf(reviewer);
    if (!reviewerFamily) return false;
    const authors = [...authorFamilies];
    return authors.length > 0 && authors.every(author => !!author && author !== reviewerFamily &&
      (MODEL_FAMILIES.some(([name]) => name === author) || this.list().some(driver => driver.trust.defaultFamily === author)));
  }
}

export const defaultProviderRegistry = new ProviderRegistry();
