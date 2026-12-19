import { useEffect, useState } from "react";
import { defaultRetryMessage, retryLimit, type Step, type Workflow } from "../shared/workflow";
import { preflight } from "../shared/authoring";
import { CheckpointPrompt } from "./run-panel";

type Frame = { current: Step | null; counts: Record<string, number>; history: string[] };

export function Preview({ workflow, close, onStep }: { workflow: Workflow; close: () => void; onStep: (id: string | null) => void }) {
  const first = workflow.steps.find(({ kind }) => kind === "start")!;
  const [from, setFrom] = useState(first.id);
  const [silent, setSilent] = useState(false);
  const [path, setPath] = useState<Frame[]>([]);
  const run = path.at(-1);
  const step = run?.current;
  const title = (target: string | null) => workflow.steps.find(({ id }) => id === target)?.title || "Unconnected route";
  useEffect(() => onStep(step?.id ?? null), [step, onStep]);
  const setRun = (frame: Frame) => setPath(entries => [...entries, frame]);
  const diagnostics = preflight(workflow, from);

  function advance(target: string | null, counts: Record<string, number>, entries: string[], observe = false) {
    const history = [...entries];
    let retrying = false;
    for (let hops = 0; hops <= workflow.steps.length; hops++) {
      const current = workflow.steps.find(({ id }) => id === target);
      if (!current) {
        setRun({ current: null, counts, history: [...history, "Stopped at an unconnected route."] });
        return;
      }
      if (current.kind === "start") {
        history.push("Started workflow.");
        target = current.next;
        continue;
      }
      if (current.kind === "delegate" || current.kind === "await") {
        history.push(current.kind === "delegate" ? `Start delegate · ${current.title}`
          : `Collect simulated results · ${current.delegates.map((id) => workflow.steps.find((step) => step.id === id)?.title ?? id).join(", ")}`);
        target = current.next;
        continue;
      }
      if (current.kind === "foreach" && current.parallel) {
        history.push(`${current.title} · one simulated child agent per item.`);
        target = current.next;
        continue;
      }
      if (current.kind === "foreach") {
        // The preview has no run inputs, so it walks the repeated steps once.
        const repeated = Boolean(counts[current.id]);
        counts = { ...counts, [current.id]: repeated ? 0 : 1 };
        history.push(repeated ? `${current.title} · finished the list.` : `${current.title} · one simulated item.`);
        target = repeated ? current.next : current.each;
        continue;
      }
      if (current.kind === "retry") {
        const limit = retryLimit(workflow, current);
        const used = counts[current.id] ?? 0;
        if (used >= limit) {
          if (current.exhausted) {
            history.push(`Reached the retry limit (${limit}). Following the exhaustion route.`);
            target = current.exhausted;
            continue;
          }
          setRun({ current: null, counts, history: [...history, `Stopped at the retry limit (${limit}).`] });
          return;
        }
        counts = { ...counts, [current.id]: used + 1 };
        history.push(`Retry ${used + 1} of ${limit}. ${current.corrections
          ? "Luna would generate corrections using the turn and decision."
          : current.message || defaultRetryMessage}`);
        target = current.next;
        retrying = true;
        continue;
      }
      if (current.kind === "agent") history.push(`${current.title} · ${retrying ? "retry" : observe || current.mode === "observe" || !current.input
        ? "observe a turn" : "send instructions"}`);
      if (current.kind === "decision") history.push(`${current.title} · awaiting a simulated Luna outcome.`);
      if (current.kind === "checkpoint") history.push(`${current.title} · awaiting your simulated decision.`);
      if (current.kind === "end") history.push("Workflow complete.");
      setRun({ current, counts, history });
      return;
    }
    setRun({ current: null, counts, history: [...history, "Stopped at a cycle without an agent turn or decision."] });
  }

  return <>
    <div className="inspector-head">
      <div><span className="eyebrow">SIMULATION</span><h2>Preview a path</h2></div>
      <button className="icon-button" type="button" aria-label="Close preview" onClick={close}>×</button>
    </div>
    <div className="section" key={path.length}>
      <p className="help">Walk through the graph by playing the agent and choosing outcomes. No agents run, no messages go out and no run is saved.</p>
      {!run ? <>
        <label className="field">Start at<select value={from} onChange={(e) => { setFrom(e.target.value); setSilent(false); }}>
          {workflow.steps.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        {workflow.steps.some((item) => item.id === from && item.kind === "agent") &&
          <label className="switch"><input type="checkbox" checked={silent} onChange={(e) => setSilent(e.target.checked)} /> Simulate observing a turn</label>}
        <button className="button accent" type="button" onClick={() => advance(from, {}, [], silent)}>Start preview</button>
        {diagnostics.length > 0 && <ul className="run-history" aria-label="Preflight results">
          {diagnostics.map(({ message, severity }, index) => <li key={index} className={severity === "error" ? "run-error" : "help"}>{message}</li>)}
        </ul>}
      </> : <>
        <h2 aria-live="polite">{step?.kind === "end" ? "Preview finished" : step ? step.title : "Preview stopped"}</h2>
        {!step && <p className="run-error">{run.history.at(-1)}</p>}
        {step?.kind === "end" && <p>Reached {step.title}. Go back to try a different route.</p>}
        {step?.kind === "agent" && <>
          <p>Assume the agent replied. Continue to {title(step.next)}.</p>
          <button className="button accent" type="button" onClick={() => advance(step.next, run.counts, [...run.history, "Agent turn ended."])}>Simulate reply</button>
          {step.input && <details><summary>View prompt template</summary><p className="step-message">{step.input}</p></details>}
        </>}
        {step?.kind === "decision" && <>
          <p>Which outcome should the judge choose?</p>
          {step.outcomes.map((route) => <button className="button" type="button" key={route.id}
            onClick={() => advance(route.target, run.counts, [...run.history, `Decision · ${route.label}`])}>{route.label} → {title(route.target)}</button>)}
        </>}
        {step?.kind === "checkpoint" && <>
          <p>Simulate a response to this checkpoint.</p>
          {step.inputSchema ? <CheckpointPrompt prompt={step.message} schema={step.inputSchema}
            answer={(choice) => advance(step[choice], run.counts, [...run.history, `Checkpoint ${choice}.`])} />
            : <>
              <div className="step-message">{step.message}</div>
              {(["approved", "declined"] as const).map((choice) => <button type="button" className="button" key={choice}
                onClick={() => advance(step[choice], run.counts, [...run.history, `Checkpoint ${choice}.`])}>
                {choice === "approved" ? "Approve" : "Decline"} → {title(step[choice])}
              </button>)}
            </>}
        </>}
        <div className="outcome-buttons">
          {path.length > 1 && <button className="button small" type="button" onClick={() => setPath(path.slice(0, -1))}>Back</button>}
          <button className="button small" type="button" onClick={() => setPath([])}>Reset preview</button>
        </div>
        <h3>Path so far</h3>
        <ol className="run-history">{run.history.map((entry, index) => <li key={index}>{entry}</li>)}</ol>
      </>}
    </div>
  </>;
}
