// @vitest-environment node
/**
 * The worker's install and activate steps, run against a Cache that behaves as
 * the spec says: `add` and `addAll` refuse a non-OK response, and `addAll`
 * stores nothing at all when one address fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "https://app.test";

class SpecCache {
  store = new Map<string, Response>();
  async match(url: string): Promise<Response | undefined> {
    return this.store.get(url)?.clone();
  }
  async put(url: string, res: Response): Promise<void> {
    this.store.set(url, res);
  }
  async add(url: string): Promise<void> {
    await this.addAll([url]);
  }
  async addAll(urls: string[]): Promise<void> {
    const got = await Promise.all(
      urls.map(async (url) => {
        const res = await fetch(ORIGIN + url);
        if (!res.ok) throw new TypeError(`Request failed: ${url}`);
        return [url, res] as const;
      }),
    );
    for (const [url, res] of got) this.store.set(url, res);
  }
}

type Listener = (event: { waitUntil(p: Promise<unknown>): void }) => void;

let stores: Map<string, SpecCache>;
let listeners: Map<string, Listener>;
let skipWaiting: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  stores = new Map();
  listeners = new Map();
  skipWaiting = vi.fn(async () => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("addEventListener", (type: string, fn: Listener) => void listeners.set(type, fn));
  vi.stubGlobal("clients", { claim: async () => {} });
  vi.stubGlobal("skipWaiting", skipWaiting);
  vi.stubGlobal("caches", {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new SpecCache());
      return stores.get(name)!;
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function serve(files: Record<string, number | "offline">): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const answer = files[url.slice(ORIGIN.length)] ?? 404;
    if (answer === "offline") throw new TypeError("Failed to fetch");
    return new Response(`new ${url}`, { status: answer });
  });
}

async function worker(version: string, injected: string[], extra: string[] = []) {
  vi.stubGlobal("__FANCY_PRECACHE", injected);
  vi.stubGlobal("__FANCY_VERSION", version);
  const sw = await import("../src/sw/index");
  sw.precache(extra);
  const run = async (type: string) => {
    const work: Promise<unknown>[] = [];
    listeners.get(type)!({ waitUntil: (p) => void work.push(p) });
    await Promise.all(work);
  };
  return { install: () => run("install"), activate: () => run("activate"), name: sw.cacheNames.precache };
}

describe("service worker install", () => {
  it("caches every address when all of them answer, and says nothing", async () => {
    serve({ "/a.js": 200, "/a.css": 200 });
    const w = await worker("2", ["/a.js", "/a.css"]);
    await w.install();

    expect([...stores.get(w.name)!.store.keys()].sort()).toEqual(["/a.css", "/a.js"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("still installs when one file is missing, and caches the rest", async () => {
    serve({ "/a.js": 200 });
    const w = await worker("2", ["/a.js", "/gone.css"]);
    await expect(w.install()).resolves.toBeUndefined();

    expect([...stores.get(w.name)!.store.keys()]).toEqual(["/a.js"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("/gone.css");
  });

  it.each([404, 500, 503])("never caches a %i response", async (status) => {
    serve({ "/a.js": status });
    const w = await worker("2", ["/a.js"]);
    await w.install();

    expect(stores.get(w.name)!.store.size).toBe(0);
  });

  it("still installs when the network drops, without taking over by itself", async () => {
    serve({ "/a.js": "offline", "/a.css": 200 });
    const w = await worker("2", ["/a.js", "/a.css"]);
    await w.install();

    expect([...stores.get(w.name)!.store.keys()]).toEqual(["/a.css"]);
    expect(skipWaiting).not.toHaveBeenCalled();
  });

  it("carries over the previous version's copy of a page it could not fetch", async () => {
    const old = new SpecCache();
    await old.put("/offline.html", new Response("old offline page"));
    stores.set("fancy-pwa-precache-1", old);
    serve({ "/offline.html": "offline" });

    const w = await worker("2", [], ["/offline.html"]);
    await w.install();
    await w.activate();

    expect([...stores.keys()]).toEqual([w.name]);
    expect(await (await stores.get(w.name)!.match("/offline.html"))!.text()).toBe("old offline page");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
