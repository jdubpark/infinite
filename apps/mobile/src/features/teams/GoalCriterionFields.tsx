import { Pressable, StyleSheet, Text, TextInput, View, type KeyboardTypeOptions } from "react-native";
import {
  CRITERIA_LIMITS, RUBRIC_ITEMS, commandKey, commandText, draftNeedsPromotion, emptyDraft, kindLabels, pinLines,
  type CriteriaCommand, type CriterionDraft, type CriterionInput, type CriterionKind, type Direction,
} from "@infinite/attention";
import { Button } from "../../components/Button";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { Choices, t } from "./parts";
import { PIN_NOTE, PROMOTE_NOTE } from "./goal-criteria-view";

const KINDS = Object.keys(kindLabels) as CriterionKind[];
const DIRECTIONS: Record<Direction, string> = { "at-most": "At most", "at-least": "At least", between: "Between" };

function Field({ label, value, change, disabled, placeholder, multiline, maxLength, literal, keyboardType, note }: {
  label: string; value: string; change: (text: string) => void; disabled?: boolean; placeholder?: string; multiline?: boolean; maxLength?: number;
  literal?: boolean; keyboardType?: KeyboardTypeOptions; note?: string;
}) {
  return <>
    <Text style={t.label}>{label}</Text>
    <TextInput accessibilityLabel={label} value={value} onChangeText={change} editable={!disabled} multiline={multiline} maxLength={maxLength}
      autoCapitalize={literal ? "none" : undefined} autoCorrect={!literal} keyboardType={keyboardType}
      placeholder={placeholder} placeholderTextColor={theme.colors.placeholder} style={[t.input, multiline && s.multiline]} />
    {note ? <Text style={t.note}>{note}</Text> : null}
  </>;
}

export function CheckRow({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled }} disabled={disabled} onPress={() => onChange(!checked)}
    hitSlop={theme.space.tight} style={({ pressed }) => [s.check, (pressed || disabled) && s.dim]}>
    <View style={[s.box, checked && s.boxOn]}>{checked ? <Glyph name="check" size={theme.icon.small} color={theme.colors.white} /> : null}</View>
    <Text style={[t.body, s.fill]}>{label}</Text>
  </Pressable>;
}

export function PromoteToggle({ checked, disabled, change }: { checked: boolean; disabled?: boolean; change: (value: boolean) => void }) {
  return <View style={s.promote}>
    <CheckRow label="Upgrade the record to version 2" checked={checked} disabled={disabled} onChange={change} />
    <Text style={t.note}>{PROMOTE_NOTE}</Text>
  </View>;
}

export function CriterionFields({ draft, checks, editing, disabled, change }: {
  draft: CriterionDraft; checks: readonly CriteriaCommand[]; editing?: boolean; disabled?: boolean; change: (next: CriterionDraft) => void;
}) {
  const set = (values: Partial<CriterionDraft>) => change({ ...draft, ...values });
  const runs = draft.kind === "command" || draft.kind === "metric";
  const rubrics = draft.rubric in RUBRIC_ITEMS ? RUBRIC_ITEMS : { ...RUBRIC_ITEMS, [draft.rubric]: `Keep ${draft.rubric}` };
  const runKeys = [...(editing ? [""] : []), ...checks.map(commandKey)];
  return <View style={s.fields}>
    {editing ? <Text style={t.note}>{draft.kind === "other" ? "The check and threshold stay as stored." : kindLabels[draft.kind]}</Text> : <>
      <Text style={t.label}>Kind of check</Text>
      <Choices values={KINDS} selected={draft.kind === "other" ? undefined : draft.kind} label={kind => kindLabels[kind]} disabled={disabled} onSelect={kind => set({ kind, check: "" })} />
    </>}
    <Field label="What it checks" value={draft.statement} change={statement => set({ statement })} disabled={disabled} multiline maxLength={CRITERIA_LIMITS.statementBytes}
      placeholder={draft.kind === "metric" ? "Cold start stays under 900 ms on the benchmark" : "Describe the result a reviewer should see"} />
    {draft.kind === "judgement" ? <>
      <Text style={t.label}>The evaluator asks whether the work</Text>
      <Choices values={Object.keys(rubrics)} selected={draft.rubric} label={item => rubrics[item]} disabled={disabled} onSelect={rubric => set({ rubric })} />
    </> : null}
    {runs ? <>
      <Text style={t.label}>Configured check</Text>
      {runKeys.length ? <Choices values={runKeys} selected={draft.check} disabled={disabled} onSelect={check => set({ check })}
        label={key => key === "" ? "Keep the current check" : commandText(checks.find(run => commandKey(run) === key)!)} />
        : <Text style={t.warning}>This workspace has no configured checks. Add one on the host, or choose another kind.</Text>}
    </> : null}
    {draft.kind === "metric" ? <>
      <Field label="Metric name" value={draft.metricName} change={metricName => set({ metricName })} disabled={disabled} maxLength={40} literal placeholder="cold_start_ms"
        note="The check reports it with infinite-metric NAME VALUE." />
      <Text style={t.label}>Bound</Text>
      <Choices values={Object.keys(DIRECTIONS) as Direction[]} selected={draft.direction} label={value => DIRECTIONS[value]} disabled={disabled} onSelect={direction => set({ direction })} />
      <View style={s.pair}>
        {draft.direction === "between" ? <View style={s.fill}><Field label="From" value={draft.low} change={low => set({ low })} disabled={disabled} keyboardType="numbers-and-punctuation" /></View> : null}
        <View style={s.fill}><Field label={draft.direction === "between" ? "To" : "Target"} value={draft.target} change={target => set({ target })} disabled={disabled} keyboardType="numbers-and-punctuation" /></View>
        <View style={s.fill}><Field label="Unit (optional)" value={draft.unit} change={unit => set({ unit })} disabled={disabled} maxLength={16} literal placeholder="ms" /></View>
      </View>
    </> : null}
    {draft.kind === "artifact" ? <>
      <Field label="File" value={draft.artifactPath} change={artifactPath => set({ artifactPath })} disabled={disabled} maxLength={CRITERIA_LIMITS.pathChars} literal placeholder="reports/summary.json" />
      <Field label="Count location (optional JSON pointer)" value={draft.artifactCount} change={artifactCount => set({ artifactCount })} disabled={disabled} maxLength={520} literal placeholder="/results/passed" />
      {draft.artifactCount !== "" ? <View style={s.pair}>
        <View style={s.fill}><Field label="Minimum count" value={draft.countMin} change={countMin => set({ countMin })} disabled={disabled} keyboardType="number-pad" /></View>
        <View style={s.fill}><Field label="Maximum count" value={draft.countMax} change={countMax => set({ countMax })} disabled={disabled} keyboardType="number-pad" /></View>
      </View> : null}
    </> : null}
    <Field label={draft.kind === "metric" ? "Pinned files (at least one)" : "Pinned files (optional)"} value={draft.pins} change={pins => set({ pins })} disabled={disabled} multiline literal
      placeholder="bench/cold-start.ts" note={PIN_NOTE + (editing ? " Clear every line to remove all pins." : "")} />
    {editing && pinLines(draft.pins).length > 0 ? <CheckRow label="Re-pin these files at the current tip of the base branch" checked={draft.repin} disabled={disabled} onChange={repin => set({ repin })} /> : null}
  </View>;
}

export function CreateCriteria({ drafts, checks, promote, pending, disabled, change, changePromote }: {
  drafts: CriterionDraft[]; checks: readonly CriteriaCommand[]; promote: boolean; pending?: { criteria?: CriterionInput[]; promote?: true }; disabled?: boolean;
  change: (next: CriterionDraft[]) => void; changePromote: (value: boolean) => void;
}) {
  const count = pending?.criteria?.length ?? 0;
  return <View style={s.create}>
    <Text style={[t.label, s.heading]}>Objective criteria (optional)</Text>
    <Text style={t.note}>Each criterion is checked every cycle as evidence. The success criteria above stay criterion c0, and only your assessment records the goal as achieved.</Text>
    {pending ? <Text style={t.note}>{count ? `The unconfirmed request carries ${count} ${count === 1 ? "criterion" : "criteria"}${pending.promote ? " and the record upgrade" : ""}. Retry sends them unchanged.` : "The unconfirmed request carries no criteria."}</Text> : <>
      {drafts.map((draft, index) => <View key={index} style={t.card}>
        <View style={s.cardHead}>
          <Text style={[t.strong, s.fill]}>Criterion {index + 1}</Text>
          <Button compact secondary glyph="close" title="Remove" accessibilityLabel={`Remove criterion ${index + 1}`} disabled={disabled} onPress={() => change(drafts.filter((_, at) => at !== index))} />
        </View>
        <CriterionFields draft={draft} checks={checks} disabled={disabled} change={next => change(drafts.map((value, at) => (at === index ? next : value)))} />
      </View>)}
      {drafts.length < CRITERIA_LIMITS.creationCriteria ? <View style={s.start}><Button compact secondary glyph="plus" title="Add a criterion" disabled={disabled} onPress={() => change([...drafts, emptyDraft()])} /></View> : null}
      {draftNeedsPromotion(drafts) ? <PromoteToggle checked={promote} disabled={disabled} change={changePromote} /> : null}
    </>}
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  fields: { gap: theme.space.iconGap },
  multiline: { minHeight: theme.size.shortEditor, textAlignVertical: "top" },
  pair: { flexDirection: "row", gap: theme.space.compact, alignItems: "flex-end" },
  check: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.target, paddingVertical: theme.space.iconGap },
  box: { width: theme.size.check, height: theme.size.check, borderRadius: theme.radius.small, borderWidth: theme.stroke.outline, borderColor: theme.colors.fieldRule, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.white },
  boxOn: { backgroundColor: theme.colors.forest, borderColor: theme.colors.forest },
  dim: { opacity: 0.55 },
  promote: { gap: theme.space.micro, marginTop: theme.space.iconGap },
  create: { gap: theme.space.compact, marginTop: theme.space.section },
  heading: { ...theme.type.body, marginTop: 0 },
  cardHead: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  start: { alignItems: "flex-start" },
});
