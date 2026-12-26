import assert from "node:assert/strict";
import test from "node:test";
import { fitsInline, readingWidth, tabMetrics, touchTarget } from "../apps/mobile/src/layout";

test("the phone keeps a single reading column and makes room for larger text", () => {
  assert.equal(readingWidth(320), 320);
  assert.equal(readingWidth(1024), 640);
  assert.equal(fitsInline(479, 1), false);
  assert.equal(fitsInline(480, 1), true);
  assert.equal(fitsInline(480, 1.3), false);
  assert.equal(fitsInline(640, 1.3), true);
  assert.equal(fitsInline(1024, 1.5), false);
});

test("the tab bar keeps all five targets and scales the two longer labels together", () => {
  const normal = tabMetrics(320, 1);
  assert.deepEqual(normal, { sessions: 56, understand: 80, scale: 1 });
  for (const width of [320, 360, 390, 480, 640]) {
    const tabs = tabMetrics(width, 2);
    assert.equal(tabs.sessions, Math.round(normal.sessions * tabs.scale));
    assert.equal(tabs.understand, Math.round(normal.understand * tabs.scale));
    assert.ok(width - tabs.sessions - tabs.understand >= 3 * touchTarget);
  }
  assert.equal(tabMetrics(640, 2).scale, 1.5);
});
