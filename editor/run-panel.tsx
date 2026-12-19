import { useEffect, useState } from "react";
import { sharedRunInfoSchema, type SharedRunInfo, agentOptionLabel, isRunning, runSummarySchema, type RunAgent, type RunSummary } from "../shared/run";
import { delegateStepId, stepTypes, waitsForTurnOnEntry, type InputValues, type Workflow } from "../shared/workflow";
import { preflight } from "../shared/authoring";
import { inputFields, inputSettings, readInputFields } from "../shared/inputs";
import { InputFields } from "./input-fields";

const send = (message: object) => window.parent.postMessage(message, "*");

export function RunPanel({ workflow, saved, preferredAgent, close, onRun }: {
  workflow: Workflow; saved: boolean; preferredAgent?: string; close: () => void;
  onRun: (run: RunSummary | null) => void;
}) {
  const [agents, setAgents] = useState<RunAgent[] | null>(null);
  const [agentId, setAgentId] = useState(preferredAgent ?? "");
  const [stepId, setStepId] = useState(() => workflow.steps.find(({ kind }) => kind === "start")?.id ?? "");
  const [silent, setSilent] = useState(false);
  const [includeToolOutput, setIncludeToolOutput] = useState(false);
  const [objective, setObjective] = useState("");
  const [inputDraft, setInputDraft] = useState<Record<string, string>>({});
  const shared = workflow.visibility === "shared" && saved;
  const [draft, setDraft] = useState<{ revision: string; instructions: string; observe: boolean }>();
  const [confirmed, setConfirmed] = useState("");
  const [runs, setRuns] = useState<SharedRunInfo[]>([]);
  const [result, setResult] = useState<RunSummary | null>(null);
  const [error, setError] = useState("");
  const [cancelAt, setCancelAt] = useState<string>();
  const [fresh, setFresh] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    function onMessage({ source, data }: MessageEvent) {
      if (source !== window.parent) return;
      if (data?.type === "run.agents" && Array.isArray(data.agents)) {
        const found = data.agents as RunAgent[];
        setAgents(found);
        setAgentId((previous) => found.some(({ id }) => id === previous) ? previous
          : found.find(({ id }) => id === data.pausedAgent)?.id ?? (found.length === 1 ? found[0].id : ""));
      }
      if (data?.type === "run.shared.list") {
        const parsed = sharedRunInfoSchema.array().safeParse(data.runs);
        if (parsed.success) setRuns(parsed.data);
      }
      if (data?.type === "run.result" && data.agentId === agentId) {
        const value = runSummarySchema.nullable().safeParse(data.run);
        if (value.success) setResult(value.data);
        if (data.action) {
          setWorking(false);
          if (value.success && value.data && !isRunning(value.data.status)) send({ type: "run.agents" });
        }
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
    if (!shared || working) return;
    const poll = () => send({ type: "run.shared" });
    poll();
    const timer = window.setInterval(poll, 4000);
    return () => window.clearInterval(timer);
  }, [shared, working]);
  useEffect(() => {
    if (!agentId || working) return;
    const poll = () => send({ type: "run.get", agentId });
    poll();
    const interval = window.setInterval(poll, 1200);
    return () => window.clearInterval(interval);
  }, [agentId, working]);

  const active = result?.agentId === agentId ? result : null;
  useEffect(() => onRun(active?.workflowId === workflow.id ? active : null), [active, onRun, workflow.id]);
  useEffect(() => () => onRun(null), [onRun]);
  const running = Boolean(active && isRunning(active.status));
  const resume = active?.workflowId === workflow.id ? active.resume : undefined;
  const resuming = resume && fresh !== resume.revision;
  const chosen = agents?.find(({ id }) => id === agentId);
  const start = workflow.steps.find(({ id }) => id === stepId);
  const waitsForTurn = waitsForTurnOnEntry(workflow, start);
  const eventId = active?.events.at(-1)?.id;
  const canceling = eventId && cancelAt === eventId;
  const needsSilentStart = Boolean(chosen?.running && !waitsForTurn && !silent);
  const invalid = preflight(workflow, stepId).find(({ severity }) => severity === "error");
  const fields = inputFields(workflow);
  const { inputs, missing, error: inputError } = readInputFields(fields, inputDraft, Boolean(workflow.inputSchema));
  const settings = inputSettings(inputs);
  const stepTitle = (id?: string) => id ? workflow.steps.find((step) => step.id === id)?.title || id : "Workflow";
  const hint = !saved ? "Save the workflow before starting it." : !agentId ? "Choose an agent to start."
    : needsSilentStart ? "Choose Start silently to observe this busy agent, or choose an idle agent."
    : invalid?.message || inputError || (missing ? "Fill in the required inputs to start." : waitsForTurn || silent
      ? "Start workflow waits for an agent turn. It sends no message." : "First step · " + stepTitle(start?.kind === "start" ? start.next ?? undefined : stepId));
  return <>
    <div className="inspector-head">
      <div><span className="eyebrow">WORKFLOW</span><h2>{running ? "Run in progress" : resuming ? "Run paused" : "Set up a run"}</h2></div>
      <button className="icon-button" type="button" aria-label="Close run panel" onClick={close}>×</button>
    </div>
    <div className="run-body" key={running ? "live" : resuming ? "resume" : "setup"}>
    <div className="section">
      <div className="section-head">
        <h3>Agent</h3>
        <button type="button" className="button small" disabled={working}
          onClick={() => { setError(""); send({ type: "run.agents" }); }}>Refresh</button>
      </div>
      <select aria-label="Agent" value={agentId} disabled={working} onChange={(event) => {
        setAgentId(event.target.value);
        setConfirmed("");
        setDraft(undefined);
        setResult(null);
        setError("");
      }}>
        <option value="">{agents ? (agents.length ? "Choose an agent…" : "No open agents") : "Loading agents…"}</option>
        {agents?.map((agent) => <option key={agent.id} value={agent.id}>{agentOptionLabel(agent)}</option>)}
      </select>
      {active && !running && !resuming && !active.resume && <p className="help" role="status">{active.title} · {active.events.at(-1)?.text}</p>}
      {resuming && active && <div className="route">
        <strong>{resume.step}</strong>
        {resume.settings && <span>{resume.settings}</span>}
        <p className="help">Resume uses the original workflow and saved inputs. {resume.observe
          ? "It waits for your next message." : resume.retry ? "It retries unfinished work. Check for changes the agent already made."
          : active.checkpoint ? "It reopens the pending approval." : "It continues the decision with saved evidence."}</p>
        <button className="button small" type="button" disabled={working} onClick={() => setFresh(resume.revision)}>Set up a new run</button>
      </div>}
      {shared && !running && !resuming && <>
        <p className="help">Shared runs include inputs, results, workspace paths and messages from the observed turn. Files stay on the original machine.</p>
        {runs.length > 0 && <div className="section-head"><h3>Shared runs</h3></div>}
        {runs.map((item) => {
          const recovery = item.recovery;
          const { revision } = item;
          const options = draft?.revision === revision ? draft : { revision, instructions: recovery?.task ?? "", observe: false };
          return <div key={item.runId} className="route">
            <strong>{item.step}</strong>
            <p className="help">{item.agentTitle || item.agentId} · {new Date(item.updatedAt).toLocaleString()}</p>
            <p className="help">{!item.available ? "In progress" : item.interrupted ? "Interrupted · Check for partial work before retrying." : item.status === "awaiting-input" ? "Waiting for a decision" : item.status === "paused" ? "Paused · Ready to resume" : "Ready for handoff"}</p>
            {item.available && recovery && <>
              <strong>{recovery.source === "legacy" ? "No saved checkpoint" : "Recovery checkpoint"}</strong>
              <p className="help">{{ start: "Step start", partial: "Partial turn", agent: "Agent handoff", legacy: "Last event" }[recovery.source]}{recovery.at && ` · ${new Date(recovery.at).toLocaleString()}`}</p>
              {recovery.workspace && <p className="help">Previous workspace · {recovery.workspace}</p>}
              {recovery.progress && <details open><summary>Progress</summary><p className="help">{recovery.progress}</p></details>}
              {recovery.observed ? <>
                <label className="switch"><input type="checkbox" disabled={working} checked={options.observe}
                  onChange={(event) => setDraft({ ...options, observe: event.target.checked })} /> Wait for my next message</label>
                {!options.observe && <label className="field">Instructions for the new agent
                  <textarea maxLength={12000} rows={4} value={options.instructions} disabled={working}
                    onChange={(event) => setDraft({ ...options, instructions: event.target.value })} /></label>}
              </> : <details><summary>Assignment</summary><p className="help">{recovery.task}</p></details>}
            </>}
            {item.available && item.interrupted && <label className="switch">
              <input type="checkbox" checked={confirmed === item.revision} disabled={working}
                onChange={(event) => setConfirmed(event.target.checked ? item.revision : "")} />
              I checked for partial work and any external actions.
            </label>}
            {item.available && <button type="button" className="button small"
              disabled={!chosen || chosen.running || working || running || (item.interrupted && confirmed !== revision)
                || (recovery?.observed && !options.observe && !options.instructions.trim())}
              onClick={() => {
                setConfirmed("");
                setWorking(true);
                setError("");
                send({ type: "run.resume", runId: item.runId, revision, agentId, confirmRetry: confirmed === revision,
                  ...(!recovery?.observed ? {} : options.observe ? { observe: true } : { instructions: options.instructions }) });
              }}>{recovery?.observed ? options.observe ? "Resume silently" : "Resume with instructions" : "Resume on this agent"}</button>}
          </div>;
        })}
      </>}
      {shared && active?.workflowId === workflow.id && active.status === "waiting" && active.handoff &&
        (active.handoff === "pausing" ? <p role="status">Waiting for the agent to finish its handoff. If it stops responding, cancel its turn in Paseo.</p> : <>
        <button type="button" className="button small" disabled={working} onClick={() => {
          setWorking(true);
          setError("");
          send({ type: "run.handoff", agentId, runId: active.id, requested: true, pause: true });
        }}>Pause and hand off</button>
        <p className="help">Asks the agent to finish a handoff note before pausing. For an immediate interruption, use Pause workflow.</p>
        <label className="switch"><input type="checkbox" checked={active.handoff === "requested"} disabled={working} onChange={(event) => {
          setWorking(true);
          setError("");
          send({ type: "run.handoff", agentId, runId: active.id, requested: event.target.checked });
        }} /> Hand off after this step</label></>)}
      {!running && !resuming && <>
      {active?.resume && <p className="help">A new run replaces “{active.title}” on this agent. {resume && <button className="button small" type="button" onClick={() => setFresh("")}>Back to paused run</button>}</p>}
      {fields.length > 0 && <fieldset className="run-inputs">
        <legend>Workflow inputs</legend>
        <InputFields fields={fields} draft={inputDraft} maxLength={workflow.inputSchema ? 48000 : 4000}
          onChange={(name, value) => setInputDraft((previous) => ({ ...previous, [name]: value }))} />
      </fieldset>}
      <label className="field">Start at<select value={stepId} onChange={(event) => setStepId(event.target.value)}>
        {workflow.steps.map((step) => <option key={step.id} value={step.id}>{step.title || stepTypes[step.kind].label}</option>)}
      </select></label>
      {!waitsForTurn && <label className="switch"><input type="checkbox" checked={silent} onChange={(event) => setSilent(event.target.checked)} /> Start silently</label>}
      {(waitsForTurn || silent) && <p className="help">Waits for the active turn to finish, or for the next turn if the agent is idle.</p>}
      <label className="field">Objective <textarea rows={3} maxLength={12000} value={objective}
        placeholder="Optional context for the judge"
        onChange={(event) => setObjective(event.target.value)} /></label>
      <label className="switch"><input type="checkbox" checked={includeToolOutput}
        onChange={(event) => setIncludeToolOutput(event.target.checked)} /> Include shell output excerpts</label>
      <p className="help">Workflows sends turn evidence to OpenAI and keeps the redacted evidence in run history for review. Shell excerpts are included when selected.</p>
      </>}
    </div>
    {active && (running || resuming || !active.resume) && <div className="section">
      <div className="section-head"><h3>{active.title}</h3><span className={`run-status ${active.status}`}>{active.status}</span></div>
      {Object.keys(active.delegates).length > 0 && <ul className="run-history" aria-label="Delegated tasks">
        {Object.entries(active.delegates).map(([id, task]) => {
          const events = active.events.filter((event) => event.delegateAgentId === task.agentId);
          const elapsed = task.status !== "running" && events.length > 1
            ? ` · ${Math.round((Date.parse(events.at(-1)!.time) - Date.parse(events[0].time)) / 1000)}s` : "";
          return <li key={id}><button className="button small" type="button"
            onClick={() => send({ type: "run.openDelegate", agentId: task.agentId })}>
            {workflow.steps.find((step) => step.id === delegateStepId(id))?.title || id}{id.includes("#") ? ` · item ${Number(id.split("#")[1]) + 1}` : ""}
          </button> {task.status === "running" && !running ? "interrupted" : task.status}{elapsed}{task.attempt > 1 ? ` · attempt ${task.attempt}` : ""}</li>;
        })}
      </ul>}
      {active.status === "awaiting-input" && active.checkpoint && (active.checkpoint.approval
        ? <div className="route">
          <div className="step-message">{active.checkpoint.message}</div>
          <p role="status">{active.checkpoint.approval.approved.length} of {active.checkpoint.approval.required.length} approved</p>
        </div>
        : <CheckpointPrompt key={active.checkpoint.id} prompt={active.checkpoint.message} schema={active.checkpoint.inputSchema}
          disabled={working} answer={(choice, response, inputs) => {
          setWorking(true);
          setError("");
          send({ type: "run.checkpoint", agentId, runId: active.id, checkpointId: active.checkpoint?.id, choice, response, inputs });
        }} />)}
      {active.decisionRetry && !resume && <button type="button" className="button" disabled={working} onClick={() => {
        setWorking(true);
        setError("");
        send({ type: "run.retry-decision", agentId, runId: active.id, ...active.decisionRetry });
      }}>Retry decision</button>}
      {running && <p role="status" className="help">{stepTitle(active.stepId)} · {active.events.at(-1)?.text}</p>}
      <details open><summary>Run history</summary><ol className="run-history">
        {active.events.map((entry, index) => <li key={index}><strong>{stepTitle(entry.stepId)}</strong> · {entry.text}</li>)}
      </ol></details>
    </div>}
    </div>
    <div className="section run-actions">
      {error && <p className="run-error" role="alert">{error}</p>}
      {canceling && active ? <>
        <p role="alert">Cancel “{active.title}” permanently? You can still view history. You cannot resume or undo completed work.</p>
        <div className="outcome-buttons">
          <button type="button" className="button" disabled={working} onClick={() => setCancelAt(undefined)}>Go back</button>
          <button type="button" className="button danger" disabled={working} onClick={() => {
            setWorking(true);
            setError("");
            setCancelAt(undefined);
            send({ type: "run.stop", agentId, id: active.id, cancelAt });
          }}>Confirm cancellation</button>
        </div>
      </> : running && active ? <>
        <p className="help">Pause interrupts the agent and saves progress for Resume.</p>
        <button type="button" className="button" disabled={working} onClick={() => {
          setWorking(true);
          setError("");
          send({ type: "run.stop", agentId, id: active.id });
        }}>Pause workflow</button>
      </> : resuming && active ? <>
        {resume.retry && <label className="switch"><input type="checkbox" disabled={working} checked={confirmed === resume.revision}
          onChange={(event) => setConfirmed(event.target.checked ? resume.revision : "")} /> I checked for partial work and external actions.</label>}
        <button type="button" className="button accent" disabled={working || (resume.retry && confirmed !== resume.revision)}
          onClick={() => {
            setWorking(true);
            setError("");
            send({ type: "run.resume", agentId, runId: active.id, revision: resume.revision, confirmRetry: resume.retry, observe: resume.observe });
          }}>Resume workflow</button>
      </> : <>
        <p className="help" role="status">{hint}</p>
        {settings && <p className="help">{settings}</p>}
        <button type="button" className="button accent" disabled={!saved || !agentId || working || needsSilentStart || Boolean(invalid || inputError) || missing}
          onClick={() => {
            setWorking(true);
            setError("");
            send({ type: "run.start", options: { workflowId: workflow.id, agentId, stepId, objective, silent: silent && !waitsForTurn, includeToolOutput, inputs } });
          }}>{working ? "Working…" : "Start workflow"}</button>
      </>}
      {(running || resuming) && eventId && !canceling && <button type="button" className="button small danger" disabled={working}
        onClick={() => setCancelAt(eventId)}>Cancel run</button>}
    </div>
  </>;
}

export function CheckpointPrompt({ prompt, schema, disabled = false, answer }: {
  prompt: string; schema?: Workflow["inputSchema"]; disabled?: boolean;
  answer: (choice: "approved" | "declined", response: string, inputs?: InputValues) => void;
}) {
  const [response, setResponse] = useState("");
  const [draft, setDraft] = useState<Record<string, string>>({});
  const fields = inputFields({ inputSchema: schema });
  const { inputs, missing, error } = readInputFields(fields, draft, Boolean(schema));
  return <div className="route">
    <div className="step-message">{prompt}</div>
    {schema ? <InputFields fields={fields} draft={draft} onChange={(name, value) => setDraft((previous) => ({ ...previous, [name]: value }))} />
      : <label className="field">Response <textarea value={response} rows={3} maxLength={4000}
        onChange={(event) => setResponse(event.target.value)} /></label>}
    {error && <p className="run-error" role="alert">{error}</p>}
    <div className="outcome-buttons">
      <button type="button" className="button accent" disabled={disabled || missing || Boolean(error)}
        onClick={() => answer("approved", response, schema ? inputs : undefined)}>Approve and continue</button>
      <button type="button" className="button" disabled={disabled || missing || Boolean(error)}
        onClick={() => answer("declined", response, schema ? inputs : undefined)}>Decline</button>
    </div>
  </div>;
}
