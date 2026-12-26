import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueueSessionAnswer } from "../../apps/mobile/src/features/queue/QueueSessionAnswer";
import { DecisionQueueScreen } from "../../apps/mobile/src/features/queue/DecisionQueueScreen";
import { AgentApproval } from "../../apps/mobile/src/features/teams/TeamApprovals";
import { Terminal } from "../../apps/mobile/src/features/session/Terminal";
import { Brief } from "../../apps/mobile/src/features/session/Brief";
import type { QueueDecision } from "../../apps/mobile/src/features/queue/model";

import { prompt, sessionId, since } from "./mobile-queue-answer-data";

const connection = { url: "http://127.0.0.1", token: "test-token" };
const decision: Extract<QueueDecision, { kind: "session" }> = {
  key: `session:${sessionId}:7`, kind: "session", since, origin: { id: sessionId, title: "Check the report" },
  prompt, answerPath: `/api/sessions/${sessionId}/answer`,
};

function Probe() {
  const [closed, setClosed] = useState(0);
  const [sending, setSending] = useState(false);
  const [gate, setGate] = useState({ online: true, permitted: true });
  Object.assign(window, { setQueueGate: setGate });
  return <>
    <output aria-label="Closed decisions">{closed}</output>
    <output aria-label="Queue navigation">{sending ? "Locked" : "Ready"}</output>
    {closed === 0 && <QueueSessionAnswer connection={connection} decision={decision} online={gate.online} me={{ role: gate.permitted ? "owner" : "viewer" }}
      onClosed={() => setClosed(value => value + 1)} onSending={setSending} onOpenSession={() => {}} />}
  </>;
}

if (typeof document !== "undefined") createRoot(document.getElementById("root")!).render(
  window.location.hash === "#terminal" ? <Terminal connection={connection} id={sessionId} /> :
  window.location.hash === "#brief" ? <Brief connection={connection} id={sessionId} /> :
  window.location.hash === "#team" ? <AgentApproval connection={connection} agent="Agent" me={{ role: "owner", environment: "test" }}
    member={{ memberId: "member", sessionId, revision: 1, title: "Report", status: "running", role: "implementer" }}
    onOpenSession={() => {}} /> :
    window.location.hash === "#queue" ? <DecisionQueueScreen connection={connection} requested={decision.key} /> : <Probe />,
);
