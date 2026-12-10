import { useAgent, useRpc, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { getRun, startWorkflow, stopRun } from "../shared/contracts";
import { isRunning } from "../shared/run";
import { useWorkflows } from "./builder";

export function SessionRunPill({ openPopover }: PluginComposerPillItemProps) {
  return <ComposerPill icon="Workflow" label="Run workflow" onPress={() => openPopover(SessionRun)} />;
}

function SessionRun({ host, agentId, theme }: PluginComposerPillPopoverProps) {
  const status = useAgent(agentId, (agent) => agent.status);
  const silent = status === "running";
  const available = silent || status === "idle";
  const workflows = useWorkflows(host.id);
  const lookup = useRpc(getRun);
  const start = useRpc(startWorkflow);
  const stop = useRpc(stopRun);
  const queryClient = useQueryClient();
  const queryKey = ["workflow-session-run", host.id, agentId];
  const run = useQuery({
    queryKey,
    queryFn: () => lookup({ agentId }),
    refetchInterval: ({ state }) => state.data && isRunning(state.data.status) ? 1500 : false,
  });
  const action = useMutation({
    mutationFn: (request: { workflowId: string; silent: boolean } | { runId: string }) => "runId" in request
      ? stop({ agentId, id: request.runId })
      : start({ agentId, ...request }),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
    },
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });

  const colors = theme.colors;
  const current = run.data;
  const active = current && isRunning(current.status);
  const disabled = !available || !run.isSuccess || action.isPending;
  const hint = status === null ? "Loading session…" : "This session isn’t ready to run a workflow.";

  return <ScrollView style={{ maxHeight: 360, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>Run in this session</Text>
    {current && <View style={{ padding: 10, gap: 4, borderRadius: 6, backgroundColor: colors.surface1 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{current.title}</Text>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>{current.events.at(-1)?.text ?? current.status}</Text>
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
      {workflows.data?.map((workflow) => {
        const title = workflow.title || workflow.id;
        return <Pressable key={workflow.id} accessibilityRole="button"
          accessibilityLabel={silent ? `Observe this turn with ${title}` : `Run ${title} in this session`}
          accessibilityState={{ disabled }} disabled={disabled} onPress={() => action.mutate({ workflowId: workflow.id, silent })}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12,
            padding: 10, minHeight: 44, borderRadius: 6, opacity: disabled ? 0.55 : 1,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}>
          <Text style={{ color: colors.foreground, flexShrink: 1 }}>{title}</Text>
          <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>{silent ? "Observe turn" : "Run now"}</Text>
        </Pressable>;
      })}
    </>}
  </ScrollView>;
}
