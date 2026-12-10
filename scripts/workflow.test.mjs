import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createWorkflow, exampleWorkflow, loopRoutes, removeStep, retryLimit, routes, setRoute, stepTypes, workflowSchema,
} from "../shared/workflow.ts";

test("starts with one end, Pass reaches End, and Fail retries the current agent", () => {
  const workflow = workflowSchema.parse(exampleWorkflow());
  const decision = workflow.steps.find(({ kind }) => kind === "decision");
  assert.deepEqual(routes(decision).map(({ target }) => target), ["end", "retry"]);
  const retry = workflow.steps.find(({ kind }) => kind === "retry");
  assert.equal(retry.next, "agent");
  assert.equal(retryLimit(workflow, retry), 3);
  assert.equal(retryLimit(workflow, { ...retry, maxRetries: 0 }), 0);
});

test("labels the routes that close cycles, including self-loops", () => {
  const workflow = createWorkflow("loops", "Loops");
  assert.deepEqual([...loopRoutes(workflow)], ["retry/next"]);
  workflow.steps = workflow.steps.map((step) => step.id === "decision" ? setRoute(step, "pass", "agent") : step);
  assert.deepEqual([...loopRoutes(workflow)], ["decision/pass", "retry/next"]);
  workflow.steps = workflow.steps.map((step) => step.id === "agent" ? setRoute(step, "next", "agent") : step);
  assert.deepEqual([...loopRoutes(workflow)], ["agent/next"]);
  assert(workflowSchema.safeParse(workflow).success);
});

test("can route Pass to a new Agent and clears the route when the Agent is removed", () => {
  const workflow = createWorkflow("test", "Test workflow");
  const step = stepTypes.agent.create({ id: "review", title: "Review", position: { x: 0, y: 0 } });
  workflow.steps.push(step);
  workflow.steps = workflow.steps.map((candidate) => setRoute(candidate, "pass", step.id));
  assert.equal(workflowSchema.safeParse(workflow).success, true);
  assert.equal(workflowSchema.safeParse({ ...workflow, steps: workflow.steps.slice(0, -1) }).success, false);
  const updated = workflowSchema.parse(removeStep(workflow, step.id));
  assert.equal(routes(updated.steps.find(({ kind }) => kind === "decision"))[0].target, null);
  assert.equal(removeStep(updated, "end"), updated);
});
