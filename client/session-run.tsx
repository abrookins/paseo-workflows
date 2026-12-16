import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useRpc, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View, type TextStyle } from "react-native";
import { answerCheckpoint, getRun, startWorkflow, stopRun } from "../shared/contracts";
import { isRunning, type RunOptions, type RunSummary } from "../shared/run";
import { inputFields, inputFieldText, readInputFields } from "../shared/inputs";
import { stepTypes, waitsForTurnOnEntry, type InputValues } from "../shared/workflow";
import { useWorkflows } from "./builder";
import { InputFrame } from "./input-frame";

type CheckpointAnswer = { choice: "approved" | "declined"; response: string; inputs?: InputValues };

export function SessionRunPill({ openPopover }: PluginComposerPillItemProps) {
  return <ComposerPill icon="Workflow" label="Run workflow" onPress={() => openPopover(SessionRun)} />;
}

function SessionRun({ host, agentId, theme }: PluginComposerPillPopoverProps) {
  const status = useAgent(agentId, (agent) => agent.status);
  const running = status === "running";
  const available = running || status === "idle";
  const workflows = useWorkflows(host.id);
  const [workflowId, setWorkflowId] = useState<string>();
  const [inputDraft, setInputDraft] = useState<Record<string, string>>({});
  const workflow = workflows.data?.find(({ id }) => id === workflowId);
  const lookup = useRpc(getRun);
  const start = useRpc(startWorkflow);
  const stop = useRpc(stopRun);
  const answer = useRpc(answerCheckpoint);
  const queryClient = useQueryClient();
  const queryKey = ["workflow-session-run", host.id, agentId];
  const run = useQuery({
    queryKey,
    queryFn: () => lookup({ agentId }),
    refetchInterval: ({ state }) => state.data && isRunning(state.data.status) ? 1500 : false,
  });
  const action = useMutation({
    mutationFn: (request: Pick<RunOptions, "workflowId" | "stepId" | "silent" | "inputs"> | { runId: string }
      | ({ runId: string; checkpointId: string } & CheckpointAnswer)) => "checkpointId" in request
        ? answer({ agentId, ...request })
        : "runId" in request ? stop({ agentId, id: request.runId }) : start({ agentId, ...request }),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
    },
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });

  const colors = theme.colors;
  const current = run.data;
  const active = current && isRunning(current.status);
  const checkpoint = current?.status === "awaiting-input" ? current.checkpoint : null;
  const disabled = !available || !run.isSuccess || action.isPending;
  const fields = workflow ? inputFields(workflow) : [];
  const { inputs, missing, error: inputError } = readInputFields(fields, inputDraft, Boolean(workflow?.inputSchema));
  const inputStyle = { color: colors.foreground, backgroundColor: colors.surface2, padding: 8, borderRadius: 6, minHeight: 44 };
  const hint = status === null ? "Loading session…" : "This session isn’t ready to run a workflow.";

  return <ScrollView style={{ maxHeight: 360, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>Run in this session</Text>
    {current && <View style={{ padding: 10, gap: 4, borderRadius: 6, backgroundColor: colors.surface1 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{current.title}</Text>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>{current.events.at(-1)?.text ?? current.status}</Text>
      {checkpoint && <SessionCheckpoint key={checkpoint.id} checkpoint={checkpoint} colors={colors} inputStyle={inputStyle}
        disabled={action.isPending || status !== "idle"}
        answer={(reply) => action.mutate({ runId: current.id, checkpointId: checkpoint.id, ...reply })} />}
      {active && <Pressable accessibilityRole="button" accessibilityState={{ disabled: action.isPending }}
        disabled={action.isPending} onPress={() => action.mutate({ runId: current.id })} style={{ paddingVertical: 8 }}>
        <Text style={{ color: colors.statusDanger }}>Stop workflow</Text>
      </Pressable>}
    </View>}
    {action.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{action.error.message}</Text>}
    {run.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not check the workflow status.</Text>}
    {!active && <>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {available ? "Workflow decisions send relevant turn messages and tool status to OpenAI." : hint}
      </Text>
      {workflows.isPending && <Text style={{ color: colors.foregroundMuted }}>Loading workflows…</Text>}
      {workflows.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not load workflows.</Text>}
      {workflows.data?.length === 0 && <Text style={{ color: colors.foregroundMuted }}>Save a workflow to run it here.</Text>}
      {workflow && <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", flexShrink: 1 }}>
          Start at · {workflow.title || workflow.id}
        </Text>
        <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => {
          action.reset();
          setWorkflowId(undefined);
          setInputDraft({});
        }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={{ color: colors.accent }}>Change workflow</Text>
        </Pressable>
      </View>}
      {workflow?.inputSchema ? fields.length > 0 && <InputFrame key={workflow.id} schema={workflow.inputSchema} colors={colors} draft={inputDraft}
        onChange={(name, value) => setInputDraft((previous) => ({ ...previous, [name]: value }))} /> : fields.map((field) => {
        const { name, label, required } = field;
        return <View key={name} style={{ gap: 4 }}>
          <Text style={{ color: colors.foreground }}>{label}{required ? " (required)" : ""}</Text>
          <TextInput accessibilityLabel={label} value={inputFieldText(field, inputDraft)} style={inputStyle}
            maxLength={4000} multiline autoCapitalize="sentences"
            onChangeText={(value) => setInputDraft((previous) => ({ ...previous, [name]: value }))} />
        </View>;
      })}
      {inputError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{inputError}</Text>}
      {(workflow?.steps ?? workflows.data)?.map((entry) => {
        const step = "kind" in entry ? entry : undefined;
        const title = entry.title || (step ? stepTypes[step.kind].label : entry.id);
        const waitsForTurn = workflow && waitsForTurnOnEntry(workflow, step);
        const label = step ? waitsForTurn ? "Wait for turn" : running ? "Observe turn" : "Run now" : "Choose step";
        const blocked = disabled || Boolean(step && (missing || inputError));
        return <Pressable key={entry.id} accessibilityRole="button"
          accessibilityLabel={step ? `Start at ${title} · ${label}` : `Choose ${title}`}
          accessibilityState={{ disabled: blocked }} disabled={blocked} onPress={() => {
            if (workflow && step) action.mutate({ workflowId: workflow.id, stepId: step.id, silent: running && !waitsForTurn, inputs });
            else setWorkflowId(entry.id);
          }}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12,
            padding: 10, minHeight: 44, borderRadius: 6, opacity: blocked ? 0.55 : 1,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}>
          <Text style={{ color: colors.foreground, flexShrink: 1 }}>{title}</Text>
          <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>{label}</Text>
        </Pressable>;
      })}
    </>}
  </ScrollView>;
}

function SessionCheckpoint({ checkpoint, colors, inputStyle, disabled, answer }: {
  checkpoint: NonNullable<RunSummary["checkpoint"]>; colors: PluginTheme["colors"]; inputStyle: TextStyle;
  disabled: boolean; answer: (reply: CheckpointAnswer) => void;
}) {
  const [response, setResponse] = useState("");
  const [draft, setDraft] = useState<Record<string, string>>({});
  const schema = checkpoint.inputSchema;
  const fields = inputFields({ inputSchema: schema });
  const { inputs, missing, error } = readInputFields(fields, draft, Boolean(schema));
  return <>
    <Text style={{ color: colors.foreground }}>{checkpoint.message}</Text>
    {schema ? fields.length > 0 && <InputFrame schema={schema} colors={colors} draft={draft}
      onChange={(name, value) => setDraft((previous) => ({ ...previous, [name]: value }))} />
      : <TextInput accessibilityLabel="Checkpoint response" placeholder="Response" value={response} onChangeText={setResponse}
        maxLength={4000} multiline style={inputStyle} />}
    {error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text>}
    {(["approved", "declined"] as const).map((choice) => <Pressable key={choice} accessibilityRole="button"
      disabled={disabled || missing || Boolean(error)} style={{ paddingVertical: 8 }}
      onPress={() => answer({ choice, response, inputs: schema ? inputs : undefined })}>
      <Text style={{ color: colors.accent }}>{choice === "approved" ? "Approve and continue" : "Decline"}</Text>
    </Pressable>)}
  </>;
}
