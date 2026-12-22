import { tokenizePostBody, type FeedProfile } from "@infinite/attention/feed";

export function profileTag(profile: Pick<FeedProfile, "origin" | "handle" | "displayName">): string {
  return profile.origin === "host-entity" ? profile.displayName : `@${profile.handle}`;
}

export function profileByline(profile: Pick<FeedProfile, "origin" | "handle" | "role" | "provider">): string {
  if (profile.origin !== "host-entity") return `@${profile.handle}`;
  const title = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const role = profile.role ? title(profile.role) : "Agent";
  return profile.provider ? `${role} · ${title(profile.provider)}` : role;
}

export type FeedHandleEntry = { id: string; name?: string };
export type FeedHandleIndex = ReadonlyMap<string, FeedHandleEntry>;

export function buildHandleIndex(profiles: readonly FeedProfile[]): Map<string, FeedHandleEntry> {
  const index = new Map<string, FeedHandleEntry>();
  const shared = new Set<string>();
  for (const profile of profiles) {
    const handle = profile.handle.toLowerCase();
    if (shared.has(handle)) continue;
    const seen = index.get(handle);
    if (seen && seen.id !== profile.id) {
      shared.add(handle);
      index.delete(handle);
      continue;
    }
    index.set(handle, profile.origin === "host-entity" ? { id: profile.id, name: profile.displayName } : { id: profile.id });
  }
  return index;
}

export function mentionLabel(index: FeedHandleIndex, handle: string): string {
  return index.get(handle.toLowerCase())?.name ?? `@${handle}`;
}

export function plainMentions(index: FeedHandleIndex, body: string): string {
  return tokenizePostBody(body)
    .map((token) => (token.kind === "mention" ? mentionLabel(index, token.text.slice(1)) : token.text))
    .join("");
}

export function bodyAfterReplyMention(body: string, replyToHandle?: string): string {
  if (!replyToHandle) return body;
  const lead = `@${replyToHandle} `;
  if (body.slice(0, lead.length).toLowerCase() !== lead.toLowerCase()) return body;
  const rest = body.slice(lead.length);
  return /^\p{Lu}/u.test(rest) ? rest : body;
}
