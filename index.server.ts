import { defineAgentTool, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getRun, getRunLog, listRunHistory, listWorkflows, saveWorkflow, startWorkflow, stopRun, verifyCredentials } from "./shared/contracts";
import { runOptionsSchema, runSummarySchema, type RunOptions } from "./shared/run";
import { credentialSettings, workflowSettings } from "./shared/settings";
import { exampleWorkflow, workflowSchema } from "./shared/workflow";
import { apiKey, openai, verifyOpenAIFile } from "./server/openai";
import { Runner, type AgentPort } from "./server/runner";
import { Store } from "./server/store";

type Paseo = PluginHandlerContext["paseo"];

function agentPort(paseo: Paseo, agentId: string): AgentPort {
  const agent = paseo.agents.ref(agentId);
  return {
    async snapshot() {
      const [, queue] = await Promise.all([agent.refresh(), agent.queue.list()]);
      const snapshot = agent.current();
      if (!snapshot || snapshot.archivedAt) throw new Error("The selected Paseo agent is unavailable.");
      return {
        turnId: snapshot.activeTurn?.turnId ?? null,
        blocked: Boolean(snapshot.pendingPermissions?.length || queue.items.length || queue.held),
        title: snapshot.title ?? undefined,
      };
    },
    async latestTurn() {
      const page = await agent.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      const id = page.entries.findLast(({ turnId }) => turnId)?.turnId;
      if (!id) return null;
      return { id, items: page.entries.filter(({ turnId }) => turnId === id).map(({ item }) => item) };
    },
    send(text, messageId) {
      return agent.send(text, { messageId, activeTurnBehavior: "queue" });
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const legacy = server.registerSettings(workflowSettings);
  const credentials = server.registerSettings(credentialSettings);
  let envFile = "";
  const unsubscribe = credentials.subscribe((state) => {
    envFile = state.status === "ready" ? state.values.envFile : "";
  });
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const store = new Store(process.env.WORKFLOWS_STATE_DIR || join(home, "workflows"));
  store.restore();
  const runner = new Runner(store, openai(() => apiKey(envFile)));
  let seeded: Promise<unknown> | undefined;

  async function definitions() {
    seeded ??= legacy.read().then((previous) =>
      store.definitions(() => previous.status === "ready" ? previous.values.workflows : [exampleWorkflow()]));
    try {
      await seeded;
    } catch (error) {
      seeded = undefined;
      throw error;
    }
    return store.definitions(() => [exampleWorkflow()]);
  }

  async function start(options: RunOptions, paseo: Paseo) {
    const definition = (await definitions()).find(({ id }) => id === options.workflowId);
    if (!definition) throw new Error("Save the workflow before running it.");
    const credentialState = await credentials.read();
    envFile = credentialState.status === "ready" ? credentialState.values.envFile : "";
    apiKey(envFile);
    return runSummarySchema.parse(await runner.start(definition, options, agentPort(paseo, options.agentId)));
  }

  server.handle(verifyCredentials, ({ envFile }) => verifyOpenAIFile(envFile));
  server.handle(listWorkflows, definitions);
  server.handle(saveWorkflow, async ({ workflow, previous }) => {
    await definitions();
    return store.saveDefinition(workflow, previous);
  });
  server.handle(getRun, ({ agentId }) => {
    const run = runner.get(agentId);
    return run ? runSummarySchema.parse(run) : null;
  });
  server.handle(listRunHistory, ({ workflowId, cursor }) => store.history(workflowId, cursor));
  server.handle(getRunLog, ({ workflowId, agentId, runId }) => store.historyLog(workflowId, agentId, runId));
  server.handle(startWorkflow, (options, { paseo }) => start(options, paseo));
  server.handle(stopRun, async ({ agentId, id }, { paseo }) => {
    const run = runner.stop(agentId, id);
    if (run.status === "stopped" && run.messageId) {
      // Only withdraw this workflow's message if a concurrent user turn left it queued.
      await paseo.agents.ref(agentId).queue.withdraw(run.messageId).catch(() => undefined);
    }
    return runSummarySchema.parse(run);
  });

  const list = defineAgentTool({
    name: "workflows_list", description: "List the workflow definitions and their entry steps on this Paseo host.",
    input: z.object({}),
    async execute() {
      return { structuredContent: (await definitions()).map(({ id, title, steps }) => ({
        id, title, steps: steps.map(({ id, title, kind }) => ({ id, title, kind })),
      })) };
    },
  });
  const create = defineAgentTool({
    name: "workflows_create",
    description: "Save a new Paseo workflow for review. Use this when the user asks to turn a conversation or walkthrough into a reusable workflow. Capture the agreed actions in self-contained steps, preserve their order, and include the checks and branches the user described. Use a new ID, one Start, and one End.",
    input: z.object({ workflow: workflowSchema }),
    async execute({ workflow }) {
      await definitions();
      const saved = store.saveDefinition(workflow, null);
      const openCommand = `/workflows ${saved.id}`;
      return {
        text: `Saved workflow "${saved.title}". Review it in Paseo with ${openCommand}.`,
        structuredContent: { workflowId: saved.id, openCommand },
      };
    },
  });
  const observe = defineAgentTool({
    name: "workflows_observe",
    description: "At the user's request, attach a saved workflow to this agent's current turn. When the turn ends, OpenAI Luna will judge it and Paseo may send bounded follow-ups. Includes turn messages and tool status.",
    input: runOptionsSchema.pick({ workflowId: true, stepId: true, objective: true }),
    async execute(input, { paseo, agent }) {
      const run = await start({ ...input, agentId: agent.id, silent: true, includeToolOutput: false }, paseo);
      return { text: `Workflow "${run.title}" is ${run.status}.`, structuredContent: run };
    },
  });
  const status = defineAgentTool({
    name: "workflows_status", description: "Read the status and judgment history of this agent's latest workflow.",
    input: z.object({}),
    async execute(_, { agent }) {
      const run = runner.get(agent.id);
      return run ? { structuredContent: runSummarySchema.parse(run) } : { text: "This agent has no workflow run." };
    },
  });

  const remove = [
    server.addHook("agent.open.before", async ({ request }) =>
      request.purpose === "interactive" && !request.background
        ? { ...request, tools: [...request.tools, list, create, observe, status] } : undefined),
    server.addHook("agent.turn.before", async ({ agent, turnId }) => runner.turnStarted(agent.id, turnId)),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) =>
      runner.turnEnded(agent.id, turnId, outcome.kind, agentPort(paseo, agent.id))),
    server.addHook("agent.close.after", async ({ agent }) => runner.agentUnavailable(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => runner.agentUnavailable(agent.id)),
  ];
  return () => {
    runner.close();
    unsubscribe();
    remove.forEach((callback) => callback());
  };
}
