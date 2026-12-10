import { memo, useCallback, useLayoutEffect, useMemo, useState } from "react";
import {
  Background, BaseEdge, Controls, Handle, MarkerType, Position, ReactFlow,
  getSmoothStepPath, useReactFlow, type Edge, type EdgeProps, type Node, type NodeProps,
  type OnConnect, type OnDelete, type OnEdgesChange, type OnNodesChange,
} from "@xyflow/react";
import { loopRoutes, removeStep, routes, setRoute, stepTypes, type Step, type Workflow } from "../shared/workflow";

type WorkflowNode = Node<{ step: Step; retryCount: number }, "workflow">;
type WorkflowEdge = Edge<{ loop: boolean; lane: number }, "route">;

const WorkflowNodeCard = memo(function WorkflowNodeCard({ data: { step, retryCount }, selected }: NodeProps<WorkflowNode>) {
  const type = stepTypes[step.kind];
  const title = step.title || type.label;
  const outputs = routes(step);
  const summaries: Record<Step["kind"], string> = {
    start: "Workflow entry",
    agent: step.kind === "agent" && step.mode === "observe" ? "Observe the active turn" : "Send instructions",
    decision: "Luna · judge a turn",
    retry: step.kind === "retry" && step.corrections ? "Generate corrections" : "Send retry instructions",
    end: "Workflow complete",
  };
  return (
    <div className={`step-card ${step.kind}${selected ? " selected" : ""}`} style={{ minHeight: Math.max(111, (outputs.length + 1) * 30) }}>
      <Handle type="target" id="in" position={Position.Left} isConnectableStart={false} title={`Input to ${title}`} />
      <div className="step-top">
        <span className="step-icon" aria-hidden>{type.symbol}</span>
        <span>{type.label}</span>
      </div>
      <div className="step-title">{title}</div>
      <div className="step-detail">{summaries[step.kind]}</div>
      {step.kind === "retry" && <div className="retry-count">{retryCount} {retryCount === 1 ? "retry" : "retries"}</div>}
      {outputs.map(({ id, label }, index) => <Handle key={id} id={id} type="source" position={Position.Right}
        isConnectableEnd={false} title={label ? `${label} output` : `Output from ${title}`}
        style={{ top: `${100 * (index + 1) / (outputs.length + 1)}%` }} />)}
    </div>
  );
});

function RouteEdge(props: EdgeProps<WorkflowEdge>) {
  const { id, source, target, sourceX, sourceY, targetX, targetY, data, markerEnd, label, selected, style } = props;
  const { getNodesBounds } = useReactFlow();
  const [path, x, y] = data?.loop ? (() => {
    // ponytail: route below the endpoints. Use obstacle routing if dense graphs need it.
    const bounds = getNodesBounds([source, target]);
    const bottom = Math.max(bounds.y + bounds.height, sourceY, targetY) + 36 + data.lane * 18;
    const out = sourceX + 24;
    const into = targetX - 24;
    const path = `M ${sourceX} ${sourceY} H ${out} V ${bottom} H ${into} V ${targetY + 24} Q ${into} ${targetY + 12} ${targetX} ${targetY}`;
    return [path, (out + into) / 2, bottom] as const;
  })() : getSmoothStepPath({ ...props, borderRadius: 14, offset: 24 });
  return <BaseEdge id={id} path={path} markerEnd={markerEnd} interactionWidth={24}
    style={{ ...style, stroke: selected ? "#a9e8cf" : style?.stroke, strokeWidth: selected ? 3 : 1.8, strokeLinejoin: "round" }}
    label={label} labelX={x} labelY={y} labelBgPadding={[7, 4]} labelBgBorderRadius={5}
    labelBgStyle={{ fill: selected ? "#304b43" : "#1b222b", stroke: style?.stroke }}
    labelStyle={{ fill: "#e8edf3", fontSize: 11, fontWeight: 650 }} />;
}

const nodeTypes = { workflow: WorkflowNodeCard };
const edgeTypes = { route: RouteEdge };
const edgeColors: Record<string, string> = { pass: "#70cba5", fail: "#dc9c64", retry: "#b89bec", next: "#778697" };
const fitOptions = { padding: "9%" as const, maxZoom: 1.22 };
const ariaLabels = { "controls.fitView.ariaLabel": "Fit workflow" };
const deleteKeys = ["Backspace", "Delete"];

// React Flow owns live node movement. Copy document edits into its store.
function SyncNodes({ nodes }: { nodes: WorkflowNode[] }) {
  const { setNodes } = useReactFlow<WorkflowNode, WorkflowEdge>();
  useLayoutEffect(() => {
    setNodes((previous) => {
      const byId = new Map(previous.map((node) => [node.id, node]));
      return nodes.map((node) => {
        const old = byId.get(node.id);
        return { ...old, ...node, position: old?.dragging ? old.position : node.position };
      });
    });
  }, [nodes, setNodes]);
  return null;
}

export function Graph({ workflow, selected, select, edit, connect }: {
  workflow: Workflow;
  selected: string | null;
  select: (id: string | null) => void;
  edit: (update: (workflow: Workflow) => Workflow) => void;
  connect: (id: string, route: string, target: string | null) => void;
}) {
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const { steps, defaultRetries } = workflow;
  const nodes = useMemo<WorkflowNode[]>(() => steps.map((step) => ({
    id: step.id,
    position: step.position,
    type: "workflow",
    data: { step, retryCount: step.kind === "retry" ? step.maxRetries ?? defaultRetries : 0 },
    selected: step.id === selected,
    deletable: step.kind !== "start" && step.kind !== "end",
    ariaLabel: `${stepTypes[step.kind].label} ${step.title}`,
  })), [steps, defaultRetries, selected]);
  const edges = useMemo<WorkflowEdge[]>(() => {
    const loops = loopRoutes(workflow);
    const byId = new Map(workflow.steps.map((step) => [step.id, step]));
    return workflow.steps.flatMap((step) => routes(step).flatMap((route, index) => {
      if (!route.target) return [];
      const id = `${step.id}/${route.id}`;
      const loop = loops.has(id);
      const kind = step.kind === "retry" ? "retry" : route.id;
      const color = edgeColors[kind] ?? edgeColors.next;
      const name = route.label.length > 18 ? `${route.label.slice(0, 17)}…` : route.label;
      const label = loop ? [name, "Loop"].filter(Boolean).join(" · ") : name;
      return [{
        id, source: step.id, sourceHandle: route.id, target: route.target, targetHandle: "in", type: "route",
        label, data: { loop, lane: index }, selected: id === selectedEdge,
        ariaLabel: `${route.label || "Connection"}${loop ? " loop" : ""}. ${step.title || step.id} to ${byId.get(route.target)?.title || route.target}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
        style: { stroke: color, strokeDasharray: loop ? "6 5" : undefined },
      }];
    }));
  }, [workflow, selectedEdge]);

  const nodesChanged = useCallback<OnNodesChange<WorkflowNode>>((changes) => {
    const positions = new Map<string, Step["position"]>();
    let selection: string | null | undefined;
    for (const change of changes) {
      if (change.type === "position" && change.position && !change.dragging) positions.set(change.id, change.position);
      if (change.type === "select") {
        if (change.selected) selection = change.id;
        else if (change.id === selected) selection ??= null;
      }
    }
    if (selection !== undefined) select(selection);
    if (positions.size) edit((current) => ({ ...current, steps: current.steps.map((step) => {
      const position = positions.get(step.id);
      return position ? { ...step, position } : step;
    }) }));
  }, [edit, select, selected]);
  const edgesChanged = useCallback<OnEdgesChange<WorkflowEdge>>((changes) => {
    for (const change of changes) {
      if (change.type !== "select") continue;
      if (change.selected) {
        setSelectedEdge(change.id);
        select(null);
      } else {
        setSelectedEdge((previous) => previous === change.id ? null : previous);
      }
    }
  }, [select]);
  const deleteSelection = useCallback<OnDelete<WorkflowNode, WorkflowEdge>>(({ nodes, edges }) => {
    edit((current) => {
      const next = nodes.reduce((result, { id }) => removeStep(result, id), current);
      return { ...next, steps: next.steps.map((step) => edges.reduce((result, edge) => {
        if (edge.source !== result.id || !edge.sourceHandle) return result;
        const route = routes(result).find(({ id }) => id === edge.sourceHandle);
        return route?.target === edge.target ? setRoute(result, edge.sourceHandle, null) : result;
      }, step)) };
    });
    setSelectedEdge(null);
    select(null);
  }, [edit, select]);
  const wire = useCallback<OnConnect>(({ source, sourceHandle, target }) => {
    if (sourceHandle) connect(source, sourceHandle, target);
  }, [connect]);

  return <ReactFlow
    defaultNodes={nodes}
    edges={edges}
    nodeTypes={nodeTypes}
    edgeTypes={edgeTypes}
    onNodesChange={nodesChanged}
    onEdgesChange={edgesChanged}
    onPaneClick={() => select(null)}
    onDelete={deleteSelection}
    onConnect={wire}
    fitView
    fitViewOptions={fitOptions}
    connectionRadius={26}
    connectionDragThreshold={3}
    minZoom={0.18}
    maxZoom={1.8}
    deleteKeyCode={deleteKeys}
    multiSelectionKeyCode={null}
    selectionKeyCode={null}
    edgesReconnectable={false}
    proOptions={{ hideAttribution: true }}
    className="dark"
    ariaLabelConfig={ariaLabels}
  >
    <Background gap={22} size={1} color="#303844" />
    <SyncNodes nodes={nodes} />
    <Controls position="bottom-left" showInteractive={false} fitViewOptions={fitOptions} />
  </ReactFlow>;
}
