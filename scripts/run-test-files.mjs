import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const input = process.env.INFINITE_TEST_FILES;
delete process.env.INFINITE_TEST_FILES;
const files = JSON.parse(input);
if (!Array.isArray(files) || !files.length) throw new Error("INFINITE_TEST_FILES must be a nonempty array.");

for (const file of files) {
  try {
    await import(pathToFileURL(resolve(file)).href);
  } catch (error) {
    process.exitCode = 1;
    test(`${file} (module load)`, () => { throw error; });
  }
}
