import { randomUUID } from "node:crypto";
import { isRunning, type RunEvent, type RunOptions, type StoredRun } from "../shared/run.ts";
import { defaultRetryMessage, retryLimit, routes, type Workflow } from "../shared/workflow.ts";
import { belongsToPrompt, evidence, initialObjective, scrub, type Turn } from "./evidence.ts";
import type { Judge } from "./openai.ts";
import type { Store } from "./store.ts";

export interface AgentPort {
  snapshot(): Promise<{ turnId: string | null; blocked: boolean; title?: string }>;
  latestTurn(): Promise<Turn | null>;
  send(text: string, messageId: string): Promise<void>;
}

type EventDetails = Omit<RunEvent, "id" | "time" | "text">;

export class Runner {
  private readonly shutdown = new AbortController();
  private readonly underway = new Map<string, AbortController>();
  private readonly store: Store;
  private readonly judge: Judge;

  constructor(store: Store, judge: Judge) {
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
    validate(workflow, stepId);
    const snapshot = await agent.snapshot();
    if (snapshot.blocked || (snapshot.turnId && !options.silent)) {
      throw new Error("The agent is busy or needs attention. Use silent start for an active turn.");
    }
    const previous = this.get(options.agentId);
    if (previous && isRunning(previous.status)) throw new Error("This agent already has a workflow running.");
    const run: StoredRun = {
      id: randomUUID(), workflowId: workflow.id, title: workflow.title, agentId: options.agentId, agentTitle: snapshot.title,
      stepId, status: "judging", retries: {}, events: [], workflow,
      objective: scrub(options.objective), includeToolOutput: options.includeToolOutput,
      turnId: null, messageId: null, nextStep: null, transitions: 0, lastJudgedTurn: null,
    };
    if (previous) this.store.archive(previous);
    this.save(run, "Started workflow.", { turnId: snapshot.turnId ?? undefined });
    await this.advance(run, stepId, agent, undefined, options.silent, snapshot.turnId);
    return this.get(run.agentId) ?? run;
  }

  turnStarted(agentId: string, turnId: string | null) {
    if (!turnId || this.shutdown.signal.aborted) return;
    const run = this.get(agentId);
    if (!run || !isRunning(run.status) || turnId === run.lastJudgedTurn) return;
    if (run.status === "judging" || (run.turnId && run.turnId !== turnId)) {
      this.finish(run, "paused", "A newer agent turn started. Workflow paused.", { turnId });
    } else if (!run.messageId && !run.turnId) {
      run.turnId = turnId;
      this.save(run, "Agent turn started.");
    }
  }

  async turnEnded(agentId: string, turnId: string | null, outcome: "completed" | "failed" | "canceled", agent: AgentPort) {
    const run = this.get(agentId);
    if (!run || run.status !== "waiting" || (turnId && run.lastJudgedTurn === turnId)
        || this.shutdown.signal.aborted) return;
    if (run.turnId && turnId && run.turnId !== turnId) return;
    if (!turnId || outcome !== "completed") {
      this.finish(run, "paused", outcome === "completed" ? "Paseo did not report the completed turn ID." : `Agent turn ${outcome}. Workflow paused.`,
        { turnId: turnId ?? undefined });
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
        this.finish(run, "paused", "The completed turn could not be matched to this workflow.", { turnId });
        return;
      }
      if (!run.objective) run.objective = initialObjective(turn);
      this.save(run, "Agent turn completed.", { turnId, nextStepId: run.nextStep ?? undefined });
      run.turnId = null;
      run.messageId = null;
      await this.advance(run, run.nextStep, agent, turn);
    } catch {
      if (this.current(run)) this.finish(run, "error", "Could not read the completed agent turn.", { turnId });
    }
  }

  agentUnavailable(agentId: string) {
    const run = this.get(agentId);
    if (run && isRunning(run.status)) this.finish(run, "paused", "The agent closed or was archived.");
  }

  private async advance(run: StoredRun, target: string | null, agent: AgentPort, turn?: Turn, silent = false, observed?: string | null) {
    let review = "";
    const controller = new AbortController();
    const { signal } = controller;
    this.underway.set(run.id, controller);
    try {
      while (target && this.current(run)) {
        if (++run.transitions > 200) {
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
          case "agent": {
            const observe = silent || step.mode === "observe" || !step.input.trim();
            if (!run.objective && !observe) run.objective = scrub(step.input);
            if (observe) {
              const snapshot = observed === undefined ? await agent.snapshot() : { turnId: observed };
              if (this.current(run)) this.wait(run, step.next, snapshot.turnId, null);
            } else {
              await this.send(run, agent, step.next, step.input, turn);
            }
            return;
          }
          case "decision": {
            if (!turn) {
              const snapshot = observed === undefined ? await agent.snapshot() : { turnId: observed };
              if (this.current(run)) this.wait(run, step.id, snapshot.turnId, null);
              return;
            }
            this.save(run, `Judging ${step.title || "the turn"} with Luna.`, { turnId: turn.id });
            const result = await this.judge.decide(step, evidence(run.objective, turn, run.includeToolOutput), signal);
            if (!await this.stillOwnsTurn(run, agent, turn)) return;
            const outcome = step.outcomes.find(({ id }) => id === result.outcomeId);
            if (!outcome) throw new Error("Luna returned an unknown outcome.");
            review = `${step.prompt}\nSelected outcome: ${outcome.label}${outcome.description ? ` — ${outcome.description}` : ""}`;
            this.save(run, `${step.title || "Decision"} → ${outcome.label}${result.confidence === undefined ? "" : ` (${Math.round(result.confidence * 100)}%)`}`, {
              turnId: turn.id, outcome: { id: outcome.id, label: outcome.label, confidence: result.confidence },
              nextStepId: outcome.target ?? undefined,
            });
            target = outcome.target;
            break;
          }
          case "retry": {
            const limit = retryLimit(run.workflow, step);
            const used = Object.hasOwn(run.retries, step.id) ? run.retries[step.id] : 0;
            if (used >= limit) {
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
            let message = step.message.trim() || defaultRetryMessage;
            if (step.corrections && turn) {
              try {
                message = await this.judge.corrections(message, review, evidence(run.objective, turn, run.includeToolOutput), signal);
              } catch {
                if (this.current(run)) this.save(run, "Could not generate corrections. Using the retry instructions.");
              }
            }
            if (!this.current(run)) return;
            if (destination?.kind === "agent") run.stepId = destination.id;
            await this.send(run, agent, afterTurn, message, turn, () => {
              run.retries[step.id] = used + 1;
              this.save(run, `Retry ${used + 1} of ${limit} for ${step.title || "this step"}.`, {
                stepId: step.id, turnId: turn?.id, nextStepId: step.next ?? undefined,
              });
            });
            return;
          }
        }
      }
      if (this.current(run)) this.finish(run, "paused", "Reached an unconnected route.");
    } catch (error) {
      if (this.current(run)) this.finish(run, "error", error instanceof Error ? scrub(error.message) : "Workflow execution failed.",
        { turnId: turn?.id });
    } finally {
      if (this.underway.get(run.id) === controller) this.underway.delete(run.id);
    }
  }

  private async send(run: StoredRun, agent: AgentPort, next: string | null, text: string, turn?: Turn, recordRetry?: () => void) {
    if (!await this.stillOwnsTurn(run, agent, turn)) return;
    const messageId = randomUUID();
    recordRetry?.();
    this.wait(run, next, null, messageId);
    try {
      await agent.send(text, messageId);
    } catch {
      const live = this.get(run.agentId);
      if (live?.id === run.id && live.status === "waiting" && live.messageId === messageId) {
        this.finish(live, "error", "Paseo could not confirm delivery of the agent prompt.");
      }
    }
  }

  private async stillOwnsTurn(run: StoredRun, agent: AgentPort, turn?: Turn) {
    if (!this.current(run)) return false;
    const snapshot = await agent.snapshot();
    const latest = turn ? await agent.latestTurn() : undefined;
    if (!this.current(run)) return false;
    if (snapshot.blocked || (snapshot.turnId && snapshot.turnId !== turn?.id) || (turn && latest?.id !== turn.id)) {
      this.finish(run, "paused", "The agent started another turn or needs attention.");
      return false;
    }
    return true;
  }

  private wait(run: StoredRun, next: string | null, turnId: string | null, messageId: string | null) {
    run.status = "waiting";
    run.turnId = turnId;
    run.messageId = messageId;
    run.nextStep = next;
    this.save(run, messageId ? "Sent instructions. Waiting for the agent turn." : "Observing the agent without sending instructions.");
  }

  private current(run: StoredRun) {
    if (this.shutdown.signal.aborted) return false;
    const saved = this.get(run.agentId);
    return saved?.id === run.id && saved.status === "judging" && saved.lastJudgedTurn === run.lastJudgedTurn;
  }

  private finish(run: StoredRun, status: StoredRun["status"], message: string, details?: EventDetails) {
    run.status = status;
    this.save(run, message, details);
    this.underway.get(run.id)?.abort();
  }

  private save(run: StoredRun, message?: string, details?: EventDetails) {
    if (message) run.events.push({
      id: randomUUID(), time: new Date().toISOString(), text: message.slice(0, 350),
      stepId: run.stepId, turnId: run.turnId ?? undefined, messageId: run.messageId ?? undefined,
      ...details,
    });
    this.store.put(run);
  }
}

function validate(workflow: Workflow, root: string) {
  const pending = [root];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const step = workflow.steps.find((entry) => entry.id === id);
    if (!step) throw new Error("Choose an existing step to start from.");
    if (step.kind === "decision") {
      const labels = step.outcomes.map(({ label }) => label.trim());
      if (!step.prompt.trim()) throw new Error(`Add a judge prompt to "${step.title}".`);
      if (labels.length < 2 || labels.some((label) => !label) || new Set(labels.map((label) => label.toLowerCase())).size !== labels.length) {
        throw new Error(`"${step.title}" needs at least two distinct outcome names.`);
      }
    }
    for (const route of routes(step)) {
      if (!route.target) throw new Error(`Connect ${route.label ? `"${route.label}" in ` : ""}"${step.title}".`);
      pending.push(route.target);
    }
  }
}
