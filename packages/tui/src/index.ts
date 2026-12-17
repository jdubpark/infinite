export * from "./theme/tokens.js";
export * from "./render/cell.js";
export * from "./render/diff.js";
export * from "./render/layout.js";
export * from "./render/markdown.js";
export * from "./render/xterm-pane.js";
export * from "./terminal/guard.js";
export * from "./terminal/probe.js";
export * from "./terminal/clipboard.js";
export * from "./input/types.js";
export * from "./input/decoder.js";
export * from "./input/keymap.js";
export * from "./state/types.js";
export * from "./state/actions.js";
export * from "./state/decision-queue.js";
export * from "./state/composer.js";
export * from "./state/sync.js";
export * from "./state/store.js";
export * from "./runtime/key-adapter.js";
export * from "./runtime/slash.js";
export * from "./runtime/runner.js";
export {
  renderWorkbenchFrame,
  resolveWorkbenchFrameLayout,
  type FrameRenderOutput,
} from "./views/frame.js";
export {
  buildCommandPaletteEntries,
  buildMentionPaletteEntries,
  buildSlashPaletteEntries,
  filterPaletteEntries,
  renderOverlay,
  type PaletteEntry,
} from "./views/palette.js";
export { renderBoardView } from "./views/board.js";
export { renderDecisionsView } from "./views/decisions.js";
export { renderSwarmView } from "./views/swarm.js";
export { renderTeamView } from "./views/team.js";
export { renderMissionView } from "./views/mission.js";
export {
  formatSessionDeliveryReceipt,
  renderSessionDetailView,
  renderSessionsView,
  type SessionDetailRenderOptions,
} from "./views/sessions.js";
export { renderSystemView } from "./views/system.js";
export {
  createWorkbenchScreenRenderer,
  type WorkbenchScreenOptions,
} from "./views/workbench-screen.js";
export type {
  BoardItemMeta,
  HostStatusSummary,
  SwarmAgentView,
  SwarmCodeAreaView,
  SwarmRenderData,
  SwarmUnitView,
  ViewRenderContext,
} from "./views/view-types.js";
export {
  BRIEF_HONESTY_FOOTER,
  type InspectorDataBundle,
  type InspectorRenderContext,
  type MissionInspectorData,
  type RepositoryBriefData,
  type SessionDeliveryReceiptView,
  type SessionDetailData,
  type SystemInspectorData,
  type TeamInspectorData,
} from "./views/inspector-helpers.js";

import {
  runWorkbenchLoop,
  type WorkbenchRunResult,
  type WorkbenchRunnerOptions,
} from "./runtime/runner.js";
import { createWorkbenchScreenRenderer } from "./views/workbench-screen.js";

export type RunWorkbenchOptions = WorkbenchRunnerOptions;

export async function runWorkbench(options: RunWorkbenchOptions): Promise<WorkbenchRunResult> {
  return runWorkbenchLoop({
    ...options,
    renderer: options.renderer ?? createWorkbenchScreenRenderer(),
  });
}
