import type { Prompt } from "@infinite/attention";

export const sessionId = "11111111-1111-4111-8111-111111111111";
export const since = "2026-11-27T10:00:00.000Z";
export const prompt: Prompt = {
  id: 7, kind: "permission", title: "Do you want to proceed?", commandPanel: "claude-bash",
  detail: "Bash command\nCheck the report\n\npython3 check.py\n\nThis command requires approval",
  source: "screen", hash: "prompt-a", pinned: true, highlighted: 0, acceptsText: false,
  options: [
    { index: 0, role: "accept", label: "Yes" },
    { index: 1, role: "accept-always", label: "Yes, and don’t ask again for: python3 *" },
    { index: 2, role: "reject", label: "No" },
  ],
};
