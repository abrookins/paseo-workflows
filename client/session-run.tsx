import { useAgent, useRpc, useSubscription, useWorkspaceLayout, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { answerCheckpoint, getRun, retryWorkflowDecision, resumeRun, runChanged, startWorkflow, stopRun } from "../shared/contracts";
import { isRunning, type RunOptions, type RunSummary } from "../shared/run";
import { inputFields, inputFieldText, inputSettings, readInputFields } from "../shared/inputs";
import { stepTypes, waitsForTurnOnEntry } from "../shared/workflow";
import { useWorkflows } from "./builder";
import { InputFrame } from "./input-frame";

import { SessionCheckpoint, type CheckpointAnswer } from "./checkpoint";
import { PendingRuns, useOtherPendingRuns } from "./run-action";

function sessionStatus(run: RunSummary, standalone = false) {
  const label = (state: string) => standalone ? `Workflow ${state.toLowerCase()}` : state;
  if (run.handoff === "released") return "Ready for handoff";
  if (run.handoff === "pausing") return "Preparing handoff";
  switch (run.status) {
    case "waiting": return run.waitingForMessage ? "Awaiting message" : label("Running");
    case "judging": return label("Running");
    case "awaiting-input": return run.checkpoint?.approval ? "Needs approval" : "Needs input";
    case "paused": return label("Paused");
    case "error": return label("Error");
    case "exhausted": return "Limit reached";
    case "canceled": return label("Canceled");
    case "completed": return label("Ended");
  }
}

function useSessionRun(hostId: string, agentId: string, disconnected = false) {
  const lookup = useRpc(getRun);
  const queryKey = ["workflow-session-run", hostId, agentId];
  const run = useQuery({
    queryKey,
    queryFn: () => lookup({ agentId }),
    refetchInterval: ({ state }) => state.data && isRunning(state.data.status) ? 1500 : disconnected ? 5000 : false,
  });
  return { run, queryKey };
}

export function SessionRunPill({ openPopover, host, agentId }: PluginComposerPillItemProps) {
  const queryClient = useQueryClient();
  const subscription = useSubscription(runChanged, { agentId }, (id) => {
    void queryClient.invalidateQueries({ queryKey: ["workflow-session-run", host.id, id] });
  });
  const { run } = useSessionRun(host.id, agentId, subscription.status !== "live");
  const current = run.data;
  const label = run.isError ? "Status unavailable" : run.isPending ? "Checking workflow…"
    : current ? sessionStatus(current, true) : "Run workflow";
  return <ComposerPill icon="Workflow" label={label} title={current ? `${label} · ${current.title}` : label}
    onPress={() => openPopover(SessionRun)} />;
}

function SessionRun({ host, agentId, theme, workspaceId, close }: PluginComposerPillPopoverProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const status = useAgent(agentId, (agent) => agent.status);
  const running = status === "running";
  const available = running || status === "idle";
  const workflows = useWorkflows(host.id);
  const [workflow, setWorkflow] = useState<NonNullable<typeof workflows.data>[number]>();
  const [newRun, setNewRun] = useState(false);
  const [showPending, setShowPending] = useState(false);
  const [inputDraft, setInputDraft] = useState<Record<string, string>>({});
  const start = useRpc(startWorkflow);
  const [cancelAt, setCancelAt] = useState<string>();
  const [confirmed, setConfirmed] = useState("");
  const [stepId, setStepId] = useState("");
  const [choosingStep, setChoosingStep] = useState(false);
  const resume = useRpc(resumeRun);
  const stop = useRpc(stopRun);
  const answer = useRpc(answerCheckpoint);
  const retry = useRpc(retryWorkflowDecision);
  const queryClient = useQueryClient();
  const { run, queryKey } = useSessionRun(host.id, agentId);
  const action = useMutation({
    mutationFn: (request: (Pick<RunOptions, "workflowId" | "stepId" | "silent" | "inputs"> & { revision: string }) | { runId: string; cancelAt?: string }
      | { runId: string; workflowId: string; revision: string; confirmRetry: boolean; observe: boolean }
      | { runId: string; turnId: string; stepId: string }
      | ({ runId: string; checkpointId: string } & CheckpointAnswer)) => "checkpointId" in request
        ? answer({ agentId, ...request })
        : "confirmRetry" in request ? resume({ agentId, ...request })
        : "turnId" in request ? retry({ agentId, ...request })
          : "runId" in request ? stop({ agentId, id: request.runId, cancelAt: request.cancelAt }) : start({ agentId, ...request }),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
      setWorkflow(undefined);
      setNewRun(false);
      setStepId("");
      setInputDraft({});
      setConfirmed("");
      setCancelAt(undefined);
    },
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });

  const colors = theme.colors;
  const current = run.data;
  const active = current && isRunning(current.status);
  const lastDecision = current?.status === "completed" && current.events.findLast((event) => event.outcome);
  const checkpoint = current?.status === "awaiting-input" ? current.checkpoint : null;
  const decisionRetry = current?.decisionRetry;
  const disabled = !available || !run.isSuccess || action.isPending;
  const fields = workflow ? inputFields(workflow) : [];
  const { inputs, missing, error: inputError } = readInputFields(fields, inputDraft, Boolean(workflow?.inputSchema));
  const inputStyle = { color: colors.foreground, backgroundColor: colors.surface2, padding: 8, borderRadius: 6, minHeight: 44 };
  const hint = status === null ? "Loading session…" : "This session isn’t ready to run a workflow.";

  const first = workflow?.steps.find((step) => stepId ? step.id === stepId : step.kind === "start");
  const entryStep = first?.kind === "start" ? workflow?.steps.find(({ id }) => id === first.next) : first;
  const eventId = current?.events.at(-1)?.id;
  const observe = workflow && (running || waitsForTurnOnEntry(workflow, first));
  const settings = inputSettings(inputs);
  const blocked = disabled || missing || Boolean(inputError);
  const paused = current?.resume;
  const cancelButton = eventId && <Pressable accessibilityRole="button" disabled={action.isPending}
    onPress={() => setCancelAt(eventId)} style={{ paddingVertical: 10 }}>
    <Text style={{ color: colors.statusDanger, textAlign: "center" }}>Cancel run</Text>
  </Pressable>;
  const resuming = paused && !newRun;
  const resumeDisabled = disabled || running || Boolean(paused?.retry && confirmed !== paused.revision);
  const footer = { gap: 6, padding: 12, backgroundColor: colors.surface1 };
  const primary = { padding: 10, minHeight: 44, borderRadius: 6, backgroundColor: colors.accent, justifyContent: "center" as const };
  const label = { color: colors.surface0, textAlign: "center" as const, fontWeight: "600" as const };
  const viewButton = (text: string, onPress: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={text} onPress={onPress} style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 44,
      paddingHorizontal: 12, paddingVertical: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 8,
      backgroundColor: pressed ? colors.surface2 : colors.surface0,
    })}>
      <Text style={{ flexShrink: 1, color: colors.foreground, fontWeight: "600" }}>{text}</Text>
      <Icon name="ChevronRight" size={18} color={colors.foreground} />
    </Pressable>
  );
  const showStatus = active || (!workflow && !newRun);
  const pending = useOtherPendingRuns(host.id, agentId, showStatus);
  if (showPending) return <PendingRuns host={host} theme={theme} runs={pending} close={() => setShowPending(false)} />;
  return <View style={{ maxHeight: 380, backgroundColor: colors.surface0 }}>
    <ScrollView key={workflow?.id ?? current?.status} style={{ flexShrink: 1 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
    {showStatus && <>
    {!current && <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>Choose a workflow</Text>}
    {current && <View style={{ padding: 10, gap: 4, borderRadius: 6, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>{current.title}</Text>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground, backgroundColor: colors.surface2,
          fontSize: 12, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12 }}>{sessionStatus(current)}</Text>
      </View>
      {active && <Text style={{ color: colors.foreground }}>Current step · {current.stepTitle || current.stepId}</Text>}
      {lastDecision && <Text style={{ color: colors.foreground }}>Last decision · {lastDecision.text}</Text>}
      {!paused && !lastDecision && <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>{current.waitingForMessage
        ? "Send a message in this chat to continue." : current.events.at(-1)?.text ?? current.status}</Text>}
      {active && viewButton("View live workflow", () => {
        layout.open({ panelId: "builder", params: { workflowId: current.workflowId, agentId, runId: current.id } });
        close();
      })}
      {paused?.settings ? <Text style={{ color: colors.foreground }}>{paused.settings}</Text> : null}
      {checkpoint && <SessionCheckpoint key={checkpoint.id} checkpoint={checkpoint} colors={colors} inputStyle={inputStyle}
        disabled={action.isPending || (status !== "idle" && status !== "closed")}
        answer={(reply) => action.mutate({ runId: current.id, checkpointId: checkpoint.id, ...reply })} />}
      {decisionRetry && !paused && <Pressable accessibilityRole="button" disabled={action.isPending}
        onPress={() => action.mutate({ runId: current.id, ...decisionRetry })} style={{ paddingVertical: 8 }}>
        <Text style={{ color: colors.accent }}>Retry decision</Text>
      </Pressable>}
      {paused && <Text style={{ color: colors.foreground }}>Paused at {paused.step}. Resume uses the original workflow and saved inputs. {paused.observe
        ? "It waits for your next message." : paused.retry ? "It retries unfinished work. Check for changes the agent already made."
        : current.checkpoint ? "It reopens the pending approval." : "It continues the decision with saved evidence."}</Text>}
    </View>}
    {pending.isSuccess && pending.data.length > 0 &&
      viewButton("View pending actions in other sessions", () => setShowPending(true))}
    </>}
    {action.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{action.error.message}</Text>}
    {run.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not check the workflow status.</Text>}
    {resuming && <Pressable accessibilityRole="button" onPress={() => { setCancelAt(undefined); setNewRun(true); }} style={{ paddingVertical: 8 }}>
      <Text style={{ color: colors.accent }}>Set up a new run</Text>
    </Pressable>}
    {!active && !resuming && <>
      {current && !workflow && <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600" }}>Start another run</Text>}
      {newRun && <Pressable accessibilityRole="button" onPress={() => { setNewRun(false); setWorkflow(undefined); setStepId(""); setChoosingStep(false); setInputDraft({}); }} style={{ paddingVertical: 8 }}>
        <Text style={{ color: colors.accent }}>Back to paused run</Text>
      </Pressable>}
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {available ? "Workflow decisions send relevant turn messages and tool status to OpenAI." : hint}
      </Text>
      {workflows.isPending && <Text style={{ color: colors.foregroundMuted }}>Loading workflows…</Text>}
      {workflows.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not load workflows.</Text>}
      {workflows.data?.length === 0 && <Text style={{ color: colors.foregroundMuted }}>Save a workflow to run it here.</Text>}
      {workflow && <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", flexShrink: 1 }}>
          Set up · {workflow.title || workflow.id}{workflow.visibility === "shared" ? " · Shared" : ""}
        </Text>
        <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => {
          action.reset();
          setWorkflow(undefined);
          setStepId("");
          setChoosingStep(false);
          setInputDraft({});
        }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={{ color: colors.accent }}>Change workflow</Text>
        </Pressable>
      </View>}
      {workflow?.visibility === "shared" && <Text style={{ color: colors.foregroundMuted }}>
        Hosts using this Redis prefix can see inputs, results, workspace paths and messages from the observed turn, and resume this run.
      </Text>}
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
      {workflow && <Pressable accessibilityRole="button" accessibilityState={{ expanded: choosingStep }}
        onPress={() => setChoosingStep(!choosingStep)} style={{ paddingVertical: 12 }}>
        <Text style={{ color: colors.accent }}>{choosingStep ? "Hide steps" : "Change starting step"}</Text>
      </Pressable>}
      {(!workflow ? workflows.data : choosingStep ? workflow.steps : [])?.map((entry) => {
        const step = "kind" in entry ? entry : undefined;
        const title = (entry.title || (step ? stepTypes[step.kind].label : entry.id)) + ("visibility" in entry && entry.visibility === "shared" ? " · Shared" : "");
        return <Pressable key={entry.id} accessibilityRole="button" accessibilityLabel={step ? `Start at ${title}` : `Choose ${title}`}
          disabled={disabled} onPress={() => {
            if (step) { setStepId(step.id); setChoosingStep(false); }
            else if ("revision" in entry) setWorkflow(entry);
          }} style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12,
            padding: 10, minHeight: 44, borderRadius: 6, opacity: disabled ? 0.55 : 1,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}>
          <Text style={{ color: colors.foreground, flexShrink: 1 }}>{title}</Text>
          <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>{step ? "Select" : "Set up"}</Text>
        </Pressable>;
      })}
    </>}
    </ScrollView>
    {current && !workflow && cancelAt && cancelAt === eventId ? <View style={footer}>
      <Text accessibilityRole="alert" style={{ color: colors.foreground }}>Cancel “{current.title}” permanently? You can still view history. You cannot resume or undo completed work.</Text>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => setCancelAt(undefined)} style={{ paddingVertical: 12 }}>
          <Text style={{ color: colors.foreground }}>Go back</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => action.mutate({ runId: current.id, cancelAt })} style={{ paddingVertical: 12 }}>
          <Text style={{ color: colors.statusDanger }}>Confirm cancellation</Text>
        </Pressable>
      </View>
    </View> : active && current ? <View style={footer}>
      <Text style={{ color: colors.foregroundMuted }}>Pause interrupts the agent and saves progress for Resume.</Text>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => action.mutate({ runId: current.id })} style={{ paddingVertical: 10 }}>
          <Text style={{ color: colors.accent, fontWeight: "600" }}>Pause workflow</Text>
        </Pressable>
        {cancelButton}
      </View>
    </View> : workflow && first ? <View style={footer}>
      {paused && <Text style={{ color: colors.foreground }}>A new run replaces the paused run on this agent.</Text>}
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>{inputError || (missing ? "Fill in the required inputs to start." :
        observe ? running ? "Observes the current turn." : "Waits for your next message." : `First step · ${entryStep?.title || first.title}`)}</Text>
      {settings ? <Text numberOfLines={2} style={{ color: colors.foreground }}>{settings}</Text> : null}
      <Pressable accessibilityRole="button" disabled={blocked} onPress={() => action.mutate({ workflowId: workflow.id,
        revision: workflow.revision, stepId: first.id, silent: running && !waitsForTurnOnEntry(workflow, first), inputs })}
        style={[primary, { opacity: blocked ? 0.5 : 1 }]}>
        <Text style={label}>Start workflow</Text>
      </Pressable>
    </View> : resuming && current ? <View style={footer}>
      {running && <Text style={{ color: colors.foregroundMuted }}>Wait for this agent to become idle to resume.</Text>}
      {paused.retry && <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: confirmed === paused.revision }}
        onPress={() => setConfirmed(confirmed === paused.revision ? "" : paused.revision)} style={{ paddingVertical: 6 }}>
        <Text style={{ color: colors.foreground }}>{confirmed === paused.revision ? "☑" : "☐"} I checked for partial work and external actions.</Text>
      </Pressable>}
      <Pressable accessibilityRole="button" disabled={resumeDisabled}
        onPress={() => action.mutate({ workflowId: current.workflowId, runId: current.id, revision: paused.revision, observe: paused.observe, confirmRetry: paused.retry })}
        style={[primary, { opacity: resumeDisabled ? 0.5 : 1 }]}>
        <Text style={label}>Resume workflow</Text>
      </Pressable>
      {cancelButton}
    </View> : null}
  </View>;
}
