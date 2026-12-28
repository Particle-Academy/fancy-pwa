// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "https://app.test";
function key(input: Request | string): string { return new URL(typeof input === "string" ? input : input.url, ORIGIN + "/sw.js").href; }
class Cache {
  entries = new Map<string, Response>();
  async match(input: Request | string) { return this.entries.get(key(input))?.clone(); }
  async put(input: Request | string, response: Response) { this.entries.set(key(input), response.clone()); }
  async keys() { return [...this.entries.keys()].map((url) => new Request(url)); }
  async delete(input: Request | string) { return this.entries.delete(key(input)); }
}
type FetchEvent = { request: Request; respondWith(promise: Promise<Response>): void };
let listeners: Map<string, (event: FetchEvent) => void>;
let stores: Map<string, Cache>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.resetModules(); listeners = new Map(); stores = new Map();
  vi.stubGlobal("location", new URL(ORIGIN + "/sw.js"));
  vi.stubGlobal("__FANCY_VERSION", "current");
  vi.stubGlobal("__FANCY_PRECACHE", ["/app.js", "/app.css"]);
  vi.stubGlobal("addEventListener", (name: string, listener: (event: FetchEvent) => void) => { listeners.set(name, listener); });
  vi.stubGlobal("caches", { open: async (name: string) => store(name), keys: async () => [...stores.keys()] });
  fetchMock = vi.fn(async () => { throw new TypeError("offline"); });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function store(name: string): Cache { if (!stores.has(name)) stores.set(name, new Cache()); return stores.get(name)!; }
async function worker(fallback = true) {
  const sw = await import("../src/sw/index");
  sw.precache(["/", "/offline.html"]);
  const pc = store(sw.cacheNames.precache);
  await pc.put("/app.js", new Response("CURRENT_JS", { headers: { "content-type": "application/javascript" } }));
  await pc.put("/app.css", new Response("CURRENT_CSS", { headers: { "content-type": "text/css" } }));
  await pc.put("/", new Response("CURRENT_SHELL"));
  await pc.put("/offline.html", new Response("OFFLINE_HTML", { headers: { "content-type": "text/html" } }));
  if (fallback) sw.offlineFallback("/offline.html");
  const dispatch = (request: Request) => {
    let response: Promise<Response> | undefined;
    listeners.get("fetch")!({ request, respondWith: (p) => { response = p; } });
    return response;
  };
  return { ...sw, pc, rt: store(sw.cacheNames.runtime), dispatch };
}
function request(path: string, options: RequestInit = {}, mode?: string, destination?: string): Request {
  const req = new Request(new URL(path, ORIGIN), options);
  if (mode) Object.defineProperty(req, "mode", { value: mode });
  if (destination !== undefined) Object.defineProperty(req, "destination", { value: destination });
  return req;
}

describe.each(["networkFirst", "cacheFirst", "staleWhileRevalidate"] as const)("%s precache reads", (kind) => {
  it("reads the current registered precache on a runtime miss without promoting it", async () => {
    const w = await worker();
    const response = await w[kind]()(request("/app.js"));
    expect(await response.text()).toBe("CURRENT_JS");
    expect(await w.rt.keys()).toHaveLength(0);
    expect(await (await w.pc.match("/app.js"))!.text()).toBe("CURRENT_JS");
    expect(fetchMock).toHaveBeenCalledTimes(kind === "cacheFirst" ? 0 : 1);
  });
  it("keeps runtime hits ahead of precache hits", async () => {
    const w = await worker(); await w.rt.put("/app.js", new Response("RUNTIME"));
    expect(await (await w[kind]()(request("/app.js"))).text()).toBe("RUNTIME");
  });
  it("keeps an explicit cacheName as a strict chosen-cache scope", async () => {
    const w = await worker();
    await expect(w[kind]({ cacheName: "custom" })(request("/app.js"))).rejects.toThrow();
    await store("custom").put("/app.js", new Response("CUSTOM"));
    expect(await (await w[kind]({ cacheName: "custom" })(request("/app.js"))).text()).toBe("CUSTOM");
  });
  it("never reads old, waiting or unregistered entries, or ignores a query", async () => {
    const w = await worker();
    await w.pc.delete("/app.js");
    await store("fancy-pwa-precache-old").put("/app.js", new Response("OLD"));
    await store("fancy-pwa-precache-waiting").put("/app.js", new Response("WAITING"));
    await w.pc.put("/removed.js", new Response("UNLISTED"));
    for (const path of ["/app.js", "/removed.js", "/app.css?other=1"]) await expect(w[kind]()(request(path))).rejects.toThrow();
  });
});

describe("strategy ordering and writes", () => {
  it("networkFirst still prefers network and writes only its runtime cache", async () => {
    const w = await worker(); fetchMock.mockResolvedValue(new Response("NETWORK"));
    expect(await (await w.networkFirst({ ttl: 1000 })(request("/app.js"))).text()).toBe("NETWORK");
    expect(await (await w.rt.match("/app.js"))!.text()).toBe("NETWORK");
    expect(await (await w.pc.match("/app.js"))!.text()).toBe("CURRENT_JS");
  });
  it("SWR serves precache immediately and refreshes only runtime", async () => {
    const w = await worker(); fetchMock.mockResolvedValue(new Response("REFRESHED"));
    expect(await (await w.staleWhileRevalidate()(request("/app.js"))).text()).toBe("CURRENT_JS");
    await vi.waitFor(async () => { expect(await (await w.rt.match("/app.js"))!.text()).toBe("REFRESHED"); });
    expect(await (await w.pc.match("/app.js"))!.text()).toBe("CURRENT_JS");
  });
  it("cacheFirst max never trims precache or copies its hits", async () => {
    const w = await worker(); const before = (await w.pc.keys()).map((r) => r.url);
    expect(await (await w.cacheFirst({ max: 1 })(request("/app.js"))).text()).toBe("CURRENT_JS");
    fetchMock.mockResolvedValue(new Response("NETWORK"));
    await w.cacheFirst({ max: 1 })(request("/one.js")); await w.cacheFirst({ max: 1 })(request("/two.js"));
    expect((await w.rt.keys()).map((r) => new URL(r.url).pathname)).toEqual(["/two.js"]);
    expect((await w.pc.keys()).map((r) => r.url)).toEqual(before);
  });
});

describe("fetch dispatcher", () => {
  it.each([true, false])("serves an unmatched current precache hit with fallback=%s", async (fallback) => {
    const w = await worker(fallback); const response = w.dispatch(request("/app.js"));
    expect(response).toBeDefined(); expect(await (await response!).text()).toBe("CURRENT_JS");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("fetches an unmatched navigation online, rather than returning offline HTML", async () => {
    const w = await worker(); fetchMock.mockResolvedValue(new Response("LIVE_PAGE"));
    expect(await (await w.dispatch(request("/unvisited", {}, "navigate"))!).text()).toBe("LIVE_PAGE");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("uses offline HTML only for a failed navigation", async () => {
    const w = await worker();
    expect(await (await w.dispatch(request("/unvisited", {}, "navigate"))!).text()).toBe("OFFLINE_HTML");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each(["script", "style", "image", "font", ""])("never answers a failed routed %s with offline HTML", async (destination) => {
    const w = await worker(); w.registerRoute(() => true, w.networkFirst());
    const response = await w.dispatch(request("/unavailable", {}, "cors", destination));
    expect(response?.type).toBe("error"); expect(response?.status).toBe(0);
  });
  it("keeps a registered custom route ahead of precache", async () => {
    const w = await worker(); const strategy = vi.fn(async () => new Response("ROUTE"));
    w.registerRoute(/app\.js$/, strategy);
    expect(await (await w.dispatch(request("/app.js"))!).text()).toBe("ROUTE");
    expect(strategy).toHaveBeenCalledTimes(1);
  });
  it.each(["/unmatched.js", "https://other.test/unmatched.js"])("leaves an unneeded %s request to the browser", async (path) => {
    const w = await worker(); expect(w.dispatch(request(path))).toBeUndefined(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("keeps an explicit cross-origin route working", async () => {
    const w = await worker(); w.registerRoute(/other\.test/, async () => new Response("EXPLICIT"));
    expect(await (await w.dispatch(request("https://other.test/asset"))!).text()).toBe("EXPLICIT");
  });
  it.each(["POST", "PUT", "DELETE", "HEAD"])("leaves %s to the browser", async (method) => {
    const w = await worker(); const strategy = vi.fn(); w.registerRoute(() => true, strategy);
    expect(w.dispatch(request("/app.js", { method }))).toBeUndefined(); expect(strategy).not.toHaveBeenCalled();
  });
  it("leaves Range requests to the browser, even when an asset route matches", async () => {
    const w = await worker(); const strategy = vi.fn(); w.registerRoute(() => true, strategy);
    expect(w.dispatch(request("/app.js", { headers: { Range: "bytes=0-3" } }))).toBeUndefined(); expect(strategy).not.toHaveBeenCalled();
  });
  it.each(["same-origin", "cors"])("leaves only-if-cached/%s to the browser", async (mode) => {
    const w = await worker(); const strategy = vi.fn(); w.registerRoute(() => true, strategy);
    const req = request("/app.js", { cache: "only-if-cached", mode: "same-origin" }, mode);
    expect(w.dispatch(req)).toBeUndefined(); expect(strategy).not.toHaveBeenCalled();
  });
});
