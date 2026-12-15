import { useEffect, useState } from "react";
import type { z } from "zod";
import { workflowVersionSchema, workflowVersionsSchema, type WorkflowVersion } from "../shared/versions";
import { Graph } from "./graph";

const send = (message: object) => window.parent.postMessage(message, "*");

export function VersionsPanel({ restoring, unsaved, restore }: {
  restoring: boolean;
  unsaved: boolean;
  restore: (version: number, revision: string) => void;
}) {
  const [list, setList] = useState<z.output<typeof workflowVersionsSchema>>();
  const [selection, setSelection] = useState<number>();
  const [detail, setDetail] = useState<WorkflowVersion>();
  const [confirming, setConfirming] = useState(false);
  const [listError, setListError] = useState("");
  const [detailError, setDetailError] = useState("");
  const latest = list?.versions[0]?.version;
  const selected = selection ?? latest;

  useEffect(() => {
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "versions.listed") return;
      const parsed = workflowVersionsSchema.safeParse(data.result);
      if (parsed.success) setList(parsed.data);
      else setListError(data.error || "Could not load workflow versions.");
    }
    window.addEventListener("message", receive);
    send({ type: "versions.list" });
    return () => window.removeEventListener("message", receive);
  }, []);

  useEffect(() => {
    if (selected === undefined) return;
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "versions.detail" || data.version !== selected) return;
      const parsed = workflowVersionSchema.safeParse(data.result);
      if (parsed.success) setDetail(parsed.data);
      else setDetailError(data.error || "Could not load that version.");
    }
    window.addEventListener("message", receive);
    send({ type: "versions.get", version: selected });
    return () => window.removeEventListener("message", receive);
  }, [selected]);

  return <section className="workflow-history" aria-label="Workflow versions">
    <div className="section-head history-heading">
      <h2>Workflow versions</h2>
      <button className="button small" type="button" disabled={restoring} onClick={() => {
        setListError("");
        setDetailError("");
        setConfirming(false);
        setList(undefined);
        setDetail(undefined);
        setSelection(undefined);
        send({ type: "versions.list" });
      }}>Refresh</button>
    </div>
    {listError && <p className="run-error" role="alert">{listError}</p>}
    {!list && !listError && <p className="help" role="status">Loading versions…</p>}
    {list && <div className="history-grid">
      <div className="history-runs" role="group" aria-label="Saved versions">
        {list.versions.map(({ version, title, savedAt, restoredFrom }) => <button className="history-run" type="button" key={version}
          aria-label={`Version ${version}${version === latest ? " (current)" : ""}`} aria-pressed={selected === version}
          disabled={restoring} onClick={() => {
            setSelection(version);
            setConfirming(false);
            setDetailError("");
          }}>
          <span className="section-head"><strong>Version {version}</strong>{version === latest && <span className="help">Current</span>}</span>
          <span>{title}</span>
          {savedAt ? <time dateTime={savedAt}>{new Date(savedAt).toLocaleString()}</time> : <span className="help">Date unavailable</span>}
          {restoredFrom && <span className="help">Restored from version {restoredFrom}</span>}
        </button>)}
      </div>
      <article className="history-log" aria-label="Version preview">
        {detailError && <p className="run-error" role="alert">{detailError}</p>}
        {detail && detail.version === selected ? <>
          <div className="section-head">
            <h3>Version {detail.version} · {detail.workflow.title}</h3>
            {detail.version !== latest && !confirming && <button className="button" type="button" disabled={restoring}
              onClick={() => setConfirming(true)}>Restore this version</button>}
          </div>
          {confirming && <section className="history-event" aria-label="Confirm version restore">
            <p>Restore version {detail.version} as a new version?{unsaved ? " Unsaved edits will be discarded." : ""}</p>
            <div className="outcome-buttons">
              <button className="button" type="button" disabled={restoring} onClick={() => setConfirming(false)}>Cancel</button>
              <button className="button accent" type="button" disabled={restoring}
                onClick={() => restore(detail.version, list.revision)}>{restoring ? "Restoring…" : "Restore version"}</button>
            </div>
          </section>}
          <div className="history-canvas" role="region" aria-label="Saved workflow graph">
            <Graph key={detail.version} workflow={detail.workflow} selected={null} />
          </div>
          <details className="history-event"><summary>Saved definition</summary><pre>{JSON.stringify(detail.workflow, null, 2)}</pre></details>
        </> : !detailError && <p className="help" role="status">Loading version…</p>}
      </article>
    </div>}
  </section>;
}
