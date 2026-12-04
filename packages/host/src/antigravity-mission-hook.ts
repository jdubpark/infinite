import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

const pathArguments = new Map([
  ["read_file", "Path"], ["view_file", "AbsolutePath"],
  ["list_dir", "DirectoryPath"], ["list_directory", "DirectoryPath"],
  ["grep_search", "SearchPath"], ["find_by_name", "SearchDirectory"],
]);
let allowed = false;
try {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 512 * 1024) throw new Error();
  }
  const { hookEventName, toolCall } = JSON.parse(input);
  if (hookEventName === "PreToolUse") {
    const args = toolCall.args;
    const field = pathArguments.get(toolCall.name);
    if (toolCall.name === "mcp_infinite-team_infinite_team_mission_report" ||
      (toolCall.name === "call_mcp_tool" && args?.ServerName === "infinite-team_infinite_team" && args.ToolName === "mission_report")) allowed = true;
    else if (field && typeof args?.[field] === "string" && isAbsolute(args[field])) {
      const target = realpathSync(args[field]);
      allowed = process.argv.slice(2).some(root => {
        const path = relative(root, target);
        return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
      });
    }
  }
} catch {}
process.stdout.write(JSON.stringify(allowed ? { decision: "allow" } : {
  decision: "deny", reason: "This mission permits only reads of assigned repositories and its mission report.",
}) + "\n");
