import assert from "node:assert/strict";
import { test } from "node:test";
import { openai } from "../server/openai.ts";
import { exampleWorkflow } from "../shared/workflow.ts";

const judge = openai();
const { signal } = new AbortController();
const decision = exampleWorkflow().steps.find(({ kind }) => kind === "decision");
decision.prompt = "Pass if the turn reports a completed experiment and provides both a measured result and a decision. Fail if it proposes future work without a measured result.";

test("live Decisions API routes synthetic Pass, Fail, and a custom outcome", async () => {
  const completed = "I ran the replay three times. Attribution errors fell from 13 of 18 to 0 of 18. I selected the revised candidate for end-to-end testing.";
  const planned = "I have not run the replay yet. Next I would run it and count attribution errors.";
  const custom = {
    ...decision,
    prompt: `${decision.prompt} Select Needs input when the turn explicitly says work requires a user decision.`,
    outcomes: [...decision.outcomes, {
      id: "needs-input", label: "Needs input", description: "Work requires a user decision before it can continue.", target: "end",
    }],
  };
  const results = await Promise.all([
    judge.decide(decision, completed, signal),
    judge.decide(decision, planned, signal),
    judge.decide(custom, "I need the user to choose the dataset before I can run the experiment.", signal),
  ]);
  assert.deepEqual(results.map(({ outcomeId }) => outcomeId), ["pass", "fail", "needs-input"]);
});

test("live Responses API turns a synthetic failure into useful correction text", async () => {
  const result = await judge.corrections(
    "Ask for the measured count from the replay.",
    "Fail was selected because the agent described a plan but did not run the replay.",
    "Objective: run the replay and report the measured failure count. Agent: I would run it later.",
    signal,
  );
  assert.match(result, /replay/i);
  assert.match(result, /count|number|measure/i);
});
