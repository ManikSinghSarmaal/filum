// Runs tests/rich-editor.test.html in headless Chrome via the DevTools
// protocol (Node 22's built-in WebSocket; no dependencies). Skips when no
// Chrome is found — set CHROME_PATH to point at one.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);
const CHROME = CANDIDATES.find((candidate) => fs.existsSync(candidate));

function availablePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // not ready yet
    }
    await sleep(50);
  }
  throw new Error("timed out");
}

test("rich editor round-trips and maps carets exactly", { skip: !CHROME || typeof WebSocket === "undefined" }, async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "filum-rich-test-"));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "filum-rich-chrome-"));
  const port = await availablePort();
  const debugPort = await availablePort();
  const server = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    env: { ...process.env, FILUM_DATA_DIR: dataDir, FILUM_PORT: String(port) },
    stdio: "ignore",
  });
  const chrome = spawn(CHROME, [
    "--headless=new",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "about:blank",
  ], { stdio: "ignore" });
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/settings`)).ok);
    const page = await waitFor(async () => {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
      return list.find((target) => target.type === "page");
    });
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    let id = 0;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const callId = ++id;
        pending.set(callId, resolve);
        ws.send(JSON.stringify({ id: callId, method, params }));
      });
    await send("Page.enable");
    await send("Page.navigate", { url: `http://127.0.0.1:${port}/tests/rich-editor.test.html` });
    const results = await waitFor(async () => {
      const reply = await send("Runtime.evaluate", { expression: "window.__results", returnByValue: true });
      return reply.result?.result?.value;
    });
    assert.deepEqual(results.failures, [], `${results.fail} failing checks`);
    assert.ok(results.pass > 50, "expected the suite to run");
    // Exercise the actual clipboard listener and print frame against a fresh diary.
    await send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    const evaluate = async (expression) => {
      const reply = await send("Runtime.evaluate", { expression, returnByValue: true });
      assert.ok(!reply.result?.exceptionDetails, reply.result?.exceptionDetails?.exception?.description);
      return reply.result?.result?.value;
    };
    await waitFor(() => evaluate("!!window.Circumspection && document.readyState === 'complete'"));
    await evaluate("document.getElementById('circOpenButton').click()");
    await waitFor(() => evaluate("document.activeElement === document.getElementById('circInput')"));
    const pasted = "# A meal\r\n\r\n\r\nFirst **bite**.\r\n## Next\r\nThen *swallow*.";
    const expected = "# A meal\n\nFirst **bite**.\n\n## Next\n\nThen *swallow*.";
    const actual = await evaluate(`(() => {
      const editor = document.getElementById('circInput');
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', ${JSON.stringify(pasted)});
      editor.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
      return [editor.value, window.Circumspection.getStore().entries[0].content];
    })()`);
    assert.deepEqual(actual, [expected, expected], "editable and persisted Markdown agree");
    await evaluate("document.getElementById('circExport').click()");
    await waitFor(() => evaluate("!!document.querySelector('.circ-export-frame')?.contentDocument?.querySelector('.leaf-text')"));
    const views = await evaluate(`(() => {
      const preview = document.querySelector('.circ-export-frame').contentDocument;
      return [document.getElementById('circInput'), preview.querySelector('.leaf-text')].map(root => ({
        blocks: Array.from(root.children, el => el.tagName + ' ' + el.textContent),
        emphasis: Array.from(root.querySelectorAll('strong, em'), el => el.textContent)
      }));
    })()`);
    const wanted = { blocks: ["H1 A meal", "P First bite.", "H2 Next", "P Then swallow."], emphasis: ["bite", "swallow"] };
    assert.deepEqual(views, [wanted, wanted], "no blank paragraphs or lost formatting in either view");
    ws.close();
  } finally {
    chrome.kill();
    server.kill();
    await sleep(200);
    await fsp.rm(dataDir, { recursive: true, force: true });
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
});
