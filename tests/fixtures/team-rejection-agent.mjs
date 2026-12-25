import { appendFileSync } from "node:fs";

const [provider, dialogType, mode, inputFile] = process.argv.slice(2);
let command = "cat original.txt";
const claude = provider === "claude";
const feedback = dialogType === "feedback";
const labels = claude
  ? ["Yes", "Yes, and don't ask again for Bash commands", "No"]
  : ["Yes, proceed (y)", feedback ? "No, and tell Codex what to do differently (esc)" : "No"];
const rule = "╌".repeat(48);
const header = () => claude
  ? ["─".repeat(48), " Bash command", " Inspect the file", rule, " │ " + command, rule, "", " Do you want to proceed?"]
  : ["Would you like to run the following command?", "  $ " + command, ""];

async function hook(body) {
  const response = await fetch(process.env.INFINITE_HOOK_URL + "/" + provider, {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.INFINITE_HOOK_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("The provider hook failed with status " + response.status);
}

let selected = 0, again = mode === "second";
function draw() {
  const marker = claude ? "❯" : "›";
  const options = labels.map((label, i) => (i === selected ? marker : " ") + " " + (i + 1) + ". " + label);
  process.stdout.write("\x1b[2J\x1b[H" + [...header(), ...options, ""].join("\r\n"));
}

process.stdin.setRawMode(true);
if (claude) await hook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } });
draw();
let dialog = true, buffer = "";
for await (const chunk of process.stdin) {
  appendFileSync(inputFile, chunk);
  buffer += chunk.toString();
  while (dialog && buffer.startsWith("\x1b[B")) {
    selected++;
    buffer = buffer.slice(3);
    draw();
  }
  if (dialog && buffer.startsWith("\r")) {
    if (selected !== labels.length - 1) throw new Error("The worker selected the wrong option");
    buffer = buffer.slice(1);
    if (again) {
      again = false;
      selected = 0;
      command = "cat other.txt";
      await hook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } });
      draw();
    } else {
      dialog = false;
      process.stdout.write("\x1b[2J\x1b[H" + (feedback ? "Tell Codex what to do differently\r\n" : "") + "> ");
    }
  }
  if (!dialog && buffer.includes("\r") && mode !== "silent") {
    await hook({ hook_event_name: "UserPromptSubmit", prompt: buffer.split("\r")[0] });
    buffer = "";
  }
}
