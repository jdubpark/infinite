import { lstatSync, mkdtempSync, readdirSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";

const GIB = 1024 ** 3;
const OWNED = /^infinite-tests-(\d+)-/;

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function removeTemp(path) {
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function memoryTemp({ root = "/dev/shm", minimumSpace = GIB, minimumMemory = 2 * GIB } = {}) {
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const name of names) {
    const owner = OWNED.exec(name)?.[1];
    if (owner === undefined || processExists(Number(owner))) continue;
    const path = join(root, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.uid === process.getuid?.()) removeTemp(path);
  }
  const space = statfsSync(root);
  if (space.bavail * space.bsize < minimumSpace || process.availableMemory() < minimumMemory) return undefined;
  return mkdtempSync(join(root, `infinite-tests-${process.pid}-`));
}
