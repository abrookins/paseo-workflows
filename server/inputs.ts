import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { type ErrorObject } from "ajv";
import { type InputValues, type ResultStep, type Workflow } from "../shared/workflow.ts";

function compileSchema(schema: Workflow["inputSchema"], label: string) {
  if (!schema) return;
  try {
    if (schema.$async) throw new Error("Schemas must validate synchronously.");
    const ajv = new Ajv2020({ strict: false, ownProperties: true, allErrors: true });
    addFormats(ajv);
    return ajv.compile(schema.$schema === "https://spec.openapis.org/oas/3.1/dialect/base"
      ? { ...schema, $schema: "https://json-schema.org/draft/2020-12/schema" } : schema);
  } catch (error) {
    throw new Error(`Invalid ${label}. ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function compileOutputSchema(step: ResultStep) {
  return compileSchema(step.outputSchema, `output schema for "${step.title}"`);
}

export function validateWorkflowSchemas(workflow: Workflow) {
  compileSchema(workflow.inputSchema, "workflow input schema");
  validateOutputSchemas(workflow);
}

export function validateOutputSchemas(workflow: Workflow) {
  for (const step of workflow.steps) {
    if (step.kind === "agent" || step.kind === "delegate") compileOutputSchema(step);
  }
}

export function schemaIssues(errors: ErrorObject[], root: string) {
  return errors.map(({ instancePath, message, params }) => {
    if (typeof params.additionalProperty === "string") return `${instancePath || root} does not allow '${params.additionalProperty}'`;
    return `${instancePath || root} ${message}`;
  }).join(". ");
}

export function validateInputs(workflow: Workflow, inputs: InputValues): InputValues {
  const validate = compileSchema(workflow.inputSchema, "workflow input schema");
  if (validate) {
    if (JSON.stringify(inputs).length > 48000) throw new Error("Workflow inputs exceed 48,000 characters.");
    if (!validate(inputs)) {
      throw new Error(`Invalid workflow inputs. ${schemaIssues(validate.errors ?? [], "Inputs")}.`);
    }
    return inputs;
  }
  return Object.fromEntries((workflow.inputs ?? []).map(({ name, label, required }) => {
    const value = Object.hasOwn(inputs, name) ? inputs[name] : "";
    if (typeof value !== "string" || value.length > 4000) throw new Error(`${label} must be text under 4,000 characters.`);
    if (required && !value.trim()) throw new Error(`Enter ${label} before running the workflow.`);
    return [name, value];
  }));
}
