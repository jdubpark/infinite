import {
  AGENT_STATES, MONKEY_COLORS, ROLE_NAME, STAGES, STAGE_LABEL, STATE_LABEL, STATE_MARK, monkeyFur, monkeyPixels,
  type AgentState, type Rgb, type Unit,
} from "@infinite/attention/swarm";
import {
  cells, clean, createCanvas, paint, printable, put, spanWidth, sprite, tail, wrap, write,
  type Canvas, type Cell, type ColorDepth, type Span, type Style,
} from "./swarm-canvas.js";
import { money, type Monkey, type StandingRow, type SwarmBoard, type SwarmBranch, type SwarmHome, type SwarmSnapshot, type SwarmStop, type SwarmTree } from "./swarm-view.js";

export type SwarmAnswerPanel = {
  title: string; question: string; options: string[]; recommendation?: string; composer: string;
  phase: "editing" | "sending" | "uncertain" | "closed"; message?: string;
};
export type SwarmFrameOptions = {
  width: number;
  height?: number;
  color: ColorDepth;
  now: number;
  tick?: number;
  animate?: boolean;
  interactive?: boolean;
  selected?: string;
  notice?: string;
  answer?: SwarmAnswerPanel;
};
export type BoardFrameOptions = SwarmFrameOptions & {
  post?: string; member?: string; focus?: "post" | "member"; message?: { entryId: string; lines: readonly string[] };
};
type Frame = { width: number; plain: boolean; tick: number; interactive: boolean; selected?: string };
type Range = [number, number];
type Card = { monkey: Monkey; art: number; height: number; width: number };

const BLUE: Rgb = [120, 170, 255];
const GREEN: Rgb = [110, 210, 120];
const ROSE: Rgb = MONKEY_COLORS.alert;
const GOLD: Rgb = MONKEY_COLORS.banana;
const TEXT_ROOM = 24;
const CARD_GAP = 3;
const HERO_CELLS = 21;
const HERO_ROWS = 6;
const TASK_ROWS = 8;
const POST_ROWS = 8;
const MESSAGE_ROWS = 12;
const PANEL_KEYS: Record<SwarmAnswerPanel["phase"], string> = {
  editing: "enter send · esc cancel", sending: "Sending the answer…", uncertain: "enter retry the same answer · esc stop", closed: "esc close",
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const lighten = (color: Rgb): Rgb => [Math.min(255, Math.round(color[0] * 1.15)), Math.min(255, Math.round(color[1] * 1.15)), Math.min(255, Math.round(color[2] * 1.15))];
const frameOf = (options: SwarmFrameOptions): Frame => ({
  width: Math.max(1, Math.floor(options.width) || 80), plain: options.color === "none", tick: options.animate ? options.tick ?? 0 : 0,
  interactive: Boolean(options.interactive), selected: options.selected,
});
const keysOf = (parts: readonly (string | false | undefined)[]) => parts.filter(Boolean).join(" · ");
const ruler = (canvas: Canvas, y: number) => put(canvas, 0, y, "─".repeat(canvas.width), { dim: true });

const chipOf = (monkey: Monkey) => `[${monkey.agent.role} ${STATE_MARK[monkey.agent.state].mark} ${monkey.status}]`;

function cardOf(monkey: Monkey, frame: Frame): Card {
  const boss = monkey.kind === "orchestrator";
  const name = cells(monkey.name) + (boss ? 2 : 0);
  const art = frame.plain ? cells(chipOf(monkey)) : boss ? 17 : 12;
  const text = Math.min(TEXT_ROOM, frame.plain ? name : Math.max(name, cells(STATE_MARK[monkey.agent.state].mark) + 1 + cells(monkey.status), cells(monkey.seen)));
  return { monkey, art, height: frame.plain ? 1 : boss ? 6 : 5, width: art + 1 + text + CARD_GAP };
}

function drawCard(canvas: Canvas, x: number, y: number, card: Card, frame: Frame, selected: boolean): void {
  const { monkey } = card;
  const { agent } = monkey;
  const fur = monkeyFur(monkey.fur);
  const boss = monkey.kind === "orchestrator";
  const at = x + card.art + 1, end = x + card.width - CARD_GAP;
  if (frame.plain) put(canvas, x, y, `${chipOf(monkey)}${selected ? "▸" : ""}`);
  else sprite(canvas, x, y, monkeyPixels(monkey.kind, fur, agent.state, frame.tick));
  const after = put(canvas, at, y, monkey.name, { fg: fur, bold: true, inverse: selected && !frame.plain }, boss ? end - 2 : end);
  if (boss) put(canvas, after + 1, y, "♛", { fg: GOLD });
  if (frame.plain) return;
  put(canvas, at, y + 1, STATE_MARK[agent.state].mark, { fg: STATE_MARK[agent.state].color }, end);
  put(canvas, at + 2, y + 1, monkey.status, { bold: agent.state === "working" }, end);
  put(canvas, at, y + 2, monkey.seen, { dim: true }, end);
}

function bark(canvas: Canvas, x: number, y: number, width: number, frame: Frame): void {
  for (let at = 0; at < width; at += 1) {
    const wood = MONKEY_COLORS.bark[(at * 7 + (at >> 3)) % 3]!;
    const leafy = at % 17 === 5 || at % 23 === 11;
    put(canvas, x + at, y, "▀", { fg: leafy ? MONKEY_COLORS.leaf[(at + (frame.tick >> 1)) % 3]! : lighten(wood), bg: wood });
  }
}

function roster(canvas: Canvas, x: number, y: number, monkeys: readonly Monkey[], frame: Frame, selected?: string): { next: number; focus?: Range } {
  const room = Math.max(1, canvas.width - x);
  let row: Card[] = [], used = 0, at = y;
  let focus = undefined as Range | undefined;
  const flush = () => {
    if (!row.length) return;
    const height = Math.max(...row.map(card => card.height));
    const rows = height + (frame.plain ? 0 : 1);
    let left = x;
    for (const card of row) {
      drawCard(canvas, left, at + height - card.height, card, frame, card.monkey.key === selected);
      if (card.monkey.key === selected) focus = [at, at + rows];
      left += card.width;
    }
    if (!frame.plain) bark(canvas, x, at + height, Math.min(room, used), frame);
    at += rows;
    row = [];
    used = 0;
  };
  for (const monkey of monkeys) {
    const card = cardOf(monkey, frame);
    if (row.length && used + card.width - CARD_GAP > room) flush();
    row.push(card);
    used += card.width;
  }
  flush();
  return { next: at, focus };
}

function track(unit: Unit, frame: Frame, room: number): Span[] {
  const at = STAGES.indexOf(unit.active ?? unit.reached), reached = STAGES.indexOf(unit.reached);
  const here = (label: string): Span => (frame.plain
    ? { text: unit.active ? `[${label}]` : `(${label})` }
    : { text: label, bold: true, fg: unit.active ? GREEN : unit.hold === "input" ? ROSE : undefined });
  const lead: Span = { text: "stage ", dim: true };
  const full = [lead, ...STAGES.flatMap((stage, index): Span[] => [
    ...(index ? [{ text: " › ", dim: true }] : []),
    index === at ? here(STAGE_LABEL[stage]) : { text: STAGE_LABEL[stage], dim: index > reached },
  ])];
  return spanWidth(full) <= room ? full : [lead, here(STAGE_LABEL[STAGES[at]!]), { text: ` ${at + 1}/${STAGES.length}`, dim: true }];
}

function noteLine(canvas: Canvas, x: number, y: number, stop: SwarmStop, frame: Frame): number {
  if (!stop.note) return y;
  const hint = frame.interactive && stop.decision && stop.key === frame.selected ? "[a] answer" : "";
  const style: Style = stop.urgency < 2 ? { fg: ROSE, bold: true } : { dim: true };
  const end = canvas.width - cells(hint) - 2;
  if (!hint || end - x < 12) put(canvas, x, y, `▸ ${stop.note}`, style);
  else put(canvas, put(canvas, x, y, `▸ ${stop.note}`, style, end) + 2, y, hint, { dim: true });
  return y + 1;
}

const tags = (items: readonly string[]) => items.filter(Boolean).map((item): Span => ({ text: ` · ${item}`, dim: true }));

function drawBranch(canvas: Canvas, x: number, y: number, branch: SwarmBranch, frame: Frame): number {
  write(canvas, x, y, [
    { text: branch.title, bold: true },
    ...(branch.branch ? [{ text: " · branch ", dim: true }, { text: branch.branch, fg: GREEN }] : []),
    ...tags([...branch.facts, branch.cost]),
  ]);
  write(canvas, x, y + 1, track(branch.unit, frame, canvas.width - x));
  return noteLine(canvas, x, roster(canvas, x, y + 2, branch.monkeys, frame).next, branch, frame);
}

function drawTree(canvas: Canvas, x: number, y: number, tree: SwarmTree, frame: Frame, ranges: Map<string, Range>): number {
  ruler(canvas, y);
  const start = y + 1;
  if (tree.kind === "team") {
    const end = drawBranch(canvas, x, start, tree.branch, frame);
    ranges.set(tree.branch.key, [start, end]);
    return end;
  }
  const { stop } = tree;
  if (tree.kind === "solo") {
    write(canvas, x, start, [{ text: stop.title, bold: true }, ...tags([tree.cost])]);
    const end = noteLine(canvas, x, roster(canvas, x, start + 1, tree.monkeys, frame).next, stop, frame);
    ranges.set(stop.key, [start, end]);
    return end;
  }
  write(canvas, x, start, [{ text: "Mission ", fg: BLUE, bold: true }, { text: stop.title, bold: true }, ...tags([...tree.facts, tree.cost])]);
  let at = noteLine(canvas, x, tree.coordinator ? roster(canvas, x, start + 1, [tree.coordinator], frame).next : start + 1, stop, frame);
  ranges.set(stop.key, [start, at]);
  for (const branch of tree.branches) {
    const end = drawBranch(canvas, x + 2, at + 1, branch, frame);
    ranges.set(branch.key, [at + 1, end]);
    at = end;
  }
  for (const ghost of tree.ghosts) {
    const after = ghost.after.length ? ` after ${ghost.after.map(clean).join(", ")}` : "";
    put(canvas, x + 2, at, `◌ ${clean(ghost.title)} · ${ghost.status}${after}`, { dim: true });
    at += 1;
  }
  return at;
}

function drawStanding(canvas: Canvas, x: number, y: number, rows: readonly StandingRow[], ranges: Map<string, Range>): number {
  ruler(canvas, y);
  put(canvas, x, y + 1, "Standing goals and routines", { bold: true });
  let at = y + 2;
  for (const row of rows) {
    write(canvas, x, at, [{ text: `${row.glyph} `, fg: GOLD }, { text: row.title }, { text: `  ${row.facts.join(" · ")}`, dim: true }]);
    at += 1;
    if (!row.note) continue;
    put(canvas, x + 2, at, `▸ ${row.note}`, row.hot ? { fg: ROSE, bold: true } : { dim: true });
    at += 1;
  }
  ranges.set("standing", [y + 1, at]);
  return at;
}

function flow(canvas: Canvas, x: number, y: number, items: readonly Span[][], gap: number): number {
  let at = x, row = y;
  for (const item of items) {
    if (at > x && at + gap + spanWidth(item) > canvas.width) { row += 1; at = x; }
    at = write(canvas, at > x ? at + gap : at, row, item);
  }
  return row + 1;
}

function homeHeader(canvas: Canvas, snapshot: SwarmSnapshot, frame: Frame, now: number, hero: boolean): void {
  const { totals } = snapshot.model;
  const x = hero ? HERO_CELLS : 0;
  const date = new Date(now);
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, "0")).join(":");
  const mood: AgentState = totals.waitingOnPerson > 0 ? "needs-you" : totals.byState.working > 0 ? "working" : "waiting";
  if (hero) sprite(canvas, 1, 0, monkeyPixels("orchestrator", monkeyFur(0), mood, frame.tick));
  const top = hero ? 1 : 0;
  write(canvas, x, top, [{ text: "Swarm", fg: BLUE, bold: true }, { text: ` · ${plural(totals.agents, "agent")}`, bold: true }, { text: ` · ${time}`, dim: true }]);
  const cost: Span[] = totals.unmeasured > 0 && !totals.costUsd ? [{ text: "cost not measured", dim: true }] : [
    { text: "cost ", dim: true }, { text: money(totals.costUsd, totals.unmeasured) },
    ...(totals.unmeasured > 0 ? [{ text: ` (${totals.unmeasured} not measured)`, dim: true }] : []),
  ];
  const vitals = flow(canvas, x, top + 1, [
    ...(totals.waitingOnPerson > 0 ? [[{ text: `${totals.waitingOnPerson} waiting on you`, fg: ROSE, bold: true }]] : []),
    ...(typeof snapshot.cpuPercent === "number" ? [[{ text: "cpu ", dim: true }, { text: `${Math.round(snapshot.cpuPercent)}%` }]] : []),
    cost,
  ], 3);
  flow(canvas, x, vitals, AGENT_STATES.filter(state => totals.byState[state] > 0).map((state): Span[] => [
    { text: STATE_MARK[state].mark, fg: STATE_MARK[state].color }, { text: ` ${totals.byState[state]} ${STATE_LABEL[state]}` },
  ]), 3);
}

function footer(canvas: Canvas, frame: Frame, options: SwarmFrameOptions, keys: string): void {
  const { answer } = options;
  const notice = clean(options.notice);
  if (!answer && !notice && !frame.interactive) return;
  ruler(canvas, 0);
  let y = 1;
  const line = (text: string, style: Style = {}) => { put(canvas, 0, y, text, style); y += 1; };
  if (notice) line(notice, { fg: GOLD });
  if (!answer) {
    if (frame.interactive) line(keys, { dim: true });
    return;
  }
  const editing = answer.phase === "editing";
  line(`Answer for ${clean(answer.title)}`, { bold: true });
  for (const text of wrap(clean(answer.question) || "This decision has no question text.", canvas.width, 4)) line(text);
  answer.options.slice(0, 4).forEach((option, at) => line(`  ${at + 1}. ${clean(option)}`));
  if (answer.recommendation) for (const text of wrap(clean(answer.recommendation), canvas.width, 2)) line(text, { dim: true });
  for (const text of wrap(clean(answer.message), canvas.width, 3)) line(text, { fg: ROSE, bold: true });
  write(canvas, 0, y, [
    { text: "❯ ", fg: GOLD, bold: true }, { text: tail(printable(answer.composer), Math.max(1, canvas.width - 3)), dim: !editing },
    { text: editing ? "▏" : "", fg: GOLD },
  ]);
  y += 1;
  line(PANEL_KEYS[answer.phase], { dim: true });
}

export function noticeFrame(text: string, width: number): string[] {
  const canvas = createCanvas(width);
  put(canvas, 0, 0, clean(text));
  return paint(canvas.rows, "none");
}

function viewport(rows: Cell[][], focus: Range | undefined, room: number, width: number): Cell[][] {
  if (rows.length <= room) return rows;
  const [from, to] = focus ?? [0, 0];
  let top = 0, content = room;
  for (let pass = 0; pass < 4; pass += 1) {
    const above = top > 0 ? 1 : 0;
    content = Math.max(1, room - above - (top + room - above < rows.length ? 1 : 0));
    if (to > top + content) top = Math.min(from, to - content);
    else if (from < top) top = from;
    else break;
  }
  const end = Math.min(rows.length, top + content);
  const hidden = (count: number, arrow: string) => {
    const marker = createCanvas(width);
    put(marker, 2, 0, `${arrow} ${plural(count, "more line")}`, { dim: true });
    return marker.rows[0] ?? [];
  };
  return [...(top > 0 ? [hidden(top, "↑")] : []), ...rows.slice(top, end), ...(end < rows.length ? [hidden(rows.length - end, "↓")] : [])].slice(0, Math.max(1, room));
}

function compose(top: Canvas, body: Canvas, bottom: Canvas, focus: Range | undefined, options: SwarmFrameOptions): string[] {
  if (options.height === undefined) return paint([...top.rows, ...body.rows, ...bottom.rows], options.color);
  const keep = Math.max(1, Math.floor(options.height));
  const shown = viewport(body.rows, focus, Math.max(1, keep - top.rows.length - bottom.rows.length), body.width);
  const pad = Array.from({ length: Math.max(0, keep - top.rows.length - shown.length - bottom.rows.length) }, (): Cell[] => []);
  const all = [...top.rows, ...shown, ...pad, ...bottom.rows];
  return paint(all.length <= keep ? all : [...all.slice(0, Math.max(0, keep - bottom.rows.length)), ...bottom.rows.slice(-keep)], options.color);
}

export function homeFrame(snapshot: SwarmSnapshot, home: SwarmHome, options: SwarmFrameOptions): string[] {
  const frame = frameOf(options);
  const hero = !frame.plain && frame.width >= 64 && (options.height === undefined || options.height >= (options.answer ? 44 : 32));
  const top = createCanvas(frame.width);
  homeHeader(top, snapshot, frame, options.now, hero);
  const body = createCanvas(frame.width);
  const ranges = new Map<string, Range>();
  const x = frame.interactive ? 2 : 0;
  let y = 0;
  for (const tree of home.trees) y = drawTree(body, x, y, tree, frame, ranges);
  if (home.standing.length) drawStanding(body, x, y, home.standing, ranges);
  if (!home.stops.length) {
    ruler(body, 0);
    put(body, x, 1, "No agents, standing goals or routines are active on this host.", { dim: true });
  }
  const focus = options.selected === undefined ? undefined : ranges.get(options.selected);
  if (frame.interactive && focus) for (let row = focus[0]; row < focus[1]; row += 1) put(body, 0, row, "▌", { fg: GOLD });
  const stop = home.stops.find(item => item.key === options.selected);
  const bottom = createCanvas(frame.width);
  footer(bottom, frame, options, keysOf(["↑↓ select", stop?.open && "enter open", stop?.decision && "a answer", "q quit"]));
  return compose(top, body, bottom, focus, options);
}

export function boardFrame(board: SwarmBoard, options: BoardFrameOptions): string[] {
  const frame = { ...frameOf(options), selected: board.stop.key };
  const body = createCanvas(frame.width);
  const section = (y: number, label: string, extra: string) => {
    ruler(body, y);
    write(body, 0, y + 1, [{ text: label, bold: true }, ...tags([extra])]);
    return y + 2;
  };
  const hero = !frame.plain && frame.width >= 64 ? board.hero : undefined;
  const x = hero ? HERO_CELLS : 0;
  let y = hero ? 1 : 0;
  if (hero) sprite(body, 1, 0, monkeyPixels("orchestrator", monkeyFur(hero.fur), hero.agent.state, frame.tick));
  write(body, x, y, [
    { text: "Swarm ", fg: BLUE, bold: true }, { text: `"${board.title}"`, bold: true },
    ...(board.branch ? [{ text: " · branch ", dim: true }, { text: board.branch, fg: GREEN }] : []),
    ...tags([plural(board.posts.length, "post"), board.cost]),
  ]);
  y += 1;
  if (board.unit) { write(body, x, y, track(board.unit, frame, frame.width - x)); y += 1; }
  if (board.facts.length) { put(body, x, y, board.facts.join(" · "), { dim: true }); y += 1; }
  y = Math.max(noteLine(body, x, y, board.stop, frame), hero ? HERO_ROWS : 0);

  y = section(y, "Overview", board.progress);
  for (const text of wrap(board.objective, frame.width - 2, 2)) { put(body, 2, y, text, { dim: true }); y += 1; }
  const titleRoom = Math.max(12, Math.min(40, frame.width - 44));
  for (const task of board.tasks.slice(0, TASK_ROWS)) {
    const tone = task.tone === "integrated" ? GREEN : task.tone === "active" ? BLUE : task.tone === "blocked" ? ROSE : undefined;
    put(body, 2, y, tone ? "●" : "○", tone ? { fg: tone } : { dim: true });
    put(body, 4, y, task.title, {}, 4 + titleRoom);
    const after = put(body, 6 + titleRoom, y, task.label.padEnd(12), tone ? { fg: tone } : { dim: true });
    if (task.owner) {
      write(body, after + 1, y, [
        { text: task.owner.name, bold: true, fg: task.owner.fur === undefined ? undefined : monkeyFur(task.owner.fur) },
        ...(task.owner.status ? [{ text: ` ${task.owner.status}` }] : []),
      ]);
    }
    y += 1;
  }
  if (board.tasks.length > TASK_ROWS) { put(body, 2, y, `+${plural(board.tasks.length - TASK_ROWS, "more task")}`, { dim: true }); y += 1; }
  if (!board.tasks.length) { put(body, 2, y, "No tasks are planned yet.", { dim: true }); y += 1; }

  y = section(y, "Roster", board.roster);
  const member = frame.interactive ? board.monkeys.find(monkey => monkey.key === options.member) ?? board.monkeys[0] : undefined;
  const drawn = roster(body, 2, y, board.monkeys, frame, member?.key);
  y = drawn.next;
  if (member) {
    const { agent } = member;
    write(body, 2, y, [{ text: "▸ ", fg: monkeyFur(member.fur) }, { text: [
      ROLE_NAME[agent.role], member.name === ROLE_NAME[agent.role] ? "" : member.name, member.status, member.seen, agent.taskId ? `task ${clean(agent.taskId)}` : "",
      clean(agent.model), agent.tool ? `tool ${clean(agent.tool)}` : "", agent.stalled ? "stalled" : "", agent.limited ? "provider limit" : "",
    ].filter(Boolean).join(" · ") }]);
    y += 1;
  } else if (!board.monkeys.length) {
    put(body, 2, y, "No agent of this team is in the swarm model.", { dim: true });
    y += 1;
  }
  let focus = options.focus === "member" && drawn.focus ? [drawn.focus[0], y] as Range : undefined;

  y = section(y, "Posts", `${board.posts.length} total`);
  const chosen = board.posts.findIndex(post => post.entryId === options.post);
  const index = chosen >= 0 ? chosen : board.posts.length - 1;
  const first = Math.max(0, Math.min(index - Math.floor(POST_ROWS / 2), board.posts.length - POST_ROWS));
  const shown = board.posts.slice(first, first + POST_ROWS);
  if (first > 0) { put(body, 2, y, `… ${plural(first, "earlier post")}`, { dim: true }); y += 1; }
  let postRow = y;
  for (const [offset, entry] of shown.entries()) {
    const on = first + offset === index;
    if (on) { put(body, 0, y, ">", { fg: BLUE, bold: true }); postRow = y; }
    put(body, 2, y, `#${entry.seq}`, { dim: true }, 7);
    write(body, 8, y, [
      { text: entry.time, bold: true, fg: on ? BLUE : undefined }, { text: " " },
      { text: entry.author, bold: true, fg: entry.fur === undefined ? undefined : monkeyFur(entry.fur) }, { text: ` ${entry.kind} `, dim: true },
      ...(entry.state === "active" ? [] : [{ text: `(${entry.state}) `, dim: true }]), { text: entry.summary },
    ]);
    y += 1;
  }
  const later = board.posts.length - first - shown.length;
  if (later > 0) { put(body, 2, y, `… ${plural(later, "later post")}`, { dim: true }); y += 1; }
  if (!board.posts.length) { put(body, 2, y, "No blackboard entries yet.", { dim: true }); y += 1; }

  const post = board.posts[index];
  if (post) {
    y = section(y, "Message", keysOf([`#${post.seq} ${post.author}`, post.time, post.state !== "active" && post.state]));
    const detail = options.message?.entryId === post.entryId ? options.message.lines : [];
    const lines = (detail.length ? detail : [post.summary]).flatMap(text => wrap(clean(text), frame.width - 2, 4));
    for (const text of lines.slice(0, MESSAGE_ROWS)) { put(body, 2, y, text); y += 1; }
    if (lines.length > MESSAGE_ROWS) { put(body, 2, y, `… ${plural(lines.length - MESSAGE_ROWS, "more line")}`, { dim: true }); y += 1; }
    focus ??= [postRow, y];
  }
  const bottom = createCanvas(frame.width);
  footer(bottom, frame, options, keysOf(["↑↓ post", "←→ member", board.stop.decision && "a answer", "l member log", "esc back", "q quit"]));
  return compose(createCanvas(frame.width), body, bottom, focus, options);
}
