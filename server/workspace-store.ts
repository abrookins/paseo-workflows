import { randomUUID } from "node:crypto";
import { hasActiveDelegates, needsRecovery, isRunning, storedRunSchema, type SharedRunInfo, type StoredRun } from "../shared/run.ts";
import type { Workflow } from "../shared/workflow.ts";
import type { RedisBackend } from "./redis-store.ts";
import { Store } from "./store.ts";

interface Binding {
  token: string;
  owned: boolean;
  raw: string | null;
  run: StoredRun;
  pending: Promise<void>;
  writing: number;
  lost?: Error;
}

function resumable(run: StoredRun) {
  return !!run.shared?.cursor && (isRunning(run.status) || run.status === "paused" || run.status === "error");
}

/** Local agent IDs are just bindings. Shared progress lives in a single Redis document per run. */
export class WorkspaceStore {
  readonly local: Store;
  private readonly remote?: Store;
  private readonly redis?: RedisBackend;
  private readonly bindings = new Map<string, Binding>();
  private readonly heartbeat?: NodeJS.Timeout;

  constructor(local: Store, redis?: RedisBackend) {
    this.local = local;
    this.redis = redis;
    if (redis) {
      this.remote = new Store(redis, true);
      this.heartbeat = setInterval(() => {
        for (const binding of this.bindings.values()) {
          if (!binding.owned || binding.lost) continue;
          const raw = binding.raw;
          void redis.renew(binding.run.id, binding.token).then((ok) => {
            if (!ok && binding.owned && binding.raw === raw) binding.lost = new Error("Run lease expired.");
          }).catch(() => { binding.lost = new Error("Could not renew the run lease."); });
        }
      }, Math.max(10, Math.floor(redis.leaseMs / 3)));
      this.heartbeat.unref();
    }
  }

  close() { clearInterval(this.heartbeat); }

  async drain() {
    await Promise.allSettled(Array.from(this.bindings.values(), (binding) => binding.pending));
  }

  definitions(seed: () => Workflow[]) {
    const local = this.local.definitions(seed);
    const ids = new Set(local.map(({ id }) => id));
    const shared = this.remote?.definitions(() => []) ?? [];
    return [...local, ...shared.filter(({ id }) => !ids.has(id))];
  }

  catalog(id: string, creating?: Workflow) {
    const local = this.local.definitions(() => []).find((entry) => entry.id === id);
    const shared = this.remote?.definitions(() => []).find((entry) => entry.id === id);
    if (creating && (local || shared)) throw new Error("A workflow with that ID already exists.");
    if (creating ? creating.visibility !== "shared" : local || !shared) return this.local;
    if (!this.remote || !this.redis?.available) throw new Error("Connect Redis to save or run a shared workflow.");
    return this.remote;
  }

  saveDefinition(workflow: Workflow, previous: Workflow | null) {
    if (previous && (previous.visibility ?? "private") !== (workflow.visibility ?? "private")) {
      throw new Error("Create a new workflow to change visibility.");
    }
    return this.catalog(workflow.id, previous ? undefined : workflow).saveDefinition(workflow, previous);
  }

  history(workflowId: string, cursor?: string) {
    return this.catalog(workflowId).history(workflowId, cursor);
  }

  historyLog(workflowId: string, agentId: string, runId: string) {
    return this.catalog(workflowId).historyLog(workflowId, agentId, runId);
  }

  get(agentId: string) {
    const binding = this.bindings.get(agentId);
    if (!binding) return this.local.get(agentId);
    const { run } = binding;
    if (binding.lost) return null;
    if (!binding.writing && !binding.owned) {
      const cached = this.redis!.read(`shared-${run.id}.json`) as StoredRun | undefined;
      if (cached?.shared?.revision !== run.shared?.revision) return null;
    }
    return structuredClone(run);
  }

  *currentRuns() {
    for (const run of this.local.currentRuns()) if (!this.bindings.has(run.agentId)) yield run;
    for (const id of this.bindings.keys()) {
      const run = this.get(id);
      if (run) yield run;
    }
  }

  archive(run: StoredRun) {
    if (!run.shared) this.local.archive(run);
    // Shared snapshots already have permanent run IDs and remain visible in history.
  }

  bind(run: StoredRun, raw: string | null) {
    if (!this.redis?.available) throw new Error("Redis is unavailable. Shared execution requires a connection.");
    this.bindings.set(run.agentId, {
      run, raw, token: randomUUID(), pending: Promise.resolve(), owned: false, writing: 0,
    });
  }

  put(run: StoredRun) {
    if (run.workflow.visibility !== "shared") {
      this.bindings.delete(run.agentId);
      this.local.put(run);
      return;
    }
    if (!run.shared) throw new Error("Missing shared execution state.");
    const binding = this.bindings.get(run.agentId);
    if (!binding || binding.lost || binding.run.shared?.execution !== run.shared.execution) {
      throw new Error("This agent no longer owns the run.");
    }
    run.shared.revision = randomUUID();
    const snapshot = structuredClone(run);
    binding.run = snapshot;
    binding.writing++;
    // The runner also receives synchronous hooks. Serialize their snapshots and
    // fence every external action on sync(), including the first agent prompt.
    binding.pending = binding.pending.then(async () => {
      if (binding.lost) throw binding.lost;
      const release = !isRunning(snapshot.status) || (snapshot.status === "awaiting-input" && !hasActiveDelegates(snapshot));
      const raw = JSON.stringify(snapshot);
      await this.redis!.commit(snapshot.id, binding.raw, raw, binding.token, binding.owned, release);
      binding.raw = raw;
      binding.owned = !release;
    }).catch((error) => {
      binding.lost = error;
      throw error;
    }).finally(() => { binding.writing--; });
    // Synchronous hooks may return before sync() observes a rejected write.
    void binding.pending.catch(() => {});
    return binding.pending;
  }

  async sync(run: StoredRun) {
    if (!run.shared) return;
    const binding = this.bindings.get(run.agentId);
    if (binding?.run.shared?.execution !== run.shared.execution) throw new Error("Run reassigned.");
    await binding.pending;
    if (binding.lost) throw binding.lost;
  }

  async load(workflowId: string, id: string, revision: string) {
    if (!this.redis?.available) throw new Error("Redis is unavailable.");
    const raw = await this.redis.snapshot(id);
    if (!raw) throw new Error("Shared run not found.");
    const run = storedRunSchema.parse(JSON.parse(raw));
    if (run.id !== id || run.workflowId !== workflowId || run.workflow.visibility !== "shared"
        || !resumable(run) || run.shared?.revision !== revision) {
      throw new Error("This run changed. Refresh shared runs.");
    }
    return { run, raw };
  }

  async listShared(workflowId: string): Promise<SharedRunInfo[]> {
    if (!this.redis?.available) throw new Error("Redis is unavailable.");
    const runs = this.redis.list().filter((name) => name.startsWith("shared-"))
      .map((name) => storedRunSchema.parse(this.redis!.read(name)))
      .filter((run) => run.workflowId === workflowId && resumable(run));
    return Promise.all(runs.map(async (run) => ({
      runId: run.id, revision: run.shared!.revision, agentId: run.agentId, agentTitle: run.agentTitle,
      step: run.workflow.steps.find((step) => step.id === run.shared!.cursor)?.title || run.stepId,
      status: run.status, updatedAt: run.events.at(-1)?.time ?? "",
      available: !await this.redis!.leased(run.id), interrupted: needsRecovery(run),
    })));
  }
}
