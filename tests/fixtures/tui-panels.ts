import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { swarmReader, teamBriefs } from "../../packages/host/src/tui-bridge.js";
import { runWorkbenchLoop } from "../../packages/tui/src/runtime/runner.js";
import type { DraftStoreAdapter } from "../../packages/tui/src/state/composer.js";
import type { DeepView, DeviceRole, PtyHandoffRequest, SystemSubTab, WorkbenchApi, WorkbenchState, WorkspaceId } from "../../packages/tui/src/state/types.js";
import { makeMockApi, MockTtyInput, MockTtyOutput, waitForCondition } from "./tui-runtime.js";

export const TEAM_A = "11111111-1111-4111-8111-111111111111";
export const TEAM_B = "22222222-2222-4222-8222-222222222222";
export const SESSION = { id: "sess-1", title: "Shell worker", provider: "claude", projectId: "repo-1", status: "running" };

export type Handler = (path: string) => unknown;

export async function openPanels(t: TestContext, options: { view?: DeepView; workspace?: WorkspaceId; get?: Handler; post?: Handler; api?: WorkbenchApi; role?: DeviceRole; rows?: number; cols?: number; project?: string | null; frameIntervalMs?: number; onPtyHandoff?: (request: PtyHandoffRequest) => Promise<void>; onOpenPager?: (document: { title: string; text: string }) => Promise<void>; draftStoreFactory?: (scope: string) => DraftStoreAdapter }) {
  const [stdin, stdout, abort] = [new MockTtyInput(), new MockTtyOutput(options.cols ?? 140, options.rows ?? 44), new AbortController()];
  const mock = makeMockApi({ sessions: [SESSION], onGet: options.get, onPost: options.post });
  let state: WorkbenchState | null = null;
  const run = runWorkbenchLoop({
    api: options.api ?? mock.api, stdin, stdout, role: options.role ?? "owner", activeProjectId: options.project === undefined ? "proj-1" : options.project, teamBriefs,
    readSwarm: swarmReader(options.api ?? mock.api),
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
    ...(options.view ? { initialDeepView: options.view } : {}), initialWorkspace: options.workspace, onPtyHandoff: options.onPtyHandoff, onOpenPager: options.onOpenPager, draftStoreFactory: options.draftStoreFactory,
    probeAppearance: false, installSignalHandlers: false, signal: abort.signal, env: {}, frameIntervalMs: options.frameIntervalMs,
    onStateChange: next => { state = next; },
  });
  t.after(async () => { abort.abort(); await run; });
  await waitForCondition(() => state?.freshness.mutationsAllowed === true);
  const screen = () => stdout.vt.text();
  return {
    ...mock,
    screen,
    send: (text: string) => stdin.send(text),
    state: () => state!,
    reads: (path: string) => mock.requests.filter(request => request.path === path).length,
    shows: (...texts: string[]) => waitForCondition(() => texts.every(text => screen().includes(text)), 5000)
      .catch(() => assert.fail(`The screen does not show ${JSON.stringify(texts)}:\n${screen()}`)),
    confirm: async (command: string) => {
      stdin.send(`${command}\r`);
      await waitForCondition(() => state!.overlays.at(-1)?.kind === "confirm");
      stdin.send("\r");
    },
    system: async (tab: SystemSubTab, key: string) => {
      stdin.send("\x1b[53;5u");
      await waitForCondition(() => state!.activeWorkspace === "system");
      stdin.send(key);
      await waitForCondition(() => state!.system.tab === tab);
    },
  };
}

export const usage = (cost: number, messages: number, input: number) => ({
  cost, messages, tokens: { input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, pricing: { configured: 0, catalog: messages, provider: 0, unknown: 0 },
});

export function team(id: string, title: string, status: string) {
  return {
    id, title: `Run ${title}`, status: "implementing", revision: 3,
    linear: { status: "synced", issue: { id: "issue-1", identifier: "ABC-12", url: "https://linear.app/example/issue/ABC-12" } },
    goal: { record: { version: 1, criteria: [{ id: "c1", statement: "The parser reads every file", check: "npm test" }] } },
    assessment: { result: "partially-met", criteria: [{ id: "c1", state: "met" }] },
    tasks: [{ id: "task-1", title, status, criterionRefs: { objectiveVersion: 1, criteria: ["c1"] } }],
    members: [{ memberId: "member-1", sessionId: "sess-1", role: "project-manager", title: "Lead the run", status: "running", revision: 3 } as Record<string, unknown>],
    checks: [{ revision: 3, round: 1, status: "failed", exitCode: 1, command: { command: "npm", args: ["run", "check"] }, output: "1 test failed" }],
    usage: { total: usage(0, 0, 0), byProfile: {}, byProvider: {}, unmeasuredMembers: 4, partialMembers: 0 },
    events: [{ at: "2026-12-16T00:00:00Z", text: "The coordinator accepted the plan" }],
  };
}

export const entry = (runId: string, seq: number) => ({
  entryId: `entry-${seq}`, seq, scope: "run", runId, revision: 3, at: "2026-12-16T00:00:00Z", kind: "finding",
  author: "member", authority: "claim", paths: [], summary: `Note ${seq}`, bodyBytes: 40, state: "active",
});
