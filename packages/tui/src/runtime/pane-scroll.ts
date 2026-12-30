import { currentDeepView } from "../state/store.js";
import type { WorkbenchState } from "../state/types.js";
import type { PaneScroll } from "../views/inspector-helpers.js";

function paneKey(state: WorkbenchState): string {
  const deep = currentDeepView(state);
  const row = deep?.kind === "team" && deep.tab === "board" ? [state.teamView.selectedEntryId, state.teamView.kindFilterIndex] : null;
  const swarm = [state.swarm.subView, state.swarm.subView === "wall" ? state.swarm.selectedUnitKey : null];
  return JSON.stringify([deep, row, state.activeWorkspace, state.activeProjectId, state.system.tab, state.system.permissionsFilter, swarm]);
}

export class PaneScroller {
  private key = "";
  private pane: PaneScroll = { offset: 0, minOffset: 0, maxOffset: 0, rows: 0 };

  forFrame(state: WorkbenchState): PaneScroll {
    const key = paneKey(state), deep = currentDeepView(state), same = key === this.key;
    const atEnd = deep?.kind === "session" && deep.tab === "chat" && (!same || this.pane.offset >= this.pane.maxOffset);
    this.pane = { offset: atEnd ? Infinity : same ? this.pane.offset : 0, minOffset: 0, maxOffset: 0, rows: 0 };
    this.key = key;
    return this.pane;
  }

  move(state: WorkbenchState, direction: -1 | 1, step: "line" | "page" | "edge"): boolean {
    const { offset, minOffset, maxOffset, rows } = this.pane;
    if (maxOffset === minOffset || paneKey(state) !== this.key) return false;
    const distance = step === "edge" ? maxOffset - minOffset : step === "page" ? Math.max(1, rows - 1) : 1;
    this.pane.offset = Math.max(minOffset, Math.min(maxOffset, offset + direction * distance));
    return true;
  }
}
