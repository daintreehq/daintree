# Project-local plugins

A project can ship its own plugins. They live in the project's repository at `<projectRoot>/.daintree/plugins/`, they are committed like any other source, and they load only while that project is open — bound to it, not to the app.

This is the difference from an installed plugin. An installed plugin lives in `~/.daintree/plugins/`, belongs to the user, and is app-wide: every project sees its panels and commands. A project plugin belongs to the repository, travels with a clone and a branch, and is visible only inside the project that ships it. If the tool you are building is about _this_ codebase — a deploy board, a dashboard over your own build artifacts, a purpose-built canvas for the people working in this repo — it belongs here rather than in the user's plugin directory.

The whole design is shaped by one case: an agent working in a fresh worktree should be able to write a plugin, commit it, and have it load on the next open with no install step and no build step. That is why the build output is committed, why the host never compiles, and why trust is decided once per project instead of per change.

## On disk

```
<projectRoot>/.daintree/
├── recipes/                     # existing, git-tracked
├── plugin-settings/             # existing, git-tracked, project-scope settings (never secrets)
├── data/<manifestId>/<id>.db    # a declared "project" database, git-tracked unless you ignore it
├── mcp.json                     # optional: which of these plugins agents get by default
└── plugins/
    └── acme.dashboard/
        ├── plugin.json          # must declare "scope": "project"
        ├── dist/                # COMMITTED build output — the load contract
        │   ├── index.js         # manifest `main`
        │   └── panel.js         # a view's `componentPath`
        ├── src/                 # your source. The host NEVER reads this.
        ├── package.json         # your build. The host NEVER runs it.
        └── README.md
```

Daintree scans `<projectRoot>/.daintree/plugins/` on project open. Each direct subdirectory holding a `plugin.json` is a candidate; dot-prefixed directories are skipped, and a directory (or a `plugin.json`) that symlinks out of the project root is refused rather than followed. Manifests over 512 KB are refused too — discovery runs before any trust decision, on a folder anyone who can push to the repository can write, so it stays cheap and bounded.

The plugin is identified by its manifest `name`, not by its directory name — the project-root scan deliberately does not compare the two. The manifest id is what names the plugin's git-tracked settings and storage files, what the trust record lists as known or staged, and what the host joins with the project id to form the instance key everything else is indexed by. Name the directory after the manifest anyway (`acme.dashboard/` for `"name": "acme.dashboard"`); that is what `daintree-plugin new --project` does and what every other tool assumes.

A project plugin may share a manifest id with an installed plugin. Both load — identity keeps them apart — and the plugin manager flags the overlap rather than hiding it.

## Create one

```bash
cd <somewhere inside your project>
npx daintree-plugin new dashboard --publisher acme --project
```

`--project` is a boolean flag; the plugin name is still the positional argument. It walks up from the current directory for the nearest ancestor holding a `.daintree/` directory or a `.git` (a file, in a worktree), and fails with a message rather than guessing if it finds neither. Your home directory's `.daintree/` is Daintree's own data folder, not a project, so in the home directory only a `.git` counts. The plugin is written to `<projectRoot>/.daintree/plugins/acme.dashboard/`.

What `--project` changes relative to an installed scaffold:

- `plugin.json` gains `"scope": "project"`
- `package.json` gains a `dev` script running `vite build --watch`, and drops the `package` script — a project plugin is distributed by being committed, not as a `.dntr`
- `vite.config.ts` emits **inline** source maps with absolute `sources`, so DevTools breakpoints land in the real `.tsx` without a sidecar `.map` having to be served over `plugin://`
- `.gitignore` force-includes `dist/`, and a generated `README.md` explains why — and, for the `view` template, points at the [panel preview](./dev-loop.md#preview-a-panel-outside-daintree) rather than the running app (the preview is not in the 0.1.0 release on npm; it ships in 0.2.0)
- no `.dntrignore` — that file only shapes a `.dntr` archive
- a watcher recipe lands in `<projectRoot>/.daintree/recipes/`, so Daintree can start the build alongside the rest of the project environment

Use the `command` or `view` template with `--project`. The `mcp` and `full` templates scaffold a `contributes.mcpServers` entry no endpoint bridges, which a project-scoped manifest may not declare (see [What a project plugin may contribute](#what-a-project-plugin-may-contribute)), so the scaffold refuses those two combinations rather than writing a manifest the host would decline to load. To serve a stdio server's tools to the project's agents, add it by hand together with an `agentMcp` endpoint whose `source` names its tools.

Run `npx daintree-plugin validate` in the plugin directory to check the manifest before committing. It reads your declared `scope` and validates under the matching origin, so a `"scope": "project"` manifest is checked against the project rules.

## The committed `dist/` contract

**Daintree reads `plugin.json` and `dist/`. It never compiles a project plugin, never reads `src/`, and never runs its `package.json`.** That holds for command handlers too: an installed plugin may put one at `src/<commandId>.js` for the host to find, but a project plugin's commands are registered from its entry point with `host.registerAction`. The reason is the committed-`dist/` contract itself — `src/` is authoring source the host has no business reading here, so there is nothing for it to look for — not where the handler ends up running. Both kinds run in the plugin's own worker.

Opening a project must not run a build — that would be an execution channel with no gate in front of it — so the build output is part of the repository. The payoff is that a checkout is complete: the plugin activates on any machine, on any branch, with no `npm install` and no build step. That is what makes it work for an agent that just created a worktree.

The consequence is a rule you have to keep: **rebuild and commit `dist/` in the same commit as the source change that caused it.** A branch with stale `dist/` is a plugin that is stale for everyone who checks that branch out. A branch with no `dist/` is worse than it looks: the manifest still parses, so the plugin's panels and commands still appear — they just do nothing, because there is no module behind them.

Most repositories ignore `dist/` at the root, and that pattern covers this directory too. The generated `.gitignore` in the plugin directory undoes it:

```gitignore
!dist/
!dist/**
```

Both lines are there deliberately. `!dist/` re-includes the directory, which is what makes git descend into it at all; `!dist/**` re-includes the files against any parent rule that matches the contents rather than the directory (`dist/*`, `**/dist/**`, even `*.js`). Whether you need the second one depends on how the repository's own ignore rules are written, and getting it wrong looks correct in the file while silently breaking the load contract — so keep both.

One case no rule inside the plugin can fix: if the project ignores `.daintree/` itself, git never descends far enough to read this `.gitignore`. Un-ignore `.daintree/plugins/` at the project root instead. `git check-ignore --no-index .daintree/plugins/acme.dashboard/dist/index.js` settles the ignore half — no output and exit 1 means nothing is ignoring the file, which is necessary but not sufficient — and `git ls-files --error-unmatch .daintree/plugins/acme.dashboard/dist/index.js` the tracked half. Leave `-v` off the first: it prints a matching negation too, so a correctly rescued file shows `!dist/**` and exits 0. `npx daintree-plugin doctor <projectRoot>` runs both for every plugin under `.daintree/plugins/`, along with the manifest and ESM checks — see [Development loop → `doctor`](./dev-loop.md#daintree-plugin-doctor-projectroot).

Two more things about how the host reads that directory. **`main` is realpath-contained**: a `dist/index.js` that resolves outside the plugin directory through a symlink is ignored rather than executed, matching what the `plugin://` handler does for view modules. And **activation is still lazy**: a trusted project plugin without `"onStartupFinished"` in `activationEvents` registers its contributions at load but does not import `main` or run `activate()` until one of those contributions is actually used, exactly like an installed plugin.

Your view module is addressed by an opaque, per-load `plugin://` authority rather than by your plugin id. If you build a `plugin://` URL by hand, use the `pluginId` you are handed in `PanelViewProps` — for a project plugin that value is the instance key, not your manifest name, and hardcoding the manifest name resolves nothing.

## The dev loop

```bash
cd .daintree/plugins/acme.dashboard
npm install
npm run dev        # vite build --watch, rebuilding dist/ in place
```

The scaffolded recipe in `.daintree/recipes/` runs the same watcher as a terminal, so the build comes up with the rest of the project environment rather than as a separate thing you have to remember.

There is no package-and-install step. The plugin is already where the host reads it, so a rebuilt `dist/` is picked up in place — see [Hot reload](#hot-reload). `daintree-plugin dev` is the _installed_-plugin loop and does not apply here.

## Trust

Project plugin code is code from a repository. It runs with your account, unsandboxed, exactly like an installed plugin — and unlike an installed plugin, you did not choose to install it: it arrived with a clone, a pull, or an agent's commit. So there is a gate.

**One gate, at the folder, once.** Opening a project that has at least one valid manifest under `.daintree/plugins/` and no decision on record puts a strip at the top of the panel grid naming the plugins, with three answers:

| Answer | Effect |
| --- | --- |
| **Keep disabled** | Remembered. Nothing runs, and you are never asked again for this project. The plugin manager and the project-plugins row in the sidebar footer offer to enable later. |
| **Enable for this session** | Held in memory only. Nothing is written, and the next launch asks again. |
| **Always enable** | Persisted for this project, in Daintree's own store — never in the repository. |

Dismissing the strip (**Decide later**) records nothing: nothing runs, the sidebar footer keeps the offer, and the project asks again next launch.

**The default is disabled, and no record means no code runs.** Discovery still parses every manifest so the plugin manager can tell you what is there, but with no decision on record it reads no `dist/`, imports nothing, and spawns no worker.

**A trusted project never re-prompts on content change.** Branch switches, pulls, rebases, rebuilds and agent edits all reload silently. Daintree's agents rewrite the repository continuously; a content-hash re-approval prompt would fire constantly and train you to dismiss it, which buys nothing.

**Worktrees inherit the project's decision.** Trust is per project, and only the project root's `.daintree/plugins/` is scanned — worktrees are views of the project, not separate scan roots. A worktree never raises its own prompt.

**A manifest id the project has never had is staged, not run.** This is the one content signal worth spending your attention on: "something new wants to execute here" is materially different from "the file you are editing changed". A new plugin id in a trusted project is parsed, announced once, and listed in the plugin manager with a one-click **Activate**; it does not run until you click. Ignoring the announcement is enough — the plugin stays staged and is not announced again, and for a persisted trust decision that staging survives a restart. A plugin that disappears and comes back — a rebase, a branch round trip — is treated as returning, not as new.

**Revoking is stronger than closing.** Turning project plugins off in the plugin manager unloads everything immediately, unregisters its contributions, invalidates its `plugin://` authorities, and purges that project's capability grants. Closing a project unloads its plugins too, but keeps the trust decision — a close is not a revoke.

**One plugin can be switched off on its own.** Each plugin's page in Project settings → Plugins has its own switch. Off unloads that plugin and keeps it off through branch switches and reloads — and across launches under **Always enable**, since a session-only answer writes nothing — while the project's other plugins keep running; it stays known, so it is never re-staged, and its capability grants survive, so switching it back on runs it again without asking. It is a preference, not a second trust gate.

A clone that Daintree registers as a separate project decides independently. A clone it recognises as the _same_ project moved — `.daintree/project.json` is git-tracked, and Daintree adopts the folder when the originally registered path is gone — keeps that project's identity, and with it its trust decision.

### Capabilities are disclosed, not enforced

There is no sandbox. A project plugin's `main` runs in a worker with full Node privileges and can call `node:fs` and `child_process` directly, whatever its manifest declares. `capabilities` mean exactly what they mean for an installed plugin — disclosure in the plugin manager, plus the host-side policy effects documented in the [trust model](./trust-model.md): the confirm-dialog raise, the compound lattice, the MCP danger-tier cap, and containment on the host-mediated `host.fs` / `host.git` surface.

There is deliberately **no per-capability consent dialog** at the project gate. Offering to deny filesystem access would claim an enforcement Daintree does not have. The gate asks one question — do you trust everyone who can write to this folder, including the agents you run here — and the capability list is disclosure beside it.

### Consent on first use

Trusting the folder lets the plugin run; it does not pre-approve what the plugin does through the host. The first time the plugin exercises a high-risk capability on the host-mediated path, the user is asked, naming the plugin, the capability and everything the manifest declares:

| Capability | Asked on the first |
| --- | --- |
| `fs:project-write` / `fs:user-data-write` | `host.fs.writeFile`, `appendFile` or `mkdir`; a writable `host.db.open` or `resolve` of a `"project"` database; `db.backup`; `host.documents.renderPdf` |
| `agent:input` | `host.sendToAgent` or `host.sendToActiveAgent` |
| `shell:exec` | `host.process.spawn` |
| `git:write` | `host.git.add` or `commit` |
| `terminal:read` | `host.terminals.readScreen` |

One grant covers every call of that capability, so a plugin that already writes files asks for nothing new to render a PDF. Only an approval the user pins is remembered. A one-time approval lets that one call through; a refusal, or a prompt left to time out, rejects it with `PERMISSION_REQUIRED:`. None of the three is remembered and the next call asks again — so a plugin must not retry a refused write from a timer or a watch callback, and should not start a write-class call from `activate()`, whose 5-second budget a waiting prompt would outlast. Reads (`fs:*-read`, `agent:read`, `git:read`) and a `readonly` database open are gated by the manifest alone and never prompt.

Grants are held per plugin _instance_, so one project's grant never answers for another project's copy of the same plugin id, and revoking the project's trust purges them. What the plugin serves to agents is a separate decision again: one agent access setting per plugin — Off, Read only or Read and write — made in Project settings → Plugins → Agent tools, or turned on for everyone who opens the project in `.daintree/mcp.json` ([Agent extensions → Project defaults](./agent-extensions.md#project-defaults-daintreemcpjson)).

## What a project plugin may contribute

Scoped to the owning project, and visible only in its views:

| Contribution | Behaviour under `scope: "project"` |
| --- | --- |
| `panels` | Registered against the project; the panel kind is qualified at runtime so two projects can contribute the same id — ask `host.panelKindId(id)` for it. A panel's `menu` puts up to five of your actions on its ⋯ and right-click menus, and its `toolbar` up to three as buttons in its header |
| `views` | Served and mounted only in the owning project's renderer. One view may be `location: "settings"`, mounted in Project settings → Plugins below the generated fields |
| `commands` | In that project's palette, dispatched into that project's renderer |
| `toolbarButtons` | Only in the owning project's toolbar |
| `contextMenus` | Only in the owning project's views |
| `keybindings` | Renderer-level, so they resolve within the focused project |
| `settings` | All of a project plugin's fields live in Project settings → Plugins; `scope: "project"` values resolve from the bound project root, not from whatever is focused. See [Settings and storage](#settings-and-storage) |
| `surfaces` | Project-scope only — see [Surfaces](#surfaces) |
| `databases` | SQLite files opened with `host.db`. A `"project"` database resolves against the bound project root, so it is the same file an agent in the project's terminal opens with `sqlite3`; `"local"` stays in this machine's plugin data, per project, where agents read it through the plugin's database tools. Each entry in a database's `queries` is served to agents as a tool of its own, with no code. See [Databases](./contribution-points.md#databases--shipped) |
| `agentMcp` | Tools served to agents in this project's terminals only, on the plugin's one server beside its database tools. Every credential is minted for one terminal launch in one project, and a project plugin's server can only be granted to the project that loaded it. Off until the user, or the project's `.daintree/mcp.json`, turns the plugin's agent access on — trusting the folder does not do it. See [Agent MCP endpoints](./agent-extensions.md#agent-mcp-endpoints) |
| `fileDecorationProviders` | Consulted only for requests from the owning project's views, and ahead of installed providers in the merge. Gone while the plugin is switched off or the folder is untrusted. See [File decorations](./contribution-points.md#file-decoration-providers--shipped) |
| `recipes` | In the owning project's launcher, empty state and recipe manager only, pinnable like any plugin recipe, and gone while the plugin is switched off or the folder is untrusted. Unlike a file in `.daintree/recipes/`, they come and go with the plugin. A terminal may use `terminal`, `dev-preview` or a built-in agent; one naming any other agent is dropped, since `agents` is forbidden here. See [Recipes](./contribution-points.md#recipes--shipped) |
| `promptTemplates` | In the owning project's composer `/` menu only, and gone while the plugin is switched off or the folder is untrusted. They fill the draft and never submit. See [Prompt templates](./contribution-points.md#prompt-templates--shipped) |
| `worktreeSetupSteps` | Run only for worktrees created in the owning project, from the copy of the plugin in the project root, never the new worktree's branch. The user allows each step once for the project. See [Worktree setup steps](./contribution-points.md#worktree-setup-steps--shipped) |
| `terminalLinks` | In the owning project's terminals only, and gone while the plugin is switched off or the folder is untrusted. See [Terminal links](./contribution-points.md#terminal-links--shipped) |
| `setup` | On the owning project's panels and in Project settings → Plugins. A skip is the project's alone, kept in Daintree's settings, never the repository, so a plugin can't ship its steps pre-skipped. See [Setup checklist](./contribution-points.md#setup-checklist--shipped) |
| `contextProviders` | In the owning project's agent composer only. A prefix an installed plugin already holds is refused for the project plugin. The provider's switch in Project settings → Plugins applies to this project. See [Context providers](./contribution-points.md#context-providers--shipped) |
| `skills` | Served only to sessions bound to the owning project: through `skills.search` / `skills.load` on Daintree's own MCP server, and on the plugin's agent MCP server beside its tools when it has one. Another project's sessions, and sessions bound to no project, never see them. See [Agent extensions → Who reaches skills](./agent-extensions.md#who-reaches-skills) |

Forbidden under `scope: "project"`, each rejected at manifest validation with an error naming the real obstacle:

| Contribution | Why it cannot be scoped yet |
| --- | --- |
| `menuItems` | The application menu is one OS-level menu shared by every window, with no per-project projection — the item would stay on the menu bar while another project is focused, and dispatch into it |
| `agents` | The plugin agent roster is one app-wide registry mirrored into the shared pty-host, and an agent's launch identity is persisted into terminals and sessions that outlive the project binding |
| `processTools` | Process-tool detections are mirrored into the shared pty-host as one detection table for every terminal in the app |
| `mcpServers` (unless bridged) | Daintree is the client of a contributed server, and the plugin-MCP IPC surface that reaches it is app-global: servers are addressed by plugin and server id alone, so a call through it carries no project to check the contribution against. A server that an `agentMcp` endpoint's `source` bridges is allowed: it is reached only through that endpoint's project-bound grants, and the host-client IPC never lists or calls a project plugin's servers. See [Agent extensions → Serving a contributed server's tools](./agent-extensions.md#serving-a-contributed-servers-tools). |
| `themes` | The app theme is one machine-wide selection painted into every window and every project's view, so there is no per-project theme for the contribution to narrow to |
| `forgeProviders` | Forge providers need synchronous host methods (`parseRemote`, the URL builders) that cannot cross the plugin worker's async message port, so the descriptor could never be given an implementation |

A slot-backed `fileEditors` entry is refused too, as it is for every plugin but a built-in one. A view-backed file editor is allowed: it appears only in this project, and may match project-relative `paths` as well as extensions. An Edit editor marked `"default": true` becomes what files matching its `paths` open in, asked about once and reset from project settings (see [File editors](./contribution-points.md#file-editors--shipped)).

These are deferred, not closed. Each error names the structural obstacle so that when the obstacle goes, the rule can go with it. An installed or builtin plugin is unaffected — being app-wide is what the absent `scope` means.

## Surfaces

`contributes.surfaces` lets a project plugin replace one of the host's own surfaces for its own project, so the project can present as a purpose-built application rather than as Daintree with one extra panel. It is available to `scope: "project"` plugins only: an installed plugin is bound to no project, so there is nothing to scope a claim to and nothing to arbitrate a second claimant against.

Two slots exist today.

```jsonc
"contributes": {
  "panels": [{ "id": "overview", "name": "Overview", "iconId": "gauge", "color": "var(--theme-category-orange)" }],
  "views":  [{ "id": "overview", "componentPath": "dist/panel.js", "location": "panel" }],
  "surfaces": {
    "emptyCanvas": { "viewId": "overview" },
    "projectHome": { "viewId": "overview" }
  }
}
```

`emptyCanvas` replaces what the content grid draws when the project has no panels open — the region the stock launcher lives in. It gives way the moment a panel opens, which is right for a cold open.

`projectHome` gives the project a Home the main area can show alone or beside the grid, for a project whose main screen is the plugin. While it can show, the host draws a Home/Split/Grid switch above the main area: Home shows your view alone, with the project's banners above it; Split shows your view and the project's grid side by side; Grid is the standard workspace, one click back. Which of the three a project was left on is remembered for it on this machine, and a palette action goes to each (`nav.showProjectHome`, `nav.showProjectSplit`, `nav.showGrid`). Until the user picks one, an active [application](./manifest.md#application) opens on its `destination`, and a Home destination with `arrangement: "beside-grid"` opens in Split. Fleet scope draws over Home and Split alike, and a maximized panel draws over Home alone; in Split a maximize fills only the grid's side. On Home alone, focusing, spawning, moving or restoring a grid panel returns to the grid, because that panel would otherwise land out of sight; in Split the panel is already on screen, so launching, choosing and focusing agents leaves your view where it is. The sidebar, the dock and the toolbar stay on screen, so agent attention signals never hide behind it, and a notice from the panel that held focus still reaches the user. Home is a route, not a URL: nothing outside the app can open it.

Split composes two host regions; it never puts an agent inside your view. The grid side is the host's own grid, so its terminals, sessions, focus, keyboard navigation and panel actions are exactly the standard workspace's. Your view is project-wide: it stays mounted while the user switches worktrees, maximizes or docks panels, and changes agents, all of which are worktree-scoped and happen on the grid side. Moving between Home and Split keeps your view mounted too; going to Grid unmounts it, as switching projects can when a cached project view is evicted, so keep anything worth restoring in the view-state store (`persistState`, see [views](./views.md)). Below 800px of main-area width Split stacks your view above the grid rather than squeezing either below a usable terminal width, so lay your view out for a short, wide box as well as a tall, narrow one. To ask for an agent from your view, dispatch a host action through your worker: `panel.palette` opens the host's launcher, which lists the agents this project supports, and `agent.palette` switches between panels already open. Both stay host UI; your view never sees a terminal.

`worktreeCreate` lets the plugin own the New worktree flow. The sidebar's New worktree button, the menu, the keybinding and the palette entry all open `worktree.createDialog.open`; with the slot claimed, that opens your view as a dialog instead of the stock one. The host draws the shared slot strip above your view with a **Standard dialog…** link that moves that one opening to the stock dialog, so the stock flow is never more than a click away; the strip's switch saves the choice for the project. Your view cancels or finishes by calling `hostContext.close()`, and creates the worktree through the ordinary actions (`worktree.create` or `worktree.createWithRecipe`, then `worktree.setCustomTitle`), so branch-collision handling stays where it is for the stock dialog. Quick create, bulk create, programmatic `worktree.create` and the GitHub issue and PR rows keep the stock dialog.

Rules:

- **Slot-replacing, never removing.** The surrounding chrome is untouched: the project switcher, the sidebar and the worktree dashboard stay exactly where they were. Above the surface the host draws a thin strip of its own, laid out outside your view's box rather than over it: a switch between your panel name and the stock launcher in both directions and, while your surface shows, an icon button for the launcher's search. The launcher is always one click away, a half-finished surface can never strand the user, and your view never needs to leave room for host controls.
- **The user decides whether it stays.** The first time a claimed surface would show in a project, a notice names your plugin and offers to keep it or use the launcher. That answer, or any later flip of the strip's switch, is remembered for the project in Daintree's own settings, never in the repository, and the project's plugin settings show which plugin owns the canvas with a reset. The answer belongs to your plugin: if the slot later passes to another plugin, the user is asked again. Unloading, reloading or distrusting your plugin still releases the slot straight away.
- **`viewId` must name a declared `contributes.views` entry**, cross-checked at manifest validation like any other dangling reference. It must not name a `location: "settings"` view, which has no panel to draw, or a panel with `hasPty: true` — a PTY panel is rendered by the terminal host and never loads the view module, so the claim would hold the slot and draw nothing.
- **At most one plugin per slot per project.** The plugin with the lower manifest id keeps it, whichever loaded first, so a reload never hands the slot to the other one. The other is refused, with both plugin names logged and shown beside your plugin in Project settings → Plugins, in the Plugin Manager and in `daintree-plugin doctor` — fixing it means editing one of the two manifests, and you cannot do that without knowing the other. The refused plugin still loads and everything else it contributes works, and its claim is remembered: if the winner later unloads, the slot passes to it rather than reverting to stock.
- The surface view receives the standard `PanelViewProps` (`panelId`, `pluginId`, `disposeSignal`) and sits inside the standard plugin error boundary, so a crash falls back with a working "Try again" rather than a blank region.
- **On Home, the slot's strip sits below your view instead**, clear of the Home/Split/Grid switch above it. Its switch names your panel and "No home": choosing No home removes the Home entry altogether until the user turns it back on in Project settings → Plugins. Going to the grid with the Home/Split/Grid switch never answers that question, so Home stays on offer.
- **The box is the region below the strip, at its full height.** A surface gets the same container a panel view does — `flex flex-col flex-1 min-h-0 w-full` — so the root shape in [Views](./views.md#where-you-render) applies here unchanged, and a view with its own bottom bar can rely on that bar sitting on the region's bottom edge.

`defaultLayout` names one of your own `contributes.layouts` (by its bare `id`) as the arrangement the project starts in. It isn't a slot, since it replaces nothing the host draws, and it is used at most once per project on each machine:

- **First open only.** Daintree decides it on the project's first open on this machine: no saved project state, not safe mode, and no saved state that existed but couldn't be read. A project opened here before, even with nothing in it, never counts again, and neither does one whose state file was later cleared or quarantined.
- **Applied while the grid and dock are empty.** Your layout usually arrives later than that first open, once the user trusts the project's plugins, possibly in a later session. If nothing has been opened by then, the host opens your layout's panels and browser pages and arranges them. The apply is undoable like any other layout apply.
- **Offered otherwise.** If the user opened anything first, a strip at the top of the grid offers **Open _plugin_'s layout**, and × turns the offer down for good. The layout stays in the command palette either way.
- **Terminals never start on open.** A recipe in the layout is listed in the same strip as a **Start** button, and each one goes through the layout's usual confirmation, which lists its terminals.
- **Recorded on this machine, never in the repository.** Changing `defaultLayout` later doesn't seed the project again. If two project plugins each declare one, the lower plugin id's is used.
- The id must name a declared layout (`surface_default_layout_unknown`).

## Application

A project plugin can declare itself the project's application with the top-level [`application`](./manifest.md#application) block: a name and icon, whether it opens on its Home or the grid, and the ids of the sidebar view, settings view, welcome tour, first workflow command and agent endpoints it already contributes. Every reference is checked against the same manifest before the plugin loads. Only one plugin per project may declare one, and while it is loading, switched off, failing or out-ranked for Home, its state says so and names the standard workspace as the fallback. Its state also carries the owner's manifest `version`; how a new version is checked and switched in, and what it keeps, is [Updating an application](#updating-an-application).

## Binding — which project a host call reaches

A project plugin's host object is bound to its project at construction, and every closure reads that binding rather than the focused project view. `host.dispatch` and `host.actions.*` target the bound project's renderer; `showQuickPick` / `showInputBox` / `showConfirm` are delivered into that project's view so the user finds the prompt when they switch to it; `getWorktrees` / `getActiveWorktree` / `getWorktreeStatus` and the worktree change events see only that project's worktrees; `sendToActiveAgent`, `sendToAgent`, `agents.list` and `agents.snapshot` reach only agents belonging to it; `host.db` and `host.settings.open` resolve against it; toasts and renderer pushes go to its views.

There is no fallback to the focused view. `host.dispatch` and the UI prompts reject with `PROJECT_VIEW_UNAVAILABLE` when the bound project has no live renderer, rather than landing somewhere else — handing project A's plugin project B's renderer is the confused-deputy bug the binding exists to prevent. The read-only catalog surfaces (`host.actions.list` / `get` / `canDispatch`) never throw by contract, so they answer empty in the same situation. A project view that has been backgrounded and cached still counts as live: the project is open, just not on screen. A renderer actually reclaimed under memory pressure does not — there is nothing to target until the user opens that project's view again.

Installed and builtin plugins keep their existing ambient behaviour — they have no project of their own, so the focused view is what their calls mean unless one declares `project:dispatch`, the user turns on **Allow project targeting** for it, and it names a project with `host.dispatch(actionId, args, { projectId })` ([host API → Targeting a project](./host-api.md#targeting-a-project)). A project plugin can only name its own project.

## Settings and storage

Every file a project plugin's settings, storage and data can land in, by scope:

| What | Scope | File |
| --- | --- | --- |
| Setting | `project` | `<projectRoot>/.daintree/plugin-settings/<manifestId>.json` — committed |
| Setting | `local` | `~/.daintree/plugin-settings/local/<projectId>/<instanceKey>.json` |
| Setting | `user` | `~/.daintree/plugin-settings/<instanceKey>.json` |
| Secret setting, any scope | — | never under the project root: a `project` secret goes to the `local` file, encrypted through the OS keychain |
| `host.storage` | `user` | `~/.daintree/plugin-storage/<instanceKey>.json` |
| `host.storage` | `project` | `<projectRoot>/.daintree/plugin-storage/<manifestId>.json` |
| `host.storage` | `worktree` | `<worktreePath>/.daintree/plugin-storage/<manifestId>.json` |
| Database | `"project"` | `<projectRoot>/.daintree/data/<manifestId>/<id>.db`, or the declared `path` |
| Database | `"local"` | `~/.daintree/plugin-data/<instanceKey>/databases/<id>.db` |

In-repository files are named by the **manifest id**, never by the instance key: the instance key embeds this machine's project id, and writing that into a tracked filename would commit one developer's local identity into everyone's checkout. The project root already provides the isolation. Files under the user's own directory are keyed by the **instance key**, so two projects shipping the same manifest id keep separate state. For a project plugin that makes `user` settings per project and per machine too — it is not a way to share a value across projects. Use `project` for a team default, `local` for a machine path or a personal value, and say `local` rather than relying on `user` when that is what you mean.

**Where the user edits them.** A project plugin's fields all live in **Project settings → Plugins**, with the plugin selected; there is no second home in the plugin manager. The generated form covers most fields; declare one view with `location: "settings"` for what it cannot — a connection test, a table stored as `json` — and give the fields that view owns `editor: "view"` so they are not shown twice ([Views → A settings section](./views.md#a-settings-section)). The section mounts with `settingsContext.scope` set to `"project"`. While the plugin is stopped, staged or disabled, its section says so rather than mounting. Mark a field `required: true` when the plugin cannot work without it: the plugin's panels and its surface show a "needs setup" strip until it is set, and `host.settings.missingRequired()` lists it. `host.settings.open(key)`, your panels' **Plugin settings…** menu entry and the strip all land on the field in this project's window.

Settings belong to the user. They are read through `host.settings`, which notices a committed `project` file changing under a pull or a branch switch, but the data contract you hand agents should leave the settings files alone.

**Structured data goes in a database.** For anything you query, total or page through, declare a database in `contributes.databases` and open it with [`host.db`](./host-api.md#db--host-managed-sqlite) instead of a JSON blob in `host.storage`. A `"project"` database is resolved against the bound project root — the main checkout, even while the user is on a linked worktree — so it is the same file an agent in the main checkout opens with `sqlite3`. An agent in a linked worktree opens that worktree's committed copy instead, and its writes never reach the panel; say in your data contract which checkout agents must write, and give them the main checkout's path. Keep the default `"journalMode": "delete"` for a committed database, so no `-wal` / `-shm` sidecars sit beside it; decide deliberately whether the file is committed at all or listed in `.gitignore` as local data that happens to live in the repository.

**Backup.** Every panel of a plugin that declares databases has a host-owned **Back up data…** entry on its ⋯ and right-click menus. It snapshots each declared database that already exists — creating none — with SQLite's online backup, to a file or folder the user picks, and refuses the live file and a destination with a leftover journal beside it. You write nothing for it. For a copy your plugin makes itself — a scheduled export into a sync folder, say — use `db.backup(destPath)`, which writes a consistent snapshot through the same checks and consent as `host.fs.writeFile`. Never point a sync folder at the live file.

The project root a bound plugin writes to is the one from its binding, not the focused project. The `"worktree"` storage scope follows the same rule: it resolves your bound project's own current worktree, and fails closed — read `undefined`, write throws — when that project has none, rather than falling back to whichever worktree the app considers active. An installed or builtin plugin, having no project of its own, still resolves the app-global active worktree.

The `${worktree}` and `${project}` tokens in `scopes.fs.allowedPaths` expand against the bound project's own worktrees, so a project plugin's containment roots do not move when the user switches projects. `${project}` is the main checkout only: a plugin that declares it alone gets `PATH_NOT_ALLOWED` for every path in a linked worktree, so declare `${worktree}` beside it if the plugin reads what the user is working on. An installed or builtin plugin keeps expanding them ambiently — it has no project of its own.

A project plugin that declares no `scopes.fs.allowedPaths` at all defaults to its own project root. It lives inside that tree, so the tree is the only sensible default — and without it `host.fs` and `host.git` would reach nothing but the plugin's own data directory. Declaring `allowedPaths` replaces that default rather than adding to it. An installed plugin that declares nothing still gets nothing, because it has no project to widen to.

The same containment applies to the settings UI: a project plugin's settings form can only address its own project.

## Hot reload

`plugin.json` and `dist/` are watched for every trusted project. **`src/` is never watched** — the host does not know how a given plugin builds, so a source write says nothing about whether a loadable artifact exists yet, and watching it would fire on every keystroke. `node_modules/` and `.git/` are ignored too.

A settled burst re-scans the plugin directory and hands the result to the ordinary project-open reconcile, so the trust gate, the staging rules and the per-project serialization all apply to a reload for free. Reloads are per plugin directory, not per project: rebuilding one plugin does not restart its siblings.

Three behaviours are worth knowing while you iterate:

- **A trailing debounce of ~200 ms.** A rebuild writes a whole `dist/` and a branch switch rewrites the tree; both are storms whose only useful interpretation is "look again once it stops".
- **Git operations defer the reload.** While `.git/index.lock` exists the tree is mid-rewrite, and any scan of it is a scan of a half-applied state. The watcher waits for the lock to clear (up to 30 seconds, so a crashed `git` cannot wedge it).
- **An invalid manifest keeps the running version.** A `plugin.json` caught mid-save does not tear down a working plugin: the re-read is retried with a short backoff, and only a manifest still broken afterwards falls through to the ordinary reconcile, which disables the plugin and leaves an `invalid` row in the plugin manager as the diagnostic. A plugin directory that has _vanished_ is a different signal and unloads immediately, which is what a branch switch should do.

What survives a reload: your `settings` values and everything in `host.storage`, because both are files keyed by identity rather than by process — and any panel state written with `PanelViewProps.persistState`, which is stored on the panel record alongside the layout rather than in the plugin process, so it outlives the worker entirely. What does not: module-scope state in your worker, and React state in your views. Design for a remount, exactly as for an installed plugin. [patterns.md](./patterns.md#what-survives-what) has the full matrix.

Each reload mints a fresh view-module generation so the renderer actually re-imports your bundle rather than returning the module already in its cache. Each generation is a permanent module record in that renderer (Chromium has no eviction API), so a very long authoring session in one project accumulates them; closing and reopening the project view clears it. Re-running your module body against browser globals that outlive it has consequences of its own — see [Views → Global registration survives reload](./views.md#global-registration-survives-reload).

## Updating an application

An [application](#application) project updates by its files changing: a pull, a branch switch, a rebuilt `dist/`. There is no installer for it, and the host keeps no copy of a previous version. What it guarantees is the order — the new payload is checked before any of its code runs — and that switching payloads writes nothing of its own over data the project or the user owns. What the application's code writes once it runs is the application's to get right.

### What an update replaces and what it keeps

| What | Where | Belongs to | Across an update |
| --- | --- | --- | --- |
| The payload: `plugin.json`, `dist/` and every file the manifest names | `.daintree/plugins/<dir>/` | The application | Replaced, as whatever changed the folder left it |
| Project settings | `<projectRoot>/.daintree/plugin-settings/<manifestId>.json` | The project | Kept; never rewritten by a load |
| `host.storage`, `project` scope | `<projectRoot>/.daintree/plugin-storage/<manifestId>.json` | The project | Kept |
| `host.storage`, `worktree` scope | `<worktreePath>/.daintree/plugin-storage/<manifestId>.json` | The worktree | Kept |
| Project databases | `<projectRoot>/.daintree/data/<manifestId>/<id>.db`, or the declared `path` | The project | Kept; changed by your code — migrations when it opens the file, then its writes — and by agents through your declared writes, never by a load |
| Local and user settings, `user` storage, local databases | under `~/.daintree/`, by instance key | The user, on this machine | Kept |
| Secrets | encrypted through the OS keychain in the settings file of their scope; a `project` secret goes to the `local` file | The user, on this machine | Kept; never under the project root |
| Panel state and drafts | `persistState` on the panel record; the [view-state store](./views.md#state-outside-the-grid) for Home, sidebar, settings and popover views | The user | Kept; state newer than the view's `stateVersion` is refused, not deleted |
| Operations | the [journal](./operations.md) in its own `host.db` database | The application's data | Kept with that database; a job left `submitting` is reconciled as `uncertain` on the next start |
| Agent configuration | `~/.claude/`, `~/.codex/` and the like | The user | Never modified |

Keep everything the application writes outside its plugin folder: a file under `.daintree/plugins/<dir>/` is payload, and the next checkout can replace it. The host keeps these through its own reloads, but it cannot keep a tracked file the pull or checkout itself rewrote — a committed project database comes back as the branch holds it. Decide deliberately whether a project database is committed ([Settings and storage](#settings-and-storage)).

What a switch does not keep is memory: module state in your worker and React state in your views. An unload aborts your tasks with `cause: "interrupted"`, which the [operations manager](./operations.md) records as nothing rather than as a cancellation, so a job in flight resumes on the next start.

### The preflight

Every time an application's owner is about to load — a project open, a hot reload, a project switch or **Reload from folder** that finds it not running — the host checks the payload on disk. It only reads, and creates no file:

- **The engine range.** `engines.daintree` must admit this Daintree (`engine-incompatible`).
- **Every file the manifest needs.** The same inventory packaging, installation and `daintree-plugin doctor` use: `main`, view components, tour scenes, skills, knowledge files and custom icons (`assets-missing`).
- **Every database that declares a `schemaVersion`.** An existing file whose `user_version` is past it was written by a newer copy of the application (`schema-too-new`). A file that does not exist yet passes: the first open creates it. A file the host cannot read as a database, or one with a `-wal` or `-journal` beside it that a writer may still be using, is logged and passed over rather than refused; `db.open` still refuses a newer file when your code opens it.

A payload that fails is not loaded. The project's application state reads `unavailable` with the reason and, in `problems`, what was found; the project shows the standard workspace, and the plugin manager's row shows the same lines. Nothing is created, migrated or deleted, and no command runs.

The previous version does not keep running meanwhile. Its files are the ones that changed, and old code running against a folder of new files is the mixed state the check exists to prevent. A `plugin.json` rewritten while the check ran, in anything the check depends on, is not loaded either: it is not what was checked.

The retry is the next reconcile: the watcher's next settle once `plugin.json` or `dist/` changes, a project switch, or **Reload from folder** — the one to use when the file you fixed is outside `dist/`, which the watcher does not watch. A running application is checked again only when it next loads: a hot reload, or reopening the project. Deleting a file outside `dist/` from under one that is running is not noticed until then.

### Migrations

Declare [`schemaVersion`](./contribution-points.md#databases--shipped) on each database your code migrates: how many migrations this version applies. A writable `db.open` that passes a different number fails `VALIDATION`, so the comparison the preflight makes is the one your code will. Leave it off the database the [operations manager](./operations.md) owns: it applies migrations of its own, and their number is the SDK's, not yours.

Migrations run when your code opens the database, not when the payload loads. Each runs in its own transaction and advances `user_version` with it, so a run that stops part way — a crash, a quit, a step that throws — leaves the file at the last step that committed, and the next writable open carries on from there without repeating one. That is what makes a run safe to retry: the version counter, not the SQL. A failed step is rolled back whole and rejects `DB_MIGRATION_FAILED` naming it. A step that does anything besides SQL against its own file, such as writing another file or calling a service, is outside that guarantee.

### Rollback, backup and restore

- **Code rolls back; a schema does not.** Rolling back the code is a checkout of the previous commit. A database a newer version already migrated stays migrated, and older code refuses it — at the preflight, and again at `db.open` (`DB_SCHEMA_TOO_NEW`) — rather than guessing at a schema it has never seen. There are no down-migrations, and nothing undoes a step that dropped or rewrote data.
- **Design for a way back.** Keep a release's migrations additive (add the new column and keep reading the old one), and remove what is no longer used in a later release, once no older version needs it.
- **Back up before a destructive release.** Nothing is snapshotted automatically. **Back up data…** on the application's panel menus, or `db.backup(destPath)` from your code, writes a consistent copy; take one before a release whose migrations drop or rewrite data.
- **Restoring is manual.** Stop everything that has the file open — close the project, and end any agent's `sqlite3` session on it. Move the current file aside together with any `-journal`, `-wal` and `-shm` beside it, since SQLite would replay a leftover one into whatever file takes its place. Put the backup in, and reopen with a version whose `schemaVersion` is at or past the backup's. Restoring local data does not undo anything the application already sent elsewhere.

## Layouts and missing plugins

A panel whose kind no longer resolves — you switched to a branch without the plugin, or trust is off — renders the standard "plugin missing" placeholder and is **retained, not deleted**. Switching back restores the layout intact.

A project plugin's panel kind is qualified at runtime as `project:{projectId}/{manifestId}/{kindId}` so two projects can contribute the same panel id. That qualified form is not what a layout saves: it would pin the panel to one machine's project id. The save path stores the portable `{manifestId}.{kindId}` with a `kindRef` naming its origin, and restore re-qualifies it against the project it opens in (`toPersistedKindFields` and `requalifyPersistedKind` in `shared/utils/panelKindPersistence.ts`), so a layout moved or reused under another project id still finds its plugin panels. A layout saved in the older qualified form is re-qualified the same way when it loads.

## Gotchas

- **`dist/` not committed.** The single most common failure, and it is invisible on the machine that built it. Run `npx daintree-plugin doctor <projectRoot>` before you assume the loader is broken: it reports any `main` or view `componentPath` that is git-ignored or untracked. By hand, `git check-ignore --no-index <path>` should print nothing and exit 1, and `git ls-files --error-unmatch <path>` should succeed.
- **The first negation without the second.** `!dist/` alone makes git descend into the directory and still excludes every file in it. Both lines, always.
- **A manifest without `"scope": "project"`** under `.daintree/plugins/` is rejected (`project_scope_required`), and a manifest _with_ it installed into the user directory is rejected the other way (`project_scope_not_allowed`). The guard runs in both directions so a plugin cannot quietly load under assumptions its author never made.
- **Editing `src/` and expecting a reload.** Only `plugin.json` and `dist/` are watched. Keep the watcher running.
- **Writing from `activate()`.** A first write-class call waits on a consent prompt, and `activate()` has 5 seconds. Open a writable project database or write a file from the first handler that needs it.
- **Expecting a restart to be required.** Daintree never needs one. Every contribution point available to a project plugin registers, reloads and unregisters live; anything that genuinely needed an app restart is simply not offered here. The exception is on the agent's side: an agent CLI takes its MCP servers at launch, and a reload that changes what the plugin declares for agents (its capabilities, scopes, `agentMcp` endpoint, databases or `mcpName`) revokes the plugin's credentials, so an agent started before the plugin loaded, before such a reload, or before its agent access was given has to be relaunched to get the plugin's tools ([Agent extensions → Tools don't show up in `/mcp`](./agent-extensions.md#tools-dont-show-up-in-mcp)).

## See also

- [Agent brief](./agent-brief.md) — the compressed version to hand an agent, with a zero-build skeleton
- [Building apps](./building-apps.md) — a project plugin as an application over data agents also edit
- [Manifest reference](./manifest.md) — `scope`, `contributes.surfaces`
- [Contribution points](./contribution-points.md) — per-point project-scope status
- [Trust model](./trust-model.md) — the capability contract and the non-guarantees
- [Development loop](./dev-loop.md) — `daintree-plugin new --project` and the CLI
- [Architecture](./architecture.md) — discovery roots, binding, identity
