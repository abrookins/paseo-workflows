import { defaultRetryMessage, editableKinds, fieldName, retryLimit, routes, stepTypes, type Step, type StepKind, type Workflow } from "../shared/workflow";

const descriptions: Record<StepKind, string> = {
  start: "Choose where the workflow begins.",
  agent: "Send instructions to the active agent or observe its current turn.",
  decision: "Judge the completed agent turn and follow the selected outcome.",
  retry: "Continue with the active agent, up to the retry limit.",
  checkpoint: "Pause the run until you approve or decline.",
  end: "Complete the workflow.",
};

export function Inspector({ workflow, step, update, connect, add, newId, remove, defaults, rename, setInputs, schemaText, schemaError, editInputSchema, close }: {
  workflow: Workflow;
  step?: Step;
  update: (step: Step) => void;
  connect: (stepId: string, route: string, target: string | null) => void;
  add: (kind: typeof editableKinds[number], from: { step: Step; route: string }) => void;
  newId: () => string;
  remove: (id: string) => void;
  defaults: (count: number) => void;
  rename: (title: string) => void;
  setInputs: (inputs: NonNullable<Workflow["inputs"]>) => void;
  schemaText: string;
  schemaError?: string;
  editInputSchema: (text: string) => void;
  close: () => void;
}) {
  if (!step) return <>
    <div className="inspector-head">
      <div><span className="eyebrow">WORKFLOW</span><h2>Settings</h2></div>
      <button className="icon-button" type="button" aria-label="Close inspector" onClick={close}>×</button>
    </div>
    <div className="section">
      <label className="field">Name<input value={workflow.title} maxLength={100} onChange={(e) => rename(e.target.value)} /></label>
      <label className="field">Default retries<input type="number" min={0} max={100} value={workflow.defaultRetries}
        onChange={(e) => defaults(readCount(e.target.value) ?? 0)} /></label>
      <p className="help">Retry steps inherit this limit unless they set their own.</p>
    </div>
    <div className="section">
      <div className="section-head"><h3>Run inputs</h3>
        {!workflow.inputSchema && <button type="button" className="button small" disabled={(workflow.inputs?.length ?? 0) >= 12} onClick={() => {
          const inputs = workflow.inputs ?? [];
          const name = Array.from({ length: 12 }, (_, i) => `input-${i + 1}`)
            .find((entry) => !inputs.some((input) => input.name === entry))!;
          setInputs([...inputs, { name, label: "New input", required: true }]);
        }}>Add input</button>}
      </div>
      <p className="help">Use {"{{input.name}}"} in a step’s instructions.</p>
      {!workflow.inputSchema && workflow.inputs?.map((input, index, inputs) => <div className="route" key={index}>
        <label className="field">Input name<input value={input.name} pattern="[a-z][a-z0-9_\-]{0,39}" maxLength={40}
          onChange={(event) => setInputs(inputs.map((item, i) => i === index ? { ...item, name: event.target.value } : item))} /></label>
        <label className="field">Input label<input value={input.label} maxLength={100}
          onChange={(event) => setInputs(inputs.map((item, i) => i === index ? { ...item, label: event.target.value } : item))} /></label>
        <label className="switch"><input type="checkbox" checked={input.required ?? false}
          onChange={(event) => setInputs(inputs.map((item, i) => i === index ? { ...item, required: event.target.checked } : item))} /> Required</label>
        <button type="button" className="button small" onClick={() => setInputs(inputs.filter((_, i) => i !== index))}>Remove input</button>
      </div>)}
      <details open={Boolean(workflow.inputSchema || schemaText)}>
        <summary>OpenAPI 3.1 input schema</summary>
        <label className="field">Schema JSON<textarea rows={9} value={schemaText} spellCheck={false}
          placeholder={'{"type":"object","properties":{"pr":{"type":"integer","minimum":1}},"required":["pr"]}'}
          onChange={(event) => editInputSchema(event.target.value)} /></label>
        {schemaError && <p className="run-error" role="alert">{schemaError}</p>}
      </details>
    </div>
  </>;

  const type = stepTypes[step.kind];
  const links = step.kind === "retry" && !step.exhausted
    ? [...routes(step), { id: "exhausted", label: "Retries exhausted", target: null }] : routes(step);
  return <>
    <div className="inspector-head">
      <span className={`step-icon big ${step.kind}`} aria-hidden>{type.symbol}</span>
      <div><span className="eyebrow">{type.label.toUpperCase()}</span><h2>{step.title || type.label}</h2></div>
      <button className="icon-button" type="button" aria-label="Close inspector" onClick={close}>×</button>
    </div>
    <div className="section">
      <p className="help">{descriptions[step.kind]}</p>
      <label className="field">Step name<input value={step.title} maxLength={100} onChange={(e) => update({ ...step, title: e.target.value })} /></label>
      {step.kind === "agent" && <>
        <label className="field">On entry<select value={step.mode} onChange={(e) =>
          update({ ...step, mode: e.target.value === "observe" ? "observe" : "send" })}>
          <option value="send">Send instructions</option><option value="observe">Observe silently</option>
        </select></label>
        {step.mode === "send" && <label className="field">Agent instructions<textarea rows={6}
          value={step.input} maxLength={20000} onChange={(e) => update({ ...step, input: e.target.value })} /></label>}
        <label className="field">Result names<input key={step.id} defaultValue={step.outputs?.join(", ") ?? ""} maxLength={500}
          placeholder="branch, validation" onBlur={(event) => {
            const names = [...new Set(event.target.value.split(",").map((name) => name.trim()).filter(Boolean))];
            if (names.length <= 12 && names.every((name) => fieldName.safeParse(name).success)) {
              if (names.join(", ") !== (step.outputs ?? []).join(", ")) {
                update({ ...step, outputs: names.length ? names : undefined });
              }
            } else {
              event.target.value = step.outputs?.join(", ") ?? "";
            }
          }} /></label>
        <p className="help">Reference a result as { `{{step.${step.id}.name}}` }.</p>
      </>}
      {step.kind === "checkpoint" && <label className="field">What needs a decision?<textarea rows={5} value={step.message}
        maxLength={4000} onChange={(event) => update({ ...step, message: event.target.value })} /></label>}
      {step.kind === "decision" && <>
        <div className="judge"><span className="judge-indicator" /><strong>Luna</strong><span>Decision endpoint</span></div>
        <label className="field">Judge prompt<textarea rows={8} value={step.prompt} maxLength={20000}
          placeholder="What evidence must the agent show before this step can pass?"
          onChange={(e) => update({ ...step, prompt: e.target.value })} /></label>
      </>}
      {step.kind === "retry" && <>
        <label className="field">Maximum retries<input type="number" min={0} max={100} value={step.maxRetries ?? ""}
          placeholder={`Inherit workflow default (${workflow.defaultRetries})`}
          onChange={(e) => update({ ...step, maxRetries: readCount(e.target.value) })} /></label>
        <p className="help">This step can retry {retryLimit(workflow, step)} times.</p>
        <label className="switch"><input type="checkbox" checked={step.corrections}
          onChange={(e) => update({ ...step, corrections: e.target.checked })} /> Provide corrections</label>
        <p className="help">{step.corrections ? "Generate retry instructions from the turn and the judge’s outcome." : "Use the retry instructions below."}</p>
        <label className="field">{step.corrections ? "Fallback instructions" : "Retry instructions"}<textarea rows={4}
          placeholder={defaultRetryMessage} value={step.message} maxLength={20000}
          onChange={(e) => update({ ...step, message: e.target.value })} /></label>
      </>}
    </div>
    {links.length > 0 && <div className="section">
      <div className="section-head">
        <h3>{step.kind === "decision" ? "Outcomes" : "Next step"}</h3>
        {step.kind === "decision" && <button className="button small" type="button" disabled={step.outcomes.length >= 20}
          onClick={() => update({ ...step, outcomes: [...step.outcomes, {
            id: newId(), label: "New outcome", target: null,
          }] })}>+ Outcome</button>}
      </div>
      {step.kind === "decision" && <label className="field">Primary route for compact layout
        <select value={step.primaryOutcome ?? ""} onChange={(event) => update({ ...step, primaryOutcome: event.target.value || undefined })}>
          <option value="">Automatic</option>
          {step.outcomes.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>}
      {links.map(({ id, label, target }) => <div className="route" key={id}>
        {step.kind !== "decision" && label && <div className="route-title">{label}</div>}
        {step.kind === "decision" && <div className="route-title">
          <span className={`route-dot ${id}`} />
          <input aria-label="Outcome name" value={label} maxLength={60}
            onChange={(e) => update({ ...step, outcomes: step.outcomes.map((route) =>
              route.id === id ? { ...route, label: e.target.value } : route) })} />
          <button className="icon-button" type="button" disabled={links.length <= 2} aria-label={`Remove ${label} outcome`}
            onClick={() => update({ ...step, primaryOutcome: step.primaryOutcome === id ? undefined : step.primaryOutcome,
              outcomes: step.outcomes.filter((route) => route.id !== id) })}>×</button>
        </div>}
        {step.kind === "decision" && <input aria-label={`When to choose ${label}`} placeholder="When to choose this outcome"
          value={step.outcomes.find((route) => route.id === id)?.description ?? ""} maxLength={500}
          onChange={(e) => update({ ...step, outcomes: step.outcomes.map((route) =>
            route.id === id ? { ...route, description: e.target.value } : route) })} />}
        <select aria-label={label ? `${label} destination` : "Next step"} value={target ? `step:${target}` : ""}
          onChange={(e) => {
            const value = e.target.value;
            const kind = editableKinds.find((candidate) => value === `new:${candidate}`);
            if (kind) add(kind, { step, route: id });
            else connect(step.id, id, value ? value.slice(5) : null);
          }}>
          <option value="">{id === "exhausted" ? "Stop the workflow" : "Choose a step…"}</option>
          <optgroup label="Existing steps">
            {workflow.steps.map((candidate) => <option key={candidate.id} value={`step:${candidate.id}`}>{candidate.title || stepTypes[candidate.kind].label}</option>)}
          </optgroup>
          <optgroup label="Create a step">
            {editableKinds.map((kind) => <option key={kind} value={`new:${kind}`}>New {stepTypes[kind].label}</option>)}
          </optgroup>
        </select>
      </div>)}
    </div>}
    {step.kind !== "start" && step.kind !== "end" && <div className="section">
      <button type="button" className="button danger" onClick={() => remove(step.id)}>Remove step</button>
    </div>}
  </>;
}

function readCount(raw: string) {
  return raw === "" ? null : Math.max(0, Math.min(100, Math.trunc(Number(raw))));
}
