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

Enter `/workflow-run <workflow name>` in the session to start from a specific step or use **Start silently**. A silent start waits for the next turn when the agent is idle.

Workflows stores definitions and run history on the daemon. Decisions send relevant turn messages and tool status to OpenAI. The run panel lets you include shell output excerpts.
