import type { TeamRole } from "../team-role.js";
import type { TeamMemberSavedWork } from "../team-state-schemas.js";
import { SPRITE_HOME, SPRITE_WORK } from "./launch-spec.js";

export const SPRITE_SCRATCH = SPRITE_HOME + "/scratch";
export const SPRITE_MEMBER_ROLES = ["project-manager", "scout", "implementer", "integrator", "reviewer"] as const satisfies readonly TeamRole[];
export const SPRITE_MEMBER_PROVIDERS = ["claude", "antigravity"] as const;
export const SPRITE_PLACED_PROVIDERS = ["claude", "antigravity", "codex"] as const;

export interface SpriteMemberPlacement {
  name?: string;
  cwd: typeof SPRITE_WORK;
  scratch: typeof SPRITE_SCRATCH;
  seed?: Pick<SpriteCollectManifest, "head" | "tree">;
  applying?: Pick<SpriteCollectManifest, "head" | "tree">;
  applied?: Pick<SpriteCollectManifest, "head" | "tree">;
  hostSave?: Exclude<TeamMemberSavedWork, { state: "lost" }>;
  scratchIssue?: "truncated" | "unavailable";
  collected?: Pick<SpriteCollectManifest, "head" | "tree">;
}

export interface SpriteCollectManifest {
  head: string;
  tree: string;
  baseIsAncestor: boolean;
  treeChanged: boolean;
  untrackedNested: string[];
}
