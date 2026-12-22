const PARTY = /\s*(?:[\u2728\u2B50\u{1F31F}\u{1F37E}\u{1F386}-\u{1F38A}\u{1F3C6}\u{1F44F}\u{1F4AA}\u{1F4AB}\u{1F4AF}\u{1F525}\u{1F64C}\u{1F680}\u{1F942}\u{1F973}][\uFE0F\u{1F3FB}-\u{1F3FF}]?\s*)+/gu;
const DASH = /\s*(?:\u2014+\s*)+|\s+\u2013\s+/gu;
const QUOTE = /[\u2018-\u201F]/g;
const CODE = /`+[^`]*`+/g;
const CLOSING = /[.,;:!?)\]]/;
const FILE = /[\p{L}\p{N}][._/\\][\p{L}\p{N}]|(?:^|\s)[~.]{0,2}[/\\][\p{L}\p{N}_]/u;

type Swap = (match: string, offset: number, whole: string) => string;

function straight(text: string): string {
  return text.replace(/[\u201C-\u201F]/g, '"').replace(/[\u2018-\u201B]/g, "'");
}

function outsideCode(text: string, pattern: RegExp, swap: Swap): string {
  const code: [number, number][] = [];
  text.replace(CODE, (span: string, offset: number) => {
    code.push([offset, offset + span.length]);
    return span;
  });
  return text.replace(pattern, (match: string, offset: number, whole: string) =>
    code.some(([start, end]) => offset < end && offset + match.length > start) ? match : swap(match, offset, whole));
}

function token(whole: string, offset: number, length: number): string {
  let start = offset;
  while (start > 0 && offset - start < 80 && /\S/.test(whole[start - 1] ?? "")) start--;
  const close = offset + length;
  let end = close;
  while (end < whole.length && end - close < 80 && /\S/.test(whole[end] ?? "")) end++;
  return `${whole.slice(start, offset)} ${whole.slice(close, end)}`;
}

export function plainPunctuation(text: string): string {
  const quoted = outsideCode(text, QUOTE, straight);
  const calm = outsideCode(quoted, PARTY, (match, offset, whole) => {
    const before = whole[offset - 1];
    const after = whole[offset + match.length];
    return before === undefined || after === undefined || /[(\[]/.test(before) || CLOSING.test(after) ? "" : " ";
  });
  return outsideCode(calm, DASH, (match, offset, whole) => {
    const before = whole[offset - 1] ?? "";
    const after = whole[offset + match.length] ?? "";
    if (/\d/.test(before) && /\d/.test(after)) return match;
    if (!/\s/.test(match) && FILE.test(token(whole, offset, match.length))) return match;
    if (!before || !after || CLOSING.test(after)) return "";
    if (/[.,;:!?(\[]/.test(before)) return /\s/.test(match) ? " " : "";
    return ", ";
  });
}

const PRAISE = "great|good|excellent|fantastic|wonderful|awesome|amazing|nice|brilliant|perfect|lovely|superb";
const HELP = "help|assist|make|adjust|change|iterate|clarify|elaborate|explain|dig|look|take|add|expand|revise|tweak|walk|answer|provide|continue|discuss|review|follow";
const EMPTY: readonly RegExp[] = [
  new RegExp(`^(?:(?:what|that's|that is|this is) an? )?(?:really |very )?(?:${PRAISE}|interesting|fair|valid|sharp) (?:question|point|catch|idea|call|suggestion|observation|find|spot|news|work|job)$`),
  new RegExp(`^(?:${PRAISE}|sweet|cool|neat)$`),
  /^(?:yes, )?you(?:'re| are) (?:absolutely |totally |completely |exactly |entirely |quite |so )?(?:right|correct)$/,
  /^(?:absolutely|certainly|sure|sure thing|of course|got it|understood|sounds good|no problem|will do|on it|makes sense|fair enough)$/,
  /^(?:and )?(?:that's|that is) (?:it|all|everything)(?: for now)?$/,
  /^(?:all |task |work |job )?(?:done|finished|complete|completed)$/,
  /^all (?:set|good|sorted)$/,
  /^(?:voil[a\u00E0]|ta-?da|boom|there (?:you|we) (?:go|have it))$/,
  /^here(?:'s| is) (?:the thing|what i mean)$/,
  /^(?:let me be (?:clear|honest|direct)|i'll be honest|to be honest)$/,
  /^let me (?:explain|elaborate|break (?:it|this|that) down|walk you through (?:it|this|that|the (?:changes|details|fix)))$/,
  /^let's (?:dive|dig|jump) in$/,
  /^here(?:'s| is| are)(?: a| an| the| my)?(?: quick| brief| short| high-level| full| complete| detailed)? (?:summary|overview|recap|rundown|breakdown|list)(?: of (?:what (?:i|we)(?: have|'ve)? (?:did|done|changed|found|made|fixed|implemented|learned|updated)|(?:the|my|our) (?:changes|work|results|fix|fixes|findings|updates)))?$/,
  /^here(?:'s| is) what (?:i|we)(?: have|'ve)? (?:did|done|changed|found|made|fixed|implemented|learned|updated)$/,
  /^here(?:'s| is| are) (?:the|my|a|an)(?: [a-z]+){0,2} (?:code|implementation|version|file|diff|patch|plan|output|results?|changes|fix|solution|details|steps|answer)$/,
  /^(?:please |just )?let me know(?: (?:if (?:you|there(?:'s| is| are)|anything|so)\b[^.!?]*|what you think|your thoughts|how (?:it|that|this) (?:goes|works|looks)[^.!?]*))?$/,
  /^(?:i )?hope (?:this|that|it) helps(?: you)?(?: out)?$/,
  new RegExp(`^(?:i'm |i am |i'd be |i would be |we're |we are )?(?:always |more than )?(?:happy|glad) to (?:${HELP})(?: [^.!?]*)?$`),
  /^feel free to (?:reach out|ask|ping|let me know|follow up|tell me)(?: [^.!?]*)?$/,
  /^(?:please )?(?:don't|do not) hesitate to(?: [^.!?]*)?$/,
  /^if you(?: have| need| want| would like|'d like) [^.!?]*(?:let me know|just ask|feel free to ask|reach out|i'm here|i can help|i'm happy to help)[^.!?]*$/,
  /^(?:is there )?anything else(?: (?:you(?:'d| would)? (?:like|want|need)|i can (?:do|help)|i should (?:do|check|cover))[^.!?]*)?\?$/,
  /^i'm here (?:if you need|to help|whenever you|should you)(?: [^.!?]*)?$/,
  /^(?:happy coding|good luck|enjoy)$/,
];
const RECAP = /^(?:in summary|in conclusion|in short|in closing|to summari[sz]e|to sum up|to recap|to conclude|overall|all in all|ultimately)(?:[,:]? (.+))?$/;
const COMPLETE = /^(?:everything|it all|all(?: of)? (?:it|this|that)|all(?: of)?(?: the)? (?:work|tasks|changes|steps|items)|the (?:task|work|job|implementation|change|feature|request|fix)|it|this|that|we|i)(?:'s|'re|'m| is| are| am| has been| have been)(?: now| all| fully)* (?:complete|completed|done|finished|ready|in place|set|implemented|good to go|working as expected)$/;

export const failureWords: readonly string[] = [
  "fail\\w*", "error\\w*", "broken", "crash\\w*", "bug\\w*", "regress\\w*", "revert\\w*", "timed out", "timeout\\w*", "block(?:ed|er|ers|s)?",
  "wrong", "incorrect", "unable", "cannot", "can't", "missing", "incomplete", "untested", "unverified", "flaky", "partial\\w*", "skip(?:ped|s)?",
  "hung", "hangs?", "hanging", "stuck", "stall\\w*", "leak\\w*", "corrupt\\w*",
];
const SUBSTANCE = new RegExp(`\\d|(?<![\\p{L}\\p{N}_])(?:but|however|although|though|except|unless|yet|${failureWords.join("|")})(?![\\p{L}\\p{N}_])`, "u");

export function emptySentence(sentence: string): boolean {
  const text = plainPunctuation(sentence).toLowerCase().replace(/^[\s"'(*_]+|[\s"')*_.!\u2026:;,]+$/g, "").replace(/\s+/g, " ");
  if (SUBSTANCE.test(text)) return false;
  if (EMPTY.some(pattern => pattern.test(text))) return true;
  const recap = RECAP.exec(text);
  return recap !== null && (!recap[1] || COMPLETE.test(recap[1]) || emptySentence(recap[1]));
}

const WORDS: Record<string, string> = {
  additionally: "additionally",
  delve: "delv(?:e[sd]?|ing)",
  foster: "foster(?:s|ed|ing)?",
  leverage: "leverag(?:e[sd]?|ing)",
  utilize: "utili[sz](?:e[sd]?|ing)",
  facilitate: "facilitat(?:e[sd]?|ing)",
  empower: "empower(?:s|ed|ing|ment)?",
  enhance: "enhanc(?:e[sd]?|ing)",
  streamline: "streamlin(?:e[sd]?|ing)",
  showcase: "showcas(?:e[sd]?|ing)",
  robust: "robust(?:ly|ness)?",
  crucial: "crucial(?:ly)?",
  pivotal: "pivotal",
  vibrant: "vibrant(?:ly)?",
  "cutting-edge": "cutting[- ]edge",
  "paradigm shift": "paradigm[- ]shifts?",
  "game changer": "game[- ]chang(?:ers?|ing)",
  tapestry: "tapestr(?:y|ies)",
  testament: "testaments?",
  multifaceted: "multi-?faceted",
  meticulous: "meticulous(?:ly)?",
  intricate: "intrica(?:te(?:ly)?|cy|cies)",
  paramount: "paramount",
  transformative: "transformative",
  embark: "embark(?:s|ed|ing)?",
  supercharge: "supercharg(?:e[sd]?|ing)",
  "ever-evolving": "ever[- ]evolving",
  "north star": "north[- ]stars?",
  flywheel: "flywheels?",
};
const PHRASES: Record<string, string> = {
  "hype phrase": "this is huge|this changes everything",
  "importance puffery": "stands? as a testament|marks? an? (?:pivotal|significant|major|key|defining) (?:moment|milestone|shift|step)|plays? an? (?:vital|crucial|key|pivotal|significant|critical|central) role|solidif(?:y|ies|ied|ying) (?:its|their|our|the) position",
  "weasel attribution": "experts (?:agree|say|believe|recommend)|studies (?:show|suggest|have shown)|industry reports? suggests?|many (?:argue|believe)|widely regarded as",
  "setup phrase": "here(?:'s| is) the thing|here(?:'s| is) what i mean|let me be clear|i'll be honest|the uncomfortable truth is|here(?:'s| is) what (?:nobody|no one) tells you|what (?:most|many) people (?:get wrong|miss|skip|overlook)|the part (?:most people|everyone|nobody) (?:skips?|miss(?:es)?|overlooks?)|what if i told you|plot twist|let that sink in",
  "chatbot residue": "great question|you(?:'re| are) absolutely (?:right|correct)|i hope (?:this|that) helps|let me know if you|happy to help|feel free to (?:reach out|ask)|(?:don't|do not) hesitate to",
};
const TELLS: readonly [string, RegExp][] = Object.entries({ ...WORDS, ...PHRASES })
  .map(([name, source]): [string, RegExp] => [name, new RegExp(`(?<![\\p{L}\\p{N}_./-])(?:${source})(?![\\p{L}\\p{N}_]|[./][\\p{L}\\p{N}])`, "iu")]);

export const stockWords: readonly string[] = Object.keys(WORDS);

export function stockTells(text: string): string[] {
  const open = straight(text).replace(/"[^"\n]*"/g, " ").replace(/\s+/g, " ");
  return TELLS.filter(([, pattern]) => pattern.test(open)).map(([name]) => name);
}
