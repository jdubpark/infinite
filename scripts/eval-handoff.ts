import { replayOfflineHandoffs } from "../packages/host/src/eval-handoff.js";

try {
  if (process.argv.length !== 3) throw new Error();
  const report = replayOfflineHandoffs(process.argv[2]);
  console.log(JSON.stringify(report, null, 2));
  if (report.stopped) process.exitCode = 2;
  else if (!report.matched) process.exitCode = 1;
} catch {
  console.error("Cannot read the trusted handoff job, Git base or programs. Run node --import tsx scripts/eval-handoff.ts JOB.json from the repository root.");
  process.exitCode = 1;
}
