import { Pressable, Text, View } from "react-native";
import type { Agent } from "@infinite/attention/swarm";
import { Glyph } from "../../components/Icon";
import { Comb, HiveGlyph } from "./Bee";
import { CELL_W } from "./look";
import type { Hive, HiveSection } from "./model";
import { useSwarmTheme } from "./styles";

type PressBee = (agent: Agent) => (() => void) | undefined;

function Section({ section, ruled, width, onPressBee }: { section: HiveSection; ruled: boolean; width: number; onPressBee: PressBee }) {
  const { s } = useSwarmTheme();
  return <View style={[s.section, ruled && s.sectionRule]}>
    {section.title || section.status ? <View style={s.sectionHead}>
      {section.title ? <Text style={s.sectionTitle} numberOfLines={1}>{section.title}</Text> : null}
      {section.status ? <Text style={s.sectionStatus} numberOfLines={1}>{section.status}</Text> : null}
    </View> : null}
    {section.track ? <View accessible accessibilityLabel={section.trackLabel} style={s.track}>
      {section.track.flatMap((step, index) => [
        index ? <Text key={`${step.stage}-gap`} style={s.step}>·</Text> : null,
        <Text key={step.stage} style={[s.step, step.phase === "reached" && s.stepReached, step.phase === "active" && s.stepActive]}>{step.label}</Text>,
      ])}
    </View> : null}
    <Comb bees={section.bees} width={width} onPressBee={onPressBee} />
    {section.note ? <View style={s.note}>
      <Text style={[s.noteMark, section.note.hot && s.hotText]}>▸</Text>
      <Text style={[s.noteText, section.note.hot && s.hotText]} numberOfLines={2}>{section.note.text}</Text>
    </View> : null}
  </View>;
}

export function HiveCard({ hive, width, onOpen, onPressBee }: { hive: Hive; width: number; onOpen?: () => void; onPressBee: PressBee }) {
  const { palette, s } = useSwarmTheme();
  const asks = hive.waiting ? `Needs you · ${hive.waiting}` : "";
  const spoken = [onOpen ? `Open ${hive.kind} ${hive.title}` : hive.title, hive.detail, hive.cost?.spoken, hive.waiting ? `${hive.waiting} waiting on you` : ""].filter(Boolean).join(", ");
  return <Pressable accessible={false} disabled={!onOpen} onPress={onOpen} style={({ pressed }) => [s.card, hive.rank === 0 && s.cardHot, pressed && s.pressed]}>
    <View style={s.head}>
      <View style={s.headMain} accessible accessibilityRole={onOpen ? "button" : "header"} accessibilityLabel={spoken}
        accessibilityActions={onOpen ? [{ name: "activate" }] : undefined} onAccessibilityAction={onOpen}>
        <View style={s.titleRow}>
          {hive.kind === "solo" ? <Glyph name="terminal" size={17} color={palette.ink} /> : <HiveGlyph size={18} color={palette.ink} filled={hive.kind === "mission"} />}
          <Text style={s.cardTitle} numberOfLines={1}>{hive.title}</Text>
          {asks ? <Text style={s.asks}>{asks}</Text> : null}
        </View>
        <View style={s.detailRow}>
          <Text style={s.detail} numberOfLines={1}>{hive.detail}</Text>
          {hive.cost ? <Text style={s.cost}>{hive.cost.text}</Text> : null}
        </View>
      </View>
      {hive.queen ? <Comb bees={[hive.queen]} width={CELL_W} onPressBee={onPressBee} /> : null}
    </View>
    {hive.sections.map((section, index) => <Section key={section.key} section={section} ruled={index > 0} width={width} onPressBee={onPressBee} />)}
  </Pressable>;
}
