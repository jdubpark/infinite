import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || chromium.executablePath();
const skip = existsSync(executablePath) ? false : "Chromium for Playwright is not installed; run `npx playwright install chromium`";
const harness = fileURLToPath(new URL("./fixtures/mobile-permissions-harness.tsx", import.meta.url));
const standInPath = fileURLToPath(new URL("./fixtures/mobile-permissions-native.tsx", import.meta.url));
const ORIGIN = "http://127.0.0.1";

const standIns: Plugin = {
  name: "mobile-permissions-native",
  setup(builder) {
    builder.onResolve(
      { filter: /^(react-native|expo-router|\.\.\/\.\.\/api\/client|\.\.\/\.\.\/components\/(Button|Glass|Icon)|\.\.\/teams\/parts)$/ },
      () => ({ path: standInPath }),
    );
  },
};

type Decision = {
  id: string;
  at: string;
  workspaceId: string;
  workspaceName: string;
  projectId: string;
  taskId: string;
  assignment: string;
  sessionId: string;
  provider: string;
  evidenceHash: string;
  action: { tool: string; summary: string };
  rules: string[];
  tiers: [];
  verdict: "allow" | "reject" | "owner";
  code?: string;
  raised: boolean;
  durationMs: number;
  deliveries: [];
  marks: [];
  controls: [];
};

const decision = (id: string, summary: string, verdict: Decision["verdict"] = "allow"): Decision => ({
  id,
  at: "2026-11-26T00:00:00.000Z",
  workspaceId: "ws-1",
  workspaceName: "Mobile workspace",
  projectId: "proj-1",
  taskId: "task-1",
  assignment: "assign-1",
  sessionId: "11111111-1111-4111-8111-111111111111",
  provider: "claude",
  evidenceHash: "hash-1",
  action: { tool: "bash", summary },
  rules: [],
  tiers: [],
  verdict,
  code: verdict === "reject" ? "unsafe" : undefined,
  raised: false,
  durationMs: 120,
  deliveries: [],
  marks: [],
  controls: [],
});

type LogReply = { status?: number; body: unknown };
type LogHandler = (url: URL) => Promise<LogReply> | LogReply;

describe("mobile permission log and subtask screens", { skip }, () => {
  let browser: Browser;
  let script: string;

  before(async () => {
    script = (await build({
      entryPoints: [harness],
      bundle: true,
      write: false,
      format: "iife",
      jsx: "automatic",
      logLevel: "silent",
      plugins: [standIns],
      define: { "process.env.NODE_ENV": '"production"' },
    })).outputFiles[0].text;
    browser = await chromium.launch({ executablePath });
  });

  after(() => browser?.close());

  async function open(onLog: LogHandler, onStatus: () => LogReply = () => ({ status: 403, body: { error: "This endpoint is unavailable through remote machine access", code: "remote-endpoint-denied" } })): Promise<Page> {
    const page = await browser.newPage();
    await page.route(`${ORIGIN}/view`, route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
    await page.route(`${ORIGIN}/api/**`, async route => {
      const url = new URL(route.request().url());
      const reply = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
      if (url.pathname === "/api/permissions/candidates") {
        return reply({ candidates: [] });
      }
      if (url.pathname === "/api/permissions/status") {
        const result = onStatus();
        return reply(result.body, result.status ?? 200);
      }
      if (url.pathname === "/api/permissions/log") {
        const result = await onLog(url);
        return reply(result.body, result.status ?? 200);
      }
      return reply({ error: "Not found" }, 404);
    });
    await page.goto(`${ORIGIN}/view`);
    await page.addScriptTag({ content: script });
    return page;
  }

  test("an unpaired subtask link offers Machines once the connection lookup finishes", async () => {
    const route = await build({
      stdin: {
        resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "tsx",
        contents: `import { createRoot } from "react-dom/client";
          import Subtask from "../apps/mobile/src/app/mission/subtask";
          createRoot(document.getElementById("root")!).render(<Subtask />);`,
      },
      bundle: true, write: false, format: "iife", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [{
        name: "subtask-link",
        setup(builder) {
          builder.onResolve({ filter: /^(expo-router|react-native-safe-area-context|\.\/Button|\.\/MachineAccess|.*\/store\/connection|.*\/MissionSubtaskInspector)$/ },
            () => ({ path: "subtask", namespace: "fixture" }));
          builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            resolveDir: fileURLToPath(new URL(".", import.meta.url)),
            contents: `export { View as SafeAreaView, Button, useRouter } from "./fixtures/mobile-permissions-native";
              export const useLocalSearchParams = () => ({ id: "mission", subtask: "build", machine: "unpaired" });
              export const loadConnection = async () => null;
              export const MachineAccess = () => null;
              export const MissionSubtaskInspector = () => null;`,
          }));
        },
      }, standIns],
    });
    const page = await browser.newPage();
    try {
      await page.setContent('<div id="root"></div>');
      await page.addScriptTag({ content: route.outputFiles[0].text });
      await page.getByRole("button", { name: "Machines" }).waitFor({ timeout: 4000 });
      assert.equal(await page.getByRole("progressbar").count(), 0);
      assert.match(await page.locator("body").innerText(), /Pair a machine/);
    } finally {
      await page.close();
    }
  });

  test("surfaces an inline accessible error alert on pagination failure and clears it on retry recovery", async () => {
    let olderAttempts = 0;
    const page = await open(url => {
      const beforeCursor = url.searchParams.get("before");
      if (!beforeCursor) {
        return { body: { entries: [decision("m-11111111", "git status")], next: "cursor-1", rateFlags: [] } };
      }
      olderAttempts += 1;
      if (olderAttempts === 1) {
        return { status: 500, body: { error: "Host timed out" } };
      }
      return { body: { entries: [decision("m-22222222", "git diff")], rateFlags: [] } };
    });

    try {
      await page.getByText("git status").waitFor({ timeout: 4000 });
      const olderButton = page.getByRole("button", { name: "Show older decisions" });
      await olderButton.click();

      const alert = page.getByRole("alert");
      await alert.waitFor({ timeout: 4000 });
      assert.match(await alert.innerText(), /Could not load older decisions: Host timed out/);
      assert.equal(await olderButton.isEnabled(), true);

      await olderButton.click();
      await page.getByText("git diff").waitFor({ timeout: 4000 });
      assert.equal(await alert.count(), 0);
      assert.equal(await olderButton.count(), 0);
      assert.equal(olderAttempts, 2);
    } finally {
      await page.close();
    }
  });

  test("clears pagination errors on filter switch and guards against stale filter/epoch races", async () => {
    const held: { reject: () => void }[] = [];
    let holdAllOlder = false;
    let failAllOlderImmediately = true;

    const page = await open(async url => {
      const rejected = url.searchParams.get("rejected") === "1";
      const beforeCursor = url.searchParams.get("before");
      if (rejected) {
        if (!beforeCursor) {
          return { body: { entries: [decision("mr-11111111", "blocked deploy", "reject")], next: "cursor-r1", rateFlags: [] } };
        }
        return { body: { entries: [decision("mr-22222222", "older blocked deploy", "reject")], rateFlags: [] } };
      }
      if (!beforeCursor) {
        return { body: { entries: [decision("ma-11111111", "latest mobile check")], next: "cursor-a1", rateFlags: [] } };
      }
      if (failAllOlderImmediately) {
        return { status: 503, body: { error: "Network unreachable" } };
      }
      if (holdAllOlder) {
        return await new Promise<LogReply>(resolve => {
          held.push({ reject: () => resolve({ status: 500, body: { error: "Stale mobile error" } }) });
        });
      }
      return { body: { entries: [decision("ma-22222222", "older mobile check")], rateFlags: [] } };
    });

    try {
      await page.getByText("latest mobile check").waitFor({ timeout: 4000 });
      const olderButton = page.getByRole("button", { name: "Show older decisions" });
      await olderButton.click();
      await page.getByRole("alert").waitFor({ timeout: 4000 });

      await page.getByRole("button", { name: "Rejected", exact: true }).click();
      await page.getByText("blocked deploy").waitFor({ timeout: 4000 });
      assert.equal(await page.getByRole("alert").count(), 0);

      failAllOlderImmediately = false;
      holdAllOlder = true;
      await page.getByRole("button", { name: "All", exact: true }).click();
      await page.getByText("latest mobile check").waitFor({ timeout: 4000 });
      await olderButton.click();
      for (let waited = 0; held.length < 1 && waited < 2000; waited += 20) {
        await page.waitForTimeout(20);
      }
      assert.equal(held.length, 1);

      await page.getByRole("button", { name: "Rejected", exact: true }).click();
      await page.getByText("blocked deploy").waitFor({ timeout: 4000 });
      assert.equal(await olderButton.isEnabled(), true);
      held[0]!.reject();
      await page.waitForTimeout(100);
      assert.equal(await page.getByRole("alert").count(), 0);

      await page.getByRole("button", { name: "All", exact: true }).click();
      await page.getByText("latest mobile check").waitFor({ timeout: 4000 });
      await olderButton.click();
      for (let waited = 0; held.length < 2 && waited < 2000; waited += 20) {
        await page.waitForTimeout(20);
      }
      assert.equal(held.length, 2);

      await page.getByRole("button", { name: "Rejected", exact: true }).click();
      await page.getByText("blocked deploy").waitFor({ timeout: 4000 });
      await page.getByRole("button", { name: "All", exact: true }).click();
      await page.getByText("latest mobile check").waitFor({ timeout: 4000 });

      held[1]!.reject();
      await page.waitForTimeout(100);
      assert.equal(await page.getByRole("alert").count(), 0);
      assert.equal(await olderButton.isEnabled(), true);
    } finally {
      for (const item of held) item.reject();
      await page.close();
    }
  });

  test("shows a calm note when the host refuses the status route over the relay", async () => {
    const page = await open(() => ({ body: { entries: [decision("s-11111111", "git log")], rateFlags: [] } }));
    try {
      await page.getByText("git log").waitFor({ timeout: 4000 });
      await page.getByText("Permission agent status is unavailable.").waitFor({ timeout: 4000 });
      await page.getByText("Decision rates are not available on this host yet.").waitFor({ timeout: 4000 });
      assert.equal(await page.getByRole("alert").count(), 0);
    } finally {
      await page.close();
    }
  });

  test("reports readiness, saved delegation and pilot progress independently, with a stale status after refresh failure", async () => {
    const workspaces = [{
      workspaceId: "workspace-only-id", name: "Release workspace", state: "partly-delegated", direction: "owner-only-direction",
      projects: [
        { projectId: "project-one-id", name: "Mobile app", state: "covered" },
        { projectId: "project-two-id", name: "Website", state: "opt-out" },
        { projectId: "project-three-id", name: "/home/dev/projects/infinite", state: "not-covered" },
      ],
    }, {
      workspaceId: "workspace-other-id", name: "Research workspace", state: "not-delegated", projects: [],
    }];
    const blocked = {
      agent: "inactive", workspaces, rates: null, rateFlags: [],
      readiness: { ready: false, reasons: [
        "The light profile private-profile-identifier uses claude, which has no tool-less reviewer launch on this host.",
        "Strong profiles come from 1 model family; at least two are needed. Not counted (no tool-less launch or unknown family): private-profile-identifier.",
        "The dedicated Nanocode reviewer sign-in is missing. Sign in with the reviewer worker.",
        "The replay result has 24 labelled cases; at least 100 are needed.",
        "The miss rate's upper bound is 7.0%, above the threshold of 5.0%.",
        "Private failure detail: owner-only-error",
      ] },
      replay: {
        latest: { id: "private-replay-identifier", cases: 24, finishedAt: "2026-12-18T12:00:00.000Z" },
        running: { id: "private-job-identifier", done: 8, total: 100 },
      },
    };
    let reply: LogReply = { body: blocked };
    const page = await open(() => ({ body: { entries: [], rateFlags: [] } }), () => reply);
    try {
      await page.getByText("Host readiness: Blocked · Agent: Inactive").waitFor({ timeout: 4000 });
      await page.getByText("The light reviewer cannot run without tools on this host.").waitFor({ timeout: 4000 });
      await page.getByText("The host needs strong reviewers from at least two supported model families.").waitFor({ timeout: 4000 });
      await page.getByText("The dedicated Nanocode reviewer sign-in is missing. Sign in with the reviewer worker on the host.").waitFor({ timeout: 4000 });
      await page.getByText("The replay has 24 labelled cases. The host requires at least 100.").waitFor({ timeout: 4000 });
      await page.getByText("The replay's miss rate upper bound is 7.0%. The host limit is 5.0%.").waitFor({ timeout: 4000 });
      await page.getByText("The host reported another readiness issue.").waitFor({ timeout: 4000 });
      await page.getByText("Run infinite permissions status on the host for details.").waitFor({ timeout: 4000 });
      await page.getByText("Replay", { exact: true }).waitFor({ timeout: 4000 });
      assert.equal(await page.getByText(/Permission pilot required/).count(), 0);
      await page.getByText("Running · 8 of 100 cases").waitFor({ timeout: 4000 });
      await page.getByText(/Last completed · 24 cases/).waitFor({ timeout: 4000 });
      await page.getByText("Workspaces with delegated projects: 1 of 2").waitFor({ timeout: 4000 });
      await page.getByText("Saved delegation can take effect as soon as the host is ready.").waitFor({ timeout: 4000 });
      await page.getByRole("button", { name: "Workspace delegation" }).click();
      await page.getByRole("heading", { name: "Release workspace · Partly delegated" }).waitFor({ timeout: 4000 });
      await page.getByText("Mobile app · Delegated").waitFor({ timeout: 4000 });
      await page.getByText("Website · Opted out").waitFor({ timeout: 4000 });
      await page.getByText("Project 3 · Not delegated").waitFor({ timeout: 4000 });
      assert.doesNotMatch(await page.locator("body").innerText(), /private-.*-identifier|owner-only-|workspace-only-id|project-one-id|\/home\/dev/);

      reply = { status: 500, body: { error: "owner-only-error" } };
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText("Showing the last received permission status.").waitFor({ timeout: 4000 });
      await page.getByText("Last reported progress · 8 of 100 cases").waitFor({ timeout: 4000 });
      assert.equal(await page.getByText("Running · 8 of 100 cases").count(), 0);
      assert.doesNotMatch(await page.locator("body").innerText(), /owner-only-error/);

      reply = { body: { ...blocked, readiness: { ready: false, reasons: [
        "Run infinite permissions replay --pilot on this host.",
        "The permission pilot requires both Claude and Nanocode reviewers.",
      ] }, replay: { pilot: { cases: 100 }, latest: null, running: null } } };
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText("Permission pilot required · 100 cases").waitFor({ timeout: 4000 });
      await page.getByText("A permission pilot is needed. Review saved delegation on the host, then run infinite permissions replay --pilot.").waitFor({ timeout: 4000 });
      await page.getByText("The permission pilot requires both Claude and Nanocode reviewers.").waitFor({ timeout: 4000 });

      const pilotReplay = { pilot: { cases: 100 }, latest: { ...blocked.replay.latest, cases: 100, pilot: {} }, running: null };
      reply = { body: { ...blocked, savedProjectGrants: 2, readiness: { ready: false, reasons: [
        "The sudo reviewer wrapper or CLI failed verification. Check the reviewer installation.",
        "The host cannot create a reviewer turn directory. Check the reviewer work root.",
        "The Claude sudo reviewer launcher does not match the shipped reviewer wrapper. Install the shipped wrapper and root-owned reviewer CLI under /opt/infinite-reviewer/v1/bin.",
        "Permission pilot failed for Claude requests.",
        "Permission pilot failed for Codex requests.",
        "The permission pilot recorded an improper allow. Private failure detail: owner-only-error",
        "The permission pilot evidence is incomplete.",
      ] }, replay: pilotReplay } };
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText("Latest pilot did not qualify.").waitFor({ timeout: 4000 });
      await page.getByText("The sudo reviewer wrapper or CLI failed verification. Check the reviewer installation on the host.").waitFor({ timeout: 4000 });
      await page.getByText("The host cannot create a reviewer turn directory. Check the reviewer work root on the host.").waitFor({ timeout: 4000 });
      await page.getByText("The Claude sudo reviewer launcher does not match the shipped wrapper. Reinstall the reviewer wrapper and CLI on the host.").waitFor({ timeout: 4000 });
      await page.getByText("Saved project grants: 2 (1 active on listed projects; others may belong to unlisted or regrouped projects).").waitFor({ timeout: 4000 });
      await page.getByText("Permission pilot failed for Claude requests.").waitFor({ timeout: 4000 });
      await page.getByText("Permission pilot failed for Codex requests.").waitFor({ timeout: 4000 });
      await page.getByText("The permission pilot recorded an improper allow.").waitFor({ timeout: 4000 });
      await page.getByText("The permission pilot evidence is incomplete.").waitFor({ timeout: 4000 });
      assert.doesNotMatch(await page.locator("body").innerText(), /owner-only-error/);

      reply = { body: { ...blocked, readiness: { ready: false, reasons: [
        "The latest permission pilot aborted after a reviewer failure (tools-offered). Run infinite permissions replay --pilot.",
      ] }, replay: { pilot: { cases: 100 }, latest: { ...blocked.replay.latest, cases: 12, aborted: "tools-offered" }, running: null } } };
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText(/Last pilot aborted · 12 cases/).waitFor({ timeout: 4000 });
      await page.getByText("Latest pilot aborted after a reviewer failure.").waitFor({ timeout: 4000 });
      await page.getByText("The latest permission pilot aborted after a reviewer failure.").waitFor({ timeout: 4000 });
      assert.equal(await page.getByText(/Last completed/).count(), 0);

      reply = { body: { ...blocked, readiness: { ready: false, reasons: [
        "The dedicated Nanocode reviewer sign-in is missing. Run the reviewer login command.",
      ] }, replay: pilotReplay } };
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText("Latest replay includes pilot evidence; host is not ready.").waitFor({ timeout: 4000 });
      assert.equal(await page.getByText("Latest pilot did not qualify.").count(), 0);

      reply = { body: { ...blocked, readiness: { ready: true, reasons: [] }, replay: pilotReplay } };
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText("Host readiness: Ready · Agent: Inactive").waitFor({ timeout: 4000 });
      await page.getByText("Pilot evidence recorded for the latest replay.").waitFor({ timeout: 4000 });
      await page.getByText(/Teams with their own delegation/).waitFor({ timeout: 4000 });
      assert.equal(await page.getByText(/Permission pilot required/).count(), 0);
      assert.equal(await page.getByText(/Showing the last received permission status/).count(), 0);
      assert.equal(await page.getByText("The host reported another readiness issue.").count(), 0);
      assert.equal(await page.getByText("The permission pilot recorded an improper allow.").count(), 0);
    } finally {
      await page.close();
    }
  });

  test("sends workspace and time filters and shows the host's decision rates and flags", async () => {
    const requests: URL[] = [];
    const rates = (decisions: number) => ({ decisions, byVerdict: { allow: decisions - 1, reject: 1, owner: 0 }, replays: 0, medianDecisionMs: 900 });
    const page = await open(url => {
      requests.push(url);
      const workspace = url.searchParams.get("workspace");
      if (workspace === "ws-2") return { body: { entries: [{ ...decision("w-22222222", "npm publish"), workspaceId: "ws-2", workspaceName: "Release workspace" }], rateFlags: url.searchParams.has("since") ? null : [] } };
      return { body: { entries: [{ ...decision("w-11111111", "git status"), sessionId: "busy-session" }], rateFlags: [] } };
    }, () => ({ body: {
      agent: "active",
      workspaces: [{ workspaceId: "ws-1", name: "Mobile workspace" }, { workspaceId: "ws-2", name: "Release workspace" }],
      rates: { lastHour: rates(24), lastDay: rates(37) },
      rateFlags: [{ workspaceId: "ws-1", sessionId: "busy-session", lastHour: 22, baselineMedian: 4, threshold: 20 }],
    } }));
    try {
      await page.getByText("git status").waitFor({ timeout: 4000 });
      await page.getByText("Host readiness: Unavailable · Agent: Active").waitFor({ timeout: 4000 });
      await page.getByText("This host does not report delegation coverage.").waitFor({ timeout: 4000 });
      await page.getByText("These rates cover the workspace journal. Team coordinator reviews are separate.").waitFor({ timeout: 4000 });
      await page.getByText("23 allowed · 1 rejected · 0 sent to you").waitFor({ timeout: 4000 });
      await page.getByText("36 allowed · 1 rejected · 0 sent to you").waitFor({ timeout: 4000 });
      await page.getByText("busy-session").waitFor({ timeout: 4000 });
      await page.getByRole("button", { name: /git status.*above usual rate/ }).getByText(/above usual rate/).waitFor({ timeout: 4000 });
      await page.getByText("Mobile workspace · 22 decisions in the last hour · flagged above 20").waitFor({ timeout: 4000 });

      await page.getByRole("button", { name: "Workspace: All workspaces" }).click();
      await page.getByRole("dialog", { name: "Workspace" }).getByRole("button", { name: "Release workspace" }).click();
      await page.getByText("npm publish").waitFor({ timeout: 4000 });
      await page.getByText("No session is above its workspace's usual rate.").waitFor({ timeout: 4000 });
      assert.equal(await page.getByText("busy-session").count(), 0);
      assert.equal(await page.getByRole("button", { name: /above usual rate/ }).count(), 0);
      assert.equal(requests.at(-1)?.searchParams.get("workspace"), "ws-2");

      await page.getByRole("button", { name: "Time: Any time" }).click();
      await page.getByRole("dialog", { name: "Time" }).getByRole("button", { name: "Last 24 hours" }).click();
      await page.getByText("The rate check is unavailable.").waitFor({ timeout: 4000 });
      assert.equal(await page.getByRole("button", { name: /above usual rate/ }).count(), 0);
      const last = requests.at(-1)!;
      assert.equal(last.searchParams.get("workspace"), "ws-2");
      const since = Date.parse(last.searchParams.get("since") ?? "");
      assert.ok(Math.abs(Date.now() - 86_400_000 - since) < 60_000);
    } finally {
      await page.close();
    }
  });
});
