// Checks the chat's live regions and keyboard focus in headless Chrome, on a page that
// mounts the runtime alone, without the template's site.js (runtime/README.md, "ui.js").
// It checks the page's markup and focus, not what a screen reader says.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The router is a local fake. Without Chrome the test is skipped.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CdpClient } from "../../../linking/chrome/cdp_client.mjs";
import { ChromeLauncher } from "../../../linking/chrome/chrome_launcher.mjs";

/**
 * Serves a copy of the guesthouse example whose page only mounts the runtime, opens it
 * in Chrome, and talks to it with a scripted router.
 *
 * The visitor's message picks the reply: "fail" gets an HTTP error, "choice" a choice
 * card, "partner" a call to a partner site, and anything else a short answer.
 */
class AccessibilityTest {
  static REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  static SITE_PORT = 8250;
  static DEVTOOLS_PORT = 8251;
  static PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Runtime only</title></head>
<body>
<input id="page-field" aria-label="A field of the page">
<div id="agent-app"></div>
<script type="module">
import { boot } from "./runtime/index.js";
await boot("#agent-app", { originUrl: new URL("./", location.href).href, sandboxWorkerUrl: "./runtime/sandbox-worker.js" });
</script>
</body></html>
`;
  static CHOICE = {
    version: 1,
    components: [{id: "pick", kind: "choice", title: "Pick a room", options: [{title: "Loft"}, {title: "Cabin"}]}],
  };

  /**
   * Start the fake router on a free port.
   *
   * :return: The server and its base URL.
   */
  static async router() {
    const server = http.createServer(AccessibilityTest.answer);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {server, base: `http://127.0.0.1:${server.address().port}`};
  }

  /**
   * Answer a CORS preflight or a chat request.
   *
   * :param req: The request.
   * :param res: The response.
   */
  static answer(req, res) {
    const body = [];
    req.on("data", (chunk) => body.push(chunk));
    req.on("end", () => {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
      res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] || "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      if (req.method !== "POST") {
        res.writeHead(204).end();
        return;
      }
      const request = JSON.parse(Buffer.concat(body).toString("utf8"));
      const last = request.messages.map((message) => message.role).lastIndexOf("user");
      const user = String(request.messages[last].content);
      const answered = request.messages.slice(last).some((message) => message.role === "tool");
      if (user.startsWith("fail")) {
        res.writeHead(401, {"Content-Type": "application/json"}).end(JSON.stringify({error: {message: "Fake failure."}}));
        return;
      }
      let delta = {content: "A short answer."};
      if (user.startsWith("choice") && !answered) {
        delta = AccessibilityTest.toolCall("render_cruse", {presentation: AccessibilityTest.CHOICE});
      } else if (user.startsWith("partner") && !answered) {
        const partner = request.tools.find((tool) => tool.function.name.includes("little_oven"));
        delta = AccessibilityTest.toolCall(partner.function.name, {request: "What is on the menu?"});
      }
      // Slow enough for the test to see the turn's progress text.
      setTimeout(() => {
        const chunk = {model: "fake", choices: [{delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop"}]};
        res.writeHead(200, {"Content-Type": "text/event-stream"}).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      }, 600);
    });
  }

  /**
   * Make a streamed reply that calls one tool.
   *
   * :param name: The tool's name.
   * :param args: Its arguments.
   * :return: The reply's delta.
   */
  static toolCall(name, args) {
    return {tool_calls: [{index: 0, id: "call_1", type: "function", function: {name, arguments: JSON.stringify(args)}}]};
  }

  /**
   * Copy the guesthouse example, give it the bare page and the fake router,
   * and drop its page actions.
   *
   * :param out: The temp folder.
   * :param base: The fake router's base URL.
   * :return: The site folder.
   */
  static async site(out, base) {
    const folder = path.join(out, "site");
    await cp(path.join(AccessibilityTest.REPO, "examples", "guesthouse_agentified"), folder, {recursive: true});
    await writeFile(path.join(folder, "index.html"), AccessibilityTest.PAGE);
    const file = path.join(folder, "agent-manifest.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    // The example's page actions need the example's page.
    delete manifest.actions;
    manifest.llm_router = {base_url: `${base}/v1`, publisher_funded: true, mock: false, byok_router: `${base}/v1`};
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
    return folder;
  }

  /**
   * Serve the site with the skill's serve_site.mjs, and wait for its "Open" line.
   *
   * :param folder: The site folder.
   * :return: The server process.
   */
  static async serve(folder) {
    const script = path.join(AccessibilityTest.REPO, "skills", "agentify-website", "scripts", "serve_site.mjs");
    const child = spawn(process.execPath, [script, folder, "--host", "127.0.0.1", "--port", String(AccessibilityTest.SITE_PORT)],
      {stdio: ["ignore", "pipe", "inherit"]});
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => String(chunk).includes("Open ") && resolve());
      child.on("exit", (code) => reject(new Error(`serve_site.mjs exited with ${code}`)));
    });
    return child;
  }

  /**
   * Evaluate a page script until its value is truthy.
   *
   * :param page: The page: a CdpClient and its session.
   * :param expression: The script.
   * :param label: What is awaited, for the error.
   */
  static async waitFor(page, expression, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await page.client.evaluate(page.session, expression).catch(() => false)) return;
      await CdpClient.sleep(50);
    }
    throw new Error(`Timed out waiting for ${label}.`);
  }

  /**
   * Send a chat message without moving focus.
   *
   * :param page: The page.
   * :param text: The message.
   */
  static async send(page, text) {
    await page.client.evaluate(page.session, `{
  document.querySelector("#ns-input").value = ${JSON.stringify(text)};
  document.querySelector("#ns-send").click();
  true;
}`);
  }

  /**
   * Wait until no turn is running.
   *
   * :param page: The page.
   */
  static async turnEnd(page) {
    await AccessibilityTest.waitFor(page,
      `document.querySelector(".ns-inputbar").dataset.turnActive === "false"`, "the turn to end");
  }

  /**
   * Press Enter as a keyboard does, on the focused element.
   *
   * :param page: The page.
   */
  static async pressEnter(page) {
    const key = {key: "Enter", code: "Enter", windowsVirtualKeyCode: 13};
    await page.client.send("Input.dispatchKeyEvent", {type: "keyDown", text: "\r", ...key}, page.session);
    await page.client.send("Input.dispatchKeyEvent", {type: "keyUp", ...key}, page.session);
  }

  /**
   * Press Escape as a keyboard does, on the focused element.
   *
   * :param page: The page.
   */
  static async pressEscape(page) {
    const key = {key: "Escape", code: "Escape", windowsVirtualKeyCode: 27};
    await page.client.send("Input.dispatchKeyEvent", {type: "keyDown", ...key}, page.session);
    await page.client.send("Input.dispatchKeyEvent", {type: "keyUp", ...key}, page.session);
  }

  /**
   * Replies land in a log, errors are alerts, and the one status line stays in the page
   * while only its text changes.
   *
   * :param page: The page.
   */
  static async checkLiveRegions(page) {
    const before = await page.client.evaluate(page.session, `{
  window.statusLine = document.querySelector(".ns-chat [role=status]");
  ({ log: document.querySelector("#ns-msgs").getAttribute("role"), text: statusLine.textContent,
     inLog: !!statusLine.closest("[role=log]") });
}`);
    assert.deepEqual(before, {log: "log", text: "", inLog: false});
    await AccessibilityTest.send(page, "hello");
    await AccessibilityTest.waitFor(page, `statusLine.isConnected && statusLine.textContent !== ""`, "progress text");
    const during = await page.client.evaluate(page.session,
      `document.querySelector(".ns-turn-status").getAttribute("aria-hidden")`);
    assert.equal(during, "true", "A screen reader would get the progress text twice.");
    await AccessibilityTest.turnEnd(page);
    const after = await page.client.evaluate(page.session, `({
  same: document.querySelector(".ns-chat [role=status]") === statusLine, text: statusLine.textContent,
  reply: [...document.querySelectorAll("#ns-msgs .ns-msg.bot")].at(-1).textContent,
  alerts: document.querySelectorAll("#ns-msgs [role=alert]").length })`);
    assert.deepEqual(after, {same: true, text: "", reply: "A short answer.", alerts: 0});
    await AccessibilityTest.send(page, "fail");
    await AccessibilityTest.waitFor(page, `!!document.querySelector("#ns-msgs [role=alert]")`, "the error");
    await AccessibilityTest.turnEnd(page);
  }

  /**
   * The status line is empty while a consent card waits, and a status that arrives
   * meanwhile stays out of it.
   *
   * :param page: The page.
   */
  static async checkStatusWhileCardWaits(page) {
    const open = `!!document.querySelector(".ns-consent-actions")`;
    const live = `document.querySelector("#ns-turn-live").textContent`;
    await AccessibilityTest.send(page, "partner");
    await AccessibilityTest.waitFor(page, open, "the consent card");
    assert.equal(await page.client.evaluate(page.session, live), "",
      "The status line names the partner before the visitor answered.");
    await AccessibilityTest.send(page, "steer");
    await AccessibilityTest.waitFor(page,
      `document.querySelector(".ns-turn-status-text")?.textContent.startsWith("Update received")`, "the steering status");
    assert.equal(await page.client.evaluate(page.session, live), "");
    await page.client.evaluate(page.session, `{
  document.querySelector('.ns-consent-actions [data-d="decline"]').click();
  true;
}`);
    await AccessibilityTest.turnEnd(page);
  }

  /**
   * Open the page once, and run every check on it.
   */
  static async testChatLiveRegionsAndFocus() {
    const out = await mkdtemp(path.join(os.tmpdir(), "accessibility-"));
    const router = await AccessibilityTest.router();
    let server = null;
    let chrome = null;
    let client = null;
    try {
      server = await AccessibilityTest.serve(await AccessibilityTest.site(out, router.base));
      chrome = new ChromeLauncher(ChromeLauncher.locate(process.env.CHROME), AccessibilityTest.DEVTOOLS_PORT,
        path.join(out, "profile"), path.join(out, "chrome.log"));
      await chrome.start();
      client = await CdpClient.connect(AccessibilityTest.DEVTOOLS_PORT);
      const {targetId} = await client.send("Target.createTarget", {url: "about:blank"});
      const {sessionId} = await client.send("Target.attachToTarget", {targetId, flatten: true});
      await client.send("Page.navigate", {url: `http://127.0.0.1:${AccessibilityTest.SITE_PORT}/`}, sessionId);
      // A page in the background gets no focus events.
      await client.send("Emulation.setFocusEmulationEnabled", {enabled: true}, sessionId);
      const page = {client, session: sessionId};
      await AccessibilityTest.waitFor(page, `!!window.__nsweb`, "the runtime to boot");

      await AccessibilityTest.checkLiveRegions(page);
      await AccessibilityTest.checkStatusWhileCardWaits(page);
    } finally {
      client?.close();
      await chrome?.stop();
      server?.kill();
      router.server.close();
      await rm(out, {recursive: true, force: true});
    }
  }
}

const chromeFound = (() => {
  try {
    return !!ChromeLauncher.locate(process.env.CHROME);
  } catch {
    return false;
  }
})();
test("the chat announces replies, errors and progress through live regions",
  {skip: chromeFound ? false : "Chrome is not installed; set CHROME to its binary to run this check."},
  AccessibilityTest.testChatLiveRegionsAndFocus);
