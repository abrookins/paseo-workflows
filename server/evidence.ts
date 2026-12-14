import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

export type Turn = { id: string; items: AgentTimelineItem[] };

export function belongsToPrompt(turn: Turn, id: string) {
  return turn.items.some((item) => item.type === "user_message" &&
    (item.clientMessageId === id || item.messageId === id));
}

export function scrub(text: string) {
  return text
    .replace(/\bBearer[ \t]+[^\s"'<>]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, "[redacted]")
    .replace(/\b([\w-]*(?:api[_-]?key|token|password|secret)[\w-]*["']?)(\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, "$1$2[redacted]");
}

function sensitiveField(name: string) {
  return /(?:api[_-]?key|token|password|secret)/i.test(name.split(".").at(-1) ?? "");
}

export function historyValue(name: string, value: string, redact = scrub) {
  return value && sensitiveField(name) ? "[redacted]" : redact(value).slice(0, 4000);
}

export function historyValues(values: Record<string, string>, redact = scrub) {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, historyValue(name, value, redact)]));
}

export function historyRedactor(fields: Record<string, string>[]) {
  const secrets = [...new Set(fields.flatMap((field) =>
    Object.entries(field).flatMap(([name, value]) => value && sensitiveField(name) ? [value] : [])))]
    .sort((a, b) => b.length - a.length);
  return (text: string) => scrub(secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text));
}

export function initialObjective(turn: Turn, redact = scrub) {
  return redact(turn.items.flatMap((item) => item.type === "user_message" ? [item.text] : []).join("\n")).slice(0, 12000);
}

export function evidence(objective: string, turn: Turn, includeToolOutput: boolean, redact = scrub) {
  const items = turn.items.slice(-120);
  const finalAnswer = items.findLast((item) => item.type === "assistant_message");
  const timeline = items.flatMap<object>((item) => {
    if (item === finalAnswer) return [];
    if (item.type === "assistant_message") return [{ kind: item.type, text: redact(item.text.slice(-2000)) }];
    if (item.type !== "tool_call") return [];
    const detail = item.detail;
    // File reads, tool arguments, and raw MCP payloads are excluded even when excerpts are allowed.
    const output = includeToolOutput && detail.type === "shell" && detail.output
      ? redact(detail.output.slice(-1400)) : undefined;
    return [{ kind: "tool_result", tool: item.name, status: item.status,
      exitCode: detail.type === "shell" ? detail.exitCode : undefined, output }];
  }).slice(-32);
  return JSON.stringify({
    final_assistant_answer: finalAnswer?.type === "assistant_message" ? redact(finalAnswer.text.slice(-12000)) : "",
    assistant_activity: timeline,
    original_objective_for_context: redact(objective),
    latest_user_request_for_context: items.flatMap((item) => item.type === "user_message"
      ? [redact(item.text.slice(-3000))] : []).slice(-2),
  });
}
