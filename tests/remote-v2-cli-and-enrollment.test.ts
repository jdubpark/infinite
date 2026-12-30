import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  computeEnrollmentTranscriptHash,
  createRemoteClient,
  deriveEnrollmentKeys,
  deriveEnrollmentSessionId,
  openEnrollmentFrame,
  parseEnrollmentQrUri,
  RemoteError,
  sealEnrollmentFrame,
  signEnrollmentDeviceProof,
  signEnrollmentTargetCommit,
  verifyEnrollmentHostGrant,
  type MeAudit,
} from "@infinite/remote";
import {
  equalBytes,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  remoteSocketUrl,
} from "@infinite/remote/protocol";
import { verifyCliWitness } from "../packages/host/src/audit-cli.js";
import { CheckpointSigner } from "../packages/host/src/audit/checkpoint.js";
import { createClientApi, upgradeCliRelayConfigToV2, validateClientConfig, type ClientConfig } from "../packages/host/src/client-api.js";
import { localDraftStore } from "../packages/host/src/client-draft-store.js";
import { hashToken, readConfig } from "../packages/host/src/config.js";
import { HostDeviceRegistry } from "../packages/host/src/device-registry.js";
import { machineIdentity } from "../packages/host/src/machine.js";
import { handleMachineCommand } from "../packages/host/src/machine-cli.js";
import {
  runDeviceAddPublicKey,
  runDeviceEnrollInteractive,
  runDeviceKeygen,
} from "../packages/host/src/machine-enrollment-cli.js";
import { nodeRemoteCrypto } from "../packages/host/src/remote-crypto.js";
import { defaultHostKeyFile } from "../packages/host/src/remote-host-key.js";
import { allowedPath } from "../packages/host/src/remote-parsers.js";
import { bindTeamProject, boundTeamProject } from "../packages/host/src/team-cli.js";
import { startRelayedV2Host } from "./remote-fixture.js";

const ALIGNMENTS: Record<number, readonly number[]> = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
  7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  11: [6, 30, 54], 12: [6, 32, 58], 13: [6, 34, 62],
  14: [6, 26, 46, 66], 15: [6, 26, 48, 70], 16: [6, 26, 50, 74],
};
const QR_EC_L: Record<number, { total: number; ec: number; g1: number; g2: number }> = {
  1: { total: 26, ec: 7, g1: 1, g2: 0 }, 2: { total: 44, ec: 10, g1: 1, g2: 0 },
  3: { total: 70, ec: 15, g1: 1, g2: 0 }, 4: { total: 100, ec: 20, g1: 1, g2: 0 },
  5: { total: 134, ec: 26, g1: 1, g2: 0 }, 6: { total: 172, ec: 18, g1: 2, g2: 0 },
  7: { total: 196, ec: 20, g1: 2, g2: 0 }, 8: { total: 242, ec: 24, g1: 2, g2: 0 },
  9: { total: 292, ec: 30, g1: 2, g2: 0 }, 10: { total: 346, ec: 18, g1: 2, g2: 2 },
  11: { total: 404, ec: 20, g1: 4, g2: 0 }, 12: { total: 466, ec: 24, g1: 2, g2: 2 },
  13: { total: 532, ec: 26, g1: 4, g2: 0 }, 14: { total: 581, ec: 30, g1: 3, g2: 1 },
  15: { total: 655, ec: 22, g1: 5, g2: 1 }, 16: { total: 733, ec: 24, g1: 5, g2: 1 },
};

function gfMul(a: number, b: number): number {
  let r = 0, x = a, y = b;
  for (let i = 0; i < 8; i++) {
    if (y & 1) r ^= x;
    const c = x & 0x80;
    x = (x << 1) & 0xff;
    if (c) x ^= 0x1d;
    y >>>= 1;
  }
  return r;
}

function gfPow(base: number, exp: number): number {
  let r = 1, b = base, e = exp;
  while (e > 0) {
    if (e & 1) r = gfMul(r, b);
    b = gfMul(b, b);
    e >>>= 1;
  }
  return r;
}

function decodeAndVerifyTerminalQr(rendered: string): { version: number; text: string } {
  const rows = rendered.split("\n");
  const fullWidth = rows[0]!.length;
  const full: boolean[][] = [];
  for (const row of rows) {
    assert.equal(row.length, fullWidth);
    const top: boolean[] = [];
    const bot: boolean[] = [];
    for (const ch of row) {
      top.push(ch === "█" || ch === "▀");
      bot.push(ch === "█" || ch === "▄");
    }
    full.push(top);
    if (full.length < fullWidth) full.push(bot);
  }
  const quiet = 2;
  const size = fullWidth - quiet * 2;
  assert.equal((size - 17) % 4, 0, "QR size must match 4*V + 17");
  const version = (size - 17) / 4;
  const m = Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => full[r + quiet]![c + quiet]!),
  );
  const fnMask = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const checkFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        assert.equal(m[r]![c], dist !== 2 && dist !== 4, `finder mismatch at (${r},${c})`);
        fnMask[r]![c] = true;
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(0, size - 7);
  checkFinder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) {
    assert.equal(m[6]![i], i % 2 === 0, `horizontal timing mismatch at (6,${i})`);
    assert.equal(m[i]![6], i % 2 === 0, `vertical timing mismatch at (${i},6)`);
    fnMask[6]![i] = true;
    fnMask[i]![6] = true;
  }
  const centers = ALIGNMENTS[version]!;
  for (const r of centers) {
    for (const c of centers) {
      if ((r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const expected = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          assert.equal(m[r + dr]![c + dc], expected, `alignment mismatch at center (${r},${c}) offset (${dr},${dc})`);
          fnMask[r + dr]![c + dc] = true;
        }
      }
    }
  }
  let fmt1 = 0;
  for (let i = 0; i <= 5; i++) { fmt1 = (fmt1 << 1) | (m[8]![i] ? 1 : 0); fnMask[8]![i] = true; }
  fmt1 = (fmt1 << 1) | (m[8]![7] ? 1 : 0); fnMask[8]![7] = true;
  fmt1 = (fmt1 << 1) | (m[8]![8] ? 1 : 0); fnMask[8]![8] = true;
  fmt1 = (fmt1 << 1) | (m[7]![8] ? 1 : 0); fnMask[7]![8] = true;
  for (let i = 5; i >= 0; i--) { fmt1 = (fmt1 << 1) | (m[i]![8] ? 1 : 0); fnMask[i]![8] = true; }
  let fmt2 = 0;
  for (let i = 14; i >= 8; i--) { fmt2 = (fmt2 << 1) | (m[size - 15 + i]![8] ? 1 : 0); fnMask[size - 15 + i]![8] = true; }
  for (let i = 7; i >= 0; i--) { fmt2 = (fmt2 << 1) | (m[8]![size - 1 - i] ? 1 : 0); fnMask[8]![size - 1 - i] = true; }
  assert.equal(m[size - 8]![8], true, "dark module must be set");
  fnMask[size - 8]![8] = true;
  assert.equal(fmt1, fmt2, "both QR format copies must match");
  const unmaskedFmt = fmt1 ^ 0x5412;
  let fmtRem = unmaskedFmt;
  for (let i = 14; i >= 10; i--) if ((fmtRem >>> i) & 1) fmtRem ^= 0x537 << (i - 10);
  assert.equal(fmtRem, 0, "QR format BCH syndrome must be zero");
  const ecLevel = (unmaskedFmt >>> 13) & 3;
  const maskId = (unmaskedFmt >>> 10) & 7;
  assert.equal(ecLevel, 0b01, "QR ECC level must be L");
  assert.equal(maskId, 0, "QR mask must be 0");
  if (version >= 7) {
    let v1 = 0, v2 = 0;
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3), b = size - 11 + (i % 3);
      if (m[a]![b]) v1 |= 1 << i;
      if (m[b]![a]) v2 |= 1 << i;
      fnMask[a]![b] = true;
      fnMask[b]![a] = true;
    }
    assert.equal(v1, v2, "both QR version copies must match");
    assert.equal(v1 >>> 12, version, "QR version bits must match matrix version");
    let vRem = v1;
    for (let i = 17; i >= 12; i--) if ((vRem >>> i) & 1) vRem ^= 0x1f25 << (i - 12);
    assert.equal(vRem, 0, "QR version BCH syndrome must be zero");
  }
  const bits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (fnMask[r]![c]) continue;
        const raw = m[r]![c]!;
        bits.push((((r + c) % 2 === 0) ? !raw : raw) ? 1 : 0);
      }
    }
    upward = !upward;
  }
  const spec = QR_EC_L[version]!;
  const codewords = new Uint8Array(spec.total);
  for (let i = 0; i < spec.total; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]!;
    codewords[i] = byte;
  }
  const totalBlocks = spec.g1 + spec.g2;
  const totalData = spec.total - totalBlocks * spec.ec;
  const shortLen = Math.floor(totalData / totalBlocks);
  const dataBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
  const ecBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
  let pos = 0;
  for (let i = 0; i < shortLen + (spec.g2 > 0 ? 1 : 0); i++) {
    for (let b = 0; b < totalBlocks; b++) {
      const maxLen = b < spec.g1 ? shortLen : shortLen + 1;
      if (i < maxLen) dataBlocks[b]!.push(codewords[pos++]!);
    }
  }
  for (let i = 0; i < spec.ec; i++) {
    for (let b = 0; b < totalBlocks; b++) ecBlocks[b]!.push(codewords[pos++]!);
  }
  for (let b = 0; b < totalBlocks; b++) {
    const fullBlock = [...dataBlocks[b]!, ...ecBlocks[b]!];
    for (let s = 0; s < spec.ec; s++) {
      const root = gfPow(2, s);
      let evalVal = 0;
      for (const coeff of fullBlock) evalVal = gfMul(evalVal, root) ^ coeff;
      assert.equal(evalVal, 0, `RS syndrome ${s} non-zero in block ${b}`);
    }
  }
  const dataBytes = dataBlocks.flat();
  const dataBits: number[] = [];
  for (const byte of dataBytes) for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1);
  let bitPos = 0;
  const readBits = (n: number) => {
    let val = 0;
    for (let i = 0; i < n; i++) val = (val << 1) | dataBits[bitPos++]!;
    return val;
  };
  assert.equal(readBits(4), 0b0100, "QR mode must be Byte mode");
  const len = readBits(version <= 9 ? 8 : 16);
  const payload = new Uint8Array(len);
  for (let i = 0; i < len; i++) payload[i] = readBits(8);
  return { version, text: new TextDecoder().decode(payload) };
}

test("interactive host CLI enrollment advertises public relay origin, renders valid QR v10, and completes over decoded QR origin", { timeout: 25000 }, async () => {
  const env = await startRelayedV2Host();
  env.host.config.remote = {
    ...env.host.config.remote!,
    relay: {
      ...env.host.config.remote!.relay!,
      publicUrl: env.proxy.url,
    },
  };
  let targetWs: WebSocket | undefined;
  let enrolledClient: ReturnType<typeof createRemoteClient> | undefined;
  try {
    let qrResolve!: (info: { qrUri: string; qrMatrix: string }) => void;
    const qrReady = new Promise<{ qrUri: string; qrMatrix: string }>(resolve => { qrResolve = resolve; });
    const targetKeys = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
    const targetEph = generateX25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
    let targetSas = "";

    const cliPromise = runDeviceEnrollInteractive({
      config: env.host.config,
      key: readFileSync(env.host.config.keyFile),
      role: "controller",
      label: "CLI Enrolled Mac",
      stepTimeoutMs: 10_000,
      onQr({ qrUri, qrMatrix }) {
        qrResolve({ qrUri, qrMatrix });
      },
      async promptApproval({ sasCode }) {
        assert.equal(sasCode, targetSas);
        return true;
      },
    });

    const { qrUri, qrMatrix } = await qrReady;
    const decodedQr = decodeAndVerifyTerminalQr(qrMatrix);
    assert.equal(decodedQr.text, qrUri, "independent ISO 18004 QR decoder must recover exact pairing URI");
    assert.ok(decodedQr.version >= 9, `expected QR v9/v10 for enrollment URI, got v${decodedQr.version}`);

    const parsedQr = parseEnrollmentQrUri(decodedQr.text);
    assert.equal(parsedQr.url, env.proxy.url, "QR URI must advertise publicUrl instead of internal loopback relay url");
    assert.equal(parsedQr.relayed, true);

    const sessionId = deriveEnrollmentSessionId(parsedQr.sessionSecret, nodeRemoteCrypto);
    const derived = deriveEnrollmentKeys({
      sessionSecret: parsedQr.sessionSecret,
      ownEphemeralPriv: Buffer.from(targetEph.privateKey, "hex"),
      peerEphemeralPub: parsedQr.authorizerEphemeralPub,
      crypto: nodeRemoteCrypto,
    });
    targetSas = derived.sasCode;
    const transcriptHash = computeEnrollmentTranscriptHash({
      sessionId,
      authorizerEphemeralPub: parsedQr.authorizerEphemeralPub,
      targetEphemeralPub: targetEph.publicKey,
      devicePublicKey: targetKeys.publicKey,
      sasInput: derived.sasInput,
      sessionSecret: parsedQr.sessionSecret,
      crypto: nodeRemoteCrypto,
    });

    const wsUrl = remoteSocketUrl(parsedQr.url, parsedQr.relayed ? `/relay/clients/${parsedQr.machineId}` : "/api/remote");
    targetWs = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      targetWs!.once("open", () => resolveOpen());
      targetWs!.once("error", rejectOpen);
    });
    const waitFrame = () => new Promise<string>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => rejectMsg(new Error("Target timed out")), 10_000);
      targetWs!.once("message", data => { clearTimeout(timer); resolveMsg(data.toString()); });
      targetWs!.once("close", () => { clearTimeout(timer); rejectMsg(new Error("Target socket closed")); });
    });

    targetWs.send(JSON.stringify({ type: "enroll-subscribe", version: 1, sessionId, subscriberPub: targetEph.publicKey }));
    const confirmPromise = waitFrame();
    targetWs.send(JSON.stringify(sealEnrollmentFrame({
      enrollPairKey: derived.enrollPairKey,
      sessionId,
      senderPub: targetEph.publicKey,
      recipientPub: parsedQr.authorizerEphemeralPub,
      payload: {
        type: "offer",
        version: 1,
        sessionId,
        devicePublicKey: targetKeys.publicKey,
        deviceProofSig: signEnrollmentDeviceProof({
          devicePrivateKeySeed: targetKeys.privateKeySeed,
          sessionId,
          authorizerEphemeralPub: parsedQr.authorizerEphemeralPub,
          targetEphemeralPub: targetEph.publicKey,
          devicePublicKey: targetKeys.publicKey,
          crypto: nodeRemoteCrypto,
        }),
      },
      random: n => randomBytes(n),
      crypto: nodeRemoteCrypto,
    })));

    const openedConfirm = openEnrollmentFrame({ enrollPairKey: derived.enrollPairKey, frame: JSON.parse(await confirmPromise), crypto: nodeRemoteCrypto });
    assert.equal(openedConfirm.message.type, "sas-confirm");
    assert.ok(equalBytes(Buffer.from(openedConfirm.message.transcriptHash, "hex"), Buffer.from(transcriptHash, "hex")));
    assert.equal(openedConfirm.message.grant.checkpointPublicKey, env.host.audit.publicKeyHex());
    assert.equal(verifyEnrollmentHostGrant({
      hostPublicKey: openedConfirm.message.grant.hostPublicKey,
      ticketId: openedConfirm.message.grant.ticketId,
      deviceId: openedConfirm.message.grant.deviceId,
      machineId: openedConfirm.message.grant.machineId,
      role: openedConfirm.message.grant.role,
      label: openedConfirm.message.grant.label,
      sessionId,
      authorizerEphemeralPub: parsedQr.authorizerEphemeralPub,
      expiresAt: openedConfirm.message.grant.expiresAt,
      ...(openedConfirm.message.grant.checkpointPublicKey
        ? { checkpointPublicKey: openedConfirm.message.grant.checkpointPublicKey }
        : {}),
      hostGrantSig: openedConfirm.message.grant.hostGrantSig,
      crypto: nodeRemoteCrypto,
    }), true);

    const completePromise = waitFrame();
    targetWs.send(JSON.stringify(sealEnrollmentFrame({
      enrollPairKey: derived.enrollPairKey,
      sessionId,
      senderPub: targetEph.publicKey,
      recipientPub: parsedQr.authorizerEphemeralPub,
      payload: {
        type: "target-confirm",
        transcriptHash,
        targetCommitSig: signEnrollmentTargetCommit({
          devicePrivateKeySeed: targetKeys.privateKeySeed,
          ticketId: openedConfirm.message.grant.ticketId,
          machineId: openedConfirm.message.grant.machineId,
          hostPublicKey: openedConfirm.message.grant.hostPublicKey,
          deviceId: openedConfirm.message.grant.deviceId,
          role: openedConfirm.message.grant.role,
          transcriptHash,
          crypto: nodeRemoteCrypto,
        }),
      },
      random: n => randomBytes(n),
      crypto: nodeRemoteCrypto,
    })));

    const [cliResult, completeRaw] = await Promise.all([cliPromise, completePromise]);
    const openedComplete = openEnrollmentFrame({ enrollPairKey: derived.enrollPairKey, frame: JSON.parse(completeRaw), crypto: nodeRemoteCrypto });
    assert.equal(openedComplete.message.type, "complete");
    assert.equal(openedComplete.message.success, true);
    assert.equal(openedComplete.message.deviceId, cliResult.deviceId);

    enrolledClient = createRemoteClient({
      url: parsedQr.url,
      relay: { machineId: parsedQr.machineId },
      auth: {
        version: 2,
        deviceId: cliResult.deviceId,
        privateKeySeed: targetKeys.privateKeySeed,
        publicKey: targetKeys.publicKey,
        hostPublicKey: env.hostPublicKey,
      },
    });
    const me = await enrolledClient.request<{ role: string; deviceId: string }>("/me");
    assert.equal(me.role, "controller");
    assert.equal(me.deviceId, cliResult.deviceId);
  } finally {
    enrolledClient?.close();
    targetWs?.close();
    await env.stop();
  }
});

test("host-key-init upgrades baseline direct remote config preserving machine.id and refuses overwrite; device-keygen and owner rotation survive restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-cli-rot-"));
  try {
    const keyFile = join(root, "vault.key");
    const configFile = join(root, "config.json");
    const projectDir = join(root, "project");
    const relayTokenFile = join(root, "relay.key");
    mkdirSync(projectDir, { recursive: true });
    const vaultKey = randomBytes(32);
    writeFileSync(keyFile, vaultKey, { mode: 0o600 });
    writeFileSync(relayTokenFile, randomBytes(32).toString("base64url") + "\n", { mode: 0o600 });
    const legacyOwnerId = randomUUID().toLowerCase();
    const legacyToken = randomBytes(32).toString("base64url");
    const baselineConfig = {
      port: 4780,
      origin: "http://127.0.0.1:4780",
      keyFile,
      stateDir: join(root, "state"),
      runDir: join(root, "run"),
      environment: "local",
      deployment: { mode: "single-tenant" },
      remote: { enabled: true },
      projects: [{ id: "demo", name: "Demo", path: projectDir }],
      agents: {},
      tokens: [{ id: legacyOwnerId, label: "Legacy Owner", role: "owner", hash: hashToken(legacyToken) }],
    };
    writeFileSync(configFile, JSON.stringify(baselineConfig, null, 2), { mode: 0o600 });
    const expectedMachineId = machineIdentity({ origin: baselineConfig.origin }, vaultKey).id;

    assert.throws(() => readConfig(configFile), /Remote host identity key/);
    await handleMachineCommand(["host-key-init", "--config", configFile]);
    const afterHostKeyInit = readConfig(configFile);
    assert.equal(afterHostKeyInit.config.machine!.id, expectedMachineId);
    assert.equal(existsSync(defaultHostKeyFile(afterHostKeyInit.config)), true);
    await assert.rejects(
      handleMachineCommand(["host-key-init", "--config", configFile]),
      /already exists/,
    );

    await handleMachineCommand([
      "connect-relay",
      "http://127.0.0.1:4790",
      "--public-origin",
      "https://relay.example.com",
      "--token-file",
      relayTokenFile,
      "--config",
      configFile,
    ]);
    const bootstrapped = readConfig(configFile);
    assert.equal(bootstrapped.config.remote?.relay?.publicUrl, "https://relay.example.com");

    const keyOut = join(root, "new-owner.json");
    const generated = runDeviceKeygen(keyOut);
    assert.equal(existsSync(generated.publicKeyFile), true);
    const pubPayload = JSON.parse(readFileSync(generated.publicKeyFile, "utf8")) as Record<string, unknown>;
    assert.equal("privateKeySeed" in pubPayload, false);

    assert.throws(
      () => runDeviceAddPublicKey({ config: bootstrapped.config, key: bootstrapped.key, role: "owner", label: "Bad", publicKeyFile: keyOut }),
      /Refusing private key file/,
    );
    runDeviceAddPublicKey({ config: bootstrapped.config, key: bootstrapped.key, role: "owner", label: "New V2 Owner", publicKeyFile: generated.publicKeyFile });

    await handleMachineCommand(["device-revoke", legacyOwnerId, "--config", configFile]);
    const reloaded = readConfig(configFile);
    const registry = new HostDeviceRegistry(reloaded.config, reloaded.key);
    const owners = registry.listActive().filter(device => device.role === "owner");
    assert.equal(owners.length, 1);
    assert.equal(owners[0]!.publicKey, generated.publicKey);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relay CLI auto-upgrades v1 config to v2 while preserving pre-migration drafts and team bindings, and preserves v2 refusal codes", { timeout: 25000 }, async () => {
  const env = await startRelayedV2Host();
  const root = mkdtempSync(join(tmpdir(), "inf-cli-v2-"));
  let currentApi: ReturnType<typeof createClientApi> | undefined;
  let badClient: ReturnType<typeof createRemoteClient> | undefined;
  try {
    const configPath = join(root, "client.json");
    let saved: ClientConfig = {
      origin: env.proxy.url,
      token: env.host.tokens.owner,
      relay: { machineId: env.machineId },
      projectId: "rehearsal",
    };
    currentApi = createClientApi(saved);
    const me = await currentApi.json<{ deviceId?: string; machine?: { id?: string }; projects?: { id: string }[]; capabilities?: { remoteProtocolV2?: number } }>("/me");
    const session = await currentApi.json<{ id: string; projectId: string; runtime?: { id?: string } }>("/sessions", {
      requestId: randomUUID(),
      provider: "demo",
      projectId: "rehearsal",
      title: "Draft migration session",
      prompt: "rehearsal",
    });

    const preDraft = localDraftStore(configPath, {
      origin: saved.origin,
      token: saved.token,
      sessionId: session.id,
      projectId: session.projectId,
      runtimeId: session.runtime?.id,
    }, () => {});
    assert.equal(preDraft.save({ text: "pre-migration unsent draft", state: "draft" }, true), true);
    assert.equal(preDraft.close(), true);
    const preBoardDraft = localDraftStore(configPath, {
      origin: saved.origin,
      token: saved.token,
      sessionId: "board:rehearsal",
      projectId: "rehearsal",
    }, () => {});
    assert.equal(preBoardDraft.save({ text: "pre-migration board draft", state: "draft" }, true), true);
    assert.equal(preBoardDraft.close(), true);
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["-C", repoDir, "init", "-q"]);
    const canonicalRepo = realpathSync(repoDir);
    bindTeamProject(saved, configPath, canonicalRepo, "rehearsal");

    const migrated = await upgradeCliRelayConfigToV2({
      configPath,
      config: saved,
      api: currentApi,
      me,
      persist: next => {
        saved = next;
        writeFileSync(configPath, JSON.stringify(next, null, 2), { mode: 0o600 });
      },
    });
    currentApi = migrated.api;
    const validated = validateClientConfig(JSON.parse(readFileSync(configPath, "utf8")));
    assert.equal(validated.token, undefined);
    assert.equal(validated.auth?.version, 2);

    const postDraft = localDraftStore(configPath, {
      origin: validated.origin,
      secretMaterial: validated.auth!.privateKeySeed,
      sessionId: session.id,
      projectId: session.projectId,
      runtimeId: session.runtime?.id,
    }, () => {});
    assert.equal(postDraft.restore()?.text, "pre-migration unsent draft");
    const postBoardDraft = localDraftStore(configPath, {
      origin: validated.origin,
      secretMaterial: validated.auth!.privateKeySeed,
      sessionId: "board:rehearsal",
      projectId: "rehearsal",
    }, () => {});
    assert.equal(postBoardDraft.restore()?.text, "pre-migration board draft");
    assert.equal(boundTeamProject(validated, configPath, canonicalRepo), "rehearsal");

    const unknownKeys = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
    badClient = createRemoteClient({
      url: env.proxy.url,
      relay: { machineId: env.machineId },
      auth: {
        version: 2,
        deviceId: randomUUID().toLowerCase(),
        privateKeySeed: unknownKeys.privateKeySeed,
        publicKey: unknownKeys.publicKey,
        hostPublicKey: env.hostPublicKey,
      },
    });
    await assert.rejects(
      badClient.request("/me"),
      (error: RemoteError) => error.code === "device-refused",
    );
  } finally {
    badClient?.close();
    if (currentApi?.transport.kind === "relay") currentApi.transport.remote.close();
    rmSync(root, { recursive: true, force: true });
    await env.stop();
  }
});

test("v2-only enrolled device passes authority fencing, LiveFeed v2, push targeting, and @handle operation lookup", async () => {
  const env = await startRelayedV2Host();
  let enrolledClient: ReturnType<typeof createRemoteClient> | undefined;
  let eventsStream: { close(): void } | undefined;
  try {
    const pair = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
    const deviceId = randomUUID().toLowerCase();
    env.host.deviceRegistry.enrollDevice(
      {
        id: deviceId,
        label: "Enrolled Phone",
        role: "owner",
        publicKey: pair.publicKey,
        minProtocolVersion: 2,
        createdAt: new Date().toISOString(),
        enrolledVia: "ticket",
      },
      { kind: "host-cli", id: "host-cli" },
    );

    enrolledClient = createRemoteClient({
      url: env.proxy.url,
      relay: { machineId: env.machineId },
      auth: {
        version: 2,
        deviceId,
        privateKeySeed: pair.privateKeySeed,
        publicKey: pair.publicKey,
        hostPublicKey: env.hostPublicKey,
      },
    });
    const me = await enrolledClient.request<{ deviceId: string; capabilities: { liveEvents?: number; remoteProtocolV2?: number } }>("/me");
    assert.equal(me.deviceId, deviceId);
    assert.equal(me.capabilities.liveEvents, 2);
    assert.equal(me.capabilities.remoteProtocolV2, 1);

    eventsStream = await enrolledClient.openEvents({
      version: 2,
      topics: ["sessions"],
      onEvent: () => {},
      onClose: () => {},
    });

    await enrolledClient.request("/devices/push", {
      method: "POST",
      body: { token: "ExponentPushToken[enrolledv2token123456]", platform: "ios" },
    });
    const targets = env.host.pushStore.targets();
    assert.equal(targets.some(item => item.deviceId === deviceId && item.token === "ExponentPushToken[enrolledv2token123456]"), true);

    const opId = randomUUID().toLowerCase();
    assert.equal(allowedPath("GET", `/api/operations/feed-post/@alice/${opId}`), true);
    const opLookup = await enrolledClient.request<{ found: boolean }>(`/operations/feed-post/@alice/${opId}`);
    assert.equal(opLookup.found, false);
  } finally {
    eventsStream?.close();
    enrolledClient?.close();
    await env.stop();
  }
});

test("M2: host advertises audit checkpointPublicKey by default and CLI witness enforces hex pinning", async () => {
  const env = await startRelayedV2Host();
  const root = mkdtempSync(join(tmpdir(), "infinite-m2-cli-"));
  let currentApi: ReturnType<typeof createClientApi> | undefined;
  try {
    const configPath = join(root, "client.json");
    const v1Config: ClientConfig = {
      origin: env.proxy.url,
      token: env.host.tokens.owner,
      relay: { machineId: env.machineId },
    };
    writeFileSync(configPath, JSON.stringify(v1Config, null, 2), { mode: 0o600 });
    currentApi = createClientApi(v1Config);
    const me = await currentApi.json<{
      deviceId: string;
      role: "owner" | "controller" | "viewer";
      machine?: { id?: string };
      capabilities?: { remoteProtocolV2?: number };
      audit?: MeAudit;
    }>("/me");
    assert.ok(me.audit?.signed);
    const expectedHex = env.host.audit.publicKeyHex();
    assert.equal(Buffer.from(me.audit.signed.publicKey, "base64url").toString("hex"), expectedHex);

    const migrated = await upgradeCliRelayConfigToV2({
      configPath,
      config: v1Config,
      api: currentApi,
      me,
      persist: next => writeFileSync(configPath, JSON.stringify(next, null, 2), { mode: 0o600 }),
    });
    currentApi = migrated.api;
    assert.equal(migrated.config.auth?.checkpointPublicKey, expectedHex);

    const validated = validateClientConfig(JSON.parse(readFileSync(configPath, "utf8")));
    assert.equal(validated.auth?.checkpointPublicKey, expectedHex);
    assert.throws(
      () => validateClientConfig({
        ...validated,
        auth: { ...validated.auth!, checkpointPublicKey: "NOT_HEX" },
      }),
      /Invalid v2 device credentials/,
    );

    const errs: string[] = [];
    const okWitness = await verifyCliWitness({
      configPath,
      config: validated,
      api: currentApi,
      role: me.role,
      audit: me.audit,
      stderr: line => errs.push(line),
    });
    assert.equal(okWitness.alarm, undefined);
    assert.equal(okWitness.record?.publicKey, me.audit.signed.publicKey);
    assert.equal(errs.length, 0);

    const otherKey = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto).publicKey;
    const tamperedConfigPath = join(root, "tampered", "client.json");
    const tamperedConfig: ClientConfig = {
      ...validated,
      auth: { ...validated.auth!, checkpointPublicKey: otherKey },
    };
    const alarmErrs: string[] = [];
    const badWitness = await verifyCliWitness({
      configPath: tamperedConfigPath,
      config: tamperedConfig,
      api: currentApi,
      role: me.role,
      audit: me.audit,
      stderr: line => alarmErrs.push(line),
    });
    assert.equal(badWitness.alarm?.code, "identity-changed");
    assert.equal(badWitness.record, undefined);
    assert.ok(alarmErrs.some(line => line.includes("identity-changed")));

    const emptyPinErrs: string[] = [];
    const emptyPinWitness = await verifyCliWitness({
      configPath: join(root, "empty-pin", "client.json"),
      config: { ...validated, auth: { ...validated.auth!, checkpointPublicKey: "" } },
      api: currentApi,
      role: me.role,
      audit: me.audit,
      stderr: line => emptyPinErrs.push(line),
    });
    assert.equal(emptyPinWitness.alarm?.code, "identity-changed");
    assert.ok(emptyPinErrs.some(line => line.includes("identity-changed")));

    const missingPinnedErrs: string[] = [];
    const missingPinned = await verifyCliWitness({
      configPath: join(root, "missing-pinned", "client.json"),
      config: validated,
      api: currentApi,
      role: me.role,
      audit: undefined,
      stderr: line => missingPinnedErrs.push(line),
    });
    assert.equal(missingPinned.verificationFailed, true);
    assert.ok(missingPinnedErrs.some(line => line.includes("checkpoint-missing")));

    const missingStoredErrs: string[] = [];
    const missingStored = await verifyCliWitness({
      configPath,
      config: validated,
      api: currentApi,
      role: me.role,
      audit: { version: 1, status: "reconciling", holdReasons: [] },
      stderr: line => missingStoredErrs.push(line),
    });
    assert.equal(missingStored.verificationFailed, true);
    assert.equal(missingStored.record?.publicKey, me.audit.signed.publicKey);
    assert.ok(missingStoredErrs.some(line => line.includes("checkpoint-missing")));

    const advancedCheckpoint = new CheckpointSigner(readFileSync(env.host.config.keyFile)).sign({
      ...me.audit.signed.checkpoint,
      seq: me.audit.signed.checkpoint.seq + 1,
    });
    const proofFailErrs: string[] = [];
    const failingProofApi: typeof currentApi = {
      ...currentApi,
      json: async <T>(path: string, ...rest: unknown[]): Promise<T> => {
        if (path.startsWith("/audit/proof")) throw new Error("proof-network-error");
        return (currentApi!.json as (...args: unknown[]) => Promise<T>)(path, ...rest);
      },
    };
    const proofFailed = await verifyCliWitness({
      configPath,
      config: validated,
      api: failingProofApi,
      role: me.role,
      audit: { ...me.audit, signed: advancedCheckpoint },
      stderr: line => proofFailErrs.push(line),
    });
    assert.equal(proofFailed.verificationFailed, true);
    assert.equal(proofFailed.record?.signed.checkpoint.seq, me.audit.signed.checkpoint.seq);
    assert.ok(proofFailErrs.some(line => line.includes("verification-failed")));

    await assert.rejects(
      startRelayedV2Host({ checkpointPublicKey: otherKey }),
      /remote\.checkpointPublicKey does not match/,
    );

    const keyDir = mkdtempSync(join(root, "add-pub-"));
    const pubFile = join(keyDir, "dev.pub");
    const devPair = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
    writeFileSync(pubFile, `${devPair.publicKey}\n`, { mode: 0o600 });
    assert.throws(
      () => runDeviceAddPublicKey({
        config: { ...env.host.config, remote: { ...env.host.config.remote!, checkpointPublicKey: otherKey } },
        key: readFileSync(env.host.config.keyFile),
        role: "viewer",
        label: "Mismatched Viewer",
        publicKeyFile: pubFile,
      }),
      /remote\.checkpointPublicKey does not match/,
    );
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      runDeviceAddPublicKey({
        config: env.host.config,
        key: readFileSync(env.host.config.keyFile),
        role: "viewer",
        label: "CLI Viewer",
        publicKeyFile: pubFile,
      });
    } finally {
      console.log = origLog;
    }
    const added = JSON.parse(logs.join("\n")) as { checkpointPublicKey?: string };
    assert.equal(added.checkpointPublicKey, new CheckpointSigner(readFileSync(env.host.config.keyFile)).publicKeyHex);
  } finally {
    if (currentApi?.transport.kind === "relay") currentApi.transport.remote.close();
    rmSync(root, { recursive: true, force: true });
    await env.stop();
  }
});
