import { STAGES, STAGE_LABEL, type LiveUnit, type Stage, type Swarm, type SwarmModel, type Unit } from "@infinite/attention/swarm";
import {
  costLabel, furOrder, stageTrack, toMonkey, trackLabel, unitMonkeys, unitNote,
  type CostLabel, type Monkey, type TrackStep, type TreeContext, type TreeNote,
} from "./model";

export const STAGE_TITLE: Record<Stage, string> = {
  plan: "Plan", scout: "Scout", build: "Build", integrate: "Integrate", check: "Check", review: "Review", ship: "Ship",
};

export type LaneUnit = {
  key: string;
  teamId: string;
  title: string;
  context: string;
  stage: Stage;
  track: TrackStep[];
  trackLabel: string;
  facts: string;
  cost?: CostLabel;
  note?: TreeNote;
  monkeys: Monkey[];
  waiting: number;
  rank: 0 | 1 | 2;
};
export type LaneSection = { stage: Stage; title: string; units: LaneUnit[]; agents: number; waiting: number };
export type LaneGhost = { key: string; title: string; detail: string };
export type LaneStop = { stage: Stage; label: string; units: number; waiting: number };
export type Lanes = { stops: LaneStop[]; sections: LaneSection[]; loose: Monkey[]; ghosts: LaneGhost[] };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export const laneStage = (unit: Pick<Unit, "active" | "reached">): Stage => unit.active ?? unit.reached;

export function checksWords(checks: LiveUnit["checks"]): string {
  const parts = [checks.passed ? `${checks.passed} passed` : "", checks.failed ? `${checks.failed} failed` : "", checks.running ? `${checks.running} running` : ""].filter(Boolean);
  return parts.length ? `checks ${parts.join(", ")}` : "";
}

function laneRank(unit: LiveUnit): LaneUnit["rank"] {
  const agents = [...unit.agents, ...unit.side];
  if (unit.waiting > 0 || unit.hold === "input" || agents.some(agent => agent.state === "needs-you")) return 0;
  return agents.some(agent => agent.state === "fault") ? 1 : 2;
}

export function buildLanes(model: SwarmModel, context: TreeContext): Lanes {
  const order = furOrder(context.teams);
  const units: LaneUnit[] = [];
  const loose: Monkey[] = [];
  const ghosts: LaneGhost[] = [];
  const add = (swarm: Swarm, unit: Unit) => {
    if (!unit.live) return;
    const mission = swarm.kind === "mission" ? `mission ${swarm.title}` : "";
    const cycle = unit.goalCycle === undefined ? "" : `goal cycle ${unit.goalCycle}`;
    units.push({
      key: unit.id, teamId: unit.id, title: unit.title,
      context: [mission, context.projectName(unit.projectId), `r${unit.revision}`, cycle].filter(Boolean).join(" · "),
      stage: laneStage(unit), track: stageTrack(unit), trackLabel: trackLabel(unit),
      facts: [checksWords(unit.checks), unit.workers ? `${unit.workers.running} of ${unit.workers.limit} slots` : ""].filter(Boolean).join(" · "),
      cost: costLabel(unit.costUsd, unit.unmeasured), note: unitNote(unit),
      monkeys: unitMonkeys(unit, order, context.now), rank: laneRank(unit),
      waiting: unit.waiting + [...unit.agents, ...unit.side].filter(agent => agent.state === "needs-you").length,
    });
  };
  for (const swarm of model.live) {
    switch (swarm.kind) {
      case "mission":
        if (swarm.coordinator) loose.push(toMonkey(swarm.coordinator, order, context.now));
        for (const unit of swarm.units) add(swarm, unit);
        for (const ghost of swarm.ghosts) ghosts.push({
          key: JSON.stringify([swarm.id, ghost.id]), title: ghost.title,
          detail: [`mission ${swarm.title}`, ghost.status === "blocked" ? "blocked" : "queued", ghost.after.length ? `after ${ghost.after.join(", ")}` : ""].filter(Boolean).join(" · "),
        });
        break;
      case "team":
        for (const unit of swarm.units) add(swarm, unit);
        break;
      case "solo":
        for (const agent of swarm.loose) loose.push(toMonkey(agent, order, context.now));
        break;
    }
  }
  const sections = STAGES.map((stage): LaneSection => {
    const here = units.filter(unit => unit.stage === stage).sort((a, b) => a.rank - b.rank);
    return {
      stage, title: STAGE_TITLE[stage], units: here,
      agents: here.reduce((sum, unit) => sum + unit.monkeys.length, 0), waiting: here.reduce((sum, unit) => sum + unit.waiting, 0),
    };
  });
  return {
    stops: sections.map(section => ({ stage: section.stage, label: STAGE_LABEL[section.stage], units: section.units.length, waiting: section.waiting })),
    sections: sections.filter(section => section.units.length > 0),
    loose,
    ghosts,
  };
}

export function sectionLine(section: Pick<LaneSection, "units" | "agents" | "waiting">): string {
  return [plural(section.units.length, "team"), plural(section.agents, "agent"), section.waiting ? `${section.waiting} waiting on you` : ""].filter(Boolean).join(" · ");
}

export function stopLabel(stop: LaneStop): string {
  const title = STAGE_TITLE[stop.stage];
  if (!stop.units) return `${title}, no teams`;
  return `Jump to ${title}, ${plural(stop.units, "team")}${stop.waiting ? `, ${stop.waiting} waiting on you` : ""}`;
}

export const laneAgents = (lanes: Lanes): Monkey[] => [...lanes.loose, ...lanes.sections.flatMap(section => section.units.flatMap(unit => unit.monkeys))];
