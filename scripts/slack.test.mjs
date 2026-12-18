import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOptionsSchema, runSummarySchema, storedRunSchema } from "../shared/run.ts";
import { workflowSchema } from "../shared/workflow.ts";
import { Runner } from "../server/runner.ts";
import { ApprovalService } from "../server/approvals.ts";
import { SlackChannel, slackTokens } from "../server/slack.ts";
import { Store } from "../server/store.ts";

const agentId = "sandbox-agent";
const position = { x: 0, y: 0 };
const tokens = { bot: "test-bot-token", app: "test-app-token" };

function release(checkpoint = {}, steps = []) {
  return workflowSchema.parse({
    id: "release", title: "Release", defaultRetries: 1,
    inputs: [{ name: "version", label: "Version" }],
    steps: [
      { id: "start", kind: "start", title: "Start", position, next: "approve" },
      {
        id: "approve", kind: "checkpoint", title: "Approve release", position, message: "Release {{input.version}}?",
        approved: "end", declined: "end", approvers: ["ada@example.com", "bob@example.com"], ...checkpoint,
      },
      ...steps,
      { id: "end", kind: "end", title: "End", position },
    ],
  });
}

/** A stand-in for Slack's Web API and Socket Mode connection. */
function fakeSlack(users = { "ada@example.com": "U-ADA", "bob@example.com": "U-BOB" }, beforePost) {
  const calls = [];
  const sockets = [];
  let sent = 0;
  return {
    calls, sockets,
    named: (method) => calls.filter((call) => call.method === method),
    async request(url, init) {
      const method = String(url).split("/").pop();
      const args = Object.fromEntries(new URLSearchParams(init.body ?? ""));
      calls.push({ method, token: init.headers.Authorization.replace("Bearer ", ""), args });
      const reply = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
      if (method === "apps.connections.open") return reply({ ok: true, url: "wss://slack.test/socket" });
      if (method === "users.lookupByEmail") {
        const id = users[args.email];
        return reply(id ? { ok: true, user: { id } } : { ok: false, error: "users_not_found" });
      }
      if (method === "chat.postMessage") {
        const channel = `D-${args.channel}`;
        const ts = String(++sent);
        Object.assign(calls.at(-1), { channel, ts });
        if (beforePost) await beforePost(args);
        return reply({ ok: true, channel, ts });
      }
      return reply({ ok: true });
    },
    socket(url) {
      const socket = { url, sent: [], closed: false, send(data) { this.sent.push(JSON.parse(data)); }, close() { this.closed = true; } };
      sockets.push(socket);
      return socket;
    },
    /** Deliver a button click the way Slack does over Socket Mode. */
    click(message, action, user) {
      const buttons = JSON.parse(message.args.blocks).find(({ type }) => type === "actions").elements;
      const button = buttons.find(({ action_id }) => action_id === action);
      sockets.at(-1).onmessage({ data: JSON.stringify({
        envelope_id: "envelope-1", type: "interactive",
        payload: {
          type: "block_actions", user: { id: user },
          container: { channel_id: message.channel, message_ts: message.ts },
          actions: [{ action_id: button.action_id, value: button.value }],
        },
      }) });
    },
  };
}

function fixture(t, { workflow = release(), configured = tokens, users, beforePost, channel } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "workflows-slack-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new Store(directory);
  const api = fakeSlack(users, beforePost);
  const agent = {
    async snapshot() { return { turnId: null, blocked: false, title: "Release agent" }; },
    async latestTurn() { return null; },
    async send() {},
  };
  const connect = () => {
    const notifications = channel ?? new SlackChannel({ tokens: () => configured, request: api.request, socket: api.socket });
    const approvals = new ApprovalService(store, notifications, ({ source, approver, ...reply }) =>
      runner.answerCheckpoint({ ...reply, response: "" }, agent, source, approver));
    const runner = new Runner(approvals.watch(), { async decide() { return { outcomeId: "pass" }; }, async corrections() { return ""; } });
    approvals.start(store.currentRuns());
    t.after(() => { runner.close(); approvals.close(); });
    return { runner, approvals };
  };
  const { runner, approvals } = connect();
  const start = () => runner.start(workflow, runOptionsSchema.parse({ workflowId: workflow.id, agentId, inputs: { version: "1.2" } }), agent);
  const events = () => store.get(agentId).events.map(({ text }) => text);
  return { store, api, agent, approvals, runner, start, events, connect };
}

test("a checkpoint step accepts a list of approver emails", () => {
  const step = release().steps.find(({ kind }) => kind === "checkpoint");
  assert.deepEqual(step.approvers, ["ada@example.com", "bob@example.com"]);
  assert.throws(() => release({ approvers: ["not an email"] }));
});

test("Slack tokens come from the daemon environment or the env file", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflows-slack-env-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, ".env");
  writeFileSync(file, "SLACK_BOT_TOKEN=from-file-bot\nSLACK_APP_TOKEN=from-file-app\n");
  assert.deepEqual(slackTokens([undefined, file], {}), { bot: "from-file-bot", app: "from-file-app" });
  assert.deepEqual(slackTokens([], { SLACK_BOT_TOKEN: "env-bot", SLACK_APP_TOKEN: "env-app" }), { bot: "env-bot", app: "env-app" });
  assert.equal(slackTokens([], {}), undefined);
  writeFileSync(file, "SLACK_BOT_TOKEN=only-one\n");
  assert.equal(slackTokens([undefined, file], {}), undefined);
});

test("a run that reaches a checkpoint asks each approver in Slack", async (t) => {
  const { api, approvals, start, events } = fixture(t);
  await start();
  await approvals.idle();

  const messages = api.named("chat.postMessage");
  assert.deepEqual(messages.map(({ args }) => args.channel), ["U-ADA", "U-BOB"]);
  assert.ok(messages.every(({ token }) => token === tokens.bot));
  const blocks = JSON.parse(messages[0].args.blocks);
  assert.match(JSON.stringify(blocks), /Release 1\.2\?/);
  assert.deepEqual(blocks.find(({ type }) => type === "actions").elements.map(({ action_id }) => action_id),
    ["workflows_approve", "workflows_decline"]);
  assert.equal(api.named("apps.connections.open")[0].token, tokens.app);
  assert.equal(api.sockets.length, 1);
  assert.ok(events().includes("Asked ada@example.com, bob@example.com in Slack."));
});

test("Slack requests and updates redact sensitive input values", async (t) => {
  const workflow = release({ message: "Rotate {{input.secret}} for this release?" });
  workflow.inputs.push({ name: "secret", label: "Secret" });
  const { runner, agent, api, approvals } = fixture(t, { workflow });
  await runner.start(workflow, runOptionsSchema.parse({
    workflowId: workflow.id, agentId, inputs: { version: "1.2", secret: "sensitive-value" },
  }), agent);
  await approvals.idle();
  api.click(api.named("chat.postMessage")[0], "workflows_approve", "U-ADA");
  await approvals.idle();
  for (const method of ["chat.postMessage", "chat.update"]) {
    assert.equal(api.named(method).length, 2);
    assert.doesNotMatch(JSON.stringify(api.named(method)), /sensitive-value/);
    assert.match(api.named(method)[0].args.blocks, /Rotate \[redacted\]/);
  }
});

test("clicking Approve in Slack continues the run and records who approved", async (t) => {
  const { api, approvals, store, start } = fixture(t);
  await start();
  await approvals.idle();
  api.click(api.named("chat.postMessage")[0], "workflows_approve", "U-ADA");
  await approvals.idle();

  const run = store.get(agentId);
  assert.equal(run.status, "completed");
  assert.deepEqual(api.sockets[0].sent, [{ envelope_id: "envelope-1" }]);
  const receipt = run.approvalReceipts.approve;
  assert.equal(receipt.source, "slack");
  assert.equal(receipt.approver, "ada@example.com");
  assert.equal(receipt.choice, "approved");
  assert.ok(run.events.some(({ text }) => text === "ada@example.com approved the checkpoint in Slack."));
  const updates = api.named("chat.update");
  assert.deepEqual(updates.map(({ args }) => args.channel).sort(), ["D-U-ADA", "D-U-BOB"]);
  assert.ok(updates.every(({ args }) => /Approved by ada@example\.com/.test(args.blocks) && !/workflows_approve/.test(args.blocks)));
});

test("requiring everyone sends both requests and keeps the merge gated after one approval", async (t) => {
  const workflow = release({ requireEveryone: true, approved: "merge" }, [
    { id: "merge", kind: "agent", title: "Merge", input: "Merge it.", mode: "send", position, next: "end" },
  ]);
  const { api, approvals, store, start, runner, agent } = fixture(t, { workflow });
  const sent = [];
  agent.send = async (prompt) => { sent.push(prompt); };
  const run = await start();
  await approvals.idle();

  const [ada, bob] = api.named("chat.postMessage");
  assert.deepEqual([ada.args.channel, bob.args.channel], ["U-ADA", "U-BOB"]);
  assert.match(ada.args.blocks, /Everyone must approve/);
  assert.match(bob.args.blocks, /Everyone must approve/);
  const reply = { agentId, runId: run.id, checkpointId: run.checkpoint.id, choice: "approved", response: "" };
  await assert.rejects(runner.answerCheckpoint(reply, agent, "paseo-client"), /listed approver/);
  api.click(ada, "workflows_approve", "U-ADA");
  api.click(ada, "workflows_approve", "U-ADA");
  await approvals.idle();

  const waiting = store.get(agentId);
  assert.equal(waiting.status, "awaiting-input");
  assert.equal(waiting.checkpoint.id, run.checkpoint.id);
  assert.deepEqual(waiting.checkpoint.approval.approved, ["ada@example.com"]);
  assert.equal(waiting.approvalReceipts.approve, undefined);
  assert.deepEqual(sent, []);
  assert.deepEqual(api.named("chat.update").map(({ args }) => args.channel), ["D-U-ADA"]);
  assert.match(api.named("chat.update")[0].args.blocks, /1 of 2 approved/);

  api.click(bob, "workflows_approve", "U-BOB");
  await approvals.idle();

  const merged = store.get(agentId);
  assert.equal(merged.stepId, "merge");
  assert.deepEqual(sent, ["Release · Merge\n\nMerge it."]);
  assert.deepEqual(merged.approvalReceipts.approve.approvedBy, ["ada@example.com", "bob@example.com"]);
  assert.deepEqual(api.named("chat.update").slice(-2).map(({ args }) => args.channel).sort(), ["D-U-ADA", "D-U-BOB"]);
  assert.ok(api.named("chat.update").slice(-2).every(({ args }) => /Approved by everyone/.test(args.blocks)));
});

test("Slack sends the second request while the first is still in flight", { timeout: 2000 }, async (t) => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const { start, approvals, api } = fixture(t, {
    workflow: release({ requireEveryone: true }),
    beforePost: ({ channel }) => channel === "U-ADA" ? first.promise : second.resolve(),
  });
  t.after(() => first.resolve());
  await start();
  await second.promise;
  assert.equal(api.named("chat.postMessage").length, 2);
  first.resolve();
  await approvals.idle();
});

test("a saved Slack vote and both message addresses survive a restart", async (t) => {
  const { start, approvals, runner, store, api, connect } = fixture(t, { workflow: release({ requireEveryone: true }) });
  await start();
  await approvals.idle();
  const [ada, bob] = api.named("chat.postMessage");
  api.click(ada, "workflows_approve", "U-ADA");
  await approvals.idle();

  runner.close();
  approvals.close();
  const fresh = connect();
  await fresh.approvals.idle();
  assert.equal(api.named("chat.postMessage").length, 2);

  api.click(bob, "workflows_approve", "U-BOB");
  await fresh.approvals.idle();
  const run = store.get(agentId);
  assert.equal(run.status, "completed");
  assert.deepEqual(run.approvalReceipts.approve.approvedBy, ["ada@example.com", "bob@example.com"]);
  assert.deepEqual(api.named("chat.update").slice(-2).map(({ args }) => args.channel).sort(), ["D-U-ADA", "D-U-BOB"]);
});

test("reads a pending approval saved before notifications were separated from Slack", async (t) => {
  const { start, approvals, store } = fixture(t, { workflow: release({ requireEveryone: true }) });
  await start();
  await approvals.idle();
  const run = store.get(agentId);
  const legacy = {
    id: run.checkpoint.id, message: run.checkpoint.message,
    slackApproval: { required: ["ada@example.com", "bob@example.com"], approved: ["bob@example.com"] },
    slackMessages: [{ approver: "bob@example.com", channel: "D-U-BOB", ts: "2" }],
  };
  const saved = storedRunSchema.parse({ ...run, checkpoint: legacy });
  assert.deepEqual(saved.checkpoint.approval, legacy.slackApproval);
  assert.deepEqual(saved.checkpoint.deliveries, [
    { approver: "bob@example.com", provider: "slack", address: { channel: "D-U-BOB", ts: "2" } },
  ]);
  const summary = runSummarySchema.parse(saved);
  assert.deepEqual(summary.checkpoint.approval, legacy.slackApproval);
  assert.equal(summary.checkpoint.deliveries, undefined);
});

test("the approval service retries only missing deliveries and keeps votes across restarts", async (t) => {
  const batches = [];
  const updates = [];
  const channel = {
    provider: "slack",
    async start(receive) { this.receive = receive; },
    close() {},
    async notify(request, recipients, delivered) {
      batches.push(recipients);
      // Only the first delivery succeeds before the restart.
      delivered(recipients[0], { id: recipients[0] });
      return [];
    },
    async update(request, addresses) { updates.push(addresses); },
  };
  const { start, runner, approvals, connect, store } = fixture(t, { workflow: release({ requireEveryone: true }), channel });
  const run = await start();
  const approve = (email) => channel.receive({
    target: { agentId, runId: run.id, checkpointId: run.checkpoint.id },
    address: { id: email }, choice: "approved", identify: async () => email, reject: assert.fail,
  });
  await approvals.idle();
  approve("ada@example.com");
  await approvals.idle();
  runner.close();
  approvals.close();
  const fresh = connect();
  await fresh.approvals.idle();
  assert.deepEqual(batches, [["ada@example.com", "bob@example.com"], ["bob@example.com"]]);
  assert.equal(store.get(agentId).status, "awaiting-input");
  approve("bob@example.com");
  await fresh.approvals.idle();
  assert.equal(store.get(agentId).status, "completed");
  assert.deepEqual(updates.at(-1), [{ id: "ada@example.com" }, { id: "bob@example.com" }]);
});

test("the shared approval policy checks membership independently of Slack", async (t) => {
  for (const requireEveryone of [false, true]) {
    const { start, runner, agent, approvals, store } = fixture(t, { workflow: release({ requireEveryone }) });
    const run = await start();
    await approvals.idle();
    const reply = { agentId, runId: run.id, checkpointId: run.checkpoint.id, choice: "approved", response: "" };
    await assert.rejects(runner.answerCheckpoint(reply, agent, "slack", "outsider@example.com"), /approver/);
    assert.equal(store.get(agentId).status, "awaiting-input");
  }
});

test("a first-response checkpoint restores its deliveries without asking people twice", async (t) => {
  const { start, approvals, runner, store, api, connect } = fixture(t);
  await start();
  await approvals.idle();
  runner.close();
  approvals.close();
  const fresh = connect();
  await fresh.approvals.idle();
  assert.equal(api.named("chat.postMessage").length, 2);
  api.click(api.named("chat.postMessage")[1], "workflows_approve", "U-BOB");
  await fresh.approvals.idle();
  assert.equal(store.get(agentId).status, "completed");
  assert.equal(api.named("chat.update").length, 2);
});

test("one Slack decline still takes the decline path when everyone is required", async (t) => {
  const workflow = release({ requireEveryone: true, approved: "merge" }, [
    { id: "merge", kind: "agent", title: "Merge", input: "Merge it.", mode: "send", position, next: "end" },
  ]);
  const { api, approvals, store, start, agent } = fixture(t, { workflow });
  const sent = [];
  agent.send = async (prompt) => { sent.push(prompt); };
  await start();
  await approvals.idle();
  const [ada, bob] = api.named("chat.postMessage");
  api.click(ada, "workflows_approve", "U-ADA");
  api.click(bob, "workflows_decline", "U-BOB");
  await approvals.idle();

  const run = store.get(agentId);
  assert.equal(run.status, "completed");
  assert.deepEqual(sent, []);
  assert.equal(run.approvalReceipts.approve.choice, "declined");
  assert.deepEqual(run.approvalReceipts.approve.approvedBy, ["ada@example.com"]);
  assert.ok(api.named("chat.update").slice(-2).every(({ args }) => /Declined by bob@example.com/.test(args.blocks)));
});

test("clicking Decline in Slack follows the declined route", async (t) => {
  const { api, approvals, store, start } = fixture(t);
  await start();
  await approvals.idle();
  api.click(api.named("chat.postMessage")[1], "workflows_decline", "U-BOB");
  await approvals.idle();

  const receipt = store.get(agentId).approvalReceipts.approve;
  assert.equal(receipt.choice, "declined");
  assert.equal(receipt.approver, "bob@example.com");
  assert.match(api.named("chat.update")[0].args.blocks, /Declined by bob@example\.com/);
});

test("the person clicking must still own the listed email", async (t) => {
  const users = { "ada@example.com": "U-ADA", "bob@example.com": "U-BOB" };
  const { api, approvals, store, start } = fixture(t, { users });
  await start();
  await approvals.idle();
  users["ada@example.com"] = "U-REPLACEMENT";
  api.click(api.named("chat.postMessage")[0], "workflows_approve", "U-ADA");
  await approvals.idle();
  assert.equal(store.get(agentId).status, "awaiting-input");
  assert.match(api.named("chat.postMessage").at(-1).args.text, /not an approver/);
});

test("a click from someone who is not an approver changes nothing", async (t) => {
  const { api, approvals, store, start } = fixture(t);
  await start();
  await approvals.idle();
  const before = api.named("chat.postMessage").length;
  api.click(api.named("chat.postMessage")[0], "workflows_approve", "U-MALLORY");
  await approvals.idle();

  assert.equal(store.get(agentId).status, "awaiting-input");
  assert.equal(api.named("chat.update").length, 0);
  const refusal = api.named("chat.postMessage").slice(before);
  assert.equal(refusal.length, 1);
  assert.match(refusal[0].args.text, /not an approver/);
});

test("answering in Paseo closes the Slack messages", async (t) => {
  const { api, approvals, store, runner, agent, start } = fixture(t);
  const run = await start();
  await approvals.idle();
  await runner.answerCheckpoint({ agentId, runId: run.id, checkpointId: run.checkpoint.id, choice: "approved", response: "" }, agent, "paseo-client");
  await approvals.idle();

  assert.equal(store.get(agentId).status, "completed");
  const updates = api.named("chat.update");
  assert.equal(updates.length, 2);
  assert.ok(updates.every(({ args }) => /Approved in Paseo/.test(args.blocks) && !/workflows_approve/.test(args.blocks)));
});

test("a stale Slack button reports that the approval is closed", async (t) => {
  const { api, approvals, store, runner, start } = fixture(t);
  const run = await start();
  await approvals.idle();
  runner.stop(agentId, run.id);
  await approvals.idle();
  const updates = api.named("chat.update").length;
  api.click(api.named("chat.postMessage")[0], "workflows_approve", "U-ADA");
  await approvals.idle();

  assert.equal(store.get(agentId).status, "stopped");
  assert.equal(updates, 2);
  assert.match(api.named("chat.update").at(-1).args.blocks, /no longer waiting/);
});

test("a run without Slack tokens says so in its log and sends nothing", async (t) => {
  const { api, approvals, store, start, events } = fixture(t, { configured: null });
  await start();
  await approvals.idle();

  assert.equal(api.calls.length, 0);
  assert.equal(store.get(agentId).status, "awaiting-input");
  assert.ok(events().some((text) => /SLACK_BOT_TOKEN/.test(text)));
});

test("an approver with no Slack account is named in the run log", async (t) => {
  const { api, approvals, start, events } = fixture(t, { users: { "ada@example.com": "U-ADA" } });
  await start();
  await approvals.idle();

  assert.deepEqual(api.named("chat.postMessage").map(({ args }) => args.channel), ["U-ADA"]);
  assert.ok(events().includes("Asked ada@example.com in Slack. No Slack account for bob@example.com."));
});

test("a checkpoint without approvers stays out of Slack", async (t) => {
  const { api, approvals, start } = fixture(t, { workflow: release({ approvers: undefined }) });
  await approvals.idle();
  const startupCalls = api.calls.length;
  await start();
  await approvals.idle();
  assert.equal(api.calls.length, startupCalls);
});

test("a checkpoint that collects extra fields is sent without buttons", async (t) => {
  const inputSchema = { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] };
  const { api, approvals, start } = fixture(t, { workflow: release({ inputSchema }) });
  await start();
  await approvals.idle();

  const blocks = api.named("chat.postMessage")[0].args.blocks;
  assert.doesNotMatch(blocks, /workflows_approve/);
  assert.match(blocks, /Answer it in Paseo/);
});

test("Slack asks to reconnect and the connection is replaced", async (t) => {
  const { api, approvals, start } = fixture(t);
  await start();
  await approvals.idle();
  await api.sockets[0].onmessage({ data: JSON.stringify({ type: "disconnect", reason: "refresh_requested" }) });
  await approvals.idle();

  assert.equal(api.sockets.length, 2);
  assert.equal(api.sockets[0].closed, true);
});
