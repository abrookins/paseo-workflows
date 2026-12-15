import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import {
  Background, BaseEdge, Controls, Handle, MarkerType, Position, ReactFlow,
  getSmoothStepPath, useInternalNode, useNodesStore, useReactFlow, useViewportStore, type Edge, type EdgeProps, type Node, type NodeProps,
  type OnConnect, type OnDelete, type OnEdgesChange, type OnNodesChange,
} from "@xyflow/react";
import { loopRoutes, removeStep, routes, setRoute, stepTypes, type Step, type Workflow } from "../shared/workflow";

type WorkflowNode = Node<{ step: Step; retryCount: number }, "workflow">;
type WorkflowEdge = Edge<{ loop: boolean; lane: number; output: number }, "route">;

const WorkflowNodeCard = memo(function WorkflowNodeCard({ data: { step, retryCount }, selected }: NodeProps<WorkflowNode>) {
  const type = stepTypes[step.kind];
  const title = step.title || type.label;
  const outputs = routes(step);
  const summaries: Record<Step["kind"], string> = {
    start: "Workflow entry",
    agent: step.kind === "agent" && step.mode === "observe" ? "Observe the active turn" : "Send instructions",
    delegate: "Start a child agent",
    await: step.kind === "await" && step.delegates.length ? `Required results: ${step.delegates.length}` : "Choose delegates",
    decision: "Luna · judge a turn",
    retry: step.kind === "retry" && step.corrections ? "Generate corrections" : "Send retry instructions",
    checkpoint: "Wait for your decision",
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
  const gap = targetX - sourceX;
  const midpoint = (sourceX + targetX) / 2;
  const laneY = useNodesStore(({ nodeLookup }) => {
    const from = nodeLookup.get(source);
    const to = nodeLookup.get(target);
    if (!data?.loop && from && to && Math.abs(from.position.x - to.position.x) < 1) {
      const fromTop = from.position.y;
      const toTop = to.position.y;
      const fromBottom = fromTop + (from.measured.height ?? 0);
      const toBottom = toTop + (to.measured.height ?? 0);
      if (toTop - fromBottom > 34) return fromBottom + 22;
      if (fromTop - toBottom > 34) return fromTop - 22;
    }
    let top = Math.min(sourceY, targetY);
    let bottom = Math.max(sourceY, targetY);
    let obstructed = false;
    for (const node of nodeLookup.values()) {
      const { x, y } = node.internals.positionAbsolute;
      const right = x + (node.measured.width ?? 0);
      const base = y + (node.measured.height ?? 0);
      const endpoint = node.id === source || node.id === target;
      if (!endpoint && (right < Math.min(sourceX, targetX) || x > Math.max(sourceX, targetX))) continue;
      top = Math.min(top, y);
      bottom = Math.max(bottom, base);
      if (endpoint || gap < 1) continue;
      const crossesSource = x < midpoint && y - 8 < sourceY && base + 8 > sourceY;
      const crossesTarget = right > midpoint && y - 8 < targetY && base + 8 > targetY;
      const crossesElbow = x < midpoint && right > midpoint && y - 8 < Math.max(sourceY, targetY) && base + 8 > Math.min(sourceY, targetY);
      obstructed ||= crossesSource || crossesTarget || crossesElbow;
    }
    const clearance = 30 + (data?.lane ?? 0) * 26;
    if (data?.loop) return bottom + clearance;
    return obstructed ? top - clearance : null;
  });
  // ponytail: use the space beside each port. Switch to obstacle routing if steps are packed without side clearance.
  const outputOffset = 9 + (data?.output ?? 0) * 8;
  const out = sourceX + (data?.loop ? 18 : Math.min(gap < 1 ? 42 : gap / 3, outputOffset));
  const into = targetX - (data?.loop ? 18 : gap < 1 ? 14 : Math.min(gap / 3, 9));
  const [path, x, y] = laneY === null
    ? getSmoothStepPath({ ...props, borderRadius: 12, offset: gap > 0 ? Math.min(20, gap / 3) : 24 })
    : [`M ${sourceX} ${sourceY} H ${out} V ${laneY} H ${into} V ${targetY} H ${targetX}`, (out + into) / 2, laneY];
  const name = typeof label === "string" ? label : "";
  const maxChars = laneY === null && gap > 0 ? Math.max(5, Math.floor((gap + 10) / 6.5)) : 36;
  const display = name.length > maxChars ? `${name.slice(0, maxChars - 1)}…` : name;
  return <g>
    {name !== display && <title>{name}</title>}
    <BaseEdge id={id} path={path} markerEnd={markerEnd} interactionWidth={24}
      style={{ ...style, stroke: selected ? "#a9e8cf" : style?.stroke, strokeWidth: selected ? 3 : 1.8, strokeLinejoin: "round" }}
      label={display} labelX={x} labelY={laneY === null && gap > 0 ? y - 12 : y} labelBgPadding={[7, 4]} labelBgBorderRadius={5}
      labelBgStyle={{ fill: selected ? "#304b43" : "#1b222b", stroke: style?.stroke }}
      labelStyle={{ fill: "#e8edf3", fontSize: 11, fontWeight: 650 }} />
  </g>;
}

const nodeTypes = { workflow: WorkflowNodeCard };
const edgeTypes = { route: RouteEdge };
const edgeColors: Record<string, string> = { pass: "#70cba5", fail: "#dc9c64", retry: "#b89bec", next: "#778697" };
const fitOptions = { padding: { x: "9%", y: "22%" } as const, maxZoom: 1.22 };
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

function FocusCompactHistoryStep({ id }: { id: string }) {
  const paneWidth = useViewportStore(({ width }) => width);
  const node = useInternalNode(id);
  const { setCenter, getZoom, viewportInitialized } = useReactFlow();
  const x = node?.internals.positionAbsolute.x;
  const y = node?.internals.positionAbsolute.y;
  const width = node?.measured.width;
  const height = node?.measured.height;
  useEffect(() => {
    if (!viewportInitialized || !paneWidth || paneWidth >= 500 || !width || !height || x === undefined || y === undefined) return;
    const frame = requestAnimationFrame(() => {
      void setCenter(x + width / 2, y + height / 2, { zoom: Math.max(0.75, getZoom()) });
    });
    return () => cancelAnimationFrame(frame);
  }, [id, x, y, width, height, paneWidth, viewportInitialized, setCenter, getZoom]);
  return null;
}

export function Graph({ workflow, selected, selectedRoute, select, edit, connect }: {
  workflow: Workflow;
  selected: string | null;
  selectedRoute?: string;
  select?: (id: string | null) => void;
  edit?: (update: (workflow: Workflow) => Workflow) => void;
  connect?: (id: string, route: string, target: string | null) => void;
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
    const laneEnds: number[] = [];
    const loopSpans: { left: number; right: number }[][] = [];
    const ordered = [...workflow.steps].sort((a, b) => a.position.x - b.position.x);
    return ordered.flatMap((step) => routes(step).flatMap((route, index) => {
      const target = route.target && byId.get(route.target);
      if (!target) return [];
      const id = `${step.id}/${route.id}`;
      const loop = loops.has(id);
      const kind = step.kind === "retry" ? "retry" : route.id;
      const color = edgeColors[kind] ?? edgeColors.next;
      const label = loop ? [route.label, "Loop"].filter(Boolean).join(" · ") : route.label;
      let lane = index;
      if (loop) {
        const left = Math.min(step.position.x, target.position.x);
        const right = Math.max(step.position.x, target.position.x);
        lane = loopSpans.findIndex((spans) => spans.every((span) => right < span.left || left > span.right));
        if (lane < 0) lane = loopSpans.length;
        (loopSpans[lane] ??= []).push({ left, right });
      } else if (target.position.x > step.position.x) {
        lane = laneEnds.findIndex((end) => end <= step.position.x);
        if (lane < 0) lane = laneEnds.length;
        laneEnds[lane] = target.position.x;
      }
      return [{
        id, source: step.id, sourceHandle: route.id, target: target.id, targetHandle: "in", type: "route",
        label, data: { loop, lane, output: index }, selected: id === (selectedRoute ?? selectedEdge),
        ariaLabel: `${route.label || "Connection"}${loop ? " loop" : ""}. ${step.title || step.id} to ${target.title || target.id}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
        style: { stroke: color, strokeDasharray: loop ? "6 5" : undefined },
      }];
    }));
  }, [workflow, selectedEdge, selectedRoute]);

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
    if (selection !== undefined) select?.(selection);
    if (positions.size) edit?.((current) => ({ ...current, steps: current.steps.map((step) => {
      const position = positions.get(step.id);
      return position ? { ...step, position } : step;
    }) }));
  }, [edit, select, selected]);
  const edgesChanged = useCallback<OnEdgesChange<WorkflowEdge>>((changes) => {
    for (const change of changes) {
      if (change.type !== "select") continue;
      if (change.selected) {
        setSelectedEdge(change.id);
        select?.(null);
      } else {
        setSelectedEdge((previous) => previous === change.id ? null : previous);
      }
    }
  }, [select]);
  const deleteSelection = useCallback<OnDelete<WorkflowNode, WorkflowEdge>>(({ nodes, edges }) => {
    edit?.((current) => {
      const next = nodes.reduce((result, { id }) => removeStep(result, id), current);
      return { ...next, steps: next.steps.map((step) => edges.reduce((result, edge) => {
        if (edge.source !== result.id || !edge.sourceHandle) return result;
        const route = routes(result).find(({ id }) => id === edge.sourceHandle);
        return route?.target === edge.target ? setRoute(result, edge.sourceHandle, null) : result;
      }, step)) };
    });
    setSelectedEdge(null);
    select?.(null);
  }, [edit, select]);
  const wire = useCallback<OnConnect>(({ source, sourceHandle, target }) => {
    if (sourceHandle) connect?.(source, sourceHandle, target);
  }, [connect]);

  return <ReactFlow
    defaultNodes={nodes}
    edges={edges}
    nodeTypes={nodeTypes}
    edgeTypes={edgeTypes}
    onNodesChange={edit ? nodesChanged : undefined}
    onEdgesChange={edit ? edgesChanged : undefined}
    onPaneClick={select ? () => select(null) : undefined}
    onDelete={edit ? deleteSelection : undefined}
    onConnect={connect ? wire : undefined}
    nodesDraggable={Boolean(edit)}
    nodesConnectable={Boolean(connect)}
    elementsSelectable={Boolean(edit)}
    fitView
    fitViewOptions={fitOptions}
    connectionRadius={26}
    connectionDragThreshold={3}
    minZoom={0.18}
    maxZoom={1.8}
    deleteKeyCode={edit ? deleteKeys : null}
    multiSelectionKeyCode={null}
    selectionKeyCode={null}
    edgesReconnectable={false}
    proOptions={{ hideAttribution: true }}
    className="dark"
    ariaLabelConfig={ariaLabels}
  >
    <Background gap={22} size={1} color="#303844" />
    <SyncNodes nodes={nodes} />
    {!edit && selected && <FocusCompactHistoryStep id={selected} />}
    <Controls position="bottom-left" showInteractive={false} fitViewOptions={fitOptions} />
  </ReactFlow>;
}
