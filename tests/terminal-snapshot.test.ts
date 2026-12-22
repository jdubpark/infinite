import test from "node:test";
import assert from "node:assert/strict";
import headless from "@xterm/headless";
import { TerminalSnapshots } from "../packages/host/src/terminal-snapshot.js";

function createHarness(cols = 80, rows = 32) {
  const terminal = new headless.Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  const snapshots = new TerminalSnapshots(terminal);
  return {
    terminal,
    snapshots,
    async push(data: string) {
      snapshots.observe(data);
      await new Promise<void>(resolve => terminal.write(data, resolve));
    },
  };
}

test("TerminalSnapshots captures tracked private modes, cursor style, and OSC 0/1/2 titles including surrogate pairs", async () => {
  const { snapshots, push } = createHarness();
  await push("hello \x1b[?25l\x1b[?1006h\x1b[2 q\x1b]0;build 🚀 café\x07\x1b]1;icon 🌟\x07\x1b]2;win 🎯\x07");

  const captured = snapshots.capture();
  assert.equal(captured.startsWith("\x1bc"), true);
  assert.equal(captured.includes("hello"), true);
  assert.equal(captured.includes("\x1b[?25l"), true);
  assert.equal(captured.includes("\x1b[?1006h"), true);
  assert.equal(captured.includes("\x1b[2 q"), true);
  assert.equal(captured.includes("\x1b]1;icon 🌟\x07"), true);
  assert.equal(captured.includes("\x1b]2;win 🎯\x07"), true);

  const { snapshots: osc0Snapshots, push: pushOsc0 } = createHarness();
  await pushOsc0("\x1b]0;both 🚀\x07");
  const osc0Captured = osc0Snapshots.capture();
  assert.equal(osc0Captured.includes("\x1b]1;both 🚀\x07"), true);
  assert.equal(osc0Captured.includes("\x1b]2;both 🚀\x07"), true);
});

test("TerminalSnapshots refuses split trailing high surrogate and clears once completed", async () => {
  const { snapshots, push } = createHarness();
  const rocket = "🚀";
  await push(`prefix ${rocket[0]}`);
  assert.throws(
    () => snapshots.capture(),
    /Terminal output ends inside an escape or Unicode sequence/,
  );

  await push(`${rocket[1]} suffix`);
  const captured = snapshots.capture();
  assert.equal(captured.includes("prefix 🚀 suffix"), true);

  await push(rocket[0]);
  assert.throws(
    () => snapshots.capture(),
    /Terminal output ends inside an escape or Unicode sequence/,
  );
  await push("");
  assert.doesNotThrow(() => snapshots.capture());
});

test("TerminalSnapshots refuses incomplete escape/CSI/OSC sequences and resets on CAN or SUB", async () => {
  for (const incomplete of ["\x1b", "\x1b[31", "\x1b]0;partial"]) {
    const { snapshots, push } = createHarness();
    await push(`text${incomplete}`);
    assert.throws(
      () => snapshots.capture(),
      /Terminal output ends inside an escape or Unicode sequence/,
    );
  }

  const canHarness = createHarness();
  await canHarness.push("\x1b[31\x18ok");
  assert.equal(canHarness.snapshots.capture().includes("ok"), true);

  const subHarness = createHarness();
  await subHarness.push("\x1b]0;aborted\x1aok");
  assert.equal(subHarness.snapshots.capture().includes("ok"), true);
});

test("TerminalSnapshots handles C1 controls for CSI, OSC, and DCS string refusal", async () => {
  const { snapshots, push } = createHarness();
  await push("\x9b?25l\x9d0;c1 title 🚀\x9cbody");
  const captured = snapshots.capture();
  assert.equal(captured.includes("\x1b[?25l"), true);
  assert.equal(captured.includes("\x1b]1;c1 title 🚀\x07"), true);
  assert.equal(captured.includes("\x1b]2;c1 title 🚀\x07"), true);

  const dcsHarness = createHarness();
  await dcsHarness.push("\x90q#0;2;0;0;0\x9c");
  assert.throws(() => dcsHarness.snapshots.capture(), /Terminal state requires full replay/);

  const sevenBitDcs = createHarness();
  await sevenBitDcs.push("\x1bPq\x1b\\");
  assert.throws(() => sevenBitDcs.snapshots.capture(), /Terminal state requires full replay/);
});

test("TerminalSnapshots tracks synchronized output and scroll region recovery", async () => {
  const syncHarness = createHarness();
  await syncHarness.push("\x1b[?2026hworking");
  assert.throws(() => syncHarness.snapshots.capture(), /Terminal state requires full replay/);
  await syncHarness.push("\x1b[?2026l");
  assert.equal(syncHarness.snapshots.capture().includes("working"), true);

  const regionHarness = createHarness(80, 32);
  await regionHarness.push("\x1b[2;10r");
  assert.throws(() => regionHarness.snapshots.capture(), /Terminal state requires full replay/);
  await regionHarness.push("\x1b[1;32r");
  assert.doesNotThrow(() => regionHarness.snapshots.capture());

  await regionHarness.push("\x1b[2;10r");
  assert.throws(() => regionHarness.snapshots.capture(), /Terminal state requires full replay/);
  await regionHarness.push("\x1b[r");
  assert.doesNotThrow(() => regionHarness.snapshots.capture());
});

test("TerminalSnapshots distinguishes standard 24-bit/256-color SGR from extended and malformed SGR", async () => {
  const validHarness = createHarness();
  await validHarness.push("\x1b[38;2;255;0;21m\x1b[48;5;196m\x1b[4:0m\x1b[4:1mok\x1b[0m");
  assert.equal(validHarness.snapshots.capture().includes("ok"), true);

  for (const seq of ["\x1b[4:3m", "\x1b[4:2m", "\x1b[4;58;2;11;22;33m", "\x1b[58;5;1m", "\x1b[38;2;1m", "\x1b[21m", "\x1b[38;2;255;1:2;0m"]) {
    const { snapshots, push } = createHarness();
    await push(`${seq}x`);
    assert.throws(() => snapshots.capture(), /Terminal state requires full replay/);
    await push("\x1bcreset");
    assert.throws(() => snapshots.capture(), /Terminal state requires full replay/, "a reset keeps full replay");
  }
});

test("TerminalSnapshots tolerates stateless OSC queries and refuses stateful OSC", async () => {
  const queryHarness = createHarness();
  await queryHarness.push("\x1b]4;1;?\x07\x1b]10;?\x07\x1b]11;?;?\x07\x1b]9;done\x07hi");
  assert.equal(queryHarness.snapshots.capture().includes("hi"), true);

  for (const seq of [
    "\x1b]4;1;rgb:ff/00/00\x07",
    "\x1b]10;#ffffff\x07",
    "\x1b]11;#000000\x07",
    "\x1b]8;;https://example.org\x07",
    "\x1b]9;4;1;50\x07",
    "\x1b]52;c;YQ==\x07",
    `\x1b]0;${"a".repeat(4097)}\x07`,
    "\x1b]0;bad\x1bx\x07",
  ]) {
    const { snapshots, push } = createHarness();
    await push(seq);
    assert.throws(() => snapshots.capture(), /Terminal state requires full replay/);
    await push("\x1bcreset");
    assert.throws(() => snapshots.capture(), /Terminal state requires full replay/, "a reset keeps full replay");
  }
});

test("TerminalSnapshots refuses oversized CSI sequences exceeding 512 bytes", async () => {
  const okHarness = createHarness();
  await okHarness.push(`\x1b[${"0;".repeat(255)}0m`);
  assert.doesNotThrow(() => okHarness.snapshots.capture());

  const oversizedHarness = createHarness();
  await oversizedHarness.push(`\x1b[${"0;".repeat(256)}0m`);
  assert.throws(() => oversizedHarness.snapshots.capture(), /Terminal state requires full replay/);
});

test("TerminalSnapshots clears unsupported, modes, and cursorStyle on RIS while keeping statefulOsc sticky", async () => {
  const { snapshots, push } = createHarness();
  await push("\x1b[?25l\x1b[2 q\x1b[?2026h\x1b[2;10r");
  assert.throws(() => snapshots.capture(), /Terminal state requires full replay/);

  await push("\x1bcreset");
  const captured = snapshots.capture();
  assert.equal(captured.includes("reset"), true);
  assert.equal(captured.includes("\x1b[?25l"), false);
  assert.equal(captured.includes("\x1b[2 q"), false);

  await push("\x1b]52;c;YQ==\x07\x1bc");
  assert.throws(() => snapshots.capture(), /Terminal state requires full replay/);
});
