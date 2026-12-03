import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MainCheckService } from "../packages/host/src/main-check.js";
import { readAnchor, type MainCheckAnchor } from "../packages/host/src/main-check-anchors.js";
import {
  anchorDirectory,
  anchorScope,
  defaultMainCheckPorts,
  recordDirectory,
  recordScope,
} from "../packages/host/src/main-check-ports.js";
import {
  emptyRecord,
  mainCheckRecordSchema,
  type MainCheckRecord,
} from "../packages/host/src/main-check-state.js";
import type { Config } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";

const COPY = "alpha-2026-12-03-main-check-0a1b2c3d";

function createPortsFixture() {
  const base = mkdtempSync(join(tmpdir(), "inf-main-check-ports-"));
  const key = randomBytes(32);
  const config = {
    stateDir: join(base, "state"),
    projects: [],
    agents: {},
    teams: { workspaceDir: join(base, "teams") },
  } as unknown as Config;
  const halt = { check: () => ({ state: "clear" }) };
  const hostLoad = { held: () => undefined };
  const ports = defaultMainCheckPorts({ config, key, halt, hostLoad });
  return { base, key, config, halt, hostLoad, ports };
}

test("defaultMainCheckPorts round-trips sealed records and anchors and returns undefined on ENOENT", () => {
  const { base, ports } = createPortsFixture();
  try {
    assert.deepEqual(ports.records.list(), []);
    assert.deepEqual(ports.anchors.list(), []);
    assert.equal(ports.records.read("alpha"), undefined);
    assert.equal(ports.anchors.read("alpha", COPY), undefined);
    assert.equal(readAnchor(ports.anchors, "alpha", COPY), undefined);

    const record: MainCheckRecord = {
      ...emptyRecord(),
      observed: { head: "a".repeat(40), at: "2026-12-03T00:00:00.000Z" },
      notice: 1,
    };
    const anchor: MainCheckAnchor = {
      version: 1,
      boot: "boot-1",
      processes: [{ pid: 42, start: "4200" }],
    };

    ports.records.write("alpha", record);
    ports.anchors.write("alpha", COPY, anchor);

    assert.deepEqual(ports.records.list(), ["alpha"]);
    assert.deepEqual(ports.anchors.list(), [COPY]);

    const readBackRecord = ports.records.read("alpha");
    assert.deepEqual(readBackRecord, record);
    assert.equal(mainCheckRecordSchema.safeParse(readBackRecord).success, true);

    assert.deepEqual(ports.anchors.read("alpha", COPY), anchor);
    assert.deepEqual(readAnchor(ports.anchors, "alpha", COPY), anchor);

    ports.anchors.remove(COPY);
    assert.equal(ports.anchors.read("alpha", COPY), undefined);
    assert.equal(readAnchor(ports.anchors, "alpha", COPY), undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("defaultMainCheckPorts rejects sealed records and anchors opened under the wrong AAD scope", () => {
  const { base, key, config, ports } = createPortsFixture();
  try {
    const recordFile = join(recordDirectory(config), "alpha.sealed");
    writeSealed(recordFile, key, recordScope("beta"), emptyRecord());
    assert.throws(() => ports.records.read("alpha"));

    writeSealed(recordFile, key, anchorScope("alpha", "alpha"), emptyRecord());
    assert.throws(() => ports.records.read("alpha"));

    const anchor: MainCheckAnchor = {
      version: 1,
      boot: "boot-1",
      processes: [{ pid: 100, start: "1000" }],
    };
    ports.anchors.write("alpha", COPY, anchor);
    assert.throws(() => ports.anchors.read("beta", COPY));
    assert.equal(readAnchor(ports.anchors, "beta", COPY), undefined);

    const anchorFile = join(anchorDirectory(config), `${COPY}.sealed`);
    writeSealed(anchorFile, key, recordScope("alpha"), anchor);
    assert.throws(() => ports.anchors.read("alpha", COPY));
    assert.equal(readAnchor(ports.anchors, "alpha", COPY), undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("defaultMainCheckPorts rejects non-record and prototype-polluting sealed payloads while preserving recovery", async () => {
  const { base, key, config, halt, hostLoad, ports } = createPortsFixture();
  try {
    const recordFile = join(recordDirectory(config), "alpha.sealed");
    const anchorFile = join(anchorDirectory(config), `${COPY}.sealed`);
    const protoPayload = JSON.parse('{"version":1,"__proto__":{"polluted":true}}');
    const nestedProtoPayload = JSON.parse('{"version":1,"observed":{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","at":"2026-12-03T00:00:00.000Z","__proto__":{"polluted":true}}}');
    const malformedPayloads: unknown[] = [null, [], "string", 42, protoPayload, nestedProtoPayload];

    for (const payload of malformedPayloads) {
      writeSealed(recordFile, key, recordScope("alpha"), payload);
      assert.throws(() => ports.records.read("alpha"), { message: "Invalid sealed record" });

      writeSealed(anchorFile, key, anchorScope("alpha", COPY), payload);
      assert.throws(() => ports.anchors.read("alpha", COPY), { message: "Invalid sealed record" });
      assert.equal(readAnchor(ports.anchors, "alpha", COPY), undefined);

      const service = new MainCheckService({
        config,
        key,
        mirrorPath: id => join(base, "mirrors", `${id}.git`),
        halt,
        hostLoad,
      });
      await service.start();
      try {
        assert.deepEqual(service.view("alpha"), { readable: false });
        assert.equal(service.view("missing"), undefined);
      } finally {
        await service.close();
      }
    }

    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
