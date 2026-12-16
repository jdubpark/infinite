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

import {
  runWorkbenchLoop,
  type WorkbenchRunResult,
  type WorkbenchRunnerOptions,
} from "./runtime/runner.js";

export type RunWorkbenchOptions = WorkbenchRunnerOptions;

export async function runWorkbench(options: RunWorkbenchOptions): Promise<WorkbenchRunResult> {
  return runWorkbenchLoop(options);
}
