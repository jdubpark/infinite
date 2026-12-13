import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Crypto from "expo-crypto";
import { useRouter } from "expo-router";
import { PROVIDER_NAMES, deriveMoments, type Provider } from "@infinite/attention";
import {
  api,
  ApiError,
  connectionKey,
  createFollowUp,
  deleteFollowUp,
  getThread,
  listFollowUps,
  moveSession,
  moveThread,
  providerAccounts,
  switchThread,
  updateFollowUp,
  type Connection,
  type EffortLevel,
  type ExecutionLocation,
  type FollowUpItem,
  type FollowUpMode,
  type FollowUpQueueState,
  type Me,
  type ProviderAccountsResponse,
  type SessionDetail,
  type Thread,
  type ThreadMovePackage,
  type ThreadMoveReceipt,
} from "../../api/client";
import { recordMachineMe, useMachineProfiles } from "../../store/machines";
import {
  enqueueOfflineFollowUp,
  flushOfflineOutbox,
  removeOfflineFollowUp,
  updateOfflineFollowUp,
  useOfflineFollowUps,
  type OfflineFollowUpItem,
} from "../../store/outbox";
import { useLive } from "../../api/useLive";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { useKeyboardPadding } from "../../components/keyboard";
import { Composer, ControlDock, type ComposerAccess } from "../../components/Composer";
import { DecisionCard } from "../../components/DecisionCard";
import { MomentRow } from "../../components/MomentRow";
import { FloatingNotice } from "../../components/FloatingNotice";
import { NowCard } from "../../components/NowCard";
import { Chip, GlassButton, LiveStatus, Segmented, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { StatePill } from "../../components/StatePill";
import { theme } from "../../theme";
import { DictationNotice } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import { WaveP2Controls, foldPasteChange, sendComposedWithChips, type ComposerQuoteChip } from "./WaveP2Sheet";
import { ROLE_NAMES } from "../teams/model";
import { MissionManagedLine } from "../board/MissionManagedLine";
import { HaltBanner } from "../halt/HaltBanner";
import { Conversation } from "./Conversation";
import { Files } from "./Files";
import { Lifecycle } from "./Lifecycle";
import { useAnswer } from "./useAnswer";
import { useControlSync, useSessionControl } from "./useSessionControl";
import { useSignals } from "./useSignals";
import { useSteering } from "./useSteering";

export function Brief({
  connection,
  id,
}: {
  connection: Connection;
  id: string;
}) {
  const router = useRouter();
  const keyboardPadding = useKeyboardPadding();
  const [tab, setTab] = useState<"chat" | "activity" | "files">("chat");
  const [conversationStale, setConversationStale] = useState(false);
  const [composerHeight, setComposerHeight] = useState(0);
  const control = useSessionControl(connection, id);
  const {
    data: poll,
    online,
    stale,
    seen,
    refresh,
  } = useLive(connection, {
    topics: [`session/${id}`],
    intervalMs: 1500,
    deps: [id],
    load: async () => {
      const revision = control.generation();
      const session = await api<SessionDetail>(connection, `/sessions/${id}`);
      return { session, revision, receivedAt: Date.now() };
    },
    select: (topic, payload) => topic === `session/${id}`
      ? { session: (payload as { state: SessionDetail }).state, revision: control.generation(), receivedAt: Date.now() }
      : undefined,
  });
  const session = poll?.session ?? null;
  useControlSync(control, poll, stale);
  const missionId = session?.managedBy?.missionId;
  const needsYou = session?.attention.state === "needs-you";
  const missionLocked = Boolean(missionId) && !needsYou;
  const { forget } = control;
  useEffect(() => {
    if (missionLocked) forget(true);
  }, [forget, missionLocked]);
  const [me, setMe] = useState<Me | null>(null);
  const needMe = me === null && online;
  useEffect(() => {
    if (!needMe) return;
    let active = true;
    api<Me>(connection, "/me").then(
      (value) => {
        if (active) setMe(value);
        void recordMachineMe(connection, value);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [connection, needMe, seen]);

  const { events: signals } = useSignals(connection, id);
  const moments = useMemo(() => deriveMoments(signals), [signals]);
  const requiresControl = !missionLocked && session?.capabilities?.inputControl === 1;
  const steering = useSteering(connection, id, refresh, control, {
    draftKey: `${connectionKey(connection)}/${id}/brief`,
    requiresControl,
    managed: missionLocked,
  });
  const prompt =
    session?.attention.state === "needs-you"
      ? session.attention.prompt
      : undefined;
  const answering = useAnswer(
    connection,
    id,
    prompt,
    refresh,
    control,
    requiresControl,
  );

  const running = session?.status === "running";
  const controlled = !requiresControl || control.lease !== null;
  const permitted =
    me !== null &&
    me.role !== "viewer" &&
    me.capabilities?.answer !== false &&
    !answering.forbidden;
  const readOnly = answering.forbidden || (me !== null && !permitted);
  const canAnswer = permitted && online && running && controlled;
  const canSteer =
    online && running && me !== null && me.role !== "viewer" && controlled && !missionLocked;
  const blocked = session?.attention.prompt
    ? "Answer the prompt above, or reply instead."
    : running && session?.attention.state === "unavailable"
      ? "This session predates the Brief. Use the terminal to type."
      : undefined;
  const [p2, setP2] = useState<{ chips: ComposerQuoteChip[]; busy: boolean; epoch: number }>({ chips: [], busy: false, epoch: 0 });
  const canSend = canSteer && !session?.team && !blocked && !steering.busy && !p2.busy && Boolean(steering.text.trim() || p2.chips.length);
  const composerShown = me !== null && me.role !== "viewer" && running && !missionId && !session?.team;
  const fieldShown = composerShown && controlled;
  const dictation = useDictation({
    connection,
    value: steering.text,
    onChange: steering.setText,
    maxLength: 32000,
    disabled: !fieldShown || Boolean(blocked) || steering.busy || steering.pending,
  });
  function send() {
    if (!canSend) return;
    if (!p2.chips.length) { void steering.send(); return; }
    setP2(prev => ({ ...prev, busy: true }));
    void sendComposedWithChips(connection, thread?.id ?? session?.threadId ?? id, steering.text, p2.chips).then(
      () => { steering.setText(""); setP2(prev => ({ chips: [], busy: false, epoch: prev.epoch + 1 })); refresh(); },
      (error) => { setP2(prev => ({ ...prev, busy: false })); Alert.alert("Send failed", (error as Error).message); },
    );
  }
  const controlGate =
    online && running && !controlled
      ? control.holder
        ? `${control.holder.label} has control. Take over below to answer here.`
        : "Take control below to answer from this phone."
      : undefined;

  async function takeControl(takeover: boolean) {
    await control.claim(takeover);
    refresh();
  }
  const access: ComposerAccess | undefined = !requiresControl
    ? undefined
    : control.lease
      ? { kind: "held", onRelease: () => { control.forget(true); refresh(); } }
      : { kind: "take", holder: control.holder?.label, busy: control.busy, disabled: !online, onTake: () => void takeControl(Boolean(control.holder)) };
  function back() {
    if (router.canGoBack()) router.back();
    else router.replace({ pathname: "/", params: { machine: connectionKey(connection) } });
  }
  function openTerminal() {
    router.push({ pathname: "/session/[id]/terminal", params: { id, machine: connectionKey(connection) } });
  }

  const machine = connectionKey(connection);
  const profiles = useMachineProfiles();
  const offlineFollowUps = useOfflineFollowUps(machine, id);
  const offlineFlushSignature = useMemo(
    () => offlineFollowUps.map(item => `${item.id}:${item.revision}`).join("|"),
    [offlineFollowUps],
  );
  const [thread, setThread] = useState<Thread | null>(null);
  const [accountsData, setAccountsData] = useState<ProviderAccountsResponse | null>(null);
  const [followUpQueue, setFollowUpQueue] = useState<FollowUpQueueState | null>(null);
  const [activePanel, setActivePanel] = useState<"none" | "switch" | "followups" | "move">("none");
  const [followUpText, setFollowUpText] = useState("");
  const [followUpBusy, setFollowUpBusy] = useState(false);
  const [followUpNotice, setFollowUpNotice] = useState("");
  const [editingFollowUp, setEditingFollowUp] = useState<{ kind: "host" | "offline"; id: string; text: string; revision: number } | null>(null);
  const [switchProvider, setSwitchProvider] = useState<Provider | undefined>(undefined);
  const [switchAccountId, setSwitchAccountId] = useState<string | undefined>(undefined);
  const [switchInstanceId, setSwitchInstanceId] = useState<string | undefined>(undefined);
  const [switchModel, setSwitchModel] = useState("");
  const [switchEffort, setSwitchEffort] = useState<EffortLevel | "">("");
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchNotice, setSwitchNotice] = useState("");
  const [moveTargetLocation, setMoveTargetLocation] = useState<ExecutionLocation>("cloud");
  const [moveTargetMachineId, setMoveTargetMachineId] = useState<string>("");
  const [movePrompt, setMovePrompt] = useState("");
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveResult, setMoveResult] = useState<{ receipt: ThreadMoveReceipt; targetMachineKey?: string; targetLabel?: string } | null>(null);
  const [moveError, setMoveError] = useState("");
  const pendingMoveRef = useRef<{ sessionId: string; targetLocation: ExecutionLocation; destKey: string; requestId: string; pkg?: ThreadMovePackage } | null>(null);
  const probedMoveProfilesRef = useRef(new Set<string>());
  const wasOnlineRef = useRef(false);

  const sessionIdLoaded = session?.id;
  const sessionThreadId = session?.threadId;
  const sessionSeq = session?.seq;
  const sessionHasTeam = Boolean(session?.team);
  const sessionBackend = session?.backend;

  const loadWaveP1 = useCallback(async () => {
    if (!online || !sessionIdLoaded || sessionHasTeam || missionId || sessionBackend === "cmux") return;
    if (sessionThreadId) {
      getThread(connection, sessionThreadId).then(setThread).catch(() => {});
    }
    listFollowUps(connection, id).then(setFollowUpQueue).catch(() => {});
    if (me?.role === "owner") {
      providerAccounts(connection).then(setAccountsData).catch(() => {});
    }
  }, [connection, id, me?.role, missionId, online, sessionBackend, sessionHasTeam, sessionIdLoaded, sessionThreadId]);

  useEffect(() => {
    if (sessionSeq === undefined) return;
    void loadWaveP1();
  }, [loadWaveP1, sessionSeq]);

  useEffect(() => {
    const cameOnline = online && !wasOnlineRef.current;
    wasOnlineRef.current = online;
    if (!online || (!cameOnline && !offlineFlushSignature)) return;
    if (!offlineFlushSignature) return;
    let active = true;
    void flushOfflineOutbox({
      machineId: machine,
      sessionId: id,
      send: (path, body) => api(connection, path, { method: "POST", body }),
    }).then(result => {
      if (!active) return;
      if (result.sent.length > 0) {
        setFollowUpNotice(`Synced ${result.sent.length} offline follow-up${result.sent.length === 1 ? "" : "s"}.`);
        void loadWaveP1();
      } else if (result.failed.length > 0) {
        setFollowUpNotice(result.failed[0]!.error);
      }
    }).catch(error => {
      if (active) setFollowUpNotice(error instanceof Error && error.message ? error.message : "Could not sync offline follow-ups.");
    });
    return () => { active = false; };
  }, [connection, id, loadWaveP1, machine, offlineFlushSignature, online]);

  const toolsOn = (session?.execution?.location ?? session?.executionLocation) === "laptop"
    ? "your laptop"
    : (session?.execution?.location ?? session?.executionLocation) === "sprite"
      ? (session?.execution?.location === "sprite" ? session.execution.spriteName : session?.spriteName) || "Sprite sandbox"
      : me?.machine?.label || connection.label || "this machine";
  const execution = session?.execution;
  const spritePreviewUrl = (execution?.location === "sprite" ? execution.previewUrl : undefined) ?? session?.spritePreviewUrl;
  const validSpritePreview = spritePreviewUrl && /^https?:\/\//i.test(spritePreviewUrl) ? spritePreviewUrl : undefined;
  const spriteSleeping = execution?.location === "sprite" && (execution.state === "warm" || execution.state === "cold" || execution.idleCostPerHourUsd === 0);
  const tools = execution ? execution.location === "sprite" ? [
    `${online ? "" : "Last received: "}Sprite · ${execution.state}${spriteSleeping ? " · $0/hr" : ""}`,
    execution.spriteName ?? "",
    execution.reason ?? "",
  ].filter(Boolean).join(" · ") : [
    `${online ? "" : "Last received: "}${execution.location === "cloud" ? "Cloud" : "Laptop"} ${execution.state === "online" ? "connected" : execution.state}`,
    execution.location === "cloud" ? "Cloud handoff complete" : execution.cloudReady ? "Ready for cloud handoff" : "Preparing cloud handoff",
    execution.checkpoint ? `Checkpoint ${Math.max(0, Math.floor(((poll?.receivedAt ?? 0) - Date.parse(execution.checkpoint.capturedAt)) / 1000))}s ago` : "",
    execution.reason ?? "",
    execution.reconciliation ? "Laptop edits preserved; cloud copy available for reconciliation" : "",
  ].filter(Boolean).join(" · ") : "";

  const isSoloInfinite = Boolean(session && !session.team && !missionId && session.backend !== "cmux");
  const authorizedAccounts = me?.projects?.find(project => project.id === session?.projectId)?.authorizedAccounts;
  const availableProviders = me?.backendProviders?.infinite ?? me?.providers ?? [];
  const activeSwitchProvider = switchProvider ?? session?.provider;
  const eligibleSwitchAccounts = (accountsData?.accounts ?? []).filter(
    account => account.enabled && account.provider === activeSwitchProvider && (!authorizedAccounts || authorizedAccounts.includes(account.id)),
  );
  const eligibleSwitchInstances = (accountsData?.instances ?? []).filter(
    inst => inst.enabled && inst.provider === activeSwitchProvider && (!authorizedAccounts || authorizedAccounts.includes(inst.accountId)),
  );
  const selectedSwitchInstance = eligibleSwitchInstances.find(inst => inst.id === switchInstanceId) ?? eligibleSwitchInstances[0];
  const selectedSwitchAccount = eligibleSwitchAccounts.find(acc => acc.id === (selectedSwitchInstance?.accountId ?? switchAccountId)) ?? eligibleSwitchAccounts[0];
  const otherProfiles = profiles.filter(profile =>
    connectionKey(profile) !== machine
    && Boolean(profile.machineId || profile.id)
    && (!me?.machine?.id || !profile.machineId || profile.machineId !== me.machine.id),
  );
  const targetProfile = moveTargetMachineId
    ? otherProfiles.find(profile => connectionKey(profile) === moveTargetMachineId || (profile.machineId ?? profile.id) === moveTargetMachineId)
    : undefined;
  const targetIsLaptop = targetProfile
    ? (targetProfile.environment === "local" || targetProfile.alwaysOn === false)
    : me?.environment === "local";
  const effectiveMoveLocation: ExecutionLocation = moveTargetLocation === "laptop" && !targetIsLaptop ? "cloud" : moveTargetLocation;
  useEffect(() => {
    if (activePanel !== "move" || !online) return;
    let live = true;
    for (const profile of profiles) {
      const key = connectionKey(profile);
      if (key === machine || probedMoveProfilesRef.current.has(key)) continue;
      if (profile.environment !== undefined && profile.alwaysOn !== undefined && profile.machineId !== undefined) continue;
      probedMoveProfilesRef.current.add(key);
      void api<Me>(profile, "/me").then(value => {
        if (live) void recordMachineMe(profile, value);
      }, () => {});
    }
    return () => { live = false; };
  }, [activePanel, machine, online, profiles]);
  const queuedHostItems = (followUpQueue?.items ?? []).filter(item => item.status === "queued");
  const totalFollowUpCount = queuedHostItems.length + offlineFollowUps.length;

  async function saveOfflineFollowUp(requestId: string, trimmed: string, mode: FollowUpMode, prefix: string) {
    if (!session) return;
    try {
      await enqueueOfflineFollowUp({
        machineId: machine,
        sessionId: id,
        ...(session.threadId ? { threadId: session.threadId } : {}),
        requestId,
        text: trimmed,
        mode,
      });
      setFollowUpText("");
      setFollowUpNotice(`${prefix} (${mode}).${online ? "" : " Will sync when connected."}`);
    } catch (saveError) {
      setFollowUpNotice(saveError instanceof Error && saveError.message ? saveError.message : "Could not save offline follow-up.");
    }
  }

  async function submitFollowUp(mode: FollowUpMode) {
    const trimmed = followUpText.trim();
    if (!trimmed || followUpBusy || !session) return;
    setFollowUpBusy(true);
    setFollowUpNotice("");
    const requestId = Crypto.randomUUID();
    if (!online) {
      try { await saveOfflineFollowUp(requestId, trimmed, mode, "Saved offline"); }
      finally { setFollowUpBusy(false); }
      return;
    }
    try {
      const next = await createFollowUp(connection, id, { requestId, revision: 1, text: trimmed, mode });
      setFollowUpQueue(next);
      setFollowUpText("");
      setFollowUpNotice(mode === "steer" ? "Queued to steer in-turn." : "Queued for next turn.");
    } catch (error) {
      const isNetworkFailure = error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.status === 408);
      if (isNetworkFailure) await saveOfflineFollowUp(requestId, trimmed, mode, "Connection lost · saved offline");
      else setFollowUpNotice((error as Error).message);
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function promoteHostFollowUp(item: FollowUpItem) {
    if (!online || followUpBusy) return;
    setFollowUpBusy(true);
    setFollowUpNotice("");
    try {
      setFollowUpQueue(await updateFollowUp(connection, id, item.id, { revision: item.revision + 1, mode: "steer" }));
    } catch (error) {
      setFollowUpNotice((error as Error).message);
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function promoteOfflineFollowUp(item: OfflineFollowUpItem) {
    if (followUpBusy) return;
    setFollowUpBusy(true);
    setFollowUpNotice("");
    try {
      await updateOfflineFollowUp(item.id, { mode: "steer", revision: item.revision + 1 });
    } catch (error) {
      setFollowUpNotice(error instanceof Error && error.message ? error.message : "Could not update offline follow-up.");
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function saveEditedFollowUp() {
    if (!editingFollowUp || followUpBusy) return;
    const trimmed = editingFollowUp.text.trim();
    if (!trimmed) return;
    setFollowUpBusy(true);
    setFollowUpNotice("");
    try {
      if (editingFollowUp.kind === "offline") {
        const updated = await updateOfflineFollowUp(editingFollowUp.id, { text: trimmed, revision: editingFollowUp.revision + 1 });
        if (!updated) throw new Error("Offline follow-up was already synced or removed.");
      } else {
        setFollowUpQueue(await updateFollowUp(connection, id, editingFollowUp.id, { revision: editingFollowUp.revision + 1, text: trimmed }));
      }
      setEditingFollowUp(null);
    } catch (error) {
      setFollowUpNotice((error as Error).message);
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function removeHostOrOfflineFollowUp(kind: "host" | "offline", itemId: string) {
    if (followUpBusy) return;
    setFollowUpBusy(true);
    setFollowUpNotice("");
    try {
      if (kind === "offline") await removeOfflineFollowUp(itemId);
      else setFollowUpQueue(await deleteFollowUp(connection, id, itemId));
    } catch (error) {
      setFollowUpNotice((error as Error).message);
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function submitThreadSwitch() {
    if (!session?.threadId || !online || switchBusy || me?.role !== "owner") return;
    setSwitchBusy(true);
    setSwitchNotice("");
    try {
      const result = await switchThread(connection, session.threadId, {
        requestId: Crypto.randomUUID(),
        ...(activeSwitchProvider ? { provider: activeSwitchProvider } : {}),
        ...(selectedSwitchAccount ? { accountId: selectedSwitchAccount.id } : {}),
        ...(selectedSwitchInstance ? { providerInstanceId: selectedSwitchInstance.id } : {}),
        ...(switchModel.trim() ? { model: switchModel.trim() } : {}),
        ...(switchEffort ? { effort: switchEffort } : {}),
      });
      setThread(result.thread);
      setSwitchNotice(`${result.receipt.summary} (${result.resumedMode})`);
      refresh();
      if (result.activeSessionId && result.activeSessionId !== id) {
        router.replace({ pathname: "/session/[id]", params: { id: result.activeSessionId, machine } });
      }
    } catch (error) {
      setSwitchNotice((error as Error).message);
    } finally {
      setSwitchBusy(false);
    }
  }

  async function executeMoveSession() {
    if (!session || !online || moveBusy || me?.role !== "owner") return;
    const effectiveLocation: ExecutionLocation = moveTargetLocation === "laptop" && !targetIsLaptop ? "cloud" : moveTargetLocation;
    if (moveTargetLocation === "laptop" && !targetIsLaptop) {
      setMoveError("Choose a paired laptop machine to move to laptop.");
      return;
    }
    setMoveBusy(true);
    setMoveError("");
    const destKey = targetProfile ? connectionKey(targetProfile) : "";
    const resumePrompt = movePrompt.trim() || undefined;
    try {
      let destMachineId = targetProfile ? (targetProfile.machineId ?? targetProfile.relay?.machineId) : undefined;
      if (targetProfile && !destMachineId) {
        const destMe = await api<Me>(targetProfile, "/me").catch(() => null);
        if (destMe) {
          void recordMachineMe(targetProfile, destMe);
          destMachineId = destMe.machine?.id;
        }
      }
      const existingPending = pendingMoveRef.current?.sessionId === id
        && pendingMoveRef.current.targetLocation === effectiveLocation
        && pendingMoveRef.current.destKey === destKey
        ? pendingMoveRef.current
        : undefined;
      const departingRequestId = thread?.departing
        && thread.departing.targetLocation === effectiveLocation
        && (thread.departing.targetMachineId ?? "") === (destMachineId ?? "")
        ? thread.departing.transferId
        : undefined;
      const requestId = existingPending?.requestId ?? departingRequestId ?? Crypto.randomUUID();
      const attempt = existingPending ?? { sessionId: id, targetLocation: effectiveLocation, destKey, requestId };
      pendingMoveRef.current = attempt;
      if (!targetProfile) {
        const receipt = await moveSession(connection, id, {
          requestId,
          targetLocation: effectiveLocation,
          ...(resumePrompt ? { resumePrompt } : {}),
        });
        pendingMoveRef.current = null;
        setMoveResult({ receipt });
        refresh();
        if (receipt.targetSessionId) router.replace({ pathname: "/session/[id]", params: { id: receipt.targetSessionId, machine } });
        return;
      }
      if (!attempt.pkg) {
        attempt.pkg = await moveSession(connection, id, {
          requestId,
          phase: "prepare",
          targetLocation: effectiveLocation,
          ...(destMachineId ? { targetMachineId: destMachineId } : {}),
          ...(resumePrompt ? { resumePrompt } : {}),
        });
      }
      const receipt = await moveThread(targetProfile, attempt.pkg.sourceThreadId, {
        requestId,
        phase: "accept",
        targetLocation: effectiveLocation,
        package: attempt.pkg,
      });
      pendingMoveRef.current = null;
      setMoveResult({ receipt, targetMachineKey: destKey, targetLabel: targetProfile.label || destMachineId });
      refresh();
    } catch (error) {
      setMoveError((error as Error).message);
    } finally {
      setMoveBusy(false);
    }
  }

  function confirmMoveSession() {
    const effectiveLocation = moveTargetLocation === "laptop" && !targetIsLaptop ? "cloud" : moveTargetLocation;
    Alert.alert(
      "Continue on another machine?",
      `Move workspace state and conversation handoff to ${effectiveLocation}${targetProfile ? ` on ${targetProfile.label || "the selected machine"}` : ""}?`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Continue", onPress: () => void executeMoveSession() },
      ],
    );
  }

  return (
    <View style={[s.fill, s.overlayRoot, { paddingBottom: keyboardPadding }]}>
      <TopBar backLabel="Sessions" onBack={back} right={<>
        <LiveStatus online={online} seen={seen} stale={stale} />
        <GlassButton glyph="terminal" label="Open terminal" onPress={openTerminal} />
      </>} />
      <FloatingNotice position="top" offset={58}
        message={stale ? session ? "Offline · last received view. Input is paused." : "Can't reach this machine." : tab === "chat" && conversationStale ? "Conversation may be stale." : null}
        actions={stale && !session ? <Button compact title="Refresh" secondary onPress={refresh} /> : null} />
      {!session ? (
        <View style={s.empty}>
          <ActivityIndicator />
          <Text style={s.small}>Waiting for this session…</Text>
        </View>
      ) : (
        <>
          <View style={s.head}>
            <Text style={s.title} numberOfLines={2}>
              {session.reading?.title?.text ?? session.title}
            </Text>
            <View style={s.chips}>
              <StatePill state={session.attention.state} />
              <Chip icon={<Avatar label={PROVIDER_NAMES[session.provider]} provider={session.provider} size={16} />}
                label={`${PROVIDER_NAMES[session.provider]}${session.backend === "cmux" ? " · cmux" : ""}`} />
              {session.team ? <Chip icon={<Glyph name="people" size={13} color={theme.colors.mutedInk} />} label={`${ROLE_NAMES[session.team.role]} · rev ${session.team.revision}`}
                accessibilityLabel={`${ROLE_NAMES[session.team.role]} in a team. Open team`}
                onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} /> : null}
              <Chip label={sourceLabel(session.attention.hooks, session.attention.source)} accessibilityLabel={`Status source: ${sourceLabel(session.attention.hooks, session.attention.source)}`} />
              {(execution?.location ?? session.executionLocation) === "sprite" ? (
                <Chip label={`Sprite · ${execution?.location === "sprite" ? execution.state : "online"}${spriteSleeping ? " $0/hr" : ""}`} />
              ) : null}
              {validSpritePreview ? <Chip label=":8080 preview" onPress={() => void Linking.openURL(validSpritePreview)} /> : null}
              {session.effort ? <Chip label={`effort · ${session.effort}`} /> : null}
              {session.departing ? <Chip tone="attention" label="Departing" /> : null}
              {session.archivedAt ? <Chip kind="backlog" label="Archived" /> : null}
              {me?.role === "viewer" ? <Chip label="View only" /> : null}
            </View>
            <Text style={s.small} numberOfLines={1}>
              {toolsOn} · {online ? seen : seen ? `cached ${seen}` : "waiting…"}
            </Text>
            {tools ? <Text style={s.small} numberOfLines={1}>{tools}</Text> : null}
            <HaltBanner connection={connection} place={{ projectIds: session.projectId ? [session.projectId] : [] }} style={s.halt} />
          </View>
          <ScrollView
            style={s.fill}
            contentContainerStyle={s.scrollBody}
            keyboardShouldPersistTaps="handled"
            refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}
          >
            {prompt && session.team && !missionId ? (
              <View style={s.pointer}>
                <View style={s.pointerHead}>
                  <StatusIcon kind="attention" size={16} />
                  <Text style={[s.pointerTitle, s.fill]}>Waiting on approval</Text>
                </View>
                <Button compact title="Open team" onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} />
              </View>
            ) : prompt ? (
              <DecisionCard
                key={prompt.id}
                prompt={prompt}
                backend={session.backend}
                status={answering.status}
                canAnswer={canAnswer}
                readOnly={readOnly}
                gate={controlGate}
                onAnswer={answering.answer}
                onRetry={answering.retry}
                onOpenTerminal={openTerminal}
              />
            ) : (
              <NowCard
                key={session.attention.since}
                attention={session.attention}
                provider={session.provider}
                pickedLine={session.reading?.now?.text}
                exitCode={session.exitCode}
                outputTailIncomplete={session.outputTailIncomplete}
                onOpenTerminal={openTerminal}
              />
            )}
            <Segmented style={s.tabs} value={tab} onChange={setTab} options={[
              { value: "chat", label: "Chat" },
              { value: "activity", label: "Activity", count: moments.length },
              { value: "files", label: "Files" },
            ]} />
            {isSoloInfinite ? <View style={s.waveBar}>
              <View style={s.chips}>
                <Chip
                  label={`Follow-ups${totalFollowUpCount ? ` (${totalFollowUpCount})` : ""}`}
                  selected={activePanel === "followups"}
                  onPress={() => setActivePanel(activePanel === "followups" ? "none" : "followups")}
                />
                {me?.role === "owner" && session.threadId ? (
                  <Chip
                    label="Switch model / account"
                    selected={activePanel === "switch"}
                    onPress={() => setActivePanel(activePanel === "switch" ? "none" : "switch")}
                  />
                ) : null}
                {me?.role === "owner" ? (
                  <Chip
                    label="Continue on another machine"
                    selected={activePanel === "move"}
                    onPress={() => setActivePanel(activePanel === "move" ? "none" : "move")}
                  />
                ) : null}
              </View>
              <WaveP2Controls key={id} connection={connection} session={session} thread={thread} role={me?.role} online={online} chips={p2.chips} onChipsChange={chips => setP2(prev => ({ ...prev, chips }))} onApplyDraft={steering.setText} onRewound={() => { refresh(); setP2(prev => ({ ...prev, epoch: prev.epoch + 1 })); }} />
              {activePanel === "followups" ? <View style={s.panel}>
                <View style={s.panelHead}>
                  <Text style={s.panelTitle}>Follow-Up Queue</Text>
                  {followUpQueue?.paused ? <Text style={s.warnBadge}>Paused · {followUpQueue.pauseReason ?? "halted"}</Text> : null}
                </View>
                {me?.role !== "viewer" ? <>
                  <TextInput
                    accessibilityLabel="Follow-up message"
                    value={followUpText}
                    onChangeText={setFollowUpText}
                    placeholder={online ? "Queue for next turn or steer in-turn…" : "Offline · queued items sync on reconnect"}
                    placeholderTextColor={theme.colors.placeholder}
                    style={s.panelInput}
                    multiline
                    maxLength={24000}
                  />
                  <View style={s.panelRow}>
                    <Button compact busy={followUpBusy} title="Queue" secondary disabled={followUpBusy || !followUpText.trim()} onPress={() => void submitFollowUp("queue")} />
                    <Button compact busy={followUpBusy} title="Steer" disabled={followUpBusy || !followUpText.trim()} onPress={() => void submitFollowUp("steer")} />
                  </View>
                </> : null}
                {followUpNotice ? <Text style={s.small}>{followUpNotice}</Text> : null}
                {offlineFollowUps.map((item: OfflineFollowUpItem) => (
                  <View key={item.id} style={s.queueItem}>
                    <Text style={s.queueMeta}>Offline ({item.mode}) · pending reconnect</Text>
                    {editingFollowUp?.kind === "offline" && editingFollowUp.id === item.id ? <>
                      <TextInput value={editingFollowUp.text} onChangeText={text => setEditingFollowUp({ ...editingFollowUp, text })} style={s.panelInput} multiline />
                      <View style={s.panelRow}>
                        <Button compact title="Save" disabled={followUpBusy} onPress={() => void saveEditedFollowUp()} />
                        <Button compact secondary title="Cancel" onPress={() => setEditingFollowUp(null)} />
                      </View>
                    </> : <>
                      <Text style={s.queueText}>{item.text}</Text>
                      <View style={s.panelRow}>
                        {item.mode === "queue" ? <Button compact secondary title="Steer" disabled={followUpBusy} onPress={() => void promoteOfflineFollowUp(item)} /> : null}
                        <Button compact secondary title="Edit" disabled={followUpBusy} onPress={() => setEditingFollowUp({ kind: "offline", id: item.id, text: item.text, revision: item.revision })} />
                        <Button compact destructive title="Delete" disabled={followUpBusy} onPress={() => void removeHostOrOfflineFollowUp("offline", item.id)} />
                      </View>
                    </>}
                  </View>
                ))}
                {queuedHostItems.map((item: FollowUpItem) => (
                  <View key={item.id} style={s.queueItem}>
                    <Text style={s.queueMeta}>{item.mode === "steer" ? "Steer in-turn" : "Queued next turn"}</Text>
                    {editingFollowUp?.kind === "host" && editingFollowUp.id === item.id ? <>
                      <TextInput value={editingFollowUp.text} onChangeText={text => setEditingFollowUp({ ...editingFollowUp, text })} style={s.panelInput} multiline />
                      <View style={s.panelRow}>
                        <Button compact title="Save" disabled={followUpBusy} onPress={() => void saveEditedFollowUp()} />
                        <Button compact secondary title="Cancel" onPress={() => setEditingFollowUp(null)} />
                      </View>
                    </> : <>
                      <Text style={s.queueText}>{item.text}</Text>
                      {me?.role !== "viewer" ? <View style={s.panelRow}>
                        {item.mode === "queue" ? <Button compact secondary title="Promote to Steer" disabled={!online || followUpBusy} onPress={() => void promoteHostFollowUp(item)} /> : null}
                        <Button compact secondary title="Edit" disabled={!online || followUpBusy} onPress={() => setEditingFollowUp({ kind: "host", id: item.id, text: item.text, revision: item.revision })} />
                        <Button compact destructive title="Delete" disabled={!online || followUpBusy} onPress={() => void removeHostOrOfflineFollowUp("host", item.id)} />
                      </View> : null}
                    </>}
                  </View>
                ))}
              </View> : null}
              {activePanel === "switch" && session.threadId ? <View style={s.panel}>
                <Text style={s.panelTitle}>Switch model / account</Text>
                <View style={s.panelRow}>
                  {availableProviders.map(provider => (
                    <Button key={provider} compact title={PROVIDER_NAMES[provider]} secondary={activeSwitchProvider !== provider} disabled={switchBusy}
                      onPress={() => { setSwitchProvider(provider); setSwitchAccountId(undefined); setSwitchInstanceId(undefined); }} />
                  ))}
                </View>
                {eligibleSwitchInstances.length > 0 ? <View style={s.panelRow}>
                  {eligibleSwitchInstances.map(inst => (
                    <Button key={inst.id} compact title={inst.label} secondary={selectedSwitchInstance?.id !== inst.id} disabled={switchBusy}
                      onPress={() => { setSwitchInstanceId(inst.id); setSwitchAccountId(inst.accountId); }} />
                  ))}
                </View> : eligibleSwitchAccounts.length > 0 ? <View style={s.panelRow}>
                  {eligibleSwitchAccounts.map(acc => (
                    <Button key={acc.id} compact title={acc.label} secondary={selectedSwitchAccount?.id !== acc.id} disabled={switchBusy}
                      onPress={() => { setSwitchAccountId(acc.id); setSwitchInstanceId(undefined); }} />
                  ))}
                </View> : null}
                <TextInput
                  accessibilityLabel="Model override"
                  value={switchModel}
                  onChangeText={setSwitchModel}
                  placeholder="Model (optional)"
                  placeholderTextColor={theme.colors.placeholder}
                  style={s.panelInput}
                />
                <View style={s.panelRow}>
                  <Button compact title="Default" secondary={switchEffort !== ""} disabled={switchBusy} onPress={() => setSwitchEffort("")} />
                  {(["low", "medium", "high", "xhigh"] as const).map(level => (
                    <Button key={level} compact title={level} secondary={switchEffort !== level} disabled={switchBusy} onPress={() => setSwitchEffort(level)} />
                  ))}
                </View>
                <Button compact busy={switchBusy} title="Apply switch" disabled={!online || switchBusy} onPress={() => void submitThreadSwitch()} />
                {switchNotice ? <Text style={s.small}>{switchNotice}</Text> : null}
                {thread?.receipts.length ? <Text style={s.small}>Latest receipt: {thread.receipts[thread.receipts.length - 1]!.summary}</Text> : null}
              </View> : null}
              {activePanel === "move" ? <View style={s.panel}>
                <Text style={s.panelTitle}>Continue on another machine</Text>
                <View style={s.panelRow}>
                  <Button compact title="Cloud" secondary={effectiveMoveLocation !== "cloud"} disabled={moveBusy} onPress={() => setMoveTargetLocation("cloud")} />
                  <Button compact title="Laptop" secondary={effectiveMoveLocation !== "laptop"} disabled={moveBusy || !targetIsLaptop} onPress={() => setMoveTargetLocation("laptop")} />
                  {me?.soloSprites?.enabled ? <Button compact title="Sprite" secondary={effectiveMoveLocation !== "sprite"} disabled={moveBusy} onPress={() => setMoveTargetLocation("sprite")} /> : null}
                </View>
                {otherProfiles.length > 0 ? <View style={s.panelRow}>
                  <Button compact title="Same host" secondary={moveTargetMachineId !== ""} disabled={moveBusy} onPress={() => setMoveTargetMachineId("")} />
                  {otherProfiles.map(profile => {
                    const key = connectionKey(profile);
                    const targetLabel = profile.label || profile.machineId || key;
                    return <Button key={key} compact title={targetLabel} secondary={moveTargetMachineId !== key} disabled={moveBusy} onPress={() => setMoveTargetMachineId(key)} />;
                  })}
                </View> : null}
                <TextInput
                  accessibilityLabel="Continuation note"
                  value={movePrompt}
                  onChangeText={setMovePrompt}
                  placeholder="Continuation note (optional)"
                  placeholderTextColor={theme.colors.placeholder}
                  style={s.panelInput}
                  maxLength={24000}
                />
                <Button compact busy={moveBusy} title="Move thread…" disabled={!online || moveBusy} onPress={confirmMoveSession} />
                {moveError ? <Text style={s.warnBadge}>{moveError}</Text> : null}
                {moveResult ? <View style={s.panelRow}>
                  <Text style={s.small}>Moved ({moveResult.receipt.milestones.map(m => m.milestone).join(" · ") || "completed"})</Text>
                  {moveResult.targetMachineKey && moveResult.receipt.targetSessionId ? (
                    <Button compact secondary title={`Open on ${moveResult.targetLabel || "target"}`}
                      onPress={() => router.replace({ pathname: "/session/[id]", params: { id: moveResult.receipt.targetSessionId, machine: moveResult.targetMachineKey } })} />
                  ) : null}
                </View> : null}
              </View> : null}
            </View> : null}
            {tab === "chat" ? <Conversation key={p2.epoch} connection={connection} id={id} onStaleChange={setConversationStale} /> : tab === "files" ? <Files connection={connection} id={id} online={online} /> : <>
            {moments.length ? (
              <View>
                {moments.map((m) => (
                  <MomentRow key={m.id} moment={m} />
                ))}
              </View>
            ) : (
              <View style={s.emptyTimeline}>
                <Text style={s.placeholder}>
                  Nothing recorded yet. Signals appear here as the agent works.
                </Text>
                {session.attention.hooks === "none" && session.attention.source !== "protocol" ? (
                  <Text style={s.placeholder}>
                    This provider reports through the screen only.
                  </Text>
                ) : null}
              </View>
            )}
            </>}
            {session.team || missionId ? null : <Lifecycle connection={connection} session={session} role={me?.role} online={online} control={control.lease?.id} refresh={refresh} />}
          </ScrollView>
          <View onLayout={(event) => setComposerHeight(event.nativeEvent.layout.height)}>
          {missionId ? (
            <>
              {needsYou && access && me && me.role !== "viewer" && running ? <ControlDock access={access} /> : null}
              <MissionManagedLine missionId={missionId} machine={connectionKey(connection)} style={s.managedLine} />
            </>
          ) : session.team ? (
            <View style={s.managed}>
              <Glyph name="people" size={16} color={theme.colors.secondaryInk} />
              <Text style={s.managedText}>Run by the coordinator</Text>
              <Button compact title="Team" onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} />
            </View>
          ) : composerShown ? (
            <Composer
              canSteer={canSteer}
              access={access}
              blocked={blocked}
              blockedPlaceholder={
                session.attention.prompt ? undefined : "Type in the terminal"
              }
              busy={steering.busy || p2.busy}
              pending={steering.pending}
              text={steering.text}
              onChangeText={text => foldPasteChange(steering.text, text, steering.setText, chip => setP2(prev => ({ ...prev, chips: [...prev.chips, chip] })))}
              onSend={send}
              onInterrupt={() => void steering.sendKey("interrupt")}
              dictation={dictation}
            />
          ) : null}
          </View>
        </>
      )}
      <DictationNotice dictation={dictation} position="top" offset={110} />
      <FloatingNotice position="bottom" offset={composerHeight + 10}
        message={answering.notice || control.message || (steering.error ? steering.error : steering.pending && !steering.busy ? "Delivery is unconfirmed. Retry sends the same request ID." : steering.receipt)}
        kind={steering.error || (control.message && !answering.notice) ? "error" : steering.receipt && !answering.notice ? "success" : "warning"}
        accessibilityRole={answering.notice ? "alert" : undefined}
        onDismiss={answering.notice ? answering.dismissNotice : control.message ? control.dismiss : steering.error || steering.receipt ? steering.dismissStatus : undefined}
        actions={steering.pending && !steering.busy && !answering.notice ? <View style={s.noticeActions}>
          <Button compact title="Retry" disabled={!canSend} onPress={send} />
          <Button compact title="Clear…" secondary onPress={() => Alert.alert("Clear the unconfirmed delivery?", "The host may have received it. Clearing only forgets the request on this phone.", [
            { text: "Keep pending", style: "cancel" },
            { text: "Clear", style: "destructive", onPress: steering.clearPending },
          ])} />
        </View> : null} />
    </View>
  );
}

function sourceLabel(hooks: SessionDetail["attention"]["hooks"], source: SessionDetail["attention"]["source"]) {
  return source === "protocol" ? "Provider events" : source === "screen" ? "Read from screen" : hooks === "active" ? "Hooks active" : "No hooks · reads screen";
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  overlayRoot: { position: "relative" },
  noticeActions: { flexDirection: "row", gap: 6 },
  small: { fontSize: 12, lineHeight: 17, color: theme.colors.mutedInk },
  empty: { padding: 30, gap: 15, alignItems: "center" },
  head: { paddingHorizontal: 16, paddingBottom: 6, gap: 5 },
  halt: { marginTop: 3 },
  title: { fontSize: 21, lineHeight: 26, fontWeight: "600", color: theme.colors.ink, letterSpacing: -0.4 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 5 },
  scrollBody: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16, gap: 8 },
  tabs: { marginTop: 2 },
  notice: { fontSize: 12, lineHeight: 18, color: theme.colors.warningInk },
  emptyTimeline: { gap: 4, paddingVertical: 8 },
  placeholder: { fontSize: 13, lineHeight: 20, color: theme.colors.mutedInk },
  managed: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginHorizontal: 12,
    marginBottom: 10,
    marginTop: 6,
    paddingVertical: 6,
    paddingLeft: 14,
    paddingRight: 6,
    borderRadius: 26,
    backgroundColor: theme.colors.glass,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.glassRim,
    ...theme.lift,
  },
  managedText: { flex: 1, fontSize: 13, lineHeight: 18, color: theme.colors.secondaryInk },
  managedLine: { marginHorizontal: 12, marginBottom: 10, marginTop: 6 },
  pointer: { gap: 8, padding: 14, borderRadius: theme.radius.card, backgroundColor: theme.colors.warningSurface, alignItems: "flex-start" },
  pointerHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  pointerTitle: { fontSize: 15, fontWeight: "600", color: theme.colors.ink },
  waveBar: { gap: 8, marginTop: 2 },
  panel: { padding: 12, gap: 8, borderRadius: theme.radius.card, backgroundColor: theme.colors.white, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  panelHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  panelTitle: { fontSize: 13, fontWeight: "700", color: theme.colors.ink },
  panelRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  panelInput: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, padding: 10, fontSize: 14, color: theme.colors.ink, minHeight: 40 },
  queueItem: { paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule, gap: 4 },
  queueMeta: { fontSize: 11, fontWeight: "600", color: theme.colors.mutedInk },
  queueText: { fontSize: 13, lineHeight: 19, color: theme.colors.ink },
  warnBadge: { fontSize: 11, fontWeight: "700", color: theme.colors.warningInk },
});
