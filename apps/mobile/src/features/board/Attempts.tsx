import { Pressable, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import type { BoardItem } from "../../api/client";
import { StatusIcon } from "../../components/Icon";
import { age } from "../../status";
import { theme } from "../../theme";
import { Disclosure, t } from "../teams/parts";
import { boardKind, boardStatusLabel, subtaskProgressLabel } from "./model";

export function Attempts({ attempts, current, machine, now }: { attempts: BoardItem[]; current: string; machine: string; now: number }) {
  const router = useRouter();
  const open = (attempt: BoardItem) => {
    if (attempt.kind === "mission") router.replace({ pathname: "/mission/[id]", params: { id: attempt.id, machine } });
    else if (attempt.kind === "team") router.replace({ pathname: "/team/[id]", params: { id: attempt.id, machine } });
    else router.replace({ pathname: "/goal/[id]", params: { id: attempt.id, machine } });
  };
  const rows = <View>
    {attempts.map(attempt => {
      const viewing = attempt.id === current;
      const number = attempt.attempt?.number ?? 0;
      const started = age(attempt.createdAt ?? attempt.updatedAt, now);
      const progress = subtaskProgressLabel(attempt);
      return <Pressable key={`${attempt.kind}/${attempt.id}`} accessibilityRole="button" accessibilityState={{ selected: viewing, disabled: viewing }}
        accessibilityLabel={`Attempt ${number}, ${boardStatusLabel(attempt)}${progress ? `, ${progress} subtasks` : ""}${started ? `, started ${started} ago` : ""}${viewing ? ", viewing" : ""}`}
        disabled={viewing} onPress={() => open(attempt)} style={({ pressed }) => [s.row, pressed && !viewing && s.pressed]}>
        <View style={s.icon}><StatusIcon kind={boardKind(attempt)} size={theme.icon.small} /></View>
        <View style={s.main}>
          <View style={s.line}>
            <Text style={s.number}>Attempt {number}</Text>
            <Text style={t.note}>{boardStatusLabel(attempt)}</Text>
            {progress ? <Text style={s.progress}>{progress}</Text> : null}
            {started ? <Text style={t.note}>{started}</Text> : null}
            {viewing ? <Text style={s.viewing}>Viewing</Text> : null}
          </View>
          {attempt.detail ? <Text style={t.note} numberOfLines={1}>{attempt.detail}</Text> : null}
        </View>
      </Pressable>;
    })}
  </View>;
  return <Disclosure title={`Attempts (${attempts.length})`}>{rows}</Disclosure>;
}

const s = StyleSheet.create({
  row: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  icon: { width: theme.icon.action, alignItems: "center" },
  main: { flex: 1, minWidth: 0, gap: theme.space.micro },
  line: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: theme.space.compact },
  number: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  progress: { ...theme.type.label, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  viewing: { ...theme.type.label, fontWeight: "600", color: theme.colors.forest },
});
