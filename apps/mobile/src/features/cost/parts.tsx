import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View, type StyleProp, type TextStyle } from "react-native";
import { ago } from "../../api/client";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { Chip, GlassButton } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { shortDate } from "../teams/model";
import { t } from "../teams/parts";
import { observeRating } from "./useCost";
import { IntervalBar, Sparkline } from "./charts";
import {
  accountName, compactTokens, monthName, money, parsePlanUsd, RATING_UNAVAILABLE, rubricMean, shortDay, usd,
  type AccountView, type DailyPoint, type ModelRow, type Money, type OwnerRating, type RatingTarget, type ProjectCostRow, type Rubric, type Suggestion, type TaskUsage,
} from "./model";

export function MoneyText({ value, style, prefixStyle }: { value: Money & { unmeasured?: number }; style?: StyleProp<TextStyle>; prefixStyle?: StyleProp<TextStyle> }) {
  const formatted = money(value);
  return <Text accessibilityLabel={formatted.none ? "unmeasured" : formatted.atLeast ? `at least ${formatted.text}` : formatted.text} style={[style, formatted.none && s.none]}>
    {formatted.atLeast ? <Text style={[s.prefix, prefixStyle]}>≥ </Text> : null}{formatted.text}
  </Text>;
}

export function Hero({ month, delta }: { month: { start: string; spent: Money; plansUsd: number; unmeasuredSessions: number }; delta: { text: string; direction: "up" | "down" | "flat" } | null }) {
  const withPlans = { usd: month.spent.usd + month.plansUsd, unpriced: month.spent.unpriced };
  return <View style={s.hero} accessible accessibilityLabel={`${monthName(month.start)}: ${money(month.spent).atLeast ? "at least " : ""}${usd(month.spent.usd)} metered${delta ? `, ${delta.text} vs last month` : ""}; ${usd(withPlans.usd)} with plans${month.unmeasuredSessions ? `; ${month.unmeasuredSessions} sessions unmeasured` : ""}`}>
    <Text style={s.caption}>{monthName(month.start)} · metered spend</Text>
    <View style={s.heroLine}>
      <MoneyText value={month.spent} style={s.heroValue} prefixStyle={s.heroPrefix} />
      {delta ? <Chip icon={delta.direction === "flat" ? undefined : <Glyph name={delta.direction} size={theme.icon.inline} color={theme.colors.mutedInk} />} label={delta.text} /> : null}
    </View>
    <Text style={s.muted}>With plans <MoneyText value={withPlans} />{month.unmeasuredSessions ? ` · ${month.unmeasuredSessions} unmeasured` : ""}</Text>
  </View>;
}

export function Legend({ entries, atLeast = false, unmeasured = 0 }: { entries: { id: string; label: string; color: string }[]; atLeast?: boolean; unmeasured?: number }) {
  return <View style={s.legend}>
    {entries.map(entry => <View key={entry.id} style={s.legendItem}><View style={[s.dot, { backgroundColor: entry.color }]} /><Text style={s.muted}>{entry.label}</Text></View>)}
    {atLeast ? <View style={s.legendItem}><Text style={[s.muted, s.mark]}>≥</Text><Text style={s.muted}>partly unpriced</Text></View> : null}
    {unmeasured ? <View style={s.legendItem}><Text style={[s.muted, s.mark]}>{unmeasured}</Text><Text style={s.muted}>unmeasured</Text></View> : null}
  </View>;
}

export function DayCaption({ day, days, accounts, colors, onSelect }: { day?: DailyPoint; days: DailyPoint[]; accounts: string[]; colors: Record<string, string>; onSelect: (date: string | undefined) => void }) {
  const index = day ? days.findIndex(item => item.date === day.date) : days.length;
  return <View style={s.dayCaption}>
    <View style={s.captionRow}>
      <Text style={s.captionMain} accessibilityLiveRegion="polite">{day ? `${shortDay(day.date)} · ${usd(day.usd)}` : `Last 30 days · ${usd(days.reduce((sum, item) => sum + item.usd, 0))}`}</Text>
      {days.length ? <View style={s.dayControls}>
        <GlassButton glyph="back" size={theme.size.target} label={day ? "Previous day" : "Show most recent day"} disabled={index <= 0} onPress={() => onSelect(days[index - 1]?.date)} />
        <GlassButton glyph="forward" size={theme.size.target} label="Next day" disabled={!day || index >= days.length - 1} onPress={() => onSelect(days[index + 1]?.date)} />
      </View> : null}
    </View>
    {day ? <View style={s.captionRow}>
      {accounts.filter(account => (day.byAccount[account] ?? 0) > 0).map(account => <View key={account} style={s.legendItem}>
        <View style={[s.dot, { backgroundColor: colors[account] ?? theme.colors.placeholder }]} /><Text style={s.caption}>{accountName(account)} {usd(day.byAccount[account]!)}</Text>
      </View>)}
      <Button compact secondary title="Show all days" onPress={() => onSelect(undefined)} />
    </View> : null}
  </View>;
}

export type PlanControl = { onSave: (planUsd: number | null) => Promise<void> };

export function AccountCard({ account, color, spark, plan }: { account: AccountView; color?: string; spark?: number[]; plan?: PlanControl }) {
  const balance = account.balance;
  const name = accountName(account.id);
  const value = balance ? `${usd(balance.amount)}${balance.currency.toUpperCase() !== "USD" ? ` ${balance.currency.toUpperCase()}` : ""}` : account.kind === "subscription" ? usd(account.planUsd ?? 0) : "—";
  const meta = account.kind === "subscription" ? "per month · plan" : balance ? `balance · ${ago(balance.asOf)}` : "no balance";
  const label = `${name}: ${account.kind === "subscription" ? `${value} per month plan` : balance ? `balance ${value} as of ${ago(balance.asOf)}${balance.stale ? ", stale" : ""}` : "no balance"}${account.month ? `, ${money(account.month).atLeast ? "at least " : ""}${usd(account.month.usd)} this month` : ""}`;
  const editable = Boolean(plan) && account.kind === "subscription";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function open() { setDraft(String(account.planUsd ?? 0)); setError(""); setEditing(true); }
  async function submit(planUsd: number | null) {
    if (!plan || busy) return;
    setBusy(true); setError("");
    try { await plan.onSave(planUsd); setEditing(false); }
    catch (cause) { setError(cause instanceof Error && cause.message ? cause.message : "Save failed"); }
    finally { setBusy(false); }
  }
  function save() {
    const parsed = parsePlanUsd(draft);
    if (!parsed.ok) { setError(parsed.error); return; }
    void submit(parsed.value);
  }
  return <View style={s.account}>
    <View accessible={!editing && !editable} accessibilityLabel={label} style={s.accountBody}>
      <View style={s.accountHead}>{color ? <View style={[s.dot, { backgroundColor: color }]} /> : null}<Text style={s.accountName}>{name}</Text>{balance?.stale ? <Chip label="stale" tone="attention" /> : null}</View>
      {editing ? <View style={s.planField}>
        <Text style={s.planPrefix}>$</Text>
        <TextInput accessibilityLabel={`${name} plan fee per month`} value={draft} onChangeText={setDraft} editable={!busy} autoFocus selectTextOnFocus
          keyboardType="decimal-pad" returnKeyType="done" maxLength={9} onSubmitEditing={save} placeholder="0" placeholderTextColor={theme.colors.placeholder} style={s.planInput} />
      </View> : <View style={s.accountLine}>
        {editable ? <Pressable accessibilityRole="button" accessibilityLabel={`Edit ${name} plan fee, ${value} per month`} onPress={open} style={({ pressed }) => [s.editableValueTarget, pressed && s.pressed]}>
          <Text style={[s.accountValue, s.editableValue]}>{value}</Text><Glyph name="edit" size={theme.icon.small} color={theme.colors.forest} />
        </Pressable> : <Text style={[s.accountValue, !balance && account.kind === "metered" && s.accountNone]}>{value}</Text>}
        {color && spark?.some(value => value > 0) ? <Sparkline values={spark} color={color} /> : null}
      </View>}
      <Text style={s.muted}>{meta}</Text>
      {editing ? <View style={s.planActions}>
        <Button compact title="Save" busy={busy} disabled={busy} onPress={save} />
        <Button compact secondary title="Cancel" disabled={busy} onPress={() => setEditing(false)} />
      </View> : null}
      {editing && account.planSource === "owner" ? <Pressable accessibilityRole="button" disabled={busy} onPress={() => void submit(null)} style={({ pressed }) => [s.planLinkTarget, pressed && s.pressed]}>
        <Text style={s.planLink}>Reset to default</Text>
      </Pressable> : null}
      {editing && error ? <Text accessibilityRole="alert" style={t.error}>{error}</Text> : null}
      {account.month ? <Text style={s.accountMonth}><MoneyText value={account.month} /> this month</Text> : null}
    </View>
  </View>;
}

export function ProjectRow({ project, onPress }: { project: ProjectCostRow; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={`Open ${project.name}: ${usd(project.month.usd)} this month, ${usd(project.total.usd)} accrued`} onPress={onPress} hitSlop={theme.space.iconGap}
    style={({ pressed }) => [s.row, pressed && s.pressed]}>
    <View style={s.rowMain}><Text style={s.rowTitle}>{project.name}</Text><Text style={s.muted}><MoneyText value={{ ...project.total, unmeasured: project.unmeasured }} /> accrued{project.unmeasured ? ` · ${project.unmeasured} unmeasured` : ""}</Text></View>
    <View style={s.monthFigure}><MoneyText value={project.month} style={s.rowFigure} /><Text style={s.muted}>this month</Text><Sparkline values={project.spark} color={theme.colors.forest} /></View><Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
  </Pressable>;
}

export function KindChips({ byKind }: { byKind: { goals: number; teams: number; sessions: number; briefings: number } }) {
  const items = [["Goals", byKind.goals], ["Runs", byKind.teams], ["Sessions", byKind.sessions], ["Briefings", byKind.briefings]] as const;
  return <View style={s.legend}>{items.filter(([, value]) => value > 0).map(([label, value]) => <Chip key={label} label={`${label} ${usd(value)}`} accessibilityLabel={`${label}: ${usd(value)}`} />)}</View>;
}

export function CostLine({ usage }: { usage?: TaskUsage }) {
  if (!usage) return null;
  return <Text style={t.note}><MoneyText value={usage} /> · {compactTokens(usage.tokens)} tok{usage.attempts > 1 ? ` · ${usage.attempts} attempts` : ""}</Text>;
}

export function RatingControl({ value, freshTarget, disabled, onRate, busy, error }: { value?: OwnerRating; freshTarget: RatingTarget | null; disabled: boolean; onRate: (score: OwnerRating["score"]) => void; busy: boolean; error: string }) {
  const key = freshTarget?.key;
  const baseline = freshTarget?.baseline;
  useEffect(() => {
    if (key && baseline) observeRating(key, baseline);
  }, [key, baseline]);
  const locked = disabled || busy;
  return <View style={s.rating}>
    <View style={s.ratingRow} accessibilityRole="radiogroup" accessibilityLabel="Your rating">
      <Text style={t.label}>Your rating</Text>
      <View style={s.ratingButtons}>{([1, 2, 3, 4, 5] as const).map(score => {
        const filled = Boolean(value && score <= value.score);
        return <Pressable key={score} accessibilityRole="radio" accessibilityLabel={`${score} of 5`} accessibilityState={{ selected: value?.score === score, disabled: locked }} disabled={locked}
          onPress={() => onRate(score)} style={({ pressed }) => [s.ratingButton, filled && s.ratingFilled, (locked || pressed) && s.dim]}>
          <Text style={[s.ratingDigit, filled && s.ratingDigitFilled]}>{score}</Text>
        </Pressable>;
      })}</View>
    </View>
    {busy ? <Text style={s.muted}>Recording…</Text> : value ? <Text style={s.muted}>{value.score}/5 · {shortDate(value.at)}</Text> : null}
    {error ? error === RATING_UNAVAILABLE ? <Text style={t.note}>{error}</Text> : <Text accessibilityRole="alert" style={t.error}>{error}</Text> : null}
  </View>;
}

export function RubricLine({ rubric }: { rubric: Rubric }) {
  return <Text style={t.note}>Reviewer rubric · correctness {rubric.correctness.score} · clean {rubric.cleanliness.score} · extend {rubric.extensibility.score} · docs {rubric.docs.score}</Text>;
}

export function ModelCard({ row, minAttempts }: { row: ModelRow; minAttempts: number }) {
  const mean = rubricMean(row.rubric);
  const facts = [
    row.metered ? row.medianUsd == null ? null : `median ${usd(row.medianUsd)}` : "plan · —",
    row.metered && row.usdPerMTok != null ? `${usd(row.usdPerMTok)}/MTok` : null,
    row.medianMinutes == null ? null : `${Math.round(row.medianMinutes)} min`,
    row.meanReviewRounds == null ? null : `${row.meanReviewRounds.toFixed(1)} rounds`,
    row.rubric && mean != null ? `rubric ${mean.toFixed(1)} (${row.rubric.n})` : null,
    row.owner ? `owner ${row.owner.mean.toFixed(1)} (${row.owner.n})` : null,
  ].filter(Boolean);
  return <View style={s.modelCard}>
    <View style={s.modelHead}><Avatar label={row.label} provider={row.provider} size={theme.size.avatarSmall} /><Text style={s.rowTitle}>{row.label}</Text><Chip label={`n ${row.attempts}`} accessibilityLabel={`${row.attempts} attempts`} /></View>
    <View style={s.modelRate}>
      <IntervalBar rate={row.rate} interval={row.rateInterval} enough={row.enough} />
      {row.enough ? <Text style={s.rate}>{Math.round(row.rate * 100)}%</Text> : <Text style={s.muted}>not enough data · {row.attempts}/{minAttempts}</Text>}
    </View>
    {facts.length ? <Text style={s.muted}>{facts.join(" · ")}</Text> : null}
  </View>;
}

export function SuggestionCard({ suggestion }: { suggestion: Suggestion }) {
  return <View style={s.modelCard}><Text style={t.body}>{suggestion.text}</Text><Text style={s.muted}>n {suggestion.n[0]} · {suggestion.n[1]} · advisory</Text></View>;
}

const s = StyleSheet.create({
  muted: { ...theme.type.label, color: theme.colors.mutedInk },
  mark: { fontWeight: "700", fontVariant: ["tabular-nums"] },
  prefix: { color: theme.colors.mutedInk },
  none: { color: theme.colors.placeholder, fontWeight: "400" },
  hero: { gap: theme.space.micro },
  heroLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  heroValue: { flexShrink: 1, ...theme.type.large, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  heroPrefix: { ...theme.type.screen, fontWeight: "500" },
  legend: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact, rowGap: theme.space.tight },
  legendItem: { flexDirection: "row", flexShrink: 1, alignItems: "center", gap: theme.space.tight },
  caption: { flexShrink: 1, ...theme.type.label, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  dayCaption: { gap: theme.space.iconGap },
  captionMain: { flex: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  dayControls: { flexDirection: "row", gap: theme.space.row },
  captionRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  dot: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.capsule },
  account: { paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  accountBody: { gap: theme.space.micro },
  accountHead: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap, marginBottom: theme.space.tight },
  accountName: { flexShrink: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  accountLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: theme.space.iconGap },
  accountValue: { flexShrink: 1, fontVariant: ["tabular-nums"], ...theme.type.screen, fontWeight: "600", color: theme.colors.ink },
  accountNone: { color: theme.colors.placeholder, fontWeight: "400" },
  editableValueTarget: { minHeight: theme.size.target, flexDirection: "row", flexShrink: 1, alignItems: "center", gap: theme.space.compact },
  editableValue: { color: theme.colors.forest },
  planField: { flexDirection: "row", alignItems: "center", gap: theme.space.micro, borderBottomWidth: theme.stroke.thin, borderBottomColor: theme.colors.fieldRule, paddingBottom: theme.space.micro },
  planPrefix: { ...theme.type.title, fontWeight: "600", color: theme.colors.mutedInk },
  planInput: { flex: 1, ...theme.type.screen, fontWeight: "600", color: theme.colors.ink, paddingVertical: 0, fontVariant: ["tabular-nums"] },
  planActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.iconGap, marginTop: theme.space.iconGap },
  planLinkTarget: { minHeight: theme.size.target, justifyContent: "center", alignSelf: "flex-start" },
  planLink: { ...theme.type.label, fontWeight: "600", color: theme.colors.secondaryInk, marginTop: theme.space.tight },
  accountMonth: { ...theme.type.label, color: theme.colors.ink, marginTop: theme.space.micro },
  row: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  rowMain: { flex: 1, minWidth: 0, gap: theme.space.micro },
  rowTitle: { flex: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  monthFigure: { alignItems: "flex-end", maxWidth: "45%", gap: theme.space.micro },
  rowFigure: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  rating: { gap: theme.space.tight },
  ratingRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  ratingButtons: { flexDirection: "row", maxWidth: "100%", flexWrap: "wrap", gap: theme.space.iconGap },
  ratingButton: { width: theme.size.target, height: theme.size.target, borderRadius: theme.radius.capsule, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.secondarySurface },
  ratingFilled: { backgroundColor: theme.colors.forest },
  ratingDigit: { ...theme.type.label, fontWeight: "600", color: theme.colors.secondaryInk },
  ratingDigitFilled: { color: theme.colors.white },
  dim: { opacity: 0.45 },
  modelCard: { gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  modelHead: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  modelRate: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  rate: { ...theme.type.label, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
});
