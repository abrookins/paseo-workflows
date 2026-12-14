import type { InputValue, InputValues, Workflow } from "./workflow.ts";

export function inputText(value: InputValue, indent?: number) {
  return typeof value === "string" ? value : JSON.stringify(value, null, indent);
}

type InputField = {
  name: string;
  label: string;
  required?: boolean;
  description?: string;
  kind: "text" | "number" | "boolean" | "json";
};

export function inputFields(workflow: Workflow): InputField[] {
  const schema = workflow.inputSchema;
  if (!schema) return (workflow.inputs ?? []).map((field) => ({ ...field, kind: "text" }));
  return Object.entries(schema.properties ?? {}).map(([name, definition]) => {
    const property = definition && typeof definition === "object" && !Array.isArray(definition) ? definition : {};
    const type = property.type;
    return {
      name,
      label: typeof property.title === "string" ? property.title : name,
      description: typeof property.description === "string" ? property.description : undefined,
      required: Array.isArray(schema.required) && schema.required.includes(name),
      kind: type === "string" ? "text" : type === "boolean" ? type : type === "number" || type === "integer" ? "number" : "json",
    };
  });
}

export function readInputFields(fields: InputField[], draft: Record<string, string>, typed: boolean) {
  if (!typed) return { inputs: draft, missing: fields.some(({ name, required }) => required && !(Object.hasOwn(draft, name) && draft[name].trim())) };
  const inputs: InputValues = {};
  let missing = false;
  for (const { name, label, required, kind } of fields) {
    const text = Object.hasOwn(draft, name) ? draft[name] : "";
    if ((kind === "text" && !Object.hasOwn(draft, name)) || (kind !== "text" && !text.trim())) {
      missing ||= Boolean(required);
      continue;
    }
    try {
      const value: InputValue = kind === "text" ? text : JSON.parse(text);
      if ((kind === "number" || kind === "boolean") && typeof value !== kind) throw new Error();
      inputs[name] = value;
    } catch {
      return { inputs, missing, error: `Enter ${kind === "number" ? "a number" : kind === "boolean" ? "true or false" : "valid JSON"} for ${label}.` };
    }
  }
  return { inputs, missing };
}
