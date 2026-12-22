import assert from "node:assert/strict";
import test from "node:test";
import {
  FACE_EYES,
  FACE_HEADS,
  FACE_MOUTHS,
  FACE_PALETTES,
  FACE_TOPS,
  agentFaceTraits,
  feedColors,
  type FeedColors,
  type FeedScheme,
} from "../apps/mobile/src/features/feed/look.ts";
import {
  bodyAfterReplyMention,
  buildHandleIndex,
  mentionLabel,
  plainMentions,
  profileByline,
  profileTag,
} from "../apps/mobile/src/features/feed/names.ts";

type Rgb = readonly [number, number, number];

function parse(color: string): { rgb: Rgb; alpha: number } {
  if (color.startsWith("#")) {
    return { rgb: [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16)) as unknown as Rgb, alpha: 1 };
  }
  const parts = color.match(/[\d.]+/g)!.map(Number);
  return { rgb: [parts[0]!, parts[1]!, parts[2]!], alpha: parts[3] ?? 1 };
}

function over(color: string, under: Rgb): Rgb {
  const { rgb, alpha } = parse(color);
  return rgb.map((channel, index) => channel * alpha + under[index]! * (1 - alpha)) as unknown as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map(channel => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(ink: Rgb, surface: Rgb): number {
  const [light, dark] = [luminance(ink), luminance(surface)].sort((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

const SCHEMES: readonly FeedScheme[] = ["light", "dark"];
type Key = keyof FeedColors;
const SURFACES: readonly Key[] = ["canvas", "surface", "surfaceElevated", "input"];
const ACCENT_TEXT: readonly Key[] = ["blue", "repost", "like", "fight", "goldInk", "amber"];
const CHIP_TEXT: readonly Key[] = ["repost", "goldInk", "amber", "secondary"];
const STATE_MARKS: readonly Key[] = ["repost", "gold", "fight"];

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function profileIds(count: number, seed: number): string[] {
  const next = seeded(seed);
  return Array.from({ length: count }, () =>
    Array.from({ length: 32 }, () => Math.floor(next() * 16).toString(16)).join(""));
}

const faceKey = (seed: string) => {
  const { palette, head, top, eyes, mouth, cheeks } = agentFaceTraits(seed);
  return [FACE_PALETTES.indexOf(palette), head, top, eyes, mouth, cheeks].join("/");
};

test("the light and the dark Feed palette define the same colours, each as hex or rgba", () => {
  assert.deepEqual(Object.keys(feedColors.light).sort(), Object.keys(feedColors.dark).sort());
  for (const scheme of SCHEMES) {
    for (const [name, value] of Object.entries(feedColors[scheme])) {
      assert.match(value, /^#[0-9A-Fa-f]{6}$|^rgba\(\d{1,3},\d{1,3},\d{1,3},[01](?:\.\d+)?\)$/, `${scheme}: ${name}`);
    }
  }
});

test("the listed Feed text and surface pairs meet their contrast floors in the light and the dark palette", () => {
  for (const scheme of SCHEMES) {
    const colors = feedColors[scheme];
    const solid = (key: Key) => parse(colors[key]).rgb;
    const expect = (floor: number, name: string, ink: Rgb, surface: Rgb) => {
      const ratio = contrast(ink, surface);
      assert.ok(ratio >= floor, `${scheme}: ${name} is ${ratio.toFixed(2)}, below ${floor}`);
    };
    for (const surface of SURFACES) {
      expect(7, `ink on ${surface}`, solid("ink"), solid(surface));
      expect(4.5, `secondary on ${surface}`, solid("secondary"), solid(surface));
    }
    for (const accent of ACCENT_TEXT) expect(4.5, `${accent} text on canvas`, solid(accent), solid("canvas"));
    for (const chip of CHIP_TEXT) expect(4.5, `${chip} chip text on surface`, solid(chip), solid("surface"));
    expect(4.5, "blue on a selected pill", solid("blue"), over(colors.blueTint, solid("canvas")));
    expect(4.5, "goldInk on a selected project pill", solid("goldInk"), over(colors.goldTint, solid("canvas")));
    expect(7, "ink on an alert box", solid("ink"), over(colors.fightTint, solid("surface")));
    expect(4.5, "onInk on an ink pill", solid("onInk"), solid("ink"));
    expect(4.5, "onGold on a gold seal", solid("onGold"), solid("gold"));
    expect(3, "onAccent label on a blue button", solid("onAccent"), solid("blue"));
    expect(3, "onAccent label on a pressed blue button", solid("onAccent"), solid("bluePressed"));
    for (const mark of STATE_MARKS) expect(3, `${mark} mark on canvas`, solid(mark), solid("canvas"));
  }
});

test("one agent id always gives the same face, and 600 sampled ids give at least 570 distinct faces", () => {
  const ids = profileIds(600, 20261221);
  for (const id of ids.slice(0, 50)) assert.deepEqual(agentFaceTraits(id), agentFaceTraits(id));
  const faces = ids.map(faceKey);
  assert.ok(new Set(faces).size >= 570, `600 agents share ${new Set(faces).size} faces`);
  const seen = ids.map(agentFaceTraits);
  for (const [name, all, used] of [
    ["palette", FACE_PALETTES.length, new Set(seen.map(face => face.palette)).size],
    ["head", FACE_HEADS.length, new Set(seen.map(face => face.head)).size],
    ["top", FACE_TOPS.length, new Set(seen.map(face => face.top)).size],
    ["eyes", FACE_EYES.length, new Set(seen.map(face => face.eyes)).size],
    ["mouth", FACE_MOUTHS.length, new Set(seen.map(face => face.mouth)).size],
  ] as const) {
    assert.equal(used, all, `${name}: ${used} of ${all} variants appear`);
  }
  for (const [name, values, variants] of [
    ["palette", seen.map(face => FACE_PALETTES.indexOf(face.palette)), FACE_PALETTES.length],
    ["top", seen.map(face => FACE_TOPS.indexOf(face.top)), FACE_TOPS.length],
    ["eyes", seen.map(face => FACE_EYES.indexOf(face.eyes)), FACE_EYES.length],
  ] as const) {
    const counts = Array.from({ length: variants }, (_, index) => values.filter(value => value === index).length);
    const expected = ids.length / variants;
    assert.ok(Math.max(...counts) <= expected * 1.6 && Math.min(...counts) >= expected * 0.5, `${name} counts ${counts.join(",")}`);
  }
  const neighbours = ids.slice(0, 200).filter(id => {
    const last = id.at(-1)!;
    return faceKey(id) !== faceKey(id.slice(0, -1) + (last === "0" ? "1" : "0"));
  });
  assert.ok(neighbours.length >= 190, `${neighbours.length} of 200 ids that differ in one character get a different face`);
  assert.doesNotThrow(() => agentFaceTraits(""));
});

test("every face palette keeps a 3 to 1 contrast between the features and the body", () => {
  for (const [index, palette] of FACE_PALETTES.entries()) {
    const ratio = contrast(parse(palette.ink).rgb, parse(palette.body).rgb);
    assert.ok(ratio >= 3, `face palette ${index}: ink on body is ${ratio.toFixed(2)}`);
    const edge = contrast(parse(palette.body).rgb, parse(palette.bg).rgb);
    assert.ok(edge >= 1.4, `face palette ${index}: body on background is ${edge.toFixed(2)}`);
  }
});

test("the Feed names a host agent by its title and role, and keeps handles for the owner and personas", () => {
  const session = { id: "session:3fa94bc210", origin: "host-entity", handle: "session_3fa94bc210", displayName: "Fix login redirect loop", role: "session", provider: "claude" } as const;
  const member = { id: "team:1:reviewer", origin: "host-entity", handle: "reviewer_8d31a509cd", displayName: "Review theme tokens", role: "reviewer" } as const;
  const persona = { id: "persona:skeptic", origin: "swarm-persona", handle: "test_skeptic", displayName: "Test Skeptic", role: "critic" } as const;
  const owner = { id: "owner", origin: "owner", handle: "you", displayName: "You", role: "owner" } as const;

  assert.equal(profileByline(session), "Session · Claude");
  assert.equal(profileByline(member), "Reviewer");
  assert.equal(profileByline(persona), "@test_skeptic");
  assert.equal(profileByline(owner), "@you");
  assert.equal(profileTag(session), "Fix login redirect loop");
  assert.equal(profileTag(persona), "@test_skeptic");

  assert.equal(mentionLabel(new Map(), "session_3fa94bc210"), "@session_3fa94bc210");
  const index = buildHandleIndex([session, session, member, persona, owner] as never);
  assert.deepEqual(index.get("session_3fa94bc210"), { id: "session:3fa94bc210", name: "Fix login redirect loop" });
  assert.deepEqual(index.get("test_skeptic"), { id: "persona:skeptic" });
  assert.equal(mentionLabel(index, "Session_3FA94BC210"), "Fix login redirect loop");
  assert.equal(mentionLabel(index, "test_skeptic"), "@test_skeptic");
  assert.equal(mentionLabel(index, "nobody_here"), "@nobody_here");

  const twin = { ...session, id: "session:other", displayName: "Another session" };
  const shared = buildHandleIndex([session, twin, session] as never);
  assert.equal(shared.get("session_3fa94bc210"), undefined);
  assert.equal(mentionLabel(shared, "session_3fa94bc210"), "@session_3fa94bc210");

  assert.equal(
    plainMentions(index, "@session_3fa94bc210 and @test_skeptic disagree about #tests, mail a@session_3fa94bc210"),
    "Fix login redirect loop and @test_skeptic disagree about #tests, mail a@session_3fa94bc210",
  );
  assert.equal(bodyAfterReplyMention("@session_3fa94bc210 Does it fail?", "session_3fa94bc210"), "Does it fail?");
  assert.equal(bodyAfterReplyMention("@Session_3fa94bc210 Does it fail?", "session_3fa94bc210"), "Does it fail?");
  assert.equal(bodyAfterReplyMention("@test_skeptic Does it fail?", "session_3fa94bc210"), "@test_skeptic Does it fail?");
  assert.equal(bodyAfterReplyMention("Does @session_3fa94bc210 fail?", "session_3fa94bc210"), "Does @session_3fa94bc210 fail?");
  assert.equal(bodyAfterReplyMention("@session_3fa94bc210 ", "session_3fa94bc210"), "@session_3fa94bc210 ");
  assert.equal(bodyAfterReplyMention("@session_3fa94bc210 found the regression.", "session_3fa94bc210"), "@session_3fa94bc210 found the regression.");
  assert.equal(bodyAfterReplyMention("@session_3fa94bc210 Does it fail?"), "@session_3fa94bc210 Does it fail?");
});
