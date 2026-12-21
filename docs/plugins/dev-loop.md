# Development Loop

The `daintree-plugin` CLI provides the plugin author's tooling. Install it as a dev dependency or use `npx`.

> Working inside the Daintree repo itself? The CLI is the workspace package at `packages/daintree-plugin`; after `npm run packages:build` you can run that local build directly with `node packages/daintree-plugin/dist/cli.js <command>` instead of the published one.

> **Maintainers.** Five packages release from this repository: `@daintreehq/plugin-sdk`, `@daintreehq/plugin-vite`, `daintree-plugin` and `create-daintree-plugin` are on npm at 0.1.0, and `@daintreehq/tour` is in the release workflow but has not had its first publish yet. Every release follows the same procedure: the version bump rides a normal PR to `develop`, reaches `main` with the next app release, and the per-package tag (`sdk-v*`, `plugin-vite-v*`, `daintree-plugin-v*`, `create-daintree-plugin-v*`, `tour-v*`) is cut from `main`. `.github/workflows/release-packages.yml` fires on those tags and publishes every package whose version is not yet on the registry, authenticating with npm Trusted Publishing (OIDC, no stored token). Before publishing, the workflow runs `scripts/ci/packages-consumer-smoke.mjs`, which every PR also runs as CI's `packages` job: it packs the tarballs, imports every export, and scaffolds, typechecks, builds, validates and packages a plugin against them, failing when a scaffold's version range would not accept the versions being released. It needs the registry for third-party dependencies but no credentials, so run it locally after `npm run packages:build` to check a release before tagging. The `release-packages` skill in `.claude/skills/release-packages/` drives it end to end — which packages changed, the pre-1.0 version cascade through dependents and the scaffold's pinned ranges, the bump PR and the tags. The one case the workflow cannot cover is a package that has never been published, since npm registers a trusted publisher only against an existing package: a new package's first version goes up by hand, then the workflow takes over. That is where `@daintreehq/tour` stands: publish its 0.2.0 by hand (`npm publish --workspace=packages/tour --access public` from a logged-in machine after `npm run packages:build`), register this repository and workflow as its trusted publisher on npmjs.com, then remove the "not published" notes from this note, the status block in [README.md](./README.md) and [tours.md](./tours.md). Until then a package tag still publishes the other four, which go first, but the run fails at the tour's publish step.

```bash
npm install --save-dev daintree-plugin
# or
npx daintree-plugin <command>
```

The CLI needs Node.js 22.13 or newer (`engines.node` is `>=22.13` in every published package).

> **What the npm release has.** `daintree-plugin` 0.1.0 is the version on npm today, and parts of this page describe the CLI in this repository, which is ahead of it: [`lint`](#daintree-plugin-lint-dir), [`skill add`](#daintree-plugin-skill-add-name), the [`tour`](#daintree-plugin-tour) commands, the optional `[dir]` on `validate`, `dev`'s metrics table and `--no-metrics`, and `doctor`'s lint pass and `--no-lint`. Each is marked where it appears. The 0.1.0 CLI also embeds an older manifest schema, so its `validate`, `doctor` and `package` refuse a manifest that uses anything added since — `databases`, `tours`, a `location: "settings"` view, the settings fields `required` and `editor`, a panel `toolbar`, `mcpName`, `platforms`, `remote`, or the `terminal:read`, `project:dispatch` and `panel:focus-read` capabilities; use a CLI built from this repository for those. The same goes for the SDK: `@daintreehq/plugin-sdk` 0.1.0 exports `.`, `./files`, `./react` and `./testing`, but not `./data`, `./plugin-ui` or `./view-globals`, and its `/react` has only `useHostChannel`, `usePluginEvent`, `usePluginPanelEvent` and `loadDocumentPackage`. `@daintreehq/plugin-vite` 0.1.0 externalizes React alone: its `HOST_IMPORTMAP_SPECIFIERS` has neither `@daintreehq/plugin-ui` nor the `@daintreehq/tour` entries, so a view or tour scene importing them has to name them in `daintreePlugin({ externals: [...] })` or build with a `@daintreehq/plugin-vite` from this repository.

## Commands

### `daintree-plugin new [name]`

Scaffolds a new plugin project. Interactive — prompts for the plugin name when it is omitted (it doubles as the directory name), then publisher, display name and template.

```bash
npx daintree-plugin new my-plugin [--publisher acme] [--template command|view|mcp|full] [--project] [--yes]
```

`--publisher` and `--template` pre-fill their prompts and skip them; the display name has no flag and is only ever asked for interactively. For an unattended run, `--yes` skips every prompt: it requires a positional name and `--publisher`, defaults the template to `command`, and derives the display name from the plugin name (`issue-helper` → `Issue Helper`). That is the form to use from CI or from an agent.

Interactively, an invalid name, publisher or `--template` value (or an `mcp`/`full` template with `--project`, or `--project` outside a project) cancels the prompt and exits 0 without writing anything. Under `--yes` the same mistakes, and a missing name or `--publisher`, exit 1. Either way an existing target directory is an error (exit 1), never overwritten.

Creates `./my-plugin/` with:

- `plugin.json` — starter manifest, with a `$schema` pointing at the generated JSON Schema so an editor flags a misspelled field (see [`schema`](#daintree-plugin-schema))
- `package.json` — `build`, `validate` and `package` scripts, and dev dependencies on `@daintreehq/plugin-sdk`, `@daintreehq/plugin-vite` and `daintree-plugin` (each a caret range on the version released alongside the CLI, `^0.2.0` today; the 0.1.0 scaffold on npm pins `^0.1.0`), `typescript` `^6.0.0` and `vite` `^8.0.0`. The `view` and `full` templates add `react` and `react-dom` (`^19.2.0`), `@types/react` and `@types/react-dom` (`^19.0.0`), the [panel preview](#preview-a-panel-outside-daintree)'s `@playwright/test`, `esbuild` and `tailwindcss`, and a `test:preview` script (the 0.1.0 scaffold on npm pins `react` and `react-dom` at `^19.0.0` and adds no preview dependencies or script); `mcp` and `full` add the runtime dependency `@modelcontextprotocol/sdk` `^1.12.0`, because the spawned server imports it
- `vite.config.ts` — pre-configured for plugin builds; `mcp` and `full` also get `vite.config.server.ts`, a second, Node-target config for the MCP server entry
- `tsconfig.json` — for a template with a view, `compilerOptions.types` lists `@daintreehq/plugin-sdk/view-globals` and `@daintreehq/plugin-sdk/plugin-ui`, so `window.electron.plugin` and the [UI kit](./ui-kit.md) typecheck. Not in the 0.1.0 release on npm; it ships in 0.2.0 — the 0.1.0 scaffold writes no `types`, and SDK 0.1.0 has neither entry
- `src/` — starter code based on template choice
- `icons/panel.svg` — for a template with a view, a monochrome 24×24 starter glyph the panel's `iconId` points at (`"./icons/panel.svg"`); the host draws a custom icon as a mask in the current text colour, so only its shape matters. Not in the 0.1.0 release on npm, whose scaffold gives the panel the built-in `puzzle` icon
- `review/panel.stories.tsx`, `review/panel.spec.ts` and `playwright.config.ts` — for a template with a view, one story of the starter panel and a spec that captures every story, the [panel preview](#preview-a-panel-outside-daintree). `review/` is never built or packaged into `dist/`. Not in the 0.1.0 release on npm; it ships in 0.2.0
- `.gitignore` — excludes `node_modules/`, `dist/`, `*.dntr`, `.dev-marker`, `.tour-preview/`, and the preview's `test-results/` and `playwright-report/`
- `.dntrignore` — commented-out examples of files to keep out of the packaged archive (see [Distribution → Packaging](./distribution.md#packaging))
- `.claude/skills/daintree-tour/` — the tour-authoring Claude Code skill (`SKILL.md` plus its reference files), so a Claude Code session in the plugin can build a [tour](./tours.md) without a Daintree checkout. Not in the 0.1.0 release on npm; it ships in 0.2.0 — [`skill add`](#daintree-plugin-skill-add-name) adds it to an existing plugin

Templates:

- **`command`** — single command plugin. `src/index.ts` exports `activate(host)` and registers the command imperatively via `host.registerAction(...)`: id `run`, titled `<Display name>: Run`, showing a toast. (The filesystem-convention handler — compiled `src/{id}.js` auto-bound on first dispatch — is also supported by the host; the scaffold just shows the imperative path.)
- **`view`** — panel view + React component (`src/index.ts` + `src/panel.tsx`)
- **`mcp`** — skeleton MCP server that Daintree calls as its client (agents don't see its tools until an `agentMcp` endpoint's `source` names them) plus manifest wiring (`src/index.ts` + `src/server.ts`, built by `vite.config.server.ts`)
- **`full`** — command + view + host-client MCP server (largest, for experimenting)

#### `--project` — scaffold into a project

`daintree-plugin new <name> --project` scaffolds a **project-local** plugin: one that lives in a project's own repository and loads only while that project is open in Daintree, instead of being installed app-wide. The name is still the positional argument; `--project` only changes where the scaffold lands and what it emits.

The project root is the nearest ancestor of the current directory holding a `.daintree/` or `.git`. Outside one, the command fails rather than guessing a directory. The plugin is written to `<projectRoot>/.daintree/plugins/<publisher.name>/` — the directory is named after the manifest `name`, which is what discovery looks for.

Alongside the usual template files it emits:

- `plugin.json` with `"scope": "project"`
- a `dev` script running `vite build --watch`. Only the `command` and `view` templates are accepted with `--project`: `mcp` and `full` scaffold `contributes.mcpServers`, which a project-scoped manifest may not declare, so the command refuses them instead of writing a manifest the host would decline to load (use `contributes.agentMcp` to serve tools from a project plugin)
- `vite.config.ts` with **inline** source maps and absolute `sources`, so DevTools breakpoints land in the real `.tsx` without a sidecar `.map` having to be served over `plugin://`
- a watcher recipe in `<projectRoot>/.daintree/recipes/`, so Daintree can bring the build up with the rest of the project environment
- a `.gitignore` that force-includes `dist/`, and a `README.md` explaining why — and, for the `view` template, pointing at the [panel preview](#preview-a-panel-outside-daintree) rather than the running app
- no `.dntrignore` and no `package` script — a project plugin is distributed by being committed, not as a `.dntr`
- an `@types/node` dev dependency, because the project `vite.config.ts` imports `node:path`

**`dist/` is the load contract.** Daintree reads `plugin.json` and `dist/`. It never compiles a project plugin, never reads `src/`, and never runs its `package.json` — a project opening must not run a build. So `dist/` is committed, and the generated `.gitignore` force-includes it with `!dist/` and `!dist/**`: most repositories ignore `dist/` at the root, and that pattern would otherwise swallow the plugin's build output, leaving a plugin that silently fails to load on every other checkout. Both negations are needed — `!dist/` re-includes the directory so git descends into it at all, `!dist/**` re-includes the files against a parent rule that matches contents (`dist/*`, `**/dist/**`). Rebuild and commit `dist/` in the same commit as the source change.

The one case the generated file cannot fix is a project that ignores `.daintree/` itself: git never descends far enough to read it. Un-ignore `.daintree/plugins/` at the project root instead. `git check-ignore --no-index .daintree/plugins/<name>/dist/index.js` answers the ignore half — no output and exit 1 means nothing ignores the file — and `git ls-files --error-unmatch` the tracked half. Leave `-v` off the first: it prints a matching negation too, so a correctly rescued file shows `!dist/**` and exits 0. [`daintree-plugin doctor`](#daintree-plugin-doctor-projectroot) runs both.

### The edit loop

For a live hot-reload loop, use [`daintree-plugin dev`](#daintree-plugin-dev) below. The manual package-and-install loop is still available — it's the right choice when you want to exercise the exact production load path, and it is also what you fall back on when the CLI isn't on hand (package and install by hand following [Distribution → Sideload](./distribution.md#sideload)). The manual loop:

```bash
cd my-plugin
# edit src/...
npx daintree-plugin package
npx daintree-plugin install ./acme.my-plugin-0.1.0.dntr
```

The archive is named after the manifest, `{name}-{version}.dntr`, not after the directory.

Each `install` replaces the previously installed copy. Daintree unloads the old version — cleaning up all registered handlers, panels, and MCP subprocesses — before loading the new one, so you don't accumulate stale registrations between iterations.

**State preservation:** reinstalling does not preserve plugin state. If you need persistence across iterations, use `host.settings` or a local file; don't stash it in module-scope variables.

**Error surfacing:** if the plugin throws during activate or render, Daintree shows an inline error boundary with the stack trace. The rest of Daintree continues to work.

### The project-local edit loop

A project-local plugin has no package-and-install step and does not use `daintree-plugin dev` — it already sits where the host reads it, so a rebuilt `dist/` is picked up in place:

```bash
cd .daintree/plugins/acme.dashboard
npm install
npm run dev        # vite build --watch, rebuilding dist/ in place
```

The scaffolded recipe in `.daintree/recipes/` starts the same watcher as a project terminal, so the build comes up with the rest of the environment.

Daintree watches `plugin.json` and `dist/` for every trusted project. **`src/` is never watched** — the host doesn't know how your plugin builds, so a source write says nothing about whether a loadable artifact exists yet. Keep the build watcher running; editing `src/` alone reloads nothing.

Three behaviours shape what you see while iterating:

- A **~200 ms trailing debounce**, so a rebuild that writes a whole `dist/` reloads once rather than per file.
- Reloads **defer while `.git/index.lock` exists**, so a branch switch or a pull reconciles against the settled tree rather than a half-applied one.
- A **half-written `plugin.json` keeps the running version.** The re-read is retried with a short backoff; only a manifest still broken afterwards disables the plugin and leaves an `invalid` row in the plugin manager. A plugin directory that has _vanished_ unloads immediately, which is what a branch switch should do.

Reloads are per plugin directory, not per project — rebuilding one plugin doesn't restart its siblings. Your `settings` values, `host.storage`, and any panel state written with `persistState` survive a reload — the first two are files keyed by identity, and the third lives on the panel record rather than in the plugin process. Module-scope state in the worker and React state in your views do not, exactly as for an installed plugin.

Full detail, including the trust gate and the contribution restrictions, is in [Project-local plugins](./project-local.md).

### `daintree-plugin dev`

Starts a hot-reload dev loop against a running Daintree instance:

```bash
npx daintree-plugin dev [--skip-build] [--no-metrics]
```

What it does, in order:

1. Validates the manifest (the same check as `daintree-plugin validate`); a manifest error aborts before anything is linked. A manifest with no `main` is refused too — the dev loop needs a built entry point.
2. Builds the plugin once so `dist/<main>` exists before Daintree loads it — the same Vite passes as `package` (see [How the CLI builds](#how-the-cli-builds)). `--skip-build` skips this initial build — the watcher in step 5 still rebuilds on every save.
3. Writes a `.dev-marker` file into the plugin directory and symlinks the directory into `~/.daintree/plugins/{pluginId}`. The marker's presence is what makes Daintree treat the directory as a dev plugin — watched for rebuilds and badged **Dev** — rather than as a normally installed one. Either way the plugin runs in a `utilityProcess` worker, exactly as an installed plugin does; only Daintree's built-in plugins load in-process. A real directory already at that path — an installed copy of the same plugin — is never touched: `dev` aborts with `Can't dev-link "<id>": <path> already exists and isn't a symlink. Remove it (or uninstall the plugin) and try again.` A symlink there that points at a different directory is replaced — running `dev` in a second worktree of the same plugin takes the link over, and the first session's exit then leaves the second's link, marker and loaded plugin alone. One that already points at this plugin is reused and left in place on exit. A second `dev` in a directory whose session is still running is refused before it builds anything, with `A dev session for "<id>" is already running from <dir> (pid <n>)`; a marker left by a session that crashed is replaced.
4. Asks the running Daintree to load and activate the plugin (the `plugin.dev.start` CLI method). This fails for a plugin you have disabled in the plugin manager — the dev loop does not override that — and the link and marker are removed again.
5. Starts `vite build --watch`. Daintree watches the plugin **root** — `plugin.json`, `dist/` and the `.dev-marker` count as the artifact; `src/` is ignored, because a source write says nothing about whether a loadable build exists yet. Once a rebuild settles (a ~200 ms trailing debounce, then a short quiet period the bytes must survive unchanged, so a half-written `dist/` is never imported), the whole plugin is reconciled against what is on disk: the manifest is re-read, contributions are re-registered, views are republished under a fresh generation, and the backend worker is replaced. A save therefore reloads manifest, views and backend together as one artifact generation — not just the worker. A `plugin.json` you are midway through editing is reported rather than acted on, and leaves the running version up until the next save. Dev plugins carry a **Dev** badge in the plugin manager (Settings → Plugins → Plugin manager) so you can tell at a glance which installed plugins are pinned to a local dev folder.

6. Polls the running Daintree every 2 seconds for the plugin's performance measurements (the `plugin.dev.metrics` CLI method) and prints them beside their budgets only when what the table would show changes. `--no-metrics` turns it off. Not in the 0.1.0 release on npm; it ships in 0.2.0 — the 0.1.0 `dev` prints no table and rejects `--no-metrics`. A Daintree too old to report metrics says so once and polling stops; a failed poll while Daintree restarts or a rebuild swaps in just waits for the next one.

```
Performance — acme.builds (worker)
  activation        212ms                                     ✓ (budget 500ms)
  view load         184ms (acme.builds.main)                  ✓ (budget 300ms)
  view first frame  241ms                                     ✓ (budget 500ms)
  view commits p95  —                                         none observed (production builds do not report commits)
  invokes p50/p95   18ms / 96ms (42, 1 failed)                ✓ (budget 250ms)
  pushes/s          3.1/s, 12.4 KB/s (peak 9.0/s, 40.0 KB/s)  ✓
  long frames       2 (148ms blocking)                        plugin activity observed during these frames
  worker RSS        88.4 MB                                   ✓ (budget 256.0 MB)
```

The rows and what each is compared with are in [Performance](#performance) below. A row reads `over budget: 612ms > 500ms` when the host's snapshot lists that budget as exceeded; the table states where a value sits and never what to do about it.

Press Ctrl-C (or send SIGTERM) to stop: the watcher is killed, Daintree is asked to unload the plugin (`plugin.dev.stop`), and the `.dev-marker` plus the symlink `dev` created are removed. A session whose link another directory has taken over only removes its own marker: it sends no `plugin.dev.stop` and leaves the link, since both now belong to the newer session. A second Ctrl-C while teardown is in flight exits immediately.

One host method is a no-op for `dev`-loaded plugins: `registerForgeProvider`. Forge providers require synchronous host methods (`parseRemote`, URL builders) that can't cross the worker's async MessagePort boundary, so a `registerForgeProvider` call logs a warning and is skipped. Everything else — including `host.process.spawn` and `host.fs.watch`, whose handles and subscriptions are proxied over the port — works under `dev`. A reload kills the processes and disposes the watches the outgoing worker made; the new worker's `activate()` makes its own. Note this is **not** a dev-only limitation: every user-installed plugin runs in a worker (see [Architecture → Activation](./architecture.md#activation)), so packaging and installing the plugin doesn't restore forge support either. Only Daintree's built-in plugins run in-process and can register forge providers — a known architectural gap, not something a third-party plugin can work around today.

### `daintree-plugin lint [dir]`

> Not in the 0.1.0 release on npm; it ships in 0.2.0. Until then, skip this step.

Checks the plugin's source for performance traps and for drift from the host's design contract, then compiles the view's classes against that contract the way the running host does and lists the ones that generate no CSS. `validate` stays manifest-only; `lint` is the command that reads your code.

```bash
npx daintree-plugin lint [dir] [--json] [--strict]
```

`dir` defaults to the current directory. It reads the plugin's own `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`, `.mts`, `.cts` and `.css` files, skipping `node_modules`, build output, tests, previews, fixtures, declaration files, tooling config and any source file over 2 MB on disk (read as a bundle, and listed in `notes`); the only build output it reads is the built view, for `bundled-react`. The files `plugin.json` names count as build output when the plugin has a build step: a bundler config, a `build.*` script, a `build` script in its own `package.json`, or TypeScript or JSX under `src/` beside entries that all live in `dist/`, `build/` or `out/` (the usual project plugin, built from the repository root). Plain `.js` command handlers under `src/` beside a hand-written `dist/` are not a build step. Without one they are read as hand-written source. Each file is classified as view, worker, shared or style — by what the manifest names, then by what it imports (`react`, `react-dom`, `@daintreehq/plugin-ui` make a view; an exported `activate` a worker), then by its directory — and rules that only make sense in a view or a worker run only there. Views written with JSX, `createElement` or a `h()` alias are all read. Output groups findings by file with the rule id, the message and a one-line fix; `--json` prints the whole result (`dir`, `files`, `findings`, `errorCount`, `warningCount`, `notes`, `ok`). It exits 1 on any error, and with `--strict` on any warning too.

The rules are heuristics over source, not proofs, and every finding names a fix. Performance rules:

| Rule | Severity | Flags |
| --- | --- | --- |
| `interval-polling-in-view` | warn | `setInterval` in view code: poll in the worker and push. A tick of 30 s or more is exempt unless its callback fetches; a clock tick (storing `Date.now()`, bumping a counter) is pointed at `useNow` instead |
| `undebounced-worktree-subscription` | warn | A host `fs.watch` without `debounceMs`, which delivers every write in a burst. Worktree, active-worktree and agent-state subscriptions coalesce by default, so it no longer flags those |
| `subscription-without-dispose` | warn | A `plugin.on` / `onPanel` subscription in a view whose disposer is dropped, so it outlives the view |
| `large-inline-payload` | warn | A whole collection posted once per item inside a loop over it — cost that grows with its square |
| `whole-state-push` | warn | A collection that only grows, re-sent whole on every push; use `createSyncedCollection` + `useSyncedCollection` |
| `render-on-every-event` | warn | State set on every event of a high-frequency subscription, or a collection copied in state to append one item |
| `bundled-react` | error | The built view bundles its own React, so hooks break against the host's |

Consistency rules:

| Rule | Severity | Flags |
| --- | --- | --- |
| `stock-palette-colour` | error | A stock Tailwind colour (`bg-blue-500`), which compiles to nothing in a plugin; use a semantic token |
| `dark-variant` | warn | `dark:`, which follows the OS colour scheme, not the Daintree theme |
| `legacy-daintree-utility` | warn | A legacy `daintree-*` colour alias |
| `raw-shadow` | warn | A stock or hard-coded shadow instead of the theme's `shadow-ambient`, `shadow-floating` or `shadow-dialog` |
| `arbitrary-text-size` | warn | An arbitrary font size off the type scale (`text-4xs` … `text-xs`, `text-sm`, `text-base`, `text-lg`, `text-xl` … `text-9xl`) |
| `text-colour-slash-alpha` | warn | A text colour with slash alpha; use a solid token one step down |
| `raw-radius` | warn | A radius off the theme's scale |
| `unpaired-outline-suppression` | warn | `outline-none`, or an `outline-hidden` / `outline-0` with no visible focus treatment beside it |
| `hand-rolled-spinner` | warn | A hand-applied `animate-spin`; use the kit's `Spinner` |
| `hand-rolled-badge` | warn | A hand-tinted status pill (`bg-status-*/10`); use `Badge` |
| `apply-directive` | warn | `@apply` in a stylesheet — it needs a Tailwind build step plugin styles never get |
| `raw-button` | warn | A raw `<button>` in a view; use `Button` |
| `raw-form-control` | warn | A raw form control; use the matching kit component |
| `native-title-tooltip` | warn | A native `title=` tooltip, which ignores the theme and the keyboard |
| `inline-svg-icon` | warn | An inline 24×24 SVG icon; use `Icon` |
| `inline-style-colour` | warn | A literal colour (hex, `rgb()`/`hsl()`/`oklch()` with numbers, a named colour) in a colour property of `style={{…}}`, or in an SVG element's `fill`, `stroke` or `stop-color`; use a token utility (`fill-category-blue`, `stroke-border-default`, `fill-current`) or `var(--theme-…)`. `currentColor`, `none`, `transparent`, `url(#…)` and image paths pass, and paint inside a `<mask>` is left alone |
| `lucide-react-import` | warn | `lucide-react` bundled into a view; the kit's `Icon` (or a component's `icon` prop) names any Lucide icon at no bundle cost |
| `dnd-library-import` | warn | A drag-and-drop library (`@dnd-kit/*`, `react-beautiful-dnd`, `sortablejs`, …) bundled into a view; the kit's `SortableList`, `Kanban` and `DragDropProvider` cover reordering and boards |
| `hand-rolled-context-drag` | warn | The agent-context drag written by hand (the `application/x-daintree-agent-context` type, or `setAgentContextDragData`) in a view; the kit's `ContextDragSource` writes and checks the payload, and `SendToAgentButton` is the keyboard route |
| `editor-library-import` | warn | A code editor or diff library (`@codemirror/*`, `@uiw/react-codemirror`, `react-diff-view`, `diff2html`, …) bundled into a view; the kit's `CodeEditor` and `DiffView` are Daintree's own editor and diff viewer, themed with the app |
| `data-view-library-import` | warn | A data grid, tree or JSON viewer library (`@tanstack/react-table`, `ag-grid-*`, `react-arborist`, `react-json-view`, `react-inspector`, …) bundled into a view; the kit's `DataTable`, `TreeView` and `ObjectInspector` cover selection, grouping, editing, lazy trees and value inspection in the host's own rows |
| `raw-portal` | warn | `createPortal` in a view; the kit's `Portal` marks its container as the plugin's style root |
| `native-dialog-in-view` | warn | `alert`, `confirm` or `prompt` in a view; use `ConfirmDialog` or `Dialog` |
| `view-web-storage` | warn | `localStorage` or `sessionStorage` in a view; use `usePersistentViewState` for view state, or `host.storage` in the worker |
| `global-key-listener` | warn | A `keydown`/`keyup` listener on the whole document or window in a view; use `useHotkeys` |
| `self-container-query` | warn | A container-query variant on the container itself |
| `viewport-breakpoint` | warn | A viewport breakpoint (`md:`, `max-sm:`) in a panel, which answers to the window rather than the pane; use a container query, `AutoGrid` or `useBreakpoint` |
| `hand-rolled-drawer` | warn | A panel slid off the pane's edge by hand (`translate-x-full`, `-translate-y-full`); use `Drawer` with `DrawerToggle` |
| `ansi-library-import` | warn | An ANSI-to-HTML library (`anser`, `ansi_up`, `ansi-to-html`, …) bundled into a view; `AnsiText` and `TerminalOutput` draw CLI output in the terminal's own colours |
| `hand-rolled-forge-state` | warn | An issue or pull request state painted with the forge state inks (`text-pr-open`, `text-pr-merged`, …); use `ForgeStateBadge`, `IssueRow` or `PullRequestRow` |
| `class-compiles-to-nothing` | warn | The offline style report: classes Tailwind generates no CSS for against the design contract — usually a typo or a utility from another Tailwind version. One finding per file; stock colours are left to `stock-palette-colour` and classes your own stylesheets define are not reported |

`LINT_RULES` in `packages/daintree-plugin/src/lib/lint/index.ts` is the authoritative list of the rules above it; `class-compiles-to-nothing` is the separate style report in the same file (`STYLE_REPORT_RULE_ID`). The kit components the fixes name are in the [UI kit](./ui-kit.md) reference.

### `daintree-plugin validate`

Runs the manifest through Daintree's Zod schema and reports any errors. It validates under the origin your manifest declares, so a `"scope": "project"` manifest is checked against the project rules.

```bash
npx daintree-plugin validate [dir] [--env]
```

`dir` defaults to the current directory. Not in the 0.1.0 release on npm; it ships in 0.2.0 — the 0.1.0 `validate` takes no argument, so run it from the plugin directory. It exits 1 when the manifest fails.

Beyond the schema it also fails on a custom `./….svg` icon the manifest names that is missing or unusable (the host would draw the fallback glyph), and prints advisory warnings that never change the exit code: an omitted `engines.daintree`, an empty command `keywords`, an `iconId` the host doesn't recognise, a view `iconId` (ignored at runtime), a deprecated contribution alias, and a `main` or `componentPath` naming a missing file in an existing folder.

`--env` additionally resolves `${settings:…}` tokens against a `.daintree-plugin-env` file, so you can confirm an MCP server's `command` / `args` / `env` substitute the way you expect before spawning it for real. The file sits beside `plugin.json` and holds one `KEY=VALUE` per line; blank lines and lines starting with `#` are skipped, keys and values are trimmed, and one pair of matching surrounding quotes (`"…"` or `'…'`) is stripped from a value. Only keys matching `[a-zA-Z0-9._-]+` are resolved, the same grammar the host substitutes. A referenced key with no line in the file is an error, as is a missing file when the manifest references any key.

```
# .daintree-plugin-env
LINEAR_API_KEY="lin_api_…"
team=engineering
```

Example output:

```
✓ plugin.json is valid
⚠  engines.daintree omitted — consider pinning a range, e.g. >=0.11.0
⚠  commands[0].keywords is empty — 2–3 terms help discoverability in the palette
```

Runs automatically as part of `package`.

### `daintree-plugin package`

Produces a distributable `.dntr` file named `{name}-{version}.dntr` after the manifest, e.g. `acme.my-plugin-0.1.0.dntr`. See [Distribution → Packaging](./distribution.md#packaging). It exits 1 on any failure: an invalid manifest, a failed build, or a manifest-referenced file missing from the archive.

```bash
npx daintree-plugin package [--verbose] [--dry-run] [--sourcemaps] [--skip-build]
```

`--dry-run` also skips the build, so it lists whatever `dist/` is on disk now; build first if you want to audit fresh output.

#### How the CLI builds

`package` and `dev` both run the project's `node_modules/.bin/vite` directly (`vite.cmd` on Windows). They look in the plugin directory first, then in each parent directory in turn and take the nearest one, the same order `npm run` puts on `PATH`. A plugin in an npm, Yarn (node-modules linker) or Bun workspace, where dependencies are hoisted to the workspace root, therefore builds with the root's Vite, while a plugin that installs its own Vite keeps using it even if an ancestor has another version. Nothing outside `node_modules/.bin` is searched: no global Vite, `npx`, or install. They never run `npm run build`, so a custom `build` script in `package.json` is ignored. When the plugin directory also holds a `vite.config.server.{js,mjs,ts,cjs,mts,cts}` (first match in that order), a second pass builds it after the main one — `vite build --config <that file>` — which is how the `mcp` and `full` templates build `dist/server.js`. In `dev`'s watch mode the two watchers share `dist/`, so both get `--no-emptyOutDir`; otherwise each browser rebuild would empty `dist/` and delete the server bundle. A single-config plugin keeps plain `vite build --watch`.

Without Vite installed, both commands fail with `Couldn't find Vite in <plugin>/node_modules/.bin or any parent directory's node_modules/.bin. Add vite as a dependency of the plugin (or of its workspace root) and install, or pass --skip-build.` A plugin built with something other than Vite runs its own build first and packages with `--skip-build`. `dev` cannot be used without Vite: `--skip-build` skips only its initial build, and the watcher it starts is always Vite.

A non-Vite view build (esbuild, Rollup, tsup) has to mark external exactly what the host import map serves, and nothing else. `HOST_IMPORTMAP_SPECIFIERS`, exported from `@daintreehq/plugin-vite`, is that list: `react`, `react/jsx-runtime`, `react/jsx-dev-runtime`, `react-dom`, `react-dom/client`, `@daintreehq/plugin-ui` and the `@daintreehq/tour` entries. Match it exactly, not by prefix — `react-dom/server` or a deep `@daintreehq/plugin-ui/…` path is not served, so an external one fails at runtime as an unresolved bare specifier. Rollup's `external: [...HOST_IMPORTMAP_SPECIFIERS]` matches exactly; esbuild's `external` (and so tsup's) also takes every subpath of a package, so use a resolve hook. Bundle everything else, `@daintreehq/plugin-sdk/react` included: the host serves that one only to zero-build views. Importing the constant loads `vite`, the package's peer dependency; a build without Vite installed can copy the list instead and re-check it on upgrade.

```js
// esbuild.config.mjs
import { build } from "esbuild";
import { HOST_IMPORTMAP_SPECIFIERS } from "@daintreehq/plugin-vite";

const served = new Set(HOST_IMPORTMAP_SPECIFIERS);

await build({
  entryPoints: ["src/panel.tsx"],
  bundle: true,
  format: "esm",
  jsx: "automatic",
  outfile: "dist/panel.js",
  plugins: [
    {
      name: "daintree-host-imports",
      setup(b) {
        b.onResolve({ filter: /^[@\w]/ }, ({ path }) =>
          served.has(path) ? { path, external: true } : undefined
        );
      },
    },
  ],
});
```

### `daintree-plugin install <path-or-url>`

Installs a `.dntr` file or URL into the running Daintree. Same effect as doing it through the UI, with the same URL rules (HTTPS only, no private or loopback hosts — see [Distribution → URL install](./distribution.md#url-install)). It exits 1 when the install fails or is cancelled.

```bash
npx daintree-plugin install ./acme.my-plugin-0.1.0.dntr
npx daintree-plugin install https://github.com/acme/my-plugin/releases/latest/download/acme.my-plugin.dntr
```

The second form needs a release asset with a fixed name; `package` writes a versioned one, so see [CI integration](#ci-integration). Useful in CI scripts and setup automation.

`--sha256 <hex>` holds a fresh install to a known digest: Daintree refuses the archive unless its SHA-256 matches, and refuses if the plugin is already installed. A Daintree too old to check the digest refuses the call rather than installing unchecked.

```bash
npx daintree-plugin install https://github.com/acme/my-plugin/releases/download/v0.2.0/acme.my-plugin-0.2.0.dntr --sha256 "$SHA256"
```

### `daintree-plugin uninstall <pluginId>`

```bash
npx daintree-plugin uninstall acme.linear-planner [--delete-settings]
```

Equivalent to **Uninstall plugin** in the plugin manager (Settings → Plugins → Plugin manager). Settings, connected accounts and stored data are **kept** by default so an API token or sign-in survives a reinstall; `--delete-settings` removes them, in every project on this machine. Databases and files the plugin created under `~/.daintree/plugin-data/`, and project-scope settings under a repository's `.daintree/`, are never touched either way. MCP consent pins and capability grants are always revoked, so a reinstall re-prompts rather than inheriting prior approvals.

### `daintree-plugin agent-settings`

> Needs a Daintree newer than 0.55.0 and a `daintree-plugin` newer than 0.2.4.

```bash
npx daintree-plugin agent-settings get <agentId>
npx daintree-plugin agent-settings patch <agentId> --file <path>
```

Reads or changes two parts of an agent's settings in the running Daintree: the user's own presets, and the env vars every launch of the agent gets. Every open window shows a change straight away, with no restart. `<agentId>` is any agent Daintree knows, including one a plugin contributes, as long as that plugin is enabled.

`patch` takes a JSON object, from a file or from stdin with `--file -`, which keeps a secret out of files and shell history:

```json
{
  "customPresets": [
    {
      "id": "acme-gateway",
      "name": "Acme gateway",
      "env": {
        "ANTHROPIC_BASE_URL": "https://gateway.acme.example",
        "OLD_NAME": null
      },
      "color": "#3b82f6",
      "displayTitle": "Acme"
    }
  ],
  "globalEnv": { "ACME_REGION": "eu" }
}
```

- **Presets are matched by `id`.** One with that id is updated, and any field left out is kept; otherwise it is added, which needs a `name`. Use an id of your own, so running the same patch again updates the same preset. Adding a preset never makes it the agent's default, and an id some default already names is refused.
- **Env vars are merged by name**, in a preset and in `globalEnv` alike, matched exactly as `get` prints them. `null` removes one, and `null` also clears `color` or `displayTitle`.
- **A patch lands whole or not at all.** A value Daintree would drop at launch (`PATH`, a value containing `$(`, a name with `<`) is refused with the reason, and so is any field not shown above. Arguments, flags, permission modes, fallbacks and accounts are changed in Settings, and a preset that has them keeps them.

A patch can be up to 64 KB. Both commands print the agent's presets and env var names as JSON. Values are never printed.

### `daintree-plugin doctor <projectRoot>`

```bash
npx daintree-plugin doctor . [--offline] [--no-lint]
```

`validate` plus the checks that only make sense for a project's committed plugins: walks every directory under `<projectRoot>/.daintree/plugins/`, validates each manifest under the project rules, and confirms that `main` and every view `componentPath` exist in the working tree, parse as ESM, are in the git index (`git ls-files --error-unmatch`), and are not matched by any `.gitignore` rule (`git check-ignore --no-index`). Per plugin it reports:

- a warning for a caret `engines.daintree` range (`^0.11.0` means `>=0.11.0 <0.12.0` under semver's 0.x rule), mirroring the host, which loads such a plugin with a compatibility warning
- an error for an entry path that is absolute or contains a backslash, or that resolves outside the plugin directory once symlinks are followed — the host refuses such a path however it is committed
- an error for an entry that is CommonJS (assigns `module.exports` and exports nothing), since both the worker and the renderer import it as ESM, and a warning for one that exports nothing at all
- when `<projectRoot>` is not a git repository, a warning that the ignore and tracked checks were skipped, rather than a failure

These are working-tree and index checks, not a check of committed contents: a staged-but-uncommitted build passes, and a tracked file whose committed copy is stale is not caught, so a clean run catches the common ways a plugin stays local (an ignored or untracked `dist/`) without proving that a fresh clone loads it. It also runs [`lint`](#daintree-plugin-lint-dir) over each plugin and folds its findings into the warnings, as `lint <severity> <file>:<line> [<rule>] <message> — <fix>`. They are advisory there — a heuristic over source cannot prove a plugin won't load, which is the question doctor's exit status answers — so run `lint` itself to gate on them; `--no-lint` skips it. Not in the 0.1.0 release on npm; it ships in 0.2.0 — the 0.1.0 `doctor` has no lint pass and rejects `--no-lint`, but runs every other check here. Finally it asks the running Daintree what it has decided about the project (trust state, and each plugin's load state) and prints that as information — host status never affects the result or the exit code. `--offline` skips that query for CI. It exits 1 when any plugin has an error.

### `daintree-plugin schema`

```bash
npx daintree-plugin schema [--project] [--out plugin.schema.json]
```

Prints the JSON Schema for `plugin.json`, generated from the same Zod schema the host loads with, so an editor can complete and check the manifest against the contract rather than the prose. `--project` emits the project-plugin variant, `--out` writes to a file instead of stdout. It is structural only: the cross-field rules the host enforces at load (a view's id naming a declared panel, the contribution types refused under project scope, the reserved `daintree.*` namespace) are Zod refinements that the generated schema omits, so a manifest that passes the editor can still be refused by `validate`.

### `daintree-plugin skill add [name]`

> Not in the 0.1.0 release on npm; it ships in 0.2.0.

```bash
npx daintree-plugin skill add [name] [--force]
```

Copies a Claude Code skill bundled with the CLI into the plugin in the current directory, at `.claude/skills/<name>/`. `name` defaults to `daintree-tour`, the only bundled skill today: the tour-authoring skill `new` writes into every scaffold, so this is how an older plugin gets it, or a newer copy. It must run from a directory holding a `plugin.json`.

Every destination is checked before anything is written. An identical file is left alone; one that differs — your own edit, or an older copy — stops the command with the list of differing files and nothing written, unless `--force` replaces them with this version's copy. Files in that folder the bundle doesn't ship are kept, and it refuses to write through a symlink.

### `daintree-plugin tour`

> Not in the 0.1.0 release on npm; it ships in 0.2.0. `@daintreehq/tour`, the scene kit tours are built with, is not on npm yet either.

`tour voice`, `tour align` and `tour preview` voice a tour's narration with Inworld text-to-speech, time your own recordings with speech-to-text, and play or capture the tour in a browser. [Tours](./tours.md) documents them: [Voicing](./tours.md#voicing) for `voice` and `align`, [Previewing and testing](./tours.md#previewing-and-testing) for `preview`.

### How the CLI finds Daintree

`install`, `uninstall`, `agent-settings`, `dev` and `doctor` talk to the running app over a local control socket. On startup Daintree writes `~/.daintree/cli-control.json` (owner-only) with the socket or pipe path and a per-launch token, and the CLI reads it and presents the token on every request. `DAINTREE_CLI_SOCKET` overrides the path; the token still comes from the control file. With no control file the CLI tries the default, `~/.daintree/cli.sock` (`\\.\pipe\daintree-cli` on Windows, where the real pipe name is randomised per launch and only the control file knows it).

Each request times out after 30 seconds. When nothing is listening the error names the path it tried — `Daintree isn't running. Start Daintree and try again. (tried: <socket>)` — and a stale socket left by a crashed instance reads `Couldn't connect to Daintree (stale or unresponsive socket at <socket>)`. `doctor` treats an unreachable Daintree as information and checks everything else.

## Preview a panel outside Daintree

> Not in the 0.1.0 release on npm; it ships in 0.2.0.

`@daintreehq/plugin-sdk/testing/playwright` renders a panel view in a plain browser page and captures it, with no Daintree running and no CLI in between. An author, an agent or CI drives it from an ordinary Playwright spec. It builds the plugin's stories with esbuild and compiles the classes they use with Tailwind against Daintree's design contract, serves the page on loopback, and mounts each story against the SDK's mock view host, under the built-in theme you name.

**Stories.** `review/panel.stories.tsx` is the input: a CSF3-shaped module whose default export names the view (`component`), the panel props every story shares (`args`) and the channel answers they start from (`fixtures.channels`), and whose named exports are the panel's states, each with its own `args`, `fixtures` and an optional `play` that drives the DOM into that state. Stories are listed alphabetically unless the module exports `__namedExportsOrder`, the CSF convention for declaration order; when it does, that list is the whole set, so a story missing from it is not a story. The types come from `@daintreehq/plugin-sdk/testing/preview`, which also mounts a story in jsdom for a unit test. `plugins/sample/file-tree/review/` in the Daintree repo is the worked example.

**The spec.** The fixtures are `@playwright/test`'s own `test`, extended:

```ts
import { test } from "@daintreehq/plugin-sdk/testing/playwright";

test.use({ previewOptions: { themes: ["daintree", "bondi"] } });

test("every panel story renders", async ({ preview }) => {
  for (const story of preview.stories) {
    for (const theme of preview.themes) {
      await preview.open(story, theme);
      await preview.snap(`${story}-${theme}`);
    }
  }
  await preview.finish();
});
```

`npm run test:preview` runs it; install a browser once with `npx playwright install chromium`. The page fills the viewport, so set `use.viewport` in `playwright.config.ts` to the panel size you want. The build runs once per worker.

| `previewOptions` | Default |  |
| --- | --- | --- |
| `pluginDir` | the Playwright config's directory | Where the stories and the plugin's own React and SDK resolve from |
| `storiesPath` | `review/panel.stories.tsx` | Relative to `pluginDir` |
| `stories` | every story in the module | The export names a test must capture. A story added later is one the spec then has to cover |
| `themes` | `["daintree"]` | Built-in theme ids. An unknown id fails the test |

| `preview` |  |
| --- | --- |
| `stories`, `themes` | The declared stories and themes: the matrix `finish()` checks |
| `open(story, theme?)` | Loads the page with that story mounted under that theme. Each open is a fresh page, so panel state does not carry over |
| `snap(name)` | A verified screenshot of the open story. It waits for the page to report ready (the story mounted, `play` finished, the kit, styles and fonts in), for fonts again, and for two consecutive frames to match. It fails instead on a story that did not mount, a `play` that threw, a stylesheet or font that did not load, and on any console error, uncaught page error or failed request since the last capture. The image is saved as `name.png` in the test's output folder, attached to the report and returned |
| `finish()` | Fails naming every declared (story, theme) pair without a verified capture, so a story that silently did not run cannot pass. A test that opened a story and never called it fails too |

`snap` checks that a render is healthy and still, not that it matches an earlier one: there is no baseline. Two identical frames cannot prove data has arrived, so a story that waits on something should await it in `play`. Use Playwright's own `expect(page).toHaveScreenshot()` beside it when you want a committed baseline.

What the page is and is not: the view renders with the kit's browser build (`@daintreehq/plugin-sdk/testing/plugin-ui`) and the host stylesheet (`testing/preview.css`), its classes compiled from its sources at build time and again, at each capture, from the classes the rendered panel actually carries (the host's DOM observer does the same), and React, the SDK and the kit bundled into one module. Worker calls answer from `fixtures.channels`; host actions, toasts and other host behaviour stay inert. It previews the view, not the production build's externals, which `daintree-plugin lint` and a real load check.

`@playwright/test`, `esbuild` and `tailwindcss` are optional peer dependencies of the SDK, loaded only by this entry: a plugin that never runs the preview never installs them, and nothing of them reaches a built view.

## Performance

Plugin views share the app's main thread and plugin workers share its IPC, so one slow plugin makes all of Daintree slow. The host measures each plugin's cost against a set of budgets and shows the numbers to you (`daintree-plugin dev`) and to users (Settings → Plugins). They are **observations, not verdicts**: a plugin that was active during a slow frame did not necessarily cause it, and Daintree never slows, blocks or stops a plugin for going over a budget. What _is_ enforced is the transport — invoke deadlines and payload caps — documented in [Host API → Deadlines and size limits](./host-api.md#deadlines-and-size-limits).

### Budgets

From `PLUGIN_PERF_BUDGETS` in `shared/config/pluginBudgets.ts`:

| Budget | Value | Measured as |
| --- | --- | --- |
| `activationMs` | 500 ms | `activate()` from call to settled, including worker boot for a worker plugin. The last activation is compared |
| `viewLoadMs` | 300 ms | Open → view module imported and styles prepared, measured directly (`loadMs`); a builtin's view has no import, so it is open → activated and the kit ready |
| `viewFirstPaintMs` | 500 ms | Open → the start of the animation frame after the view's first commit: the first frame that can show it. A view whose first commit is its own loading state reports that frame |
| `viewCommitP95Ms` | 16 ms | p95 of React `Profiler` commit durations. Production React never calls `Profiler`, so this is measured only in development and profiling builds and reads "none observed" otherwise |
| `invokeP95Ms` | 250 ms | p95 of `invoke` round trips. Invokes that overlapped a host prompt the plugin had open (quick pick, input box, confirm, send-to-agent picker) waited on the user, so they are counted separately as prompt waits and left out of the latency figures |
| `pushesPerSecond` | 60 /s | Sustained host → renderer pushes: the trailing ten one-second buckets divided by their span. One push reaching two renderers counts two |
| `pushBytesPerSecond` | 1 MiB/s | The same window, in estimated payload bytes |
| `workerRssBytes` | 256 MiB | Worker process resident memory, sampled every 5 s while someone is watching and on demand (at most every 2 s) when snapshots are read. Worker plugins only |

Beside the budgeted figures the snapshot keeps the busiest single second of pushes (shown as the peak, never judged), invoke errors, timeouts and oversize refusals, oversize pushes, and **long frames**: long animation frames (Chromium reports those of 50 ms or more) during which the plugin was observed doing something. A frame is attributed to a plugin once, under the first of these that matches: a script served from its `plugin://` origin ran; one of its views committed (development builds only); a pointer, key, input, wheel or click event was dispatched inside one of its views or their kit overlays; or a host push was delivered to its listeners in that renderer. Each means "active during the stall", which is why the table's note reads "plugin activity observed during these frames".

Measurements start when main first records the plugin and cover this session only; unloading the plugin, a reload included, discards them. `PluginPerfSnapshot` in `shared/types/pluginMetrics.ts` is the full shape, and it is what `window.electron.plugin.getPerfSnapshots()` and `onPerfSnapshotsChanged(callback)` serve to the app's own UI.

### In Settings → Plugins

An installed or built-in plugin's detail page in the plugin manager gains two tabs; a project plugin's detail pane in the same manager, under the project's plugins, gains the same two as sections:

- **Performance** appears once main has measured something. It shows each figure against its budget, with the explainer "Measured since …, in this session only. These are observations, not a verdict: a plugin that was active during a slow frame didn't necessarily cause it. Budgets are guides, and Daintree never slows or stops a plugin for going over one."
- **Styles** appears for an enabled plugin that contributes a panel view (for a project plugin, once it is active and one of its views has loaded this session). It reads the open views in that window — including popups a panel opens with its style-root attributes — and lists the classes Daintree's plugin styles generate no CSS for, split into stock Tailwind colours (with the semantic token to use instead) and classes with no matching utility (usually a typo, a utility from another Tailwind version, or a class your own CSS styles). **Check again** re-reads. It is the live counterpart of `lint`'s `class-compiles-to-nothing`.

### In DevTools

Every view load puts its phases on the renderer's Performance timeline as User Timing measures named `daintree:plugin:<pluginId>:<phase>`, so they sit beside your own frames in a recording (DevTools opens only in a Daintree run from source; see [Debugging → DevTools](#devtools)):

| Phase         | Covers                                                               |
| ------------- | -------------------------------------------------------------------- |
| `activate`    | The `activateForView` round trip                                     |
| `import`      | The view module's `import()` (not for a builtin)                     |
| `styles`      | Preparing the plugin's Tailwind styles (not for a builtin)           |
| `view-load`   | Open → imported and styled: the figure `viewLoadMs` is compared with |
| `first-paint` | Open → the first frame that can show the view                        |

Only the latest entry per plugin and phase is kept, however often views open. Under Daintree's perf capture (`DAINTREE_PERF_CAPTURE`, used by the E2E benches) the renderer also emits the marks `plugin_view.load_start`, `plugin_view.activated`, `plugin_view.imported` and `plugin_view.first_paint`, each carrying `pluginId` and `kindId`, and main emits `plugin-activated` with `{ pluginId, durationMs }`.

## Debugging

### Logs

Daintree logs plugin lifecycle events prefixed with `[PluginService]`:

- Load, activate, activation errors, unload
- IPC handler registrations
- Action registrations
- Worktree subscription state

These appear in the main-process terminal (the one running `npm run dev` for Daintree) and in `daintree.log` inside the `logs/` folder of the app's userData directory (a Daintree run from source uses `<appData>/daintree-dev/`, or `DAINTREE_DEV_USER_DATA_DIR` when set). See `getLogFilePath()` in `electron/utils/logger.ts` for resolution.

Where your own output goes depends on where it runs:

- **Worker code** (`activate()` and everything it registers). Every user-installed, dev and project plugin runs in its own `utilityProcess` worker. The worker's stdout and stderr are forwarded to the main log as `[plugin-dev:<pluginId>] …`, one entry per chunk of output — stdout at info, stderr at warn — so a `console.log` lands in the main-process terminal and in `daintree.log`. Only Daintree's built-in plugins run in the main process itself.
- **`host.logger`** lines are kept in a per-plugin ring of the most recent ~500 entries, shown on the plugin's **Logs** tab in the plugin manager's detail pane, and mirrored to the main console as `[plugin:<pluginId>] …`. Only `warn` and `error` lines are also written to `daintree.log`; `info` stays in the ring.
- **View code** logs to the renderer's DevTools console. Its warnings and errors never reach `daintree.log`; the most recent are kept per project view for the `plugin.capturePanel` MCP tool.

### DevTools

- **Worker:** a plugin worker can't be attached to. Launching Daintree with `--inspect` or `--inspect-brk` debugs the main process only — the worker is forked with its own `execArgv`, which carries no inspector flag — so debug worker code through logs, or test it against the [mock host](#testing).
- **Renderer:** in a Daintree run from source (`npm run dev`), open DevTools from View → Toggle Developer Tools, or run the Toggle DevTools command from the command palette. A packaged Daintree has neither: the menu item is absent and the command does nothing. There, render the view in the [panel preview](#preview-a-panel-outside-daintree), or have an agent call the `plugin.capturePanel` MCP tool, which returns a PNG of one open panel plus the plugin's recent view warnings and errors. Your view modules load from the `plugin://` scheme under an opaque per-load authority rather than your plugin id, so find them in the Sources panel under `plugin://` by file name.
- **MCP subprocess:** the spawn command can be prefixed with `node --inspect` (or Python's `debugpy`, etc.) and you attach however you normally would for that runtime.

### Common issues

**Plugin loads but commands don't appear in palette**

Check:

- `plugin.json` is at the plugin directory root (not inside a subfolder)
- Command `id` fields are unique within the plugin
- No typos in `contributes.commands` (the `s` is easy to drop)
- Dev symlink in `~/.daintree/plugins/` points to the current working directory

**Command runs but handler doesn't execute**

Check:

- Compiled handler file exists at `src/{id}.{js,mjs}` (filesystem convention — `.ts`/`.tsx` are not probed; compile to `.js` first) OR
- `activate()` called `host.registerAction({id: "{id}"}, handler)` (imperative)
- No import errors in the handler file (these show up as toasts on command invocation)

**Plugin fails to activate with timeout**

Default timeout is 5 seconds. Causes:

- Heavy sync work in `activate()` (move it into command handlers)
- Awaiting a network call that's hanging (always add a timeout)
- Importing a large module at the top of the main entry (import it inside command handlers that use it)

**Changes don't show up after editing**

Which loop are you in? Under [`daintree-plugin dev`](#daintree-plugin-dev) a settled rebuild reconciles the whole plugin, so manifest, view and backend changes all take effect on the next save — open panels remount onto a freshly minted view generation without a disable/enable or a window reload (see [Contribution points → Worker reload vs. view-module replacement](./contribution-points.md#worker-reload-vs-view-module-replacement)). If a save changed nothing, check that the build watcher actually wrote `dist/` — an edit under `src/` alone is not an artifact change — and look at the plugin's row in the plugin manager (Settings → Plugins → Plugin manager) for a manifest error the reconcile refused to load. In the manual loop, re-run `package` then `install`; each install mints a fresh generation, so views do refresh.

If neither explains it:

- A stale `.dntr` got installed — confirm you packaged after your edit, and that the path you installed matches the freshly built file
- A previous `activate()` threw partway through. The host rolls back every registration the plugin made before the throw — channels, imperative actions, and event/forge/worktree subscriptions are all undone automatically, so you don't strand stale registrations. Fix the error and re-run `package` then `install`; no Daintree restart is needed.

**MCP server doesn't spawn**

- Check the `command` and `args` — run them manually from the plugin directory
- Verify `env` values resolve correctly (use `daintree-plugin validate --env`)
- Look for `[PluginService]` (lifecycle) and MCP-specific prefixes like `[PluginMcpAudit]` / `[PluginMcpConsentService]` in Daintree's main-process terminal — supervision lives in `electron/services/PluginMcpSupervisor.ts`

## Testing

> `createMockHost` ships as the `@daintreehq/plugin-sdk/testing` entry of the SDK and installs from npm with the rest of it (`npm install --save-dev @daintreehq/plugin-sdk`), 0.1.0 included, though the 0.1.0 mock has no `databases` option, no agent-pane drivers (`agents`, `simulateSendToAgentPick`) and no `terminals.readScreen` or `onDidChangeFocusedPanel`; those ship in the next release. Inside the Daintree repo the workspace link resolves the same import to the local build. The entry re-exports the mock and its record types. The example below mirrors `plugins/sample/hello-daintree/__tests__/activate.test.ts`.

Drive the plugin the way the host does: call `activate(host)`, then reach what it registered through the mock's recorders. A command runs through `host.dispatch` with its fully namespaced id, `{pluginId}.{commandId}`, which calls the handler with the args and the plugin-source context `{ dispatchSource: "plugin" }`, as a real `host.dispatch` would; to test what a handler does with `approval: "person"`, call it from `registeredActions` with a context of your own; a channel handler on `registeredHandlers` is called context first, payload second.

```ts
// src/index.test.ts
import { describe, it, expect } from "vitest";
import { createMockHost } from "@daintreehq/plugin-sdk/testing";
import { activate } from "./index";

const ctx = {
  projectId: null,
  worktreeId: "wt-7",
  webContentsId: 0,
  pluginId: "acme.linear-planner",
};

describe("acme.linear-planner", () => {
  it("creates a worktree when plan-from-issue runs", async () => {
    const host = createMockHost({ pluginId: "acme.linear-planner" });
    await activate(host);
    expect(host.registeredActions.map((a) => a.descriptor.id)).toContain("plan-from-issue");

    const result = await host.dispatch("acme.linear-planner.plan-from-issue", { issueId: "LIN-1" });
    expect(result.ok).toBe(true);
    expect(host.dispatchedActions).toContainEqual(
      expect.objectContaining({ actionId: "worktree.create" })
    );
  });

  it("answers the status channel", async () => {
    const host = createMockHost({ pluginId: "acme.linear-planner" });
    await activate(host);
    const status = host.registeredHandlers.find((h) => h.channel === "status");
    await expect(status!.handler(ctx)).resolves.toEqual({ worktreeId: "wt-7" });
  });
});
```

A filesystem-convention handler (a compiled `src/{id}.js` default export) receives the args and the dispatch context, never `host`, so it can be imported and called directly with an args object and a context such as `{ dispatchSource: "user" }`.

`createMockHost` implements the `PluginHostApi` surface with in-memory state and records the calls a plugin makes for assertion — dispatched actions land on `host.dispatchedActions` as `{ actionId, args }` (the `DispatchedActionRecord` type), alongside `registeredActions`, `registeredHandlers`, `postToPanelCalls`, `shownToasts`, and the rest. It validates argument shapes the way the real host does (`registerAction` descriptors, toast and badge options, quick-pick items, and channel names: a colon in a `registerHandler`, `postToPanel` or `broadcastToRenderer` channel is refused with the host's own error) and gates the agent APIs (`getAgentState`, `agents.list`, `agents.listAll`, `onDidChangeAllAgents`, `sendToActiveAgent`, `sendToAgent`), `terminals.readScreen`, `onDidReceiveTerminalInput` and `onDidChangeFocusedPanel` on the `capabilities` you pass in, so a malformed call fails the test rather than the app. `capabilities` defaults to `["agent:read", "agent:input"]`, so a test of `readScreen` or of panel focus passes `terminal:read`, `terminal:input-provenance` or `panel:focus-read` itself. `host.db` runs against real SQLite files, `host.fs` against an in-memory tree, and `sendToAgent` against the panes you seed. Good for covering handler logic without spinning up an Electron instance. [Host API → Testing against a mock host](./host-api.md#testing-against-a-mock-host) is the full reference — every option, recorder and `simulate*` driver — and lists what the mock deliberately does not model: consent prompts, filesystem containment, process handles, git, the manifest gates. A test that passes against it is not proof the real host will accept the plugin.

### Testing a raw-ESM project plugin

A hand-written project plugin has no build and no SDK import at runtime, and the same mock host tests it. Add `@daintreehq/plugin-sdk` and `vitest` as devDependencies — the host loads `plugin.json` and `dist/` and never reads that `package.json`, but an installed SDK is not invisible at runtime: a zero-build worker resolves an installed `@daintreehq/plugin-sdk` (beside it or in an ancestor `node_modules`) before the copy shipped with the app, so if the worker imports newer root helpers such as `createSyncedCollection`, an installed 0.1.0 breaks activation; use a current SDK for those tests — then import `createMockHost` from the SDK's `testing` entry, import your worker entry by file URL, and drive the handlers exactly the way `PluginService` does: context first, payload second. That last part is the point of the test, because it is the convention a first plugin gets wrong.

```ts
// test/worker.test.ts
import { pathToFileURL } from "node:url";
import { describe, it, expect } from "vitest";
import { createMockHost } from "@daintreehq/plugin-sdk/testing";

// A real project id is 64 hex characters. With a project-shaped key the mock's
// pluginInfo and panelKindId behave exactly as they do for a project plugin.
const PROJECT_ID = "a".repeat(64);
const PLUGIN_ID = `project__${PROJECT_ID}__acme.dashboard`;
const ctx = { projectId: PROJECT_ID, worktreeId: "w1", webContentsId: 1, pluginId: PLUGIN_ID };

describe("worker", () => {
  it("answers read-file with the file's text", async () => {
    const host = createMockHost({ pluginId: PLUGIN_ID, projectRoot: "/proj" });
    await host.fs.writeFile("/proj/notes.md", "# hi"); // seeds the in-memory fs

    const { activate } = await import(pathToFileURL("dist/index.mjs").href);
    await activate(host);

    const { handler } = host.registeredHandlers.find((h) => h.channel === "read-file")!;
    await expect(handler(ctx, { path: "/proj/notes.md" })).resolves.toBe("# hi");
  });

  it("opens its own panel from the Open command", async () => {
    const host = createMockHost({ pluginId: PLUGIN_ID, projectRoot: "/proj" });
    // dispatch reaches only your own actions by default; answer the built-in.
    host.setDispatchResult("panel.openPluginPanel", { ok: true, result: { panelId: "p1" } });
    const { activate } = await import(pathToFileURL("dist/index.mjs").href);
    await activate(host);

    await host.dispatch(`${PLUGIN_ID}.open`);
    expect(host.dispatchedActions).toContainEqual({
      actionId: "panel.openPluginPanel",
      args: { kind: host.panelKindId("main") },
    });
  });
});
```

The view mounts under jsdom with the bridge stubbed. `dist/panel.js` bare-imports `react`, which the app resolves through its import map; under vitest it resolves from `node_modules`, so add `react` and `react-dom` as devDependencies of the plugin (or run the test inside the Daintree checkout, where they are already installed).

```ts
// test/panel.test.tsx
// @vitest-environment jsdom
import { pathToFileURL } from "node:url";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";

it("renders the worktree name it pulls on mount", async () => {
  (window as unknown as { electron: unknown }).electron = {
    plugin: {
      invoke: vi.fn(async () => ({ name: "feature-x" })),
      on: () => () => {},
      onPanel: () => () => {},
    },
  };
  const { default: Panel } = await import(pathToFileURL("dist/panel.js").href);
  const root = document.createElement("div");
  await act(async () => {
    createRoot(root).render(
      createElement(Panel, {
        panelId: "panel-1",
        pluginId: "acme.dashboard",
        disposeSignal: new AbortController().signal,
      })
    );
  });
  expect(root.textContent).toContain("feature-x");
});
```

A view that reads through `useCachedHostChannel` shares one module-global cache across every test in the file, so a result cached by one test paints first in the next, and with a `staleMs` still fresh the next test's `invoke` stub is never called at all. Call `resetHostChannelCache()` from `@daintreehq/plugin-sdk/react` in `beforeEach`. It clears the copy your test imports, which is the view's own when the test renders the view's source or a raw view that bare-imports the SDK; a bundled `dist/panel.js` carries a private copy no reset reaches, so call `vi.resetModules()` before each test's dynamic `import()` of it instead.

### Testing a data contract

For an app whose data agents also edit, the test worth having is the one that plays the agent: change the data the way the contract in your `AGENTS.md` tells an agent to, and assert the panel's answer follows.

- **Files.** Write the new record with `host.fs.writeFile` (or change one directly), then `host.simulateFsWatch(path)` and assert what the worker pushed in `host.postToPanelCalls`. A watcher registered with `debounceMs` fires on a real timer, so use `vi.useFakeTimers()` and advance past it before asserting. Race a panel edit against an "agent" edit to the same file — write between your handler's read and its write — and assert the agent's line survives: that is the test that proves the handler uses `editFile` or `expectedRevision` rather than a blind write.
- **SQLite.** `createMockHost({ databases: { directory } })` backs each id with a real file, so open it a second time with `node:sqlite`'s `DatabaseSync` exactly as an agent's `sqlite3` session would, insert a row the contract allows and one it forbids, and assert that the first reaches the panel through `onDidChange` and the second is refused by your `CHECK` or `RAISE` with the message the contract promises. Your migrations and `definitions` run for real, so the same test catches a view that stopped adding up.
- **Your arithmetic.** Import the pure module (`dist/core.mjs`) the panel and `scripts/*-report.mjs` share and test it directly with the awkward cases agents get wrong — a streak across a missed day, a week that straddles a month, a total with a refund in it.
- **Hand-off.** Seed `agents` with a pane that can draft and one that cannot, drive `simulateSendToAgentPick`, and assert your view is told `drafted`, `cancelled` or `refused` rather than assuming success.

Outside the capability-gated calls above, the mock grants everything and never raises a consent prompt, so the refused-consent path — a `PERMISSION_REQUIRED:` rejection from the first write — has to be tested by making the call throw yourself.

A headless-Daintree Playwright harness for full-lifecycle E2E (contribution registration, MCP spawn) is planned but does not exist yet — `@daintreehq/plugin-sdk/testing` is the in-memory mock, and `testing/preview` and `testing/playwright` render a view in a plain browser; there is no Electron-backed entry point today.

## Publishing to npm (optional)

If you publish `@daintreehq/plugin-sdk`-dependent utilities or shared code as npm packages (not the plugin itself, just shared modules), standard npm publish applies. Daintree itself doesn't install plugins via npm — `.dntr` files are the distribution format — but nothing stops you from pulling helper libraries from npm during plugin build.

## CI integration

Recommended CI setup for plugins published to GitHub Releases:

> This is a workflow for **your** plugin's repository. Daintree's own package-publishing workflow is `.github/workflows/release-packages.yml`, which is a different thing.

```yaml
# .github/workflows/release.yml
name: Release plugin
on:
  push:
    tags: ["v*"]
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: "22" }
      - run: npm ci
      - run: npx daintree-plugin validate
      - run: npx daintree-plugin package
      # package writes {name}-{version}.dntr; a stable latest URL needs a fixed name too
      - run: cp acme.my-plugin-*.dntr acme.my-plugin.dntr
      - uses: softprops/action-gh-release@v2
        with:
          files: "*.dntr"
```

Tag the release with `v{version}` matching your `plugin.json` version field. The packaged archive carries the version in its name, so `releases/latest/download/<name>.dntr` only resolves if every release also has an asset with a fixed name — the `cp` step above uploads both. Users install from `https://github.com/acme/my-plugin/releases/latest/download/acme.my-plugin.dntr`, or pin a version through the versioned asset.
