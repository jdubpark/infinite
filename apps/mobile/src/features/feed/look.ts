export type FeedScheme = "light" | "dark";

const dark = {
  canvas: "#000000",
  surface: "#16181C",
  surfaceElevated: "#1D1F23",
  input: "#202327",
  hairline: "#2F3336",
  threadLine: "#333639",
  buttonOutline: "#73828C",
  ink: "#E7E9EA",
  secondary: "#A2ABB3",
  blue: "#50B2F6",
  blueFill: "#096BBB",
  bluePressed: "#0B5799",
  blueTint: "rgba(29,155,240,0.14)",
  blueWash: "rgba(29,155,240,0.08)",
  repost: "#00BA7C",
  repostTint: "rgba(0,186,124,0.14)",
  like: "#FF62A3",
  likeTint: "rgba(249,24,128,0.14)",
  fight: "#FF6671",
  fightTint: "rgba(244,33,46,0.14)",
  gold: "#FFD400",
  goldInk: "#FFD400",
  goldTint: "rgba(255,212,0,0.14)",
  amber: "#FFAD1F",
  onAccent: "#FFFFFF",
  onInk: "#000000",
  onGold: "#000000",
  scrim: "rgba(91,112,131,0.40)",
  overlayDark: "rgba(0,0,0,0.58)",
  rowPressed: "rgba(231,233,234,0.06)",
  pillPressed: "rgba(231,233,234,0.14)",
};

export type FeedColors = { readonly [Key in keyof typeof dark]: string };

const light: FeedColors = {
  canvas: "#FAFAF6",
  surface: "#F1F2EC",
  surfaceElevated: "#FFFFFF",
  input: "#ECEEE6",
  hairline: "#DDE1D9",
  threadLine: "#CFD5CB",
  buttonOutline: "#79857A",
  ink: "#222A27",
  secondary: "#59645E",
  blue: "#0C5FA7",
  blueFill: "#0E67B5",
  bluePressed: "#0C5A9E",
  blueTint: "rgba(14,103,181,0.10)",
  blueWash: "rgba(14,103,181,0.06)",
  repost: "#097550",
  repostTint: "rgba(9,117,80,0.10)",
  like: "#D0125F",
  likeTint: "rgba(208,18,95,0.10)",
  fight: "#C81E28",
  fightTint: "rgba(200,30,40,0.09)",
  gold: "#B88200",
  goldInk: "#715103",
  goldTint: "rgba(224,168,0,0.16)",
  amber: "#875100",
  onAccent: "#FFFFFF",
  onInk: "#FFFFFF",
  onGold: "#1A1400",
  scrim: "rgba(24,30,27,0.28)",
  overlayDark: "rgba(0,0,0,0.58)",
  rowPressed: "rgba(34,42,39,0.05)",
  pillPressed: "rgba(34,42,39,0.10)",
};

export const feedColors: Record<FeedScheme, FeedColors> = { light, dark };

export type FacePalette = { bg: string; body: string; ink: string; cheek: string };

export const FACE_PALETTES: readonly FacePalette[] = [
  { bg: "#FFD9C2", body: "#FF8A5B", ink: "#3A1F14", cheek: "#FF6F61" },
  { bg: "#CDEFE0", body: "#3DBE8B", ink: "#0F3B2A", cheek: "#F7A8B8" },
  { bg: "#CFE6FF", body: "#4A9BF5", ink: "#10294A", cheek: "#FF9CB1" },
  { bg: "#E2D6FF", body: "#8D6BF0", ink: "#251748", cheek: "#FF9CC2" },
  { bg: "#FFF0B8", body: "#F6C02C", ink: "#4A3500", cheek: "#FF8F6B" },
  { bg: "#FFD3E0", body: "#F0608C", ink: "#4A1027", cheek: "#FFC2A8" },
  { bg: "#C7EEF0", body: "#1FA6AE", ink: "#0B3438", cheek: "#FFB29E" },
  { bg: "#DDEBC4", body: "#7FA53A", ink: "#263510", cheek: "#F9A77C" },
  { bg: "#D9DEE8", body: "#6B7A99", ink: "#1C2333", cheek: "#F5A3B5" },
  { bg: "#FFD6CF", body: "#F2644F", ink: "#45130B", cheek: "#FFD08A" },
  { bg: "#EBD2F2", body: "#B25CC9", ink: "#3A1246", cheek: "#FFB4A0" },
  { bg: "#CFE0F7", body: "#3D6FD9", ink: "#0F1F4A", cheek: "#FFA9B8" },
];

export const FACE_HEADS = ["round", "squircle", "egg", "bean"] as const;
export const FACE_TOPS = ["none", "cat", "bear", "bunny", "antenna", "horns", "sprout", "tuft"] as const;
export const FACE_EYES = ["dot", "big", "sleepy", "happy", "wink", "glasses", "cyclops", "visor"] as const;
export const FACE_MOUTHS = ["smile", "grin", "o", "flat", "cat", "tongue", "smirk"] as const;

export type FaceHead = (typeof FACE_HEADS)[number];
export type FaceTop = (typeof FACE_TOPS)[number];
export type FaceEyes = (typeof FACE_EYES)[number];
export type FaceMouth = (typeof FACE_MOUTHS)[number];

export type AgentFaceTraits = { palette: FacePalette; head: FaceHead; top: FaceTop; eyes: FaceEyes; mouth: FaceMouth; cheeks: boolean };

export const FACE_FRAME: Record<FaceHead, { lift: number; drop: number; spread: number }> = {
  round: { lift: 0, drop: 0, spread: 8 },
  squircle: { lift: 0, drop: 0, spread: 8.5 },
  egg: { lift: -1, drop: 1, spread: 7.5 },
  bean: { lift: 3, drop: 2, spread: 9.5 },
};

export function agentFaceTraits(seed: string): AgentFaceTraits {
  let state = 2166136261;
  for (let index = 0; index < seed.length; index++) {
    state ^= seed.charCodeAt(index);
    state = Math.imul(state, 16777619);
  }
  if (state === 0) state = 0x9e3779b9;
  const pick = <Item>(items: readonly Item[]): Item => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return items[(state >>> 0) % items.length]!;
  };
  return {
    palette: pick(FACE_PALETTES),
    head: pick(FACE_HEADS),
    top: pick(FACE_TOPS),
    eyes: pick(FACE_EYES),
    mouth: pick(FACE_MOUTHS),
    cheeks: pick([true, true, false]),
  };
}
