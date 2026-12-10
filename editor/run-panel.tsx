import { useEffect, useState } from "react";
import { isRunning, runSummarySchema, type RunSummary } from "../shared/run";
import type { Workflow } from "../shared/workflow";

const send = (message: object) => window.parent.postMessage(message, "*");
type Agent = { id: string; label: string; running: boolean };

export function RunPanel({ workflow, saved, preferredAgent, close }: {
  workflow: Workflow; saved: boolean; preferredAgent?: string; close: () => void;
}) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [agentId, setAgentId] = useState(preferredAgent ?? "");
  const [stepId, setStepId] = useState(() => workflow.steps.find(({ kind }) => kind === "start")?.id ?? "");
  const [silent, setSilent] = useState(false);
  const [includeToolOutput, setIncludeToolOutput] = useState(false);
  const [objective, setObjective] = useState("");
  const [result, setResult] = useState<RunSummary | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    function onMessage({ source, data }: MessageEvent) {
      if (source !== window.parent) return;
      if (data?.type === "run.agents" && Array.isArray(data.agents)) {
        const found = data.agents as Agent[];
        setAgents(found);
        setAgentId((previous) => found.some(({ id }) => id === previous) ? previous : found.length === 1 ? found[0].id : "");
      }
      if (data?.type === "run.result" && data.agentId === agentId) {
        const value = runSummarySchema.nullable().safeParse(data.run);
        if (value.success) setResult(value.data);
        if (data.action) setWorking(false);
      }
      if (data?.type === "run.error" && typeof data.error === "string") {
        setError(data.error);
        if (data.action) setWorking(false);
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [agentId]);

  useEffect(() => send({ type: "run.agents" }), []);
  useEffect(() => {
    if (!agentId || working) return;
    const poll = () => send({ type: "run.get", agentId });
    poll();
    const interval = window.setInterval(poll, 1200);
    return () => window.clearInterval(interval);
  }, [agentId, working]);

  const active = result?.agentId === agentId ? result : null;
  const running = Boolean(active && isRunning(active.status));
  const chosen = agents?.find(({ id }) => id === agentId);
  return <>
    <div className="inspector-head">
      <div><span className="eyebrow">WORKFLOW</span><h2>Run workflow</h2></div>
      <button className="icon-button" type="button" aria-label="Close run panel" onClick={close}>×</button>
    </div>
    <div className="section">
      <div className="section-head">
        <h3>Agent</h3>
        <button type="button" className="button small" disabled={working}
          onClick={() => { setError(""); send({ type: "run.agents" }); }}>Refresh</button>
      </div>
      <select aria-label="Agent" value={agentId} disabled={working} onChange={(event) => {
        setAgentId(event.target.value);
        setResult(null);
        setError("");
      }}>
        <option value="">{agents ? (agents.length ? "Choose an agent…" : "No open agents") : "Loading agents…"}</option>
        {agents?.map(({ id, label, running: busy }) => <option key={id} value={id}>{label}{busy ? " · running" : ""}</option>)}
      </select>
      <label className="field">Start at<select value={stepId} onChange={(event) => setStepId(event.target.value)}>
        {workflow.steps.map((step) => <option key={step.id} value={step.id}>{step.title}</option>)}
      </select></label>
      <label className="switch"><input type="checkbox" checked={silent} onChange={(event) => setSilent(event.target.checked)} /> Start silently</label>
      <p className="help">Silent start observes the active turn, or waits for the next turn if the agent is idle.</p>
      <label className="field">Objective <textarea rows={3} maxLength={12000} value={objective}
        placeholder="Optional. What should the workflow accomplish?"
        onChange={(event) => setObjective(event.target.value)} /></label>
      <label className="switch"><input type="checkbox" checked={includeToolOutput}
        onChange={(event) => setIncludeToolOutput(event.target.checked)} /> Include shell output excerpts</label>
      <p className="help">Starting sends relevant turn messages and tool status to OpenAI for judgment. Shell output is included when selected.</p>
      {!saved && <p className="help">Save the workflow before starting it.</p>}
      {chosen?.running && !silent && <p className="help">Choose silent start to attach to this running agent.</p>}
      {error && <p className="run-error" role="alert">{error}</p>}
      {running
        ? <button type="button" className="button danger" disabled={working} onClick={() => {
          if (!active) return;
          setWorking(true);
          setError("");
          send({ type: "run.stop", agentId, id: active.id });
        }}>Stop workflow</button>
        : <button type="button" className="button accent" disabled={!saved || !agentId || working || Boolean(chosen?.running && !silent)}
          onClick={() => {
            setWorking(true);
            setError("");
            send({ type: "run.start", options: { workflowId: workflow.id, agentId, stepId, objective, silent, includeToolOutput } });
          }}>{working ? "Starting…" : "Start workflow"}</button>}
    </div>
    {active && <div className="section">
      <div className="section-head"><h3>{active.title}</h3><span className={`run-status ${active.status}`}>{active.status}</span></div>
      <ol className="run-history" aria-live="polite">
        {active.events.map((entry, index) => <li key={index}>{entry.text}</li>)}
      </ol>
    </div>}
  </>;
}
