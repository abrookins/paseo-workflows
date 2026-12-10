import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { exampleWorkflow, workflowSchema } from "./workflow";

export const workflowSettings = defineSettings({
  id: "workflows",
  scope: "host",
  version: 1,
  schema: z.object({ workflows: z.array(workflowSchema).max(100).default(() => [exampleWorkflow()]) }),
});

export const credentialSettings = defineSettings({
  id: "credentials",
  scope: "host",
  version: 1,
  schema: z.object({ envFile: z.string().trim().max(4096).default("") }),
});
