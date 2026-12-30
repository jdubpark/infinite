import { readFileSync, writeFileSync } from "node:fs";
import { WebSocket } from "ws";

const file = new URL(import.meta.url).searchParams.get("file");
const { send } = WebSocket.prototype;
const { setTimeout: start } = globalThis;
const drainPollMs = 20;
const held = [];
let closed = false;

WebSocket.prototype.send = function (...args) {
  if (closed) held.push(() => send.apply(this, args));
  else send.apply(this, args);
};
globalThis.setTimeout = (run, ms, ...rest) => {
  if (closed && ms === drainPollMs) writeFileSync(`${file}.waiting`, "");
  return start(run, ms, ...rest);
};
process.on("SIGUSR2", () => {
  const wanted = readFileSync(file, "utf8");
  closed = wanted === "close";
  if (!closed) for (const write of held.splice(0)) write();
  writeFileSync(file, `${wanted} done`);
});
