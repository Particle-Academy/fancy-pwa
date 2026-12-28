// @vitest-environment node
/**
 * REAL Vite builds in a temp folder. The promise under test: every address in
 * the emitted worker's `__FANCY_PRECACHE` is a file the build wrote. Nothing
 * here fakes a bundle object, because a fake one cannot disagree with the disk.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, createBuilder, type InlineConfig, type Plugin, type Rollup } from "vite";
import { fancyPwa, type FancyPwaPluginOptions } from "../src/vite/index";

const SW_TOOLKIT = fileURLToPath(new URL("../src/sw/index.ts", import.meta.url)).split(path.sep).join("/");
const OUT = "public/build";

let root: string;

function write(file: string, text: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fancy-pwa-build-")));
  write("src/app.css", "body { color: red }");
  write("src/app.js", `import("./lazy.js").then((m) => m.default()); document.title = "app";`);
  write("src/lazy.js", `export default () => { document.title = "lazy"; };`);
  write("src/ssr.js", `export const render = () => "html";`);
  write("src/sw.ts", `import { precache } from ${JSON.stringify(SW_TOOLKIT)}; precache([]);`);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function pwa(options: Partial<FancyPwaPluginOptions> = {}): Plugin {
  return fancyPwa({ manifest: { name: "T", icons: [] }, sw: path.join(root, "src/sw.ts"), ...options });
}

/** The shape laravel-vite-plugin produces: a CSS input, a JS input, base /build/. */
function config(plugins: Plugin[], buildOptions: InlineConfig["build"] = {}): InlineConfig {
  return {
    root,
    configFile: false,
    logLevel: "silent",
    base: "/build/",
    publicDir: false,
    plugins,
    build: {
      outDir: OUT,
      manifest: "manifest.json",
      rollupOptions: { input: [path.join(root, "src/app.css"), path.join(root, "src/app.js")] },
      ...buildOptions,
    },
  };
}

function readWorker(swFile = "sw.js", out = OUT) {
  const code = fs.readFileSync(path.join(root, out, swFile), "utf8");
  const list = /__FANCY_PRECACHE=(\[.*?\])/.exec(code);
  const version = /__FANCY_VERSION="([^"]*)"/.exec(code);
  if (!list || !version) throw new Error("the worker carries no precache globals");
  return { code, list: JSON.parse(list[1]) as string[], version: version[1] };
}

/** Listed addresses with no file behind them, under a `/build/` base. */
function missing(list: string[], out = OUT): string[] {
  return list.filter((url) => !fs.existsSync(path.join(root, out, url.replace(/^\/build\//, ""))));
}

/** Renames every entry and stylesheet after all ordinary hooks have run. */
function renameLate(): Plugin {
  return {
    name: "rename-late",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        for (const [key, item] of Object.entries(bundle)) {
          if (item.fileName === "sw.js") continue;
          if (!item.fileName.endsWith(".css") && !(item.type === "chunk" && item.isEntry)) continue;
          const next = item.fileName.replace(/(\.\w+)$/, "-renamed$1");
          delete bundle[key];
          item.fileName = next;
          bundle[next] = item;
        }
      },
    },
  };
}

describe("fancyPwa in a real build", () => {
  it("lists the entry script and the stylesheet, not lazy chunks, under `base`", async () => {
    await build(config([pwa()]));
    const { list } = readWorker();

    expect(list).toHaveLength(2);
    expect(list.filter((u) => /^\/build\/assets\/app-[^/]+\.js$/.test(u))).toHaveLength(1);
    expect(list.filter((u) => /^\/build\/assets\/app-[^/]+\.css$/.test(u))).toHaveLength(1);
    expect(missing(list)).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(root, OUT, "manifest.webmanifest"), "utf8")).name).toBe("T");
  });

  it("does not list the script Vite drops for a CSS input when source maps are on", async () => {
    await build(config([pwa()], { sourcemap: true }));
    const { list } = readWorker();

    expect(missing(list)).toEqual([]);
    expect(list).toHaveLength(2);
  });

  it("lists the final names when a later plugin renames the files", async () => {
    await build(config([pwa(), renameLate()]));
    const { list } = readWorker();

    expect(missing(list)).toEqual([]);
    expect(list).toHaveLength(2);
    expect(list.every((u) => u.includes("-renamed."))).toBe(true);
  });

  it("corrects a worker at a custom swDest too", async () => {
    await build(config([pwa({ swDest: "pwa/worker.js" }), renameLate()]));
    const { list } = readWorker("pwa/worker.js");

    expect(missing(list)).toEqual([]);
    expect(list).toHaveLength(2);
    expect(fs.existsSync(path.join(root, OUT, "sw.js"))).toBe(false);
  });

  it("leaves out, with a warning, a file that is gone from the disk", async () => {
    const warnings: string[] = [];
    const cfg = config([
      pwa(),
      {
        name: "delete-on-disk",
        writeBundle(options, bundle) {
          for (const name of Object.keys(bundle)) {
            if (name.endsWith(".css")) fs.rmSync(path.join(options.dir!, name));
          }
        },
      },
    ]);
    cfg.build!.rollupOptions!.onwarn = (w) => void warnings.push(w.message);
    await build(cfg);
    const { list } = readWorker();

    expect(missing(list)).toEqual([]);
    expect(list).toHaveLength(1);
    expect(warnings.join("\n")).toMatch(/app-[^/]+\.css/);
  });

  it("lists a stylesheet that another plugin emits while the bundle is generated", async () => {
    await build(
      config([
        pwa(),
        {
          name: "emit-css",
          enforce: "post",
          generateBundle() {
            this.emitFile({ type: "asset", name: "fonts.css", source: "@font-face{}" });
          },
        },
      ]),
    );
    const { list } = readWorker();

    expect(list.some((u) => /fonts-[^/]+\.css$/.test(u))).toBe(true);
    expect(missing(list)).toEqual([]);
  });

  it("keeps the worker in the bundle, with the right list, when nothing is written", async () => {
    const result = (await build(config([pwa()], { write: false, sourcemap: true }))) as Rollup.RollupOutput;
    const names = result.output.map((o) => o.fileName);
    const worker = result.output.find((o) => o.fileName === "sw.js") as Rollup.OutputAsset;
    const list = JSON.parse(/__FANCY_PRECACHE=(\[.*?\])/.exec(String(worker.source))![1]) as string[];

    expect(names).toContain("manifest.webmanifest");
    expect(list).toHaveLength(2);
    for (const url of list) expect(names).toContain(url.replace("/build/", ""));
  });

  it("keeps text another plugin added to the worker when it corrects the list", async () => {
    await build(
      config([
        pwa(),
        renameLate(),
        {
          name: "banner",
          enforce: "post",
          generateBundle: {
            order: "post",
            handler(_o, bundle) {
              const worker = bundle["sw.js"] as Rollup.OutputAsset;
              worker.source = `/* house banner */${String(worker.source)}`;
            },
          },
        },
      ]),
    );
    const { code, list } = readWorker();

    expect(code.startsWith("/* house banner */")).toBe(true);
    expect(missing(list)).toEqual([]);
  });

  it("changes the version when an asset changes, and only then", async () => {
    await build(config([pwa(), renameLate()]));
    const first = readWorker().version;
    await build(config([pwa(), renameLate()]));
    expect(readWorker().version).toBe(first);

    write("src/app.css", "body { color: blue }");
    await build(config([pwa(), renameLate()]));
    expect(readWorker().version).not.toBe(first);
  });

  it("emits nothing in an SSR build", async () => {
    await build(
      config([pwa()], { outDir: "ssr", ssr: true, rollupOptions: { input: path.join(root, "src/ssr.js") } }),
    );
    expect(fs.existsSync(path.join(root, "ssr/sw.js"))).toBe(false);
    expect(fs.existsSync(path.join(root, "ssr/manifest.webmanifest"))).toBe(false);
  });

  it("emits nothing for the server half of a build that shares its plugins", async () => {
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      base: "/build/",
      publicDir: false,
      plugins: [pwa()],
      builder: { sharedPlugins: true, sharedConfigBuild: true },
      environments: {
        client: { build: { outDir: OUT, rollupOptions: { input: path.join(root, "src/app.js") } } },
        ssr: { build: { outDir: "ssr", ssr: true, rollupOptions: { input: path.join(root, "src/ssr.js") } } },
      },
    });
    await builder.buildApp();

    expect(missing(readWorker().list)).toEqual([]);
    expect(fs.readdirSync(path.join(root, "ssr")).some((f) => f.startsWith("ssr."))).toBe(true);
    expect(fs.existsSync(path.join(root, "ssr/sw.js"))).toBe(false);
  });

  it("follows the names through a rebuild in watch mode", async () => {
    const watcher = (await build(
      config([pwa(), renameLate()], { watch: { chokidar: { usePolling: true, interval: 50 } } }),
    )) as Rollup.RollupWatcher;
    const built = () =>
      new Promise<void>((resolve, reject) => {
        const listen = (event: Rollup.RollupWatcherEvent) => {
          if (event.code !== "END" && event.code !== "ERROR") return;
          watcher.off("event", listen);
          if (event.code === "ERROR") reject(event.error);
          else resolve();
        };
        watcher.on("event", listen);
      });

    try {
      await built();
      const first = readWorker();
      expect(missing(first.list)).toEqual([]);

      const again = built();
      write("src/app.css", "body { color: green }");
      await again;
      const second = readWorker();
      expect(missing(second.list)).toEqual([]);
      expect(second.list).toHaveLength(2);
      expect(second.version).not.toBe(first.version);
    } finally {
      await watcher.close();
    }
  }, 20_000);
});
