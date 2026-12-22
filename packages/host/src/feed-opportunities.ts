import { createHash } from "node:crypto";
import { matchDestructive } from "@infinite/attention";
import { FEED_MAX_POST_LENGTH, type FeedOpportunity, type FeedOpportunityDraft, type FeedPost } from "@infinite/attention/feed";
import { sensitiveFeedText } from "./feed-runner.js";
import { feedWorkStatus } from "./feed-voice.js";

export function unsafeOpportunityText(text: string): boolean {
  return sensitiveFeedText(text) || Boolean(matchDestructive(text))
    || /[\\/@`]|\p{Cf}|\b(?:sensitive text withheld|redacted)\b/iu.test(text)
    || /(?:secret|token|credential|password|passwd|pwd|authorization|api[ _-]?key)["']?\s*[:=]\s*\S|\b(?:\d{1,3}\.){3}\d{1,3}\b/i.test(text);
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase()
    .replace(/\b\d{4}-\d\d-\d\d(?:t\d\d:\d\d[^ ]*)?|\b\d\d?:\d\d(?::\d\d)?\b/g, " ")
    .replace(/\b(?:at )?(?:revision|rev|round|attempt|run|step|task)\s*#?\d+\b|\b[\da-f]{12,64}\b|#\d+\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function summary(post: FeedPost, title: string): string {
  if (post.linkedEntity?.kind !== "team" || post.authority === "host-receipt" || /#team$/.test(post.body)) return "";
  const prefix = title + " · ";
  const body = post.body.startsWith(prefix) ? post.body.slice(prefix.length) : post.body;
  const entry = body.replace(/\s+#[\w-]+$/, "").trim();
  if (body.endsWith("#report")) return entry.replace(/^(?:result|review|findings|plan|blocked|delivery|pull-request): /, "");
  return entry.replace(/^owner steering: /, "");
}

function propose(title: string, detail: string, post: FeedPost, done: boolean): FeedOpportunityDraft | undefined {
  const topic = `"${title}"`;
  const context = `${title} ${detail}`;
  const followUp = detail.match(/\b(?:next(?: steps?)?|follow[- ]?up|feature(?: idea| request)?|idea|proposal):\s*([^.!?…]{5,120})(?:[.!?]|$)/i)?.[1];
  if (followUp && /^(?:check|compare|confirm|measure|profile|reproduce|test|trace|verify) [\p{L}\p{N}(),'’" -]+$/iu.test(followUp)) return {
    kind: "question",
    question: `What would the proposed check tell us about ${topic}?`,
    benefit: "A measured result could settle whether the change needs more work.",
    nextStep: `Write down the expected result, then ${followUp[0].toLowerCase()}${followUp.slice(1)}. Compare it with what happens.`,
  };
  const request = (followUp ?? detail).match(/(?:^|\bwe (?:could|should) )((?:add|allow|let|offer|show|support|enable) [^.!?…]{4,112})(?:[.!?]|$)/i)?.[1];
  if (request && !/\b(?:tests?|checks?|metrics?|logging|index|cache|coverage)\b/i.test(request)) return {
    kind: "feature",
    question: `Should we ${request[0].toLowerCase()}${request.slice(1)}?`,
    benefit: `A trial could reveal a shorter way through ${topic}.`,
    nextStep: "Walk through one real example with and without the proposed option. Compare the choices people have to make.",
  };
  if (/\b(?:slow(?:er|ly)?|latency|performance|bottleneck|p95|p99|\d+(?:\.\d+)?\s*(?:ms|seconds?))\b/i.test(context)) return {
    kind: "improvement",
    question: `Where does ${topic} spend the most time?`,
    benefit: "Timing each stage could identify the change most likely to shorten the wait.",
    nextStep: "Trace one input on a cold run and a repeat run. Change the slowest step in isolation and compare both timings.",
  };
  if (/\b(?:retries|retry|duplicate[ds]?|reconnect|replay|idempotenc[ey])\b/i.test(context)) return {
    kind: "improvement",
    question: `Can a retry repeat work in ${topic}?`,
    benefit: "A second attempt could recover the first result without applying the same action twice.",
    nextStep: "In a test, drop the response after the first write. Retry the same request and count the stored changes.",
  };
  if (/\b(?:accessibility|screen reader|keyboard|focus order|tab order)\b/i.test(context)) return {
    kind: "improvement",
    question: `Can someone finish ${topic} using only the keyboard?`,
    benefit: "Predictable focus could help people continue after a screen changes.",
    nextStep: "Trace the tab order through one task, including an error. Check whether focus reaches the control that fixes it.",
  };
  if (/\b(?:fail(?:s|ed|ure)?|crash(?:es|ed)?|broken|flaky|timeout|intermittent)\b/i.test(detail)
      && !/\b(?:fixed|resolved|no longer|no failures?)\b/i.test(detail)) return {
    kind: "question",
    question: `What triggers the reported problem in ${topic}?`,
    benefit: "A repeatable example could become a regression check.",
    nextStep: "Replay the reported case in isolation. Change one input at a time and keep the smallest case that still fails.",
  };
  if (/\b(?:search(?:es)?|filters?|pagination|query results)\b/i.test(context) && !/new matches|since the last visit/i.test(context)) return {
    kind: "feature",
    question: `Could ${topic} highlight new matches since the last visit?`,
    benefit: "Someone repeating a search could review just the changes.",
    nextStep: "Try the same query against two snapshots. Mark new matches and check what happens when existing results change order.",
  };
  if (/\b(?:exports?|exporting|downloads?|csv)\b/i.test(context) && !/preview/i.test(context)) return {
    kind: "feature",
    question: `Could ${topic} offer a preview before download?`,
    benefit: "People could catch a missing field or a wrong selection before creating the file.",
    nextStep: "Mock up a preview using a sample selection. Compare what it shows with the file produced for the same selection.",
  };
  if (/\b(?:notifications?|alerts?|reminders?)\b/i.test(context) && !/digest|grouped|batch/i.test(context)) return {
    kind: "feature",
    question: `Could ${topic} group repeated updates into one digest?`,
    benefit: "People could catch up on changes without opening each alert.",
    nextStep: "Group a sample of related updates by subject. Keep time-sensitive items separate and compare what a reader sees.",
  };
  if (/\b(?:forms?|drafts?|onboarding|checkout|uploads?|imports?|wizard)\b/i.test(context) && !/resume|restore/i.test(context)) return {
    kind: "feature",
    question: `Could people resume ${topic} after an interruption?`,
    benefit: "People could keep their place without repeating earlier steps.",
    nextStep: "Interrupt the flow halfway through. Prototype a return to the last safe step and verify which values should stay private.",
  };
  if (/\b(?:unverified|untested|not (?:yet )?(?:tested|verified|checked)|missing coverage|no tests?)\b/i.test(detail)
      || / · result: .+ #report$/.test(post.body)) return {
    kind: "question",
    question: `Which example would independently verify the report on ${topic}?`,
    benefit: "A test based on the original behavior could catch a regression even if the implementation changes.",
    nextStep: "Pick one outcome from the report. Run the same input before and after the change and compare the observed outputs.",
  };
  if (/^(?:add|build|enable|implement|improve|introduce|redesign|simplify|support) \S+ /i.test(title) || done
      || /(?: · | is )(?:ready for review|merged|achieved) at revision \d+\. #(?:team|goal)$/.test(post.body)) return {
    kind: "question",
    question: `Which step could someone skip with ${topic}?`,
    benefit: "A side-by-side trial could reveal whether the change saves effort or moves it to another step.",
    nextStep: "Choose one task the change affects. Walk through both versions and compare how many actions it takes to get the same result.",
  };
}

function usableDraft(draft: FeedOpportunityDraft): boolean {
  const fields = [draft.question, draft.benefit, draft.nextStep];
  return fields.every(text => text.trim() && !unsafeOpportunityText(text))
    && draft.question.length + draft.nextStep.length + 2 <= 350
    && fields.join(" ").length <= FEED_MAX_POST_LENGTH;
}

export function deriveOpportunities(
  sources: readonly FeedPost[],
  projects: readonly { id: string; name: string }[],
  drafts: ReadonlyMap<string, FeedOpportunityDraft> = new Map(),
): FeedOpportunity[] {
  const names = new Map(projects.map(project => [project.id, project.name]));
  const byTopic = new Map<string, { item: FeedOpportunity; score: number; index: number }>();
  for (const [index, post] of sources.entries()) {
    const link = post.linkedEntity;
    if (!link || !("projectId" in link) || !link.projectId || !link.label) continue;
    const projectId = link.projectId;
    const projectName = names.get(projectId);
    const title = link.label.trim();
    if (!projectName || [projectName, title, post.body].some(unsafeOpportunityText)) continue;
    if (/#(?:integration|check|provider-limit|spinner-only|stalled)$/.test(post.body) || / · owner answer:/i.test(post.body)) continue;
    const status = post.authority === "host-receipt" ? feedWorkStatus(post.body) : undefined;
    if (link.kind === "team" && post.authority === "host-receipt" && !status && !/#team$/.test(post.body)) continue;
    const topic = normalize(title).replace(/^(?:improve|implement|add|fix|review|audit) /, "");
    if (!/\p{L}{2}/u.test(topic) || /^(?:new )?(?:team|goal|session|task|work|demo|codex|claude|opencode|gemini)$/.test(topic)) continue;
    if (topic === normalize(projectId) || topic === normalize(projectName)
        || /^(?:system job|scheduled job|heartbeat|health check|housekeeping|maintenance|dependency update)\b/.test(topic)) continue;

    const key = JSON.stringify([projectId, topic]);
    const detail = summary(post, title);
    const evidence = normalize(detail);
    const priority = evidence ? 2 : 0;
    const previous = byTopic.get(key);
    if (previous && previous.score >= priority) continue;
    const draft = drafts.get(post.id);
    const useDraft = draft && usableDraft(draft);
    const idea = useDraft ? draft : propose(title, detail, post, status === "ready-for-review" || status === "merged" || status === "achieved");
    if (!idea || (!useDraft && !usableDraft(idea))) continue;
    const id = createHash("sha256").update(JSON.stringify([projectId, topic, evidence])).digest("hex");
    const { kind, question, benefit, nextStep } = idea;
    const source = { postId: post.id, authority: post.authority, body: post.body, createdAt: post.createdAt };
    const item = { id, projectId, projectName, kind, question, benefit, nextStep, source };
    byTopic.set(key, { item, score: priority + (useDraft ? 1 : 0), index });
  }
  const seen = new Set<string>();
  const ranked = [...byTopic.values()].sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked.map(row => row.item).filter(item => {
    const key = JSON.stringify([item.projectId, normalize(item.question)]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
