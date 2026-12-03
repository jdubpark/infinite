import { createHash } from "node:crypto";
import { canonicalDuelPng } from "./judge-png.js";
import { JUDGE_PNG_MAX_BYTES, visualDuelArtifactSchema, type PlanDuelArtifact, type PlanDuelResult, type ReviewDuelArtifact, type VisualDuelArtifact } from "./judge-types.js";
import { isOwnedPath } from "./schema-primitives.js";
import { teamPathAllowed } from "./team-workspace.js";

export type ReviewFinding = Omit<ReviewDuelArtifact["findings"][number], "id">;
export type SeededDefect = { id: string; path: string; startLine: number; endLine: number; keywords: readonly string[] };
export type ReviewDefectGrade = {
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number;
  recall: number;
  f1: number;
  matchedIds: string[];
  resolved: boolean;
};

function words(text: string): string {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu)?.join(" ") ?? "";
}

function matchDefect(candidates: readonly number[][], defect: number, matched: Map<number, number>, visited: Set<number>): boolean {
  for (const finding of candidates[defect]) {
    if (visited.has(finding)) continue;
    visited.add(finding);
    const previous = matched.get(finding);
    if (previous === undefined || matchDefect(candidates, previous, matched, visited)) {
      matched.set(finding, defect);
      return true;
    }
  }
  return false;
}

export function gradeReviewDefects(findings: readonly ReviewFinding[], seededDefects: readonly SeededDefect[]): ReviewDefectGrade {
  const defectsById = new Map(seededDefects.map(defect => [defect.id, defect]));
  const ids = [...defectsById.keys()].sort();
  const summaries = findings.map(finding => ` ${words(finding.summary)} `);
  const candidates = ids.map(id => {
    const defect = defectsById.get(id)!;
    const keywords = defect.keywords.map(words).filter(Boolean);
    return findings.flatMap((finding, index) => {
      if (finding.path !== defect.path) return [];
      const overlaps = finding.line <= defect.endLine && (finding.endLine ?? finding.line) >= defect.startLine;
      return overlaps || keywords.some(keyword => summaries[index].includes(` ${keyword} `)) ? [index] : [];
    });
  });
  const matched = new Map<number, number>();
  for (let defect = 0; defect < ids.length; defect++) matchDefect(candidates, defect, matched, new Set());
  const matchedIds = [...matched.values()].map(index => ids[index]).sort();
  const truePositives = matched.size;
  const falsePositives = findings.length - truePositives;
  const falseNegatives = ids.length - truePositives;
  return {
    truePositives, falsePositives, falseNegatives, matchedIds,
    precision: findings.length ? truePositives / findings.length : 0,
    recall: ids.length ? truePositives / ids.length : 0,
    f1: findings.length + ids.length ? 2 * truePositives / (findings.length + ids.length) : 0,
    resolved: truePositives > 0 && falsePositives === 0 && falseNegatives === 0,
  };
}

export type VisualSideArtifact = VisualDuelArtifact;
type VisualViewport = {
  viewport: VisualSideArtifact["screenshots"][number]["viewport"];
  width: number;
  height: number;
  screenshot?: Buffer;
  layoutShifts: number;
  consoleErrors: readonly string[];
  domAssertions: readonly { id: string; passed: boolean }[];
};
export type VisualSide = { viewports: readonly VisualViewport[]; requiredDomAssertions: readonly string[]; includeScreenshots?: boolean };
export type VisualGateSummary = {
  passed: boolean;
  desktop: boolean;
  mobile: boolean;
  zeroLayoutShifts: boolean;
  zeroConsoleErrors: boolean;
  domAssertionsPassed: boolean;
};

export function gradeVisualAssertions(side: VisualSide): { summary: VisualGateSummary; artifact: VisualSideArtifact } {
  const screenshots: VisualSideArtifact["screenshots"] = [];
  const screenshotSchema = visualDuelArtifactSchema.shape.screenshots.element;
  const inlined = new Set<VisualViewport["viewport"]>();
  for (const { viewport, width, height, screenshot } of side.viewports) {
    if (!screenshot?.length) continue;
    const canonical = canonicalDuelPng(screenshot, width, height);
    if (!canonical) continue;
    const png = side.includeScreenshots && !inlined.has(viewport) && canonical.length <= JUDGE_PNG_MAX_BYTES ? canonical : undefined;
    const evidence = screenshotSchema.safeParse({
      viewport, width, height, reference: `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
      ...(png ? { pngBase64: png.toString("base64") } : {}),
    });
    if (!evidence.success) continue;
    screenshots.push(evidence.data);
    if (png) inlined.add(viewport);
  }
  const desktop = screenshots.some(screenshot => screenshot.viewport === "desktop");
  const mobile = screenshots.some(screenshot => screenshot.viewport === "mobile");
  const zeroLayoutShifts = side.viewports.length > 0 && side.viewports.every(viewport => viewport.layoutShifts === 0);
  const zeroConsoleErrors = side.viewports.length > 0 && side.viewports.every(viewport => viewport.consoleErrors.length === 0);
  const assertions: VisualSideArtifact["assertions"] = [...new Set(side.requiredDomAssertions)].map((id, index) => ({
    id: `dom-${index + 1}`,
    kind: "dom",
    passed: side.viewports.length > 0 && side.viewports.every(viewport => {
      const matches = viewport.domAssertions.filter(assertion => assertion.id === id);
      return matches.length === 1 && matches[0].passed;
    }),
  }));
  const domAssertionsPassed = assertions.every(assertion => assertion.passed);
  assertions.push({ id: "layout-shifts", kind: "layout", passed: zeroLayoutShifts });
  assertions.push({ id: "console-errors", kind: "console", passed: zeroConsoleErrors });
  return {
    summary: { passed: desktop && mobile && zeroLayoutShifts && zeroConsoleErrors && domAssertionsPassed,
      desktop, mobile, zeroLayoutShifts, zeroConsoleErrors, domAssertionsPassed },
    artifact: { screenshots, assertions },
  };
}

export type PlanGateSummary = PlanDuelResult;
type PlanOwnership = { tasks: readonly Pick<PlanDuelArtifact["tasks"][number], "paths">[] };
type FixedExecutorResult = Pick<PlanGateSummary, "passed" | "reworkRounds">;

export function gradePlanReplay(plan: PlanOwnership, downstreamResult: FixedExecutorResult): PlanGateSummary {
  const haveOwnedPaths = plan.tasks.length > 0 && plan.tasks.every(({ paths }) => paths.length > 0 && paths.every(isOwnedPath));
  const disjointPaths = haveOwnedPaths && plan.tasks.every(({ paths }, index) =>
    !plan.tasks.slice(0, index).some(task =>
      paths.some(path => teamPathAllowed(path, task.paths) || task.paths.some(other => teamPathAllowed(other, [path])))));
  return { passed: downstreamResult.passed && disjointPaths, reworkRounds: downstreamResult.reworkRounds, disjointPaths };
}
