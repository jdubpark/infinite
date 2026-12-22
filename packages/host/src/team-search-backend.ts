import { isDeepStrictEqual } from "node:util";
import type { SearchState } from "./search-engine.js";
import { spriteChecksEnabled } from "./sprites/check-run.js";
import type { SpritesService } from "./sprites/service.js";
import { digest } from "./team-kernel.js";
import type { TeamRun } from "./team-types.js";
import type { Config } from "./types.js";

type Project = Pick<TeamRun, "projectId" | "replay">;
export type SearchBackend = "local" | "sprite" | "unavailable";

export function searchBackend(config: Config, sprites: SpritesService | undefined, run: Project): SearchBackend {
  if (run.replay) return "unavailable";
  const selected = (settings: Config["sprites"]) => {
    const members = settings?.members;
    return spriteChecksEnabled(settings, run) || members?.projects.includes(run.projectId) && members.roles?.includes("implementer") !== false;
  };
  if (!selected(config.sprites) && !selected(sprites?.config)) return "local";
  if (!sprites || !spriteChecksEnabled(config.sprites, run) || !isDeepStrictEqual(config.sprites, sprites.config) ||
      typeof sprites.checks?.open !== "function" || typeof sprites.ledger?.records !== "function") return "unavailable";
  return "sprite";
}

export function searchBackendKey(config: Config, sprites: SpritesService | undefined, run: Project): string | undefined {
  switch (searchBackend(config, sprites, run)) {
    case "unavailable": return;
    case "local": return "local";
    case "sprite": return digest([run.projectId, config.sprites]);
  }
}

export function searchBackendMatches(
  config: Config, sprites: SpritesService | undefined, run: Project, search: Pick<SearchState, "spriteBackend">,
) {
  return searchBackendKey(config, sprites, run) === (search.spriteBackend ?? "local");
}

export function searchForkRetired(sprites: SpritesService | undefined, runId: string, checkId: string) {
  if (!sprites) return false;
  try {
    return sprites.ledger.records().every(({ owner, state }) =>
      owner.kind !== "check" || owner.checkId !== checkId || owner.runId === runId && state === "deleted");
  } catch {
    return false;
  }
}
