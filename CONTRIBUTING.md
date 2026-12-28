# Contributing to @particle-academy/fancy-pwa

Notes for anyone, human or agent, working ON this package's code. How to USE the
package is in [AGENTS.md](./AGENTS.md); what it is, is in [README.md](./README.md).
`CLAUDE.md` is a symlink to this file, so Claude Code reads these notes when it
works in this repo.

## Build and test

```bash
npm run build       # tsup
npm run dev         # tsup --watch
npm run lint        # tsc --noEmit && eslint .
npm test            # vitest run
```

- Tests live in `test/`.
- Entries: `.` (React hooks, components, provider), `./vite` (the build
  plugin), `./sw` (the service-worker strategy toolkit), `./styles.css`.
- Every hook is window-guarded with no module-level browser access, so the
  package imports cleanly into an SSR bundle; `test/ssr.test.tsx` covers it.
- `@particle-academy/fancy-auto-common` is a lazily imported optional peer:
  absent, the activity broadcast is a silent no-op.

The production-worker browser check is `node scripts/check-offline.mjs` after
`npm run build`. It copies the worker example directly from README.md, builds
two apps, and checks online/offline reloads, a cold precached asset, an update
and a partial install. Use an already-installed Playwright module and browser:
set `PLAYWRIGHT_MODULE` and `PLAYWRIGHT_BROWSERS_PATH` if they are not on the
normal module/browser paths. No browser or package is installed by the check.
`PWA_RESULTS_DIR` selects a fresh results directory; `VITE_MODULE` optionally
selects another installed Vite package for both the app and worker builds.
The check owns its temporary loopback servers and closes them and the browser
in `finally`. Chromium 159 crashes on `only-if-cached` even with a bare
pass-through worker, so that browser case is reported as unverified; the
dispatcher unit tests cover it in both request modes.

## Changelog

Update `CHANGELOG.md` (`## [Unreleased]`) in the same commit as the change.
