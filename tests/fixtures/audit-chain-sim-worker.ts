import { runSimulation } from "./audit-chain-sim-model.js";

type WorkerJob = {
  seeds: number[];
  steps: number;
};

process.on("message", async (job: WorkerJob) => {
  for (const seed of job.seeds) {
    try {
      await runSimulation(seed, job.steps);
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      process.send?.({ ok: false, seed, message });
      process.exit(1);
    }
  }
  process.send?.({ ok: true });
  process.exit(0);
});
