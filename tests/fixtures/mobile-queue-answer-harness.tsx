import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueueSessionAnswer } from "../../apps/mobile/src/features/queue/QueueSessionAnswer";
import { DecisionQueueScreen } from "../../apps/mobile/src/features/queue/DecisionQueueScreen";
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
    {closed === 0 && <QueueSessionAnswer connection={connection} decision={decision} {...gate}
      onClosed={() => setClosed(value => value + 1)} onSending={setSending} onOpenSession={() => {}} />}
  </>;
}

if (typeof document !== "undefined") createRoot(document.getElementById("root")!).render(
  window.location.hash === "#queue" ? <DecisionQueueScreen connection={connection} requested={decision.key} /> : <Probe />,
);
