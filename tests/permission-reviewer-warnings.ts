import type { TestContext } from "node:test";

export function captureReviewerWarnings(t: TestContext): string[] {
  const warnings: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof write>) => {
    const line = String(args[0]);
    if (!line.startsWith("[Infinite] Permission reviewer refused:")) return write(...args);
    warnings.push(line);
    return true;
  });
  return warnings;
}
