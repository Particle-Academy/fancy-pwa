// Production builds using the README worker verbatim, plus observational
// diagnostics. Uses existing Vite/Playwright packages; installs nothing.
// PWA_RESULTS_DIR must be a fresh directory. VITE_MODULE optionally names an
// already-installed Vite package directory (the worker build uses it too).
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile, copyFile, symlink, unlink, rmdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve, extname, sep, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(resolve(repo, "package.json"));
const output = resolve(process.env.PWA_RESULTS_DIR ?? join(tmpdir(), `fancy-pwa-offline-${Date.now()}`));
const dist = resolve(process.env.PWA_DIST_DIR ?? resolve(repo, "dist"));
const viteRoot = resolve(process.env.VITE_MODULE ?? dirname(require.resolve("vite/package.json")));
const viteLink = resolve(output, "plugin/node_modules/vite");
const report = { checks: [], builds: {}, diagnostics: [], samples: {}, requests: [], browserRequests: [] };
let browser, server, crossServer, active, blocked, phase = "build";
let linked = false;
const check = (name, okay) => { assert.ok(okay, `${phase}: ${name}`); report.checks.push(`${phase}: ${name}`); };

const diagnostics = `
const seen=[];const warnings=[];const warn=console.warn;
console.warn=(...args)=>{warnings.push(args.map(String).join(' '));warn(...args);};
self.addEventListener('fetch',e=>seen.push({url:e.request.url,mode:e.request.mode,destination:e.request.destination,cache:e.request.cache}));
self.addEventListener('message',e=>{
 if(e.data?.kind==='INSPECT')e.waitUntil((async()=>{const contents={};for(const n of await caches.keys())contents[n]=(await(await caches.open(n)).keys()).map(r=>new URL(r.url).pathname);e.ports[0].postMessage({contents,version:self.__FANCY_VERSION,precache:self.__FANCY_PRECACHE,seen:[...seen],warnings:[...warnings]});})());
 if(e.data?.kind==='PROBE')e.waitUntil(fetch('/network-probe',{cache:'no-store'}).then(r=>e.ports[0].postMessage({online:true,status:r.status})).catch(()=>e.ports[0].postMessage({online:false})));
});`;

function serve(req, res) {
  const path = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
  report.requests.push({ phase, path, range: req.headers.range ?? null });
  res.setHeader("Cache-Control", "no-store"); res.setHeader("Access-Control-Allow-Origin", "*");
  if (path === "/network-probe") { res.end("LIVE_NETWORK"); return; }
  if (path === blocked) { res.statusCode = 503; res.end("TEMPORARILY_UNAVAILABLE"); return; }
  const file = resolve(active, path === "/" ? "index.html" : "." + path);
  if (!file.startsWith(active + sep)) { res.statusCode = 403; res.end(); return; }
  readFile(file).then((bytes) => {
    res.setHeader("Content-Type", ({ ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".webmanifest": "application/manifest+json" })[extname(file)] ?? "application/octet-stream");
    if (req.headers.range === "bytes=0-3") { res.statusCode = 206; res.setHeader("Content-Range", `bytes 0-3/${bytes.length}`); bytes = bytes.subarray(0, 4); }
    res.end(bytes);
  }, () => { res.statusCode = 404; res.end("NOT_FOUND"); });
}

try {
  await mkdir(output, { recursive: true });
  try { await access(resolve(output, "results.json")); throw new Error("Choose a fresh PWA_RESULTS_DIR; results already exist"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await mkdir(resolve(output, "plugin/node_modules"), { recursive: true });
  // Copy only our already-built plugin. The junction reuses an installed Vite;
  // it is unlinked itself in finally, never recursively removed.
  await copyFile(resolve(dist, "vite.js"), resolve(output, "plugin/vite.mjs"));
  await symlink(viteRoot, viteLink, process.platform === "win32" ? "junction" : "dir"); linked = true;
  const { fancyPwa } = await import(pathToFileURL(resolve(output, "plugin/vite.mjs")).href);
  const { build } = await import(pathToFileURL(resolve(viteRoot, "dist/node/index.js")).href);
  report.vite = JSON.parse(await readFile(resolve(viteRoot, "package.json"), "utf8")).version;
  const readme = await readFile(resolve(repo, "README.md"), "utf8");
  const worker = /```ts\s*\n([\s\S]*?)```/.exec(readme.split("## 2. Your app's service worker")[1] ?? "")?.[1];
  assert.ok(worker?.includes("precache([") && worker.includes("offlineFallback("), "README must contain the actual worker example");
  report.readmeWorker = worker;
  for (const version of ["A", "B"]) {
    const root = resolve(output, "fixtures", version);
    await mkdir(resolve(root, "public"), { recursive: true }); await mkdir(resolve(output, "empty-env"), { recursive: true });
    await writeFile(resolve(root, "index.html"), '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="app">NOT_BOOTED</div><script type="module" src="/main.js"></script></body></html>');
    await writeFile(resolve(root, "main.js"), `import './main.css';window.appBuild='${version}';document.getElementById('app').textContent='APP_${version}';`);
    await writeFile(resolve(root, "main.css"), `body{background:rgb(12,34,${version === "A" ? 56 : 78});color:white}`);
    await writeFile(resolve(root, "cold.js"), `globalThis.coldBuild='${version}';`);
    await writeFile(resolve(root, "public/outside.js"), "globalThis.outsideLoaded=true;");
    await writeFile(resolve(root, "public/offline.html"), `<!doctype html><html><body><h1>OFFLINE_${version}</h1></body></html>`);
    await writeFile(resolve(root, "sw.ts"), worker + "\n" + diagnostics);
    await build({ root, configFile: false, envDir: resolve(output, "empty-env"), envPrefix: "OFFLINE_PROBE_", cacheDir: resolve(output, "cache", version), logLevel: "warn", css: { postcss: {} },
      resolve: { alias: [{ find: "@particle-academy/fancy-pwa/sw", replacement: resolve(dist, "sw.js") }] },
      plugins: [fancyPwa({ sw: "sw.ts", manifest: { name: "Offline example", icons: [], start_url: "/", scope: "/", display: "standalone" } })],
      build: { outDir: resolve(root, "dist"), emptyOutDir: false, rollupOptions: { input: { index: resolve(root, "index.html"), cold: resolve(root, "cold.js") } } },
    });
    const code = await readFile(resolve(root, "dist/sw.js"), "utf8");
    const urls = JSON.parse(/__FANCY_PRECACHE=(\[.*?\])/.exec(code)[1]);
    report.builds[version] = { dir: resolve(root, "dist"), version: /__FANCY_VERSION="([^"]+)"/.exec(code)[1], urls, cold: urls.find((u) => /\/cold-[^/]+\.js$/.test(u)) };
    assert.ok(report.builds[version].cold, "cold entry must be in the injected precache");
    report.builds[version].coldBytes = await readFile(resolve(root, "dist", "." + report.builds[version].cold), "utf8");
  }
  server = createServer(serve); crossServer = createServer(serve);
  await new Promise((done) => server.listen(0, "127.0.0.1", done)); await new Promise((done) => crossServer.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`, other = `http://127.0.0.1:${crossServer.address().port}`;
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright");
  browser = await chromium.launch({ headless: true }); report.browser = browser.version();
  async function client() {
    const context = await browser.newContext({ serviceWorkers: "allow" });
    const page = await context.newPage(); const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable"); await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    page.on("console", (m) => { if (["warning", "error"].includes(m.type())) report.diagnostics.push({ phase, type: m.type(), text: m.text() }); });
    page.on("pageerror", (e) => report.diagnostics.push({ phase, type: "pageerror", text: e.message }));
    page.on("request", (r) => report.browserRequests.push({ phase, event: "request", url: r.url(), type: r.resourceType() }));
    page.on("requestfailed", (r) => report.browserRequests.push({ phase, event: "failed", url: r.url(), error: r.failure() }));
    page.on("response", (r) => report.browserRequests.push({ phase, event: "response", url: r.url(), status: r.status(), worker: r.fromServiceWorker() }));
    const message = (kind) => page.evaluate((kind) => new Promise((resolve, reject) => {
      const channel = new MessageChannel(); const timer = setTimeout(() => reject(new Error("worker diagnostic timeout")), 5000);
      channel.port1.onmessage = (e) => { clearTimeout(timer); channel.port1.close(); resolve(e.data); };
      navigator.serviceWorker.controller.postMessage({ kind }, [channel.port2]);
    }), kind);
    const inspect = () => message("INSPECT");
    const state = () => page.evaluate(() => ({ build: window.appBuild ?? null, text: document.body.innerText }));
    const get = (url, init = {}) => page.evaluate(async ([url, init]) => { try { const r = await fetch(url, init); return { status: r.status, type: r.headers.get("content-type"), text: await r.text() }; } catch (e) { return { error: e.name + ": " + e.message }; } }, [url, init]);
    const boot = async (version) => { const s = await state(); check(`app ${version} booted`, s.build === version); return s; };
    return { context, page, cdp, message, inspect, get, boot, state };
  }

  active = report.builds.A.dir;
  const c = await client();
  try {
    phase = "first visit"; await c.page.goto(origin + "/", { waitUntil: "load" }); await c.boot("A");
    await c.page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
    const installed = await c.inspect(); report.samples.installed = installed;
    check("cold entry installed", Object.values(installed.contents).some((urls) => urls.includes(report.builds.A.cold)));
    check("cold entry never fetched through worker", !installed.seen.some((r) => new URL(r.url).pathname === report.builds.A.cold));
    phase = "controlled online"; await c.page.reload({ waitUntil: "load" }); await c.boot("A");
    const live = await c.get("/outside.js"); check("unmatched online asset reaches network", live.text?.includes("outsideLoaded"));
    check("unmatched cross-origin asset reaches network", (await c.get(other + "/outside.js")).text?.includes("outsideLoaded"));
    const range = await c.get(report.builds.A.urls.find((url) => url.endsWith(".css")), { headers: { Range: "bytes=0-3" } });
    check("Range remains a real partial response", range.status === 206 && range.text.length === 4);
    // Chromium 159 crashes even with a bare pass-through worker on this call.
    // Keep the limitation explicit; native dispatcher tests cover both modes.
    report.unverified = ["Browser only-if-cached: Chromium 159 renderer crash reproduced without this toolkit; covered by native dispatcher tests only."];
    await c.cdp.send("Network.clearBrowserCache"); await c.context.setOffline(true);
    phase = "offline A"; check("worker network actually offline", (await c.message("PROBE")).online === false);
    await c.page.reload({ waitUntil: "load" }); await c.boot("A");
    const beforeCold = await c.inspect(); report.samples.beforeCold = beforeCold;
    check("cold asset still has no prior worker fetch", !beforeCold.seen.some((r) => new URL(r.url).pathname === report.builds.A.cold));
    const cold = await c.get(report.builds.A.cold); check("cold precached JS served", cold.type?.includes("javascript") && cold.text === report.builds.A.coldBytes);
    const afterCold = await c.inspect(); check("cold hit not promoted to runtime", !Object.entries(afterCold.contents).some(([name, urls]) => name.includes("runtime") && urls.includes(report.builds.A.cold)));
    check("unmatched offline asset fails", !!(await c.get("/outside.js")).error);
    check("failed routed fetch gets no HTML", !!(await c.get("/api/never-cached")).error);
    const importError = await c.page.evaluate(() => import("/outside.js").then(() => null, (e) => e.name));
    check("unmatched module fails offline", importError === "TypeError");
    await c.page.goto(origin + "/unvisited", { waitUntil: "load" }); check("offline navigation receives offline page", (await c.state()).text === "OFFLINE_A");
    await c.page.screenshot({ path: resolve(output, "navigation-offline.png") });

    phase = "update waiting"; await c.context.setOffline(false); await c.page.goto(origin + "/", { waitUntil: "load" });
    active = report.builds.B.dir;
    await c.page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); await r.update(); });
    await c.page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration()).waiting?.state === "installed");
    check("two builds have different cache versions", report.builds.A.version !== report.builds.B.version);
    await c.context.setOffline(true);
    check("active worker does not read waiting build cache", !!(await c.get(report.builds.B.cold)).error);
    const activeCold = await c.get(report.builds.A.cold);
    check("active worker still serves its own build", activeCold.text === report.builds.A.coldBytes);
    await c.context.setOffline(false);
    await c.page.evaluate(async () => {
      const waiting = (await navigator.serviceWorker.getRegistration()).waiting;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error("waiting worker did not activate and claim the page")); }, 10000);
        function cleanup() { clearTimeout(timer); waiting.removeEventListener("statechange", changed); navigator.serviceWorker.removeEventListener("controllerchange", changed); }
        function changed() { if (waiting.state === "activated" && navigator.serviceWorker.controller === waiting) { cleanup(); resolve(); } }
        waiting.addEventListener("statechange", changed); navigator.serviceWorker.addEventListener("controllerchange", changed);
        waiting.postMessage({ type: "SKIP_WAITING" }); changed();
      });
    });
    report.samples.beforeUpdateReload = await c.inspect();
    check("new worker has activated and claimed the page", report.samples.beforeUpdateReload.version === report.builds.B.version);
    phase = "updated B"; await c.page.reload({ waitUntil: "load" }); await c.boot("B");
    await c.context.setOffline(true); await c.page.reload({ waitUntil: "load" }); await c.boot("B");
    const updated = await c.inspect(); report.samples.updated = updated;
    check("old build caches removed", !Object.keys(updated.contents).some((name) => name.endsWith("-" + report.builds.A.version)));
    check("new worker does not serve old hashed asset", !!(await c.get(report.builds.A.cold)).error);
    check("new cold entry served offline", (await c.get(report.builds.B.cold)).text === report.builds.B.coldBytes);
    await c.page.screenshot({ path: resolve(output, "updated-offline.png") });
  } finally { await c.context.close(); }

  const partial = await client();
  try {
    active = report.builds.B.dir; blocked = report.builds.B.cold; phase = "partial install";
    await partial.page.goto(origin + "/", { waitUntil: "load" }); await partial.page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
    const installed = await partial.inspect(); report.samples.partial = installed;
    check("partial install records the gap", !Object.values(installed.contents).some((urls) => urls.includes(blocked)) && installed.warnings.some((w) => w.includes(blocked)));
    await partial.page.reload({ waitUntil: "load" }); await partial.boot("B");
    await partial.context.setOffline(true); phase = "partial offline"; await partial.page.reload({ waitUntil: "load" }); await partial.boot("B");
    check("missing precached asset fails instead of HTML", !!(await partial.get(blocked)).error);
    await partial.page.goto(origin + "/unvisited", { waitUntil: "load" }); check("partial install keeps navigation fallback", (await partial.state()).text === "OFFLINE_B");
    await partial.page.screenshot({ path: resolve(output, "partial-offline.png") });
  } finally { await partial.context.close(); }
  check("no uncaught page errors or online boot diagnostics", !report.diagnostics.some((item) => item.type === "pageerror" || (["first visit", "controlled online"].includes(item.phase) && item.type === "error")));
} catch (error) { report.failure = error.message; throw error; }
finally {
  await browser?.close();
  for (const instance of [server, crossServer]) if (instance?.listening) { instance.closeAllConnections(); await new Promise((done) => instance.close(done)); }
  if (linked) { try { await unlink(viteLink); } catch (error) { if (process.platform === "win32" && error.code === "EPERM") await rmdir(viteLink); else throw error; } }
  await access(resolve(viteRoot, "package.json"));
  report.teardown = { browserClosed: !browser?.isConnected(), serversClosed: !server?.listening && !crossServer?.listening, viteLinkRemoved: linked, installedViteIntact: true };
  await writeFile(resolve(output, "results.json"), JSON.stringify(report, null, 2) + "\n");
}
console.log(JSON.stringify({ vite: report.vite, browser: report.browser, checks: report.checks.length, teardown: report.teardown }));
