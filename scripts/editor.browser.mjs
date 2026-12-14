import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createWorkflow, stepTypes } from "../shared/workflow.ts";

test("keeps shortcut branches and retry returns clear of cards", { timeout: 25000 }, async (t) => {
  const workflow = createWorkflow("branch-layout", "Branch layout");
  const decision = workflow.steps.find(({ id }) => id === "decision");
  decision.outcomes[0].target = "publish";
  decision.outcomes.push(
    { id: "empty", label: "No feedback", target: "end" },
    { id: "blocked", label: "User input needed", target: "end" },
  );
  workflow.steps.find(({ id }) => id === "end").position = { x: 1050, y: 0 };
  workflow.steps.find(({ id }) => id === "retry").position = { x: 490, y: 225 };
  workflow.steps.push({
    ...stepTypes.agent.create({ id: "publish", title: "Publish approved changes", position: { x: 770, y: 0 } }),
    next: "end",
  });

  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  for (const width of [1600, 900]) {
    const page = await browser.newPage({ viewport: { width, height: 650 } });
    await page.addInitScript((definition) => {
      localStorage.setItem("paseo-workflows-preview", JSON.stringify([definition]));
    }, workflow);
    await page.goto(new URL("../preview/index.html", import.meta.url).href);
    await page.getByTestId("rf__edge-decision/blocked").locator("text").waitFor();
    await page.getByRole("button", { name: "Fit workflow" }).click();
    const layout = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".step-card")].map((card) => card.getBoundingClientRect());
      const pathsThroughCards = [...document.querySelectorAll(".react-flow__edge-path")].flatMap((path) => {
        const length = path.getTotalLength();
        const transform = path.getScreenCTM();
        for (let distance = 0; distance < length; distance += 2) {
          const { x, y } = path.getPointAtLength(distance).matrixTransform(transform);
          if (cards.some((card) => x > card.left + 1 && x < card.right - 1 && y > card.top + 1 && y < card.bottom - 1)) {
            return [path.id];
          }
        }
        return [];
      });
      const label = (id) => document.querySelector(`[data-testid="rf__edge-${id}"] text`).getBoundingClientRect();
      const shortcut = label("decision/empty");
      const blocked = label("decision/blocked");
      const retry = label("retry/next");
      const pane = document.querySelector(".react-flow").getBoundingClientRect();
      return {
        pathsThroughCards,
        separateShortcuts: shortcut.bottom < blocked.top || blocked.bottom < shortcut.top,
        labelsVisible: [shortcut, blocked, retry].every((rect) => rect.top >= pane.top && rect.bottom <= pane.bottom),
      };
    });
    assert.deepEqual(layout, { pathsThroughCards: [], separateShortcuts: true, labelsVisible: true }, `Viewport width ${width}`);
    await page.close();
  }
});

test("arranges the graph and previews a checkpoint without running an agent", { timeout: 15000 }, async (t) => {
  const workflow = createWorkflow("checkpoint-layout", "Checkpoint layout");
  const decision = workflow.steps.find(({ id }) => id === "decision");
  decision.prompt = "Check the report.";
  decision.outcomes[0].target = "consent";
  workflow.steps.push({
    ...stepTypes.checkpoint.create({ id: "consent", title: "Approve report", position: { x: 0, y: 0 } }),
    message: "Is the report ready?", approved: "end", declined: "end",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 700 } });
  await page.addInitScript((definition) => localStorage.setItem("paseo-workflows-preview", JSON.stringify([definition])), workflow);
  await page.goto(new URL("../preview/index.html", import.meta.url).href);
  await page.getByRole("button", { name: "Arrange", exact: true }).click();
  await page.getByText("Unsaved", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Save workflow", exact: true }).click();
  const positions = await page.evaluate(() => JSON.parse(localStorage.getItem("paseo-workflows-preview"))[0].steps.map(({ position }) => position));
  assert.equal(new Set(positions.map(JSON.stringify)).size, workflow.steps.length);
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByRole("button", { name: "Start preview", exact: true }).click();
  await page.getByRole("button", { name: "End agent turn", exact: true }).click();
  await page.getByRole("button", { name: "Pass", exact: true }).click();
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  await page.getByText("Checkpoint declined.", { exact: true }).waitFor();
  await page.getByText("Workflow complete.", { exact: true }).waitFor();
});

test("pans, moves and wires steps, and deletes selections on the canvas", { timeout: 25000 }, async (t) => {
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(new URL("../preview/index.html", import.meta.url).href);
  const node = (id) => page.getByTestId(`rf__node-${id}`);
  const edge = (id) => page.getByTestId(`rf__edge-${id}`);
  const port = (id, handle) => node(id).locator(`[data-handleid='${handle}']`);
  const transform = () => page.locator(".react-flow__viewport").evaluate((element) => element.style.transform);
  const center = async (locator) => {
    const box = await locator.boundingBox();
    assert(box);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const drop = async (output, input) => {
    const from = await center(output);
    const to = await center(input);
    await page.mouse.move(from.x + 7, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 14 });
    await page.mouse.up();
  };
  await edge("retry/next").getByText("Retry · Loop", { exact: true }).waitFor();

  const beforePan = await transform();
  const pane = await page.locator(".react-flow__pane").boundingBox();
  assert(pane);
  await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height - 55);
  await page.mouse.down();
  await page.mouse.move(pane.x + pane.width / 2 - 35, pane.y + pane.height - 85, { steps: 10 });
  await page.mouse.up();
  const panned = await transform();
  assert.notEqual(panned, beforePan);
  await page.getByRole("button", { name: "Close inspector" }).click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await transform(), panned);

  const agent = node("agent");
  const start = await center(agent);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 46, { steps: 12 });
  assert((await center(agent)).y > start.y + 35);
  assert.equal(await page.getByText("Unsaved", { exact: true }).count(), 0);
  await page.mouse.up();
  await page.getByText("Unsaved", { exact: true }).waitFor();
  const save = page.getByRole("button", { name: "Save workflow", exact: true });
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("paseo-workflows-preview"))[0]);
  await save.click();
  assert((await saved()).steps.find(({ id }) => id === "agent").position.y > 0);

  await drop(port("decision", "pass"), port("agent", "in"));
  const pass = edge("decision/pass");
  await pass.getByText("Pass · Loop", { exact: true }).waitFor();
  await pass.locator(".react-flow__edge-textbg").click();
  assert.match(await pass.getAttribute("class"), /\bselected\b/);
  await page.keyboard.press("Backspace");
  await pass.waitFor({ state: "detached" });

  await port("agent", "next").click();
  await port("agent", "in").click();
  const loop = edge("agent/next");
  await loop.getByText("Loop", { exact: true }).waitFor();
  await save.click();
  assert.equal((await saved()).steps.find(({ id }) => id === "agent").next, "agent");

  await agent.click();
  const title = page.getByRole("textbox", { name: "Step name" });
  await title.press("End");
  await title.press("Backspace");
  await agent.waitFor();
  await agent.click();
  await page.keyboard.press("Delete");
  await agent.waitFor({ state: "detached" });
  await loop.waitFor({ state: "detached" });
  await node("start").click();
  await page.keyboard.press("Delete");
  await save.click();
  const workflow = await saved();
  assert.equal(workflow.steps.find(({ id }) => id === "start").next, null);
  assert.equal(workflow.steps.find(({ id }) => id === "retry").next, null);
  assert.equal(workflow.steps.find(({ id }) => id === "decision").outcomes[0].target, null);
  assert.deepEqual(errors, []);
});
