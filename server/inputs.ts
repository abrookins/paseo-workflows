import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { type InputValues, type Workflow } from "../shared/workflow.ts";

export function compileInputSchema(schema: Workflow["inputSchema"]) {
  if (!schema) return;
  try {
    if (schema.$async) throw new Error("Input schemas must validate synchronously.");
    const ajv = new Ajv2020({ strict: false, ownProperties: true, allErrors: true });
    addFormats(ajv);
    return ajv.compile(schema.$schema === "https://spec.openapis.org/oas/3.1/dialect/base"
      ? { ...schema, $schema: "https://json-schema.org/draft/2020-12/schema" } : schema);
  } catch (error) {
    throw new Error(`Invalid workflow input schema. ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function validateInputs(workflow: Workflow, inputs: InputValues): InputValues {
  const validate = compileInputSchema(workflow.inputSchema);
  if (validate) {
    if (JSON.stringify(inputs).length > 48000) throw new Error("Workflow inputs exceed 48,000 characters.");
    if (!validate(inputs)) {
      const issues = validate.errors!.map(({ instancePath, message, params }) => {
        if (typeof params.additionalProperty === "string") return `${instancePath || "Inputs"} does not allow '${params.additionalProperty}'`;
        return `${instancePath || "Inputs"} ${message}`;
      });
      throw new Error(`Invalid workflow inputs. ${issues.join(". ")}.`);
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
