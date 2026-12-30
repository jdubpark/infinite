import {
  AGENT_STATES, MONKEY_COLORS, ROLE_NAME, STAGES, STAGE_LABEL, STATE_LABEL, STATE_MARK, monkeyFur, monkeyPixels,
  type AgentState, type Rgb, type Unit,
} from "@infinite/attention/swarm";
import {
  cells, clean, createCanvas, paint, printable, put, spanWidth, sprite, tail, wrap, write,
  type Canvas, type Cell, type ColorDepth, type Span, type Style,
} from "./swarm-canvas.js";
import {
  boardMember, memberSeats, money, rosterOf,
  type Monkey, type StandingRow, type SwarmBoard, type SwarmBranch, type SwarmHome, type SwarmSnapshot, type SwarmStop, type SwarmTree,
} from "./swarm-view.js";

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
  member?: string;
  notice?: string;
  answer?: SwarmAnswerPanel;
};
export type BoardFrameOptions = SwarmFrameOptions & {
  post?: string; focus?: "post" | "member"; message?: { entryId: string; lines: readonly string[] };
};
type Frame = { width: number; plain: boolean; tick: number; interactive: boolean; selected?: string; member?: string };
type Range = [number, number];
type Ranges = { stops: Map<string, Range>; seat?: Range };
type Heading = { hot: boolean; lead?: Span; title: string; unit?: Unit; must: readonly string[]; extras: readonly string[]; branch?: string };

const BLUE: Rgb = [120, 170, 255];
const GREEN: Rgb = [110, 210, 120];
const ROSE: Rgb = MONKEY_COLORS.alert;
const GOLD: Rgb = MONKEY_COLORS.banana;
const BARK: Rgb = MONKEY_COLORS.bark[2];
const LEAF: Rgb = MONKEY_COLORS.leaf[1];
const MINI_CELLS = 7;
const MINI_ROWS = 2;
const MINI_ROOM = 24;
const SEAT_MIN = 36;
const SEAT_MAX = 56;
const PLAIN_SEAT_MIN = 64;
const PLAIN_SEAT_MAX = 84;
const SEAT_GAP = 2;
const TASK_MIN = 12;
const CHIP_ROOM = 6;
const CHIP_TINT = 0.8;
const TITLE_MIN = 16;
const BRANCH_ROOM = 16;
const TASK_ROWS = 8;
const POST_ROWS = 8;
const MESSAGE_ROWS = 12;
const PANEL_KEYS: Record<SwarmAnswerPanel["phase"], string> = {
  editing: "enter send · esc cancel", sending: "Sending the answer…", uncertain: "enter retry the same answer · esc stop", closed: "esc close",
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const tint = (color: Rgb): Rgb => [Math.round(color[0] * CHIP_TINT), Math.round(color[1] * CHIP_TINT), Math.round(color[2] * CHIP_TINT)];
const shortBranch = (branch: string) => branch.slice(branch.lastIndexOf("/") + 1) || branch;
const frameOf = (options: SwarmFrameOptions): Frame => ({
  width: Math.max(1, Math.floor(options.width) || 80), plain: options.color === "none", tick: options.animate ? options.tick ?? 0 : 0,
  interactive: Boolean(options.interactive), selected: options.selected,
});
const keysOf = (parts: readonly (string | false | undefined)[]) => parts.filter(Boolean).join(" · ");
const ruler = (canvas: Canvas, y: number) => put(canvas, 0, y, "─".repeat(canvas.width), { dim: true });

function drawSeat(canvas: Canvas, x: number, y: number, width: number, monkey: Monkey, frame: Frame, selected: boolean): void {
  const { agent } = monkey;
  const fur = monkeyFur(monkey.fur), look = STATE_MARK[agent.state];
  const boss = monkey.kind === "orchestrator";
  const end = Math.min(canvas.width, x + width - SEAT_GAP);
  const model = clean(agent.model) && ` · ${clean(agent.model)}`, age = monkey.age ? ` · ${monkey.age}` : "";
  if (frame.plain) {
    if (selected) put(canvas, x - 1, y, "▸");
    let at = put(canvas, x, y, `[${agent.role} ${look.mark} ${monkey.status}]`, {}, end) + 1;
    const crown = boss ? 2 : 0;
    const facts = end - at - crown - cells(model) - cells(age) < Math.min(TASK_MIN, cells(monkey.task)) ? age : `${model}${age}`;
    at = put(canvas, at, y, monkey.task, {}, end - crown - cells(facts));
    if (boss) at = put(canvas, at + 1, y, "♛", {}, end);
    put(canvas, at, y, facts, {}, end);
    return;
  }
  sprite(canvas, x, y, monkeyPixels(monkey.kind, fur, agent.state, frame.tick, "mini"));
  const left = x + MINI_CELLS + 1;
  const named = put(canvas, left, y, agent.role, { fg: fur, bold: true, inverse: selected }, end);
  const after = put(canvas, named + 1, y, monkey.task, { bold: selected, inverse: selected }, boss ? end - 2 : end);
  if (boss) put(canvas, after + 1, y, "♛", { fg: GOLD }, end);
  let at = put(canvas, left, y + 1, `${look.mark} ${monkey.status}`, { fg: look.color, bold: agent.state === "working" }, end);
  at = put(canvas, at, y + 1, model, { dim: true }, end - cells(age));
  put(canvas, at, y + 1, age, { dim: true }, end);
}

function drawRoster(canvas: Canvas, x: number, y: number, monkeys: readonly Monkey[], frame: Frame, picked?: string): { next: number; focus?: Range } {
  const { seats, quiet } = rosterOf(monkeys);
  const left = x + 3, room = Math.max(1, canvas.width - left);
  const columns = Math.max(1, Math.min(seats.length, Math.floor(room / (frame.plain ? PLAIN_SEAT_MIN : SEAT_MIN))));
  const span = Math.max(1, Math.min(frame.plain ? PLAIN_SEAT_MAX : SEAT_MAX, Math.floor(room / columns)));
  const height = frame.plain ? 1 : MINI_ROWS;
  const groups = Math.ceil(seats.length / columns) + quiet.length;
  let at = y, drawn = 0;
  let focus = undefined as Range | undefined;
  const limb = (row: number, first: boolean) => {
    const last = drawn === groups - 1;
    put(canvas, x, row, first ? (last ? "┗━" : "┣━") : last ? "" : "┃", { fg: BARK });
  };
  for (let from = 0; from < seats.length; from += columns) {
    for (let line = 0; line < height; line += 1) limb(at + line, line === 0);
    for (const [column, monkey] of seats.slice(from, from + columns).entries()) {
      drawSeat(canvas, left + column * span, at, span, monkey, frame, monkey.key === picked);
      if (monkey.key === picked) focus = [at, at + height];
    }
    at += height;
    drawn += 1;
  }
  for (const group of quiet) {
    const look = STATE_MARK[group.state];
    limb(at, true);
    let cursor = put(canvas, left, at, `${look.mark} ${group.monkeys.length} ${STATE_LABEL[group.state]}`, { fg: look.color }) + 2;
    const indent = cursor + CHIP_ROOM <= canvas.width ? cursor : left;
    for (const monkey of group.monkeys) {
      const on = monkey.key === picked;
      const chip = `${monkey.agent.role}${monkey.kind === "orchestrator" ? "♛" : ""}${on && frame.plain ? "▸" : ""}`;
      if (cursor > indent && cursor + cells(chip) > canvas.width) {
        at += 1;
        cursor = indent;
        limb(at, false);
      }
      if (on) focus = [at, at + 1];
      cursor = put(canvas, cursor, at, chip, { fg: tint(monkeyFur(monkey.fur)), inverse: on }) + 1;
    }
    if (drawn === groups - 1 && !frame.plain && cursor + 1 < canvas.width) put(canvas, cursor + 1, at, "❦", { fg: LEAF });
    at += 1;
    drawn += 1;
  }
  return { next: at, focus };
}

function track(unit: Unit, frame: Frame, room: number, compact = false): Span[] {
  const at = STAGES.indexOf(unit.active ?? unit.reached), reached = STAGES.indexOf(unit.reached);
  const here = (label: string): Span => (frame.plain
    ? { text: unit.active ? `[${label}]` : `(${label})` }
    : { text: label, bold: true, fg: unit.active ? GREEN : unit.hold === "input" ? ROSE : undefined });
  const lead: Span[] = compact ? [] : [{ text: "stage ", dim: true }];
  const full = [...lead, ...STAGES.flatMap((stage, index): Span[] => [
    ...(index ? [{ text: compact ? "›" : " › ", dim: true }] : []),
    index === at ? here(STAGE_LABEL[stage]) : { text: STAGE_LABEL[stage], dim: compact || index > reached },
  ])];
  return spanWidth(full) <= room ? full : [...lead, here(STAGE_LABEL[STAGES[at]!]), { text: ` ${at + 1}/${STAGES.length}`, dim: true }];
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

function heading(canvas: Canvas, x: number, y: number, frame: Frame, row: Heading): void {
  put(canvas, x, y, "┃", { fg: row.hot ? ROSE : BARK });
  const lead = row.lead ? [row.lead] : [], must = tags(row.must);
  const start = x + 2, fixed = spanWidth(lead) + spanWidth(must);
  const stages = row.unit && track(row.unit, frame, canvas.width - start - fixed - 2 - Math.min(cells(row.title), TITLE_MIN), true);
  const reserved = spanWidth(must) + (stages ? spanWidth(stages) + 2 : 0);
  let at = write(canvas, start, y, lead);
  at = put(canvas, at, y, row.title, { bold: true }, Math.max(at + 2, canvas.width - reserved));
  if (stages) at = write(canvas, at + 2, y, stages);
  at = write(canvas, at, y, must);
  for (const extra of row.extras) {
    if (extra && at + cells(extra) + 3 <= canvas.width) at = put(canvas, at, y, ` · ${extra}`, { dim: true });
  }
  if (row.branch && canvas.width - at >= BRANCH_ROOM) put(canvas, at, y, ` · branch ${row.branch}`, { dim: true });
}

function drawBranch(canvas: Canvas, x: number, y: number, branch: SwarmBranch, frame: Frame, ranges: Ranges): number {
  heading(canvas, x, y, frame, {
    hot: branch.urgency === 0, title: branch.title, unit: branch.unit, must: [branch.rest],
    extras: [...branch.facts, branch.cost], branch: branch.branch && shortBranch(branch.branch),
  });
  const seated = drawRoster(canvas, x, y + 1, branch.monkeys, frame, branch.key === frame.selected ? frame.member : undefined);
  const end = noteLine(canvas, x + 3, seated.next, branch, frame);
  ranges.stops.set(branch.key, [y, end]);
  ranges.seat ??= seated.focus;
  return end;
}

function drawTree(canvas: Canvas, x: number, y: number, tree: SwarmTree, frame: Frame, ranges: Ranges): number {
  if (tree.kind === "team") return drawBranch(canvas, x, y, tree.branch, frame, ranges);
  const { stop } = tree;
  if (tree.kind === "solo") {
    heading(canvas, x, y, frame, { hot: stop.urgency === 0, title: stop.title, must: [], extras: [tree.cost] });
    const end = noteLine(canvas, x + 3, drawRoster(canvas, x, y + 1, tree.monkeys, frame).next, stop, frame);
    ranges.stops.set(stop.key, [y, end]);
    return end;
  }
  heading(canvas, x, y, frame, { hot: stop.urgency === 0, lead: { text: "Mission ", fg: BLUE, bold: true }, title: stop.title, must: tree.facts, extras: [tree.cost] });
  let at = noteLine(canvas, x + 3, drawRoster(canvas, x, y + 1, tree.coordinator ? [tree.coordinator] : [], frame).next, stop, frame);
  ranges.stops.set(stop.key, [y, at]);
  for (const branch of tree.branches) at = drawBranch(canvas, x + 2, at, branch, frame, ranges);
  for (const ghost of tree.ghosts) {
    const after = ghost.after.length ? ` after ${ghost.after.map(clean).join(", ")}` : "";
    put(canvas, x + 2, at, `◌ ${clean(ghost.title)} · ${ghost.status}${after}`, { dim: true });
    at += 1;
  }
  return at;
}

function drawStanding(canvas: Canvas, x: number, y: number, rows: readonly StandingRow[], ranges: Ranges): number {
  put(canvas, x, y, "Standing goals and routines", { bold: true });
  let at = y + 1;
  for (const row of rows) {
    write(canvas, x, at, [{ text: `${row.glyph} `, fg: GOLD }, { text: row.title }, { text: `  ${row.facts.join(" · ")}`, dim: true }]);
    at += 1;
    if (!row.note) continue;
    put(canvas, x + 2, at, `▸ ${row.note}`, row.hot ? { fg: ROSE, bold: true } : { dim: true });
    at += 1;
  }
  ranges.stops.set("standing", [y, at]);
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

function homeHeader(canvas: Canvas, snapshot: SwarmSnapshot, frame: Frame, now: number): void {
  const { totals } = snapshot.model;
  const hero = !frame.plain && frame.width >= MINI_ROOM;
  const x = hero ? MINI_CELLS + 1 : 0;
  const date = new Date(now);
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, "0")).join(":");
  const mood: AgentState = totals.waitingOnPerson > 0 ? "needs-you" : totals.byState.working > 0 ? "working" : "waiting";
  if (hero) sprite(canvas, 0, 0, monkeyPixels("orchestrator", monkeyFur(0), mood, frame.tick, "mini"));
  write(canvas, x, 0, [{ text: "Swarm", fg: BLUE, bold: true }, { text: ` · ${plural(totals.agents, "agent")}`, bold: true }, { text: ` · ${time}`, dim: true }]);
  const cost: Span[] = totals.unmeasured > 0 && !totals.costUsd ? [{ text: "cost not measured", dim: true }] : [
    { text: "cost ", dim: true }, { text: money(totals.costUsd, totals.unmeasured) },
    ...(totals.unmeasured > 0 ? [{ text: ` (${totals.unmeasured} not measured)`, dim: true }] : []),
  ];
  ruler(canvas, flow(canvas, x, 1, [
    ...(totals.waitingOnPerson > 0 ? [[{ text: `${totals.waitingOnPerson} waiting on ${snapshot.model.waitsOn}`, fg: ROSE, bold: true }]] : []),
    ...AGENT_STATES.filter(state => totals.byState[state] > 0).map((state): Span[] => [
      { text: STATE_MARK[state].mark, fg: STATE_MARK[state].color }, { text: ` ${totals.byState[state]} ${STATE_LABEL[state]}` },
    ]),
    ...(typeof snapshot.cpuPercent === "number" ? [[{ text: "cpu ", dim: true }, { text: `${Math.round(snapshot.cpuPercent)}%` }]] : []),
    cost,
  ], 3));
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

function viewport(rows: Cell[][], focus: Range | undefined, room: number, width: number, inner?: Range): Cell[][] {
  if (rows.length <= room) return rows;
  const place = ([from, to]: Range, must: number) => {
    const marks = (top: number) => {
      const above = top > 0 && room > must ? 1 : 0;
      return { above, below: top + room - above < rows.length && room - above > must ? 1 : 0 };
    };
    let top = 0;
    for (let pass = 0; pass < 4; pass += 1) {
      const { above, below } = marks(top), content = room - above - below;
      if (to > top + content) top = Math.min(from, to - content);
      else if (from < top) top = from;
      else break;
    }
    const { above, below } = marks(top);
    return { top, above, below, end: Math.min(rows.length, top + room - above - below) };
  };
  const whole = place(focus ?? [0, 0], 1);
  const { top, above, below, end } = inner && inner[1] > whole.end ? place(inner, inner[1] - inner[0]) : whole;
  const hidden = (count: number, arrow: string) => {
    const marker = createCanvas(width);
    put(marker, 2, 0, `${arrow} ${plural(count, "more line")}`, { dim: true });
    return marker.rows[0] ?? [];
  };
  return [...(above ? [hidden(top, "↑")] : []), ...rows.slice(top, end), ...(below ? [hidden(rows.length - end, "↓")] : [])];
}

function compose(top: Canvas, body: Canvas, bottom: Canvas, focus: Range | undefined, options: SwarmFrameOptions, inner?: Range): string[] {
  if (options.height === undefined) return paint([...top.rows, ...body.rows, ...bottom.rows], options.color);
  const keep = Math.max(1, Math.floor(options.height));
  const shown = viewport(body.rows, focus, Math.max(1, keep - top.rows.length - bottom.rows.length), body.width, inner);
  const pad = Array.from({ length: Math.max(0, keep - top.rows.length - shown.length - bottom.rows.length) }, (): Cell[] => []);
  const all = [...top.rows, ...shown, ...pad, ...bottom.rows];
  return paint(all.length <= keep ? all : [...all.slice(0, Math.max(0, keep - bottom.rows.length)), ...bottom.rows.slice(-keep)], options.color);
}

export function homeFrame(snapshot: SwarmSnapshot, home: SwarmHome, options: SwarmFrameOptions): string[] {
  const stop = home.stops.find(item => item.key === options.selected);
  const seats = memberSeats(stop);
  const member = seats.find(monkey => monkey.key === options.member)?.key;
  const frame = { ...frameOf(options), member };
  const top = createCanvas(frame.width);
  homeHeader(top, snapshot, frame, options.now);
  const body = createCanvas(frame.width);
  const ranges: Ranges = { stops: new Map() };
  const x = frame.interactive ? 2 : 0;
  let y = 0;
  for (const tree of home.trees) y = drawTree(body, x, y, tree, frame, ranges) + 1;
  if (home.standing.length) drawStanding(body, x, y, home.standing, ranges);
  if (!home.stops.length) put(body, x, 0, "No agents, standing goals or routines are active on this host.", { dim: true });
  const focus = options.selected === undefined ? undefined : ranges.stops.get(options.selected);
  if (frame.interactive && focus) for (let row = focus[0]; row < focus[1]; row += 1) put(body, 0, row, "▌", { fg: GOLD });
  const bottom = createCanvas(frame.width);
  footer(bottom, frame, options, keysOf([
    "↑↓ select", seats.length > 0 && "←→ member", stop?.open && "enter open", stop?.decision && "a answer", member !== undefined && "l member log", "q quit",
  ]));
  return compose(top, body, bottom, focus, options, ranges.seat);
}

export function boardFrame(board: SwarmBoard, options: BoardFrameOptions): string[] {
  const frame: Frame = { ...frameOf(options), selected: board.stop.key };
  const body = createCanvas(frame.width);
  const section = (y: number, label: string, extra: string) => {
    ruler(body, y);
    write(body, 0, y + 1, [{ text: label, bold: true }, ...tags([extra])]);
    return y + 2;
  };
  const hero = !frame.plain && frame.width >= MINI_ROOM ? board.hero : undefined;
  const x = hero ? MINI_CELLS + 1 : 0;
  let y = 0;
  if (hero) sprite(body, 0, 0, monkeyPixels("orchestrator", monkeyFur(hero.fur), hero.agent.state, frame.tick, "mini"));
  write(body, x, y, [
    { text: "Swarm ", fg: BLUE, bold: true }, { text: `"${board.title}"`, bold: true },
    ...(board.branch ? [{ text: " · branch ", dim: true }, { text: board.branch, fg: GREEN }] : []),
    ...tags([plural(board.posts.length, "post"), board.cost]),
  ]);
  y += 1;
  const room = frame.width - x, word = tags([board.rest]), facts = tags(board.facts);
  const stages = board.unit && track(board.unit, frame, room - spanWidth(word) - spanWidth(facts));
  const joined = stages !== undefined && spanWidth(stages) + spanWidth(word) <= room;
  if (stages) { write(body, x, y, [...stages, ...(joined ? word : []), ...facts]); y += 1; }
  if (!joined) for (const text of wrap(board.rest, room, 4)) { put(body, x, y, text, { dim: true }); y += 1; }
  y = Math.max(noteLine(body, x, y, board.stop, frame), hero ? MINI_ROWS : 0);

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
  const member = frame.interactive ? boardMember(board, options.member) : undefined;
  const drawn = drawRoster(body, 2, y, board.monkeys, frame, member?.key);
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
