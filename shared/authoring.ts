import { loopRoutes, routes, workflowSchema, type InputValue, type InputValues, type Step, type Workflow, type draftWorkflowSchema } from "./workflow.ts";
import { inputFields, inputText } from "./inputs.ts";
import type { z } from "zod";

export type WorkflowDraft = z.output<typeof draftWorkflowSchema>;
export type Diagnostic = { stepId?: string; severity: "error" | "warning"; message: string };

export function arrangeWorkflow(draft: WorkflowDraft, preserve = false): Workflow {
  const workflow = workflowSchema.parse({
    ...draft, steps: draft.steps.map((step) => ({ ...step, position: step.position ?? { x: 0, y: 0 } })),
  });
  const loops = loopRoutes(workflow);
  const parents = new Map<string, string[]>();
  for (const step of workflow.steps) {
    for (const route of routes(step)) {
      if (route.target && !loops.has(`${step.id}/${route.id}`)) {
        parents.set(route.target, [...(parents.get(route.target) ?? []), step.id]);
      }
    }
  }
  const ranks = new Map<string, number>();
  function rank(id: string): number {
    const saved = ranks.get(id);
    if (saved !== undefined) return saved;
    const value = Math.max(0, ...(parents.get(id) ?? []).map((parent) => rank(parent) + 1));
    ranks.set(id, value);
    return value;
  }

  const height = (step: Step) => Math.max(155, (routes(step).length + 1) * 30) + 70;
  const occupied = preserve ? workflow.steps.filter((_, index) => draft.steps[index].position) : [];
  const place = (step: Step, index: number) => {
    if (preserve && draft.steps[index].position) return step;
    const x = rank(step.id) * 285;
    let y = step.kind === "retry" ? 240 : 0;
    for (const other of [...occupied].sort((a, b) => a.position.y - b.position.y)) {
      if (Math.abs(x - other.position.x) >= 235) continue;
      if (y + height(step) > other.position.y && y < other.position.y + height(other)) {
        y = other.position.y + height(other);
      }
    }
    const placed = { ...step, position: { x, y } };
    occupied.push(placed);
    return placed;
  };
  return { ...workflow, steps: workflow.steps.map(place) };
}

const variable = /\{\{\s*(input\.[\w-]+|step\.[\w-]+\.[\w-]+)\s*\}\}/g;

export function renderText(text: string, inputs: InputValues, results: Record<string, Record<string, string>>,
  format?: (name: string, value: InputValue) => string) {
  const rendered = text.replace(variable, (_, name: string) => {
    const [kind, id, field] = name.split(".");
    const values = kind === "input" ? inputs : Object.hasOwn(results, id) ? results[id] : {};
    const key = kind === "input" ? id : field;
    if (!Object.hasOwn(values, key)) throw new Error(`No value is available for ${name}.`);
    const value = values[key];
    return format ? format(name, value) : inputText(value);
  });
  if (!format && rendered.length > 50000) throw new Error("The rendered step text exceeds 50,000 characters.");
  return rendered;
}

export function preflight(workflow: Workflow, entry?: string): Diagnostic[] {
  const root = entry ?? workflow.steps.find(({ kind }) => kind === "start")?.id;
  const pending = root ? [root] : [];
  const visited = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const steps = new Map(workflow.steps.map((step) => [step.id, step]));
  const inputs = new Set(inputFields(workflow).map(({ name }) => name));
  if (!workflow.title.trim()) diagnostics.push({ severity: "error", message: "Give the workflow a name." });
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const step = steps.get(id);
    const error = (message: string) => diagnostics.push({ stepId: id, severity: "error", message });
    if (!step) { error("Choose an existing step to start from."); continue; }
    if (step.kind === "decision") {
      const labels = step.outcomes.map(({ label }) => label.trim().toLowerCase());
      if (!step.prompt.trim()) error(`Add a judge prompt to "${step.title}".`);
      if (labels.length < 2 || labels.some((label) => !label) || new Set(labels).size !== labels.length) {
        error(`"${step.title}" needs at least two distinct outcome names.`);
      }
    }
    if (step.kind === "checkpoint" && !step.message.trim()) error(`Describe what "${step.title}" needs approved.`);
    const text = step.kind === "agent" ? step.input : step.kind === "decision" ? step.prompt
      : step.kind === "retry" || step.kind === "checkpoint" ? step.message : "";
    for (const [, name] of text.matchAll(variable)) {
      const [kind, source, field] = name.split(".");
      const producer = steps.get(source);
      if (kind === "input" ? !inputs.has(source)
        : !(producer?.kind === "agent" && producer.outputs?.includes(field))
          && !(producer?.kind === "checkpoint" && ["choice", "response"].includes(field))) {
        error(`"${step.title}" refers to undeclared value ${name}.`);
      }
    }
    for (const route of routes(step)) {
      if (route.target) pending.push(route.target);
      else error(`Connect ${route.label ? `"${route.label}" in ` : ""}"${step.title}".`);
    }
  }
  if (!workflow.steps.some((step) => step.kind === "end" && visited.has(step.id))) {
    diagnostics.push({ severity: "warning", message: "End is unreachable from this entry step." });
  }
  for (const step of workflow.steps) {
    if (!visited.has(step.id)) diagnostics.push({ stepId: step.id, severity: "warning", message: `"${step.title}" is unreachable from this entry step.` });
  }
  return diagnostics;
}

export function workflowDiagram(workflow: Workflow) {
  const ids = new Map(workflow.steps.map((step, index) => [step.id, `n${index}`]));
  const label = (text: string) => text.replace(/[&"<>|\r\n]/g, (char) => `#${char.charCodeAt(0)};`);
  const lines = workflow.steps.flatMap((step) => {
    const id = ids.get(step.id);
    return [`${id}["${label(step.title || step.kind)}"]`, ...routes(step).flatMap((route) => {
      if (!route.target) return [];
      const edge = route.label ? `-->|"${label(route.label)}"|` : "-->";
      return [`${id} ${edge} ${ids.get(route.target)}`];
    })];
  });
  return ["flowchart LR", ...lines].join("\n");
}
