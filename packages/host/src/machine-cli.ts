import { parseArgs } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { hashToken, readConfig } from "./config.js";
import { SealedDeviceAuditLog } from "./device-audit.js";
import { HostDeviceRegistry } from "./device-registry.js";
import {
  runDeviceAddPublicKey,
  runDeviceEnrollInteractive,
  runDeviceKeygen,
  runDeviceList,
  runDeviceScrubV1,
} from "./machine-enrollment-cli.js";
import { createRelayServer } from "./relay.js";
import { defaultHostKeyFile, ensureHostIdentityKey, readHostIdentityKey } from "./remote-host-key.js";

const commands = new Set([
  "machine-info", "host-key-init", "project-add", "device-add", "device-revoke", "device-keygen", "device-list", "device-scrub-v1",
  "connect-relay", "relay-init", "relay-add", "relay-serve", "install-service", "uninstall-service",
]);
function writePrivate(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}
const relaySchema = z.object({
  port: z.number().int().min(1).max(65535),
  registrations: z.array(z.object({ machineId: z.uuid(), tokenHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(256),
  proxy: z.object({ socket: z.string().refine(isAbsolute), addressHeader: z.string().regex(/^[a-z0-9-]{1,64}$/) }).strict().optional(),
}).strict();
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const systemd = (value: string) => '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("\n", "\\n") + '"';

export async function handleMachineCommand(argv: string[]) {
  if (!commands.has(argv[0])) return false;
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    config: { type: "string" }, name: { type: "string" }, role: { type: "string" },
    "token-file": { type: "string" }, "public-key-file": { type: "string" }, out: { type: "string" }, "public-out": { type: "string" },
    enroll: { type: "boolean" }, "public-origin": { type: "string" },
    machine: { type: "string" }, port: { type: "string" },
    "proxy-socket": { type: "string" }, "client-address-header": { type: "string" },
  } });
  const command = positionals[0];
  if (command === "device-keygen") {
    if (!values.out) throw new Error("Supply --out FILE for the new device Ed25519 keypair");
    runDeviceKeygen(values.out, values["public-out"]);
    return true;
  }
  const file = resolve(values.config ?? process.env.INFINITE_CONFIG ?? join(homedir(), ".config/infinite", command.startsWith("relay-") ? "relay.json" : "config.json"));
  if (command === "relay-init") {
    if (existsSync(file)) throw new Error("Relay configuration already exists");
    if (values["client-address-header"] && !values["proxy-socket"]) throw new Error("--client-address-header requires --proxy-socket");
    const proxy = values["proxy-socket"] ? { socket: resolve(values["proxy-socket"]), addressHeader: (values["client-address-header"] ?? "cf-connecting-ip").toLowerCase() } : undefined;
    writePrivate(file, relaySchema.parse({ port: Number(values.port ?? 4790), registrations: [], ...(proxy ? { proxy } : {}) }));
    console.log("Created private relay configuration. Register machines before exposing its HTTPS endpoint.");
    return true;
  }
  if (command.startsWith("relay-")) {
    if (statSync(file).mode & 0o077) throw new Error("Relay configuration must be private (mode 600)");
    const config = relaySchema.parse(JSON.parse(readFileSync(file, "utf8")));
    if (command === "relay-add") {
      const machineId = z.uuid().parse(values.machine);
      if (!values["token-file"]) throw new Error("Supply --token-file for the private registration key");
      if (config.registrations.some(r => r.machineId === machineId)) throw new Error("Machine is already registered");
      const tokenFile = resolve(values["token-file"]);
      if (existsSync(tokenFile)) throw new Error("Registration key output already exists");
      const token = randomBytes(32).toString("base64url");
      const next = relaySchema.parse({ ...config, registrations: [...config.registrations, { machineId, tokenHash: hashToken(token) }] });
      mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
      writeFileSync(tokenFile, token + "\n", { mode: 0o600, flag: "wx" });
      writePrivate(file, next);
      console.log("Registered machine. Transfer the private key to that machine, then restart the relay.");
    } else {
      const relay = createRelayServer({ registrations: config.registrations, ...(config.proxy ? { proxy: { addressHeader: config.proxy.addressHeader } } : {}) });
      relay.server.listen(config.port, "127.0.0.1", () => console.log(`Infinite relay listening on loopback port ${config.port}.${config.proxy ? "" : " Publish it through an HTTPS tunnel or reverse proxy."}`));
      if (relay.proxy && config.proxy) {
        const socket = config.proxy.socket;
        if (existsSync(socket)) { if (!lstatSync(socket).isSocket()) throw new Error("Relay proxy socket path is not a socket"); unlinkSync(socket); }
        relay.proxy.listen(socket, () => { chmodSync(socket, 0o600); console.log(`Clients connect only through the proxy socket ${socket}.`); });
      }
      for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
        relay.close(); relay.server.close(() => process.exit(0));
      });
    }
    return true;
  }
  const { config, key } = readConfig(file, {
    generateHostKey: command === "connect-relay",
    allowMissingHostKey: command === "host-key-init",
  });
  if (command === "host-key-init") {
    const keyPath = config.remote?.hostKeyFile ?? defaultHostKeyFile(config);
    if (existsSync(keyPath)) throw new Error("Remote host identity key already exists; refusing to overwrite");
    const hostKey = ensureHostIdentityKey(config);
    console.log(JSON.stringify({
      machineId: hostKey.machineId,
      hostPublicKey: hostKey.publicKey,
      hostKeyFile: keyPath,
    }, null, 2));
    return true;
  }
  if (command === "machine-info") {
    const hostKey = config.remote?.enabled ? readHostIdentityKey(config) : undefined;
    const remoteProtocols = !config.remote?.enabled
      ? []
      : config.remote.minProtocolVersion === 2 || config.remote.allowLegacyV1 === false
        ? [2]
        : [1, 2];
    console.log(JSON.stringify({
      ...config.machine,
      environment: config.environment,
      projects: config.projects.map(({ id, name }) => ({ id, name })),
      cmux: Boolean(config.cmux?.enabled),
      remote: Boolean(config.remote?.enabled),
      ...(hostKey ? { hostPublicKey: hostKey.publicKey } : {}),
      ...(config.remote?.enabled ? { remoteProtocols } : {}),
      relay: config.remote?.relay?.url,
    }, null, 2));
  } else if (command === "project-add") {
    const id = z.string().regex(/^[a-z0-9-]{1,80}$/).parse(positionals[1]);
    if (!positionals[2]) throw new Error("Supply a project id and directory");
    if (config.projects.some(p => p.id === id)) throw new Error("Project id already exists");
    const path = realpathSync(resolve(positionals[2]));
    if (!statSync(path).isDirectory() || path === homedir() || path === resolve("/")) throw new Error("Select a project directory, not the entire home or filesystem");
    config.projects.push({ id, name: z.string().trim().min(1).max(100).parse(values.name ?? id), path });
    writePrivate(file, config);
    console.log("Project added. Restart the host API to apply it; running workers stay alive.");
  } else if (command === "device-list") {
    runDeviceList(config, key);
  } else if (command === "device-scrub-v1") {
    runDeviceScrubV1(config, key, next => writePrivate(file, next));
  } else if (command === "device-add") {
    const role = z.enum(["owner", "controller", "viewer"]).parse(values.role ?? "controller");
    const label = z.string().trim().min(1).max(80).parse(values.name ?? "Paired device");
    if (values.enroll) {
      await runDeviceEnrollInteractive({
        config,
        key,
        role,
        label,
        ...(values["public-origin"] ? { publicOrigin: values["public-origin"] } : {}),
      });
    } else if (values["public-key-file"]) {
      runDeviceAddPublicKey({ config, key, role, label, publicKeyFile: values["public-key-file"] });
    } else {
      if (!values["token-file"]) throw new Error("Supply --public-key-file FILE, --enroll, or legacy --token-file FILE");
      const tokenFile = resolve(values["token-file"]);
      if (existsSync(tokenFile)) throw new Error("Device key output already exists");
      const token = randomBytes(32).toString("base64url");
      const id = randomUUID();
      mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
      writeFileSync(tokenFile, token + "\n", { mode: 0o600, flag: "wx" });
      config.tokens.push({ id, label, role, hash: hashToken(token) });
      writePrivate(file, config);
      console.log(`Added device ${id} (${role}). Restart the host API before pairing with its private key file.`);
    }
  } else if (command === "device-revoke") {
    const targetId = positionals[1];
    if (!targetId) throw new Error("Supply the device id to revoke");
    const audit = new SealedDeviceAuditLog(config, key);
    const registry = new HostDeviceRegistry(config, key, { audit: event => audit.append(event) });
    registry.revokeDevice(targetId, "host-cli", "host-cli");
    const inTokens = config.tokens.some(t => t.id === targetId);
    const inDevices = (config.devices ?? []).some(d => d.id === targetId);
    if (inTokens || inDevices) {
      config.tokens = config.tokens.filter(t => t.id !== targetId);
      if (config.devices) config.devices = config.devices.filter(d => d.id !== targetId);
      const remainingOwners = config.tokens.filter(t => t.role === "owner").length
        + (config.devices ?? []).filter(d => d.role === "owner").length;
      if (remainingOwners < 1) {
        const promoted = [...(config.devices ?? [])];
        for (const owner of registry.listActive().filter(device => device.role === "owner" && device.publicKey)) {
          if (!promoted.some(device => device.id === owner.id)) {
            promoted.push({
              id: owner.id,
              label: owner.label,
              role: "owner",
              publicKey: owner.publicKey!,
              minProtocolVersion: 2,
              createdAt: owner.createdAt ?? new Date().toISOString(),
              enrolledVia: owner.enrolledVia ?? "cli",
            });
          }
        }
        config.devices = promoted;
      }
      writePrivate(file, config);
    }
    console.log("Device revoked in host registry. Active remote connections disconnect within 1 second.");
  } else if (command === "connect-relay") {
    if (!positionals[1] || !values["token-file"]) throw new Error("Supply the relay HTTPS origin and --token-file");
    const tokenFile = realpathSync(resolve(values["token-file"]));
    const next = {
      ...config,
      remote: {
        ...config.remote,
        enabled: true,
        relay: {
          url: positionals[1],
          ...(values["public-origin"] ? { publicUrl: values["public-origin"] } : {}),
          tokenFile,
        },
      },
    };
    const check = `${file}.${randomUUID()}.check`;
    try {
      ensureHostIdentityKey(next);
      writePrivate(check, next);
      readConfig(check);
    } finally {
      if (existsSync(check)) unlinkSync(check);
    }
    writePrivate(file, next);
    console.log("Relay configured. Restart the host API to connect; pairing still requires a device key.");
  } else {
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    if (!existsSync(cli)) throw new Error("Build the host and run its compiled CLI before installing the service");
    const args = [process.execPath, cli, "serve", "--config", file];
    if (process.platform === "darwin") {
      const label = "dev.infinite.host";
      const service = join(homedir(), "Library/LaunchAgents", label + ".plist");
      const domain = `gui/${process.getuid!()}`;
      if (command === "uninstall-service") {
        if (existsSync(service)) { try { execFileSync("launchctl", ["bootout", domain, service]); } catch {} unlinkSync(service); }
      } else {
        if (existsSync(service)) throw new Error("Infinite host service already exists; uninstall it before replacing it");
        const logs = join(dirname(file), "host.log");
        const plist = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map(a => `<string>${xml(a)}</string>`).join("")}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(process.env.PATH ?? "/usr/bin:/bin")}</string></dict><key>StandardOutPath</key><string>${xml(logs)}</string><key>StandardErrorPath</key><string>${xml(logs)}</string></dict></plist>`;
        mkdirSync(dirname(service), { recursive: true, mode: 0o700 });
        writeFileSync(service, plist, { mode: 0o600, flag: "wx" });
        execFileSync("launchctl", ["bootstrap", domain, service]);
      }
    } else if (process.platform === "linux") {
      const service = join(homedir(), ".config/systemd/user/infinite-host.service");
      if (command === "uninstall-service") {
        if (existsSync(service)) { execFileSync("systemctl", ["--user", "disable", "--now", "infinite-host.service"]); unlinkSync(service); }
      } else {
        if (existsSync(service)) throw new Error("Infinite host service already exists; uninstall it before replacing it");
        mkdirSync(dirname(service), { recursive: true, mode: 0o700 });
        writeFileSync(service, `[Unit]\nDescription=Infinite session host\nAfter=network-online.target\n[Service]\nExecStart=${args.map(systemd).join(" ")}\nEnvironment=${systemd("PATH=" + (process.env.PATH ?? "/usr/bin:/bin"))}\nRestart=on-failure\nKillMode=process\n[Install]\nWantedBy=default.target\n`, { mode: 0o600, flag: "wx" });
        execFileSync("systemctl", ["--user", "daemon-reload"]);
        execFileSync("systemctl", ["--user", "enable", "--now", "infinite-host.service"]);
      }
    } else throw new Error("Background service installation supports macOS and Linux");
    console.log(command === "install-service" ? "Infinite host starts at login and runs independently of its clients." : "Infinite host service removed. Session workers were not terminated.");
  }
  return true;
}
