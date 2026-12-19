import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { checkpointReplySchema, type ApprovalDelivery, type ApprovalReceipt, type StoredRun } from "../shared/run.ts";
import { historyRedactor } from "./evidence.ts";
import type { Store } from "./store.ts";
import type { z } from "zod";

export const approvalTarget = checkpointReplySchema.pick({ agentId: true, runId: true, checkpointId: true });
type Target = z.output<typeof approvalTarget>;
type Address = ApprovalDelivery["address"];
type RunStore = Pick<Store, "get" | "put">;

/** The information a notification channel needs to present a request. */
export interface ApprovalRequest {
  target: Target;
  title: string;
  agent: string;
  step: string;
  question: string;
  requireEveryone: boolean;
  collectsInputs: boolean;
}

/** Only the channel can match its authenticated sender to an approver. */
export interface ApprovalReply {
  target: Target;
  choice: ApprovalReceipt["choice"];
  address: Address;
  identify(approvers: string[]): Promise<string | undefined>;
  reject(message: string): Promise<void>;
}

/** A notification channel handles delivery and authenticated replies, without access to workflow storage. */
export interface ApprovalChannel {
  readonly provider: ApprovalDelivery["provider"];
  start(receive: (reply: ApprovalReply) => void): Promise<void>;
  close(): void;
  notify(request: ApprovalRequest, recipients: string[], delivered: (approver: string, address: Address) => void,
    signal: AbortSignal): Promise<string[]>;
  update(request: ApprovalRequest | undefined, addresses: Address[], text: string): Promise<void>;
}

type Answer = Target & Pick<ApprovalReply, "choice"> & { approver: string; source: ApprovalDelivery["provider"] };
interface Pending {
  request: ApprovalRequest;
  deliveries: ApprovalDelivery[];
  cancel: AbortController;
}

function outcome(receipt?: ApprovalReceipt) {
  if (!receipt) return "This approval is no longer waiting.";
  if (receipt.choice === "approved" && receipt.approvedBy?.length) {
    const count = receipt.approvedBy.length;
    return `Approved by everyone (${count} of ${count}).`;
  }
  const verb = receipt.choice === "approved" ? "Approved" : "Declined";
  return receipt.approver ? `${verb} by ${receipt.approver}.` : `${verb} in Paseo.`;
}

/** Coordinate pending requests, durable deliveries and replies for the configured channel. */
export class ApprovalService {
  private readonly store: RunStore;
  private readonly channel: ApprovalChannel;
  private readonly answer: (answer: Answer) => Promise<unknown>;
  private readonly pending = new Map<string, Pending>();
  private queue: Promise<void> = Promise.resolve();
  private replies: Promise<void> = Promise.resolve();

  constructor(store: RunStore, channel: ApprovalChannel, answer: (answer: Answer) => Promise<unknown>) {
    this.store = store;
    this.channel = channel;
    this.answer = answer;
  }

  start(runs: Iterable<StoredRun>) {
    // A reply can resolve the checkpoint while later delivery batches are still waiting on Slack.
    this.enqueue(() => this.channel.start((reply) => {
      this.replies = this.replies.then(() => this.respond(reply))
        .catch((error) => console.error("[workflows] Approval reply failed", error));
    }));
    for (const run of runs) {
      if (run.checkpoint) this.observe(run, true);
    }
  }

  close() {
    for (const item of this.pending.values()) item.cancel.abort();
    this.channel.close();
  }

  private enqueue(task: () => Promise<void>) {
    this.queue = this.queue.then(task).catch((error) => console.error("[workflows] Approval notification failed", error));
  }

  async idle() {
    let deliveries, replies;
    do {
      deliveries = this.queue;
      replies = this.replies;
      await Promise.all([deliveries, replies]);
    } while (deliveries !== this.queue || replies !== this.replies);
  }

  observe(run: StoredRun, restoring = false) {
    const checkpoint = run.status === "awaiting-input" ? run.checkpoint : null;
    const previous = this.pending.get(run.id);
    if (previous) {
      const id = previous.request.target.checkpointId;
      if (id === checkpoint?.id && previous.request.target.agentId === run.agentId) return;
      this.pending.delete(run.id);
      previous.cancel.abort();
      if (id !== checkpoint?.id) {
        const receipt = Object.values(run.approvalReceipts).find((entry) => entry.checkpointId === id);
        this.enqueue(() => this.channel.update(previous.request, previous.deliveries.map((d) => d.address), outcome(receipt)));
      }
    }
    if (!checkpoint) return;
    const step = run.workflow.steps.find(({ id }) => id === run.stepId);
    if (step?.kind !== "checkpoint" || !step.approvers?.length) return;
    const redact = historyRedactor([run.inputs, ...Object.values(run.results)]);
    const request: ApprovalRequest = {
      target: { agentId: run.agentId, runId: run.id, checkpointId: checkpoint.id },
      title: redact(run.title), agent: redact(run.agentTitle || run.agentId), step: redact(step.title || step.id),
      question: redact(checkpoint.message.trim()) || "Approve to continue.",
      requireEveryone: Boolean(step.requireEveryone), collectsInputs: Boolean(step.inputSchema),
    };
    const deliveries = checkpoint.deliveries?.filter((d) => d.provider === this.channel.provider) ?? [];
    const cancel = new AbortController();
    this.pending.set(run.id, { request, deliveries, cancel });
    // Older first-response checkpoints sent messages without saving addresses. Their buttons still work.
    if (restoring && !checkpoint.deliveries && !checkpoint.approval) return;
    const contacted = new Set([...deliveries.map((d) => d.approver), ...(checkpoint.approval?.approved ?? [])]);
    const recipients = step.approvers.filter((email) => !contacted.has(email));
    if (!recipients.length) return;
    this.enqueue(async () => {
      if (!this.current(request.target)) return;
      const notes = await this.channel.notify(request, recipients, (approver, address) => {
        const delivery = { approver, provider: this.channel.provider, address };
        deliveries.push(delivery);
        const current = this.current(request.target);
        if (!current?.checkpoint) return;
        (current.checkpoint.deliveries ??= []).push(delivery);
        this.store.put(current);
      }, cancel.signal);
      const current = this.current(request.target);
      if (!current || !notes.length) return;
      for (const text of notes) {
        current.events.push({ id: randomUUID(), time: new Date().toISOString(), stepId: current.stepId, text: text.slice(0, 350) });
      }
      this.store.put(current);
    });
  }

  private current({ agentId, runId, checkpointId }: Target) {
    const run = this.store.get(agentId);
    if (run?.id === runId && run.status === "awaiting-input" && run.checkpoint?.id === checkpointId) return run;
  }

  private async respond(reply: ApprovalReply) {
    const { address, choice } = reply;
    // A Slack button keeps the original agent ID when the same checkpoint moves.
    const pending = this.pending.get(reply.target.runId);
    const target = pending?.request.target.checkpointId === reply.target.checkpointId
      ? pending.request.target : reply.target;
    const run = this.current(target);
    const step = run?.workflow.steps.find(({ id }) => id === run.stepId);
    if (!run || !pending || step?.kind !== "checkpoint" || pending.request.target.checkpointId !== target.checkpointId) {
      const saved = this.store.get(target.agentId);
      if (saved?.id !== target.runId) {
        // A different daemon may own this run. Leave its buttons usable.
        return reply.reject("This host could not record your answer. If the workflow is still waiting, try the button again.");
      }
      const receipt = Object.values(saved.approvalReceipts).find((entry) => entry.checkpointId === target.checkpointId);
      if (!receipt) await this.channel.update(undefined, [address], outcome());
      return;
    }

    let approver: string | undefined;
    try {
      const delivery = pending.deliveries.find((item) => isDeepStrictEqual(item.address, address));
      // Older first-response requests have no saved delivery address.
      const candidates = delivery ? [delivery.approver] : run.checkpoint?.deliveries ? [] : step.approvers ?? [];
      approver = await reply.identify(candidates);
      if (!approver) return reply.reject("You are not an approver for this step.");
      if (run.checkpoint?.approval?.approved.includes(approver)) return;
      if (!pending.deliveries.some((d) => d.approver === approver)) {
        pending.deliveries.push({ approver, address, provider: this.channel.provider });
      }
      await this.answer({ ...target, source: this.channel.provider, choice, approver });
    } catch (error) {
      return reply.reject(`Your answer was not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
    const votes = this.current(target)?.checkpoint?.approval;
    if (votes?.approved.includes(approver)) {
      await this.channel.update(pending.request, [address],
        `Your approval was recorded. ${votes.approved.length} of ${votes.required.length} approved.`);
    }
  }
}
