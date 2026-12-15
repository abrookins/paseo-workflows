import { z } from "zod";
import { workflowSchema } from "./workflow.ts";

export const versionNumber = z.number().int().positive();
export const workflowRevision = z.string().regex(/^[a-f0-9]{64}$/);
const versionStamp = z.object({
  version: versionNumber,
  savedAt: z.iso.datetime().nullable(),
  restoredFrom: versionNumber.optional(),
});
export const workflowVersionSchema = versionStamp.extend({ workflow: workflowSchema });
export const workflowVersionsSchema = z.object({
  revision: workflowRevision,
  versions: z.array(versionStamp.extend({ title: z.string() })),
});
export type WorkflowVersion = z.output<typeof workflowVersionSchema>;
