"use strict";
/*
 * EXPERIMENTAL, OPTIONAL DIAGNOSTIC — NOT A USABLE GAME LOADER.
 * This serves an in-memory modified loader to a fresh isolated browser context;
 * it never changes the checked-in loader or game artifact. The prototype lacks
 * production error handling, preferences and a PenguinMod extension. Do not use
 * it with real saves. It takes several minutes with software WebGL.
 * Requires playwright-core and EAGLER_CHROMIUM; see the draft PR for details.
 */
const fs = require("fs");
const http = require("http");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");
const root = __dirname;
if (!process.env.EAGLER_CHROMIUM)
  throw new Error("Set EAGLER_CHROMIUM to a Chromium executable.");
const adapterSource = fs.readFileSync(
  root + "/eagler_id5_indexeddb_adapter.js",
  "utf8",
);
const channel = crypto.randomBytes(24).toString("hex");
function workerEntry() {
  self.addEventListener("message", function init(e) {
    if (!e.data || !e.data.__fixtureInit || !e.ports[0]) return;
    e.stopImmediatePropagation();
    self.removeEventListener("message", init);
    const port = e.ports[0],
      pending = new Map();
    let id = 0;
    port.onmessage = (e) => {
      const d = e.data,
        p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      d.ok ? p.resolve(d.result) : p.reject(new Error(d.error));
    };
    function rpc(op, payload) {
      return new Promise((resolve, reject) => {
        const i = ++id;
        pending.set(i, { resolve, reject });
        const transfers = [];
        for (const x of payload.operations || [])
          if (x.bytes instanceof ArrayBuffer) transfers.push(x.bytes);
        port.postMessage({ id: i, op, payload }, transfers);
      });
    }
    const adapter = EaglerId5IndexedDB.createAdapter({
      rpc,
      onFatal: (e) => console.error("FIXTURE WORKER IDB ERROR", e),
    });
    Object.defineProperty(self, "indexedDB", {
      configurable: true,
      value: adapter,
    });
    console.log("FIXTURE WORKER IDB INSTALLED");
  });
}
function gameEntry(config) {
  const pending = new Map();
  let id = 0;
  function transferOf(x) {
    const list = [];
    for (const v of x.operations || [])
      if (v.bytes instanceof ArrayBuffer) list.push(v.bytes);
    if (x.bytes instanceof ArrayBuffer) list.push(x.bytes);
    return list;
  }
  addEventListener("message", (e) => {
    const d = e.data;
    if (
      e.source !== parent ||
      !d ||
      d.kind !== "exp-result" ||
      d.secret !== config.secret
    )
      return;
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    d.ok ? p.resolve(d.result) : p.reject(new Error(d.error));
  });
  function rpc(op, payload) {
    return new Promise((resolve, reject) => {
      const i = ++id;
      pending.set(i, { resolve, reject });
      parent.postMessage(
        { kind: "exp-request", secret: config.secret, id: i, op, payload },
        "*",
        transferOf(payload),
      );
    });
  }
  Object.defineProperty(window, "indexedDB", {
    configurable: true,
    value: EaglerId5IndexedDB.createAdapter({
      rpc,
      onFatal: (e) => console.error("FIXTURE PAGE IDB ERROR", e),
    }),
  });
  const blobs = new Map(),
    originalCreate = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function (blob) {
    const u = originalCreate(blob);
    if (blob && blob.type === "text/javascript") blobs.set(u, blob);
    return u;
  };
  const OriginalWorker = Worker;
  window.Worker = function (url, options) {
    let u = url,
      isServer =
        typeof window.__eaglerWasmServerWorkerBootstrapURL === "string" &&
        url === window.__eaglerWasmServerWorkerBootstrapURL &&
        blobs.has(url);
    if (isServer)
      u = originalCreate(
        new Blob(
          [config.adapter, "\n(", config.workerEntry, ")();\n", blobs.get(url)],
          { type: "text/javascript" },
        ),
      );
    const worker = new OriginalWorker(u, options);
    if (isServer) {
      console.log("FIXTURE SERVER WORKER WRAPPED");
      const pair = new MessageChannel();
      pair.port1.onmessage = async (e) => {
        const d = e.data;
        try {
          const value = await rpc(d.op, d.payload);
          pair.port1.postMessage(
            { id: d.id, ok: true, result: value },
            value instanceof ArrayBuffer ? [value] : [],
          );
        } catch (error) {
          pair.port1.postMessage({ id: d.id, ok: false, error: String(error) });
        }
      };
      worker.postMessage({ __fixtureInit: true }, [pair.port2]);
    }
    return worker;
  };
  console.log("FIXTURE PAGE IDB INSTALLED");
}
const escaped = JSON.stringify(
  "<script>" +
    adapterSource +
    "\n(" +
    gameEntry.toString() +
    ")(" +
    JSON.stringify({
      secret: channel,
      adapter: adapterSource,
      workerEntry: workerEntry.toString(),
    }) +
    ");<\/script>",
).replace(/<\/script/gi, "<\\/script");
let loader = fs.readFileSync(root + "/loader.html", "utf8");
assert(
  loader.includes(
    "throw new Error('Persistent storage adapter is not connected yet. ID 5 cannot be started safely.');",
  ),
);
assert(
  loader.includes("const storageShim = memoryStorageShimForGame(gameId);"),
);
loader = loader.replace(
  "throw new Error('Persistent storage adapter is not connected yet. ID 5 cannot be started safely.');",
  "notice.hidden = true;",
);
loader = loader.replace(
  "const storageShim = memoryStorageShimForGame(gameId);",
  `const storageShim = memoryStorageShimForGame(gameId) + (gameId === '5' ? ${escaped} : '');`,
);
const relay = `
  let expSeq=1; const expPending=new Map();
  window.addEventListener('message',function(e){const d=e.data;if(!d)return;
    if(e.source===gameFrame.contentWindow && d.kind==='exp-request' && d.secret===${JSON.stringify(channel)}){
      const i=++expSeq;expPending.set(i,d.id);const payload=d.payload||{};const tr=[];for(const x of(payload.operations||[]))if(x.bytes instanceof ArrayBuffer)tr.push(x.bytes);if(payload.bytes instanceof ArrayBuffer)tr.push(payload.bytes);
      window.parent.postMessage({...payload,protocol:'pm-eagler-storage-v1',namespace:'eaglercraft-26.2-0.5',channel:${JSON.stringify(channel)},type:'request',id:i,op:d.op},'*',tr);
    } else if(e.source===window.parent && d.protocol==='pm-eagler-storage-v1' && d.type==='response' && d.channel===${JSON.stringify(channel)} && expPending.has(d.id)){
      const i=expPending.get(d.id);expPending.delete(d.id);gameFrame.contentWindow.postMessage({kind:'exp-result',secret:${JSON.stringify(channel)},id:i,ok:d.ok,result:d.result,error:d.error},'*',d.result instanceof ArrayBuffer?[d.result]:[]);
    }
  });
`;
loader = loader.replace(
  "  initializeLoader();",
  relay + "  initializeLoader();",
);
(async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/host.js") {
      res.setHeader("Content-Type", "text/javascript");
      fs.createReadStream(root + "/penguinmod_repo_game_loader.js").pipe(res);
    } else if (req.url === "/loader.html") {
      res.setHeader("Content-Type", "text/html");
      res.end(loader);
    } else {
      res.setHeader("Content-Type", "text/html");
      res.end("<!doctype html><title>Experiment</title>");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const browser = await chromium.launch({
    executablePath: process.env.EAGLER_CHROMIUM,
    headless: true,
    args: [
      "--no-sandbox",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  });
  const page = await browser.newPage({
    viewport: { width: 1000, height: 800 },
  });
  const logs = [];
  page.on("console", (m) => {
    logs.push(m.text());
    if (
      /FIXTURE|filesystem|worker|boot OK|exception|fail|RAMDisk/i.test(m.text())
    )
      console.log("LOG", m.text().slice(0, 350));
  });
  page.on("pageerror", (e) => console.log("ERROR", e.message));
  page.on("worker", (w) => console.log("WORKER", w.url()));
  await page.route(
    "**/raw.githubusercontent.com/**/eaglercraft-26.2-0.5.html",
    (route) =>
      route.fulfill({
        status: 200,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Content-Type": "text/html",
        },
        body: fs.readFileSync(root + "/eaglercraft-26.2-0.5.html"),
      }),
  );
  await page.goto(`http://127.0.0.1:${port}/`);
  async function mountLoader() {
    await page.addScriptTag({ url: "/host.js" });
    await page.evaluate(async (channel) => {
    const html = await (await fetch("/loader.html")).text();
    let f = document.createElement("iframe");
    f.name = "penguinmod-game:5:size=large";
    f.setAttribute(
      "sandbox",
      "allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock",
    );
    Object.assign(f.style, {
      position: "fixed",
      inset: "0",
      width: "100%",
      height: "100%",
      border: "0",
    });
    document.body.appendChild(f);
    window.bridge = EaglerId5HostStorage.createHostBridge({
      hostWindow: window,
      indexedDB,
      IDBKeyRange,
    });
    bridge.setActiveFrame(f.contentWindow, channel);
      f.srcdoc = html;
    }, channel);
  }
  await mountLoader();
  await page.waitForTimeout(30000);
  await page.mouse.click(500, 665);
  await page.waitForTimeout(1600);
  await page.mouse.click(500, 590);
  await page.waitForTimeout(2000);
  await page.mouse.click(500, 372);
  await page.waitForTimeout(25000);
  await page.mouse.click(500, 300);
  await page.waitForTimeout(4000);
  await page.mouse.click(250, 750);
  await page.waitForTimeout(110000);
  if (process.env.EAGLER_PROBE_SCREENSHOT)
    await page.screenshot({ path: process.env.EAGLER_PROBE_SCREENSHOT });
  if (process.env.EAGLER_PROBE_SAVE) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(4000);
    await page.mouse.click(500, 490); // Save and Quit to Title
    await page.waitForTimeout(30000);
    if (process.env.EAGLER_PROBE_SAVE_SCREENSHOT)
      await page.screenshot({ path: process.env.EAGLER_PROBE_SAVE_SCREENSHOT });
  }
  if (process.env.EAGLER_PROBE_RELOAD) {
    if (!process.env.EAGLER_PROBE_SAVE) throw new Error('EAGLER_PROBE_RELOAD requires EAGLER_PROBE_SAVE.');
    assert(logs.some(x => x.includes('Worker reported the server has stopped')), 'Expected save and quit to finish');
    await page.reload();
    await mountLoader();
    await page.waitForTimeout(30000);
    await page.mouse.click(500, 665);
    await page.waitForTimeout(1600);
    await page.mouse.click(500, 590);
    await page.waitForTimeout(2000);
    await page.mouse.click(500, 372);
    await page.waitForTimeout(25000);
    if (process.env.EAGLER_PROBE_RELOAD_SCREENSHOT)
      await page.screenshot({ path: process.env.EAGLER_PROBE_RELOAD_SCREENSHOT });
    await page.mouse.click(500, 190);
    await page.waitForTimeout(1500);
    await page.mouse.click(250, 675); // Play Selected World
    await page.waitForTimeout(75000);
    if (process.env.EAGLER_PROBE_REOPEN_SCREENSHOT)
      await page.screenshot({ path: process.env.EAGLER_PROBE_REOPEN_SCREENSHOT });
    assert(logs.filter(x => x.includes("Worker received StartServer for world 'New World'")).length >= 2,
      'Expected the saved world to start again after reload');
    assert(logs.filter(x => x.includes("World 'New World' data loaded")).length >= 2,
      'Expected worker world data to load again after reload');
    console.log('Diagnostic reopened the saved world after reloading the host page.');
  }
  const keys = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("pm_repo_game_loader_eagler_storage_v1");
        req.onsuccess = () => {
          const tx = req.result.transaction("files");
          const r = tx.objectStore("files").getAllKeys();
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        };
        req.onerror = () => reject(req.error);
      }),
  );
  assert(
    keys.some((k) => String(k[2]) === "worlds/New World/level.dat"),
    "Expected level.dat in the host database",
  );
  assert(
    logs.some((x) => x.includes("FIXTURE SERVER WORKER WRAPPED")),
    "Expected the experimental server worker shim",
  );
  assert(
    logs.some((x) => x.includes("World 'New World' data loaded")),
    "Expected worker world loading",
  );
  assert(
    !logs.some((x) =>
      /Using RAMDisk filesystem|FIXTURE (PAGE|WORKER) IDB ERROR/.test(x),
    ),
    "Storage fell back or the adapter failed",
  );
  console.log(process.env.EAGLER_PROBE_RELOAD
    ? 'Diagnostic persisted level.dat; actual PenguinMod integration and preferences remain unverified.'
    : 'Diagnostic worker wrote level.dat; save/reload remains unverified.');
  await browser.close();
  server.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
