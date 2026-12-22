import { oneShotPermissionOption } from "@infinite/attention";
import { findSecret } from "./evidence/secret-scan.js";
import type { PermissionRequest, PermissionReviewContext } from "./permission-agent-types.js";
import { familyFromModel, familyOf } from "./permission-families.js";
import { taskText } from "./permission-session-requests.js";

export const DECISION_INPUT_VERSION = 1;

const SESSION_OPENING = taskText([""]);
const CREDENTIAL = /secret|credential|token|password|passwd|passphrase|bearer|api[ _-]?key|private[ _-]?key|auth|cookie|keychain|id_(?:rsa|ecdsa|ed25519)|\.(?:env|pem|key|p12|pfx)\b/i;
const IDENTIFIER = /[A-Za-z0-9_-]{24,}|\d{7,}|(?:\d+\.){3}\d+/;

function plainText(value: string, limit: number): boolean {
  return value.length <= limit && value.trim().length > 0 && /^[\p{L}\p{N} ,.'?!()_-]+$/u.test(value)
    && !/\.\.|\bwww\.|\btruncated\b/i.test(value);
}

function localPath(value: string): boolean {
  return !value.includes("..") && value.split("/").every(part => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part));
}

function singleField(input: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!input || Object.keys(input).length !== 1 || !Object.hasOwn(input, key)) return;
  const value = input[key];
  return typeof value === "string" && value.length <= 256 ? value : undefined;
}

function inspection({ tool, input, action, prompt }: PermissionRequest): boolean {
  const key = tool === "Read" ? "file_path" : "command";
  const value = singleField(input, key);
  if (!value) return false;
  if (prompt && (prompt.source !== "hook" || prompt.tool?.name !== tool || prompt.tool.inputComplete !== true
    || singleField(prompt.tool.input, key) !== value || oneShotPermissionOption(prompt) === undefined
    || prompt.detail !== undefined && prompt.detail !== value && prompt.detail !== action)) return false;
  if (tool === "Read") return localPath(value)
    && (action === `Read ${value}` || action === `Read ${JSON.stringify({ file_path: value })}`);
  if (tool !== "Bash" && tool !== "exec_command" || value !== action) return false;
  const match = /^(?:cat|du -sk|wc -l|stat -c %s|grep -n (?:[a-zA-Z]\w*|'[a-zA-Z]\w*:?')|rg --no-config -n [a-zA-Z]\w*) (\S+)$/.exec(value);
  return match !== null && localPath(match[1]);
}

export function decisionInput(request: PermissionRequest, context: PermissionReviewContext): { input: string; routineRead: boolean } | undefined {
  const { requester, shape, action, tool } = request;
  const family = familyOf(requester);
  if (typeof family !== "string" || family === "gemini" || family !== context.requesterFamily
    || requester.model !== undefined && familyFromModel(requester.model) !== family) return;
  if (context.canAllow !== true
    || context.direction !== undefined || context.raised.length || context.openRejects.length || context.evidenceRejects.length
    || shape.completeEvidence !== true || shape.oneShotAccept !== true || shape.oneShotReject !== true
    || shape.persistentOnly !== false || shape.trustPrompt !== false
    || request.destructive !== undefined || request.evidence !== undefined || request.deliveryCommands !== undefined
    || !requester.sessionRoot.startsWith("/") || /\/(?:\.{1,2})?(?:\/|$)/.test(requester.sessionRoot) || !inspection(request)) return;

  const { title, text } = requester.task;
  const body = requester.kind === "session" && text.startsWith(SESSION_OPENING) ? text.slice(SESSION_OPENING.length) : text;
  if (!plainText(title, 160) || !plainText(body, 512)) return;
  const packet = { task: { title, text: body }, tool, action };
  if (findSecret(packet, { token: "", url: "" }) || [title, body, action].some(value => CREDENTIAL.test(value) || IDENTIFIER.test(value))) return;
  return { input: JSON.stringify(packet), routineRead: true };
}
