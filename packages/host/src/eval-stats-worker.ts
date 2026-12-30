import { parentPort, workerData } from "node:worker_threads";
import type { StatInput } from "./eval-stats.js";

const { comparisonStats }: typeof import("./eval-stats.js") = import.meta.url.endsWith(".ts")
  ? await (await import("tsx/esm/api")).tsImport("./eval-stats.ts", import.meta.url)
  : await import("./eval-stats.js");

if (parentPort) {
  try {
    parentPort.postMessage(comparisonStats(workerData as StatInput));
  } catch {
    parentPort.postMessage("unreadable");
  }
}
