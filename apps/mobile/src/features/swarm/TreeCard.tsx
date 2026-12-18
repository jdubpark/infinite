import { Pressable, Text, View } from "react-native";
import { Glyph } from "../../components/Icon";
import { Roster } from "./Monkey";
import type { Branch, Monkey, TrackStep, Tree } from "./model";
import { useSwarmTheme } from "./styles";

type PressMonkey = (monkey: Monkey) => void;

export function StageDots({ track, label }: { track: readonly TrackStep[]; label: string }) {
  const { s } = useSwarmTheme();
  return <View accessible accessibilityLabel={label} style={s.dots}>
    {track.map(step => <View key={step.stage} style={[s.dot, step.phase === "reached" && s.dotReached, step.phase === "active" && s.dotActive]} />)}
  </View>;
}

export function StageTrack({ track, label }: { track: readonly TrackStep[]; label?: string }) {
  const { s } = useSwarmTheme();
  return <View accessible accessibilityLabel={label} style={s.track}>
    {track.flatMap((step, index) => [
      index ? <Text key={`${step.stage}-gap`} style={s.step}>›</Text> : null,
      <Text key={step.stage} style={[s.step, step.phase === "reached" && s.stepReached, step.phase === "active" && s.stepActive]}>{step.label}</Text>,
    ])}
  </View>;
}

export function BranchName({ branch }: { branch: string }) {
  const { s } = useSwarmTheme();
  return <Text style={s.branchWord} numberOfLines={1}>branch <Text style={s.branchName}>{branch}</Text></Text>;
}

function BranchSection({ branch, ruled, width, onOpen, onPressMonkey }: { branch: Branch; ruled: boolean; width: number; onOpen?: () => void; onPressMonkey: PressMonkey }) {
  const { palette, s } = useSwarmTheme();
  const head = branch.title || branch.status || branch.branch || branch.track ? <View style={s.sectionHead}>
    {branch.title || branch.status ? <View style={s.sectionLine}>
      {branch.title ? <Text style={s.sectionTitle} numberOfLines={1}>{branch.title}</Text> : null}
      {branch.status ? <Text style={s.sectionStatus} numberOfLines={1}>{branch.status}</Text> : null}
      {onOpen ? <View style={s.sectionEnd}><Glyph name="forward" size={11} color={palette.mutedInk} /></View> : null}
    </View> : null}
    {branch.branch ? <BranchName branch={branch.branch} /> : null}
    {branch.track ? <StageTrack track={branch.track} label={branch.trackLabel} /> : null}
  </View> : null;
  return <View style={[s.section, ruled && s.sectionRule]}>
    {head && onOpen ? <Pressable accessibilityRole="button" accessibilityLabel={`Open team ${branch.title ?? ""}`} onPress={onOpen} style={({ pressed }) => pressed && s.pressed}>{head}</Pressable> : head}
    <Roster monkeys={branch.monkeys} width={width} onPress={onPressMonkey} />
    {branch.note ? <View style={s.note}>
      <Text style={[s.noteMark, branch.note.hot && s.hotText]}>▸</Text>
      <Text style={[s.noteText, branch.note.hot && s.hotText]} numberOfLines={2}>{branch.note.text}</Text>
    </View> : null}
  </View>;
}

export function TreeCard({ tree, width, onOpen, onOpenTeam, onPressMonkey }: { tree: Tree; width: number; onOpen?: () => void; onOpenTeam: (teamId: string) => void; onPressMonkey: PressMonkey }) {
  const { palette, s } = useSwarmTheme();
  const asks = tree.waiting ? `Needs you · ${tree.waiting}` : "";
  const spoken = [onOpen ? `Open ${tree.kind} ${tree.title}` : tree.title, tree.detail, tree.cost?.spoken, tree.waiting ? `${tree.waiting} waiting on you` : ""].filter(Boolean).join(", ");
  const nested = tree.kind === "mission";
  return <Pressable accessible={false} disabled={!onOpen} onPress={onOpen} style={({ pressed }) => [s.card, tree.rank === 0 && s.cardHot, pressed && s.pressed]}>
    <View style={s.headMain} accessible accessibilityRole={onOpen ? "button" : "header"} accessibilityLabel={spoken}
      accessibilityActions={onOpen ? [{ name: "activate" }] : undefined} onAccessibilityAction={onOpen}>
      <View style={s.titleRow}>
        <Glyph name={tree.kind === "mission" ? "stack" : tree.kind === "team" ? "people" : "terminal"} size={17} color={palette.ink} />
        <Text style={s.cardTitle} numberOfLines={1}>{tree.title}</Text>
        {asks ? <Text style={s.asks}>{asks}</Text> : null}
      </View>
      <View style={s.detailRow}>
        <Text style={s.detail} numberOfLines={1}>{tree.detail}</Text>
        {tree.cost ? <Text style={s.cost}>{tree.cost.text}</Text> : null}
      </View>
    </View>
    {tree.boss ? <Roster monkeys={[tree.boss]} width={width} onPress={onPressMonkey} /> : null}
    {tree.branches.map((branch, index) => {
      const teamId = nested ? branch.teamId : undefined;
      return <BranchSection key={branch.key} branch={branch} ruled={index > 0 || Boolean(tree.boss)} width={width}
        onOpen={teamId ? () => onOpenTeam(teamId) : undefined} onPressMonkey={onPressMonkey} />;
    })}
  </Pressable>;
}
