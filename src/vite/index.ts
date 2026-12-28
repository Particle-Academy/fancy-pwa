/**
 * @particle-academy/fancy-pwa/vite
 *
 * `fancyPwa(options)` — a dependency-light Vite plugin that, on `build`:
 *   1. emits `manifest.webmanifest` from `options.manifest`,
 *   2. bundles your app's `sw.ts` (with Vite itself, apart from your app's build) and
 *      injects `self.__FANCY_PRECACHE` (the hashed asset filenames) +
 *      `self.__FANCY_VERSION` (a build hash) into it,
 *   3. injects the manifest <link>, a theme-color <meta>, and (optionally) a
 *      SW-registration <script> into `index.html`.
 *
 * In `serve`/dev it is a deliberate no-op so it never fights HMR. (Blade hosts
 * with no `index.html` inject the tags manually — see the README snippet.)
 *
 * Typed against Vite's `Plugin` via a peer import; `vite` is an OPTIONAL peer,
 * so importing this subpath only makes sense in a Vite build.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Plugin, ResolvedConfig, Rollup } from "vite";

/** Minimal Web App Manifest shape (the common fields apps actually set). */
export interface WebAppManifest {
  name: string;
  short_name?: string;
  description?: string;
  icons: Array<{ src: string; sizes: string; type?: string; purpose?: string }>;
  theme_color?: string;
  background_color?: string;
  display?: "fullscreen" | "standalone" | "minimal-ui" | "browser";
  orientation?: string;
  start_url?: string;
  scope?: string;
  shortcuts?: Array<{
    name: string;
    short_name?: string;
    url: string;
    description?: string;
    icons?: Array<{ src: string; sizes: string; type?: string }>;
  }>;
  [key: string]: unknown;
}

export interface FancyPwaPluginOptions {
  /** The web app manifest to emit. */
  manifest: WebAppManifest;
  /** Your app's service-worker entry, from the Vite root (e.g. `"resources/js/sw.ts"`). */
  sw: string;
  /** Emitted SW filename. Default `"sw.js"`. */
  swDest?: string;
  /** Emitted manifest filename. Default `"manifest.webmanifest"`. */
  manifestDest?: string;
  /** Inject a SW-registration <script> into index.html. Default `true`. */
  registerSw?: boolean;
  /** Also build/serve the SW in dev. Default `false` (don't fight HMR). */
  devSw?: boolean;
}

function hashOf(input: string): string {
  // Tiny, stable, dependency-free 32-bit FNV-1a → base36. Enough to key caches.
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

// The bare SW-registration JS body (no <script> wrapper): Vite's
// HtmlTagDescriptor supplies the <script> tag itself via `children`.
const REGISTER_SNIPPET = (swPath: string) =>
  `if('serviceWorker' in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('${swPath}')})}`;

// The two globals as they stand in the emitted worker, matched one at a time so
// a minifier that joins the statements does not hide them.
const PRECACHE_GLOBAL = /(__FANCY_PRECACHE=)\[(?:"(?:[^"\\]|\\.)*",?)*\]/;
const VERSION_GLOBAL = /(__FANCY_VERSION=)"[^"]*"/;

/**
 * Bundle the app's worker source into one minified classic script, with a Vite
 * build of its own. A classic worker can't evaluate ESM `import`s, so everything
 * is inlined.
 *
 * Vite does this rather than esbuild because Vite 8 no longer installs esbuild.
 * The app's plugins and config file stay out of it: they are written for pages,
 * and this plugin among them would start another worker build. What the worker
 * does share with the app is `resolve.alias`, tsconfig `paths` (Vite 8 and up)
 * and the `import.meta.env` values.
 */
async function bundleWorker(sw: string, app: ResolvedConfig): Promise<string> {
  const { build } = await import("vite");
  const fromRoot = resolve(app.root, sw);
  // Resolving a config can set these; the app's own build must not notice.
  const { NODE_ENV, VITE_USER_NODE_ENV } = process.env;
  try {
    const result = (await build({
      configFile: false,
      root: app.root,
      mode: app.mode,
      base: app.base,
      envDir: app.envDir,
      envPrefix: app.envPrefix,
      logLevel: "error",
      publicDir: false,
      // `tsconfigPaths` is unknown to the types, and ignored, before Vite 8.
      resolve: { alias: app.resolve.alias, ...{ tsconfigPaths: true } },
      // An inline config stops Vite looking for the app's PostCSS file.
      css: { postcss: {} },
      build: {
        write: false,
        emptyOutDir: false,
        watch: null,
        target: "es2020",
        minify: true,
        sourcemap: false,
        // Nothing but the script is kept, so nothing may be split off from it.
        assetsInlineLimit: Number.MAX_SAFE_INTEGER,
        rollupOptions: {
          // A path relative to the current directory worked before; keep it.
          input: existsSync(fromRoot) ? fromRoot : resolve(sw),
          output: { format: "iife", entryFileNames: "sw.js" },
        },
      },
    })) as Rollup.RollupOutput | Rollup.RollupOutput[];
    const { output } = Array.isArray(result) ? result[0] : result;
    return output[0].code;
  } finally {
    restoreEnv("NODE_ENV", NODE_ENV);
    restoreEnv("VITE_USER_NODE_ENV", VITE_USER_NODE_ENV);
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * The Fancy PWA Vite plugin. Heavy work runs only under `apply:"build"`.
 */
export function fancyPwa(options: FancyPwaPluginOptions): Plugin {
  const {
    manifest,
    sw,
    swDest = "sw.js",
    manifestDest = "manifest.webmanifest",
    registerSw = true,
    devSw = false,
  } = options;

  // Resolved from Vite's `base` in configResolved (e.g. "/build/" under
  // laravel-vite-plugin, "/" for a root SPA) so precache URLs + injected hrefs
  // point at the ACTUAL served asset paths, not a wrong "/"-rooted guess.
  let base = "/";
  // The SSR build (`vite build --ssr`) runs every plugin too, but its chunks
  // aren't the client assets the browser serves — emitting the SW/manifest there
  // (or letting SSR chunk names into the precache) yields 404s. Skip it.
  let isSsr = false;
  let app: ResolvedConfig;
  const join = (b: string, p: string): string =>
    "/" + [b.replace(/^\/+|\/+$/g, ""), p.replace(/^\/+/, "")].filter(Boolean).join("/");

  // A build that shares one plugin list between its client and server halves
  // resolves the config once, so `isSsr` alone cannot tell the halves apart.
  const isServer = (ctx: { environment?: { config: { consumer?: string } } }): boolean =>
    isSsr || ctx.environment?.config.consumer === "server";

  /**
   * The APP SHELL: entry chunks + CSS only, not every lazy route chunk (those
   * are runtime-cached on demand by the SW's staleWhileRevalidate). Keeps
   * install fast + the cache lean.
   */
  const shellFiles = (bundle: Rollup.OutputBundle): string[] =>
    Object.values(bundle)
      .filter((item): boolean => {
        if (item.fileName.endsWith(".map")) return false;
        if (item.fileName === swDest || item.fileName === manifestDest) return false;
        // A CSS input also produces an `isEntry` script with no code, which Vite
        // removes from the bundle. It is normally gone by the time we look.
        if (item.type === "chunk") return item.isEntry && (item.code?.trim().length ?? 0) > 0;
        return item.fileName.endsWith(".css");
      })
      .map((item) => item.fileName);

  const globalsFor = (files: string[]): { precache: string; version: string } => {
    const urls = files.map((file) => join(base, file));
    return { precache: JSON.stringify(urls), version: JSON.stringify(hashOf(urls.join("|"))) };
  };

  return {
    name: "fancy-pwa",
    apply: "build",

    /** Inject manifest link, theme-color, and SW registration into index.html. */
    transformIndexHtml: {
      order: "post",
      handler() {
        const tags: import("vite").HtmlTagDescriptor[] = [
          { tag: "link", attrs: { rel: "manifest", href: join(base, manifestDest) }, injectTo: "head" },
        ];
        if (manifest.theme_color) {
          tags.push({
            tag: "meta",
            attrs: { name: "theme-color", content: manifest.theme_color },
            injectTo: "head",
          });
        }
        if (registerSw) {
          tags.push({
            tag: "script",
            children: REGISTER_SNIPPET(join(base, swDest)),
            injectTo: "body",
          });
        }
        return tags;
      },
    },

    /**
     * Emit the manifest + the transformed, precache-injected SW.
     *
     * `order: "post"` matters: Vite's own CSS step drops the empty script of a
     * CSS input in an ordinary `generateBundle`, and other plugins add or rename
     * files there. Reading the bundle earlier lists files that are never written.
     */
    generateBundle: {
      order: "post",
      async handler(_outputOptions, bundle) {
        if (isServer(this)) return; // client build only: SSR chunks aren't browser-served

        // 1) Manifest.
        this.emitFile({
          type: "asset",
          fileName: manifestDest,
          source: JSON.stringify(manifest, null, 2),
        });

        // 2) The worker, with the precache globals in front. They are added to
        //    the finished script, so they run before any of its code and no
        //    minifier has rewritten them when writeBundle looks for them.
        const { precache, version } = globalsFor(shellFiles(bundle));
        const code =
          `globalThis.__FANCY_PRECACHE=${precache};globalThis.__FANCY_VERSION=${version};\n` +
          (await bundleWorker(sw, app));

        this.emitFile({ type: "asset", fileName: swDest, source: code });
      },
    },

    /**
     * The written output has the last word. A plugin whose own late hook ran
     * after ours can still have renamed or removed a file, so check the list
     * against the disk and correct it inside the worker when it differs. Usually
     * nothing differs and the worker is left exactly as it was written.
     */
    writeBundle: {
      order: "post",
      sequential: true,
      async handler(outputOptions, bundle) {
        if (isServer(this)) return;
        const dir = resolve(outputOptions.dir ?? dirname(outputOptions.file ?? ""));
        const swFile = resolve(dir, swDest);
        if (!existsSync(swFile)) return; // another plugin took the worker away

        const files: string[] = [];
        for (const file of shellFiles(bundle)) {
          if (existsSync(resolve(dir, file))) files.push(file);
          else this.warn(`${file} is not in the build output, so ${swDest} does not precache it.`);
        }

        const { precache, version } = globalsFor(files);
        const before = await readFile(swFile, "utf8");
        if (!PRECACHE_GLOBAL.test(before) || !VERSION_GLOBAL.test(before)) {
          this.warn(`${swDest} was rewritten by another plugin, so its precache list could not be checked.`);
          return;
        }
        const after = before
          .replace(PRECACHE_GLOBAL, (_match, name: string) => name + precache)
          .replace(VERSION_GLOBAL, (_match, name: string) => name + version);
        if (after !== before) await writeFile(swFile, after);
      },
    },

    configResolved(config) {
      app = config;
      // Capture the resolved public base ("/build/" under Laravel, "/" for a
      // root SPA) so precache URLs + injected hrefs are correct on every host.
      base = config.base || "/";
      isSsr = !!config.build?.ssr;
      // In dev (`serve`), `apply:"build"` already excludes us; this guard keeps
      // `devSw` meaningful if a host wires the plugin into a custom serve flow.
      if (config.command === "serve" && !devSw) return;
    },
  };
}

export default fancyPwa;
