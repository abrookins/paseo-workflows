import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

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
