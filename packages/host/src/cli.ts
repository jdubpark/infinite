#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  lstatSync,
  statSync,
  unlinkSync,
  openSync,
  closeSync,
} from "node:fs";
import { resolve, join, dirname } from "node:path";
import { describeOpenCodeRead, readOpenCodeVersion } from "./opencode-version.js";
import { reviewerCommand } from "./permission-reviewer.js";
import { homedir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createApp } from "./server.js";
import { mainCheckSetting } from "./main-check-state.js";
import { Notifier } from "./notifier.js";
import { sampleVolumes } from "./desktop.js";
import { expoSender } from "./push.js";
import { DEFAULT_HOOKS, codeModeLevelSchema, configuredClaudeCodeMode, readConfig, hashToken, machineLabelSchema } from "./config.js";
import { ensureHostIdentityKey } from "./remote-host-key.js";
import { writePrivateJsonFile } from "./source-upload-receipt.js";
import { workerCall } from "./ipc.js";
import { Manager } from "./manager.js";
import { parseDeployment } from "./deployment.js";
import { planFleet } from "./fleet.js";
import { CEILING_TARGETS, checkCeiling, nodeCeilingFs, shippedCeilingTemplate, type CeilingProvider } from "./ceilings.js";
import { egressDoctorLine, installHostEgress } from "./egress.js";
import type { Config, Role } from "./types.js";

import { handleClientCommand } from "./client.js";
import { GOAL_HELP } from "./goal-cli.js";
import { handleHostAuditCommand } from "./audit/host-cli.js";
import { handleMachineCommand } from "./machine-cli.js";
import { handleLocalBehaviorCheckCommand } from "./understanding-cli.js";
import { handleNanocodeScoutCommand } from "./nanocode-scout-cli.js";
import { githubProxyDoctorLine } from "./github-grants.js";
import { ptyDoctorLine, ptyStartupWarning } from "./pty-preflight.js";

function claudeSettingsDoctorLine(settingsPath: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(settingsPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      try {
        lstatSync(settingsPath);
      } catch {
        return undefined;
      }
    }
    const safeCode = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : "";
    return `WARNING: ~/.claude/settings.json could not be read${safeCode}; allowedHttpHookUrls could not be verified.`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "WARNING: ~/.claude/settings.json contains invalid JSON; allowedHttpHookUrls could not be verified.";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "WARNING: ~/.claude/settings.json does not contain a JSON object; allowedHttpHookUrls could not be verified.";
  }
  if ((parsed as Record<string, unknown>).allowedHttpHookUrls) {
    return "WARNING: ~/.claude/settings.json defines allowedHttpHookUrls; add http://127.0.0.1:*/hook/claude or Infinite's Claude hooks will not run.";
  }
  return undefined;
}

const codeModeUsage = `infinite code-mode [claude <${codeModeLevelSchema.options.join("|")}>] --config FILE`;
const argv = process.argv.slice(2);
const hostCommand = argv[0] === "--config" ? argv[2] : argv[0]?.startsWith("--config=") ? argv[1] : argv[0];
if (hostCommand === "code-mode" ||
    (!await handleHostAuditCommand(argv) && !await handleLocalBehaviorCheckCommand(argv) && !await handleNanocodeScoutCommand(argv) && !await handleMachineCommand(argv) && !await handleClientCommand(argv))) {
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    "state-dir": { type: "string" },
    "key-file": { type: "string" },
    "run-dir": { type: "string" },
    origin: { type: "string" },
    project: { type: "string" },
    port: { type: "string" },
    provider: { type: "string" },
    title: { type: "string" },
    prompt: { type: "string" },
    "deployment-mode": { type: "string" },
    "tenant-id": { type: "string" },
    local: { type: "boolean" },
    name: { type: "string" },
    cmux: { type: "boolean" },
    remote: { type: "boolean" },
  },
});
const command = positionals[0] ?? "help";
const dev = command === "dev";
const configFile = resolve(
  values.config ??
    process.env.INFINITE_CONFIG ??
    (dev
      ? ".local/config.json"
      : join(homedir(), ".config/infinite/config.json")),
);

function initialize() {
  const label = machineLabelSchema.parse(values.name ?? (dev || values.local ? "Local machine" : "Cloud host"));
  const deployment = parseDeployment({
    mode: values["deployment-mode"] ?? "single-tenant",
    ...(values["tenant-id"] ? { tenantId: values["tenant-id"] } : {}),
  });
  const rehearsalOnly = deployment.mode === "tenant-development";
  if (existsSync(configFile))
    throw new Error(`Configuration already exists: ${configFile}`);
  const base = dirname(configFile);
  const keyFile = resolve(
    values["key-file"] ?? join(base, "secrets/vault.key"),
  );
  const stateDir = resolve(
    values["state-dir"] ??
      (dev ? ".local/data" : join(homedir(), ".local/share/infinite")),
  );
  const runDir = resolve(
    values["run-dir"] ??
      join(
        "/tmp",
        `inf-${process.getuid?.() ?? "user"}-${dev ? "dev" : "host"}`,
      ),
  );
  for (const dir of [base, dirname(keyFile), stateDir, runDir])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: "wx" });
  const devices = Object.fromEntries(
    (["owner", "controller", "viewer"] as Role[]).map((role) => [
      role,
      randomBytes(32).toString("base64url"),
    ]),
  );
  writeFileSync(join(base, "devices.json"), JSON.stringify(devices, null, 2), {
    mode: 0o600,
    flag: "wx",
  });
  const port = Number(values.port ?? 4780);
  const demoFile = fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "./demo.ts" : "./demo.js",
      import.meta.url,
    ),
  );
  const config: Config = {
    machine: { id: randomUUID(), label },
    ...(values.cmux ? { cmux: { enabled: true } } : {}),
    ...(values.remote ? { remote: { enabled: true } } : {}),
    deployment,
    port,
    origin: values.origin ?? `http://127.0.0.1:${port}`,
    stateDir,
    runDir,
    keyFile,
    environment: dev || values.local ? "local" : "cloud",
    enableDemo: dev || rehearsalOnly,
    maxSessions: 24,
    tokens: Object.entries(devices).map(([role, token]) => ({
      id: randomUUID(),
      label: role,
      role: role as Role,
      hash: hashToken(token),
    })),
    projects: [
      {
        id: "workspace",
        name: dev ? "Continuity rehearsal" : "Workspace",
        path: resolve(
          values.project ?? (dev ? ".local/workspace" : process.cwd()),
        ),
      },
    ],
    agents: {
      ...(!rehearsalOnly
        ? {
            claude: { command: "claude", args: [] },
            codex: { command: "codex", args: [] },
            grok: { command: "grok", args: [] },
            opencode: { command: "opencode", args: [] },
            antigravity: { command: "agy", args: [] },
          }
        : {}),
      ...(dev || rehearsalOnly
        ? {
            demo: {
              command: process.execPath,
              args: demoFile.endsWith(".ts")
                ? ["--import", import.meta.resolve("tsx"), demoFile]
                : [demoFile],
            },
          }
        : {}),
    },
  };
  mkdirSync(config.projects[0].path, { recursive: true, mode: 0o700 });
  writeFileSync(configFile, JSON.stringify(config, null, 2), {
    mode: 0o600,
    flag: "wx",
  });
  if (config.remote?.enabled) ensureHostIdentityKey(config);
  console.log(
    `Configuration: ${configFile}\nDevice keys: ${join(base, "devices.json")} (private file)\nKeep the vault key separate from state backups.`,
  );
}

async function attach(manager: Manager, sessionId: string) {
  if (!/^[a-f0-9-]{36}$/.test(sessionId))
    throw new Error("Provide a session UUID");
  const session = manager.meta(sessionId).session;
  console.error(
    `Attaching to ${session.title}. Ctrl+] detaches; Ctrl+C interrupts the agent.`,
  );
  let cursor = 0,
    busy = false;
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      let page;
      do {
        page = manager.events(sessionId, cursor, 200);
        for (const event of page.events)
          if (event.type === "output")
            process.stdout.write(String(event.data.text));
        cursor = page.cursor;
      } while (page.more);
    } finally {
      busy = false;
    }
  };
  await poll();
  const timer = setInterval(() => {
    void poll().catch(() => cleanup());
  }, 200);
  const cleanup = () => {
    clearInterval(timer);
    process.stdin.setRawMode?.(false);
    process.stdin.pause();
    process.exit(0);
  };
  const MAX_INPUT_BYTES = 65536;
  const queued: Buffer[] = [];
  let queuedBytes = 0;
  let draining = false;
  let inputFailed = false;
  const drain = async () => {
    if (draining || inputFailed) return;
    draining = true;
    try {
      while (queued.length > 0 && !inputFailed) {
        const chunk = queued[0]!;
        await workerCall(manager.socketTarget, sessionId, {
          op: "raw",
          text: chunk.toString("utf8"),
          requestId: randomUUID(),
        });
        queued.shift();
        queuedBytes -= chunk.length;
      }
    } catch {
      inputFailed = true;
      queued.length = 0;
      queuedBytes = 0;
      console.error(
        "\r\nInput was not confirmed. Check the session before retrying.",
      );
    } finally {
      draining = false;
      if (queued.length > 0 && !inputFailed) void drain();
    }
  };
  process.stdin.setRawMode?.(true);
  process.stdin.setEncoding("utf8");
  process.stdin.resume();
  process.stdin.on("data", (data: string) => {
    if (data.includes("\x1d")) return cleanup();
    if (inputFailed) return;
    const pieces: Buffer[] = [];
    let totalBytes = 0;
    for (let offset = 0; offset < data.length; offset += 8192) {
      const piece = Buffer.from(data.slice(offset, offset + 8192), "utf8");
      pieces.push(piece);
      totalBytes += piece.length;
    }
    if (queuedBytes + totalBytes > MAX_INPUT_BYTES) {
      inputFailed = true;
      queued.length = 0;
      queuedBytes = 0;
      console.error(
        "\r\nInput buffer limit reached. Check the session before retrying.",
      );
      return;
    }
    queued.push(...pieces);
    queuedBytes += totalBytes;
    void drain();
  });
  process.on("SIGTERM", cleanup);
}

if (command === "help")
  console.log(`Infinite — persistent agent sessions

infinite pair https://HOST --token-file FILE  Pair this laptop
infinite claude|codex|grok|opencode|antigravity [FLAGS]    Launch the native CLI on the cloud
infinite --project ID --title "Task" codex [FLAGS]
infinite list [--json]                      List cloud sessions
infinite resume [SESSION_ID]                Reattach to a live process
infinite monitor [SESSION_ID]               Watch; Enter enables interaction
infinite repo init [DIRECTORY]              Enroll a repository or set parent-folder Linear defaults
infinite repo init [--permissions coordinator|off] [--permission-scope TEXT] [--permission-limit N]
                                          First enrollment delegates to coordinator by default
infinite repo init --permissions off        Disable delegation for future runs
infinite repo init [--routing off|shadow|auto] [--routing-value cost|balanced|quality|USD] [--routing-contributor allow|deny] [--routing-points start[,escalation][,scout]]
infinite repo init [--search off|measure|live] [--search-start after-fail|together] [--search-share N] [--optimization-relay off|shadow|auto]
infinite team revoke-permissions TEAM_ID    Revoke delegation for an active run
infinite team revoke-routing TEAM_ID    Stop host routing for the run's new tasks
infinite permissions status [--json]        Show workspace permission delegation
infinite permissions delegate (--workspace W | --all) [--direction TEXT | --clear-direction] [--request-id UUID]
infinite permissions revoke --workspace W [--request-id UUID]
infinite permissions reopen DECISION_ID [--request-id UUID]
infinite permissions unlock ASSIGNMENT [--request-id UUID]
infinite permissions log [--rejected] [--raised] [--workspace W] [--since T] [--limit N] [--before CURSOR] [--json]
infinite permissions mark DECISION_ID --wrong --note TEXT [--request-id UUID]
infinite permissions replay (--pilot | --set FILE) [--json] [--request-id UUID]
                                          Measure the permission agent on a labelled set
infinite projects [--json]                 List projects and suggested groups
infinite understand [--workspace ID] [--json] Read workspace Understanding
infinite understand catalog|components|component ID|policy|refresh --workspace ID
infinite understand create COLLECTION|update COLLECTION ID|archive COLLECTION ID --workspace ID
  Mutations require --revision N --request-id UUID; create/update/policy also require --file JSON
infinite understand behaviors|behavior ID|behavior-suite ID --workspace ID [--json]
infinite understand behavior-save --workspace ID --revision N --request-id UUID --file DEFINITION.json
infinite understand behavior-run ID --workspace ID --revision N --request-id UUID
infinite understand check --file DEFINITION.json [--json]  Check locally without host configuration
infinite projects group NAME REPO_ID...    Create a multi-repository project
infinite projects rename|hide|show ID       Rename or hide a project
infinite projects primary ID CHECKOUT_ID   Choose the checkout a project works in
infinite start [--project ID] [--minutes N] "task"  Start a mission
infinite mission status|watch|answer|steer|pause|resume|cancel|extend ...
infinite mission progress ID [--after CURSOR] [--json]  Read child assignments and check receipts
infinite board [--project ID]              Watch the owner board
infinite swarm [TEAM_ID] [--json]          Watch every agent, or one team's board
infinite team start [OBJECTIVE] [--prd FILE] Start a team in the bound project
infinite team status [ID] [--logs]          Show teams, or one team's Brief
infinite team watch ID [--logs | --board]   Follow the summary, board, or logs; b board, l logs, s summary
infinite team steer ID TEXT                 Steer an active team
infinite team answer ID QUESTION_ID TEXT    Answer a pending question
infinite routine create --file FILE [--request-id UUID] [--json]
infinite routine list [--json] | status ID [--json]
infinite routine pause|resume|cancel ID --revision N [--request-id UUID] [--json]
infinite routing status PROJECT [--json]
infinite routing explain RUN_ID TASK_ID [--json]
infinite routing pause-explore PROJECT
infinite routing resume-explore PROJECT
infinite search status PROJECT [--json]
infinite search pause PROJECT
infinite search resume PROJECT
${GOAL_HELP}
infinite signal add --project ID TEXT [--request-id UUID] [--json]
infinite signal list --project ID [--after SEQ] [--json]
infinite egress [--project ID] [--json]    Hosts agents reached through the egress proxy
infinite usage repairs [--project ID] [--days N] [--json]  Repair loop latency and recovery metrics
infinite usage interrupted [--project ID] [--days N] [--json]  Interrupted-task build trigger gauge (INF-325)

Ctrl+] detaches. Ctrl+G returns to monitor mode. Flags after a provider
name belong to that provider and use cloud paths.

npm run dev                          Start a private local rehearsal
infinite init --origin https://HOST   Create host configuration and device keys
infinite init --local --remote --cmux --name Laptop --project PROJECT_DIRECTORY
infinite machine-info --config FILE  Show this machine's identity and projects
infinite project-add ID DIRECTORY --name NAME --config FILE
infinite device-keygen --out FILE
infinite device-add --role owner --name Phone --public-key-file FILE --config FILE
infinite device-add --enroll --role controller --name Phone --config FILE
infinite device-add --role owner --name Phone --token-file FILE --config FILE
infinite device-list --config FILE
infinite device-scrub-v1 --config FILE
infinite device-revoke DEVICE_ID --config FILE
infinite install-service --config FILE       Start host at login (macOS/Linux)
infinite uninstall-service --config FILE
infinite relay-init --config FILE --port 4790 [--proxy-socket PATH [--client-address-header cf-connecting-ip]]
infinite relay-add --machine UUID --token-file KEY_FILE --config FILE
infinite relay-serve --config FILE
infinite connect-relay https://RELAY --token-file KEY_FILE --config FILE
infinite init --deployment-mode single-tenant --origin https://HOST
infinite serve --config FILE          Start the API; workers survive API exit
infinite doctor --config FILE         Check configured CLI binaries
${codeModeUsage}
infinite list --config FILE           List sessions on this host
infinite attach SESSION_ID --config FILE
infinite plan-fleet FILE               Print a secret-free development VM plan
infinite init --deployment-mode tenant-development --tenant-id UUID --origin https://HOST

Use SSH from a cmux terminal: ssh -t HOST 'infinite attach SESSION_ID'
Pair a phone as owner to create/end sessions, controller to steer, or viewer to watch.`);
else if (command === "plan-fleet") {
  if (!positionals[1]) throw new Error("Provide a fleet JSON file");
  console.log(
    JSON.stringify(
      planFleet(JSON.parse(readFileSync(positionals[1], "utf8"))),
      null,
      2,
    ),
  );
} else if (command === "init") {
  if (!values.local && !values.origin?.startsWith("https://"))
    throw new Error("init requires --origin https://your-host.tailnet.ts.net");
  initialize();
} else if (command === "code-mode") {
  const [, provider, level] = positionals;
  const inspect = positionals.length === 1;
  if (Object.keys(values).some(key => key !== "config") ||
      (!inspect && (positionals.length !== 3 || provider !== "claude" || !codeModeLevelSchema.safeParse(level).success)))
    throw new Error(`Usage: ${codeModeUsage}`);
  const parsed = JSON.parse(readFileSync(configFile, "utf8"));
  if (!inspect) parsed.codeMode = { claude: level };
  const configured = configuredClaudeCodeMode(parsed);
  if (inspect) console.log(`claude: ${configured}`);
  else {
    writePrivateJsonFile(configFile, parsed);
    console.log(`Set codeMode.claude to ${level} in ${configFile}. Restart the host to apply.`);
  }
} else if (command === "new") {
  throw new Error("Host-local session creation is retired. Pair an owner laptop with `infinite pair https://HOST --token-file FILE`, then launch with `infinite --project ID --title \"Task\" codex`.");
} else {
  if (dev && !existsSync(configFile)) initialize();
  const { config, key, providerRegistry: registry } = readConfig(configFile);
  installHostEgress(config);
  if (command === "serve" || dev) {
    mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
    const lock = join(config.runDir, "server.lock");
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, "utf8"));
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      if (alive) throw new Error("Another host API owns this run directory");
      unlinkSync(lock);
    }
    const fd = openSync(lock, "wx", 0o600);
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    const unlock = () => { try { unlinkSync(lock); } catch {} };
    let host: ReturnType<typeof createApp>;
    try { host = createApp(config, key, { configFile, providers: registry }); }
    catch (error) { unlock(); throw error; }
    const { sessions, teams, goals, pushStore, server, mcpServer, closeConnections, fuse, permissions, mainCheck } = host;
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= (async () => {
      try {
        const closing = closeConnections();
        closing.catch(() => {});
        await new Promise<void>(resolve => server.close(() => resolve()));
        await closing;
      } finally {
        unlock();
      }
    })();
    const bind = (listener: typeof server, port: number) => new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => { listener.off("listening", ready); reject(error); };
      const ready = () => { listener.off("error", failed); resolve(); };
      listener.once("error", failed);
      listener.once("listening", ready);
      listener.listen(port, "127.0.0.1");
    });
    try {
      if (mcpServer) await bind(mcpServer, config.mcp!.port);
      await bind(server, config.port);
    } catch (error) {
      try { await stop(); } catch (stopError) { console.error(stopError); }
      throw error;
    }
    console.log(`Infinite: ${config.origin}\nExecution host: ${config.environment}\nClosing this API does not stop agent workers.`);
    const ptyWarning = ptyStartupWarning();
    if (ptyWarning) console.warn(ptyWarning);
    if (config.push?.enabled) {
      const accessToken = config.push.accessTokenFile
        ? readFileSync(config.push.accessTokenFile, "utf8").trim()
        : undefined;
      new Notifier(
        sessions,
        pushStore,
        expoSender({ endpoint: config.push.endpoint, accessToken }),
        {
          detail: config.push.detail,
          events: config.push.events,
          intervalMs: 2000,
          machineId: config.machine?.id,
          ...(config.push.quietAutonomous ?? true ? { quietAutonomous: true } : {}),
        },
        teams,
        goals,
        {
          sample: async () => (await sampleVolumes(config)).flatMap(volume =>
            volume.fullness === null || volume.availableBytes === null || volume.availableInodes === null || volume.fullnessBy === null
              ? []
              : [{ label: volume.label, path: volume.path, fullness: volume.fullness, availableBytes: volume.availableBytes, availableInodes: volume.availableInodes, fullnessBy: volume.fullnessBy }]),
        },
        fuse,
        permissions,
        mainCheck,
        host.sprites?.feed,
      ).start();
      console.log(`Push notifications: enabled (${config.push.detail} bodies)`);
      if (!config.push.events.includes("autonomy-interrupt")) console.warn("Push is on, but push.events has no autonomy-interrupt: an open spend fuse will send no notification.");
      if (!config.push.events.includes("main-check") && config.projects.some(project => mainCheckSetting(project.team) !== undefined)) console.warn("Push is on and a project sets team.mainCheck, but push.events has no main-check: a change of main's health will send no notification.");
    }
    const failed = (error: Error) => { void stop().catch(stopError => console.error(stopError)).then(() => { throw error; }); };
    server.on("error", failed);
    mcpServer?.on("error", failed);
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => {
        void stop().then(
          () => process.exit(0),
          error => { console.error(error); process.exit(1); },
        );
      });
  } else {
    const manager = new Manager(config, key);
    if (command === "list")
      for (const session of await manager.list())
        console.log(
          `${session.id}  ${session.provider.padEnd(8)}  ${session.status.padEnd(12)}  ${session.title}`,
        );
    else if (command === "attach") await attach(manager, positionals[1]);
    else if (command === "doctor") {
      for (const [provider, profile] of Object.entries(config.agents)) {
        if (provider === "demo" || !profile) continue;
        const hooks =
          provider === "claude" || provider === "codex"
            ? ` · hooks ${(config.attention?.hooks ?? DEFAULT_HOOKS)[provider] ? "enabled" : "disabled"}`
            : "";
        const codeMode = provider === "claude" ? ` · Code Mode ${config.codeMode?.claude ?? "off"}` : "";
        try {
          console.log(
            `${provider}: ${execFileSync(profile.command, [...profile.args, "--version"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).trim()}${hooks}${codeMode}`,
          );
        } catch {
          console.log(
            `${provider}: unavailable; install and authenticate on this host${hooks}${codeMode}`,
          );
        }
        if (provider === "opencode") console.log(`opencode launch: ${describeOpenCodeRead(await readOpenCodeVersion(reviewerCommand("opencode", profile)))}`);
      }
      for (const provider of ["claude", "codex"] as const satisfies readonly CeilingProvider[]) {
        const profile = config.agents[provider];
        if (!profile) continue;
        for (const line of checkCeiling({
          provider,
          systemPath: CEILING_TARGETS[provider].systemPath,
          templatePath: shippedCeilingTemplate(provider),
          launchArgs: [...profile.args, ...(profile.appServerArgs ?? [])],
          fs: nodeCeilingFs,
        })) {
          console.log(
            line.status === "ok"
              ? `ceiling ${line.provider} ${line.check}: ok (${line.detail})`
              : `Warning: ceiling ${line.provider} ${line.check}: ${line.status} (${line.detail})`,
          );
        }
      }
      const relay = join(dirname(fileURLToPath(import.meta.url)), "hook-relay.js");
      console.log(
        `Hook relay: ${existsSync(relay) ? relay : "MISSING (run npm run build)"}`,
      );
      const ptyHelper = ptyDoctorLine();
      if (ptyHelper) console.log(ptyHelper);
      const userSettingsWarning = claudeSettingsDoctorLine(join(homedir(), ".claude", "settings.json"));
      if (userSettingsWarning) console.log(userSettingsWarning);
      if (config.push?.enabled) {
        let mode = "missing";
        if (config.push.accessTokenFile) {
          try {
            mode = (statSync(config.push.accessTokenFile).mode & 0o777).toString(8);
          } catch {}
        }
        console.log(
          `Push: enabled · ${config.push.detail} bodies · token file ${config.push.accessTokenFile ?? "none"} (mode ${mode})`,
        );
      } else console.log("Push: disabled");
      if (config.autonomy?.boundary?.egress) console.log(await egressDoctorLine(config.autonomy.boundary.egress));
      const githubProxy = await githubProxyDoctorLine(config);
      if (githubProxy) console.log(githubProxy);
      if ((config.attention?.hooks ?? DEFAULT_HOOKS).codex)
        console.log(
          "Warning: Codex hooks are on. They run with --dangerously-bypass-hook-trust, which also lets hooks defined in a session's working directory run without review. Use them only with repositories you trust.",
        );
    } else throw new Error(`Unknown command: ${command}`);
  }
}

}
