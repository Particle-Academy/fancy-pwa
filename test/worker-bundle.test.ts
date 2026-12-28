// @vitest-environment node
/**
 * How the app's worker source becomes `sw.js`, in REAL Vite builds. The worker
 * is then run in a bare context, because "the text looks right" does not show
 * that it evaluates as a classic script.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { build, version as viteVersion, type InlineConfig, type Plugin, type Rollup } from "vite";
import { fancyPwa } from "../src/vite/index";

// An app on Vite 8 has no esbuild unless it asked for one. Vite 6 itself needs
// it, so it cannot be uninstalled here: this makes it unresolvable for OUR code.
vi.mock("esbuild", () => {
  throw new Error("Cannot find package 'esbuild'");
});

const viteMajor = Number(viteVersion.split(".")[0]);
const SW_TOOLKIT = fileURLToPath(new URL("../src/sw/index.ts", import.meta.url)).split(path.sep).join("/");

let root: string;

function write(file: string, text: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fancy-pwa-worker-")));
  write("package.json", `{ "type": "module" }`);
  write("src/app.css", "body { color: red }");
  write("src/app.js", `document.title = "app";`);
  write("src/sw.ts", `self.seen = [self.__FANCY_PRECACHE, self.__FANCY_VERSION];`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** `sw` is relative on purpose: the temp root is never the current directory. */
function config(extra: InlineConfig = {}, plugins: Plugin[] = []): InlineConfig {
  return {
    root,
    configFile: false,
    logLevel: "silent",
    publicDir: false,
    plugins: [fancyPwa({ manifest: { name: "T", icons: [] }, sw: "src/sw.ts" }), ...plugins],
    ...extra,
    build: {
      outDir: "dist",
      rollupOptions: { input: [path.join(root, "src/app.css"), path.join(root, "src/app.js")] },
      ...extra.build,
    },
  };
}

const workerCode = (): string => fs.readFileSync(path.join(root, "dist/sw.js"), "utf8");

/** Evaluate the worker as a classic script and hand back its global scope. */
function runWorker(): Record<string, any> {
  const scope: Record<string, any> = { addEventListener: () => {}, console };
  scope.self = scope;
  vm.runInNewContext(workerCode(), scope);
  return scope;
}

describe("the worker bundle", () => {
  it("builds when esbuild cannot be resolved", async () => {
    await build(config());
    expect(runWorker().seen[0]).toHaveLength(2);
  });

  it("sets both globals before any of the app's worker code runs", async () => {
    write("src/first.ts", `self.first = self.__FANCY_PRECACHE.length + ":" + typeof self.__FANCY_VERSION;`);
    write("src/sw.ts", `import "./first"; import { precache } from ${JSON.stringify(SW_TOOLKIT)}; precache([]);`);
    await build(config());

    expect(runWorker().first).toBe("2:string");
  });

  it("is one minified classic script, dynamic imports included", async () => {
    write("src/later.ts", `export const later = "loaded later";`);
    write(
      "src/sw.ts",
      `const aLongLocalName: string = "x"; self.out = aLongLocalName;\nself.wait = import("./later").then((m) => m.later);`,
    );
    await build(config());

    expect(workerCode()).not.toContain("aLongLocalName");
    expect(await runWorker().wait).toBe("loaded later");
    expect(fs.readdirSync(path.join(root, "dist/assets")).some((f) => f.includes("later"))).toBe(false);
  });

  it("resolves the worker and its packages from the app's root", async () => {
    write("node_modules/some-pkg/package.json", `{ "name": "some-pkg", "main": "index.js" }`);
    write("node_modules/some-pkg/index.js", `export const word = "from the package";`);
    write("src/sw.ts", `import { word } from "some-pkg"; self.word = word;`);
    await build(config());

    expect(runWorker().word).toBe("from the package");
  });

  it("follows the app's `resolve.alias`", async () => {
    write("lib/word.ts", `export const word = "aliased";`);
    write("src/sw.ts", `import { word } from "@/word"; self.word = word;`);
    await build(config({ resolve: { alias: { "@": path.join(root, "lib") } } }));

    expect(runWorker().word).toBe("aliased");
  });

  // Vite learned `tsconfig` paths in version 8. Below that the alias has to be
  // in `resolve.alias`, and the build says so instead of writing a bad worker.
  it("follows `paths` in tsconfig on Vite 8, and fails loudly below it", async () => {
    write("tsconfig.json", `{ "compilerOptions": { "paths": { "~/*": ["./lib/*"] } }, "include": ["src", "lib"] }`);
    write("lib/word.ts", `export const word = "from paths";`);
    write("src/sw.ts", `import { word } from "~/word"; self.word = word;`);

    if (viteMajor >= 8) {
      await build(config());
      expect(runWorker().word).toBe("from paths");
    } else {
      await expect(build(config())).rejects.toThrow("~/word");
    }
  });

  it("gives the worker the app's environment values", async () => {
    write(".env", "VITE_WORD=hello\nSECRET_WORD=hidden\n");
    write(
      "src/sw.ts",
      `self.out = [process.env.NODE_ENV, import.meta.env.MODE, import.meta.env.PROD, import.meta.env.BASE_URL, import.meta.env.VITE_WORD, import.meta.env.SECRET_WORD];`,
    );
    vi.stubEnv("NODE_ENV", "production");
    await build(config({ base: "/build/", mode: "staging" }));

    expect([...runWorker().out]).toEqual(["production", "staging", true, "/build/", "hello", undefined]);
    expect(workerCode()).not.toContain("hidden");
  });

  it("keeps the app's plugins away from the worker, and does not run them twice", async () => {
    const transformed: string[] = [];
    let starts = 0;
    await build(
      config({}, [
        {
          name: "app-plugin",
          buildStart() {
            starts++;
          },
          transform(_code, id) {
            transformed.push(path.basename(id));
          },
        },
      ]),
    );

    expect(starts).toBe(1);
    expect(transformed).toContain("app.js");
    expect(transformed).not.toContain("sw.ts");
  });

  it("leaves the output folder and the process environment alone", async () => {
    write("dist/keep.txt", "mine");
    write("public/robots.txt", "public file");
    write(".env", "NODE_ENV=development\n");
    let seen: unknown[] = [];
    const state = () => [process.env.NODE_ENV, process.env.VITE_USER_NODE_ENV, process.cwd()];
    let before: unknown[] = [];
    vi.stubEnv("NODE_ENV", undefined);
    vi.stubEnv("VITE_USER_NODE_ENV", undefined);
    await build(
      config({ build: { emptyOutDir: false } }, [
        {
          name: "state",
          buildStart() {
            before = state();
          },
          writeBundle() {
            seen = state();
          },
        },
      ]),
    );

    expect(seen).toEqual(before);
    expect(fs.readFileSync(path.join(root, "dist/keep.txt"), "utf8")).toBe("mine");
    expect(fs.existsSync(path.join(root, "dist/robots.txt"))).toBe(false);
  });

  it("builds the worker again on every rebuild in watch mode", async () => {
    const watcher = (await build(
      config({ build: { watch: { chokidar: { usePolling: true, interval: 50 } } } }),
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
      expect(runWorker().round).toBeUndefined();

      const again = built();
      write("src/sw.ts", `self.round = 2;`);
      write("src/app.css", "body { color: green }");
      await again;
      expect(runWorker().round).toBe(2);
    } finally {
      await watcher.close();
    }
  }, 20_000);
});
