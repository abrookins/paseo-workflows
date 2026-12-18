import { randomUUID } from "node:crypto";
import { canRetryDecision, isRunning, providerNames, type ApprovalReceipt, type checkpointReplySchema, type retryDecisionSchema, type DelegatedTask, type RunEvent, type RunOptions, type StoredRun } from "../shared/run.ts";
import { preflight, renderText } from "../shared/authoring.ts";
import { inputText } from "../shared/inputs.ts";
import { defaultConcurrency, defaultRetryMessage, delegateKey, delegateStepId, loopBody, maxLoopItems, retryLimit, waitsForTurnOnEntry, type ForeachStep, type InputValue, type Step, type Workflow } from "../shared/workflow.ts";
import { belongsToPrompt, evidence, historyInputValue, historyRedactor, historyValues, initialObjective, scrub, type Turn } from "./evidence.ts";
import { evaluateVote, openCheckpoint } from "./approval-policy.ts";
import { validateCheckpointInputs, validateInputs, validateStepSchemas } from "./inputs.ts";
import { readOutputs, withOutputs } from "./outputs.ts";
import type { Judge } from "./openai.ts";
import type { Store } from "./store.ts";
import type { z } from "zod";

export interface AgentPort {
  snapshot(): Promise<{ turnId: string | null; blocked: boolean; title?: string }>;
  latestTurn(): Promise<Turn | null>;
  send(text: string, messageId: string): Promise<void>;
  launchDelegate?(request: { agentId: string; messageId: string; title: string; text: string; signal: AbortSignal }): Promise<void>;
  stopDelegate?(agentId: string): Promise<unknown>;
}

type EventDetails = Omit<RunEvent, "id" | "time" | "text">;
type PromptRecord = Pick<RunEvent, "bindings"> & { prompt: string };
type RunStore = Pick<Store, "get" | "put" | "archive">;
// A run that keeps restarting loops without waiting for an agent would otherwise never reach the transition limit.
const maxLoopIterations = 500;

export class Runner {
  onSaved?: (run: StoredRun) => void;
  private readonly shutdown = new AbortController();
  private readonly underway = new Map<string, AbortController>();
  private readonly store: RunStore;
  private readonly judge: Judge;

  constructor(store: RunStore, judge: Judge) {
    this.store = store;
    this.judge = judge;
  }

  close() {
    this.shutdown.abort();
    this.underway.forEach((controller) => controller.abort());
  }

  get(agentId: string) { return this.store.get(agentId); }

  stop(agentId: string, id: string) {
    const run = this.get(agentId);
    if (run?.id !== id) throw new Error("That workflow run is no longer current.");
    if (isRunning(run.status)) this.finish(run, "stopped", "Stopped by request.");
    return run;
  }

  async start(workflow: Workflow, options: RunOptions, agent: AgentPort) {
    const stepId = options.stepId ?? workflow.steps.find(({ kind }) => kind === "start")?.id;
    if (!stepId) throw new Error("Choose a step to start from.");
    const invalid = preflight(workflow, stepId).find(({ severity }) => severity === "error");
    if (invalid) throw new Error(invalid.message);
    const inputs = validateInputs(workflow, options.inputs);
    validateStepSchemas(workflow);
    const snapshot = await agent.snapshot();
    const entry = workflow.steps.find(({ id }) => id === stepId);
    if (snapshot.blocked || (snapshot.turnId && !options.silent && !waitsForTurnOnEntry(workflow, entry))) {
      throw new Error("The agent is busy or needs attention. Use silent start for an active turn.");
    }
    const previous = this.get(options.agentId);
    if (previous && isRunning(previous.status)) throw new Error("This agent already has a workflow running.");
    const run: StoredRun = {
      id: randomUUID(), workflowId: workflow.id, title: workflow.title, agentId: options.agentId, agentTitle: snapshot.title,
      stepId, status: "judging", retries: {}, events: [], workflow,
      objective: scrub(options.objective), includeToolOutput: options.includeToolOutput,
      turnId: null, messageId: null, nextStep: null, transitions: 0, lastJudgedTurn: null, inputs, results: {}, approvalReceipts: {}, delegates: {},
      loops: {}, loopIterations: 0,
    };
    if (previous) this.store.archive(previous);
    this.save(run, "Started workflow.", { turnId: snapshot.turnId ?? undefined });
    if (previous) await this.stopDelegates(previous, agent);
    await this.advance(run, stepId, agent, undefined, options.silent, snapshot.turnId);
    return this.get(run.agentId) ?? run;
  }

  async answerCheckpoint(reply: z.output<typeof checkpointReplySchema>, agent: AgentPort, source: ApprovalReceipt["source"], approver?: string) {
    const { agentId, runId, checkpointId, choice, response } = reply;
    const pending = () => {
      const run = this.get(agentId);
      if (run?.id !== runId || run.status !== "awaiting-input" || run.checkpoint?.id !== checkpointId) {
        throw new Error("This checkpoint is no longer waiting for an answer.");
      }
      return run;
    };
    pending();
    const snapshot = await agent.snapshot();
    if (snapshot.blocked || snapshot.turnId) throw new Error("Wait for the agent to become idle before answering.");
    if (this.shutdown.signal.aborted) throw new Error("The workflow runner is shutting down.");
    const run = pending();
    const step = run.workflow.steps.find(({ id }) => id === run.stepId);
    if (step?.kind !== "checkpoint") throw new Error("The checkpoint step is unavailable.");
    const checkpoint = run.checkpoint!;
    const vote = evaluateVote(step, checkpoint, { source, approver, choice });
    if (vote.status === "duplicate") return run;
    const receipt: ApprovalReceipt = {
      source, approver, approvedBy: vote.approvedBy, runId, stepId: step.id, checkpointId, choice, scope: checkpoint.message, response,
    };
    const redact = redactForRun(run);
    const event = { checkpoint: {
      choice, response: redact(response), receipt: { ...receipt, scope: redact(receipt.scope), response: redact(response) },
    } };
    const verb = choice === "approved" ? "approved" : "declined";
    const message = source === "paseo-client" || source === "simulation"
      ? `User ${verb} the checkpoint.`
      : `${approver} ${verb} the checkpoint in ${providerNames[source]}.`;
    if (vote.status === "pending") {
      checkpoint.approval = { required: vote.required, approved: vote.approvedBy };
      await this.save(run, `${message} ${vote.approvedBy.length} of ${vote.required.length} approved.`, event);
      return run;
    }

    run.results[step.id] = { ...validateCheckpointInputs(step, reply.inputs), choice, response };
    run.approvalReceipts[step.id] = receipt;
    run.checkpoint = null;
    run.status = "judging";
    this.save(run, message, {
      ...event, nextStepId: step[choice] ?? undefined, outputs: historyValues(run.results[step.id], redact),
    });
    await this.advance(run, step[choice], agent);
    return this.get(agentId) ?? run;
  }

  async retryDecision({ agentId, runId, stepId, turnId }: z.output<typeof retryDecisionSchema>, agent: AgentPort) {
    const pending = () => {
      const run = this.get(agentId);
      if (run?.id !== runId || run.stepId !== stepId || run.pendingDecision?.turnId !== turnId || !canRetryDecision(run)) {
        throw new Error("This decision is no longer available to retry.");
      }
      return run;
    };
    pending();
    const [snapshot, turn] = await Promise.all([agent.snapshot(), agent.latestTurn()]);
    if (snapshot.blocked || snapshot.turnId || !turn || turn.id !== turnId) {
      throw new Error("Retry requires an idle agent with the original completed turn still current.");
    }
    if (this.shutdown.signal.aborted) throw new Error("The workflow runner is shutting down.");
    const run = pending();
    run.status = "judging";
    this.save(run, "Retrying the saved decision.", { turnId: turn.id });
    await this.advance(run, stepId, agent, turn);
    return this.get(agentId) ?? run;
  }

  turnStarted(agentId: string, turnId: string | null) {
    if (!turnId || this.shutdown.signal.aborted) return;
    const run = this.get(agentId);
    if (!run || (run.status !== "waiting" && run.status !== "judging") || turnId === run.lastJudgedTurn) return;
    if (run.status === "judging" || this.awaitingDelegates(run) || (run.turnId && run.turnId !== turnId)) {
      this.finish(run, "paused", "A newer agent turn started. Workflow paused.", { turnId });
    } else if (!run.messageId && !run.turnId) {
      run.turnId = turnId;
      this.save(run, "Agent turn started.");
    }
  }

  async turnEnded(agentId: string, turnId: string | null, outcome: "completed" | "failed" | "canceled", agent: AgentPort) {
    const run = this.get(agentId);
    if (!run || run.status !== "waiting" || (turnId && run.lastJudgedTurn === turnId)
        || this.awaitingDelegates(run) || this.shutdown.signal.aborted) return;
    if (run.turnId && turnId && run.turnId !== turnId) return;
    const interruption = outcome === "completed" ? undefined : `Agent turn ${outcome}. Workflow paused.`;
    if (!turnId) {
      this.finish(run, "paused", interruption ?? "Paseo did not report the completed turn ID.");
      return;
    }
    // Claim the event durably before any asynchronous read or model call.
    run.status = "judging";
    run.lastJudgedTurn = turnId;
    this.save(run);
    try {
      const turn = await agent.latestTurn();
      if (!this.current(run)) return;
      if (turn?.id !== turnId || (run.messageId && !belongsToPrompt(turn, run.messageId))) {
        this.finish(run, "paused", interruption ?? "The completed turn could not be matched to this workflow.", { turnId });
        return;
      }
      const step = run.workflow.steps.find(({ id }) => id === run.stepId);
      const final = turn.items.findLast((item) => item.type === "assistant_message");
      const transcript = () => {
        const redact = redactForRun(run);
        return {
          answer: final?.type === "assistant_message" ? redact(final.text).slice(-12000) : undefined,
          prompt: !run.messageId ? initialObjective(turn, redact) || undefined : undefined,
        };
      };
      if (interruption) {
        this.finish(run, "paused", interruption, { turnId, ...transcript() });
        return;
      }
      let outputs: RunEvent["outputs"];
      if (step?.kind === "agent" && (step.outputSchema || step.outputs?.length)) {
        const result = readOutputs(final?.type === "assistant_message" ? final.text : undefined, step);
        if ("error" in result) {
          const details = { turnId, ...transcript() };
          const failure = `"${step.title}" did not return the declared JSON results.`;
          if (!step.outputSchema) {
            this.finish(run, "paused", failure, details);
            return;
          }
          const redact = redactForRun(run);
          const reason = redact(result.error);
          const limit = run.workflow.defaultRetries;
          const used = run.retries[step.id] ?? 0;
          this.save(run, `${failure} ${reason}`, details);
          if (used >= limit) {
            this.finish(run, "exhausted", `Reached the output retry limit for "${step.title}" (${limit}).`, { turnId });
            return;
          }
          const correction = `Correct the last response while preserving the completed work. Output validation failed: ${reason}`;
          await this.send(run, agent, run.nextStep, withOutputs(correction, step), {
            prompt: withOutputs(correction, step, redact),
          }, turn, (messageId) => {
            run.retries[step.id] = used + 1;
            this.save(run, `Output retry ${used + 1} of ${limit} for "${step.title}".`, { turnId, messageId });
          });
          return;
        }
        run.results[step.id] = result.values;
        outputs = historyValues(run.results[step.id], redactForRun(run));
      }
      if (!run.objective) run.objective = initialObjective(turn, redactForRun(run));
      this.save(run, "Agent turn completed.", { turnId, nextStepId: run.nextStep ?? undefined, ...transcript(), outputs });
      run.turnId = null;
      run.messageId = null;
      await this.advance(run, run.nextStep, agent, turn);
    } catch {
      if (this.current(run)) this.finish(run, interruption ? "paused" : "error", interruption ?? "Could not read the completed agent turn.", { turnId });
    }
  }

  agentUnavailable(agentId: string, archived = false) {
    const run = this.get(agentId);
    if (run && isRunning(run.status) && (archived || run.status !== "awaiting-input")) {
      this.finish(run, "paused", "The agent closed or was archived.", undefined, !archived);
    }
  }

  async stopDelegates(run: StoredRun, agent: AgentPort) {
    await Promise.allSettled(Object.values(run.delegates)
      .filter((task) => task.status === "running")
      .map((task) => agent.stopDelegate?.(task.agentId)));
  }

  async delegateEnded(ownerId: string, childId: string, turnId: string | null, outcome: "completed" | "failed" | "canceled",
    child: AgentPort, owner: AgentPort) {
    const initial = this.get(ownerId);
    const match = initial && Object.entries(initial.delegates).find(([, task]) => task.agentId === childId && task.status === "running");
    if (!initial || !match || this.shutdown.signal.aborted) return;
    const [key, task] = match;
    const stepId = delegateStepId(key);
    const step = initial.workflow.steps.find((candidate) => candidate.id === stepId);
    if (step?.kind !== "delegate") return;

    const turn = outcome === "completed" && turnId ? await child.latestTurn().catch(() => null) : null;
    const answer = turn?.items.findLast((item) => item.type === "assistant_message");
    const matched = turn !== null && turn.id === turnId && belongsToPrompt(turn, task.messageId);
    const result = matched ? readOutputs(answer?.text, step) : undefined;
    const outputs = result && "values" in result ? result.values : undefined;
    const run = this.get(ownerId);
    const current = run?.delegates[key];
    if (!run || run.id !== initial.id || current?.agentId !== childId || current.status !== "running" || this.shutdown.signal.aborted) return;
    const status = outputs ? "completed" : "failed";
    const redact = historyRedactor([run.inputs, ...Object.values(run.results), outputs ?? {}]);
    const validationError = step.outputSchema && result && "error" in result ? redact(result.error) : undefined;
    const reason = outcome !== "completed" ? `Child turn ${outcome}.`
      : !matched ? "Could not match the child turn to this task." : validationError ?? "The child did not return the declared results.";
    this.save(run, outputs ? `Delegate "${step.title}" completed.` : `Delegate "${step.title}" failed. ${reason}`, {
      stepId, turnId: turnId ?? undefined, messageId: task.messageId, delegateAgentId: childId, delegateAttempt: task.attempt,
      outputs: outputs ? historyValues(outputs, redact) : undefined,
      answer: matched && answer ? redact(answer.text).slice(-12000) : undefined,
    }, [key, { ...task, status, outputs, validationError }]);
    if (run.status !== "waiting" || !this.awaitingDelegates(run)?.includes(stepId)) return;
    run.status = "judging";
    this.save(run);
    const lastTurn = run.lastJudgedTurn ? await owner.latestTurn().catch(() => null) : null;
    if (!this.current(run)) return;
    if (run.lastJudgedTurn && lastTurn?.id !== run.lastJudgedTurn) {
      this.finish(run, "paused", "The coordinating turn changed while waiting for delegates.");
      return;
    }
    await this.advance(run, run.stepId, owner, lastTurn ?? undefined);
  }

  private awaitingDelegates(run: StoredRun) {
    const step = run.workflow.steps.find(({ id }) => id === run.stepId);
    if (step?.kind === "await") return step.delegates;
    return step?.kind === "foreach" && step.parallel && step.each ? [step.each] : undefined;
  }

  private async launchDelegate(run: StoredRun, step: Extract<Step, { kind: "delegate" }>, agent: AgentPort, attempt: number, signal: AbortSignal,
    validationError?: string, key = step.id) {
    if (!agent.launchDelegate) throw new Error("This Paseo host cannot launch delegated tasks.");
    const rendered = renderPrompt(run, step.input);
    const task: DelegatedTask = { agentId: randomUUID(), messageId: randomUUID(), attempt, status: "running" };
    const details = { stepId: step.id, delegateAgentId: task.agentId, delegateAttempt: attempt, messageId: task.messageId };
    const correction = validationError ? `\n\nThe previous attempt failed output validation: ${validationError}` : "";
    this.save(run, `Started delegate "${step.title}" (attempt ${attempt}).`, {
      ...rendered.record, prompt: withOutputs(rendered.record.prompt + correction, step, redactForRun(run)), ...details,
    }, [key, task]);
    try {
      await agent.launchDelegate({
        agentId: task.agentId, messageId: task.messageId, title: step.title,
        text: withOutputs(rendered.text + correction, step), signal,
      });
    } catch (error) {
      const live = this.get(run.agentId);
      if (live?.id === run.id && live.delegates[key]?.status === "running") {
        const reason = error instanceof Error ? redactForRun(live)(error.message) : "Agent launch failed.";
        this.save(live, `Could not start delegate "${step.title}". ${reason}`, details, [key, { ...task, status: "failed" }]);
      }
    }
    if (!this.current(run)) await agent.stopDelegate?.(task.agentId).catch(() => undefined);
  }

  /** Gives the next item a clean slate, so one item's approval, results or retries never carry over to another. */
  private async resetLoopBody(run: StoredRun, loop: ForeachStep, agent: AgentPort) {
    const { body } = loopBody(run.workflow, loop);
    const running = Object.entries(this.get(run.agentId)?.delegates ?? {})
      .filter(([key, task]) => body.has(delegateStepId(key)) && task.status === "running");
    await Promise.allSettled(running.map(([, task]) => agent.stopDelegate?.(task.agentId)));
    if (!this.current(run)) return;
    this.save(run);
    for (const id of body) {
      for (const state of [run.results, run.approvalReceipts, run.retries, run.loops]) delete state[id];
    }
    for (const key of Object.keys(run.delegates)) if (body.has(delegateStepId(key))) delete run.delegates[key];
    this.store.put(run);
  }

  /** Starts one child agent per item, a few at a time. Returns true once every item has completed or run out of retries. */
  private async runParallel(run: StoredRun, loop: ForeachStep, agent: AgentPort, signal: AbortSignal, turn?: Turn) {
    const delegate = run.workflow.steps.find(({ id }) => id === loop.each);
    if (delegate?.kind !== "delegate") throw new Error(`"${loop.title}" needs a Delegate step to run in parallel.`);
    const limit = loop.concurrency ?? defaultConcurrency;
    let state = Object.hasOwn(run.loops, loop.id) ? run.loops[loop.id] : undefined;
    if (state) {
      // Each return here follows a child agent finishing, so it cannot spin without progress.
      run.transitions = 0;
    } else {
      const items = loopItems(run, loop);
      if ((run.loopIterations += items.length) > maxLoopIterations) {
        this.finish(run, "exhausted", `Reached the workflow loop limit (${maxLoopIterations} items).`);
        return false;
      }
      await this.resetLoopBody(run, loop, agent);
      if (!this.current(run)) return false;
      state = run.loops[loop.id] = { items, index: 0 };
      this.save(run, items.length ? `Running ${items.length} items, up to ${limit} at a time.` : "The list is empty. Skipping its steps.");
    }
    const { items } = state;
    const tasks = () => this.get(run.agentId)?.delegates ?? {};
    const taskFor = (index: number) => {
      const key = delegateKey(delegate.id, index);
      const saved = tasks();
      return Object.hasOwn(saved, key) ? saved[key] : undefined;
    };
    const unsettled = (task?: DelegatedTask) => !task || task.status === "running"
      || task.status === "failed" && task.attempt <= (delegate.maxRetries ?? 0);
    const runningCount = () => items.filter((_, index) => taskFor(index)?.status === "running").length;
    while (items.some((_, index) => unsettled(taskFor(index)))) {
      for (let index = 0; index < items.length && runningCount() < limit; index++) {
        const task = taskFor(index);
        if (task?.status === "running" || !unsettled(task)) continue;
        if (!await this.stillOwnsTurn(run, agent, turn)) return false;
        run.results[loop.id] = { item: items[index], index: index + 1, total: items.length };
        await this.launchDelegate(run, delegate, agent, (task?.attempt ?? 0) + 1, signal, task?.validationError,
          delegateKey(delegate.id, index));
        if (!this.current(run)) return false;
      }
      const running = runningCount();
      if (running) {
        const left = items.filter((_, index) => unsettled(taskFor(index))).length;
        run.status = "waiting";
        this.save(run, `Waiting for ${left} of ${items.length} items, ${running} running.`);
        return false;
      }
    }
    const results = items.map((value, index) => {
      const task = taskFor(index);
      return task?.status === "completed" ? { ...task.outputs, value, status: "completed" } : { value, status: "failed" };
    });
    const completed = results.filter(({ status }) => status === "completed").length;
    delete run.loops[loop.id];
    run.results[loop.id] = { total: items.length, completed, failed: items.length - completed, results };
    if (items.length) this.save(run, `Finished all ${items.length} items: ${completed} completed, ${items.length - completed} failed.`, {
      nextStepId: loop.next ?? undefined, outputs: historyValues(run.results[loop.id], redactForRun(run)),
    });
    return true;
  }

  private async advance(run: StoredRun, target: string | null, agent: AgentPort, turn?: Turn, silent = false, observed?: string | null) {
    let review = "";
    const controller = new AbortController();
    const { signal } = controller;
    this.underway.set(run.id, controller);
    try {
      while (target && !signal.aborted && this.current(run)) {
        if (run.pendingDecision?.stepId !== target && ++run.transitions > 200) {
          this.finish(run, "exhausted", "Reached the workflow transition limit (200).");
          return;
        }
        const step = run.workflow.steps.find(({ id }) => id === target);
        if (!step) throw new Error("Workflow route points to a missing step.");
        run.stepId = step.id;
        this.save(run, "Entered step.", {
          turnId: turn?.id ?? observed ?? undefined,
          nextStepId: step.kind === "start" ? step.next ?? undefined : undefined,
        });
        switch (step.kind) {
          case "start":
            target = step.next;
            break;
          case "end":
            this.finish(run, "completed", "Workflow complete.");
            return;
          case "checkpoint": {
            const rendered = renderPrompt(run, step.message);
            run.checkpoint = openCheckpoint(step, rendered.text);
            run.status = "awaiting-input";
            this.save(run, step.requireEveryone ? "Waiting for everyone to approve." : "Waiting for your decision.", rendered.record);
            return;
          }
          case "foreach": {
            if (step.parallel) {
              if (!await this.runParallel(run, step, agent, signal, turn)) return;
              target = step.next;
              break;
            }
            const loop = Object.hasOwn(run.loops, step.id) ? run.loops[step.id] : undefined;
            const items = loop?.items ?? loopItems(run, step);
            const index = loop ? loop.index + 1 : 0;
            if (index >= items.length) {
              delete run.loops[step.id];
              this.save(run, items.length ? `Finished all ${items.length} items.` : "The list is empty. Skipping its steps.",
                { nextStepId: step.next ?? undefined });
              target = step.next;
              break;
            }
            if (++run.loopIterations > maxLoopIterations) {
              this.finish(run, "exhausted", `Reached the workflow loop limit (${maxLoopIterations} items).`);
              return;
            }
            await this.resetLoopBody(run, step, agent);
            if (!this.current(run)) return;
            run.loops[step.id] = { items, index };
            run.results[step.id] = { item: items[index], index: index + 1, total: items.length };
            run.transitions = 0;
            this.save(run, `Item ${index + 1} of ${items.length}.`, {
              nextStepId: step.each ?? undefined, outputs: historyValues(run.results[step.id], redactForRun(run)),
            });
            target = step.each;
            break;
          }
          case "delegate":
            if (!Object.hasOwn(run.delegates, step.id)) {
              if (!silent && !await this.stillOwnsTurn(run, agent, turn)) return;
              await this.launchDelegate(run, step, agent, 1, signal);
            }
            target = step.next;
            break;
          case "await": {
            for (const id of step.delegates) {
              const delegate = run.workflow.steps.find((candidate) => candidate.id === id);
              let task = this.get(run.agentId)?.delegates[id];
              if (delegate?.kind !== "delegate" || !task) throw new Error(`Delegate ${id} was not started.`);
              while (task?.status === "failed" && task.attempt <= (delegate.maxRetries ?? 0)) {
                if (!await this.stillOwnsTurn(run, agent, turn)) return;
                await this.launchDelegate(run, delegate, agent, task.attempt + 1, signal, task.validationError);
                if (!this.current(run)) return;
                task = this.get(run.agentId)?.delegates[id];
              }
            }
            const tasks = this.get(run.agentId)!.delegates;
            if (step.delegates.some((id) => tasks[id].status === "running")) {
              run.status = "waiting";
              this.save(run, "Waiting for delegated results.");
              return;
            }
            const failed = step.delegates.filter((id) => tasks[id].status !== "completed");
            if (failed.length) {
              const names = run.workflow.steps.filter(({ id }) => failed.includes(id)).map(({ title }) => title);
              this.finish(run, "paused", `Delegated work failed: ${names.join(", ")}. See the task events.`);
              return;
            }
            for (const id of step.delegates) run.results[id] = tasks[id].outputs!;
            this.save(run, "Collected delegated results.");
            target = step.next;
            break;
          }
          case "agent": {
            const observe = silent || waitsForTurnOnEntry(run.workflow, step);
            if (observe) {
              const snapshot = observed === undefined ? await agent.snapshot() : { turnId: observed };
              if (this.current(run)) this.wait(run, step.next, snapshot.turnId, null);
            } else {
              const input = renderPrompt(run, step.input);
              if (!run.objective) run.objective = input.record.prompt;
              await this.send(run, agent, step.next, withOutputs(input.text, step), {
                ...input.record, prompt: withOutputs(input.record.prompt, step, redactForRun(run)),
              }, turn);
            }
            return;
          }
          case "decision": {
            if (!turn) {
              const snapshot = observed === undefined ? await agent.snapshot() : { turnId: observed };
              if (this.current(run)) this.wait(run, step.id, snapshot.turnId, null);
              return;
            }
            const rendered = renderPrompt(run, step.prompt);
            const pending = run.pendingDecision ?? {
              stepId: step.id, turnId: turn.id, decision: { prompt: rendered.record.prompt, outcomes: step.outcomes },
              evidence: evidence(run.objective, turn, run.includeToolOutput, redactForRun(run)),
            };
            run.pendingDecision = pending;
            this.save(run, `Judging ${step.title || "the turn"} with Luna.`, { turnId: turn.id, ...rendered.record });
            let result;
            try {
              result = await this.judge.decide(pending.decision, pending.evidence, signal);
            } catch (error) {
              if (!signal.aborted && this.current(run)) this.finish(run, "error", error instanceof Error ? scrub(error.message) : "The decision failed.",
                { turnId: turn.id }, true);
              return;
            }
            if (!await this.stillOwnsTurn(run, agent, turn, signal)) return;
            const outcome = step.outcomes.find(({ id }) => id === result.outcomeId);
            if (!outcome) throw new Error("Luna returned an unknown outcome.");
            run.pendingDecision = undefined;
            review = `${pending.decision.prompt}\nSelected outcome: ${outcome.label}${outcome.description ? ` — ${outcome.description}` : ""}`;
            this.save(run, `${step.title || "Decision"} → ${outcome.label}${result.confidence === undefined ? "" : ` (${Math.round(result.confidence * 100)}%)`}`, {
              turnId: turn.id, outcome: { id: outcome.id, label: outcome.label, confidence: result.confidence },
              nextStepId: outcome.target ?? undefined,
              judgment: { decision: pending.decision, evidence: pending.evidence }, bindings: rendered.record.bindings,
            });
            target = outcome.target;
            break;
          }
          case "retry": {
            const limit = retryLimit(run.workflow, step);
            const used = Object.hasOwn(run.retries, step.id) ? run.retries[step.id] : 0;
            if (used >= limit) {
              if (step.exhausted) {
                this.save(run, `Reached the retry limit (${limit}). Following the exhaustion route.`, { nextStepId: step.exhausted });
                target = step.exhausted;
                break;
              }
              this.finish(run, "exhausted", `Reached the retry limit for ${step.title || "Retry"} (${limit}).`);
              return;
            }
            const destination = run.workflow.steps.find(({ id }) => id === step.next);
            const afterTurn = destination?.kind === "agent" ? destination.next : step.next;
            if (silent && !turn) {
              if (destination?.kind === "agent") run.stepId = destination.id;
              this.wait(run, afterTurn, observed ?? null, null);
              return;
            }
            const rendered = renderPrompt(run, step.message.trim() || defaultRetryMessage);
            let message = rendered.text;
            let recordedMessage = rendered.record.prompt;
            if (step.corrections && turn) {
              try {
                const redact = redactForRun(run);
                message = await this.judge.corrections(recordedMessage, review, evidence(run.objective, turn, run.includeToolOutput, redact), signal);
                recordedMessage = redact(message);
              } catch {
                if (this.current(run)) this.save(run, "Could not generate corrections. Using the retry instructions.");
              }
            }
            if (!this.current(run)) return;
            if (destination?.kind === "agent") run.stepId = destination.id;
            const resultStep = destination?.kind === "agent" ? destination : undefined;
            await this.send(run, agent, afterTurn, withOutputs(message, resultStep), {
              ...rendered.record, prompt: withOutputs(recordedMessage, resultStep, redactForRun(run)),
            }, turn, (messageId) => {
              run.retries[step.id] = used + 1;
              this.save(run, `Retry ${used + 1} of ${limit} for ${step.title || "this step"}.`, {
                stepId: step.id, turnId: turn?.id, nextStepId: step.next ?? undefined, messageId,
              });
            });
            return;
          }
        }
      }
      if (!signal.aborted && this.current(run)) this.finish(run, "paused", "Reached an unconnected route.");
    } catch (error) {
      if (!signal.aborted && this.current(run)) this.finish(run, "error", error instanceof Error ? scrub(error.message) : "Workflow execution failed.",
        { turnId: turn?.id });
    } finally {
      if (this.underway.get(run.id) === controller) this.underway.delete(run.id);
    }
  }

  private async send(run: StoredRun, agent: AgentPort, next: string | null, text: string, record: PromptRecord,
    turn?: Turn, recordRetry?: (messageId: string) => void) {
    if (!await this.stillOwnsTurn(run, agent, turn)) return;
    const messageId = randomUUID();
    const stepTitle = run.workflow.steps.find(({ id }) => id === run.stepId)?.title.trim() || run.stepId;
    const heading = `${run.title} · ${stepTitle}\n\n`;
    recordRetry?.(messageId);
    this.wait(run, next, null, messageId, { ...record, prompt: redactForRun(run)(heading) + record.prompt });
    try {
      await agent.send(heading + text, messageId);
    } catch {
      const live = this.get(run.agentId);
      if (live?.id === run.id && live.status === "waiting" && live.messageId === messageId) {
        this.finish(live, "error", "Paseo could not confirm delivery of the agent prompt.");
      }
    }
  }

  private async stillOwnsTurn(run: StoredRun, agent: AgentPort, turn?: Turn, signal?: AbortSignal) {
    if (signal?.aborted || !this.current(run)) return false;
    const snapshot = await agent.snapshot();
    const latest = turn ? await agent.latestTurn() : undefined;
    if (signal?.aborted || !this.current(run)) return false;
    if (snapshot.blocked || (snapshot.turnId && snapshot.turnId !== turn?.id) || (turn && latest?.id !== turn.id)) {
      this.finish(run, "paused", "The agent started another turn or needs attention.");
      return false;
    }
    return true;
  }

  private wait(run: StoredRun, next: string | null, turnId: string | null, messageId: string | null, record?: PromptRecord) {
    run.status = "waiting";
    run.turnId = turnId;
    run.messageId = messageId;
    run.nextStep = next;
    this.save(run, messageId ? "Sent instructions. Waiting for the agent turn." : "Observing the agent without sending instructions.", record);
  }

  private current(run: StoredRun) {
    if (this.shutdown.signal.aborted) return false;
    const saved = this.get(run.agentId);
    return saved?.id === run.id && saved.status === "judging" && saved.lastJudgedTurn === run.lastJudgedTurn;
  }

  private finish(run: StoredRun, status: StoredRun["status"], message: string, details?: EventDetails, preserveDecision = false) {
    run.checkpoint = null;
    if (!preserveDecision) run.pendingDecision = undefined;
    run.status = status;
    this.save(run, message, details);
    this.underway.get(run.id)?.abort();
  }

  private save(run: StoredRun, message?: string, details?: EventDetails, task?: [string, DelegatedTask]) {
    const saved = task || Object.keys(run.delegates).length ? this.get(run.agentId) : null;
    if (saved?.id === run.id) {
      // A child can finish while the coordinator is waiting on the daemon or judge.
      run.events = saved.events;
      run.delegates = saved.delegates;
    }
    if (task) run.delegates[task[0]] = task[1];
    if (message) run.events.push({
      id: randomUUID(), time: new Date().toISOString(), text: message.slice(0, 350),
      stepId: run.stepId, turnId: run.turnId ?? undefined, messageId: run.messageId ?? undefined,
      ...details,
    });
    return this.afterSave(run, this.store.put(run));
  }

  /** Observe a committed snapshot without replacing the runner's storage interface. */
  private afterSave(run: StoredRun, write: void | Promise<void>) {
    if (!write) {
      this.onSaved?.(run);
      return;
    }
    const snapshot = structuredClone(run);
    void write.then(() => this.onSaved?.(snapshot)).catch((error) =>
      console.error("[workflows] Could not observe a saved transition.", error));
    return write;
  }
}

function renderPrompt(run: StoredRun, template: string) {
  const optionalFields = Object.keys(run.workflow.inputSchema?.properties ?? {});
  const inputs = { ...Object.fromEntries(optionalFields.map((name) => [name, ""])), ...run.inputs };
  const text = renderText(template, inputs, run.results, undefined, run.approvalReceipts);
  const bindings: Record<string, string> = {};
  const redact = redactForRun(run);
  const redacted = renderText(template, inputs, run.results, (name, value) => {
    bindings[name] = inputText(historyInputValue(name, value, redact));
    return bindings[name];
  }, run.approvalReceipts);
  return { text, record: { prompt: redact(redacted).slice(0, 50000), bindings: Object.keys(bindings).length ? bindings : undefined } };
}

function loopItems(run: StoredRun, step: ForeachStep): InputValue[] {
  const [kind, source, field] = step.items.split(".");
  const values = kind === "input" ? run.inputs : Object.hasOwn(run.results, source) ? run.results[source] : {};
  const key = kind === "input" ? source : field;
  const value = Object.hasOwn(values, key) ? values[key] : null;
  const items = typeof value === "string" ? value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean)
    : value === null ? [] : value;
  if (!Array.isArray(items)) throw new Error(`"${step.title}" needs a list, or text with one item per line.`);
  if (items.length > maxLoopItems) throw new Error(`"${step.title}" can repeat over at most ${maxLoopItems} items.`);
  return items;
}

function redactForRun(run: StoredRun) {
  return historyRedactor([run.inputs, ...Object.values(run.results)]);
}
