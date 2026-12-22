import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { FeedOpportunityDraft } from "@infinite/attention/feed";

export async function feedProvider() {
  const calls: { path?: string; body: string }[] = [];
  const reply: { oversized: boolean; picks: unknown; opportunity?: FeedOpportunityDraft; hold?: Promise<void> } = { oversized: false, picks: [1] };
  const provider = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", async () => {
      calls.push({ path: req.url, body });
      if (reply.hold) await reply.hold;
      if (res.destroyed) return;
      const text = JSON.stringify(body.includes('"name":"feed_post"') ? { sentences: reply.picks } : {
        ...(reply.opportunity && JSON.parse(body).text.format.name === "feed_suggestion" ? { opportunity: reply.opportunity } : {}),
        body: `Inspect the page boundary at step ${calls.length}.`,
        stance: calls.length === 2 ? "challenge" : "support", quotePostId: null, likes: [], follows: [],
      });
      res.setHeader("Content-Type", "application/json");
      if (reply.oversized) res.write(" ".repeat(256 * 1024));
      res.end(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] }));
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { calls, baseUrl, reply, async close() {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  } };
}
