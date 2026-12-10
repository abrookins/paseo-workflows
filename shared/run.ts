import { z } from "zod";
import { workflowSchema } from "./workflow.ts";

export const runOptionsSchema = z.object({
  workflowId: z.string().min(1).max(100),
  agentId: z.string().min(1).max(128),
  stepId: z.string().max(64).optional(),
  silent: z.boolean().default(false),
  objective: z.string().trim().max(12000).default(""),
  includeToolOutput: z.boolean().default(false),
});

export const runStatusSchema = z.enum(["waiting", "judging", "completed", "exhausted", "paused", "stopped", "error"]);
export const runEventSchema = z.object({
  id: z.string().optional(),
  time: z.string(),
  text: z.string(),
  stepId: z.string().optional(),
  turnId: z.string().optional(),
  messageId: z.string().optional(),
  nextStepId: z.string().optional(),
  outcome: z.object({ id: z.string(), label: z.string(), confidence: z.number().optional() }).optional(),
});
export const runSummarySchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  title: z.string(),
  agentId: z.string(),
  stepId: z.string(),
  status: runStatusSchema,
  retries: z.record(z.string(), z.number().int().nonnegative()),
  events: z.array(runEventSchema),
});

export const storedRunSchema = runSummarySchema.extend({
  agentTitle: z.string().optional(),
  workflow: workflowSchema,
  objective: z.string(),
  includeToolOutput: z.boolean(),
  turnId: z.string().nullable(),
  messageId: z.string().nullable(),
  nextStep: z.string().nullable(),
  transitions: z.number().int().nonnegative(),
  lastJudgedTurn: z.string().nullable(),
});

export const historyRunSchema = runSummarySchema.pick({ id: true, workflowId: true, agentId: true, status: true }).extend({
  agentTitle: z.string().optional(),
  startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export const historyPageSchema = z.object({ runs: z.array(historyRunSchema), nextCursor: z.string().nullable() });
export const historyLogSchema = historyRunSchema.extend({
  steps: z.array(z.object({ id: z.string(), title: z.string() })),
  events: z.array(runEventSchema),
});

export type RunOptions = z.output<typeof runOptionsSchema>;
export type RunSummary = z.output<typeof runSummarySchema>;
export type StoredRun = z.output<typeof storedRunSchema>;
export type RunEvent = z.output<typeof runEventSchema>;
export const isRunning = (status: RunSummary["status"]) => status === "waiting" || status === "judging";
