# Changelog

Notable changes to `@particle-academy/fancy-pwa`.

**BREAKING** marks anything that can stop working on upgrade. This package is
pre-1.0, so breaking changes land in MINOR releases — read those entries before
upgrading.

> Entries below **1.0** were reconstructed from git history when this file was
> introduced, so they summarise commit subjects rather than consumer impact.
> Everything from the next release onward is written by hand, in the same commit
> as the change.

---

## [Unreleased]

## 0.3.1 — 2026-12-27

### Fixed

- The default service-worker strategies now read this build's precache after
  their runtime cache, preserving network-first and background refresh order.
  Unmatched precached assets are served directly; other unmatched requests use
  the network. This fixes missing assets on the first offline reload and the
  README example returning offline HTML for scripts even while online. Explicit
  `cacheName` behavior is unchanged; precache hits are never copied into runtime
  or trimmed by its entry limit. **What to do:** update and rebuild the worker.
- `offlineFallback` now answers failed navigations only. Unavailable scripts,
  styles, images, fonts and fetches fail instead of receiving HTML. Non-GET,
  Range, cache-only and unmatched cross-origin requests are left to the browser.
  **What to do:** update and rebuild; if an app deliberately needs a custom
  response for an asset, provide that behavior in its route strategy.

## 0.3.0 — 2026-12-27

### Changed

- **BREAKING on Vite 7 and older, for a rare setup:** a worker that imports through an
  alias found only in tsconfig `paths` no longer builds. The build stops and names
  the import. **What to do:** add that alias to `resolve.alias`. On Vite 8, or
  without such an alias, do nothing.

### Fixed

- **The service worker's precache list only names files the build wrote.** The
  list was read before Vite and other plugins had finished with the output, so
  it could name a file that was renamed or dropped afterwards. One known case:
  Vite 6 with `build.sourcemap` on and a CSS file as an input. The list is now
  read last and checked against the files on disk. **What to do:** update this
  package and rebuild. If a listed file still answers 404, visitors are probably
  getting `sw.js` from an earlier build: copy it again after every build if you
  serve it from another place, and serve it with `Cache-Control: no-cache`, never
  `immutable` or a long `max-age`. The README now says so too.
- **A stylesheet another plugin adds late is now precached too**, for example the
  fonts file `laravel-vite-plugin` writes. Nothing to do.
- **One missing file no longer stops the service worker from installing.** Each
  file is cached on its own. One that fails is skipped with a `console.warn`,
  and an error response is never cached. If the previous version had a copy of
  that file, the copy is kept. **What to do:** update and rebuild.
- **The build works on Vite 8 without esbuild installed.** Vite 8 no longer
  brings esbuild with it, so the build stopped with "Cannot find package
  'esbuild'". Vite itself now bundles your worker. **Affected:** apps on Vite 8
  that do not have esbuild. **What to do:** update. If you added esbuild only for
  this, you can remove it. What else changes in the worker:
  - The `sw` path is read from the Vite root first, then from the current
    directory as before.
  - `import.meta.env` now holds your app's values; it was empty before.
    `process.env.NODE_ENV` follows your build; it was always `"production"`.
  - Your app's `resolve.alias` now works in the worker. tsconfig `paths` work on
    Vite 8 only; see Changed above.
- **No `sw.js` or web manifest in the server output** when one Vite build makes
  both the client and the server bundle with shared plugins. Nothing to do.
- `sw.js` and the web manifest are now added to the bundle after other plugins'
  ordinary `generateBundle` hooks. Nothing to do, unless a plugin of yours reads
  them from the bundle there: give that hook `order: "post"` and list the plugin
  after `fancyPwa()`.

## 0.2.1 — 2026-12-25

### Changed

- Use Vitest, jsdom and a local React createRoot/act test harness; remove testing-library development dependencies without changing assertions or test counts.

- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Releases need a lab-run certificate.** `publish.yml` gains a read-only
  `lab-certificate` job that every publishing job needs: a tag is published only
  when the fancy-labs lab has certified that exact version and commit. Consumers
  do nothing; this changes how releases are cut, not what the package does.

- Test environment: jsdom moved to 30 (devDependency only), dropping the deprecated `whatwg-encoding`. Consumer action: none.
- Rebranded the display name to Fancy Dev Kit (README and package description). Package names, the npm scope, URLs and the `fancy-ui` MCP id are unchanged.
- **Docs:** `AGENTS.md` added: the guide to using this package (install, its entries on the Fancy MCP catalog server, API essentials, traps), and it ships in the package. `CONTRIBUTING.md` added for the contributor notes, with `CLAUDE.md` as a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.
- CI: re-pin org third-party allowlist to 2614224

### Fixed

- **A first visit no longer reloads the page.** The first service worker claims the page, and that was taken for an update: the page reloaded about a second in, losing a one-time message and anything typed into a form. The page now reloads only when a new version replaces one that was already in control. Nothing to do.
- **`CHANGELOG.md` is now in the published tarball.** `files` did not whitelist it, so npm never shipped it — and this package puts breaking changes in MINOR releases and tells you in the README to read the entry before taking one. The instruction existed for the author, who has the file, and not for the consumer, who is the only one being instructed. Nothing for you to do; the file simply arrives from this release on.

### Security

- Patch the cross-spawn development dependency tree for GHSA-ghv9-86vm-4v8m on Windows; the published package is unchanged.

- Patch the Vite development dependency tree for GHSA-p4f5-76q4-ffq7; dev-server only; the published package is unchanged.

- Update Vitest to 4.1.12 for security fixes; dev toolchain only, nothing to do.

- `source-map-js` is pinned forward to `^1.2.2` via `overrides`. Versions up to
  1.2.1 allow an event-loop denial of service through indexed source-map section
  offsets, and it arrives here transitively through the build toolchain.
  **Nothing for a consumer to do, and no runtime change**: an npm package does
  not ship a lockfile, so this governs builds OF this repo, not anything
  installed FROM it. Recorded rather than left silent because the override it
  sits beside — `shell-quote` `^1.9.0`, added for an earlier advisory — was
  carried with no note of why, and had drifted back inside the vulnerable range
  before anyone looked.
- **Dev toolchain only — no runtime change, nothing for consumers to do.** The
  lockfile now resolves `vite` 6.4.5 (was 6.4.3), whose bundled
  `launch-editor` fixes GHSA-587h-7wmj-h5pm (HIGH, `fs.existsSync()` check
  bypassable on Windows), GHSA-698v-4r3x-3vcv (`escapeCmdArgs()` omits `%`
  escaping on Windows) and GHSA-r825-w8mm-5pxw (editor CLI flag
  misinterpretation). `vite` is only reached through the test/dev toolchain
  and the published package does not ship our lockfile, so the exposure was
  this repo's own dev server.

## 0.2.0 — 2026-08-07

### Changed

- **BREAKING — Node 22 is now declared as the floor.** `engines.node` is `>=22`, where this package previously declared **nothing at all**.

  Declaring nothing was not the same as supporting old Node: a consumer on 18 installed cleanly and found out at runtime.

  **What you must do:** on Node 22 or newer, nothing. Note npm only *warns* on an `engines` mismatch while **pnpm fails the install**, so this surfaces differently depending on your package manager. Node 18 is end-of-life and 20 is maintenance-only.

- **BREAKING — React 18 is no longer supported.** `peerDependencies.react` / `react-dom` are now `^19.0.0`.

  **What you must do:** on React 19, nothing. On React 18, stay on the previous release, or upgrade your app to 19 first.

  React 18 support was a claim nothing tested — every build and test in this package ran against 19, so the 18 half of the old range was never executed. An untested compatibility claim is worse than an absent one, because it reads as support.

### Why

These are the kit 0.5 platform floors, applied across every package at once so a consumer never has to resolve a mix. **No API changed, nothing was removed, nothing was renamed** — only what the package requires.

## 0.1.7 — 2026-06-27

### Fixed

- **vite:** drop bad-tag-filter regexp from SW-registration injection

## 0.1.6 — 2026-06-19

- Maintenance only (2 internal commits).

## 0.1.5 — 2026-06-18

### Fixed

- **vite:** skip CSS-only facade entry chunks in precache (0.1.5)

## 0.1.4 — 2026-06-18

### Fixed

- **vite:** skip SSR build + precache the app shell only (0.1.4)

## 0.1.3 — 2026-06-18

### Fixed

- **build:** keep esbuild external in the /vite plugin bundle (0.1.3)

## 0.1.2 — 2026-06-18

### Fixed

- **vite:** bundle the service worker (inline imports) so classic SWs evaluate (0.1.2)

## 0.1.1 — 2026-06-18

### Fixed

- **vite:** respect Vite's resolved base in precache URLs + injected hrefs (0.1.1)

## 0.1.0 — 2026-06-18

### Added

- fancy-pwa v0.1.0 — installable + offline PWA layer for Fancy UI
