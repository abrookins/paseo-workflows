# Workflows for Paseo

Workflows lets you build a graph of steps for a Paseo agent. A **Decision** step asks OpenAI Luna to judge a finished turn and choose a path such as **Pass** or **Fail**. A **Retry** step can send a follow-up prompt up to the limit you set.

![The Workflows builder shows a Pass path to End and a Fail path that retries the agent in a loop.](assets/workflows.png)

## Install

Use Paseo app 0.20.2 or newer and daemon 0.19.1 or newer. The daemon needs `npm` to build the editor during installation. Enable plugins in the Paseo host settings before installing.

```sh
paseo plugin install git:abrookins/paseo-workflows
```

Open the plugin’s **OpenAI** settings in Paseo. Enter the path to a `.env` file on the daemon host with an `OPENAI_API_KEY` value, then select **Verify and save**.

## Run a workflow

1. Open **Workflows** from the sidebar. Create a workflow, connect its steps, and save it.
2. Open an agent session and select **Run workflow** above the message box. Choose **Run now** to start or **Observe turn** to attach to a turn already in progress.
3. Open the workflow’s **History** to see each run’s session, steps, turn IDs, and judge outcomes.

## Repeat steps for each item

A **For each** step repeats the steps on its **Each item** route once for every item in a list, in order. Connect the last repeated step back to the For each step, and connect **Done** to the step that runs after the list is finished.

Set **List to repeat over** to a run input such as `input.services` or to an earlier step’s result such as `step.find.services`. The value can be a list, or text with one item per line. Reference the current item as `{{step.<id>.item}}`, with `{{step.<id>.index}}` and `{{step.<id>.total}}` for progress.

A Checkpoint among the repeated steps asks for one approval per item. Route **Decline** back to the For each step to skip that item and continue. Results, approvals and retries from one item are cleared before the next item starts. A run repeats over at most 100 items.

Turn on **Run items in parallel** to give each item its own child agent. Connect **Each item** to one Delegate step that routes back to the For each step, and set **Items at once** from 1 to 20. A failed item is retried up to the Delegate’s retry limit and does not stop the other items. When the list is finished, `{{step.<id>.results}}` holds one entry per item with its `value`, `status` and the Delegate’s results. Repeat over that list with a second For each step to approve the items one by one, reading fields such as `{{step.<id>.item.value}}`.

Enter `/workflow-run <workflow name>` in the session to start from a specific step or use **Start silently**. A silent start waits for the next turn when the agent is idle.

Workflows stores definitions and run history on the daemon. Decisions send relevant turn messages and tool status to OpenAI. The run panel lets you include shell output excerpts.
