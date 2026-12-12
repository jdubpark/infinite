import assert from "node:assert/strict";
import test from "node:test";
import { lockdown, type SandboxCommand } from "../packages/host/src/sprites/sandbox.js";

const account = { uid: 1201, gid: 1202 };
const route = "ip daddr 198.18.0.0/15 meta l4proto tcp dnat to 127.0.0.1:";
const nft = "/usr/sbin/nft";

function guest(options: { port?: string; table?: string; old?: boolean; probe?: string; fail?: number } = {}) {
  const calls: Parameters<SandboxCommand>[0][] = [];
  const run: SandboxCommand = async command => {
    calls.push(command);
    if (options.fail === calls.length) throw new Error("private diagnostic");
    const [file, ...args] = command.argv;
    if (file === process.execPath) return options.probe ?? "[true,true,true]";
    if (file === nft && args.join(" ") === "list table ip s2dial") return options.table ?? route + (options.port ?? "8080") + "\n";
    if (file === nft && args.join(" ") === "list tables") return "table ip s2dial\n" + (options.old ? "table inet infinite\n" : "");
    return "";
  };
  return { calls, start: () => lockdown(account, performance.now() + 10_000, run) };
}

test("lockdown installs only the agent rules in one transaction and probes under both agent IDs on each boot", async () => {
  for (const [old, port] of [[false, "31815"], [true, "53579"]] as const) {
    const { calls, start } = guest({ old, port });
    await start();
    assert.deepEqual(calls.slice(0, 5).map(c => c.argv), [
      ["/usr/bin/chown", "root:sprite", "/.sprite/api.sock"],
      ["/usr/bin/chmod", "0660", "/.sprite/api.sock"],
      [nft, "list", "table", "ip", "s2dial"], [nft, "list", "tables"], [nft, "-f", "-"],
    ]);
    assert.deepEqual(calls[4].input?.trim().split("\n"), [
      ...(old ? ["delete table inet infinite"] : []),
      "add table inet infinite",
      "add chain inet infinite out { type filter hook output priority 10; policy accept; }",
      "add rule inet infinite out meta skuid 1201 ct original ip daddr 198.18.0.0/15 reject",
      "add rule inet infinite out meta skuid 1201 ip daddr 127.0.0.1 tcp dport " + port + " reject",
    ]);
    assert.equal(calls.length, 6);
    assert.deepEqual(calls[5].user, account);
    assert.equal(calls[5].argv[0], process.execPath);
    assert.deepEqual(calls[5].argv.slice(-4), ["probe", port, "1201", "1202"]);
    assert.ok(calls.every(({ timeout }) => timeout > 0 && timeout <= 10_000));
  }
});

test("missing or ambiguous routing, any command failure, and any reachable endpoint fail closed", async () => {
  for (const table of ["", route + "0", route + "65536", route + "89xyz", route + "80\n" + route + "81"]) {
    const { calls, start } = guest({ table });
    await assert.rejects(start(), { message: "Sandbox lockdown failed" });
    assert.ok(!calls.some(c => c.input || c.user));
  }
  for (let fail = 1; fail <= 6; fail++) {
    const { calls, start } = guest({ fail });
    await assert.rejects(start(), { message: "Sandbox lockdown failed" });
    assert.equal(calls.length, fail);
  }
  for (const probe of ["", "[]", "[false,true,true]", "[true,false,true]", "[true,true,false]"]) {
    await assert.rejects(guest({ probe }).start(), { message: "Sandbox lockdown failed" });
  }
  let commands = 0;
  const unexpected = async () => { commands++; return ""; };
  for (const id of [0, -1, 1.5, NaN]) {
    await assert.rejects(lockdown({ ...account, uid: id }, performance.now() + 10000, unexpected), /lockdown failed/);
    await assert.rejects(lockdown({ ...account, gid: id }, performance.now() + 10000, unexpected), /lockdown failed/);
  }
  await assert.rejects(lockdown(account, performance.now() - 1, unexpected), /lockdown failed/);
  assert.equal(commands, 0);
});
