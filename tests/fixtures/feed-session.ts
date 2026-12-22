import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { claimControl, waitFor, type Host } from "../helpers.js";

export const openCodeAgent = { command: process.execPath, args: [resolve("tests/fixtures/native-opencode.mjs")] };

export async function openCodeSession(host: Pick<Host, "fetchApi" | "origin" | "tokens">, title: string) {
  const id = randomUUID();
  const path = `/sessions/${id}`;
  const created = await host.fetchApi("/sessions", "owner", {
    requestId: id, provider: "opencode", title, projectId: "rehearsal", localUi: true, nativeArgs: [],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const native = await waitFor(async () => (await host.fetchApi(`${path}/native`)).body, body => Boolean(body?.sessionId));
  const { headers } = await claimControl(host as Host, id, "owner");
  return {
    id,
    async say(text: string) {
      const sent = await fetch(`${host.origin}/api${path}/opencode/session/${native.sessionId}/prompt_async`, {
        method: "POST",
        headers: { Authorization: `Bearer ${host.tokens.owner}`, ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ parts: [{ type: "text", text }] }),
      });
      assert.equal(sent.status, 204);
    },
  };
}
