import { currentDeepView } from "../state/store.js";
import type { WorkbenchState } from "../state/types.js";
import type { PaneScroll } from "../views/inspector-helpers.js";

function paneKey(state: WorkbenchState): string {
  const deep = currentDeepView(state);
  const row = deep?.kind === "team" && deep.tab === "board" ? [state.teamView.selectedEntryId, state.teamView.kindFilterIndex] : null;
  return JSON.stringify([deep, row, state.activeWorkspace, state.system.tab, state.system.permissionsFilter]);
}

export class PaneScroller {
  private key = "";
  private pane: PaneScroll = { offset: 0, maxOffset: 0, rows: 0 };

  forFrame(state: WorkbenchState): PaneScroll {
    const key = paneKey(state);
    this.pane = { offset: key === this.key ? this.pane.offset : 0, maxOffset: 0, rows: 0 };
    this.key = key;
    return this.pane;
  }

  move(state: WorkbenchState, direction: -1 | 1, step: "line" | "page" | "edge"): boolean {
    const { offset, maxOffset, rows } = this.pane;
    if (maxOffset === 0 || paneKey(state) !== this.key) return false;
    const distance = step === "edge" ? maxOffset : step === "page" ? Math.max(1, rows - 1) : 1;
    this.pane.offset = Math.max(0, Math.min(maxOffset, offset + direction * distance));
    return true;
  }
}
