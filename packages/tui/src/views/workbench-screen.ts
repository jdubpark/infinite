import type { CellGrid, Rect } from "../render/cell.js";
import type { WorkbenchRenderContext, WorkbenchScreenRenderer } from "../runtime/runner.js";
import { currentDeepView } from "../state/store.js";
import { renderBoardView } from "./board.js";
import { renderDecisionsView } from "./decisions.js";
import { renderWorkbenchFrame } from "./frame.js";
import { renderGoalView } from "./goal.js";
import type { InspectorDataBundle, InspectorRenderContext } from "./inspector-helpers.js";
import { renderMissionView } from "./mission.js";
import { renderOverlay } from "./palette.js";
import {
  formatSessionDeliveryReceipt,
  renderSessionDetailView,
  renderSessionsView,
} from "./sessions.js";
import { renderSwarmView } from "./swarm.js";
import { renderSystemView } from "./system.js";
import { renderTeamView } from "./team.js";
import type { HostStatusSummary, ViewRenderContext } from "./view-types.js";

export interface WorkbenchScreenOptions {
  readonly host?: HostStatusSummary;
  readonly inspectorData?: InspectorDataBundle;
  readonly boardPreviewOpen?: boolean;
}

function deriveHostSummary(
  base: HostStatusSummary | undefined,
  override: HostStatusSummary | undefined,
  inspectorData: InspectorDataBundle | undefined,
): HostStatusSummary | undefined {
  const sys = inspectorData?.system;
  let fuseLabel = override?.fuseLabel ?? base?.fuseLabel;
  if (!fuseLabel && sys?.fuseHalt?.fuseScopes?.length) {
    const tripped = sys.fuseHalt.fuseScopes.some(scope => scope.state === "open");
    fuseLabel = tripped ? "OPEN" : "OK";
  }
  let haltLabel = override?.haltLabel ?? base?.haltLabel;
  if (!haltLabel && sys?.fuseHalt) {
    if (sys.fuseHalt.haltReadable === false) {
      haltLabel = "HALTED";
    } else if (sys.fuseHalt.haltScopes) {
      const halted = sys.fuseHalt.haltScopes.some(scope => scope.halted);
      haltLabel = halted ? "HALTED" : "off";
    }
  }
  let permsLabel = override?.permsLabel ?? base?.permsLabel;
  if (!permsLabel && sys?.permissions && sys.permissions.ready !== undefined) {
    permsLabel = sys.permissions.ready ? "ready" : "not ready";
  }
  const hostName = override?.hostName ?? base?.hostName;
  const executionLocation = override?.executionLocation ?? base?.executionLocation;
  if (!hostName && !executionLocation && !fuseLabel && !haltLabel && !permsLabel) {
    return undefined;
  }
  return {
    ...(hostName ? { hostName } : {}),
    ...(executionLocation ? { executionLocation } : {}),
    ...(fuseLabel ? { fuseLabel } : {}),
    ...(haltLabel ? { haltLabel } : {}),
    ...(permsLabel ? { permsLabel } : {}),
  };
}

export function createWorkbenchScreenRenderer(
  options?: WorkbenchScreenOptions,
): WorkbenchScreenRenderer {
  return (grid: CellGrid, ctx: WorkbenchRenderContext) => {
    const inspectorData = ctx.inspectorData ?? options?.inspectorData;
    const host = deriveHostSummary(options?.host, ctx.host, inspectorData);
    const inspectorCtx: InspectorRenderContext = {
      state: ctx.state,
      theme: ctx.theme,
      composer: ctx.composer,
      nowMs: ctx.nowMs,
      ...(ctx.xtermPanes ? { xtermPanes: ctx.xtermPanes } : {}),
      ...(inspectorData ? { inspectorData } : {}),
      ...(ctx.scroll ? { scroll: ctx.scroll } : {}),
    };

    const deep = currentDeepView(ctx.state);
    let receiptText = ctx.receiptText;
    if (deep?.kind === "session" && receiptText === undefined) {
      const sessionReceipt = formatSessionDeliveryReceipt(inspectorCtx);
      receiptText = sessionReceipt?.text ?? null;
    }

    const viewCtx: ViewRenderContext = {
      state: ctx.state,
      theme: ctx.theme,
      composer: ctx.composer,
      nowMs: ctx.nowMs,
      ...(ctx.xtermPanes ? { xtermPanes: ctx.xtermPanes } : {}),
      ...(host ? { host } : {}),
      ...(ctx.boardMeta ? { boardMeta: ctx.boardMeta } : {}),
      ...(ctx.boardPreviewOpen !== undefined
        ? { boardPreviewOpen: ctx.boardPreviewOpen }
        : options?.boardPreviewOpen !== undefined
          ? { boardPreviewOpen: options.boardPreviewOpen }
          : {}),
      ...(ctx.mentionFiles ? { mentionFiles: ctx.mentionFiles } : {}),
      ...(receiptText !== undefined ? { receiptText } : {}),
    };

    const renderMain = (targetGrid: CellGrid, bodyRect: Rect, frameCtx: ViewRenderContext) => {
      if (deep?.kind === "team") {
        renderTeamView(targetGrid, bodyRect, inspectorCtx);
        return;
      }
      if (deep?.kind === "mission") {
        renderMissionView(targetGrid, bodyRect, inspectorCtx);
        return;
      }
      if (deep?.kind === "goal") {
        renderGoalView(targetGrid, bodyRect, inspectorCtx);
        return;
      }
      if (deep?.kind === "session") {
        renderSessionDetailView(targetGrid, bodyRect, inspectorCtx, { suppressReceiptSlot: true });
        return;
      }
      switch (frameCtx.state.activeWorkspace) {
        case "board":
          renderBoardView(targetGrid, bodyRect, frameCtx);
          break;
        case "decisions":
          return renderDecisionsView(targetGrid, bodyRect, frameCtx);
        case "swarm":
          renderSwarmView(targetGrid, bodyRect, inspectorCtx);
          break;
        case "sessions":
          renderSessionsView(targetGrid, bodyRect, inspectorCtx);
          break;
        case "system":
          renderSystemView(targetGrid, bodyRect, inspectorCtx);
          break;
      }
    };

    return renderWorkbenchFrame(grid, viewCtx, renderMain, renderOverlay, ctx.needsDecisionNotice);
  };
}
