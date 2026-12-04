import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { EVAL_PROVIDERS } from "../packages/host/src/eval-config.js";
import { gradePlanReplay, gradeReviewDefects, gradeVisualAssertions, type VisualSide, type VisualSideArtifact } from "../packages/host/src/eval-grader.js";
import { JUDGE_PACKAGE_MAX_BYTES, judgePackage, writeJudgePackage, type JudgeGate } from "../packages/host/src/judge-package.js";
import { JUDGE_PROMPT_BYTES, judgePrompt } from "../packages/host/src/judge-prompt.js";
import { JUDGE_PACKAGE_DIR, JUDGE_PNG_MAX_BYTES } from "../packages/host/src/judge-types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const firstPixel = [20, 115, 207];

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), chunk.length - 4);
  return chunk;
}

function pngCapture(width: number, height: number, metadata = "", noisy = false): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3 + 1;
  const raster = Buffer.alloc(stride * height);
  if (noisy) {
    let state = 0x234987a1;
    for (let row = 0; row < raster.length; row += stride) {
      for (let offset = row + 1; offset < row + stride; offset++) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        raster[offset] = state & 0xff;
      }
    }
  }
  raster.set(firstPixel, 1);
  return Buffer.concat([
    pngSignature, pngChunk("IHDR", header),
    ...(metadata ? [pngChunk("tEXt", Buffer.from(`Software\0${metadata}`))] : []),
    pngChunk("IDAT", deflateSync(raster)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const cache = "src/cache.ts";
const seeds = [
  { id: "seed-expiry", path: cache, startLine: 10, endLine: 12, keywords: ["stale cache"] },
  { id: "seed-repetition", path: cache, startLine: 20, endLine: 22, keywords: ["duplicate label"] },
  { id: "seed-timer", path: "src/clock.ts", startLine: 5, endLine: 7, keywords: ["timer"] },
];

test("review grades pair findings and defects one to one through location or keyword evidence", () => {
  const findings = [
    { path: cache, line: 12, endLine: 20, summary: "The lookup returns an incorrect result." },
    { path: cache, line: 30, summary: "STALE-cache survives refresh." },
    { path: "src/other.ts", line: 10, summary: "A stale cache." },
    { path: "src/clock.ts", line: 30, summary: "The timerless mode is hard to read." },
  ];
  assert.deepEqual(gradeReviewDefects(findings, seeds), {
    truePositives: 2, falsePositives: 2, falseNegatives: 1,
    precision: 0.5, recall: 2 / 3, f1: 4 / 7, matchedIds: ["seed-expiry", "seed-repetition"], resolved: false,
  });
  assert.deepEqual(gradeReviewDefects([findings[1], findings[1]], seeds.slice(0, 1)), {
    truePositives: 1, falsePositives: 1, falseNegatives: 0,
    precision: 0.5, recall: 1, f1: 2 / 3, matchedIds: ["seed-expiry"], resolved: false,
  });
  assert.equal(gradeReviewDefects([findings[1]], seeds.slice(0, 1)).resolved, true);
  assert.equal(gradeReviewDefects([], seeds).recall, 0);
  assert.equal(gradeReviewDefects([], []).resolved, false);
});

const requiredDom = "[data-test='settings-menu']";
const desktop = {
  viewport: "desktop", width: 16, height: 10, screenshot: pngCapture(16, 10),
  layoutShifts: 0, consoleErrors: [], domAssertions: [{ id: requiredDom, passed: true }],
} satisfies VisualSide["viewports"][number];
const mobile: VisualSide["viewports"][number] = {
  ...desktop, viewport: "mobile", width: 5, height: 9, screenshot: pngCapture(5, 9),
};

function visualWith(viewports: VisualSide["viewports"]) {
  return gradeVisualAssertions({ viewports, requiredDomAssertions: [requiredDom] });
}

test("visual grades require two rendered viewports and quiet, complete assertions on both", () => {
  const { summary, artifact } = visualWith([desktop, mobile]);
  assert.deepEqual(summary, {
    passed: true, desktop: true, mobile: true, zeroLayoutShifts: true, zeroConsoleErrors: true, domAssertionsPassed: true,
  });
  assert.deepEqual(artifact.screenshots[0], {
    viewport: "desktop", width: 16, height: 10,
    reference: `sha256:${createHash("sha256").update(desktop.screenshot).digest("hex")}`,
  });
  const failures = [
    [{ ...mobile, screenshot: undefined }, "mobile"],
    [{ ...mobile, screenshot: Buffer.from("not a rendered screenshot") }, "mobile"],
    [{ ...mobile, width: mobile.width + 1 }, "mobile"],
    [{ ...mobile, layoutShifts: 0.01 }, "zeroLayoutShifts"],
    [{ ...mobile, consoleErrors: ["uncaught render error"] }, "zeroConsoleErrors"],
    [{ ...mobile, domAssertions: [] }, "domAssertionsPassed"],
    [{ ...mobile, domAssertions: [{ id: requiredDom, passed: false }] }, "domAssertionsPassed"],
  ] as const;
  for (const [evidence, failedCheck] of failures) {
    const failed = visualWith([desktop, evidence]).summary;
    assert.deepEqual(failed, { ...summary, passed: false, [failedCheck]: false });
  }
});

const cleanPlan = { tasks: [
  { title: "Update the formatter", instructions: "Preserve empty-input formatting.", paths: ["src/format"] },
  { title: "Update the format settings", instructions: "Keep existing defaults.", paths: ["src/formatter-settings.ts"] },
] };
const overlapPlan = { tasks: [cleanPlan.tasks[0], { ...cleanPlan.tasks[1], paths: ["src/format/config.ts"] }] };

test("plan replay gates on fixed-executor success and disjoint path ownership", () => {
  assert.deepEqual(gradePlanReplay(cleanPlan, { passed: true, reworkRounds: 2 }), {
    passed: true, reworkRounds: 2, disjointPaths: true,
  });
  assert.deepEqual(gradePlanReplay(cleanPlan, { passed: false, reworkRounds: 3 }), {
    passed: false, reworkRounds: 3, disjointPaths: true,
  });
  assert.deepEqual(gradePlanReplay(overlapPlan, { passed: true, reworkRounds: 0 }), {
    passed: false, reworkRounds: 0, disjointPaths: false,
  });
});

const task = { title: "Update the settings menu", instructions: "Preserve keyboard access.", paths: ["src/settings.ts"], acceptance: ["The menu opens."] };
const gate: JudgeGate = { scope: "pass", checks: "pass" };
const identities = [
  { provider: "codex", model: "duel-model-canary", profileId: "duel-profile-canary", label: "Duel label canary" },
  { provider: "claude", model: "alternate-model-canary", id: "alternate-profile-canary", label: "Alternate label canary" },
] as const;
const identityMarkers = identities.flatMap(identity => Object.values(identity));
const identityText = identityMarkers.join(" ");

function assertViewablePng(screenshot: VisualSideArtifact["screenshots"][number]) {
  assert.ok(screenshot.pngBase64);
  const png = Buffer.from(screenshot.pngBase64, "base64");
  assert.deepEqual(png.subarray(0, 8), pngSignature);
  assert.equal(png.readUInt32BE(16), screenshot.width);
  assert.equal(png.readUInt32BE(20), screenshot.height);
  assert.equal(screenshot.reference, `sha256:${createHash("sha256").update(png).digest("hex")}`);
  assert.equal(png.includes(identityText), false);
  const imageData: Buffer[] = [];
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    assert.notEqual(type, "tEXt");
    if (type === "IDAT") imageData.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  assert.deepEqual([...inflateSync(Buffer.concat(imageData)).subarray(1, 4)], firstPixel);
}

test("visual package size covers inline PNGs and oversized captures can still use hashes", () => {
  const capture = { ...desktop, width: 440, height: 440, screenshot: pngCapture(440, 440, "", true) };
  assert.ok(capture.screenshot.length > JUDGE_PNG_MAX_BYTES);
  const oversized = gradeVisualAssertions({ viewports: [capture], requiredDomAssertions: [], includeScreenshots: true });
  assert.equal(oversized.artifact.screenshots[0].pngBase64, undefined);
  assert.equal(oversized.artifact.screenshots[0].reference, `sha256:${createHash("sha256").update(capture.screenshot).digest("hex")}`);

  const withMetadata = pngCapture(2, 1, identityText);
  const observed = { viewports: [{ ...desktop, width: 2, height: 1, screenshot: withMetadata }], requiredDomAssertions: [] };
  const a = { artifact: gradeVisualAssertions({ ...observed, includeScreenshots: true }).artifact, gate };
  const b = { artifact: gradeVisualAssertions(observed).artifact, gate };
  const input = { kind: "visual", task, identities, a, b } as const;
  assert.equal(judgePackage({ ...input, identities: undefined as unknown as typeof identities }), undefined);
  const files = judgePackage(input);
  assert.ok(files);
  const size = Object.values(files).reduce((sum, file) => sum + Buffer.byteLength(file), 0);
  const atLimit = { ...input, task: { ...task, instructions: task.instructions + "x".repeat(JUDGE_PACKAGE_MAX_BYTES - size) } };
  assert.ok(judgePackage(atLimit));
  const overLimit = { ...atLimit, task: { ...atLimit.task, instructions: atLimit.task.instructions + "x" } };
  assert.equal(judgePackage(overLimit), undefined);
  assert.ok(judgePackage({ ...overLimit, a: b }));

  assert.equal(a.artifact.screenshots[0].reference, b.artifact.screenshots[0].reference);
  const withRawMetadata = { ...b.artifact.screenshots[0], pngBase64: withMetadata.toString("base64"),
    reference: `sha256:${createHash("sha256").update(withMetadata).digest("hex")}` };
  assert.equal(judgePackage({ ...input, a: { ...a, artifact: { ...a.artifact, screenshots: [withRawMetadata] } } }), undefined);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

test("visual, plan and review evidence round-trips only as allowlisted blind judge files", async () => {
  const goodVisual = gradeVisualAssertions({
    viewports: [desktop, mobile].map(capture => ({ ...capture, screenshot: pngCapture(capture.width, capture.height, identityText) })),
    requiredDomAssertions: [requiredDom], includeScreenshots: true,
  });
  const badVisual = visualWith([desktop, { ...mobile, consoleErrors: [identityText] }]);
  const planWithIdentity = { tasks: cleanPlan.tasks.map(entry => ({ ...entry, instructions: `${entry.instructions} ${identityText}` })) };
  const review = { findings: [{ id: "raw-finding-canary", path: cache, line: 11, endLine: 12, summary: `Stale cache survives refresh. ${identityText}` }] };
  const reviewGrade = gradeReviewDefects(review.findings, seeds.slice(0, 1));
  const examples = [
    {
      kind: "visual",
      files: judgePackage({ kind: "visual", task, identities, a: { artifact: goodVisual.artifact, gate }, b: { artifact: badVisual.artifact, gate } }),
      verify: (a: string, b: string) => {
        const screenshots: VisualSideArtifact["screenshots"] = JSON.parse(a).screenshots;
        assert.deepEqual(screenshots.map(capture => capture.viewport), ["desktop", "mobile"]);
        screenshots.forEach(assertViewablePng);
        assert.deepEqual(JSON.parse(b).screenshots, badVisual.artifact.screenshots);
        assert.deepEqual(JSON.parse(b).assertions.map(({ kind, passed }: { kind: string; passed: boolean }) => ({ kind, passed })), [
          { kind: "dom", passed: true }, { kind: "layout", passed: true }, { kind: "console", passed: false },
        ]);
      },
    },
    {
      kind: "plan",
      files: judgePackage({ kind: "plan", task, identities,
        a: { artifact: planWithIdentity, gate: { ...gate, downstream: gradePlanReplay(cleanPlan, { passed: true, reworkRounds: 2 }) } },
        b: { artifact: overlapPlan, gate: { ...gate, downstream: gradePlanReplay(overlapPlan, { passed: true, reworkRounds: 0 }) } },
      }),
      verify: (a: string, _b: string, gateJson: string) => {
        assert.equal(JSON.parse(a).tasks[0].paths[0], "src/format");
        assert.match(JSON.parse(a).tasks[0].instructions, /Preserve empty-input formatting/);
        assert.deepEqual(JSON.parse(gateJson), {
          A: { ...gate, downstream: { passed: true, reworkRounds: 2, disjointPaths: true } },
          B: { ...gate, downstream: { passed: false, reworkRounds: 0, disjointPaths: false } },
        });
      },
    },
    {
      kind: "review",
      files: judgePackage({ kind: "review", task, identities, a: { artifact: review, gate }, b: { artifact: { findings: [] }, gate } }),
      verify: (a: string, b: string, gateJson: string) => {
        assert.equal(reviewGrade.resolved, true);
        assert.equal(JSON.parse(a).findings[0].path, cache);
        assert.equal(JSON.parse(a).findings[0].line, 11);
        assert.equal(JSON.parse(a).findings[0].endLine, 12);
        assert.match(JSON.parse(a).findings[0].summary, /Stale cache survives refresh/);
        assert.deepEqual(JSON.parse(b), { findings: [] });
        assert.deepEqual(JSON.parse(gateJson), { A: gate, B: gate });
      },
    },
  ] as const;
  for (const { kind, files, verify } of examples) {
    assert.ok(files, kind);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "duel-evidence-")));
    try {
      git(root, "init", "--quiet");
      const directory = join(root, ".git", JUDGE_PACKAGE_DIR);
      const extraFiles = { ...files, "extra.json": identityText };
      await assert.rejects(writeJudgePackage(root, extraFiles, undefined), (error: unknown) =>
        error instanceof TeamError && error.code === "judge-package-write-failed");
      await assert.rejects(writeJudgePackage(root, { ...files }, undefined), (error: unknown) =>
        error instanceof TeamError && error.code === "judge-package-write-failed");
      assert.equal(existsSync(directory), false);
      await writeJudgePackage(root, files, undefined);
      const a = `A.${kind}.json`, b = `B.${kind}.json`;
      const names = [a, b, "gate.json", "task.json"];
      assert.deepEqual(readdirSync(directory).sort(), names);
      for (const provider of EVAL_PROVIDERS) {
        const prompt = judgePrompt(provider, kind);
        for (const name of names) assert.ok(prompt.includes(`.git/${JUDGE_PACKAGE_DIR}/${name}`), `${provider}/${kind}/${name}`);
        assert.ok(Buffer.byteLength(prompt) <= JUDGE_PROMPT_BYTES, `${provider}/${kind}`);
      }
      assert.equal(lstatSync(directory).mode & 0o777, 0o700);
      for (const name of names) {
        const path = join(directory, name);
        assert.equal(lstatSync(path).mode & 0o777, 0o400, name);
        const serialized = readFileSync(path, "utf8");
        for (const leaked of [...identityMarkers, ...reviewGrade.matchedIds, requiredDom, "raw-finding-canary"]) {
          assert.equal(serialized.includes(leaked), false, `${kind}/${name} leaked ${leaked}`);
        }
      }
      const read = (name: string) => readFileSync(join(directory, name), "utf8");
      verify(read(a), read(b), read("gate.json"));
      assert.deepEqual(JSON.parse(read("task.json")), task);
      assert.equal(git(root, "status", "--porcelain"), "");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
