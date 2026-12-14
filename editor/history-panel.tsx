import { useEffect, useState } from "react";
import type { z } from "zod";
import { historyLogSchema, historyPageSchema } from "../shared/run";

type Page = z.output<typeof historyPageSchema>;
type Log = z.output<typeof historyLogSchema>;
const send = (message: object) => window.parent.postMessage(message, "*");

export function HistoryPanel() {
  const [page, setPage] = useState<Page | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [log, setLog] = useState<Log | null>(null);
  const [logError, setLogError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const selected = page?.runs.find(({ id }) => id === selectedId) ?? page?.runs[0];
  const runId = selected?.id;
  const agentId = selected?.agentId;

  function loadPage(cursor?: string) {
    setLoading(true);
    setListError("");
    send({ type: "history.list", cursor });
  }

  useEffect(() => {
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "history.page") return;
      const next = historyPageSchema.safeParse(data.result);
      if (next.success) {
        setPage((previous) => ({
          runs: data.cursor && previous ? [...previous.runs, ...next.data.runs] : next.data.runs,
          nextCursor: next.data.nextCursor,
        }));
      } else {
        setListError(typeof data.error === "string" ? data.error : "Could not load workflow history.");
      }
      setLoading(false);
    }
    window.addEventListener("message", receive);
    loadPage();
    return () => window.removeEventListener("message", receive);
  }, []);

  useEffect(() => {
    if (!runId || !agentId) return;
    setLog(null);
    setLogError("");
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "history.detail" || data.runId !== runId) return;
      const result = historyLogSchema.safeParse(data.result);
      if (result.success) setLog(result.data);
      else setLogError(typeof data.error === "string" ? data.error : "This run is unavailable.");
    }
    window.addEventListener("message", receive);
    send({ type: "history.log", runId, agentId });
    return () => window.removeEventListener("message", receive);
  }, [runId, agentId, refresh]);

  return <section className="workflow-history" aria-label="Workflow history">
    <div className="section-head history-heading">
      <h2>Run history</h2>
      <button type="button" className="button small" disabled={loading} onClick={() => {
        loadPage();
        setRefresh((count) => count + 1);
      }}>Refresh</button>
    </div>
    {listError && <p className="run-error" role="alert">{listError}</p>}
    {loading && !page && <p className="help" role="status">Loading runs…</p>}
    {page?.runs.length === 0 && <p className="help">This workflow has no runs yet.</p>}
    {selected && <div className="history-grid">
      <div className="history-runs" aria-label="Workflow runs" role="group">
        {page?.runs.map((run) => <button type="button" className="history-run" key={run.id} aria-pressed={run.id === runId}
          onClick={() => setSelectedId(run.id)}>
          <span className="section-head">
            <strong>{run.agentTitle || run.agentId}</strong>
            <span className={`run-status ${run.status}`}>{run.status}</span>
          </span>
          <time dateTime={run.startedAt ?? run.updatedAt ?? undefined}>{formatTime(run.startedAt ?? run.updatedAt)}</time>
        </button>)}
        {page?.nextCursor && <button type="button" className="button small" disabled={loading}
          onClick={() => loadPage(page.nextCursor ?? undefined)}>Load older runs</button>}
      </div>
      <article className="history-log" aria-label="Event log">
        <h3>Event log</h3>
        {logError && <p className="run-error" role="alert">{logError}</p>}
        {log && log.id === runId ? <EventLog log={log} /> : !logError && <p className="help" role="status">Loading events…</p>}
      </article>
    </div>}
  </section>;
}

function EventLog({ log }: { log: Log }) {
  const steps = new Map(log.steps.map(({ id, title }) => [id, title || id]));
  return <>
    <dl className="history-fields">
      <dt>Session ID</dt><dd><code>{log.agentId}</code></dd>
      <dt>Run ID</dt><dd><code>{log.id}</code></dd>
    </dl>
    <ol className="history-events">
      {log.events.map((event, index) => <li key={event.id ?? index} className="history-event">
        <div className="section-head">
          <strong>{event.stepId ? steps.get(event.stepId) ?? event.stepId : "Workflow"}</strong>
          <time dateTime={event.time}>{formatTime(event.time)}</time>
        </div>
        {!event.outcome && <p>{event.text}</p>}
        <dl className="history-fields">
          {event.outcome && <><dt>Judge outcome</dt><dd>{event.outcome.label}
            {event.outcome.confidence !== undefined && ` (${Math.round(100 * event.outcome.confidence)}%)`}</dd></>}
          {event.nextStepId && <><dt>Next step</dt><dd>{steps.get(event.nextStepId) ?? event.nextStepId}</dd></>}
          {event.turnId && <><dt>Turn ID</dt><dd><code>{event.turnId}</code></dd></>}
          {event.messageId && <><dt>Prompt ID</dt><dd><code>{event.messageId}</code></dd></>}
          {event.id && <><dt>Event ID</dt><dd><code>{event.id}</code></dd></>}
          {event.checkpoint?.response && <><dt>Your response</dt><dd>{event.checkpoint.response}</dd></>}
        </dl>
        {event.prompt && <details><summary>Sent prompt</summary><pre>{event.prompt}</pre></details>}
        {event.judgment && event.id && <DecisionReview eventId={event.id} runId={log.id} agentId={log.agentId}
          prompt={event.judgment.decision.prompt} evidence={event.judgment.evidence} />}
      </li>)}
    </ol>
  </>;
}

function DecisionReview({ eventId, runId, agentId, prompt, evidence }: {
  eventId: string; runId: string; agentId: string; prompt: string; evidence: string;
}) {
  const [rubric, setRubric] = useState(prompt);
  const [requestId, setRequestId] = useState("");
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  let evidenceView = evidence;
  try { evidenceView = JSON.stringify(JSON.parse(evidence), null, 2); } catch { /* Older evidence can be plain text. */ }
  useEffect(() => {
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "history.reviewed" || data.requestId !== requestId) return;
      setWorking(false);
      if (typeof data.error === "string") setError(data.error);
      else if (typeof data.result?.text === "string") setResult(
        typeof data.result.confidence === "number" ? `${data.result.text} (${Math.round(data.result.confidence * 100)}%)` : data.result.text,
      );
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [requestId]);

  function review(replay: boolean) {
    const id = crypto.randomUUID();
    setRequestId(id);
    setWorking(true);
    setResult("");
    setError("");
    send({ type: "history.review", requestId: id, agentId, runId, eventId, prompt: replay ? rubric : undefined });
  }

  return <details>
    <summary>Review decision</summary>
    <details><summary>Evidence sent to the judge</summary><pre>{evidenceView}</pre></details>
    <label className="field">Test rubric<textarea rows={5} value={rubric} maxLength={20000}
      onChange={(event) => setRubric(event.target.value)} /></label>
    <div className="outcome-buttons">
      <button type="button" className="button small" disabled={working} onClick={() => review(false)}>Explain from evidence</button>
      <button type="button" className="button small" disabled={working || !rubric.trim()} onClick={() => review(true)}>Test rubric</button>
    </div>
    {working && <p role="status">Reading the saved evidence…</p>}
    {result && <p role="status">{result}</p>}
    {error && <p className="run-error" role="alert">{error}</p>}
  </details>;
}

function formatTime(time: string | null) {
  return time ? new Date(time).toLocaleString() : "Time unavailable";
}
