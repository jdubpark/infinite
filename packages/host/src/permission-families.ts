import { defaultProviderRegistry } from "./provider-registry.js";

export { familyFromModel } from "./provider-registry.js";

export const modelName = (model: string | undefined) => model === undefined ? undefined
  : (model.split("/").filter(Boolean).at(-1) ?? model).replace(/:.*$/, "").replaceAll(".", "-").toLowerCase();

export function sameModel(a: { provider: string; model?: string }, b: { provider: string; model?: string }): boolean {
  const name = modelName(a.model);
  return name === undefined ? b.model === undefined && a.provider === b.provider : name === modelName(b.model);
}

export function familyOf(profile: { provider: string; model?: string }): string | undefined {
  return defaultProviderRegistry.familyOf(profile);
}
