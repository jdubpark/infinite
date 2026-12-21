import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { replayGoalRelay } from "../packages/host/src/goal-relay.js";

function readTrace(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 1_048_576) throw new Error();
    const bytes = Buffer.alloc(file.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) break;
      offset += read;
    }
    if (offset !== file.size) throw new Error();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
  } finally {
    closeSync(fd);
  }
}

try {
  if (process.argv.length !== 3) throw new Error();
  console.log(JSON.stringify(replayGoalRelay(readTrace(process.argv[2])), null, 2));
} catch {
  console.error("Cannot read a valid offline relay trace. Run node --import tsx scripts/eval-relay.ts JOB.json.");
  process.exitCode = 1;
}
