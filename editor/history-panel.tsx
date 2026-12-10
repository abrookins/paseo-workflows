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
        </dl>
      </li>)}
    </ol>
  </>;
}

function formatTime(time: string | null) {
  return time ? new Date(time).toLocaleString() : "Time unavailable";
}
