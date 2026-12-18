import { readFileSync, statSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";
import { approvalTarget, type ApprovalChannel, type ApprovalReply, type ApprovalRequest } from "./approvals.ts";

export type SlackTokens = { bot: string; app: string };
const addressSchema = z.object({ channel: z.string(), ts: z.string() });
export interface SlackSocket {
  send(data: string): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
}
interface Options {
  tokens: () => SlackTokens | undefined | Promise<SlackTokens | undefined>;
  request?: typeof fetch;
  socket?: (url: string) => SlackSocket;
  api?: string;
}

const approve = "workflows_approve";
const decline = "workflows_decline";
const envelopeSchema = z.object({ envelope_id: z.string().optional(), type: z.string().optional(), payload: z.unknown().optional() });
const clickSchema = z.object({
  type: z.literal("block_actions"),
  user: z.object({ id: z.string() }),
  container: z.object({ channel_id: z.string(), message_ts: z.string() }),
  actions: z.array(z.object({ action_id: z.string(), value: z.string().optional() })),
});
type Click = z.output<typeof clickSchema>;

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const plain = (text: string, max: number) => ({ type: "plain_text", text: clip(text, max), emoji: false });
const section = (text: string) => ({ type: "section", text: plain(text, 2900) });
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

function blocksFor(request: ApprovalRequest) {
  return [{ type: "header", text: plain(`${request.title}: approval needed`, 150) }, section(request.question)];
}

/** Slack needs a bot token to send messages and an app token to receive button clicks. */
export function slackTokens(files: Array<string | undefined>, env: Record<string, string | undefined> = process.env): SlackTokens | undefined {
  let file: Record<string, string | undefined> = {};
  for (const path of files) {
    if (!path) continue;
    try {
      if (statSync(path).size <= 1_000_000) file = { ...parseEnv(readFileSync(path, "utf8")), ...file };
    } catch {
      // A missing env file leaves Slack approvals off.
    }
  }
  const bot = (env.SLACK_BOT_TOKEN ?? file.SLACK_BOT_TOKEN)?.trim();
  const app = (env.SLACK_APP_TOKEN ?? file.SLACK_APP_TOKEN)?.trim();
  return bot && app ? { bot, app } : undefined;
}

function defaultSocket(url: string) {
  const Socket = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;
  if (!Socket) throw new Error("Slack approvals need Node 22 or newer on the Paseo daemon.");
  return new Socket(url) as SlackSocket;
}

/**
 * Asks a checkpoint's approvers in Slack and takes their answer from the message's buttons.
 * Clicks arrive over a connection this process opens to Slack, so the machine needs no public address.
 */
export class SlackChannel implements ApprovalChannel {
  readonly provider = "slack";
  private readonly options: Options;
  private onReply?: (reply: ApprovalReply) => void;
  private socket: SlackSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private delay = 1000;
  private closed = false;

  constructor(options: Options) {
    this.options = options;
  }

  async start(receive: (reply: ApprovalReply) => void) {
    this.onReply = receive;
    await this.listen();
  }

  private async listen(replace = false) {
    try {
      const tokens = await this.options.tokens();
      if (tokens) await this.connect(tokens, replace);
      this.delay = 1000;
    } catch (error) {
      this.reconnectLater();
      console.error(`[workflows] Slack: ${reason(error)}`);
    }
  }

  close() {
    this.closed = true;
    this.onReply = undefined;
    clearTimeout(this.retry);
    this.socket?.close();
    this.socket = null;
  }

  async notify(request: ApprovalRequest, recipients: string[], delivered: (email: string, address: Record<string, string>) => void) {
    try {
      const tokens = await this.options.tokens();
      if (!tokens) return ["Slack approvals are off. Add SLACK_BOT_TOKEN and SLACK_APP_TOKEN to the Workflows env file."];
      await this.connect(tokens);
      const { target, question } = request;
      const blocks = [
        ...blocksFor(request),
        { type: "context", elements: [plain(`Step: ${request.step} · Agent: ${request.agent}`, 150)] },
        ...(request.requireEveryone ? [section("Everyone must approve before the workflow can continue.")] : []),
        request.collectsInputs ? section("This approval collects extra details. Answer it in Paseo.") : {
          type: "actions",
          elements: [
            { type: "button", action_id: approve, style: "primary", text: plain("Approve", 75), value: JSON.stringify(target) },
            { type: "button", action_id: decline, style: "danger", text: plain("Decline", 75), value: JSON.stringify(target) },
          ],
        },
      ];
      const deliveries = await Promise.allSettled(recipients.map(async (email) => {
        const user = await this.user(tokens, email);
        if (!user) return false;
        const posted = await this.call(tokens.bot, "chat.postMessage", {
          channel: user, text: clip(`${request.title} is waiting for your approval: ${question}`, 300), blocks: JSON.stringify(blocks),
        });
        delivered(email, addressSchema.parse(posted));
        return true;
      }));
      const sent: string[] = [];
      const missing: string[] = [];
      const failed: string[] = [];
      deliveries.forEach((result, index) => {
        const email = recipients[index];
        if (result.status === "rejected") failed.push(`${email} (${reason(result.reason)})`);
        else if (result.value) sent.push(email);
        else missing.push(email);
      });
      const notes = [
        sent.length ? `Asked ${sent.join(", ")} in Slack.` : "",
        missing.length ? `No Slack account for ${missing.join(", ")}.` : "",
      ].filter(Boolean).join(" ");
      return [notes, failed.length ? `Could not send the Slack approval to ${failed.join(", ")}.` : ""].filter(Boolean);
    } catch (error) {
      return [`Slack could not be reached: ${reason(error)}`];
    }
  }

  private clicked(click: Click) {
    const action = click.actions.find(({ action_id }) => action_id === approve || action_id === decline);
    let value: unknown;
    try {
      value = JSON.parse(action?.value ?? "");
    } catch {
      return;
    }
    const target = approvalTarget.safeParse(value);
    if (!action || !target.success) return;
    const address = { channel: click.container.channel_id, ts: click.container.message_ts };
    this.onReply?.({
      target: target.data, address, choice: action.action_id === approve ? "approved" : "declined",
      identify: async (approvers) => {
        const tokens = await this.options.tokens();
        if (!tokens) throw new Error("Slack is unavailable.");
        for (const email of approvers) {
          if (await this.user(tokens, email) === click.user.id) return email;
        }
      },
      reject: async (text) => {
        const tokens = await this.options.tokens();
        if (tokens) await this.call(tokens.bot, "chat.postMessage", { channel: address.channel, text: clip(text, 300) });
      },
    });
  }

  async update(request: ApprovalRequest | undefined, addresses: Record<string, string>[], text: string) {
    if (!addresses.length) return;
    const tokens = await this.options.tokens();
    if (!tokens) return;
    const blocks = [...(request ? blocksFor(request) : []), section(text)];
    await Promise.all(addresses.map(async (address) => {
      const { channel, ts } = addressSchema.parse(address);
      await this.call(tokens.bot, "chat.update", {
        channel, ts, text, blocks: JSON.stringify(blocks),
      }).catch((error) => console.error(`[workflows] Slack: ${reason(error)}`));
    }));
  }

  private async user(tokens: SlackTokens, email: string) {
    // An email may have changed owners while the request was waiting.
    const found = await this.call(tokens.bot, "users.lookupByEmail", { email }, "users_not_found");
    const id = z.object({ user: z.object({ id: z.string() }) }).safeParse(found);
    if (!id.success) return null;
    return id.data.user.id;
  }

  private async connect(tokens: SlackTokens, replace = false) {
    if (this.closed || (this.socket && !replace)) return;
    const opened = await this.call(tokens.app, "apps.connections.open");
    if (this.closed || (this.socket && !replace)) return;
    const previous = this.socket;
    const socket = (this.options.socket ?? defaultSocket)(String(opened.url));
    socket.onmessage = (event) => this.receive(socket, event.data);
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.reconnectLater();
    };
    this.socket = socket;
    previous?.close();
  }

  private reconnectLater() {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.listen();
    }, this.delay);
    this.retry.unref?.();
    this.delay = Math.min(this.delay * 2, 30000);
  }

  private receive(socket: SlackSocket, data: unknown) {
    let message;
    try {
      message = envelopeSchema.parse(JSON.parse(String(data)));
    } catch {
      return;
    }
    // Slack resends an event that is not acknowledged within three seconds.
    if (message.envelope_id) socket.send(JSON.stringify({ envelope_id: message.envelope_id }));
    if (message.type === "disconnect") return this.listen(true);
    const click = message.type === "interactive" ? clickSchema.safeParse(message.payload) : undefined;
    if (click?.success) this.clicked(click.data);
  }

  private async call(token: string, method: string, args: Record<string, string> = {}, allowed?: string) {
    const request = this.options.request ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const response = await request(`${this.options.api ?? "https://slack.com/api"}/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(args).toString(), redirect: "error", signal: controller.signal,
    }).catch(() => { throw new Error(`Slack ${method} request did not complete.`); }).finally(() => clearTimeout(timer));
    const body = z.object({ ok: z.boolean(), error: z.string().optional() }).loose()
      .safeParse(await response.json().catch(() => undefined));
    if (!body.success) throw new Error(`Slack ${method} returned HTTP ${response.status}.`);
    if (!body.data.ok && body.data.error !== allowed) throw new Error(`Slack ${method} failed: ${body.data.error ?? "unknown error"}.`);
    return body.data as Record<string, unknown>;
  }
}
