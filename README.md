# Workflows for Paseo

Workflows turns a repeatable process into a graph of steps for Paseo agents. Send instructions, run independent tasks in parallel, check the results, and pause for approval before continuing. Save the graph and reuse it in another agent session.

![The Workflows builder shows a Pass path to End and a Fail path that retries the agent in a loop.](assets/workflows.png)

## Install

Use Paseo app 0.20.2 or newer and daemon 0.19.1 or newer. The daemon needs `npm` to build the editor during installation. Enable plugins in the Paseo host settings before installing.

```sh
paseo plugin install git:abrookins/paseo-workflows
```

Open the plugin’s **OpenAI** settings in Paseo. Enter the path to a `.env` file on the daemon host with an `OPENAI_API_KEY` value, then select **Verify and save**.

The daemon can also supply credentials. Workflows checks the daemon’s `OPENAI_API_KEY` first, then the file named by `WORKFLOWS_OPENAI_ENV_FILE`, then the file you saved in the plugin settings. Luna uses these credentials for workflow decisions. Your coding agent uses the provider and credentials configured for its Paseo session.

## Build a workflow

Open **Workflows** in the sidebar or **Workflow library** in the workspace explorer. Choose **New workflow**, add steps, and connect each route to its next step. Use **Auto-arrange** to lay out the graph and **Undo** or **Redo** to adjust your draft. Select **Save workflow** when it is ready.

| Step | What it does |
| --- | --- |
| **Start** | Sets the default entry point. |
| **Agent** | Sends instructions to the session’s agent or observes a turn without sending a prompt. |
| **Delegate** | Starts a child agent and advances immediately. Use consecutive Delegate steps to launch independent work in parallel. |
| **Wait for results** | Waits for the selected delegates and makes their validated results available to later steps. |
| **For each** | Repeats a set of steps for every item in a list. |
| **Decision** | Asks OpenAI Luna to judge the completed turn against your instructions. Each named outcome follows its own route. |
| **Retry** | Sends a follow-up using your instructions or corrections from Luna. Set a retry limit and an optional route to take when the limit is reached. |
| **Checkpoint** | Pauses for you to approve or decline. Each choice has its own route. You can also collect typed values with an input schema. |
| **End** | Completes the run. |

For a review workflow, send the same change to two delegates with different review criteria. Collect both results, then have the main agent reconcile them. A Decision can route incomplete work to a Retry. A Checkpoint can hold any publishing step until you approve it.

### Pass data between steps

- Use **Workflow settings** → **Run inputs** for values you supply at the start. Add named text inputs or paste an OpenAPI 3.1 object schema for typed values and defaults. Use `{{input.revision}}` in a prompt to insert an input named `revision`.
- Add an **Output schema** to an Agent or Delegate step to require a typed result. Workflows gives the agent the schema and asks it to end its reply with a fenced JSON block. If validation fails and a retry is available, Workflows sends the error and the expected schema. Use **Result names** for string fields. Use `{{step.inspect.status}}` to insert the `status` result from a step with ID `inspect`.
- Use `{{step.publish.choice}}` for a checkpoint’s `approved` or `declined` value. Use `{{approval.publish}}` for its structured receipt, which records the choice, requested scope, response, and run and checkpoint identifiers. Replace `publish` with the checkpoint’s step ID.

### Repeat steps for each item

A **For each** step repeats the steps on its **Each item** route once for every item in a list, in order. Connect the last repeated step back to the For each step, and connect **Done** to the step that runs after the list is finished.

Set **List to repeat over** to a run input such as `input.services` or to an earlier step’s result such as `step.find.services`. The value can be a list, or text with one item per line. Reference the current item as `{{step.<id>.item}}`, with `{{step.<id>.index}}` and `{{step.<id>.total}}` for progress.

A Checkpoint among the repeated steps asks for one approval per item. Route **Decline** back to the For each step to skip that item and continue. Results, approvals and retries from one item are cleared before the next item starts. A run repeats over at most 100 items.

Turn on **Run items in parallel** to give each item its own child agent. Connect **Each item** to one Delegate step that routes back to the For each step, and set **Items at once** from 1 to 20. A failed item is retried up to the Delegate’s retry limit and does not stop the other items. When the list is finished, `{{step.<id>.results}}` holds one entry per item with its `value`, `status` and the Delegate’s results. Repeat over that list with a second For each step to approve the items one by one, reading fields such as `{{step.<id>.item.value}}`.

### Preview a workflow

Use **Preview** to check where a choice leads before you run a workflow. Select a starting step and click **Start preview**. The graph highlights the current step.

- At an agent step, choose **Simulate reply** to move on as if the agent had replied.
- At a decision, pick an outcome. At a checkpoint, try approving or declining. Use **Back** to explore a different path.
- Review **Path so far** to see which steps ran in the simulation. **Reset preview** clears the path.

Preview does not call an agent or judge, contact approvers, or save a run. It walks a sequential list once and simulates delegated work. Use a real run to test the actual prompts, results and integrations.

## Run a workflow

1. Open an agent session and select **Run workflow** above the message box. If the button shows a previous run’s status, select it to start another run.
2. Choose a saved workflow and fill in its required inputs. Use **Change starting step** to enter at a later step.
3. Check the first step shown above **Start workflow**, then press that button. On a busy agent, the session menu observes the current turn. A Decision or an observing Agent step can wait for your next message.

In the editor, **Run** opens setup. Choose an agent, fill in the inputs and press **Start workflow** at the bottom of the panel.

Use `/workflows <name or ID>` to open the builder from a workspace. Use `/workflow-run <name or ID>` to open run setup for the current agent. The run panel lets you choose **Start at**, **Start silently**, and **Include shell output excerpts**. A silent start on an idle agent waits for the next turn.

The Command Center offers **Open Workflows tab** and **Run a workflow on this agent**. Both actions have configurable keyboard shortcuts.

### Pause, resume or cancel

The button above the message box shows the workflow status, even with the menu closed. Select **Workflow running** to see the name and current step or to pause the run. **Awaiting message** means the workflow waits for you to send a chat message. Select **Workflow paused** to resume. **Workflow ended** means the run reached an End step. Select it to see the last decision, if there was one.

Select **View live workflow** to follow this run in a separate tab. The diagram uses the version that started the run. Select an earlier event to inspect it and **Follow live** to return to the latest step.

In the editor, select **Run** and choose the same agent. You can also select the run in **History** and choose **Open paused run**.

- **Pause workflow** interrupts the workflow’s agent turn and saves progress. This includes a pending approval. Earlier versions called this action **Stop workflow**.
- **Resume workflow** continues the same run with its original workflow version, inputs and completed results. Fix the workspace or credentials first. Check for partial changes and external actions before retrying unfinished work. An observing step waits for your next message. A pending approval still needs an answer.
- **Cancel run** asks for confirmation, ends the run permanently and keeps its history. It does not undo work the agent already did.

A private run can resume on its original agent until you start another run there. To use a changed workflow definition or different inputs, start a new run. Shared runs can also resume on another host as described below.

### Answer a checkpoint or retry a decision

In the original session, open the workflow control above the message box to see the checkpoint. From another chat on the same host, open that control and select **View pending actions in other sessions**. This link appears only when another session has a pending action. Select the waiting run and read the checkpoint before choosing **Approve and continue** or **Decline**. The workflow continues in the original session.

If an approval route needs the judge and Workflows cannot load its credential, the checkpoint stays pending. Restore the credential and answer the checkpoint again. If a judge request fails after the agent finishes its work, use **Retry decision** to reuse the saved evidence without repeating that work. The original completed turn must still be the agent’s latest turn.

### Inspect runs and versions

Open **History** in the builder to see the graph used by a run. Step through its events to inspect the prompts, input bindings, agent results, delegate activity, checkpoint receipts, and judge outcomes. Use **Review decision** on a saved outcome to examine the judge’s evidence or try a revised prompt against it.

Open **Versions** to preview a past definition or restore it as a new version. A run uses the definition it started with.

## Ask for approval in Slack

Paseo records votes and decides when a Checkpoint can continue. Slack is currently the only notification channel. Each person gets a direct message with the question and **Approve** and **Decline** buttons. By default, the first answer decides the checkpoint. In this mode you can also answer in Paseo to close the Slack messages.

Keep Paseo running on the machine that started the run. After restarting Paseo, open the run or **View pending actions in other sessions** before replying in Slack. A restart keeps recorded votes and retries missing deliveries.

Check the recipients before running an imported workflow. Slack receives the workflow, step and agent names and the rendered question. Keep secrets out of those fields.

### Connect Slack

1. Create a Slack app at <https://api.slack.com/apps> with **From a manifest**, using the manifest below.
2. Under **Basic Information**, create an **App-Level Token** with the `connections:write` scope.
3. Select **Install to Workspace**, then copy the **Bot User OAuth Token** from **OAuth & Permissions**.
4. On the daemon host, save both tokens in `~/.paseo/workflows/slack.env` and set the file permissions to `600`.

   ```sh
   SLACK_BOT_TOKEN=<bot token>
   SLACK_APP_TOKEN=<app-level token>
   ```

   The same two values also work in the OpenAI `.env` file or in the daemon’s environment.
5. Reload the plugin with `paseo plugin reload workflows`.

```yaml
display_information:
  name: Paseo Workflows
features:
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: true
  bot_user:
    display_name: Paseo Workflows
    always_online: false
oauth_config:
  scopes:
    bot:
      - chat:write
      - users:read
      - users:read.email
settings:
  interactivity:
    is_enabled: true
  socket_mode_enabled: true
```

### Choose who to ask

Select a Checkpoint and search **Ask in Slack** by name, handle or email. Select a person to add them. Use **Enter emails manually** to paste a comma-separated list or edit addresses if search is unavailable. Leave the list empty to keep the checkpoint in Paseo.

The picker shows active members whose email is visible to the Slack app. It displays profile photos from Slack or Gravatar when available and uses initials otherwise. Paseo caches directory results in memory for five minutes. Workflows save only the email addresses. Slack checks each address again for delivery and when someone answers.

There is no fixed approver count. Requests go out in batches of five without waiting for votes between batches. If Slack rate-limits a request, Paseo waits for Slack’s retry interval and retries up to three times. Check the run history for missing accounts and delivery failures.

Turn on **Require everyone** to continue on the **Approve** path only after each listed person approves in Slack. One decline takes the **Decline** path. Paseo shows approval progress and records each vote in the run history.

A Checkpoint that collects extra fields sends the message without buttons. The approver answers in Paseo, so **Require everyone** is unavailable on that step.

## Share a workflow

1. Open **Workflow settings** → **Import and export** and select **Export JSON**. Copy the selected definition. It includes the graph, prompts, schemas, and layout.
2. On the destination host, open **New workflow** and go to **Workflow settings** → **Import and export**. Paste the definition and select **Import JSON**.
3. Review the imported draft and select **Save workflow**. The import uses the new workflow’s ID.

## Use Workflows from an agent

In a supported Paseo agent session, ask the agent to build or inspect a workflow. The plugin provides these tools.

| Tools | Use them to |
| --- | --- |
| `workflows_list`, `workflows_get` | Find a saved workflow and inspect its steps and revision. |
| `workflows_create`, `workflows_update` | Save a new definition or update an existing one. Updates use the current revision. |
| `workflows_preview` | Check a graph and simulate a route with sample inputs, turns, and outcomes. |
| `workflows_versions`, `workflows_restore` | Inspect saved versions and restore one with user confirmation. |
| `workflows_observe`, `workflows_status` | Attach a saved workflow to the current agent’s turn and check its run status. |
| `workflows_pending` | Find runs on the same host that need a checkpoint answer or can retry a decision. Open the original session or **View pending actions in other sessions** to act on them. |

## Private and shared workflows

New workflows default to **Private**. Their definitions, versions, current runs and history stay in files under `~/.paseo/workflows/` on this daemon, even when Redis is configured. Existing files are never copied into Redis automatically. Decisions still send evidence to OpenAI.

For shared workflows, configure each participating daemon to use the same Redis and prefix in `~/.paseo/workflows/storage.json`.

```json
{ "redisUrl": "redis://127.0.0.1:6379", "prefix": "paseo-workflows:" }
```

For different machines, replace the loopback address with a Redis endpoint they can all reach. The daemon environment variables `WORKFLOWS_REDIS_URL` and `WORKFLOWS_REDIS_PREFIX` override the file. Reload the plugin after configuring it.

**Use a trusted Redis deployment.** Anyone with access to this prefix can see and modify shared definitions, inputs, results, agent instructions, decisions and history, and can take over available runs. Avoid secrets in workflow data. Configure Redis persistence, backups and a no-eviction policy for run state. This implementation uses a single Redis instance and has no per-user permissions.

### Hand off a run

1. In **New workflow → Settings**, choose **Shared · Redis** before saving. To share a copy of an existing private workflow, export its JSON, import it into a new workflow, review it and choose Shared. Its private versions and runs stay local.
2. Start the shared workflow on the first host. A human checkpoint automatically makes the run available once outstanding delegates finish. For a planned transfer between steps, select **Hand off after this step** in the Run panel while the agent is working.
3. On the other host, open the same workflow and select **Run**. Choose an idle agent and click **Resume on this agent** under **Shared runs**. A pending checkpoint still requires an answer. A planned handoff continues at the next step.

The run keeps its ID, original definition, inputs, structured results, approvals, loop progress, decision evidence and history. Use explicit output bindings such as `{{step.research.summary}}` so a fresh agent has the context it needs. Files, checkout changes, credentials and the agent conversation stay on their original machine.

### Recover from interruption

A host renews its 30-second lease every 10 seconds. If the daemon dies, wait for the lease to expire and refresh the Run panel. Closing an agent can release the run sooner. A paused run remains available until it resumes or you cancel it.

Review partial work before confirming a retry. Redis rejects stale writes after a takeover, but an earlier agent or child may already have performed external actions. Check those actions before retrying unfinished tasks. There is no automatic dispatch or replay.

Existing Redis definitions are treated as shared. If local files have the same workflow ID, the local definition takes precedence on that host. Runs created by older host-specific versions lack a portable continuation and cannot be transferred. Switching storage does not remove data that older versions already copied to Redis.

To run the Redis tests, point them at a Redis where they can write and delete keys under their own prefix:

```sh
WORKFLOWS_TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:redis
```


## Run data and OpenAI

Decisions send relevant turn messages and tool status to OpenAI. Workflows redacts common credential patterns in this evidence. Select **Include shell output excerpts** in the run panel to include excerpts from shell commands in the evidence sent for that run.
