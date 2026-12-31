import { theme } from "../../theme";
import { Pressable, Text, View } from "react-native";
import type { SwarmModel } from "@infinite/attention/swarm";
import { Glyph } from "../../components/Icon";
import { Roster } from "./Monkey";
import type { Branch, Monkey, TrackStep, Tree, TreeNote } from "./model";
import { useSwarmTheme } from "./styles";
import { SwarmIcon } from "./SwarmIcon";

type PressMonkey = (monkey: Monkey) => void;

export function StageDots({ track, label }: { track: readonly TrackStep[]; label: string }) {
  const { s } = useSwarmTheme();
  return <View accessible accessibilityLabel={label} style={s.dots}>
    {track.map(step => <View key={step.stage} style={[s.dot, step.phase === "reached" && s.dotReached, step.phase === "active" && s.dotActive]} />)}
  </View>;
}

export function WaitingCount({ count, waitsOn }: { count: number; waitsOn: SwarmModel["waitsOn"] }) {
  const { palette, s } = useSwarmTheme();
  if (!count) return null;
  return <View accessible accessibilityLabel={`${count} waiting on ${waitsOn}`} style={s.inline}>
    <SwarmIcon name="needs-you" size={theme.icon.small} color={palette.hot} />
    <Text style={s.asks}>{count}</Text>
  </View>;
}

export function WaitNote({ note }: { note: TreeNote }) {
  const { palette, s } = useSwarmTheme();
  return <View style={s.note}>
    <SwarmIcon name={note.icon} size={theme.icon.small} color={note.hot ? palette.hot : palette.mutedInk} />
    <Text style={[s.noteText, note.hot && s.hotText]}>{note.text}</Text>
  </View>;
}

function BranchSection({ branch, nested, ruled, width, fontScale, onOpen, onPressMonkey }: { branch: Branch; nested: boolean; ruled: boolean; width: number; fontScale: number; onOpen?: () => void; onPressMonkey: PressMonkey }) {
  const { palette, s } = useSwarmTheme();
  const title = nested ? branch.title : undefined;
  const status = branch.status ?? (nested ? branch.trackLabel : undefined);
  const head = title || status ? <View style={s.sectionLine}>
    {onOpen ? <SwarmIcon name="team" size={theme.icon.small} color={palette.mutedInk} /> : null}
    {title ? <Text style={s.sectionTitle} numberOfLines={2}>{title}</Text> : null}
    {status ? <Text style={s.sectionStatus}>{status}</Text> : null}
    {onOpen ? <View style={s.sectionEnd}><Glyph name="forward" size={theme.icon.inline} color={palette.mutedInk} /></View> : null}
  </View> : null;
  return <View style={[s.section, ruled && s.sectionRule]}>
    {head && onOpen ? <Pressable accessibilityRole="button" accessibilityLabel={[`Open team ${branch.title ?? ""}`, status].filter(Boolean).join(", ")} onPress={onOpen} style={({ pressed }) => [s.teamLink, pressed && s.pressed]}>{head}</Pressable> : head}
    {branch.note ? <WaitNote note={branch.note} /> : null}
    <Roster monkeys={branch.monkeys} width={width} fontScale={fontScale} onPress={onPressMonkey} />
  </View>;
}

export function TreeCard({ tree, waitsOn, width, fontScale, onOpen, onOpenTeam, onPressMonkey }: { tree: Tree; waitsOn: SwarmModel["waitsOn"]; width: number; fontScale: number; onOpen?: () => void; onOpenTeam: (teamId: string) => void; onPressMonkey: PressMonkey }) {
  const { palette, s } = useSwarmTheme();
  const spoken = [onOpen ? `Open ${tree.kind} ${tree.title}` : tree.title, tree.detail, tree.cost?.spoken, tree.waiting ? `${tree.waiting} waiting on ${waitsOn}` : ""].filter(Boolean).join(", ");
  const nested = tree.kind === "mission";
  const head = <>
    <View style={s.titleRow}>
      <SwarmIcon name={tree.kind} size={theme.icon.action} color={palette.ink} />
      <Text style={s.cardTitle} numberOfLines={2}>{tree.title}</Text>
      <WaitingCount count={tree.waiting} waitsOn={waitsOn} />
      {onOpen ? <Glyph name="forward" size={theme.icon.inline} color={palette.mutedInk} /> : null}
    </View>
    {tree.subtitle || tree.cost ? <View style={s.detailRow}>
      {tree.subtitle ? <Text style={s.detail} numberOfLines={2}>{tree.subtitle}</Text> : null}
      {tree.cost ? <Text style={s.cost}>{tree.cost.text}</Text> : null}
    </View> : null}
  </>;
  return <View style={s.card}>
    {onOpen ? <Pressable accessibilityRole="button" accessibilityLabel={spoken} onPress={onOpen} style={({ pressed }) => [s.headMain, pressed && s.pressed]}>{head}</Pressable>
      : <View accessible accessibilityRole="header" accessibilityLabel={spoken} style={s.headMain}>{head}</View>}
    {tree.boss ? <Roster monkeys={[tree.boss]} width={width} fontScale={fontScale} onPress={onPressMonkey} /> : null}
    {tree.branches.map((branch, index) => {
      const teamId = nested ? branch.teamId : undefined;
      return <BranchSection key={branch.key} branch={branch} nested={nested} ruled={index > 0 || Boolean(tree.boss)} width={width} fontScale={fontScale}
        onOpen={teamId ? () => onOpenTeam(teamId) : undefined} onPressMonkey={onPressMonkey} />;
    })}
  </View>;
}
