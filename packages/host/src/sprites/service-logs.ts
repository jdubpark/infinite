import { z } from "zod";

const log = z.discriminatedUnion("type", [
  z.object({ type: z.literal("log"), data: z.string() }),
  z.object({ type: z.literal("logs_status"), status: z.literal("complete") }),
]);

export async function readLogTail(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing Sprites service logs");
  let tail: Buffer = Buffer.alloc(0);
  let pending = "";
  let complete = false;
  const decoder = new TextDecoder();
  function consume(line: string) {
    if (!line.trim()) return;
    if (complete) throw new Error();
    const event = log.parse(JSON.parse(line));
    if (event.type === "logs_status") complete = true;
    else tail = Buffer.concat([tail, Buffer.from(event.data)]).subarray(-limit);
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      const lines = (pending + decoder.decode(value, { stream: !done })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) consume(line);
      if (pending.length > 4 * 1024 * 1024) throw new Error();
      if (done) break;
    }
    consume(pending);
    if (!complete) throw new Error();
    return tail.toString("utf8").replace(/fm2_[!-~]+|Bearer\s+\S+/gi, "[redacted]");
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new Error("Invalid Sprites API stream for service logs");
  }
}
