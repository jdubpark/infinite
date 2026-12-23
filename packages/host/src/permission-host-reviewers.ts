import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./types.js";
import { hostProtectedPaths, permissionAgentSettings, type DecisionReviewConfig } from "./permission-agent-config.js";
import { createCliTurnLauncher, reviewerPathFacts, type PermissionTurnGate, type PermissionTurnUsage } from "./permission-reviewer.js";
import { decisionKeys } from "./permission-decision-keys.js";
import { createDecisionTransport } from "./permission-decision-transport.js";

function openDecisions(config: DecisionReviewConfig, gate: PermissionTurnGate, usage: (usage: PermissionTurnUsage) => void) {
  let keys;
  try { keys = decisionKeys(config); }
  catch { return undefined; }
  return { transport: createDecisionTransport(keys), gate, usage };
}

export function hostReviewers(config: Config, configFile: string | undefined, gate: PermissionTurnGate, onUsage: (usage: PermissionTurnUsage) => void) {
  const { decisionReview, nanocode, isolation, releaseCommands } = config.permissionAgent ?? {};
  return {
    settings: () => permissionAgentSettings(config),
    launcher: createCliTurnLauncher({ agents: config.agents, teams: config.teams, nanocode, isolation, gate, onUsage }),
    decisions: decisionReview ? openDecisions(decisionReview, gate, onUsage) : undefined,
    facts: {
      protectedPaths: hostProtectedPaths(config, fileURLToPath(new URL("../../../", import.meta.url)), configFile ? [configFile] : []),
      ...reviewerPathFacts(nanocode),
      ...(decisionReview ? { decisionKeyDir: dirname(decisionReview.googleKeyFile) } : {}),
      releaseCommands: releaseCommands ?? [],
    },
  };
}
