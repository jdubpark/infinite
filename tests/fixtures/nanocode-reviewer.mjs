import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";

const [log, mode, original, command, ...argv] = process.argv.slice(2);
const describe = argv[0] === "--describe";
const stdin = describe ? undefined : JSON.parse(readFileSync(0, "utf8"));
const child = !describe && mode === "hang" ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" }) : undefined;
appendFileSync(log, JSON.stringify({
  copyName: basename(command), copyMode: statSync(command).mode & 0o777, copyDirectoryMode: statSync(dirname(command)).mode & 0o777,
  mode, argv, stdin, env: Object.keys(process.env), cwd: process.cwd(), files: readdirSync("."), pid: process.pid, child: child?.pid,
}) + "\n");
const print = event => console.log(JSON.stringify(event));

if (describe) {
  if (mode === "missing") process.exit(0);
  if (mode === "invalid") console.log("no description");
  else print({
    version: mode === "unsupported-version" ? 2 : 1,
    auth: mode === "wrong-auth" ? "api-key" : "chatgpt",
    tools: mode === "missing-tools" ? undefined : mode === "advertised-tools" ? ["shell"] : [],
  });
} else if (!child) {
  if (mode !== "missing-init") print({ type: "init", tools: mode === "offered" ? ["shell"] : [] });
  if (mode === "offer-event") print({ type: "tools_offered", names: ["shell"] });
  if (mode === "tool-use") print({ type: "tool_use", name: "shell" });
  if (mode === "malformed") console.log("truncated event");
  if (mode === "provider-error") print({ type: "provider_error" });
  if (mode === "mutate") appendFileSync(original, "\n");
  const text = JSON.stringify({
    verdict: "allow", noInterruptClass: true, note: "A routine check.",
    ...(mode === "clean" ? { code: null, interruptClass: null, repeats: null } : {}),
  });
  const result = {
    type: "result",
    text: mode === "fenced" ? "```json\n" + text + "\n```" : text,
    tool_calls: mode === "nonzero-count" ? 1 : mode === "missing-count" ? undefined : 0,
    usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 18, reasoning_output_tokens: 5 },
  };
  print(result);
  if (mode === "duplicate") print(result);
  if (mode === "late-tool") print({ type: "tool_use", name: "shell" });
  if (mode === "failed-exit") process.exitCode = 1;
}
