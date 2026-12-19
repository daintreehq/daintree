# Changelog

## [0.55.0] - 2026-12-19

A self-hosted model gateway added once gets a linked preset in each of up to nine agent CLIs, and a new URL or key reaches all of them at their next launch. An update can wait for working agents to finish, GitHub in Remote Host projects uses the account on your own computer, Assistants keep preferences across sessions, coordination can move when its session hits a usage limit, Codex Assistants start again on current Codex CLI releases, and Antigravity ones get Daintree's tools back.

### Breaking Changes

- GitHub in a Remote Host's project no longer falls back to a token saved only on the host while you work in it from another computer: it reads "GitHub token not configured" until you add one on the computer you work from, under Settings › Code forge › GitHub, and comments and merges are then made as that account. GitLab, Jira and other providers still sign in on each host (#18526)
- Copy context leaves the main toolbar for the file browser's File tree options menu, with Copy full context (Copy folder context once the tree is re-rooted in a folder), your recent copies and Context settings; it copies the tree you're looking at rather than the active worktree. The shortcut, command palette entry, worktree menus and MCP tool are unchanged. A plugin manifest that sets `copyTree` under its application's `presentation` still loads but the key does nothing, so remove it (#18522)
- `worktree.list` answers in pages of up to 48 KiB, main worktree first and then by id, so a plugin or MCP client that took one call as the whole list must go on with `nextOffset` and `setFingerprint` while `nextOffset` is set, and start over on `restarted`. MCP clients got truncated JSON marked as an error in projects with many worktrees; an exact `branch` filter and `limit` are new (#18484)
- Plugins can no longer dispatch `voiceInput.stopAndSend`, since only a person can send a dictated prompt: stop dictation with `voiceInput.toggle` and leave the text for the person to send (#18531)
- A plugin manifest whose agent `command`, `args` or resume arguments name a setting it doesn't declare now fails to load, where only that agent's launches failed: declare the setting under `contributes.settings` or correct the name (#18457)
- The tour's mock window loses its `copy-context` anchor whatever `@daintreehq/tour` version a plugin pins: point tour steps that use it at another anchor, since reading `ANCHOR["copy-context"].x` now throws (#18530)

### Features

**Terminals and agents**

- Settings › CLI agents › General › Inference endpoints takes a self-hosted gateway once and adds a linked preset to each installed agent you tick that can use it (Claude Code, Codex, OpenCode, Copilot, Qwen Code, Goose, Aider, Gemini and Antigravity). Changing its URL, model or key reaches every linked preset at its next launch, the key is encrypted through the OS keychain and never written into a preset, and a launch the endpoint can't serve is refused instead of falling back to the agent's own provider. Codex needs a gateway that serves the OpenAI Responses API, and Antigravity takes the URL but not the model (#18458)
- Antigravity's quota shows in the sidebar's Usage section and its Account quota settings beside Claude Code's and Codex's, one row per model group, read every five minutes without using a turn or tokens while an Antigravity pane runs and Track agent usage is on (#18416)
- Right-clicking a row in the sidebar's Usage section offers Clear reading (Clear all Antigravity readings on Antigravity's), which drops a reading you know is wrong, such as after switching accounts, until a newer one is seen; a reading that leaves the sidebar before its reset says when in its tooltip (#18431, #18432)
- Close all N sits beside Resume all N on agent panes a restart left held, closing every held pane in the view after one confirm; `Cmd+Z` (`Ctrl+Z` on Windows and Linux) brings them back in one step (#18413)

**Assistant**

- A standing preference told to an Assistant ("UI work goes to Antigravity") reaches its later sessions whichever agent runs them: a project Assistant keeps it for its project, the global Assistant for every project, outside the repository and every agent's own config. Settings › Daintree Assistant › Kept preferences lists them to edit or remove; they never grant a permission, and a session already running keeps the list it started with (#18417)
- When the coordinating global session (Claude Code or Codex) stops on a usage limit, Daintree warns and offers Hand to Session N, or moves coordination and its workers to the next running session by itself with Settings › Daintree Assistant › Global sessions › "When the coordinator hits a usage limit" set to Hand over; coordination is never handed back automatically (#18525)
- Reopening a stopped project Assistant names the paused conversation, with its title, agent and when it was last active, and offers Resume conversation or Start new conversation, where it said only "Your last assistant session is paused" (#18405)
- The global Assistant can close agent panes a restart left held with no process behind them, which were refused `RESOURCE_NOT_OWNED`; it always asks you first, saying why each pane is held and what was last seen in it. `creationHeldBy` in `terminal.list` and `terminal.getStatus` tells Assistants which Assistant holds each pane (#18412, #18411)
- A message from one global session to another that is mid-turn can be held for its next prompt with `whenBusy: "queue"` on `terminal.sendCommand` (1 to 60 minutes) instead of being refused `ASSISTANT_BUSY`; the sender can check it with `terminal.getStatus` or withdraw it with `terminal.cancelQueuedSend` (#18519)
- Right-clicking in the Daintree Assistant's terminal opens a menu with Copy, Copy clean text, Paste, Redraw, Clear conversation and Copy terminal ID, plus Reset terminal modes on a project Assistant, so a garbled screen can be fixed without restarting the conversation (#18455)

**Remote Hosts**

- One GitHub token on the computer you work from, GitHub Enterprise Server included, covers the projects you work on across every connected Remote Host and is never sent to them; a host's own sign-in is used only for projects no connected computer is working in. Both machines must run this version (#18526)

**Canopy**

- Canopy's docked global Assistant follows whichever session is coordinating instead of always showing session 1, with tabs to switch when more than one is open; a session you pick stays until it closes (#18482)
- When the global Assistant is refused closing finished agents on this machine, such as Pi workers it didn't launch, it can hand them to you with `host.reviewTrash`: Canopy's Trash review opens on just those agents with none ticked, each with Go to terminal, and one that is working, asking something or holding typed text can't be ticked (#18496)

**Worktrees and files**

- The main worktree's card carries its project's name and emoji instead of its folder name while it's on `main`, `master`, `develop` or `dev`, and Move to worktree, the agent button's worktree menu and the worktree overview name it the same way (#18535)

**Settings**

- Searching settings for github or gitlab (or jira, once its plugin is turned on) leads with that provider's Code forge tab, and its sections, such as the personal access token and GitHub Enterprise Server, are results of their own (#18501)

**MCP Server**

- `assistant.list`, `terminal.getStatus`, `terminal.waitUntilIdle`, `terminal.waitUntilIdleBatch` and `host.list` with `includeAgents` report `usageLimitObservedAt` when an agent or global session was seen stopping on a usage limit, where it read as an ordinary `waiting` or `working` agent (#18524)
- Every close result marks each closed process `waitable`, so a caller knows which ids `terminal.waitForExit` takes instead of having a whole batch refused over a pane it didn't launch (#18492)
- `host.list` takes `sampleLocalLoad` with `hostId: "local"` for a one-off CPU and memory reading of this machine, where `load` was null with no saved hosts; not on Windows (#18490)

**Plugins**

- Plugins can tell who sent each terminal its input: with the new `terminal:input-provenance` capability, `host.onDidReceiveTerminalInput` reports each submit, paste or keystroke as from a person, an Assistant, a plugin, Daintree or unknown, never the text, and with `agent:read` marks an Enter that landed on an approval dialog. `onDidChangeFocusedPanel` listeners get `{ initial, observedAt }` as a second argument, to place a focus change before or after an input (#18531, #18541, #18539)
- Plugin agents can pass settings to their CLI as environment variables with `contributes.agents[].env`, so a secret no longer has to ride a command line that anything listing processes can read (#18457)
- A plugin that contributes Pi as an agent can hand it Daintree's MCP servers at launch with the `pi-mcp-extension` `launchMcp` format, leaving `~/.pi/agent` untouched, and have its blank editor read as `empty` instead of `unknown` with `inputLine: { "reader": "pi-editor" }` (#18456, #18491)
- Project plugins can call `host.agents.snapshot()`, which lists the project's agents with a `coverage` of `complete`, `partial` or `unavailable`, so an empty project can be told from one Daintree couldn't fully see (#18488)
- A plugin agent can declare that a launch mode takes no first prompt (`{ "supported": false }` in `initialPromptForm`), and a launch or recipe step that gives it one is refused before a terminal opens (#18540)

**Memory and stability**

- Restarting to update while agents are working offers Update When Agents Finish, which leaves them running and installs the update once no agent is working or waiting for permission and no other machine is attached; the menu reads Update Waiting for Agents… meanwhile, and clicking it lets you restart now or cancel. Not offered for deb, rpm and pacman installs, whose update needs an administrator password (#18428)

**Other**

- The project switcher puts the current project's group first and opens with the project you used last selected, so `Cmd+Alt+P` (`Ctrl+Alt+P` on Windows and Linux) then Enter goes back to it. Needs attention lists only projects whose agents are asking for something, no longer ones with unread finished agents, and opening New scratch workspace… no longer scrolls a long list to an unrelated project (#18439, #18424)

### Bug Fixes

**Assistant**

- Codex project and global Assistants start on Codex CLI 0.175 and later, where they exited at launch with `unknown configuration field mcp_servers.*.transport` (#18477)
- Antigravity project and global Assistants get Daintree's tools again: Antigravity CLI 1.5.30 drops every tool whose name contains a dot, so they started with none. Those sessions see the names with `_` in place of `.`; every other client keeps the dotted ids (#18481)
- An Assistant that checks in only every half hour or so no longer gets `404 Session not found` for a whole turn: its connection to Daintree's MCP server has no idle timeout, while API-key clients keep the 30-minute one (#18529)

**Terminals and agents**

- Agent terminals no longer come back garbled, mostly near the bottom, after switching worktree or project: each switch resized the pane in the middle of its agent's output (#18495, #18498)
- Redraw fixes a garbled terminal instead of repainting the same garble: it rebuilds the screen from Daintree's own copy, asks full-screen agents on macOS and Linux to draw their frame again, and flashes the pane to show it ran; rows already in scrollback stay as they are (#18459)
- A Claude Code pane showing "Waiting for API response · will retry in 28m" reads as working instead of waiting at its prompt, a Claude Code permission request with an expiry countdown reads as waiting for approval instead of working until the clock runs out, and a Codex pane no longer keeps refusing messages as waiting for approval after a selector such as the Approaching rate limits prompt closes (#18523, #18527, #18503)
- Kiro CLI 3.x starts and resumes with Skip all on or a model set in a preset or recipe, where it rejected those options (#18479)
- Opening an OpenCode pane on OpenCode 2, which Daintree can't launch interactively yet, says so with the version found and how to go back to 1.x, instead of printing help and exiting; `opencode run` launches are unaffected (#18489)
- Starting Open Interpreter when the `interpreter` command found is the old Python one no longer runs it with flags it rejects: the pane and the agent's Settings page name the version found and the install command. Recipes and restarted or resumed panes aren't checked (#18486)
- Prompt history records messages sent to a fleet from the composer, with the text each agent got, and picks up prompts sent from other windows such as Canopy without a reload (#18427)

**MCP Server**

- After an agent CLI is installed, every open project reports it, where one could go on saying it was missing. `agent.listAvailable` says when it was checked (`checkedAt`), takes `recheck: true` for a fresh check, and marks an agent it couldn't check `unconfirmed` instead of giving a verdict (#18493)
- A wait for an agent's reply no longer ends with `...` as its summary when the agent, such as Pi, prints an ellipsis-only `DAINTREE-DONE` marker while still working (#18518)
- `host.status` reads a selection of workers without the project's Assistant in it, which failed as `policy_rejected`; a project that can't answer in time now reports `expired` (#18480)

**Worktrees and files**

- With a deleted worktree still selected, new terminals, agents, browsers, dev previews and Browse files open in the main worktree (or the first live one), and the row says so beforehand; panels used to start in the project root and vanish when the deleted row was cleaned up, and Browse files failed with "No folder resolved for this workspace" (#18438)
- A project that is still cloning, or whose clone failed or was stopped, shows only the clone view, without a sidebar beside it saying "Couldn't load worktrees" and a Retry that couldn't work (#18534)

**Code forge**

- A github.com token that stops working is noticed on the first request GitHub rejects instead of at the next start, window focus or wake: Settings › Code forge › GitHub says "GitHub rejected the token" where it kept a check and "Token saved", and the Notification Center gets one row instead of one per open project (#18506, #18507)

**Plugins**

- Agent and MCP server launchers bundled in a `.dntr` are executable after install on macOS and Linux, where the agent was found but blocked with `EACCES`; plugins already installed need a reinstall or update (#18478)
- `agent.launch` refuses two combinations that misfired on plugin agents before anything starts: flags that would land after a prompt form's `--` and be read as part of the prompt, and `--continue` beside the session id Daintree assigns a new Pi pane, which made Pi exit (#18483, #18520)
- Agents added by plugins show their own icon in the Canopy window instead of a generic terminal glyph, and windows on a Remote Host's project no longer lose that project's plugin icons and toolbar buttons when the host refreshes them (#18434, #18435)

**Memory and stability**

- Long warnings no longer crowd the screen: deleting several worktrees that still hold submodule commits raises one warning with a button that copies every recovery folder, several agent CLIs installed twice raise one counted notice, and database backup, Decisions storage and failed update check warnings are a sentence or two, with the full text in the Notification Center (#18443, #18444, #18445)

**Other**

- The Decisions inbox shows a link's address beside its words, as plain text with look-alike domains spelled out, so a question such as "Review this run" says which run (#18487)

## [0.54.0] - 2026-12-09

Projects no window shows stop feeding terminal output to their cached views in every resource profile, cutting those views' CPU from 6-11% of a core to 0.2%, and switching back paints every pane in 5 ms instead of 138 ms. Three global Assistant sessions can run at once, more of what agents stop on reaches the Assistant above them unasked, Host mode gets one toolbar button that can disconnect a machine, the host menu reconnects down hosts in one go, the global Assistant takes dictation, and Antigravity works properly as an agent and as an Assistant.

### Features

**Assistant**

- Three global Assistant sessions can run at once, so Claude Code, Codex and Antigravity can each hold one (or any mix, the same agent included): stopping the coordinating session hands coordination and its workers to the lowest-numbered session left, its menu can hand over to any other open session, and `assistant.list` lists every other running global session with its slot, agent and role (#18345)
- More of what agents stop on reaches the Assistant above them unasked, once per stop and never with screen contents: a worker stopping on an error such as a usage limit, a worker an Assistant launched finishing with no notice reporting it, a worker's `ask_human` question (that it asked, not what), and a project Assistant's own approvals and questions, which go to the coordinating global session. On a Remote Host the host's project Assistant hears that host's workers, a host project with no Assistant is told to the coordinating global session of the machine driving it when Let other machines' assistants work here is on, and `terminal.getStatus` names who hears each running agent in `heardBy`. Both machines must run this version for the host parts (#18349, #18386, #18389, #18390)
- Antigravity Assistant sessions get the MCP servers in `~/.daintree/assistant/mcp.json` when that opt-in is on, as Claude Code, Codex and Copilot sessions do; `sse` servers are skipped and `${VAR}` references are passed unexpanded with a warning, since agy supports neither (#18336)
- Resume a past session… on a project Assistant and Resume an earlier conversation… on a global session list Antigravity conversations too, read from agy's own store without writing to it, and closing an Antigravity tab no longer warns that its conversation can't be resumed (#18346)
- When stopped sessions that keep a conversation fill every slot, the "No room for another session" warning offers Manage kept conversations, listing each with its agent and last-saved date and a Discard conversation that leaves the agent's own transcript in place, where a new project session had no way forward; project Assistants can free a slot with `assistant.forget`, which asks you first (#18359)

**Remote Hosts**

- On a machine in Host mode, one toolbar button replaces the connected-machines pill and the full-width Take control banner: its pip lights while another machine has control, and its menu lists each connected machine and what it controls, with Take control of this project and Disconnect {machine}…, which ends that machine's sessions and frees what it controlled at once. A disconnected machine stays off, saying "{host} disconnected this machine.", until someone there presses Reconnect in its banner, the host menu, Settings or the host switch screen (#18357, #18400)
- The host menu reconnects hosts that are down without switching the window: Reconnect 3 hosts (Reconnect studio-02 when one is down) dials them all at once, Reconnect a host lists each with its state, and every row shows Connecting… then the outcome (Connected, Unreachable, Can't log in); a stopped or sleeping cloud machine is never woken from here (#18316)

**Voice**

- The global Assistant's composer, in the Assistant panel and in Canopy, takes dictation: it has a mic, the dictation key reaches it when it's focused, and while the Assistant panel shows the global Assistant its dictation key and Toggle voice dictation in assistant go to it instead of the project's hidden lane; words land in its own draft, the mic is off whenever typing is (another window holds the input, the run ended, a secret prompt), and dictation stops, keeping what it heard, when the composer loses its input (#18402)

**Terminals and agents**

- Clicking an image or dropped-file chip in a terminal's input opens that file in the read-only file viewer, so a pasted screenshot or dropped file can be checked before it's sent (the x still removes it), and the viewer, also opened from terminal and Markdown links, now zooms and pans images (#18312)

**Other**

- Running processes is in the command palette (type "processes", "memory" or "kill"), opening the dialog for the window's machine without going through the footer's resource popover (#18384)
- Issue rows show up to three assignees' avatars as an overlapping stack with a count for the rest, instead of one avatar and +N; plugin forge rows get the same (#18353)

### Bug Fixes

**Terminals and agents**

- Stopping, restarting or hibernating an Antigravity pane mid-turn, or quitting Daintree, ends agy with Ctrl+C instead of typing `/quit` into its message queue, so the conversation can be resumed afterwards (#18342)
- The Auto permission level launches Antigravity with `--mode auto`, where it fell back to the CLI's default; a launch whose own arguments pick a mode (`--mode plan`, `--permission-mode plan`) keeps that mode alone instead of getting Auto's too, and switching a pane's preset or account no longer doubles flags such as Codex's `--approve-for-me` (#18339)
- Antigravity reads as signed in from `GEMINI_API_KEY` (with `"modelProvider": "gemini"` in agy's settings) or `AGY_ADC_AUTH`, the way agy itself signs in, where an unrelated `GOOGLE_API_KEY` or a Gemini CLI login counted and a real key didn't; a sign-in held only in the OS keyring reads "sign-in not detected" but still launches (#18344)
- Antigravity's permission dialogs (file access, `Requesting permission for:` commands, file edits) and its questions read as waiting for an approval instead of at a prompt, so messages are no longer typed into them, Answer from another device lists their options and picks a long wrapped option correctly, and its folder-trust prompt reports `approvalKind: "trust"` like Claude Code's and Codex's (#18347, #18340)
- Wake notices and Decisions answers reach a working Antigravity pane straight away, queued by agy for the end of its turn as Claude Code and Codex already do, instead of waiting until the turn ends (#18348)

**Assistant**

- An Antigravity Assistant no longer refuses a message from another Assistant while it sits idle with "isn't waiting at its prompt", no longer stops on a permission prompt the first time a project session reads a project file with Skip permission prompts off, no longer waits the full 20 s and then reports ready when a start without a window hits a bad API key, exhausted quota or signed-out CLI, and no longer loses the end of its instructions past agy's 24,000-byte limit (#18319, #18341, #18338, #18335)
- In a window without control of its project, the Daintree Assistant panel holds New session, Restart, Stop and Discard with a banner naming who has control and offering Take control, where New session tore the running session down and then failed with a raw `DRIVEN_ELSEWHERE` error; a remote window whose first question about control went unanswered retries instead of staying held for good (#18399)

**Remote Hosts**

- When this machine's view of a Remote Host project closes or is evicted, control no longer passes after 15 s to the host's own idle window, which made every later change from this machine's Assistant fail `DRIVEN_ELSEWHERE` as if someone there had taken control: the project is left unheld, a refusal that does come from a window on the host says so, and `host.list` reports who drives each project as `driver` (`this-shell`, `host`, `other-shell`, `vacant`, `away`) (#18356)
- A remote window's own Daintree Assistant can resume agents, send to its workers and run the Claude Code update while that window has control of the project, where these were refused `DRIVEN_ELSEWHERE` and told to take control in a window it already was (#18398)

**MCP Server**

- An Assistant keeps the panes and worktrees it created across a restart: panes it launched on a Remote Host through `host.call`, or under its own `requestedId`, no longer come back `RESOURCE_NOT_OWNED` to `terminal.sendCommandOwned`, `terminal.readLastMessageOwned` and `terminal.closeOwned` after the host restarts, and `worktree.deleteOwned` and `worktree.retireOwned` work on a worktree it created before Daintree restarted (#18317, #18320)

**Worktrees and files**

- The worktree file watcher leaves out what git ignores instead of a fixed list of folder names, so a large ignored folder such as `.tmp/` no longer floods file events until macOS drops them, and changes in tracked folders that happen to be named `build` or `coverage` are seen; the file browser and file panel poll expanded folders and open files inside a left-out folder so they stay current (#18351)
- Creating a worktree no longer adds an entry to Problems when the project's workspace connection drops right after the create; nothing was lost, and the worktree list now refreshes once the connection is back (#18394)
- Ages in the issue, PR and commit dropdowns ("5m ago") keep advancing while the list stays open instead of freezing at the time the row first rendered (#18392)

**Memory and stability**

- A process that can't finish exiting after its terminal is killed (macOS) is no longer reported as left running with a Kill that could never work: Running processes shows it as "Stopped, waiting on the system" with its memory and no Kill, a manual kill reports it as information rather than a failure, and the closed-terminal notice says processes are stuck exiting instead of left running (#18385)
- On macOS a stuck `fseventsd` no longer hangs the workspace service into a restart loop until it gives up, which stopped worktrees and git status from updating (#18337)
- View release notes on the Update ready toast and its inbox entry opens the GitHub release for the version it names, where it opened the site-wide changelog (#18321)

### Performance

- Projects no window shows no longer feed their terminals' output to their cached views in any resource profile, where only Efficiency skipped them: Daintree keeps every byte, answers the programs' terminal queries itself and observes agent titles and state, and each pane repaints from it when its project is shown again. With three cached projects of four streaming terminals each, the cached views' CPU fell from 6-11% of a core to 0.2%, Main's from 3-8% to under 1%, and the cached views' memory by up to 150 MB; agents whose screens Daintree adjusts (Codex, Antigravity, Gemini, Copilot, Amp, Cursor and a few others) still get their share (#18380, #18388, #18374)
- Switching back to a project paints each pane's current screen at once and fills its scrollback in behind it while you can already type, instead of resetting every pane and replaying its history one at a time: four 136x150 panes show correctly in 5 ms instead of 138 ms, with no blank or half-replayed frames (#18375, #18379)
- Terminals in a project view cached for two minutes trim their scrollback to 200 lines and get it back, screen first, when the project is shown again; a pane with a selection, scrolled back, a search open or on the alternate screen keeps its history. Three cached projects of four agents each dropped from 540 MB to 467 MB (#18381)

## [0.53.0] - 2026-12-01

Agent CLIs on a Remote Host can be signed in from this computer: Sign in on each agent in Settings › Hosts opens that CLI's own login in a terminal on the host. Agent 37 machines come in Europe and India and as VM or Performance instances up to 8 vCPU / 64 GB, Assistant lanes and sessions can come back by themselves after a restart, Claude Code panes can continue when their usage limit resets, Settings › Hosts shows each host's SSH host keys, and a GitHub token saved in Code forge can sign in `gh` as well.

### Breaking Changes

- A plugin agent tool's `caller` is now `PluginMcpLaunchCaller | PluginMcpGlobalAssistantCaller`: the global Assistant can call plugin agent tools and arrives as `consumer: "global-assistant"` with no `terminalId`, so check `caller.consumer` before reading `caller.terminalId` (#18272)

### Features

**Remote Hosts**

- Each agent CLI in a host's details under Settings › Hosts has Sign in, which opens a terminal on that host running the CLI's own sign-in (`claude auth login`, `codex login`, `copilot login`, `goose configure`; a CLI without one opens with what to type shown, such as `/login`): links open on this computer, loopback callbacks such as `codex login`'s are forwarded from the host, no project has to be open there, and closing the dialog ends the terminal. Assistants can open the same dialog with `host.startAgentSignIn`. The host must run this version (#18206, #18222)
- Agent 37 machines can be created in Europe and India as well as the United States, and as VM (runs Docker) or Performance (dedicated cores) instances up to 8 vCPU / 64 GB: Add cloud host and New worktree's machine rows price each size at its type's rate, mark sizes the region can't run ("Not offered in Europe") or that exceed the workspace's memory limit as unavailable, and remember size and region per account; cloud provider plugins can tie a size to regions with `locations` (#18220)
- Settings › Hosts shows a host's SSH host keys: the SHA256 fingerprints and public keys its sshd presents, read on the host by its own Daintree rather than over the connection being trusted, with copy buttons, what this computer's trust in the server rests on, and Before and After fingerprints when the keys changed since the last reading (Linux hosts). MCP callers read the same with `host.sshHostKeys`, including the pinned fingerprint and whether each key matches it (#18269, #18270, #18271)
- Create a cloud machine has Turn on its MCP server (ticked for a new machine), which turns the host's MCP server on at 127.0.0.1 at its first connection so the global Assistant's `host.call` and `host.status` work there without opening Settings on the host; an inbox notice names the host when it couldn't confirm (#18213)
- A cloud machine setup failure with a known fix shows the command and where it runs: Agent 37's `npm install -g agent37` and `agent37 ssh setup` with Copy and Open in a terminal (typed, never run), and a Host's missing Linux packages as one `apt-get` line to run as root on the host; cloud provider plugins can declare their tunnel's `installCommand` and `signInCommand` (#18223)

**Assistant**

- Keep running across restarts, in the project Assistant menu and a global session's menu, brings that lane or session back on the next launch after a quit, relaunch, update or crash, reopening the conversation it was on rather than starting fresh; Stop or closing the session clears it, and crash-loop safe mode keeps such lanes down (#18217)
- More actions › Resume an earlier conversation… on a global Assistant session reopens one of its earlier Claude Code or Codex conversations, keeping the current one to switch back to and moving the workers it launched to the reopened conversation; plugins can ask for the same with `help.resumeGlobalConversation` (#18219)
- The two global Assistant sessions can message each other: the coordinating session takes the fleet's notices and passes the conversation session only what needs you, the roles swap on a handover, and project lanes reach only the coordinating session (#18289)
- When one of this machine's workers stops on an approval or a question no pane asked to hear about, its project's lowest-numbered running Assistant lane is told once (or the coordinating global Assistant when the project has none), naming terminal, project, worktree and reason without screen contents; a global `host.watch agentsWaiting` naming no project now skips projects that run their own Assistant (#18290)
- The global Assistant can list and call the plugin agent tools you allowed for a project's Assistant (`host.call` with `plugin.tools` and `plugin.callTool`) with no project Assistant running, and on another machine with Let other machines' assistants work here on it can call that host's plugin agent tools and its `assistantReach: "confirm-only"` plugin actions, confirmed in a window on that host (#18266, #18268, #18272)
- Project Assistant lanes know their siblings: `assistant.list` marks the calling lane as `self` with its slot and agent, and a message from a sibling lane arrives stamped with that lane's number and agent as a peer, where it read as an orchestrator's brief (#18281, #18282)
- An Assistant can keep an agent pane it launched from resuming on restart with `terminal.setHoldOnRestartOwned`, and `agent.launch` and `agent.launchInNewWorktree` take `holdOnRestart` to start a pane held, for plugins too (#18203)

**Terminals and agents**

- Claude Code panes can be armed with Continue when usage limit resets, from the pane's right-click menu or a preset, as Codex panes are: Claude's own "continuing automatically" countdown is left alone and Daintree continues the pane only once that wait is gone, and an Escape you pressed to cancel Claude's wait keeps the pane stopped. An armed pane stopped on a limit when Daintree quit is continued at the reset after a cold restart, or once its resumed conversation has redrawn if the reset passed while Daintree was closed (#18226, #18240)
- Copy terminal ID sits beside View terminal info on every terminal panel and tab menu, on each project Assistant session row and global Assistant session tab, and in the global Assistant's More actions, copying the MCP terminal id to paste into a conversation or tool argument (#18309)

**MCP Server**

- An agent at its CLI's folder-trust prompt (Claude Code's "Yes, I trust this folder", Codex's "Trust this folder?") reports `approvalKind: "trust"` beside `waitingReason: "approval"` in `terminal.getStatus`, agent notices and `host.watch`, so a caller can tell it from a tool approval (#18209)
- `terminal.closeOwned`, the in-app Assistant's `terminal.close` and each `terminal.closeMany` item return the closed agent's `worktree` facts (unpushed commits, changed and untracked paths) for agents the caller launched too, read after the close so git never delays it (#18214)

**Code forge**

- Saving a GitHub token in Settings › Code forge can also sign in the GitHub CLI with it: tick "Also sign in GitHub CLI (gh) on {machine}" and that machine's `gh` gets the token and `gh auth setup-git`, asking before replacing a sign-in `gh` already holds, without pasting the token into a terminal (#18221)
- Code forge › GitHub offers Create fine-grained token beside Create classic token, opening GitHub's fine-grained token page pre-filled with the permissions Code forge uses, so a token can be limited to one owner's chosen repositories; GitHub Enterprise Server keeps the classic link (#18215)

**Projects**

- An empty project group can be hidden from the project switcher with Hide group and shown again from the folded Hidden groups section, keeping its name, position and sort order; filing a project into a hidden group shows it again (#18304)

### Bug Fixes

**Remote Hosts**

- Creating an Agent 37 machine without the `agent37` command installed no longer creates and bills the machine before failing: the command is checked first, Create and connect stays unavailable with Check again until it's found, and a tunnel that closes before login is named as `agent37` not being signed in (#18207)
- A Linux Host missing the libraries Daintree needs (every new Agent 37 machine, which exited with `libnspr4.so` missing) is checked before each start: the start is refused naming every missing library and the `apt-get` line to run, and on an Agent 37 machine Daintree created the packages are installed first, again after each Agent 37 update resets them (#18205)
- Bring back (`host.bringBack`) starts a cloud machine its provider reports asleep, such as a sleeping Agent 37 instance, and keeps dialling for the full 2 minutes instead of giving up on the first failed dial; background reconnects still never wake or bill a sleeping machine (#18208)
- A host made through Create a cloud machine, or imported from a cloud account, now gets the one-time Copy settings offer at its first connection, also when the dialog was closed while the machine booted (#18198)
- A Remote Host parked as Host mode off now connects as soon as setup starts Daintree there, where it stayed parked unless a window was showing the host (#18199)
- A window showing a Remote Host's project whose workspace host gave up after repeated crashes showed Reconnecting… forever; it now shows the error with Restart service…, as a local window does (#18298)
- A project's across-hosts row and Hosts Overview no longer go quiet for a host that couldn't read the project's worktrees, hiding its running agents: its agents are counted with a "Couldn't read" note, a workspace only set aside for idleness reads "worktrees not loaded", and All hosts names each such project instead of saying No open projects (#18296, #18306)
- An Agent 37 host's details no longer claim keep-awake holds the machine awake: they say when the host's last keep-awake request arrived and when Agent 37 put the machine to sleep relative to it ("Agent 37 put it to sleep at 14:02, 3 minutes after the host's last request this device heard of.") (#18265)

**Assistant**

- A Daintree Assistant running with no window (started by `assistant.start`, a hand-off or a schedule) is taken over by its project's window on this machine when Host mode is off, where every change was refused "with no window open" and closes failed with "No Daintree window is pinned to this session" (#18200, #18218)
- A notice typed into an idle Assistant whose Enter was held back (a busy screen, a selector showing) is submitted once the input box holds exactly that line, instead of sitting unsent in the composer and stalling the fleet until you pressed Enter (#18302)

**Terminals and agents**

- `gh auth login` and other programs that query the terminal no longer fail in a shell pane with "unexpected escape sequence from terminal" and a stray `1R` at the prompt: each query is answered once, by the window showing the terminal or by Daintree itself when none is, Remote Host shells included (#18202)
- Resuming a saved agent session through `agent.resumeOwned` or Decisions' Try resume brings it back on the account and preset it launched on, where it came back on the default login and Claude Code refused the exact resume; a missing account or preset refuses with `missing-account` or `missing-preset`. `agent.resumeOwned` also says why a pane didn't start: `no-conversation` naming the store it looked in, or `spawn-failed` with the host's error code (#18204, #18212)
- Codex's "Giving this request a little extra thought" picker no longer reads as an agent waiting on an approval: the pane stays working with no waiting alert, and messages sent to it are held until the picker closes (#18210)
- After a restart, a restored Claude Code pane redrawing its conversation no longer reports an old "You've hit your weekly limit" line as a fresh reading, so `agent.readQuota` and the Usage section stop showing a limit whose reset passed hours ago (#18264)

**MCP Server**

- `terminal.sendCommandOwned` honours `whenBusy` for a worker the caller launched or was handed: `queue` holds the line until the worker is at its prompt and `refuse` sends nothing, where both typed the text mid-turn while answering "Submission queued" (#18225)
- `terminal.getStatus` answers for a pane a restore held, with `hasPty: false` and the same `restored` disposition `terminal.list` gives, instead of "Terminal not found or status unavailable" (#18201)
- An Assistant calling a tool id no Tool set has (a typo, or a removed tool such as `portal.*`) gets `NOT_FOUND` with a pointer to `actions.search`, instead of a "Tool not permitted" banner with nothing to press and a strike toward the abuse limit (#18216)
- `host.*` tools tell an Assistant session that can't call them what it lacks (no window of its project on this machine, its terminal stopped) before checking arguments, and a malformed call names the first field that failed (`'targets' is required.`) instead of a bare `INVALID_ARGS` (#18211)

**Settings**

- Picking a preset to edit in Settings › Agents no longer makes it the agent's launch default: the picker splits into Launch preset, which sets what new sessions use, and Edit preset, which picks the preset the rows below edit; Add and Duplicate no longer make the new preset the default (#18288)

**Memory and stability**

- A window showing a Remote Host's project showed this computer's memory notice as the host's; each window now shows the notice of the machine its project runs on, naming the host ("On Studio, swap is 85% full.") (#18286)
- A dismissed memory notice no longer comes back on every project switch, reload or reopened project view: it shows once per memory episode across all project views (#18284)
- On macOS the memory notice no longer opens for hours just because swap is over 80% full while the kernel reports normal pressure: swap counts only while it grows (128 MB a minute); on Windows and Linux a swap episode stays open until swap falls to 70%, so readings near 80% no longer flap (#18285)
- A project's workspace host killed for missed heartbeats while the machine swapped hard was given up for good as "likely OOM", leaving its worktrees dead until a manual Restart service; it now restarts once the memory pressure has cleared, and the message names the watchdog kill (#18297, #18301)

**Windows**

- A running agent whose output drew a line shaped like a shell prompt (Antigravity quoting `PS C:\dev\…>`) was taken for exited, and a Daintree Assistant session on it was revoked and its process killed; while the agent's process is still running such a line is ignored (#18292)

## [0.52.0] - 2026-11-24

Decisions comes to the desktop: an inbox lists every question your agents and Remote Hosts have asked, and you can answer, decline or follow up on the computer instead of the phone. Cloud machines join Remote Hosts across five providers (Boat, AWS, Google Cloud, DigitalOcean, Agent 37) and stop themselves when idle, the Portal dock gives way to a toolbar Links launcher, quitting can keep agents running, `Cmd+Z` reopens a closed panel, dictation can run on device, `daintree call` drives the MCP server from scripts, and Codex panes can continue when their usage limit resets.

### Breaking Changes

- The Portal dock is gone, with its tab strip, launchpad, Settings tab, toolbar button and built-in web-chat catalogue: links you added move once, with their icons, order and on/off state, to Your links in the toolbar's new Links launcher (managed under Settings › Links), the dev servers list moves to the launcher's Dev servers section, and the web-chat sign-ins kept in the Portal's browser sessions are deleted on the first launch after updating. The `portal.*` actions, `panel.togglePortal` and `devPreview.promoteToPortal` are removed (open a preview's URL with `browser.openUrl` instead), `panel.list` loses its `portal` object and `actions.getContext` its `portalOpen` and `portalActiveTabId`, so drop them from MCP calls and plugin dispatches (#17725, #17769, #17296, #17314, #17534)
- Plugin keybindings declared with `scope: "portal"` still load but never fire (validate, doctor and the plugin log warn about each), `onDidChangeFocusedPanel` reports `kind: null` where it said `"portal"`, a contribution naming a removed Portal action is dropped with a diagnostic while the rest of the manifest loads, and a search provider can no longer claim the `files` keyword, now the quick switcher's own: move such keybindings to another scope and give such a provider another keyword (#17303, #17774, #17762)
- Settings › Decisions › Policy loses Allow proxy answers: choosing a confidence under Decision model › Answer automatically is now the one choice that lets the decision model answer in your place, and Don't answer automatically (or Reset) stops it at once. A confidence saved while the old switch was off still answers nothing and now reads Not answering instead of "Answering in your place", so choose it again if you want automatic answers; questions only you can answer, such as `design-review/final`, are never answered by the model (#18085)

### Features

**Decisions**

- A Decisions inbox lists every question this computer's agents and its enrolled Remote Hosts' agents have asked, from any project and from terminals since closed, under Needs you, Awaiting update (past its deadline), Being delivered, Needs attention, Cleared and History: each row names who asked and from where (`Claude in “Index migrations” · feature-x · Daintree`, or `Claude on Studio` for a Remote Host's question), its age and a due chip within a day, History and Cleared start folded, and an All projects / This project switch appears when the list mixes projects. Open it from the new toolbar button counting the questions waiting on you, or with Open Decisions inbox and Open next Decisions question in the command palette (both bindable), in Remote Host and WSL windows too; the Dock badge (macOS) and window titles count the panes with a question waiting (#17315, #17756, #17749, #17890, #17773, #17747, #18071, #18096, #18114, #18102, #18068, #18079, #18080, #18122)
- Answer a question on the computer instead of the phone, for this computer's agents and a Remote Host's: the inbox shows the whole question beside the list (notes, options, deadline, thread, the agent's screenshots full-window with Compare before and after, and The agent's preparation when it consulted other agents), you answer with its options, your own words or both under the phone's rules (an approval's choices wait until every screenshot has been opened at full size), `Cmd+Enter` (`Ctrl+Enter` on Windows and Linux) sends it signed with this computer's key, and the view follows it until it's typed in. Arrows step the list, Right arrow goes into the answer, `Cmd+Up`/`Cmd+Down` (`Alt+Up`/`Alt+Down` on Windows and Linux) steps between questions, the inbox moves to the next waiting question once you act, notifications and a pane's Decisions dropdown open it at their question, and a question answered elsewhere, expired or changed since you read it sends nothing and says so (#17397, #17625, #17111, #17118, #17172, #17693, #18074, #18073, #18087, #18108, #18112, #18070, #18133)
- Send a follow-up from the computer before or after answering, typed into the asking terminal without changing the answer (Reply to the agent while it waits on a reply, or Decline to reply to end that wait on every device), and Decline a question, as the phone's new Dismiss does: the agent is told you declined, `get_decision` reports it closed as declined and phones show it, for an unreachable Remote Host's question too; where a decline can't be taken (an older relay or asking computer) Withdraw closes the question and stops its reminders instead (#17760, #18067, #18099, #18077, #17767, #17166, #17961, #18083, #17743)
- Opening a waiting question marks it seen, and Clear from Needs you (or Clear Needs you, for this project or all) moves questions to Cleared, out of the toolbar, Dock and title counts but still answerable, until the agent asks something new; Clear N questions with no agent detected sets aside runs Daintree saw end. Each question says what was observed of the run that asked (Terminal ended · Can't resume, Terminal in Trash · Resume possible, Folder missing), offers Recent terminal output read only when opened and redacted like the phone snapshot, and a Being delivered answer says what holds it (a choice dialog, an error, a draft in the composer); Settings › Decisions › Data › Remove settled questions clears answered, declined, withdrawn, expired and never-sent questions from this computer's history after a confirm, keeping open questions, stopped deliveries, keys and Hosts and sending nothing to the relay; the inbox's History shows its newest 64 with Show N older questions (#17900, #18036, #18088, #18109, #18110, #18115)
- A stopped delivery (an answer, follow-up or timeout notice that couldn't be typed in) is resolved in the inbox with Try resume, Choose destination, Copy and Mark handled, a Remote Host's through that Host, and Review answers on a pane chip, a Canopy card or a notification opens it there; the toolbar button, window title and Dock keep it in view with a warning pip until you decide, and the Answers needing attention dialog remains only for answers the inbox can't list (#18089, #18113, #18082, #18095, #18121, #18125)
- Daintree raises a desktop notification when an agent asks a question, when its follow-up wants a reply and when an answer couldn't be typed in, once each across restarts, and a turn that asked no longer also notifies Agent finished. Settings › Decisions › Notifications adds Hold phone notifications while I'm at this computer (on by default, needs desktop notifications on; with a relay on Decisions 0.8.0 or later, while you're active here the phone notification waits up to two minutes and is never sent if you answer first) and Notify my phone when an agent stops (off by default; relay 0.9.0 or later: while you're away, "An agent stopped" for this computer's or a connected Remote Host's agents, at most once a minute, never in quiet hours, never saying which) (#17409, #17742, #17759, #17998, #18004, #18098)
- Agents get `get_involvement`, reading how involved you want to be right now (Ask while exploring, or Bring a recommendation after consulting 1 to 8 other agents, optionally until a set time), set from the phone or Settings › Decisions › Involvement and reaching running agents without a relaunch; and `ask_human` takes `expires_in` and `planned_fallback` for an advisory question (relay 0.9.0 or later), shown as Advisory with Reply by and the agent's plan, which once its deadline passes unanswered tells the agent it may go ahead with its plan, never as a decision. Approvals and gated work always wait, and a Remote Host settles its own advisory questions while this computer sleeps (#17304, #17800, #18111, #18128, #17999, #18008, #18011, #18001, #18010)

**Remote Hosts**

- Cloud machines can be Remote Hosts: connect a Boat, AWS, Google Cloud, DigitalOcean or Agent 37 account in Settings › Hosts › Cloud providers (credentials sealed in the OS keychain, every missing EC2 IAM permission named), then create a machine with its region or zone, image, size and hourly price or import an existing one, and Start, Stop or delete it from its row, host details or the host chip's Cloud machines submenu. Daintree puts your SSH key on the machine at create and pins its host key from the provider or asks you to confirm the fingerprint on first connect, reaches Agent 37 through `agent37 tunnel`, offers Start machine during setup when one is asleep, and words Stop and Remove by what the provider still bills; a Linux machine without systemd (Agent 37, most containers) now runs the Host headless. Not available on Windows yet (#17083, #17763, #17764, #17761, #17752, #17524, #17620, #17624, #17628, #17619, #17529, #17531, #17960, #17970, #17950, #17665, #17694, #17956, #17958, #17661, #17676, #17860)
- A cloud host judges its own idleness and stops itself once its Idle after time (default 30 minutes, 15 minutes to 8 hours) ends with no Daintree connected, never while an agent works, waits or can't be read: a Boat machine through a key limited to that machine, an EC2 instance or Compute Engine VM by powering its own OS off with no cloud credential on it, and an Agent 37 instance by sleeping; host details read "Idle since 14:02. It stops by itself 14:32 if it stays idle." and say why a self-stop is refused or that a DigitalOcean machine doesn't stop (#17389, #17935, #17951, #17754, #17823, #17971, #17963, #17937, #17969, #17974, #17986)
- New worktree's Host row offers "New machine · {account}" for each connected cloud account: the worktree is created, a machine is made and set up for it and the window moves to the branch there, with progress, Retry and Cancel on the card; deleting a worktree with a machine made for it asks whether to Keep, Stop or Delete the machine, in the provider's own billing terms (#17757, #17377, #17755)
- Remote Hosts whose ssh login needs a typed answer (a key passphrase, a password, a one-time code or a Duo/PAM prompt, on the host or its ProxyJump bastion) can be added: Sign in… runs one connection showing each prompt and later calls ride it, answers are kept nowhere, and a jump host's refusal reads in its own words; Add Host's discovery also lists the hosts in `~/.ssh/config` and its `Include`d files, never running `Match exec` (#17622, #17623)
- Terminals on a Remote Host can push and sign commits with this computer's ssh-agent keys (a hardware key, 1Password, a Secure Enclave key) without copying a key there: turn on "Forward this computer's ssh-agent to terminals" on the host's page in Settings › Hosts (off by default, not on Windows yet, new terminals only); only listing keys and signing reach the agent (#17644)

**Terminals and agents**

- Quitting with agents active offers Keep Agents Running beside Quit and Stop Agents and Cancel: every window closes but Daintree stays up with every terminal (agents, shells, dev servers) running, and a Dock click or relaunch brings back the same windows reattached to them; the warning also shows on a `Cmd+Q` with no window open and counts agents waiting on a permission prompt, and installing an update still stops agents (#17390)
- `Cmd+Z` (`Ctrl+Z` on Windows and Linux) reopens the last panel you closed, up to ten per project view: in place with its process, scrollback and tab group while still in the Trash, and after that an agent comes back as its own conversation resumed by exact session id with a Resumed chip. A text field edited since the close undoes its typing first, a focused terminal keeps `Ctrl+Z` for the shell, Edit › Undo names what it will reopen (`Undo Close "Claude: fix tests"`), closes made by agents, MCP clients or plugins are never recorded, and the shortcut is rebindable (#17169, #17178, #17297)
- Codex panes can be armed with Continue when usage limit resets, from the pane's right-click menu or a preset switch beside Fall back on usage limits: on a usage limit the pane falls back first if its preset says so, otherwise waits for the reset read from Codex's banner and a fresh quota reading, checks the pane is still where the limit left it and types `continue` (`/goal resume` for a `/goal` run), on a Remote Host with no window attached too; the header shows `Resumes 3:40 PM` for the wait and `Resume sent` or `Resume skipped` after (#17955, #17967, #17973, #17968)
- The sidebar has a Usage section with one line each for Codex and Claude Code giving the tightest usage window among accounts with an agent running now (`85% · resets Mon 06:00`), naming the account, for the machine the window shows; it collapses (remembered), turns to the warning tone at 80% or when Claude Code prints "approaching" or "reached", drops a reading six hours after it was last seen so a switched account doesn't keep the old figure, and opens that agent's account quota on click. Settings › CLI agents › General › Track agent usage turns it and all its background reads off on that machine (#17877, #18160, #17983, #17987, #17995)
- Agents gain an Auto permission level between the CLI default and Skip all, for Codex (`--approve-for-me`, keeping its workspace-write sandbox) and Claude Code (`--permission-mode auto`): the agent and preset editors' Skip permissions row becomes Permission prompts › Inherit / CLI default / Auto / Skip all, an explicit Auto beats a broader Skip all, and `agent.createPreset` and `agent.updatePreset` accept it (#17875)
- Move an agent's running terminals to another account in one confirm, from the agent button's Move terminals to account submenu or the palette, with Keep their conversations (also offered when switching several usage-limited panes); Use account everywhere makes an account the default and clears the worktree picks and preset pins that would keep launches off it; the CLI's own default login can be named ("Work · default login") and saved accounts renamed in place under each agent's Accounts in Settings › CLI agents; Claude Code's usage-limit readings survive a restart; and MCP callers get `agent.listAccounts`, `agent.addAccount` (always asks) and `terminal.restartOnAccountOwned` (#17177, #17109, #17948, #17898, #17855, #17901)
- After waking a slept project or restarting Daintree, a bar above the grid offers to send "Please pick up where you left off." (editable) to the agents that were working when stopped and resumed their conversation: Review note lists each one with why any is skipped (a new session, typed input, a draft), and notes go in only once an agent sits at its prompt, three at a time, never unless you ask (#17885, #17889, #17896, #17982)
- A Claude Code pane that installed an update shows an Update reported chip (`updateInstalled` on `terminal.getStatus` and `agent.getState`), and the Assistant can apply it with your approval through `terminal.applyClaudeUpdateOwned`, typing `/restart` once the pane waits at an empty prompt; Codex panes report their composer contents (`empty`, `typed`, `suggestion`) to `terminal.getStatus` instead of `unknown`, so guards against closing a pane with a draft see Codex drafts (#17953, #17966, #17947)
- Settings › Panel grid › Clipboard › "Let programs copy to the clipboard (OSC 52)" (off by default) lets tmux, Neovim, Zellij, fzf and programs over SSH copy to this computer's clipboard from a plain shell pane, only within 3 seconds of your own key press or click there and never from an agent pane, with a notice for every copy; Reset terminal modes in the pane menu recovers a pane a crashed full-screen program left in mouse tracking or Kitty keyboard mode without restarting, and Copy clean text gets a shortcut, `Cmd+Shift+Alt+C` (`Ctrl+Shift+Alt+C` on Linux, unbound on Windows); and clicking the composer's `❯` marker opens prompt history, which now shows the selected prompt in full beside the list with its matches marked, when it was sent, the agent, project and how many terminals it went to (#17539, #17770, #18135, #16875, #17158)

**Assistant**

- Run a second global Assistant session beside the first when the first runs out of quota: More actions › New session with <agent> opens Session 2 on Claude Code, Codex or Antigravity, each comes back on its own agent after a restart, and exactly one session coordinates (its tab says Coordinating), with Hand coordination to session N moving the workers it launched (#18148, #18149, #18150)
- Assistant confirms offer "Don't ask again for this kind of action", which adds it to Settings › Daintree Assistant › Daintree confirmations › Ask, except for…, and that list gains Move an agent it launched to the next preset in its fallback chain and Close a finished agent: the global Assistant can close a finished agent it didn't launch (completed, or at its prompt with an empty input), asking first unless ticked, always asking for one stopped on an error, and sending closed agents to the Trash (#17952, #17954, #17965)

**MCP Server**

- `daintree call <tool> [--arg key=value]… | --args '<json>'` calls Daintree's MCP tools from a shell script, git hook or agent, printing the tool's text (`--json` for the whole result) with distinct exit codes for a tool error, usage, no answer and no credential, and `daintree session start` / `end` hold one session across calls through `DAINTREE_MCP_SESSION`; agent panes opted into MCP get `DAINTREE_MCP_URL`, scripts outside a pane find the app's port with only `DAINTREE_MCP_TOKEN` exported, `daintree --status --json` reports `version`, `running`, `mcpEnabled` and `mcpPort`, and on Windows the installer puts `daintree` on PATH, opening the current or a named folder, with `call` and `session` working from cmd and PowerShell (#17771, #17936, #17959, #17957, #17962)

**Links**

- A Links button on the toolbar (or Open links in the palette) lists the project's links and your own in one popover, shown whenever there's something to list: loopback addresses open in the worktree's dev preview or a browser pane and everything else in the system browser, every row with an address has Open in external browser and Copy URL on right-click, `Shift+F10` or the Menu key, Settings › Links adds, edits, reorders, turns off and removes your links, and the Daintree Assistant can keep a project's own links (staging, prod, dashboards) with `project.links.list`, `add`, `update` and `remove`, stored with the project and never in the committed settings file (#17398, #17899, #17431, #17176, #17302, #17565, #17709)
- The Links launcher's Dev servers section lists servers across the project's worktrees: a running one's row brings its dev preview forward, switching worktree first, and its Open in external browser forwards a Remote Host's port to the same port here; with two previews in one worktree each row now stops, restarts or dismisses its own server (#17534, #17894, #17372)
- The Links launcher shows the active worktree's pull request (merge request on GitLab) with a row per running, failed or timed-out check, where the worktree is deployed (each GitHub environment's newest state and address, Vercel and Cloudflare Pages previews included), and the addresses a project declares in package.json, pyproject.toml, Cargo.toml or a Backstage catalog-info.yaml, read on the host for a Remote Host project; nothing new polls, and forge provider plugins can report deployments with a `deployments` capability (#17746, #17768, #17739, #17732, #17766)

**Review Hub and forge**

- Review Hub diffs get Stage hunk and Unstage hunk in each hunk header, so keeping part of an agent's change no longer means `git add -p`: the hunk is read again just before the write and one rewritten since it was shown is refused with nothing staged; and while conflicts remain, Send conflicts to agent drafts a message naming each conflicted file, its regions and the `git show :1:`/`:2:`/`:3:` commands, telling the agent to edit files but not stage, continue or abort (#17826, #17541)
- GitHub Enterprise Server repositories get the same PR, issue, CI and review context as github.com: Settings › Code forge › GitHub has a GitHub Enterprise Server section with one host and its own token (or Import from GitHub CLI), sent only to that host, and forge provider plugins can match a settings ref with `matchesSettingRef` (#17673)
- The built-in Jira provider connects to Jira Server and Data Center 8.14 or later with any HTTPS base URL and a personal access token, each saved token bound to the site it was verified against, and a custom domain in front of Jira Cloud is detected before the token goes out (#17611)

**Worktrees and files**

- Project settings › Worktree setup › "Remove worktrees once their PR has merged" (off by default) checks hourly and removes a worktree at least 24 hours after its PR merged, only if Daintree created it, it sits on the merged commit, nothing is uncommitted and nothing is open in it (git-ignored files such as `node_modules` or a local `.env` go with it); the branch is kept, a dry-run list shows what the next check removes and why the rest are skipped, and each removal lands in the inbox. Worktrees made before this version never qualify (#17751)
- Bulk worktree creation from GitHub issues or pull requests runs in the background: Create closes the dialog and a toolbar chip in every project view follows the batch, its popover listing each item's step and error with Cancel remaining, Retry N failed and one-click open across projects, the project running it is never slept or evicted, and a finished batch retires to the notification center (#17106, #17174, #17772)
- Type `files` then Tab in the quick switcher (`Cmd+P`, `Ctrl+P` on Windows and Linux) to open a file in the active worktree by name, its changed files listed first; Enter opens the file viewer and `Cmd+Enter` (`Ctrl+Enter`) the external editor, and Open file by name (`nav.quickOpenFile`, unbound) opens the switcher already scoped to files (#17762)
- CSV and TSV files open as a read-only table in Rendered mode (sticky header, row numbers, resizable columns, delimiter detected, up to 2 MiB paged 50,000 rows at a time); Rendered Markdown follows same-document links and footnotes, renders GitHub alerts (`> [!NOTE]`, `[!WARNING]`…) as titled boxes, in Decisions questions too, and shows YAML or TOML front matter as a metadata block; and Source mode opens Markdown links on a plain click, refusing schemes other than http(s) and mailto, with `.mdx` highlighted (#17879, #17387, #17824, #17526, #18129, #17858)
- A running worktree setup shows which command is running ("Command 2 of 3 · 42s") with its live output, secrets scrubbed, kept under Details › Setup output afterwards; resource environments saved under Project settings › Worktree setup now run their commands (New worktree offered them, but provision, teardown, pause, resume and connect never ran), New worktree's Open on its machine provisions the box, adds it as a host and switches to the branch there, even across a restart while setup finishes, and Idle pause… in the environment menu lets a machine pause itself once its host goes idle (#17167, #17378, #17750, #17415, #17964)
- In the diff panel `n` and `p` step through hunks again in every layout, running on into the next or previous file, the review keys (`n`, `p`, `]`, `[`, `v`) are rebindable actions listed in the shortcut reference, and Ignore whitespace changes is back beside Wrap long lines in the diff panel and Compare worktrees, which also gains a swap button between Base and Compare (#17876, #17428, #16974)

**Voice**

- Settings › Voice input adds On device transcription, running NVIDIA's Nemotron 3.5 ASR on this computer so dictation works offline, needs no key and sends no audio anywhere: the 754 MB model downloads on first use with progress and Resume, is hash-checked and can be deleted, covers every language Settings offers with streamed previews, and isn't available on Intel Macs; Settings now says plainly what leaves the machine when cleanup is on (#17881)

**Canopy**

- Closing finished agents shows what exists only on their machine: Canopy's bulk Trash lists each run's unpushed commits and changed or untracked paths and leaves those runs unticked, and the global Assistant's close question appends the same facts (`72 commits on no remote`), returned as `worktree` on the close result; nothing is fetched and git state never blocks a close (#18152)

**Plugins**

- Add your own plugin catalogs in Settings › Plugins › Plugin catalogs (up to 8 `https://` URLs, kept on this machine): Browse lists Daintree's catalog first, then each added one with its curator named as the reviewer, a failing catalog is named without hiding the others, updates always come from the catalog a plugin was installed from, and install links can name an added catalog with `&source=<catalog url>` but never add one (#17880)
- Installed (not project) plugins can contribute cloud providers, not on Windows yet (`contributes.cloudProviders`, bound with `host.registerCloudProvider`, listed as `{pluginId}.{id}`): connecting the first account asks your consent naming what the plugin receives and can create on your bill, an update that changes the declaration pauses its accounts until allowed again, and when the plugin is off or uninstalled its accounts and machines stay listed with Open {provider} console, uninstall asking Keep or Remove cloud accounts (#17765, #17825, #17822, #17381)
- Plugin APIs for Assistant hand-offs: context menu items can target Assistant sessions with `location: "assistant"` and any item can stay visible but disabled with an `availability` reason; `help.newSessionWithAgent` takes a hand-off `prompt` and `help.replaceGlobalAssistant` moves the coordinating global Assistant to another agent after a confirm; `terminal.sessionFile.get` answers for Assistant sessions; `host.notify({ audience: "assistant" })` reaches an Assistant that arms `pluginNotifications`; and the global Assistant can call `assistantReach: "confirm-only"` actions through the confirm dialog with `context.origin` `"global-assistant"`; `host.agents.list()` panes carry the `band` Pilot places them in, a `canopy` note when Canopy's reading put them there and `launchedByThisPlugin`, `host.terminals.readScreen` returns `inputLine` so a plugin can tell Claude Code's grey suggestion from typed text, and file decoration providers can be limited to one forge with `forgeProvider` (#18145, #18147, #18146, #18144, #18156, #18155, #17897, #16876, #17110, #17143)

**Projects and settings**

- Sleep can wait for agents to reach a pause point: the Sleep confirmation offers Sleep now or Sleep when agents are idle, the new Sleep all projects does the same for every open project, and the wait lists each agent's state live, sleeping nothing until every project has read idle or waiting for 5 s, holding on approvals, questions and errors, and optionally sending each working agent a previewed pause note (#17884)
- Every notification sound picker gains Choose file… for your own sound (up to 3 seconds and 8 MB) and a Volume slider under Play sound in Settings › Notifications, applied to notifications and Preview alike; each JetBrains IDE (WebStorm, IntelliJ IDEA, PhpStorm, PyCharm, GoLand, Rider, CLion, DataGrip, RubyMine) is its own choice under Settings › Integrations › External editor, an existing "Any JetBrains IDE" choice opening the first found as before, and Set up repository, Clone repository and Create project folder offer New group… beside the Group field (#17753, #17738, #18134)
- The Daintree Tour is rewritten around running agents across many machines: 15 narrated chapters with new Hosts, Canopy and Decisions scenes and a new voice (Windows skips Hosts), and the player's scrubbing, chapter markers and button tooltips behave; a tour position saved by an earlier version restarts at Welcome (#17737, #17010, #17403)

**Dev preview**

- Element Picker works in Browser panels on any local address (loopback, `*.localhost`, `*.local`, `*.test`, `*.internal`, RFC 1918), keeping the panel's cookies and login and mapping source to the worktree whose server owns the port, and dev preview Back and Forward step through the page's own history with history menus instead of reloading, so a single-page app keeps its state (#17758, #16975)

### Bug Fixes

**Decisions**

- An answer is never typed into the wrong agent: Choose destination refuses when the chosen pane's agent was replaced after the list was read ("That terminal is running another agent now, so q-7's answer wasn't sent"), keeps its list current when reopened and states the real wait in its confirm, a pane whose agent detection switched to another kind sends the answer to resume or Needs attention instead, an answer that met an agent's own dialog is retried rather than left Delivery uncertain, and a photo over about 1 MiB attached to a phone answer downloads instead of failing (#18103, #18076, #17696, #17731, #18120, #18158, #17172)
- An agent that asked and ended its turn reads as Needs you with "Question open in Decisions" in Pilot, Canopy and the sidebar filters instead of finished; a pane's Decisions chip agrees with the inbox (a question past its deadline leaves the count, `q-42 wants a reply` instead of the chip vanishing, "2 questions" instead of a bare digit); a question that expired, was withdrawn or never reached the relay no longer sits under Needs attention; and question titles drop Markdown syntax and skip bare headings such as Context (#18086, #18078, #18106, #18081, #18072, #18090, #18084)
- Rotate keys confirms first and warns that earlier recovery kits won't hold the new key, the kit row then reads Recovery kit may be out of date, and Disconnect relay, Remove keys and Delete local data ask you to type the relay's address while no current kit holds every key, so a kit verified before this version reads as not current until verified again (#18097, #18091)
- Settings › Decisions leads with Agents, Questions, Policy and Decision model once set up, no longer reruns a relay check and pushes the page down each time it opens, no longer reads as finished while no agent is switched on, and Settings search finds Encryption, Recovery kit, Export and the Agents section; its consent dialogs, export passphrase and relay fields keep focus and Enter working (#18105, #18075, #18094, #18069, #18100, #16979)

**Terminals and agents**

- Lines Daintree types for you (a Decisions answer or notice, a held composer message, an Assistant send, `/restart`) wait until a just-started or resumed agent has drawn its input row, where a resumed Claude's trust prompt could take the Enter as accepting trust, and read the screen just before Enter, holding it as a draft if a choice dialog or slash-command list appeared (#18017, #18019, #17991)
- A composer send is held only while the agent shows a choice dialog, so Antigravity and other CLIs get mid-turn messages typed at once; `@notes` sent in a held message clear once it's typed in instead of going out again; image and file chips survive maximize, dock, tab and worktree switches instead of turning into raw paths and losing attachments; Expanded Editor completions open inside it instead of behind the backdrop; autocomplete skips unavailable rows; prompt history in the Assistants and Canopy replies records their own composer's history; and a prompt sent from hybrid input no longer comes back as a draft after moving between hosts (#16874, #17301, #16956, #16985, #16935, #16957, #18162)
- `Cmd+F` (`Ctrl+F` on Windows and Linux) opens the focused pane's own search, switching tabs in a grid tab group no longer carries search, banners or overlays into the next tab (since 0.51.0), Find no longer redraws an old query's highlights or says No matches for a search that failed to load, `@terminal` joins soft-wrapped lines so a long path reaches the agent whole, `[image #N]` links land right after wide characters, and the context menu keeps Watch and When done on agent panes whose agent isn't detected (#16953, #16954, #17642, #17660, #17618, #17674, #16905, #16903)
- Fleet broadcasts: Retry failed fills recipe variables such as `{{branch_name}}` per agent instead of sending them literally, a slow send no longer erases per-recipient edits for the next broadcast, `@diff` reads each worktree once instead of rate-limiting some agents into "[Error fetching diff: …]", a broadcast that reached no one says "Broadcast not sent" instead of playing the delivery sound, remote composers keep pasted indentation and survive an IME's Enter, one local agent beside remote ones enters fleet mode, and Repeat last action no longer replays a fleet reject or interrupt on whatever is armed later (#17647, #17542, #17601, #17612, #17638, #17551, #17544, #17379, #16983, #17672, #17305, #17640)
- Agents parked to wait on another terminal are released as gate closed when that terminal is killed instead of staying parked for 14 days, parking or snoozing clears an agent's waiting banner and escalation, and idle reminders and background auto-close count only time the machine was awake, so a project used just before the lid closed no longer reads as hours idle on waking (#17424, #17401, #17382)
- A Codex conversation moved to another worktree no longer comes back as two panes after a restart (resuming a session that already has a pane brings it forward, also for `agentSessionHistory.resume`, `terminal.reopenLast` and `agent.resumeOwned`), Keep this conversation when switching a Claude Code pane's account reopens the conversation instead of ending on the refusal banner, and Resume Sessions says "Couldn't load closed sessions" with Retry instead of "No closed sessions yet" (#18012, #17154, #17671)

**Review Hub and forge**

- Review Hub's approvals act only on what they showed: Commit & push commits only the staged contents its confirm listed (an agent restaging a file meanwhile had its new contents pushed under your approval), Pull and rebase, Rebase onto base and Merge base in refuse a branch or base that moved after the preview and show blockers inline with Retry, Abort and Continue refuse an operation replaced while the confirm was open, and pushes to `main` or `master` always ask (#17703, #17308, #17371, #17632, #17689, #16959)
- Conflicts are no longer marked resolved with markers in them (opening Review Hub mid-conflict could auto-stage the markers), a `=======` separator or a Markdown heading underlined with `=` is no longer refused as a conflict, the deleted side of a modify/delete conflict can be taken, an interrupted `git am` reads as Patch apply with working Continue and Abort, unstaging a rename unstages both halves, a branch's first commit can be pushed, and a repository with no commits shows staged counts and answers `@diff:head` (#17627, #17683, #17648, #17707, #17722, #17700, #17720, #17639, #17705, #17681, #17710)
- Review Hub keeps a file's Viewed mark through staging and shares it with the diff panel, a background refresh no longer pulls the open diff back, vs <base> refreshes after a commit, rebase or base move and opens added and deleted files as such, an older failed read no longer replaces a good refresh, and its keyboard keeps Space, Escape and focus where you'd expect (#16976, #16981, #17421, #17653, #17635, #17659, #17675, #16967, #17646, #17396)
- The toolbar's Issues pill follows a Linear or Jira binding's own credentials instead of asking for a GitHub token, an issue linked in another tracker no longer marks GitHub issue #42 as having a worktree, GitLab merge requests load their checks (external CI included) instead of "Couldn't load checks", and Linear's Undo after Assign to me hands the issue back to its assignee (#17000, #16986, #17427, #17613, #17839)

**Worktrees and files**

- Diff notes survive a refresh, a new revision and switching layouts or files, with line and file composers no longer sharing one box; the diff stepper follows the list's grouping and filter; Compare worktrees counts a rename as a move and treats a detached checkout as detached; and `.mts` and `.cts` files are highlighted as TypeScript (#16961, #17298, #17008, #17662, #17643, #17657)
- New worktree no longer overwrites a path you typed with its suggestion, bulk remove closes each worktree's terminals first (a shell no longer blocks removal on Windows) and relaunches them if the delete fails, force-deleting keeps the full 120 s teardown so Docker services aren't left running, Tear down resource asks first listing its commands, and bulk creation from PRs resolves each head branch on whichever remote has it (#16962, #16972, #17368, #16964, #17394)
- A worktree's custom title is searchable in the Quick Switcher, a project back from the background no longer shows worktrees deleted meanwhile, dragging a panel onto a worktree card with sessions expanded moves it there, and the sidebar's filter, search and resize handle stop fighting the keyboard (#17727, #17127, #16996, #16997, #17019, #17005, #16991)
- The file panel's Source view scrolls in its viewer again with Open in default app and Open in browser, the code view keeps focus so Find and Go to line (`Cmd+L`, `Ctrl+L` on Windows and Linux) work, Show in File Browser no longer drops an unsaved Markdown draft without asking, the File Browser keyboard cursor moves to a surviving row after a delete or collapse, and the Markdown editor keeps Save pinned on long documents (#17003, #17011, #17386, #17307, #16998, #16993, #17994)
- Recipes: creating one works in a folder without git, duplicating a team recipe files the copy in the project, Retry is withdrawn once the recipe changes instead of launching whatever step now sits there, Filter recipes lists every match past 50, and a failed duplicate, pin or export shows an error with Retry; Quick Run pins no longer revert other project settings saved meanwhile (#17012, #17395, #17603, #17606, #17680, #17692, #17614, #17309, #17596)

**Remote Hosts**

- Re-pointing a host at another SSH target or removing it clears its port forwards, previews, cached projects and armed agents instead of carrying them to the new machine, a WSL host whose distribution is gone says "WSL couldn't find Ubuntu-24.04" instead of blaming ssh, the version-mismatch banner offers Retry, a worktree create, clone or push whose reply was lost in a long disconnect is followed to its result, and a project opened or cloned on another host keeps its name, emoji and colour; a terminal opened from a remote window with no project is no longer refused because another screen drives the host's current project, cancelling a relayed `host.call` stops it on the host, the host folder picker lists home straight away instead of waiting on a stalled mount and keeps Escape and Backspace in the path field, and cancelling a file upload stops hashing it (#17313, #17311, #17718, #17713, #17704, #17095, #17650, #17949, #17992, #17687, #17838, #16978, #17830, #17828, #17833)

**Plugins**

- Queued plugin approval prompts open focused on Reject or Cancel, so a second Enter can't approve another plugin's request, a local plugin's first-use consent opens in a window showing its project rather than a Remote Host's, turning off "Run in this project" asks before discarding unsaved panel work, and the Plugin Manager returns focus and keeps Escape for dialogs over it; a plugin whose worker crashed three times starts again on its next use instead of staying dead until a restart, a plugin MCP server that hangs its handshake is stopped, background update checks keep a known update when another check fails and after a pass where every check failed retry in 30 minutes, doubling up to 6 hours, and hiding a quick switcher provider hands its keyword to the next plugin (#17006, #17306, #17300, #16973, #17404, #17408, #17667, #17697, #17631)

**Dev preview**

- Find in Browser and Dev Preview panes keeps its query and stops announcing stale counts, Copy URL and Element Picker's Copy path work while the page has focus, Escape steps out of the Element Picker, a Browser panel unloaded under memory pressure reopens on the page it was on, the Not responding banner offers Reload first, the Clear cache and Reinstall dependencies confirms stop their size scans when closed, and the console no longer keeps up to 500 logged objects alive in the page (#17161, #16955, #17734, #16968, #17004, #17365, #17383, #17388, #17017, #17537, #17865, #17861, #17832)

**Notifications**

- Notifications read, archived or snoozed in one project view stay that way in the others and idle or auto-close notices file once instead of once per open view, a snooze ending relights the bell, Notification Center actions close it and go to the panel's worktree, Silence appears only where it does something, and on macOS a Focus already on at launch is recognised instead of sounds playing until the next Focus change (#17310, #17684, #17677, #16995, #17015, #17393, #17540, #17708, #17543)

**Projects and settings**

- Idle projects with many worktrees and submodules sleep again (the safety check refused every sleep) and a paused rebase in a submodule is caught, project switcher confirmations always appear, moving or renaming an open project keeps its active worktree, Locate moved project on a backgrounded project moves it instead of bringing it back closed, switching a window to a scratch workspace stops the project's polling, and a project's custom icon returns after a failed read; Project Pulse shows ahead/behind and changed files for feature worktrees, counts commits right across day boundaries, clock changes and unrelated histories, and says "Unable to load activity data" with Retry instead of caching zero commits (also for `git.getProjectPulse`) (#17843, #16970, #17406, #17374, #17385, #17678, #17645, #17536, #17571, #17723, #17604, #17654, #17719, #17589, #17009, #17712)
- The `daintree` command works with `CDPATH` exported, no longer launches its own wrapper on Linux, and refuses more than one folder with exit 2 instead of opening the first, so quote paths with spaces; Linux hosts refuse project folder names over 255 bytes up front instead of failing with `ENAMETOOLONG` (#17605, #17617, #17633, #17679)
- Settings no longer drops a pending agent environment variable edit or lands an older Image viewer command on close, Privacy & data choices no longer settle out of order, voice and Code forge search results land on their setting, a CPU profile survives closing Settings, the shortcut recorder no longer records bare Tab or a quick Enter as a chord step, a project's own theme survives opening the theme palette, Help › Getting Started reopens with finished steps ticked, and Open in Editor never launches Neovim invisibly (it explains the Custom setup) and opens a GUI editor named by `VISUAL` or `EDITOR` at the line and column (#16958, #17616, #17615, #16982, #17695, #16960, #16969, #16989, #17626, #17367, #17425, #16963, #17699, #17630)
- Schedules no longer stop for the session when the project list fails to load at startup (missed runs catch up or skip per `missedRuns`), a stalled schedule store no longer delays other projects' schedules, and the Schedules tab stops flashing deleted rows or another project's presets (#17831, #17847, #17002, #17392, #17721)

**Assistant and MCP Server**

- An Assistant keeps ownership of what its conversation launched after a resume and of its panes across a restart, where `terminal.closeOwned`, `worktree.deleteOwned` and the owned restarts refused them, and Settings › Daintree Assistant marks agents whose CLI isn't installed; rotating the MCP API key ends every live `/sse` and `/mcp` stream opened with the old key at once instead of leaving them receiving pushes for up to 30 minutes, oversized MCP resources stay valid JSON with a `truncated` field, audit logs set above 500 records keep them all across a restart instead of the first 500, and browser panels opened by MCP clients keep their requested focus policy, id and name (#17972, #17975, #17020, #17299, #17636, #17688, #17634, #17373, #17007)

**Canopy**

- Canopy's screen search and Mark all read name the hosts they couldn't reach instead of reporting no matches or claiming every agent was marked, the branch above the selected agent no longer reverts to an older one or the folder name, its dialogs keep the keyboard, `Z` no longer undoes an earlier change on another run, and Pilot's `Alt+Enter` wakes a snoozed agent (#17666, #17663, #17649, #17844, #17001, #17835, #17664, #17669, #16999, #17668)

**Memory and stability**

- Memory-leak warnings fire again with more than one terminal host running, growth reads in real MB/hr instead of up to six times too fast, an auto-restart reports Auto-restarted only once the replacement started and is cancelled when you turn auto-restart off, and the leak toast's Settings button opens Settings (#17369, #17706, #17685, #17682, #17658, #16988)
- A confirmation or plugin prompt that fails to render declines its request instead of blocking every later confirmation for the session, the crash screen's View logs opens the log during early startup crashes and in Canopy, saving diagnostics confirms or shows its error, safe mode keeps a panel's Restoring on next launch status, and pending UI-state saves flush when a window closes (#17312, #16994, #17655, #16971, #17366, #17129, #17014, #17402, #17716, #17637, #17714, #17597)

**Voice**

- Heard as phrases in a project's dictation vocabulary now apply (they were saved and shown but never used), and saying a file name that exists in two folders keeps your words instead of picking the first, with "user profile in lib" choosing that folder's (#17384, #17656)

**Interface**

- Keyboard focus no longer drops behind dialogs or onto nothing after closing nested dialogs, palettes, toolbar menus, dock pills or the Assistant panel, Escape on a tooltip closes only the tooltip, palettes share one Escape, Tab and PageUp/PageDown contract, `/` in an empty Action Palette opens the project switcher reliably, and Action Palette rows show a plain subtitle instead of the MCP tool's agent guidance (#18126, #17370, #17417, #16977, #17018, #17380, #16992, #16987, #17364, #17013, #16966, #17375, #16990, #17412)

**Windows**

- Switch host… has its `Ctrl+Alt+U` default, Store builds announce nightly updates and drop an old channel's offer, staging a large Review Hub selection no longer hits the command-line limit, file search takes backslash paths, and in a WSL window Show in Explorer opens the worktree (#17391, #17608, #17652, #17621, #17691, #17651, #16965)

### Performance

**Terminals and agents**

- Terminals cost less CPU: a quiet agent's identity check backs off from 300 polls a minute to 30, idle terminals drop per-terminal timers and unused frame snapshots, output is stripped and encoded once per chunk, opening a project reads its terminals in one request instead of one per terminal (65 round trips for 64), and closing or sleeping a project reads the process table once instead of twice per terminal (#17140, #17145, #17155, #17864, #17874, #17868, #17150)
- Streaming agents wake far less of the UI: the dock, status pills, sidebar cards and panel grid no longer re-render on every output frame, typing in a composer no longer recomputes the input bar or rescans the draft per key, trashed and off-screen terminals stop rendering at the visible rate, and drag-resizing no longer re-measures every panel each frame (#17119, #17149, #17726, #17717, #17104, #17130, #17142, #17134, #17159, #17105, #17153)
- Codex's model catalog is cached on disk per version instead of re-running `codex debug models` on every refresh, a Codex pane's context reading lists processes once a turn instead of six times, and relaunching the Daintree Assistant no longer rewrites its instructions, MCP config and skills when nothing changed (#17116, #17137, #17124)

**Memory and stability**

- Less on the startup path: the compile cache is enabled before boot code loads, about 37 KB gzip of menu and tooltip code and dozens of dialogs and pickers load on first use, the Canopy and plugin surface windows no longer load the whole project shell, and with Voice input or Host mode off their services no longer load at launch (#17133, #17152, #17135, #17123, #17126, #17139, #17165, #17170, #17175, #17157, #17171, #17173)
- Switching back to a project view frozen to save power no longer replays a backlog of fleet, stats and resize updates or rescans its plugins before it paints, a minimized Canopy window drops its reader to background pace, pull request polling stops while every window is hidden, the screen is locked or the machine sleeps, and an idle third-party plugin worker (30 to 60 MB) retires 30 minutes after its last use (#17144, #17120, #17132, #17156, #17168)
- Terminal snapshots, restores and session history no longer do blocking disk work on the main loop or terminal host, the periodic database backup moves off the main process, Decisions no longer decodes the whole question history on pane activity or relay reconnects (15.6 ms to about 50 µs at 10,000 questions), and settings, audit log and log buffer writes stop rewriting what didn't change (#17146, #17112, #17863, #17869, #17870, #17121, #17728, #17846, #17849)

**Worktrees and files**

- Review Hub opens on one staging read, reads conflicted files one at a time so hundreds of conflicts no longer stall other file reads, and pages large diffs with one freshness check; Compare worktrees shows a patch before the whole-file read and renders only visible rows past 80 files; linked worktrees share one base-branch probe; and GitLab merge request and CI polling is batched into one query per 20 MRs (#17122, #17834, #17741, #17164, #17736, #17748, #17151, #17163)
- Find in Rendered Markdown keeps its index while open (about 70x less work per edit on a long file), large rendered Markdown diffs mount in slices per frame, typing in the Markdown editor no longer re-encodes the document per key, palettes re-render only themselves while you type, Project Pulse range switches read only the new window, and the host file picker draws only visible rows of a 2,000-entry folder (#17735, #17854, #17103, #17148, #17147, #17745, #17871, #17840, #17842, #17866)

## [0.51.0] - 2026-11-13

Plugins get a reviewed install path: Install from URL previews exactly what a plugin asks for before anything lands on disk, install links can pin a release by catalog id or SHA-256, and the Plugin Manager can browse a reviewed community catalog. The Daintree Assistant runs on Antigravity beside Claude Code and Codex, every Assistant tab comes back after an update restart, a held composer message gets Send now and Resend last message, pane title bars drop their pills for plain text, and a terminal host or plugin worker hitting its memory cap restarts on its own instead of crashing the app.

### Features

**Plugins**

- Install from URL (and a `daintree://plugin/install?url=` link) shows what the plugin asks for before anything is installed: it downloads the archive, shows the same review a double-clicked `.dntr` gets (identity, authors, capabilities riskiest first, recipes, project templates, the installed version it would replace, the full-privilege warning) and deletes the download, Cancel leaves nothing on disk, and Install accepts only the bytes you reviewed (#16830)
- Install links can name a catalog release (`daintree://plugin/install?id=<publisher.name>[&version=<semver>]`, resolved against a freshly fetched catalog and checked again at confirm) or pin a URL to its digest (`?url=<https url>&sha256=<hex>`), and `daintree-plugin install <path-or-url> --sha256 <hex>` refuses any archive with another digest before extracting it; a link that is malformed, unlisted, stale or mismatched is refused with its own message and never falls back to an unpinned install (#16853, #16772)
- The Plugin Manager's Browse toggle lists the community plugin catalog, a reviewed list pinning each release to its GitHub asset and SHA-256: each listing shows its newest release, repository and capabilities with the install preview's risk marks, says it was reviewed for source and bytes rather than safety, marks plugins you already have as Installed, and Install previews that exact release and installs only those bytes; Check for updates on a catalog-installed plugin offers only a newer reviewed release, warns when it comes from a different repository and says when a release has been delisted. The catalog is fetched when Browse opens and starts empty; listings appear as they're reviewed, with no app update, and `plugins/README.md` explains how to propose one (#16860, #16861, #16828)
- Installed plugins can run actions in a Remote Host's projects: with the new `host:dispatch` capability and the Plugin Manager's Allow host targeting switch (off by default), `host.remoteHosts.list()` lists the hosts this machine drives and their projects and `host.dispatch(actionId, args, { hostId, projectId })` runs an action there, limited to the actions a host's own plugins may run, never confirm-gated ones, and logged in the host's plugin audit log; the host must have Accept remote control on, and project plugins can't use it (#16798)
- Plugin action handlers receive a second `context` argument saying who dispatched the call, whether it came from the Assistant (`origin: "assistant"`) and whether a person answered Daintree's confirm dialog for it (`approval: "person"`), and a `danger: "confirm"` command can declare `assistantReach: "confirm-only"` to be offered to the project Daintree Assistant's tools at Core and Full (#16773)
- A plugin's settings with more than 15 fields get a Filter settings box, in the Plugin Manager and in Project settings › Plugins, matching label, description and key and keeping unsaved values through a change of filter; the Settings dialog's search also finds a plugin setting by its key (#16846)

**Assistant**

- The Daintree Assistant runs on Antigravity CLI (`agy` 1.5.5 or later) beside Claude Code and Codex: pick it in the Assistant panel or Settings › Daintree Assistant once `agy` is installed, with the Assistant folder's skills and reference files, schedules and global-Assistant starts; Daintree trusts the session folder through a per-session settings file and leaves `~/.gemini/` untouched, and an Antigravity Assistant has no plugin tools and doesn't load `mcp.json` servers (#16857, #16863)
- Restarting to install an update brings back every Daintree Assistant tab that was running, each in its own conversation, where before only the first came back and the rest waited under Resume a past session…; nothing resumes after a crash or an ordinary quit (#16755)
- Settings › Daintree Assistant › Daintree confirmations gains Ask, except for…, a checklist of the calls your Assistant may make without a dialog (Delete a worktree it created, Retire a worktree it created, Change a host's settings) beside the ones that always ask, greyed with why; a `host.settings` change nobody answered now returns `confirmation_timeout` instead of reading as a decline (#16754)
- The global Assistant can reopen a stopped Assistant tab's conversation with `assistant.resume { slot }`, `assistant.list` reports stopped tabs under `keptSlots` instead of counting them as free, and `assistant.start` skips kept slots instead of starting over one and losing its conversation, refusing one named outright with a pointer to `assistant.resume` (#16771)

**Terminals and agents**

- A composer message held for a busy agent gets Send now beside Edit and Withdraw, typing it in at once with its images whatever state the pane seems to be in, warning first when the pane was last seen at a question or approval, and keeping the text on the row with the reason if it can't go (#16748, #16823)
- Resend last message, in the command palette and the pane menu's Session submenu, sends the pane's last composer or fleet message again exactly as it went, images included, without touching the draft, for a message that was withdrawn, dropped or swallowed; it follows the pane's hold rules and says why when it's unavailable (#16749)
- Pane title bars read context, cost, tokens, CPU and memory as plain text joined by dots instead of a row of outlined pills, drop whole items as a pane narrows instead of clipping mid-number, show the branch as its worktree-colour dot and last segment, and no longer reserve an empty status box before the controls; an exit reads `exit 1`, input lock shows a Locked chip, double-clicking a tab no longer maximizes the pane, and grid tabs drop the "Launched with dangerous permissions" shield (#16871, #16833, #16864)
- Antigravity has a model list read from the installed `agy models` (cached for a day, kept when offline or signed out), so `agent.listModels` returns Antigravity's models, and a pane launched with a model from a preset or `agent.launch` names it in its title, Codex included (`Codex (<model>)` instead of bare Codex), updating when you switch presets (#16848, #16843)

**Canopy**

- Canopy's Assistants section folds like Archived and Trash, remembering the choice; a folded section still lists assistants waiting on you, and a search opens it while active (#16762)

### Bug Fixes

**Memory and stability**

- The terminal host, a plugin's worker or the main-process watchdog running out of its memory cap no longer crashes all of Daintree into crash recovery: the child restarts on its own, as it does after any other crash (#16818)
- Decisions no longer stops for the rest of the session when the app database is briefly busy, which left every pane launched afterwards without `ask_human` until Decisions was switched off and on: it waits out the lock and otherwise reconnects by itself after 5 s, 30 s and 2 min, and the "Decisions connection lost" warning says it will try again (#16865)
- On macOS, the window no longer freezes for up to 2 s when Daintree force-stops a plugin worker that won't exit or a terminal host it can no longer reach (#16826)

**Plugins**

- Installing a plugin from a URL that redirects, which includes every GitHub Release asset, no longer fails with "Couldn't download the plugin from that URL."; the fix covers Check for updates, install links and `daintree-plugin install <url>`, and each redirect hop is still refused if it leads to http, a private address or a URL with credentials (#16859)

**Assistant and MCP Server**

- The global Assistant can bring agents back after a restart on the default Core tool set: `agentSessionHistory.list` and `agent.resumeOwned` move from Full to Core, the list works in projects another machine is driving, and asking for a tool the session's tier withholds answers `TIER_NOT_PERMITTED` naming the tier that has it instead of `NOT_FOUND` (#16766)
- An Assistant whose connection to Daintree's MCP server arrives without its full session binding is refused at connect instead of running on another kind of session's tools (after the 0.50.0 update restart the global Assistant could run a whole session without its `host.*` tools), and `mcp.surface` reports a `role` (`global-assistant`, `project-assistant`, `agent-pane`, `external-client`, `relay`) so a wrong surface shows at once (#16862)
- Open in Assistant in the Canopy window opens the assistant where it runs, bringing its project window forward or opening one (a Remote Host's in that host's window), instead of always failing with "Open this assistant from its project's Assistant panel." (#16761)

**Terminals and agents**

- Edit on a held or dropped composer message puts its images back as chips instead of only its text, and Withdraw and Dismiss hand the keyboard back to the pane; hiding a pane's scratchpad while typing in it, or pressing Escape there, saves the notes and returns the keyboard to the pane instead of losing focus (#16823, #16831)
- In Canopy, `Cmd+Up`/`Cmd+Down` (`Alt+Up`/`Alt+Down` on Windows and Linux) inside an open overlay such as the reply's Expanded Editor no longer switches agents and closes the editor mid-edit (#16817)
- Images pasted into an agent's composer are labelled `Image 14:05` instead of `Screenshot 14:05`, whatever app they came from (#16744)

**Worktrees and files**

- Retry on a failed worktree delete reopens the delete dialog with a fresh preview when the tree may have changed, instead of force-deleting work a relaunched agent wrote since or repeating a delete refused for uncommitted files (#16832)
- Retry failed in the bulk worktree dialog relaunches only the recipe terminals that failed or crashed, moving dead ones to the Trash, instead of rerunning the whole recipe beside the terminals still running, and the plan's counts and retry branch names no longer shift as worktrees appear mid-run (#16834)
- Compare worktrees clears the old file list and diff and says what to do next when a compared worktree is removed, detaches its HEAD or checks out the other side's branch, instead of freezing the last comparison on screen, and opening it from a detached worktree picks a worktree on a branch as the base instead of a blank canvas (#16820)
- A collapsed worktree card's session count updates when an agent changes state even while another terminal in that worktree keeps streaming; moving to another file in the file panel's Edit mode no longer carries over the previous file's compare view, reload-from-disk confirm or Save As path; and Project Settings › Recipes loads the new project's recipes when you switch projects with the tab open (#16838, #16835, #16819)

**Review Hub and forge**

- Review Hub's Commit & push, and Retry from its push error, push only the commit it just made, so an agent commit landing in between (or while the confirm is open) is stopped as a stale review instead of riding along, with Review push on that banner to look again (#16821)
- Moving a review pane to another worktree clears the selections, diffs, conflict confirms and open push confirm from the old one, which could act on the new worktree's files of the same name or commit the old worktree's message there (#16827)
- The toolbar's issue and pull request badges follow the list you just opened, where they could keep reading 1 after the last open issue or PR closed, and closing the only open PR no longer makes a phantom open issue appear; compacted counts no longer grow a `+` or float away from their icons, a count that just rose gets a round dot, screen readers hear the exact figure, and hover shows on the light themes where it was invisible (#16868, #16756)

**Dev preview**

- The Portal dock's right-click menu opens above the page instead of underneath it, closing the Portal or hiding the dev servers dashboard puts focus back on your pane or the toolbar toggle, and dismissing the Browser panel's Back or Forward history menu by clicking elsewhere leaves focus where you clicked (#16842, #16837)

**macOS and Windows**

- On macOS, windows restored in native full screen (the Canopy window too) show their traffic lights again when you hover the top edge, where since 0.50.0 the menu bar appeared but the title bar never slid down until full screen was toggled off and on (#16768)
- Toolbar group dividers show again under Windows High Contrast, where they were drawn in the background colour (#16760)

### Performance

- Canopy's reader process and its model (about 160 MB) shut down after 5 minutes with nothing to read, when the computer sleeps or under memory pressure, and reload on the next screen in under a second (#16849)
- Terminals no longer stall while an exited shell, dev server or agent with its session kept has its final screen (up to 5 MB) written to disk, and terminal info queries (Codex context checks, context injection's poll) no longer run a `ps` per call on macOS or read `/proc` on Linux (#16839, #16825)
- An agent working in a background tab of a grid tab group no longer re-renders the shown pane and its tab strip on every status update, which happened at frame rate while it worked (#16847)
- On macOS the startup Do Not Disturb check no longer delays the first window, crash-recovery backups and the running heartbeat no longer read and write workspace files on the app's main thread, and cached project views frozen to save power are no longer woken every 30 seconds for a memory sample, work that used to pile into the first paint when you switched back (#16836, #16829, #16824)
- Plugin view hosting, the Fleet ribbon's Save fleet and Saved fleets dialogs and the Open on… host submenu load only when first used, so vanilla Daintree never loads the plugin view code (about 19 KB gzip off the first render) and closed fleet dialogs no longer recount saved fleets on every agent status update (#16854, #16844, #16841)

## [0.50.0] - 2026-11-10

Canopy moves into a window of its own beside your project windows and is on by default, its 21 MB reader model now shipped inside Daintree. Schedules can start each run in a fresh worktree, Claude Code and Codex panes show the context they carry, a composer send waits for a busy agent's prompt, Jira Cloud joins the issues providers, new worktrees can copy-on-write clone `node_modules` from the main checkout (40k files in 0.8 s), cloning runs in the background, and every agent with an inline mode launches inline.

### Breaking Changes

- Canopy is on by default and its reader model (about 21 MB) ships inside Daintree instead of downloading on first use, so after updating Canopy reads agent terminals even if you had turned reading off (only a hidden Canopy stays hidden): turn it off again under Settings › Canopy › Read agent terminals, or switch off Show Canopy to hide it as well; model copies earlier versions downloaded are deleted 30 seconds after launch (#16518)
- Canopy no longer opens as a dialog inside a project window: once it's on, its toolbar button, `Cmd+E` (`Ctrl+Shift+O` on Windows and Linux), double-Shift and the command palette open the Canopy window or bring it forward, and the dialog's "This project" scope is gone, so the inbox always lists every project and Mark all read (`canopy.markAllRead`) marks every project's agents; search for a project's name to narrow the list. With Canopy off, its toolbar button, `Cmd+E` and the command palette open the offer to turn it on, replacing the inbox callout and the status bar's "Turn on reading" link (#16353, #16585, #16589)
- The "Use alt-screen mode" setting is gone, with the per-agent and per-preset Alt-screen mode control and its row in a host's work settings: Codex, Grok and OpenCode always launch inline (Daintree's scrollback, search and clean resize), a saved Grok `--fullscreen` is rewritten to the inline flag on restart, restore and resume, and Claude Code stays on the main screen at every launch whatever its `tui` setting or `CLAUDE_CODE_NO_FLICKER` say (nothing under `~/.claude/` is touched; an in-session `/tui fullscreen` lasts until the pane's next launch). `agent.createPreset` and `agent.updatePreset` no longer accept `inlineMode`, so drop it from MCP calls (#16547, #16501)
- With Settings › CLI agents › Skip permission prompts on, Antigravity, Gemini (`--yolo`), Grok, Cursor, Open Interpreter, Amp, Aider, Qwen Code, Kimi, Crush and Kiro now launch with their bypass flags as well, where they launched without them while their Skip permissions row read Default (Off), "Inherited from global setting". To keep one of them asking, set Skip permissions to Off on its page in Settings › CLI agents; an agent with no bypass flag now says "The global setting doesn't apply to this agent" (#16483)
- The `terminal.info.get` action no longer returns `outputBufferSize`, and Terminal Info no longer shows an Output buffer row: the number counted characters up to a 2,000 cap, so it read the same for any agent that had printed more than a screenful. Plugins that dispatch the action should drop any read of the field; nothing replaces it (#16426, #16463)
- Plugin manifests can no longer claim `notes` as a `contributes.contextProviders` prefix, now the composer's own `@notes`, and a plugin provider claiming `issue` is refused while Daintree's own Issues provider is on in that project (switching it off under Project settings › Plugins › Context providers hands the prefix back): give such a provider another prefix (#16558, #16545)

### Features

**Canopy**

- Canopy has a window of its own listing every project's and host's agents, so it sits beside your project windows instead of covering one: it reopens where it was on the next launch, behind the window you're in, Go to terminal brings forward the project window holding the run or opens one (a Remote Host's run opens that host's project window), its terminals leave the agent at its pane's size until you click or type in them, the dictation key replies to the selected agent, and Canopy's own key takes you back to the project window you were last in (#16348, #16351, #16358, #16530, #16548, #16576, #16582, #16596, #16604, #16619)
- Canopy's search takes a list: a comma or line break separates alternatives while spaces still require every word (`a b, c` finds runs with both a and b, or with c), so a column of pane names pasted from the Assistant finds each one, up to 50 alternatives; with a search active, Trash results… on the Inbox bar (or `Cmd+A`, `Ctrl+A` on Windows and Linux, on a list row) lists the results ticked except runs seen working or with a draft, and one confirm sends up to 50 to the Trash across hosts, with one Undo (Z) bringing them all back (#16531, #16549)
- A run listed under Needs you because its Decisions answer couldn't be delivered carries a warning band in its pane saying Daintree won't type the answer in on its own and replying there won't handle it, with Review answers to open Answers needing attention on that answer; Review answers… also heads the row's right-click menu (#16719)
- While Canopy is on it checks Hugging Face once a launch for a newer revision of its reader model, downloads it in the background while the shipped copy keeps reading, and switches only once the download matches its published hashes and reads a screen; Settings › Canopy › Model shows the revision in use and an update's progress, and nothing is checked or downloaded with Canopy off (#16572)

**Terminals and agents**

- Claude Code and Codex pane headers show how much context the agent's latest request carried, read from the transcript or rollout the CLI already writes (`127k context`, or `192k context · 41%` for Codex when its rollout states the window), with the exact count and when it was recorded on hover; it refreshes when the agent finishes a turn, a Remote Host pane is read on the host, and the chip stays hidden whenever the reading can't be trusted (#16512, #16564)
- Sending from a pane's composer while its agent is working holds the message and types it in once the agent is back at its own prompt, for every agent that doesn't queue input itself (Claude Code and Codex still send at once): a row above the composer says what it's waiting on with Edit and Withdraw, a held send lasts up to an hour, and one dropped by typing in the terminal, a restart or the pane closing says why and keeps the text (#16561)
- `@issue:` in an agent's composer lists the open issues from the project's issues provider (GitHub, GitLab, Linear, Jira or Beads) and searches every state by number, key or text, and sending replaces the chip with the issue's title, link, state and description, plus its latest comments from GitHub and Jira; `@notes` takes every pending diff note in the agent's worktree (`@notes:src/a.ts` takes one file's), reads `3 notes · clears on send`, clears them only once the text reaches the terminal, and gives each fleet target its own worktree's notes (#16545, #16558)
- Keep your own prompt templates: a Markdown file in `~/.daintree/templates/` (frontmatter `title`, `description` and `args`, the rest is the prompt) appears in the `/` menu's Prompt templates band of every agent composer in every project, badged You, and opens its argument form or fills the draft without sending; Settings › CLI agents › General › Prompt templates has Open folder and names any file that failed to load and why (#16534)
- An agent pane running full-screen carries a notice that Daintree's scrollback and search don't apply while it does, adding how to switch back where the agent has an inline mode (`/tui default` for Claude Code); it goes when the agent returns to the main screen, and dismissing it lasts for that pane (#16543)
- Each agent's settings page gets a Detected CLI section listing every copy of its CLI found on PATH, native install paths, PyPI and npm global, with its path and version and the copy that launches marked; once more than one turns up you choose which launches for that agent, kept by the machine the agents run on, a chosen copy that's gone reads as missing instead of another copy launching quietly, and the duplicate-install toast gains View copies (#16516, #16573)
- Every Claude Code and Codex account choice shows its tightest known quota ("Weekly limit 82% used · resets Tue 14:05", old readings marked Stale) in Session › Switch account, the rate-limit chip, the toolbar agent menu, the dock launcher and Settings, Claude Code's Account quota section shows the usage messages its panes printed per login in place of "Live quota unavailable", and a preset's fallback chain takes up to 8 presets instead of 3, enough to rotate through several accounts on usage limits (#16514, #16553, #16593)
- Launch prompts keep their line breaks and tabs, so briefs, recipe steps, scheduled runs and issue text reach the agent as written instead of as one run-on line, in POSIX shells, PowerShell, fish 3.1 or later and nushell (#16520)
- Install commands Daintree won't run itself (a `sudo`, a `curl … | bash`, an `&&` chain) get a button that opens them in a new terminal in the missing-prerequisite banner, the setup wizard, the missing-CLI gate and Settings › CLI agents, typing the command at a new terminal's prompt without running it and re-checking the tool once it has run; Claude Code's install help adds the native installer and Homebrew on macOS and the PowerShell installer and WinGet on Windows beside npm, and the missing-CLI gate no longer points at an executable field agent settings don't have (#16529, #16508, #16496)

**Schedules**

- A schedule can start each run in a new worktree on a new branch from a chosen base (Worktree › New worktree for each run), so a nightly run no longer piles onto one branch or works in the checkout you're using: exactly one worktree is made per run even across crashes and quits, a failed create or a setup that fails, waits for approval or runs past 10 minutes is recorded as a refused run, and each run's history row names its branch, or says the worktree no longer exists once it's deleted; Assistant schedules don't offer it (#16515, #16555)
- An empty Schedules tab offers four starter schedules (nightly bug hunt, daily summary of changes, weekly missing-tests check, weekly dependency check) that open the editor filled in, with prompts written for an unwatched run that never push, merge or delete anything (#16505)

**Assistant**

- A project's Daintree Assistant can message the global Assistant on the same machine (`assistant.list` reports it under `global`, and a send arrives stamped with the project and machine it came from), a `terminal.sendCommandOwned` with `whenBusy: "queue"` to an Assistant that is mid-turn is held for its next prompt with a `queuedSendToken` instead of refused with `ASSISTANT_BUSY`, and the global Assistant can reopen an exited agent session as a pane it owns with `agent.resumeOwned`, so after a restart it can bring a fleet back, with `agentSessionHistory.list` saying who closed a session and which pane held it (#16524, #16621, #16347)

**Remote Hosts**

- Remote Hosts redial as soon as the network changes (rejoining Wi-Fi, a VPN or tailnet coming up) or a host's window comes to the front, instead of waiting out up to 30 s of backoff, and a link that died with the old network is noticed within 3 s rather than about 20 s; hosts that aren't answering move to a quiet Unavailable section of the host chip menu and its submenus with when they were last seen, and leave the sidebar's across-hosts list until they answer again, while refused logins and incompatible builds keep their warning (#16535, #16607)
- With Zed as your editor, Open in editor from a remote window opens an ssh host's file or folder in Zed's SSH remoting at the line and column, where it used to copy the host path; WSL hosts still copy the path (#16542)

**Worktrees and files**

- On macOS, a project in a cloud folder (Dropbox, iCloud Drive, OneDrive or Google Drive) whose `.git` is still online-only no longer sits on "Checking status…": the card reads "Waiting for files to download", a banner counts what's left ("Dropbox hasn't downloaded 479 files in .git and 206 project files yet") and points to the provider's Make available offline with Show in Finder, and git status runs on its own once `.git` is down; counting never downloads a file (#16477, #16533)
- List gitignored folders under `cloneIgnored` in `.daintree/config.json` (for example `["node_modules", ".venv"]`) and each new worktree gets a copy-on-write clone of them from the main checkout before its setup script runs, so setup refreshes dependencies instead of installing from scratch: `clonefile` on APFS (a 40k-file tree in 0.8 s), `cp --reflink=always` on Btrfs and XFS, skipped on ext4, other volumes and Windows; only folders git ignores in both trees qualify, nothing already there is overwritten, and a skip never fails setup (#16527)
- The Worktrees overview shows each worktree's size on disk (`≈ 4.2 GB`, or Unknown when a scan can't finish), measured only while the overview is open and counting nested worktrees once, and its Size heading orders the list largest first (#16551)
- `Cmd+F` (`Ctrl+F` on Windows and Linux) finds in rendered Markdown in the file browser, file panel and file viewer, highlighting every match with a count, Match case and Enter or `Cmd+G` (`Ctrl+G`) to step, without switching to Source; the file viewer and Markdown editor's find bar reports `3 of 12`, `No matches` or `Invalid regex` like the terminal's, with Daintree's own toggles in place of CodeMirror's lowercase buttons (#16712, #16726, #16731)
- Diff line notes are reachable from the keyboard: line numbers are one Tab stop per file where arrows move, Shift+arrows select a range, Enter or Space opens a note and Shift+Enter extends an open draft, and hovering a line number shows "Click to add a note" (#16510)
- The recipe editor shows and edits each step's environment variables, masking values that look like secrets; for a team recipe the names go to the repository and the values stay on this machine, where they now survive a reload (#16522)

**Review Hub and forge**

- Jira Cloud ships as a built-in issues provider (off by default; enable it in the Plugin Manager and choose it as the project's issues provider): Settings › Code forge takes the `*.atlassian.net` site URL, account email and API token and shows who it signed in as, the Jira project key is set per project, and Jira issues get the issue picker, worktrees with `ENG-12-fix-the-login` branches, the issue on the worktree card and in Review Hub, Assign to me with Undo, and readable comments; Jira Server, Data Center and custom domains aren't supported (#16521, #16560)
- New worktree from an issue with a first agent offers "Include #42" (or the tracker key, such as `ENG-123`) in the Prompt row: the agent gets the issue's title, link, state, labels and description, plus the newest five comments from GitHub and Jira, quoted as data ahead of your prompt and capped at 6,000 characters, with Preview showing the exact text (#16550)
- Review Hub's Changed vs <base> view offers Send review threads to agent when listed files carry unresolved PR review threads, telling the agent not to commit, push, reply to or resolve them unless asked, and on GitHub, Merge without waiting appears when your branch protection lets you bypass a blocked or behind PR with no conflicts and no required merge queue, never as the default, with a confirm listing what's still unmet (#16544, #16557)
- Review Hub's No PR chip opens the forge's new pull request page for a pushed branch (No MR on GitLab) and reads No PR · not pushed when the remote has no such branch, the checks popover tells same-named checks apart as `Workflow / job`, and the toolbar's pull request and issue lists put State, Involvement and Sort by behind one View options menu, with Mine and Needs my review for pull requests and a line saying what a narrowed list shows (#16570, #16507, #16539, #16586)

**Plugins**

- `contributes.agents` entries can declare `permissionBypassArgs` (added only when Skip permission prompts resolves on, and named in the install, update and Permissions consent), `nativePaths` and `packages.npm`/`packages.pypi` so Daintree finds a CLI off its PATH, `initialPromptForm`, and `resume.assignSessionIdArgs` so two panes of one plugin agent in a worktree reopen their own conversations; a plugin agent pane restored at startup now keeps its session instead of starting fresh (#16484, #16546, #16566, #16556)
- Typing a plugin agent's command (such as `pi`) in a plain terminal turns the pane into that agent as built-in agents do, with `executableNames` for other names (launchers like `npx` and names a built-in owns are refused), and an agent's `iconId` can point at a packaged SVG tinted with its colour, where a missing icon used to show Claude's mark (#16559, #16552)
- App-wide plugins can offer up to five panel views to the Canopy window with `contributes.canopyViews`, listed under Plugins below the inbox; `agentMcp` tools see `consumer: "assistant"` when a call carries the Daintree Assistant's credential (provenance, not a security boundary); and forge provider plugins can supply `buildNewPRUrl` and `pullRequestTerm`, with `workflow` and `app` on `CheckRun` (#16554, #16346, #16570, #16507)

**Projects and settings**

- Clone repository runs in the background as its own project: the dialog closes and the project opens at once, its grid following git's progress with Stop clone while the rest of the app stays usable, the project switcher reads Cloning…, Clone failed or Clone stopped, a failed clone keeps git's error with Retry and Sign in to <forge> when a known forge refused the sign-in, and Location starts at your home folder so a pasted URL clones on Enter; a window on a remote host keeps the blocking dialog (#16563, #16672, #16720)
- Shortcut labels for punctuation keys follow the active keyboard layout, so on AZERTY, QWERTZ or Nordic layouts Daintree's tooltips, in-app menus, palettes, Settings › Keyboard and the shortcut recorder name the key you actually press, and the keyboard shortcut reference lists the fixed shortcuts that were only in Settings › Keyboard (worktree list navigation, `Option+Up`/`Option+Down` reordering, `Alt` on Windows and Linux, panel and tab reordering, double-tap Shift) (#16509, #16504, #16701)
- In the project switcher, the glyph marking a project open in another window moves to the right of its row and, where the row offers Go to window, takes you to that window, unread finished agents use the app's unread colour instead of a second green, the header says "2 agents running", and idle hosts under Other hosts drop the repeated "Not connected" (#16617, #16729)

**Appearance**

- A consistency pass over the whole app: the title bar, sidebar, grid, dock, menus, palettes, dialogs and Settings share one set of insets, control heights and dividers, agents are named in their brand colour, failures use the error glyph so amber always means caution, Retry and Reload on error banners are no longer red, the current host or project reads Current everywhere, "Daintree Assistant" replaces help panel and help agent, and the worktree sidebar is calmer, with full-strength titles only on cards with a live agent, neutral issue and PR glyphs, ages in one column and long branch names keeping their tail (#16590, #16606, #16519, #16613, #16608, #16733)
- The grid object has one name: menus, shortcuts and palette titles say panel ("Close focused panel", New panel… in the worktree menu where it said New session…), terminal only for commands that need the shell process, and session only for an agent conversation; every control that restarts a terminal reads Restart terminal, the Assistant's Restart conversation is Clear conversation, the diff surface is Review Hub everywhere, and old titles still find the commands in the palette (#16615, #16537, #16538)
- The canvas home lines every band up on one rail, gives New terminal and Browse files their own row, shows the project settings gear at rest and lays four recipes out 2×2, and the notification center no longer lists pinned items twice: they show only under Needs attention and the rest under Everything else, naming a row's source only when it's another project, worktree, machine or plugin (#16728, #16735)

**Memory and stability**

- The "Daintree is taking longer than expected" startup card adds Restart in safe mode beside Reload app, after a confirm since it stops every terminal, so a stuck startup no longer takes three failed launches to reach safe mode (#16482)

### Bug Fixes

**Terminals and agents**

- A terminal whose output keeps stalling recovers on its own by refreshing from the host's copy instead of raising a Reset queue banner (the banner now appears only when that fails, with Retry, and several stalled terminals share one notice), busy agents in a project no window shows no longer stall in back-to-back 10-second pauses or drop output behind a data-loss marker, and the terminal host's memory budget scales with RAM (up to 2 GB from 64 GB) instead of a fixed 512 MB that a few busy agents could push into pausing every terminal (#16526, #16528, #16502)
- Fleet confirms for restart, kill, trash, interrupt and reject take Enter and Escape from the focused terminal, where Enter used to be broadcast to every armed pane, show Cancel and Confirm buttons, and lapse on your next key, a click elsewhere or after 30 seconds; Fleet ribbon presets with a count of 0 are disabled instead of disbanding the fleet with no undo (#16474, #16671)
- The Background pill lists every panel sent to the background, not only terminals, so a file, diff, browser, dev preview, review or plugin panel can be restored from it (Remove instead of Kill, with the unsaved-work prompt), and a restored dev preview starts its server again (#16478)
- Claude Code panes resume the conversation they ended in after `/resume` or `/clear` instead of the one they launched with, the slash menu describes `/clear` and `/new` in each CLI's own words (Claude's `/clear` read "Reset display and attention buffer"), full-screen programs (Crush, Goose, `vim`, `less`, `htop`) take the pane's size again after a project switch, the scrollback-restore banner's Restart terminal asks before restarting a working agent, the find bar remembers Match whole word, and Paste is disabled while a terminal's input is locked (#16471, #16540, #16480, #16674, #16686, #16684)

**Canopy**

- An agent shown in Canopy and in its pane elsewhere no longer flips between the two sizes with Claude Code and Codex redrawing their scrollback at every swap: a pane on screen always sets the agent's size, a minimized window hands it back, and a Canopy on another machine no longer leaves a Remote Host agent's pane garbled; arrow keys in Canopy's list also stop on the Archived bar instead of skipping it (#16350, #16738, #16673)

**Assistant**

- The session picker opens tabs only for sessions in use, instead of filling with unnamed "Session N" tabs from scheduled runs until it read "6 of 6 open" and disabled New session, the global Assistant shows the same launching state as the project Assistant with a Cancel, dictating into one session and switching to another no longer replaces the second session's draft, and at the six-session limit, New session with… in the Assistant's More actions menu and the toolbar button's right-click menu says why it's disabled (6 of 6 open) (#16523, #16612, #16574, #16725)

**Schedules**

- Two schedules in one project that use the same agent and fall due together both run, where the second was recorded as refused and that occurrence lost, and the hint under "Run when Daintree isn't running" names each switch that's off and where to find it (#16464, #16536)

**Decisions**

- Decisions recovers by itself after the disk runs low, where a brief dip in free space left it disconnected and new panes launching without `daintree-decisions` until it was switched off and on, with a toast while agents can't ask; Mark handled under Answers needing attention asks first while the answer can still be resumed or sent elsewhere (#16614, #16705)

**Remote Hosts**

- Two computers updating one host at once take turns ("Another device is updating the host") instead of one deleting the other's rollback copy, and an update that fails mid-swap on a full disk or a failed move always leaves a whole old or new build rather than a partial AppImage or nothing; both computers need this version to take turns (#16493, #16565)
- The sidebar keeps a host's agent counts while agents the Assistant launched there run, instead of falling back to Not connected after five idle minutes, the project pill in a remote window opens the project switcher again, the host switch dialog no longer claims "This project isn't on <host> yet" before it has checked, and in Hosts overview a failed project list offers Retry, Observed ticks instead of reading "just now" forever, and Add a project focuses Repository URL (#16513, #16591, #16706, #16709, #16694, #16714)

**Worktrees and files**

- A git status that can't finish is killed and retried after 30 seconds, doubling to 5 minutes, instead of stacking one more stuck git on every poll; a card with no status yet reads Git status not answered instead of Checking status… forever, and one with an earlier status keeps it marked stale (#16485)
- A failed push, pull-and-rebase or force push says so wherever it started (a rejected push from `Cmd+K Cmd+P`, `Ctrl+K Ctrl+P` on Windows and Linux, showed nothing), offering Force push… when the remote moved, Review Hub's `Cmd+Enter` (`Ctrl+Enter`) commits from the file list as its chip says, and the diff panel's `[`, `]` and `v` keep working after clicking its buttons (#16692, #16699, #16675)
- A worktree card's menus pick up recipes you add, rename or delete, recipe `{{issue_number}}` gives a tracker issue's own key (Linear `ENG-42`, a Beads id) instead of `#42` and `{{issue_title}}` gives its title, Import from file… asks Team or Global before writing anything, and a deleted worktree's countdown row stays when a filter or search leaves nothing else (#16455, #16472, #16721, #16669)

**MCP Server**

- An agent's `worktree.delete`, `worktree.deleteOwned` or `worktree.retireOwned` on a worktree whose submodule commits aren't on a known remote can no longer be approved only to fail: the confirm's approve button is disabled with the local delete dialog's hint, and Retry re-runs the check (#16475)

**Projects and settings**

- Closing Settings with Escape, the X or a click outside saves a valid pending External editor, Image viewer, MCP port or Records kept value instead of discarding it, Hardware acceleration asks before it restarts Daintree instead of relaunching on a click with agents mid-turn, and in Settings › Keyboard editing one of an action's two keys no longer replaces or removes the other (#16479, #16670, #16689)
- Reload configuration rereads `config.json`, so hand edits to agent accounts or the custom agent registry are no longer overwritten by the next settings save, the Auto-restart threshold commits on blur or Enter instead of saving 1638 while you type 16384, importing a `.env` into a preset no longer hides the agent's inherited variables, Enter saves a Settings › Code forge credential, and the setup wizard's Privacy step shows what a crash report contains instead of opening a preview behind the wizard (#16592, #16460, #16690, #16718, #16695)
- Opening a project another window holds (an Assistant running there, unsaved work) says so and offers Show in other window instead of a folder error whose Try again never worked, Stop project's confirm counts what it ends like Sleep's, Remove in the project switcher says what it deletes and that the folder and `.daintree/recipes/` stay, and switcher rows no longer keep stale counts such as "3 agents unread" (#16734, #16503, #16704, #16473, #16486)
- `Cmd+K Cmd+C` (`Ctrl+K Ctrl+C` on Windows and Linux) opens Review Hub instead of doing nothing, Shift+Home and Shift+End in a palette's search select text, palette footers name Enter and Backspace on Windows and Linux instead of Mac glyphs, Enter on "Enter to search projects" carries what you typed into the project switcher, and the Logs tab's Auto-scroll, the theme browser's arrow keys and Set log level's search behave as they say (#16700, #16454, #16611, #16683, #16697, #16662, #16685, #16693, #16696)

**Voice**

- A dictation start stuck with the mic open gives up after 10 seconds with "Dictation didn't start" and Retry, releasing the mic, and dictating with Grok no longer briefly blanks the last few words of the preview every few seconds (#16462, #16583, #16715)

**Dev preview**

- View terminal opens the drawer on Output and works when the drawer is already open, the crash and not-responding banners say Restart dev server instead of Hard restart, and stopping a load shows a neutral "Loading stopped" with Reload instead of a red error, in the Browser panel too (#16698, #16717, #16732)

**Notifications and panels**

- The dock holds still: chips keep room for their status glyph, scroll chevrons carry the waiting ring when an agent needing you is scrolled off, tab group previews no longer open blank, the `+` launcher and status tray no longer paint white on light themes, right-clicking an Errors row opens the terminal menu, and the empty Trash pill says drop to close instead of drop to delete; cancelling Empty trash? goes back to the Trash popover, and a Diagnostics Events context filter shows as a chip you can clear instead of quietly narrowing the timeline (#16499, #16736, #16456, #16713, #16727)

**Plugins**

- Turning off a project's plugins, or one project plugin, asks Discard changes or Cancel when their panels hold unsaved work instead of losing it, installing a plugin selects it and opens its details instead of only refreshing the list, the update confirm says Update plugin, and the archive install confirm says the plugin and its permissions apply in every project (#16687, #16722, #16711, #16349)

**Appearance**

- A theme picked in the theme palette or with the theme toggle turns Match system off and joins your recent themes, instead of being replaced at the next OS light or dark switch, and the canvas home's chips and recipe cards have visible edges on Svalbard, Hokkaido and Serengeti (#16459, #16730)

**Memory and stability**

- A project in Dropbox, iCloud Drive or OneDrive with online-only files no longer freezes dictation, project switching and the app's own file loads while the provider downloads them: on macOS Daintree's own reads of a placeholder fail at once (terminals and agents still download what they read), and on every platform a stalled project folder such as a dead network mount holds up only that project (#16491)
- Relaunching brings back the windows you had: a window left on the project picker no longer returns as another empty window every launch (a launch with only pickers opens the last-active project), on macOS a restored background window no longer stacks over the focused one and makes the relaunch look like the picker, and a maximized or full-screen window reopens on the display it was on, Move to iPad included (#16742, #16741, #16584)
- Recovery actions that fail on the error list, the terminal host crash banner, the watchdog banner and safe mode's reset say so and stay available to retry instead of quietly going idle, and the crash recovery list shows each agent panel's own mark, with one unreadable panel no longer emptying it (#16465, #16610)

### Performance

- Background fetches and commits no longer run `git status` in every watched worktree (each no-op fetch every 30 s on git 2.48 or later did, as did a commit or `git switch -c` in any linked worktree), git status in a worktree Daintree creates no longer runs 5–16x slower through its first agent's working stretch, a saved tracked file refreshes status sooner, untracked binaries are judged from their first 8 KiB, and opening a project reads git remotes once instead of once per worktree (#16691, #16703, #16707, #16500, #16490, #16506)
- File bursts in a worktree (an install into a nested `node_modules`, a build, a checkout) no longer pin the file watcher until macOS drops events and Daintree falls back to a full refresh: ignored folders are matched with one pattern instead of 19 (#16702)
- The terminal host no longer forces two full disk flushes on each process-ledger write on the thread that pumps every terminal's output (about 0.2 ms a write instead of 4 ms), and prompt detection scans only the trailing lines of each output chunk (#16688, #16489)
- The app's interface code is about 30% smaller (10 MB less JavaScript, 3.7 MB less loaded at first render) now that production builds minify identifiers again (#16494)
- A terminal ping re-renders only its own worktree card instead of every card twice, arming a pane for the fleet re-renders only the panes whose role changed, saving a project's settings writes `config.json` once instead of once per secure environment variable, and window positions are read from memory instead of from disk at each window open and save (#16488, #16481, #16487)

## [0.49.0] - 2026-11-06

Decisions lets agents ask you a question and take your answer later from your phone, end-to-end encrypted through a relay in your own Cloudflare account, and Schedules runs agents unattended on a plain-words schedule, Daintree closed or not. Amber now means an ask you haven't seen, accounts are a per-agent choice a pane can switch mid-conversation, folders dropped on a remote window go to the host, Compact worktree cards fit about eight where four and a half did, the Assistant runs six sessions, and Daintree moves to Electron 45 and macOS 13.

### Breaking Changes

- Daintree now runs on Electron 45 and needs macOS 13 or later: macOS 12 Monterey is no longer supported, so stay on v0.48.0 there or update macOS (#16287)
- Daintree no longer ships the built-in `github:create-issue` and `github:work-issue` commands or the command registry behind them: v0.48.0 removed the composer picker that ran them, but they still registered at startup and were listed under the project Settings › Commands tab, which is now gone along with its per-project overrides. Projects with saved overrides load as before and drop them on their next save. Start work on an issue from New worktree's Issue field (or `workflow.startWorkOnIssue` for agents on the `full` tool set), and have agents file issues with their own forge CLI (#15759, #15871)
- The "N files changed, review when ready" bar no longer appears above a finished agent terminal's input, and its Send to assistant and Send to agent hand-offs go with it; review changes from the Review Hub or the worktree card's changed-files list (#15972)

### Features

**Decisions**

- Decisions lets an agent ask you a question it shouldn't answer alone and take your answer later from your phone: turn it on in Settings › Integrations › Decisions (off by default; the first turn-on lists what is sent and where, repeated under Data › What's sent, and where), and questions, context, screenshots and answers travel end-to-end encrypted through a relay in your own Cloudflare account, which Daintree reaches over one outbound connection and never runs a server for; this computer's keys are sealed with the system keychain, and Linux without a working keyring asks Use the weaker key storage? first (#16035, #16048, #16064, #16067, #16069, #16079, #16090, #16186)
- Connection's Don't have a relay yet? runs a guided deploy in a terminal: the Decisions CLI signs you in to Cloudflare through Wrangler, asks for the account, Worker and R2 bucket names and optional dictation keys (prefilled from your voice settings without showing a key or putting it on a command line), creates nothing until you confirm its summary, and Daintree then claims the relay by itself; a relay you already have goes under Relay URL › Check, then Claim relay with its `CLAIM_SECRET`, or Restore identity from a recovery kit. Update relay and Remove relay… run the CLI's guided update (claim, devices, questions and settings kept) and removal (the Worker, its R2 bucket and everything on it, after a confirm). The deploy needs Node.js 22 or later and a local project window (#16082, #16086, #16092, #16206, #16208, #16205, #16207)
- Setup counts as finished only once a recovery kit is saved and verified (this computer's Decisions keys locked with a passphrase of at least 12 characters; without one, losing every device that holds the keys leaves the relay's questions unreadable for good) and Check setup passes, ending with a test question you answer on your phone within five minutes; Data offers Export decision history (passphrase-encrypted, audit log included), Delete relay data and Delete local data (#16089, #16111, #16091)
- Devices › Pair a phone shows a one-time QR code that lasts five minutes, then six digits to compare before Approve or Decline; each of up to twelve devices shows when the relay last saw it and whether it gets notifications (iPhone and iPad need iOS 16.4 or later and Add to Home Screen), Revoke seals a new key to the rest, and Encryption › Rotate keys makes a new key without revoking anyone (#16100, #16105)
- Settings › Integrations › Decisions › Agents has a switch per agent, all off at first; a switched-on launch of Claude, Codex, Gemini, Qwen Code, OpenCode, GitHub Copilot, Amp, Mistral Vibe or a plugin agent with launch-time MCP gets a `daintree-decisions` MCP server with `ask_human`, `get_decision`, `send_followup` and `cancel_question`, whatever the MCP server setting and with nothing written to the agent's config; `ask_human` takes a question, context, up to 12 options and up to 8 PNG, JPEG or WebP screenshots from the agent's worktree, returns at once so the agent carries on, and a question asked while the relay is unreachable goes out once it's back (#16103, #16107, #16225, #16204, #16106, #16043)
- Your answer is typed only into the run that asked, as a labelled block quoting the question, in the order questions were asked, minutes or days later and across restarts, crashes and a lost relay connection: as soon as the composer is empty, mid-turn included for CLIs that queue input, but never over a draft, an approval selector or an error; when that terminal is gone, a Claude or Codex question resumes its recorded session in its worktree and delivers there. Questions wait 7 days unless Questions › Default expiry says otherwise (1 hour to 365 days, or Never), and one that expires is typed back as not authorised (#16070, #16104, #16108, #16285, #16038, #16132)
- Agent panes carry a Decisions chip while a question is out or an answer is waiting (`q-4 queued`, `q-4 delivering`, `q-4 expired`, a warning triangle when an answer needs you, and what delivery is waiting on); an answer that can't be typed in on its own (terminal closed, a different session there, a failed resume) puts the run in Canopy's needs-you tier and is listed under Review answers with Copy answer, Try resume, Choose destination and Mark handled (#16065, #16110, #16120)
- Questions carry a thread both ways: an agent posts a clarification with `send_followup`, and a follow-up you send is typed into the run like an answer, marked as no new answer or approval; photos you attach on the phone land in `.daintree/decisions/images/` (git-ignored) and are typed in as paths; and with "Show agent status and recent terminal lines on my phone" on (off by default, with its own consent), a pane with an open question shares its title, observed state and last 40 screen lines, redacted and encrypted, refreshed while the agent works (#16238, #16237, #16236, #16241, #16234, #16239)
- Policy lists Daintree's workflow gates (a question with `workflow_gate_id: "design-review/final"` must carry screenshots and can only be answered Approve or Reject, by you, with `get_decision` reporting `reviewed_digests_match`), and Decision model can learn from your answers on the Claude Code, Codex CLI or Gemini CLI signed in here, Evaluate itself by replaying them, and answer gateless questions as a labelled proxy once you choose an Answer automatically confidence its evaluation supports (at least 30 replayed answers at 90% agreement), with Allow proxy answers on (#16102, #16127, #16137)
- While Decisions is connected, each Remote Host you connect to is enrolled as one of your devices with keys sealed in its own keychain, so its agents ask and get answers there while this computer sleeps; Remote Hosts gets its own section with Enroll and Revoke per host, Enroll Remote Hosts automatically to turn off for machines you don't own, and Enroll with weaker storage… for WSL or headless Linux (#16109, #16115, #16224)

**Schedules**

- Project settings › Schedules runs agents unattended: pick the agent, preset, worktree and prompt, set "When it runs" in plain words (every few minutes or hours, every day or weekday, chosen days, monthly, or a five-field cron) with the next three runs previewed in the schedule's time zone, and switch the project on with "Schedules on", off for every project until you do; open it from the project pill's "Schedules…", the command palette or a run pane's schedule chip, and the editor warns when the preset would stop at permission prompts (#16176, #16044, #16031, #15995, #16049, #16174, #16179)
- Due schedules fire on time while Daintree runs, with or without a window, and catch up once after sleep, a quit or a restart ("Missed runs": Run once late or Skip); "If the last run is still going" skips, runs beside it or replaces it with its session saved, "Check a command first" must exit 0 within 60 s, a run that would start in another folder or on a fallback preset is refused, and the display stays awake for the run under "Keep awake while agents work" (#16053, #16046, #16051, #16034, #16032, #16042)
- A scheduled run asks its agent to hand back `done` or `needs-you` with a one-line summary, and only that report settles it; "When the agent reports done" keeps the terminal, moves it to the background or closes it resumable, and each schedule's history lists runs by day with outcome, summary, trigger and duration, with Run now, Open and Resume (#16050, #16052, #16073)
- "Start Daintree for due schedules" with a schedule's "Run when Daintree isn't running" installs one Daintree-owned OS job (a LaunchAgent on macOS, a `systemd --user` timer on Linux, a Task Scheduler task on Windows) that starts Daintree windowless with `--run-due-schedules`, shown with Repair; macOS and Linux never wake the machine, Windows can where wake timers are allowed. A run that fails to launch, exits non-zero or hands back `needs-you` raises a native notification that lands on its pane, and runs that ended with no window open are filed in the notification inbox (#16084, #16087, #16088, #16075, #16083, #16074, #16080)
- A schedule can run the Daintree Assistant instead of a worker: its prompt says where the work goes (preferred hosts falling back to this Mac, or by load), the Assistant places it with `host.list` and `host.call` in a free session only, and the run's history lists every worker it launched and where (#16180)

**Terminals and agents**

- Accounts are a per-agent choice apart from presets: add them under Settings › CLI agents › <agent> › Accounts ("Create a new folder" to sign in fresh, or "Use an existing folder") for agents that keep their login in a folder (Codex `CODEX_HOME`, Claude Code `CLAUDE_CONFIG_DIR`, Kimi Code, Open Interpreter); pick one per worktree from the toolbar agent menu or the dock launcher, pin one on your own presets, and move a running pane with Session › Switch account or the rate-limit chip. After an account switch Daintree offers to move that agent's panes stopped on a usage limit; a pane keeps its account across restart, fallback and restore, and a launch whose account was removed is refused rather than run on another login. MCP callers get `accountId` on `agent.launch`, and the assistants' preset tools take it too (#16129, #16145, #16144)
- Switching a pane's preset or account can keep its conversation: "Keep this conversation" relaunches Claude Code or Codex on the same conversation, and when the CLI can't find it under the new config folder the pane offers "Start new on <name>" or "Back to <name>", never a silent fresh start; presets gain "Keep the conversation" for their usage-limit fallback, and `terminal.restartOnPresetOwned` takes `keepConversation` (#16128, #16143)
- Amber means an ask you haven't seen: a pane's edge turns amber for an approval or question you haven't had in front of you, with or without Canopy, and goes once you've seen it, so an agent sitting at its prompt (a restored or reconnected one included) no longer wears amber; the red failure edge clears the same way while the header glyph and banners keep showing the failure, a tab group shows a hidden tab's amber or red edge whatever pane it shows, and every agent header shows a status glyph, a grey ring for a wait already seen (#16077, #16148, #16158, #16149, #16156, #16146)
- Waiting counts and glyphs follow the fleet's Needs you band everywhere (tabs, dock chips, quick switcher, toolbar pips, worktree cards, window title and Dock badge, project switcher, host summaries, Fleet ribbon and Canopy's badge): Needs you holds an ask Canopy read or an agent's own `needs-you` hand-back ("Says it needs you", kept until the next prompt or a park), a wait Canopy hasn't read is unread news under Review, seen, parked and snoozed runs never count, blocked runs get their own glyph and count, and the Assistant button shows an unread dot instead of the amber ring; every hand-back request now offers agents the `needs-you` marker, and `host.list` and `terminal.getStatus` carry it as `report` (`done` or `needs-you`) (#16066, #16076, #16078, #16081, #16085, #16246, #16193)
- Right-click › When done on any agent terminal (Move to background, or "Close, keeping the session") acts once on the agent's own `done` report and never on `needs-you`, and a recipe's agent step can set When done in the recipe editor, travelling with export, import and `.daintree/recipes/*.json` (#16178, #16182)
- Dock chips, tab groups and previews name agent sessions by their task instead of repeating "Claude", with the full title on hover and a start time when two still read the same; tab-group previews gain "Move group to grid", and Errors, Background and Trash rows name sessions by task (#15780)

**Canopy**

- Canopy can dock the global Daintree Assistant beside the selected agent from its header, so you read a worker's ask and tell the assistant what to do in one view; the dock borrows the Assistant's input and hands it back, offers Start global assistant when none runs, and keeps a draggable, saved width (#16217)
- With Canopy off, the pane of an agent Daintree saw stop on a question or approval carries one offer to turn it on, saying what it adds and that its small model downloads once and screens never leave the machine; "Don't show this offer again" sticks (#16072)

**Assistant**

- Each project can run six Assistant sessions instead of three, and the session tabs become one full-width picker naming the current session with its state and a count of others working or waiting; its menu lists every session plus New session, New session with an agent, Restart conversation and Close session (#16227, #16327, #16330)
- Give the project and global Assistant a name and emoji in Settings › Daintree Assistant › Name and emoji, shown in its scope switch, announcements, Canopy and alerts, and give any agent pane an emoji from its panel menu (Choose emoji…) that shows beside its title in headers, tabs, dock chips, the quick switcher and notifications (#16216)
- The global Assistant reads the status of agents across projects and hosts in one `host.status` call, can hold a message for a busy agent it didn't launch until that agent's next prompt (`whenBusy: "queue"`, up to an hour, cancelled if someone types there), brings such a pane on screen with `terminal.revealOwned`, and can arm `host.watch` with `agentsWaiting: true` to get one notice when an agent starts waiting instead of polling (#16196, #16197, #16114, #16194)

**Remote Hosts**

- A folder from this computer dropped on a remote window's composer or terminal, or pasted into its composer, goes to the host: the folder question shows where it lands (a host inbox folder removed after 24 hours), its totals, largest items and what won't copy, Send folder packs, sends and unpacks it whole with Cancel at every step, and it goes in as its host path (an `@` token for agents, the quoted path in a shell); links and special files are left out, and an older host answers "Update Daintree on <host> to send folders." (#16294, #16295, #16312, #16314, #16315, #16319, #16321, #16322, #16323)
- Bring back on a host's row in Settings › Hosts, and `host.bringBack` for this machine's assistants, reach a paired host whose link is down: a Wake-on-LAN packet goes out first when the host's Wake on LAN group is set up and this machine is on that LAN, then Daintree is started in Host mode there even if it was quit on purpose; it never installs Daintree or turns Host mode on, takes up to 2 minutes, and answers with what it saw (`connected`, `woken`, `started`, `unreachable`, …) (#16177)

**Worktrees and files**

- The worktree sidebar is reworked for 15 to 30 worktrees: Comfortable (the default) gives branch, pull request and drift their own lines, with the issue and its PR sharing one, and Compact fits about eight cards where four and a half did, switched from the sidebar's View options, any card's View menu or Settings › Worktree › Sidebar density; session state and alarms sit at the right of every title row, New session… and Review worktree head the card menu, the quick-state bar filters the main card too, and the list is one tab stop (`ArrowRight` or `F2` reaches a card's controls, `Escape` comes back) (#15802, #15840, #15860, #15963, #15969, #16039)
- Compare worktrees is built for reading: Split or unified as you choose, falling back to unified under 900px, a hideable file list, the first file open straight away, "Base <branch>" and "Compare <branch>" headers, expandable context and the diff font size preference; context expands 20 lines per step in every diff view (#15779)
- Beads ships as a built-in issues provider (off by default; enable it in the Plugin Manager and choose Beads as the Issues provider in Project settings › Code forge): issues come from a `bd serve` server set under Project settings › Plugins › Beads › Beads server URL or recorded by `bd connect`, PRs and CI stay on GitHub or GitLab, and branches are `bead/<id>` (#16326)

**Voice**

- The dictation key works with no agent focused: after clicking the toolbar, sidebar or a shell or browser pane it dictates into the agent you used last that's still on screen (or the only one visible), and with no agent on screen into the running Daintree Assistant session (#15552, #15912)
- While a dictated passage waits for cleanup its words are locked in the composer, so typing, pasting, undo and redo can't change them and an accidental edit no longer cancels the correction and puts the raw words back; select it all to remove it (#15955)

**MCP Server**

- `worktree.retireOwned` retires a worktree the caller created in one call (clean, pushed, nobody else's terminal running, its own panes closed and waited out, branch kept), `terminal.waitForExit` waits for closed panes to exit, and `agent.launchInNewWorktree` creates a worktree, waits for its setup and launches an agent, stopping with `SETUP_FAILED`, `SETUP_TIMED_OUT` or `SETUP_NEEDS_APPROVAL` and answering a retry with the same receipt; `worktree.createWithRecipe` takes `source.fetchBase` to start from a freshly fetched base. All run on a host with no window open (#15834, #15857, #15852, #15833)
- `agent.createPreset`, `agent.updatePreset` and `agent.deletePreset` manage launch presets behind a confirm that previews the change with secrets masked, and `agent.readQuota` adds Claude Code's usage-limit messages as this machine's panes showed them (#16071, #16125)
- `terminal.getStatus` with a `submissionToken` returns up to 200 lines the terminal rendered after that send, `terminal.list` and `terminal.getStatus` take `location: "all"`, terminal notices carry `(lastTransitionAt N)`, and `host.call` returns a tool's JSON object in `structured` even without an output schema, with `text` null (#16212, #15853, #15858, #15799)

**Plugins**

- Plugins that declare `agent:launch-preset` can launch an agent on one of your presets once you approve that preset for that plugin, after a prompt showing its agent, arguments, bypass mode, account, env names and fallbacks; the grant ends when the preset changes and each has its own revoke in the plugin's Permissions tab (#16328)
- Plugin views can load bundled fonts through `@font-face` with a `plugin://` source, and `host.dispatch("terminal.sessionFile.get", { terminalId })` answers which session file a Codex or Claude Code pane is writing, as observed or `unknown` with a reason, never a guess (#16313, #16118)

**Projects and settings**

- The project switcher is denser (38px rows, about twice as many workspaces in a 1000px window) with one keyboard cursor over projects, bands, scratches and other hosts (`←`/`→` fold and unfold, `Option+↑`/`Option+↓`, `Alt+↑`/`Alt+↓` on Windows and Linux, jump bands), and Quick switch, Switch worktree and New panel make the row you want recognisable: worktree beside title, agent state glyphs, "Current", underlined matches, and "lin" no longer listing every terminal (#15867, #15785)
- New projects can be filed in a group from Set up repository, Clone repository and New project folder, Project settings › General gains a Group row, and Settings › Integrations › External editor gains Set default, used before `$VISUAL` and `$EDITOR` by projects without their own editor (#15970, #16041, #16164)

**Appearance**

- The toolbar's signals share one vocabulary (amber ring for a waiting agent, error count on Problems, dot for unread, square for warnings) and hide while their panel is open, narrow windows fold quiet tools first, pinned recipes show their name, launchers say "Launch in grid" or "Launch in dock", and the GitHub stats strip no longer leaves a blank stretch or shifts the row as it loads (#15960, #15782, #15824, #15944)
- Panes read at a glance: an agent stopped on an API error raises "<Agent> stopped on an error", banners stack by severity, a clean exit recedes on its edge, text below 4.5:1 is lifted at render, unfocused panes draw a hollow cursor, the tab underline marks only the focused strip, maximize and restore fly a frame outline, and the title bar's marks and chips share one size with focus rings no longer clipped (#15935, #15801, #15938)
- The canvas home puts agent chips above recipe cards, names what each recipe launches, keeps the resume row's title and age whole, follows arrow keys across rendered cards and outlines every control under forced colours and Increase Contrast (#15916, #16157)

**Memory and stability**

- Running processes is a sortable one-line-per-row table (name with worktree, PID, CPU, Memory, Buffer) whose kill confirm names the worktree and PID and whose rows hold still under the pointer; the resource popover leads with memory, and the sidebar's hosts list dims offline hosts (#16183)

**Windows**

- On Windows and Linux the Window menu lists every open Daintree window by title with the current one checked (#15548)

### Bug Fixes

**Terminals and agents**

- Agent CLIs install and sign in as they ship today: Kimi installs and detects Kimi Code instead of the archived Python `kimi-cli` (no more "Needs setup" or a 15-second boot), installing OpenCode gets OpenCode 1, Amp reads a normal `amp login`, Open Interpreter targets the Rust product with its own bypass flag (a saved `--auto_run` is migrated), Antigravity offers Google's installers with shell-needing commands copy-only, and a missing Node.js no longer blocks Agent Setup (#15746, #15762, #15772, #15825, #15842, #15817)
- Launches start what you picked: Copilot offers the nine models its CLI supports and panes saved with a retired model start on the default with a "Retired model removed" notice, the broken Mistral Vibe "Plan" preset is gone and `--model` reaches Vibe only on a headless run with a prompt, the OpenRouter, DeepSeek and Ollama Claude templates use each provider's Anthropic-compatible URL, and preset, recipe and Custom arguments with quoted spaces stay one argument (#15690, #15803, #15783, #15815, #15781, #15745, #15786)
- Prompts land where you meant: a prompt submitted as its agent exits or relaunches stays in the composer instead of running as a shell command, a slowly saved clipboard image is offered with Insert instead of typed into the next prompt, Enter waits for a dropped or pasted image, a completion typed before a word keeps the word, a short draft keeps one row instead of resizing the terminal, a locked composer says why, and keys typed in a destructive confirm no longer reach a background agent's draft (#15715, #15712, #15719, #15742, #15930, #15923, #15706)
- Fleet sends stop when their targets leave (disarming, Exit Fleet, Escape, Trash or a project switch skip or cancel the unsent part), image chips arrive as attachments instead of path text, a send to another host that mentions an image is refused with the draft kept, and Retry resends each pane what it was sent (#15718, #15806)
- Inject context delivers the CopyTree bundle as one bracketed paste into a running agent instead of keystrokes a shell ran line by line: a plain shell, an exited agent or a locked pane is refused with nothing written (`terminal.inject` and `copyTree.injectToTerminal` answer `VALIDATION_ERROR`), a lock mid-run reports "Injection stopped", and Cancel CopyTree in one project no longer aborts another's (#15692, #15755, #16291)
- Agent state reads true: ordinary output such as `Tests: 429 passed` no longer reads as a provider outage that relaunched on a fallback preset, a Claude Code pane past its usage-limit screen no longer stays `error` and refuses every send with `WORKER_BUSY`, a Codex pane where you typed `codex resume <id>` reopens that conversation on restart, and the subagent chip works for Claude panes launched with their own `CLAUDE_CONFIG_DIR` (account panes included) (#15694, #16117, #16033, #16292)
- Grid tab groups show their strip and reorder whatever pane is shown, an exited shell keeps its exit banner across a reload, a reconnecting view no longer repaints output its snapshot held, overlapping recipe runs can't exceed the panel limit, app sounds play once instead of once per window, the Recipe manager's "New team recipe" says it lands in git, and Quick Run no longer runs on an IME Enter or merges differently quoted commands (#16161, #16163, #15952, #16289, #15710, #15770, #16304, #15693, #15701, #15775)

**Canopy**

- Canopy's irreversible-command check raises `git -C <path> reset --hard`, `git push --delete`, `git branch -D`, `Remove-Item -Recurse` and `rd /s` to caution and stops warning about a plain `git branch -d`, and an open card shows its key hints only while the keyboard is on its row, with `Cmd+Option+Enter` (`Ctrl+Alt+Enter` on Windows and Linux) going from the reply to the terminal (#15812, #16175)

**Assistant**

- The global Assistant runs an agent's own session commands (Codex `/goal resume`, `/compact`, `/status`; Claude Code `/compact`; Gemini `/compress`) instead of sending them as chat, is no longer locked out of a worker by its own Escape, stays on screen on its run when a window switches project, passes its input to the next window showing it when its window closes, and a click-drag over its output reaches Claude Code as a selection (#16112, #16121, #16116, #16113, #16185)

**Remote Hosts**

- Confirm-gated calls relayed with `host.call` follow the Shell assistant's own confirmation setting, an Always ask dialog no longer fails the call after 30 s while it's on screen, a long job left running on a host is no longer killed five minutes later when no window shows it, and a call that timed out while queued is no longer sent once the link drains (#15720, #15789, #15921, #15925)
- Connecting holds up: a host whose shell startup files print something or that runs in a non-English locale connects instead of redialling forever, ssh commands past their deadline settle within seconds, a window that was on a host dials it as soon as the focused window is up, a stalled dial no longer ends the session it was resuming, a host that can't be started is probed once per 10 minutes, and the host chip and switcher no longer stay empty when the window opened first (#15929, #15798, #15937, #15922, #15943, #15953, #15933)
- A remote window keeps its work through a bad link: drafts and layout changes made during an outage over 15 s are replayed instead of replaced, terminals no longer re-send full snapshots in a loop, uploads no longer time out on a busy link, downloads restart after a blip, closing a view keeps its last queued calls, a cached view with working host agents isn't frozen, and a mid-turn Claude Code pane no longer wears the waiting ring all turn (#15945, #15947, #15936, #15934, #15927, #15917, #16068)
- Host load is trustworthy: a busy host no longer reads as stale, a redialled host isn't paired with the old link's counts, the first CPU reading after sleep is unmeasured instead of averaged over the pause, and a Windows Shell reports its CPU use and leaves load unmeasured instead of showing `0.00`; host "Agent waiting" banners leave Notification Center once answered, issue and PR counts match across hosts, host windows reopen at their own position, a typed path in a remote folder picker opens that path, and Copy host path confirms it copied (#15764, #15767, #15939, #15928, #15754, #15551, #15549, #16305, #15829)
- An answer from a paired device presses only into the question that device showed ("The question changed since this device showed it. Nothing was pressed."), the same check covers Canopy's answers, and the device page no longer hides waiting agents past 20 per machine: questions and approvals rank first and the rest are listed under "Others waiting" (#15691, #15776)

**Worktrees and files**

- Quick-create's Undo no longer force-deletes the new worktree: it refuses, naming the branch, once the worktree has uncommitted or untracked changes (from a recipe-launched agent, say), and Notification Center no longer keeps a replayable force-delete button; bulk delete names each failure with its reason, and delete previews count every untracked file instead of stopping at 200 (#16293, #15695, #15787)
- A push publishes exactly what its confirm showed, only that branch and only the previewed commit, even under `push.default=matching`, a push wildcard or `push.followTags`, so an agent's commit made while the confirm was open is refused as "Branch changed since review"; in Review Hub a commit message survives the project sleeping or moving windows, Push stays off until unpushed commits load, GitLab says merging isn't available instead of a dead Retry, Shift+Click selects only the rows shown, and a partially staged image diffs each side against the index (#15685, #15748, #15657, #15714, #15760, #16297, #15711)
- Retry on a failed worktree creation reopens the dialog with the whole request as submitted and a readable error with "Open worktree" when the branch is checked out elsewhere, a worktree whose setup failed still starts its recipe's agent unless setup needs approval, New worktree remembers recipe and agent separately for issue and plain creates, a setup command can explain its own failure by ending its output with a `DAINTREE_SETUP_ERROR: <reason>` line, which leads the worktree's setup error, and on GitLab Free, Undo after Assign to me hands the issue back to whoever held it (#16306, #16243, #16284, #15851, #15741)
- Worktree cards: a card whose git status read hangs is marked stale after 40 s instead of showing old status as current, a detached HEAD in a SHA-256 repository shows as detached, clicking anywhere on a card's content selects it, and the offscreen pills sit in a band at the list's edge instead of covering the edge row's controls (#15822, #15743, #15910, #15811)
- `@` completion and `files.search` no longer list gitignored files inside a fully ignored folder, file search lists a conflicted file once, the Markdown editor stops reading a huge file past its 2 MiB limit, and a scratch on screen in another window, restored or open from a remote Shell is no longer swept and deleted a day later (#15768, #15790, #15777, #15688)

**Voice**

- Dictating into a composer whose send is still waiting on cleanup reopens that send ("Send reopened · Enter sends it all") instead of going out separately, a second `Cmd+Shift+Enter` (`Ctrl+Shift+Enter` on Windows and Linux) sends at once, sending while a session finishes no longer crashes the composer, and typing as a correction lands no longer loses keys (#15749, #15850, #15750, #15924)
- Automatic Sleep no longer takes a project a dictation is still writing into, a dictation into a host project another screen takes over stops and goes to Recent dictations instead of vanishing, and cleanup on Claude Haiku and GPT-6.1 Terra settles a word you clarify later ("that is Karpathy, as in Andrej Karpathy") (#15932, #15940, #15946)

**MCP Server**

- `terminal.sendCommand` into a Claude Code select dialog is refused with `TERMINAL_CHOICE_DIALOG` instead of lost, key sends report `screenChanged`, `terminal.getStatus` and `terminal.getOutput` mark Claude Code's greyed suggested prompt instead of reporting it as typed and report `inputLine`, and windowless hosts return `structuredContent` for tools off the API-key set (#16211, #16195, #15773)
- `worktree.deleteOwned` refuses while any terminal process still runs in the worktree and names each, a repeated `worktree.delete` no longer replays an old success over a recreated worktree, a panel-limit confirm raised by an agent's `recipe.run` closes before its call times out so a late Yes starts nothing, a confirmation that timed out no longer holds the queue behind it, and `forge.listIssues` on Linear honours `sort` (#15758, #15809, #15818, #15747, #15763)

**Dev preview**

- Element Picker keeps watching your selection's files in a long session and traces Astro 7.4 pages again, a background project's dev preview keeps its console and `alert`/`confirm`/`prompt` dialogs instead of losing them to the project on screen, and Find in the browser panel and dev preview counts matches and steps through them (#15769, #15950, #16303, #16226)

**Projects and settings**

- Project settings keep values saved elsewhere while the form is open instead of reverting them on autosave, unsaved edits are saved when you switch project, and a failed save, or Custom CLI args Daintree refused under Settings › Daintree Assistant, keeps Settings open on the error with Retry instead of reading as saved (#15684, #15689, #15744, #15739)
- Global and host environment variables mask a token-looking value under a neutral name (`GITHUB_PAT=ghp_…`), rebound context-menu and region-focus shortcuts work everywhere and reach every window without a reload, Review diagnostics lists every file the report holds and saves exactly that, Record profile survives a double-click, and Clear event inspector leaves the palette, where it wiped events without asking (#15655, #15828, #16299, #15774, #15800, #15708, #15674, #16298)

**Notifications and panels**

- Agent alerts follow each agent's own project: muting a background project silences its agents, muting the current one no longer silences every other, waiting escalation works for docked agents, banners name the worktree and pane title, and a cached view no longer wipes notifications another view added or undoes what it read (#15547, #15766, #15804)

**Plugins**

- A plugin keeps `host.agents.interrupt`, `sendKeys` and `submit` on agents it launched after a restart, `host.sendToActiveAgent` waits its turn instead of joining another prompt, a plugin view that lost control of a project can't keep driving processes it spawned there, and an installed forge provider says it only runs as a built-in instead of "not activated" (#16245, #15721, #15810, #15756)
- For plugin authors: a second `daintree-plugin dev` no longer unloads a newer session's plugin, `package` and `dev` find Vite hoisted to a workspace root, cancelling an install takes effect at once, `host.fs` refuses a FIFO or device instead of blocking, and the kit's `useDisclosure` and `useHostChannel` stop dropping or misrouting requests (#15751, #15752, #15807, #15654, #15771, #15788)

**Appearance**

- Colour-vision modes hold code and status colours to the theme's contrast floors and now recolour terminals that follow the app theme, project switcher status text holds 4.5:1, the highlighted row is a visible step darker on all seven light themes, every highlighted row draws a 3:1 outline under increased contrast and Windows high contrast, and a theme change repaints every project view and window at once (#15723, #16290, #15908, #16192, #16124, #16131, #16300)
- Errors in host settings, the browser URL bar and notification chips carry the error glyph with readable text instead of bare red words, diff badges meet 4.5:1 on dark themes, and action palette rows' accessible names follow their visible text and shortcuts so speech input can pick them (#16311, #16309)

**Memory and stability**

- A window rebuilt after its renderer ran out of memory comes back on the workspace it showed instead of the launch project, three rebuilds in a minute show the recovery page, closing the last window early in startup no longer leaves plugins and the MCP server missing, and "Continue without restoring", Reload window and a GPU-mitigation relaunch that crashes behave as they say (#15713, #15753, #15724, #16301, #16302, #16296)
- A `state.json` or `settings.json` that can't be read is no longer overwritten with an empty layout or defaults, layout and drafts are saved when you switch project, database corruption found mid-session is recovered next launch with a persistent notice when backups stop, every unclean exit runs the full integrity check, and profiles from v0.18 or earlier get their run history back (#15686, #15757, #15658, #15740, #15709, #15687)
- A login profile that never finished no longer leaves a new shell running on every PATH refresh, a termination signal or Windows sign-out during the quit warning shuts down cleanly, and returning to a project view no longer runs a forced garbage collection in it (#15717, #15707, #15813)

**Windows**

- Typed emoji reach PowerShell intact, a restored Claude Code pane that never started a conversation starts fresh instead of "No conversation found", `Alt+F4` works from a focused terminal, closing the last window warns when agents are working, a restored terminal keeps its scrollback, the app draws its slim scrollbars, PowerShell's path no longer becomes a pane title, and Crush and Kiro offer Windows installs (#16318, #16320, #15827)

**Security and privacy**

- An agent terminal that exits abnormally no longer sends the last 4,000 characters of its screen into crash reports, dictation cleanup strips credential-like lines from the recent prompts it sends, rendered HTML previews can no longer open WebRTC connections, and config migrations keep only the three newest `config.json` backups, owner-readable, instead of every copy with its stored credentials (#15660, #15675, #15816, #15808)

### Performance

- Smaller downloads: each package drops the ONNX runtimes for operating systems it can never run (about 117 MB uncompressed on macOS, 234 MB on Windows) and about 16 MB of unused voice-activity models and native build sources (#15875, #15914)
- Loading the theme engine takes about 15 ms instead of 60 ms, before the first window and in every project view, with custom and plugin themes resolving about 6x faster, each plugin worker starts about 15 ms and 2 MB lighter, and Daintree no longer holds the 5.7 MB models.dev catalog in memory (#15911, #16307, #15830)
- Large diffs open without freezing the pane (a 5,000-line added file paints in about 22 ms instead of 146 ms, and Markdown diffs over 16 KB build off the main thread), Mermaid diagrams render 7 to 33% faster, and a rendered Markdown file stops re-reading itself and its images on every unrelated write (#15836, #15845, #15847, #15869, #15863)
- Git status in worktrees with over 2,000 changed files or busy siblings stops re-diffing unchanged files and re-reading untracked binaries, New worktree's branch check no longer holds Create on repositories with tens of thousands of remote branches, a fleet update re-renders only the cards whose agents changed, and the dev preview console stays flat under collapsed log groups (#15831, #15849, #15861, #15856, #15821)
- Working agents cost less: Claude Code panes stop rescanning `~/.claude/projects/` and re-reading unchanged subagent transcripts every 5 s, and agent output is no longer sent to the main process twice (#15835, #15826, #15886)
- Remote Hosts: host file previews load about 60% sooner over a 20 ms link, a reconnect through a live ssh master skips about four round trips, switching projects in a remote window answers at once and gives up after 8 s instead of 60 s, messages over 64 KiB travel in fragments so keystroke echoes no longer wait behind a terminal snapshot, and hosts and the sidebar stop re-polling projects, settings and inventories they already have (#15859, #15965, #15961, #15957, #15942, #15954, #15967, #15968, #15949, #15948, #15956, #15958, #15959, #15951, #15962, #15964)

## [0.48.0] - 2026-10-30

Dictation cleanup can run on Anthropic's Claude Haiku 5.5 or Sonnet 5.5, reasons briefly before it edits on every model, and reads the slash command a prompt opens with. Canopy opens as a full-window view, Codex panes find their own conversation after a crash or a busy quit, Copy clean text lifts a Claude Code reply as its original Markdown, remote host setup, update and switching dialogs lead with one verdict, and destructive confirms, dialogs and theme contrast get a design pass.

### Breaking Changes

- The composer's `❯` is a plain prompt marker and no longer opens a command picker, so the built-in `/github:create-issue` and `/github:work-issue` commands it ran are gone: start work on an issue from New worktree's Issue field (agents on the `full` tool set have `workflow.startWorkOnIssue`), and have an agent file issues with its own forge CLI, such as `gh issue create`. Plugin prompt templates move to the composer's `/` menu under "Prompt templates", after the agent's own commands and filtered by title, id or plugin, and picking one adds it after what you'd written instead of replacing the draft, with one undo to take it back out (#15501, #15257)
- Start assistant, a starter prompt or the first-run agent choice no longer switches the Assistant to start on its own for good, and since that was how auto-start got turned on, upgrading turns it off for every install; to have the Assistant start whenever its panel opens, show Project and tick "Start when the panel opens" in the Assistant panel's More actions menu (#15395)

### Features

**Voice**

- Dictation cleanup and spoken rewrite can run on Anthropic: Settings › Voice input › AI text correction › Cleanup provider offers OpenAI or Anthropic, with its own key row and Claude Haiku 5.5 (default) or Claude Sonnet 5.5, and Claude models clean up with rules of their own. OpenAI stays the default, existing installs keep their setting, and file references still run on OpenAI (#15244)
- Cleanup reasons briefly before it edits (low effort on GPT-6.1 Terra, GPT-6 Luna and Claude Sonnet 5.5; medium on Claude Haiku 5.5, except a standalone passage under 60 characters), so fewer words go missing, at the cost of a slower slowest cleanup; on Claude models a phrase a later restatement corrects, trail-offs and abandoned questions drop out; a request with no answer after 4 s or a 408, 429 or 5xx is retried once, never after text has reached the composer, and the Polishing bar learns each model's landing time (#15287, #15511, #15513)
- When a dictated prompt opens with a slash command or skill the target agent lists, cleanup is shown that command's description, argument hint and the start of its file, so the arguments dictated after it are spelled for that command; secret-shaped fields are screened out first, and panes on a remote host send the listing description only (#15532)
- "Recover a recent dictation" shows the selected dictation in full beside the list, with the cleaned and original versions each offering Add and Copy, and says which draft Enter will add to (or why it can't) before you press it; the voice toolbar menu gains the same destination line, both versions and "View full dictation…" (#15406)

**Terminals and agents**

- Copy clean text, under Copy in the terminal context menu, removes shared indentation, Claude Code's ⏺ marker and trailing padding and rejoins lines an agent wrapped to the pane only where they read as prose; in a Claude Code pane on this machine, a selection that matches a recent reply copies the reply's original Markdown (markers, list items, fences, real line breaks) from the session transcript. Copy and the copy shortcuts are unchanged (#15533, #15541)
- Codex panes keep their conversations: a running pane launched with a prompt learns its session from Codex during the first turn, so one that crashes or is force-quit reopens its own conversation even with many Codex panes in one folder; after a restart, a pane that lost its session id resumes on its own when its launch prompt and time match exactly one Codex thread no other pane could claim, with anything ambiguous held as before; and panes mid-turn at quit no longer reopen without their session (#15500, #15495, #15281)
- The completion banner's Send to assistant and Send to agent put the agent's output in the target's composer as a headed context block, with nothing submitted, instead of pasting into the CLI; the Send to agent palette (also used by PR checks and terminal selections) drafts into agents with a composer and still pastes into plain shells (#15496)
- The agent terminal context menu groups its less frequent rows into Fleet, Move and Session submenus, taking a Codex pane's menu from 22 rows to 15 (Copy clean text included) with nothing removed (#15530)
- Move terminal left and Move terminal right (`Cmd+Shift+Option+Left`/`Right`, `Ctrl+Shift+Alt+Left`/`Right` on Windows and Linux) reorder dock chips, tab groups included, and picking a conversation from the Unread or Waiting pill while a pane is maximized shows the picked pane maximized instead of dropping back to the grid (#15478, #15518)

**Canopy**

- Canopy opens as an opaque full-window view with its title bar in the toolbar band, instead of a dialog over a blurred still of the app, and fills wide displays with the agent's pane taking the room beside the list; drag the list's right edge to resize it (arrow keys step it, double-click or Enter resets), and opening no longer stalls the app 30 to 40 ms or resizes the agent's terminal when a reading lands (#15499, #15508, #15531)
- Canopy opens on the agent terminal focused in the main view, with its live terminal already in the pane, and with reading off a dismissible callout above the inbox offers Turn on reading (#15519, #15491)

**Assistant**

- Closing an Assistant session tab closes it at once with a toast whose Reopen resumes that exact conversation (Past sessions… for a Codex tab that hasn't learned its conversation yet); the confirm appears only for an assistant agent other than Claude Code or Codex, whose conversations Daintree can't resume, and Restart, Stop and Switch agent say the conversation stays in past sessions, while the global assistant's Stop no longer says it is discarded (#15419, #15506, #15318)
- A paused Assistant tab offers Restart conversation to start fresh without paying for a resume first, and with Project shown the Global option carries the global run's state ("Global assistant waiting") (#15482, #15487)
- The automation grant form in Settings › Daintree Assistant › Live session lists grantable tools by name with search instead of a raw id box, and says what approving does: no confirmation for those tools, the use count (failed calls count) and the 15-minute window capped at 30 minutes (#15469)

**Remote Hosts**

- Settings for another machine names it in the header (`studio-01 › Work settings` with Back to This Mac), shows the link's state with one Connect, Retry or Open host action, saves each row on its own instead of freezing the page, and keeps unsaved environment edits across a dropped link; Copy settings to a host opens on a review that leads with totals ("13 changes on studio-01: 8 overwrites, 5 new. 3 won't copy"), a partial failure no longer reads as success, and Copy to several hosts retries only the hosts that didn't finish (#15302, #15337)
- A host's check and update dialog checks as soon as it opens and leads with one verdict (behind, ahead, up to date, not installed, unreachable), then the versions, a progress bar with named stages and one footer decision instead of up to three stacked confirms; Add host marks each step (Find, Check, Install, Host mode, Connect) as done, skipped with its reason or still to come, with Cancel on every step, Back from Check on, and Stop while an install runs (#15338, #15389)
- The host switch screen names the host and project, shows the switch as three steps, stops on the one that failed with the full reason and a fitting next action, and fades over the destination; a switch that can't prepare the project offers Retry beside Switch host only; the clone form and Add a project on a host list what will be pushed, cloned and run, on which machine and with whose credentials, lead each git failure with its fix, and let Close and Escape cancel a running clone (#15295, #15447, #15349, #15473)
- A window without control no longer repeats Take control in every terminal pane: the banner reads "Read-only · daintree on studio-01" and says taking control makes the project read-only on the other machine, a pane shows its strip only where you tried to type, and the host connection banner says which side runs the older Daintree with an Update button (#15298, #15486)
- The Hosts overview card's "Add agents to fleet" lists each agent with its project and observed state, a single agent on another host can be messaged from the fleet ribbon, and the ribbon's composer is a multi-line field (`Shift+Enter` for a new line) that stays editable through a send and keeps a draft that reached nobody (#15331)
- The phone page for answering agents from another device keeps an answer on screen as a receipt, opens the terminal excerpt at the prompt, names the project, machine and agent on each card, marks cards "Not current" when a read fails, holds their options after the phone wakes until a fresh read lands, and confirms Unpair (#15299)

**Dev preview**

- The Element Picker composer shows what Send hands the agent before it goes: an Includes row (route, files, selector, markup, styles, components, screenshot) that opens to the exact prompt text and a larger screenshot, a Target control naming the file it points the agent at, and one note under Send saying why it's off or what it will do (#15409, #15475)
- Element Picker's page overlay tells hover from selection: hover is a thin dashed outline, a selection a solid blue (element) or violet (component) outline with a tag naming it, a multi-root component outlines as one group, and the old fills no longer show up in the agent's screenshot (#15348)

**Worktrees and files**

- Review Hub's Since review is anchored on the mark ("Since your review at 1a2b3c4, 2h ago"), lists new commits apart from rebased copies, gives files that changed only because `main` moved their own band, and confirms before updating or clearing a mark; run context is its own scrolling Context section with each run named by its agent icon and pane title, and a run launched without a prompt shows the first one Daintree sent it as "First sent" (#15435, #15388, #15522)
- Discard changes and Trash file (formerly Delete file) confirms say what will happen to that file before asking: staged and unstaged changes with line counts and the hunks themselves, new files, copies and renames going to the Trash (Recycle Bin on Windows), deleted files coming back, and the discard refuses to run if the file changed after the preview was shown (#15310)
- Raster images in file panels zoom and pan like the File Browser viewer (wheel, drag, arrow keys, `+`, `-` and `0`, with a scale readout), and the File Browser viewer has Open as panel to open a file as its own grid panel (#15497, #15477)
- Sending diff notes to an agent raises a 5-second Undo that brings the notes back with their line anchors, and the Send notes menu names each agent's worktree, listing the diff's own first (#15480, #15485)

**MCP Server**

- At the default `core` tool set, agents and the Assistant can read issues, issue comments, pull requests and CI checks: `forge.listIssues`, `forge.getIssue`, `forge.listPRs`, `forge.getPR` and `forge.getCIStatus` move down from `full`, `forge.listIssueComments`, `forge.getPRs` and `forge.getChecks`, which were on no tool set, join them, and a host with no window open answers them too (#15471)
- Approval prompts name the pane or Assistant tab asking ("Orchestrator · Claude · feature/auth"), Show pane steps aside to look without answering, and each prompt gets two minutes from when it appears instead of a 30-second clock that started when it was queued, so one waiting behind another no longer expires unseen; a prompt that runs out while on screen stays up with Approve off and says nothing ran (#15493, #15413)

**Plugins**

- Opening a `.dntr` for a plugin that's already installed shows the installed version and says whether it's an update, a reinstall or a downgrade, with a warning for an older archive, and a disabled plugin installed this session can be switched on without a restart (#15492)

**Appearance**

- Destructive confirms are redesigned: the button is a deeper red derived from each theme's danger colour with its label at 4.5:1 or better at rest, hover and press, a confirm whose other action is Discard opens with Cancel focused, and worktree delete dialogs total what will be thrown away; themes can set `destructive-fill`, `destructive-fill-hover`, `destructive-fill-active` and `destructive-foreground`, derived when they don't (#15523, #15442)
- Dialogs drop their tinted header and footer bands: the title sits on the dialog surface, the rules show only while the body scrolls beneath them, a wrapped title keeps its icon and close button on the first line, and footer actions on the left line up with the title (#15524, #15450, #15379)

### Bug Fixes

**Voice**

- Dictation's OpenAI requests (cleanup, spoken rewrite, file-link detection and rerank) are sent with `store: false`, so OpenAI no longer keeps them as stored responses for 30 days (#15245)
- Dictation says when something didn't happen: a cleanup that keeps failing on a rejected key, spent balance or refused region raises one "Dictation cleanup unavailable" toast with Open voice settings instead of quietly leaving every passage raw, a send's receipt reads "Sent · cleanup skipped" or "Sent · cleanup failed", a spoken file reference that finds nothing says so on the composer's border, and "send it" on a reply too short or a "scratch that" with nothing to remove explain themselves (#15344, #15431, #15441, #15323, #15328)
- Dictation records from the microphone chosen in Voice input settings instead of following the system input to AirPods, turning Dictation off stops a running session and releases the mic, Test microphone no longer types its phrase into an agent's draft during a dictation, Grok notices a half-open connection within seconds and replays the unanswered audio, and on macOS a mic silenced by Daintree.app being replaced while running offers Restart Daintree (#15515, #15251, #15259, #15285, #15286)
- Accepting a correction like "run just" to "run Jest" no longer teaches a rewrite of the everyday word, which turned every "just" into "Jest" in every project, and existing learned forms like it are removed once, leaving typed ones alone; a heard-as phrase now belongs to one dictionary entry, with Move phrase or Cancel when another term has it (#15297, #15374)
- A dictated send waiting on cleanup still goes to the agent it was sent from when you switch worktree or agent mid-wait, "Lock dictation to this panel" offers only panes with a composer, `Cmd+Shift+Enter` (`Ctrl+Shift+Enter` on Windows and Linux) claims the key only while dictating so the Review Hub commit shortcut works again, cleanup review stops underlining a word that only gained a capital or full stop, and a long dictation keeps a list's introduction with its first item (#15514, #15322, #15242, #15466, #15330)

**Terminals and agents**

- Restart to update, from the menu or the update toast, asks first when agents are working, with the same count Quit shows, instead of killing an agent mid-task (#15248)
- Launching with a preset from the agent button's "Launch with preset" submenu or the launcher starts it once and leaves the worktree's default alone, with "Set as default" (`Option+D`, `Alt+D` on Windows and Linux) to keep it; Agent default in a worktree's preset menu no longer clears the preset chosen in Settings for every other worktree; a saved preset from `.daintree/presets` or a CCR route is no longer lost when an agent launches before presets load (`agent.launch` answers `spawnStatus: "presets-loading"` meanwhile); and Add preset › Clone current keeps the fallback chain and description (#15329, #15280, #15291, #15414)
- Fleet sends keep your drafts: Enter clears the armed composer only when an agent took the send and keeps what you typed meanwhile, arming sets each pane's own draft aside and gives it back, an input-locked pane receives nothing the fleet sends, the pane you type in says which other-host agents raw keystrokes skip, and Save fleet names the agents a snapshot leaves out (#15258, #15263, #15253, #15303, #15339)
- Fleet sends expand `@diff`, `@terminal` and `@selection` from each agent's own worktree and screen, and plugin context once for all of them, instead of delivering the literal token; a slash command run from the composer's menu reaches every armed pane, All waiting and All working arm plugin and custom agents too, and the fleet ribbon's amber band stands out on light themes (#15433, #15436, #15359, #15463)
- A send a terminal refuses keeps the draft and says "Not sent", the composer's `@` menu stays inside its pane instead of sliding it sideways, draft text holds 4.5:1 on light terminal palettes such as Solarized Light, and typing `/` in an Antigravity terminal lists agy's commands and skills instead of an empty menu (#15255, #15437, #15249)
- Restarting a pane moved to another worktree starts it in the worktree it's filed under, moving a panel no longer takes focus from the pane you're typing in, a docked panel stays docked, and a tab group dragged by its header or dock chip moves to a worktree card as one (#15324, #15351, #15352, #15305)
- `Cmd+Click` (`Ctrl+Click` on Windows and Linux) on a localhost link reuses the most recently used browser pane instead of the oldest, which could be trashed or in the background, and Open link in the terminal context menu opens the link it was opened on (#15296, #15412)
- Daintree started from inside a Claude Code session no longer passes that session's markers to its terminals, which ran every Claude Code agent with transcript saving off and missing from `--resume` (#15507)
- Cancel on a memory-pressure hold sends the pane to the trash instead of discarding it, Restart on preset names each pane it couldn't restart and why, notifications name agents by display name, Enter accepting a Japanese, Chinese or Korean IME candidate in the New panel palette no longer launches the panel, and `D` on a Launch in worktree row launches into the dock (#15279, #15342, #15479)

**Canopy**

- A selected agent leaves the Needs you band once it goes back to work, rows use a pane's custom title, Assistant rows match the agent rows beside them, Canopy's live terminal opens links and file paths and supports Find and the context menu like a grid terminal, and settings search no longer describes Canopy as sending terminal output to Daintree's servers (#15364, #15404, #15488, #15381, #15246)

**Assistant**

- Revoke access ends only the approval it names instead of every approval and automation grant on the session, an approved tool's countdown follows each use that extends it, and after Allow this tool or Set project default the assistant retries on its own instead of sitting idle (#15346, #15283, #15383)
- The global Assistant shows why it refused a message or key and keeps the draft, the past sessions picker says when a store couldn't be read instead of "No past sessions yet" and lists up to 50 Codex conversations, the Live session card names the conversation it describes, and Settings names the only installed supported agent instead of saying the assistant can't start (#15292, #15336, #15476, #15462)

**Remote Hosts**

- New worktree with another host chosen had a dead Create worktree button, showed this machine's path and quietly dropped the issue, environment, agent and prompt; the primary now reads "Create on studio-01" (`Cmd+Enter`, `Ctrl+Enter` on Windows and Linux), Path shows where it lands on that host, rows that host won't apply are disabled with a note, and the Recipe field shows what the host will run (#15289, #15345, #15398)
- On a headless host, "Restart Daintree with a window?" defaults to Cancel, so Enter no longer stops the host and everything running in it; quit and update warnings tell apart machines with the same name, a transferred setup recipe's confirm hides env values, "Answer from another device" copies a tunnel command with this machine's real `user@hostname`, and project names on a Hosts overview card line up when only some have an emoji (#15261, #15446)
- The missing-plugins notice for a host keeps one inbox row and posts again only when the set changes, a host plugin view this computer blocked offers Open plugin views instead of a Try again that came straight back blocked, and in a remote window an image pasted into a terminal shows the upload chip and a rejected Replace says "Couldn't send" (#15438, #15489, #15408)

**MCP Server**

- `terminal.restart` on a pane held for recovery fails with the hold's reason instead of reporting success while nothing started (an assistant launched 13 duplicates on that answer), and on the `full` tool set the project Assistant can start a held pane in place with `terminal.startHeld`, behind a confirm saying whether it resumes the recorded conversation or starts fresh (#15316)

**Dev preview**

- Closing the Element Picker keeps the request draft and requests waiting for their agent, `Option+Up` (`Alt+Up` on Windows and Linux) and the component crumbs work on React, Vue and Angular pages, outer layouts fold into a "More components" menu, and a failed page connection reads "Couldn't connect to the page" with Retry (#15254, #15428, #15307)
- Picking a script in the dev preview header changes what that preview runs instead of reverting on the next start, a preview moved to another worktree runs there instead of serving the old worktree's code, a failed worktree delete restarts the dev servers it stopped, and an `alert()`, `confirm()` or `prompt()` from a page keeps the keyboard only inside its pane (#15308, #15367, #15350, #15275)

**Worktrees and files**

- Review Hub's PR merge row always says where the merge stands with Open pull request or Retry and explains a rejected merge in plain words, a commit message survives closing Review & commit until it's committed, conflict counts update when a conflict is fixed inside Daintree, and Down and `Shift+Up`/`Down` in the commit message move and select text instead of paging message history (#15373, #15260, #15341, #15405, #15411)
- Compare worktrees keeps the file you're reading when either worktree updates instead of starting over every few seconds while an agent works (#15288)
- New worktree remembers recipe and agent only on Create, its pickers open on the checked option so Enter no longer changes your pick, the GitHub issue picker loads past the first 20 issues and no longer links the previous search's top issue when you press Enter right after typing, and Quick create no longer lists recipes that the dialog then swapped (#15393, #15434, #15312, #15380, #15365)
- Resource environments: one still used by worktrees can't be removed, the last one can, removing the default moves new worktrees to Local, an environment can't be named `local`, and switching a worktree's environment no longer carries over the old one's ready status, endpoint and ssh target (#15321, #15421, #15382, #15371)
- Recipes: running one from the canvas or dock asks first when a prompt uses a built-in variable with no value (`{{issue_number}}` with no linked issue), import lists terminals it can't accept instead of dropping them, Save Layout captures up to 10 terminals and dev previews wherever they sit, the editor keeps a step's prompt across a type switch and an edit across a cancelled save conflict, the step picker offers every built-in agent, and the scope picker reads Team and Global (#15387, #15293, #15266, #15247, #15265, #15282, #15311)
- A malformed SVG shows "Can't preview this SVG" with Retry instead of a blank box, wheel zoom in the File Browser keeps the point under the pointer still, a failed Save in a file panel's close prompt says why with Review draft, and the worktree sidebar's empty list says why it's empty with one way out (#15347, #15468, #15276, #15358, #15426)

**Projects and settings**

- Closing Settings no longer throws away an invalid or failed edit (a bad env var name, a bad worktree path pattern): it stays open on the field in error so you can fix it or Discard; opening Settings no longer closes the Portal; the panel limit fields take what you type instead of clamping each keystroke; and Run history says when it couldn't load (#15262, #15386, #15427, #15301)
- The default Codex row in account quota reads the `CODEX_HOME` set in Codex's own environment variables instead of the app's, and setup's last step counts agents with no credentials detected apart instead of calling them ready (#15375, #15451)
- "Stop all agents" is "Stop project", with a confirm that says shells and dev servers end too; Stop clone stops only that window's clone; and after Save scratch as project the follow-up offers to open the saved project instead of deleting the scratch (#15264, #15277, #15313)
- Settings › Toolbar gains "Use this project's toolbar", reachable by keyboard and on Windows; Set up repository stays on its `.gitignore` secrets warning until you click Open project instead of moving on after two seconds, Quick Run pins show "Couldn't pin" with Retry, the crash recovery screen shows why Open log file failed, the Window Not Responding box closes when the window recovers, and on macOS the Window menu lists open windows (#15274, #15420, #15326, #15432)

**Notifications and panels**

- The X on the Portal toolbar hides the Portal and keeps its tabs instead of closing them all, a tab that can't be restored shows "Couldn't restore this page" with Retry instead of an endless skeleton, and Back and Forward are disabled when there's nowhere to go (#15256, #15290, #15464)
- Opening a notification's source marks it read, Needs attention lets go of a thread whose newest unread entry is over a day old, and rows from another project on this machine open their source, reopening the project if it's closed (#15320, #15366, #15494)
- Layout undo keeps working when a panel it captured is gone and records tab reorders within a group, tabs drag past their neighbours with animations on, and dropping a panel on the Trash pill asks about unsaved changes (#15392, #15418, #15284, #15250)

**Plugins**

- Turning a plugin off or retrying it stops at Discard changes / Cancel naming each panel with unsaved work instead of losing it, and the uninstall and update confirms name those panels too; uninstall's "Also delete its settings, connected accounts, and stored data" removes the same things for every plugin; and Update all shows "Update 2 of 5" with Stop updates (#15278, #15252, #15407)
- A plugin panel whose plugin is off or gone says why with a button to switch it back on, setting badges say where a value is kept, a secret field shows its reveal eye as soon as you type, plugin setup and task failures show with Retry, and the UI kit reports what used to fail silently, with `onReject` on `FileDropzone` and `Composer` (#15470, #15443, #15490, #15415, #15455, #15273)

**Appearance**

- Text field borders reach 3:1 on every built-in theme, diff counts and git status letters reach 4.5:1 on every surface (imported and plugin themes get derived `diff-text-insert`, `diff-text-delete` and `status-*-text` tokens), unselected radios draw as an empty ring on dark themes, search fields stop underlining queries as misspellings, and truncated button labels no longer clip descenders (#15445, #15454, #15465, #15453, #15444, #15440, #15458, #15449, #15459)
- With macOS Increase Contrast on, buttons, selects and text fields draw a visible frame, and under Windows high contrast destructive ghost buttons no longer look like Cancel; in the theme browser a filter that hides the previewed theme reverts the preview, and a Set theme that can't save says so with Retry (#15448, #15457, #15416, #15315)

**Windows**

- Live Claude Code panes are no longer demoted to plain terminals mid-turn after a tool call, and most new panes, which until now never got agent detection, get it (#15516)

### Performance

- Launching a batch of agents no longer waits 2.5 s per pane on panes that aren't on screen (13 through `agent.launch` took about 40 s) (#15368)

## [0.47.1] - 2026-10-29

A patch for three rough edges in 0.47.0: a dictation cleanup that wrote an agent command or skill streamed in and then snapped back to the raw words, the dictation caret took width and pushed the text after it aside, and Canopy's All hosts view warned about every host that was simply off.

### Bug Fixes

- Dictation cleanup lands exactly as the model writes it: a passage cleaned into an agent command or skill ("Okay, go ahead and use the github create issue skill to create a new issue for this." becoming `/github-create-issue to create a new issue for this.`, or "a design review workflow" becoming "a /design-review workflow") no longer streams in and then snaps back to the raw words, a long dictation no longer loses every other correction over one command, and no cleanup is held back for low confidence (#15078, #15240)
- The dictation caret is one mark that takes no width: text after a mid-draft insertion no longer shifts, a line no longer wraps because of the meter, the keyboard caret no longer shows a second mark where grey interim words begin, and the "Listening…" placeholder is gone, with the meter alone at the start of an empty draft (#14942)
- In Canopy's All hosts view, a host that's off or out of range is left out quietly: no warning callout, Retry button or "Not every host could be read" header, and its agents reappear on their own when the link comes back; picking that host on its own still shows "Can't reach" with Retry (#15230)

## [0.47.0] - 2026-10-28

Dictation is rebuilt around AI cleanup that hands the agent the message you'd have typed, reading the terminal, the repository and your pauses, with Grok as a third provider and `Cmd+D` as the macOS key. Canopy reads screens on your own machine with a 21 MB open model, a global Daintree Assistant reaches every project and host, project plugins can ship whole applications, idle projects can sleep with their terminals, and Element Picker traces React, Vue, Angular and more to source.

### Breaking Changes

- AI cleanup of dictation is on by default and runs on GPT-6.1 Terra: upgrading turns it on once for every install, including ones that had it off, and moves the stored cleanup model to Terra, so with an OpenAI key each dictated passage, with the terminal, repository and draft context it reads, goes to OpenAI at about seven times Luna's cost; switch "Clean up transcriptions" off or pick GPT-6 Luna there, and either choice then sticks (#14730, #14846, #14668)
- The macOS dictation shortcut moves from `Cmd+.` to `Cmd+D` (Windows keeps `Ctrl+.`, Linux keeps `Ctrl+Alt+,`, a custom binding is kept), and the default recording mode is the new "Tap or hold": a tap keeps listening until the next press, a hold over 400 ms that heard speech stops on release; installs on Toggle move to Tap or hold, so pick Toggle again in Settings › Voice input to keep the old behaviour (#14742)
- Spoken "period", "comma", "full stop", "question mark" and "exclamation point" are no longer dictation commands, since the transcription providers punctuate on their own; say the sentence and let it punctuate, or type the mark. "New line" and "new paragraph" at the end of an utterance now insert the break instead of being dropped (#14653, #14827)
- The "Hibernate inactive projects" switch, its threshold and the `hibernation.getConfig` / `hibernation.updateConfig` actions are gone: the hourly sweep suspended no terminals but stopped background dev servers and posted "Project hibernated, 0 terminals suspended" every hour. The saved value is cleared; use automatic sleep under the renamed Settings › General › Background instead (#13898)
- The dev preview button, launchers and menu rows are hidden by default in projects that don't look like web apps; an open preview, a running dev server, a configured command or a toolbar pin keeps them, and Project settings › General › Features › Dev preview (Auto, Shown, Demoted, Hidden, with the reason Auto chose) or Settings › Toolbar › "Always show dev preview" brings them back (#14131)
- Element Picker is part of every dev preview instead of a built-in plugin: there is nothing to enable in the Plugin Manager, `devPreview.toggleElementPicker` replaces the plugin's `toggle-builder` command, and a leftover `daintree.sveltekit-builder` entry in the enabled or disabled plugin lists is ignored (#13886, #13890)
- Plugin manifests can no longer declare `contributes.previewTools` or `contributes.guestAdapters`; both were built-in only, and an empty array for either is now an unknown key, so remove them (#13891)
- A plugin's `agent.launch` is refused when it chooses how the agent runs (`agentLaunchFlags`, `env`, `systemPrompt`, any `presetId`, or a prompt or model starting with `-`), and plugins can no longer dispatch `agentSettings.set`; launch with `agentId`, `prompt`, `cwd` and a model name only (#13856)
- A plugin command whose `category` is a built-in Command Palette group id or longer than 40 characters now fails to register, so give it your own label; plugin commands get their own palette group under the plugin's name, with `category` as the row sub-label and palette-only `when` and `enablement` clauses (#13981)

### Features

**Voice**

- AI cleanup returns the message you'd have typed: filler, tics and false starts go, run-ons split, a pause between sentences becomes the break and a counted-out list gets one item per pause, spoken paths and flags are written out, an issue number read in parts ("PR 149 20") joins as `#14920`, and a name spelled out or shown in the terminal fixes the word that misheard it, while every request stays in your words; "um", "uh" and "erm" come off before it lands when you dictate in English, cleanup or not (#14867, #14884, #14924, #14910, #14918, #14831)
- Cleanup reads context to settle a misheard word: the target terminal's last 150 lines with secrets stripped, the last few prompts sent there, Claude Code's last reply, the repository and the worktree's issue or PR title, and the draft around a passage dictated mid-sentence; context is evidence only, never words to add (#14790, #14866, #14868, #14909, #14913)
- Dictation recognises the names around it, spelled as Daintree shows them: the repository's packages, folders and dependencies, your hosts, projects and worktrees, identifiers from the branch's commits and uncommitted edits ("voice recording service" lands as `VoiceRecordingService`), and the target agent's commands and skills, so "slash review the last commit" writes `/review the last commit` and a skill named mid-sentence becomes `/design-review` in Claude Code or `$design-review` in Codex (#14732, #14750, #14833, #14892, #14906, #14755, #14822, #14914)
- Pressing Enter while dictating waits for cleanup before sending, shown as a thin bar along the composer's foot; a second Enter sends as it stands and Escape calls the send off. Cleanup streams its corrections over the passage as it writes, and long dictations are cleaned in chunks while you talk so a stop has only the last stretch left (#14814, #14812, #14895, #14917, #14837, #14843, #14934, #14876, #14907)
- Clicking the toolbar mic during a dictation opens a control panel naming where the words are going (click to jump there), the level, clock and auto-stop countdown, the newest words, and Stop and send (`Cmd+Shift+Enter`, `Ctrl+Alt+D` on Windows, `Ctrl+Shift+Alt+.` on Linux), Pause and Stop and return; dictation is one session across every window, project and host, and stopping with the dictation key brings its pane back to the front with the caret after the dictated words (#14922, #14923, #14929, #14858, #14919, #14835, #14844)
- Dictation writes at the composer's caret instead of the end of the draft, replaces a selection, and shows its own caret as a thin level meter, so you can dictate into the middle of a prompt; starting dictation moves the keyboard to the pane's hybrid input so Enter sends what you said (#14747, #14935, #14936, #14938, #14808)
- Ending with "send it" stops and sends through the same path as Enter, "scratch that" on its own takes back the last utterance, and Escape twice within 4 seconds cancels the dictation and takes its words, grey preview included, back out of the draft; typed text and a dictation you edited are never touched (#14743, #14815, #14836, #14748, #14717, #14825, #14930, #14940)
- Rewrite selected prompt text by voice: select text in an agent's composer, press `Cmd+Shift+Alt+.` (`Ctrl+Shift+Alt+.` on Windows, `Ctrl+Shift+Alt+,` on Linux) and say what to do ("make this shorter"); the result replaces the selection as one undo step and keeps paths, URLs and flags intact (#14749)
- Settings › Voice input › Manage dictionary lists pending suggestions, then each term with what it was heard as and where it came from, with edit, remove-with-Undo and bulk import of `heard -> Term` pairs; "heard as" rules rewrite dictated text on every provider, after a send that fixed a mishearing the composer offers `Learn "Zustand" for "zoo stand"?`, and each project keeps its own vocabulary, in `.daintree/settings.json` when its settings live in the repo (#14728, #14683, #14737, #14726, #14725, #14735)
- Grok (`grok-voice-transcribe-2.0`) joins OpenAI and Deepgram as a transcription provider, picked from a dropdown with each provider's logo; with Deepgram or Grok transcribing, Settings › Voice input asks for the OpenAI cleanup key separately, dictation works with no OpenAI key when cleanup is off, and the privacy note now says Deepgram may keep audio to improve its models (#14839, #14816, #14789, #14878)
- "Recover a recent dictation" in the palette searches the last 20 sessions, including ones that ended on an error, a closed pane or sleep, held in memory until quit; Settings › Voice input gains "Test microphone" and a "Last dictation" section showing the hints it sent; dictation can play short start, stop and failure cues (Settings › Notifications › "Play sound" and "UI feedback sounds") and stops itself after three minutes without new words (#14744, #14841, #14733, #14753, #14721, #14788)

**Canopy**

- Canopy reads agent screens on your own machine with a small open model (`daintreehq/canopy-reader-17m`, about 21 MB from Hugging Face) instead of sending them to `canopy.daintree.org`: it downloads only when you turn reading on, every file is checked against its published hash, it runs on the CPU in its own process, remote hosts read with their own copy, and Settings › Canopy › Delete model removes it. With reading off, `Cmd+E` (`Ctrl+Shift+O` on Windows and Linux) still opens the inbox, ranked from Daintree's own observations (#14484, #14492, #14528)
- Canopy's host picker gains All hosts, one inbox of every host's agents with each row naming its project, worktree and host and every action routed to the host that owns the run, plus "Enable Canopy on all hosts…"; a host's terminal is sized to the Canopy pane while you read it (#14195, #14493, #14499, #14500, #14501, #14523, #14527, #14877, #14190, #14502)
- Canopy lists this machine's Daintree Assistants beside workers under an All / Workers / Assistants filter, and "Show its work" narrows to the workers an assistant started or was handed; "Find an assistant…" on the Assistant button's right-click menu works with Canopy off (#14211, #14232, #14202, #14224)
- The inbox opens with a Needs you band holding exactly what the header counts; the list stops reordering while you select, type, scroll or point into it ("Sort now" appears instead), rows are three fixed lines with the summary above the selected terminal, and "No action needed" shows only when every agent and host was read (#14533, #14542, #14861, #14881, #14526, #14530, #14560, #14532)
- Click an agent's numbered choice to answer it, and Canopy stays on the agent after you reply, with `Cmd+Enter` (`Ctrl+Enter` on Windows and Linux) sending and moving to the next; archive, read marks and closing land on a ten-second Undo line, a Trash section restores closed agents with their session, Park… and Snooze… work from the row menu, and the dictation key dictates into the selected agent's reply (#14521, #14882, #14522, #14908, #14916, #14529, #14524, #14813, #14840)

**Assistant**

- Global Daintree Assistant: one assistant for every project, picked with the Project / Global switch in the Assistant panel or "Open global assistant" on the toolbar button's right-click menu; it starts only on "Start global assistant", survives closing or evicting a window, shows the same session in every window with Take input to type from another window, and reaches projects here or on a remote host through `host.list` and `host.call` (#14189, #14203, #14480, #14485, #14539, #14555, #14559, #14465, #14561)
- The global Assistant can prompt, press keys in and interrupt agent terminals it didn't start, in any project on this machine or on a host with assistant control on, and any assistant can answer another assistant's permission prompt; each write is refused if the run changed or someone typed there since, `terminal.sendCommandMany` can address assistants, and `host.call` accepts `local` for this machine's other projects (#14562, #14557, #14553, #14081, #14481)
- `host.call` with `throwaway: true` runs a short-lived agent CLI on any host or this machine with no project or window (`throwaway.launch`, `status`, `output`, `sendCommand`, `sendKeys`, `close`), visible only to the launching session and killed after 5 minutes by default (#14449, #14450, #14451, #14452, #14464)
- `host.list` reports why a host is down, its build, installed agent CLIs, capacity (cores, memory, sample age) and with `includeAgents` the workers and assistants running there, paging projects past 50; `host.watch` wakes a waiting Assistant once when a host reconnects or frees up, and `host.ensureProject` finds or clones the project on a host and, when asked, makes the branch's worktree (#14469, #14470, #14471, #14175, #14187, #14478, #14466, #14477, #14185, #14479)
- Projects can ship up to four starter prompts in `.daintree/assistant/starter-prompts.json`, shown as cards when the Assistant has no session (#13989)

**Remote Hosts**

- Settings has a machine picker: from a local window, change a paired host's Work settings (agents, environment, terminals, restore, resource monitoring, idle projects, Canopy) with no project open there, and the Assistant can change a host's Canopy, default and assistant agent and idle-terminal notice settings through `host.settings`, each change approved in a dialog; "Copy settings to several hosts" previews per host, each host's page gains Sessions (who drives each project, who is attached, recent drops and refused handshakes), and once you use hosts every section names the machine it lives on (#14758, #14209, #14734, #14049, #14720, #14746, #14752)
- Notification choices, toolbar agent pins, the terminal grid layout, the hybrid input bar, scrollback and performance mode follow this Mac instead of each host, so a host window behaves like a local one; existing pins migrate unchanged (#14756, #14759, #14718, #14715)
- An agent waiting on another host pages you: with no Daintree window focused or showing that host, a native banner titled with the host's name plays this machine's waiting sound, and the banner or the toast's Go to terminal switches host and focuses that agent; `host.switch` takes optional `projectId` and `terminalId` (#14632, #14594)
- Picking another host lands on its copy of the project you're looking at; the sidebar's "On other hosts" becomes "<Project> across hosts", listing This Mac beside each host that holds the project with its asking, working, quiet and unread counts, and the project switcher's Other hosts band and the overview's All hosts list open a host's worktree by branch with its most urgent agent focused (#14578, #13951, #14439, #14708, #14575, #14579)
- Host capacity reads as capacity: memory as used / total, CPU as busy cores ("6.4 of 14 cores"), memory pressure, load, core clusters and swap activity, with macOS file cache no longer counted as used; the new-worktree Host picker ranks by free cores and memory and says whether each host has the project, and each Hosts card opens that host's Processes view (#14147, #14204, #14136, #14180, #14181, #14577, #14176, #14151)
- "Answer from another device" reaches agents waiting on connected hosts, listed by machine with each key held to that host's drive lease, and the device page says since when it couldn't reach Daintree instead of leaving stale cards answerable (#14050, #14279, #14280)
- In an ssh window, a host file can be saved here from the file panel, file browser and diff panel ("Save to this Mac"), and clicking a path outside the project in a terminal (an image an agent left in the host's temp folder) opens it in the viewer (#13995, #14498)

**Terminals and agents**

- "Restart on preset" in the pane menu and on the rate-limit chip moves an agent pane onto another preset of the same agent after a confirm, and a custom preset's fallback chain can "Fall back on usage limits" (off by default); connection and sign-in fallbacks, which never fired before, now work, and orchestrators get `terminal.restartOnPresetOwned` on the Core and External tiers (#13754, #14402, #14403)
- Settings › CLI agents › General › Input › "Focus first" (Hybrid input or Terminal) alone decides where switching to an agent pane puts the keyboard, sending from the hybrid input returns to the terminal when set to Terminal, `Cmd+Alt+E` (`Ctrl+Alt+E` on Windows and Linux) moves between them, and first-run setup asks once (#14751, #14731, #14757, #14941, #14754, #14764, #14883)
- The composer has undo, `Cmd+Z` / `Cmd+Shift+Z` (`Ctrl+Z` / `Ctrl+Y` on Windows and Linux), stepping through typing, dictated utterances and chips, with words an AI correction changed underlined for 5 s; typing `#` opens the project's open issues and pull requests, and on GitHub a `#N` in the draft shows its state and title on hover while the agent still receives `#N` (#14713, #14904, #14880, #14862, #14863)
- The quick switcher (`Cmd+P`, `Ctrl+P` on Windows and Linux) lists every open panel by recency, not only terminals, and reveals one even behind a maximized neighbour (#13862)

**Memory and stability**

- Automatic sleep can include background projects with terminals: turn on Settings › General › Background › "Close idle projects automatically", then "Include projects with idle terminals", and pick "Sleep after" (1 to 8 hours); a project sleeps only when its agents (Claude Code for now) sit at a prompt and will resume their exact conversation and nothing is running, typed, set up or pending, memory pressure runs the sweep early, biggest first, and "Never sleep automatically" in a project's switcher menu opts it out (#13946, #14039, #13999, #14002, #13903, #14010, #14135, #14003)
- Sleep project, Sleep idle projects and Restart project… are palette actions; Restart project sleeps the project on screen and reopens it with its saved layout and a fresh workspace host, leaving other projects running (#14057, #14233)
- A cached project view nobody has shown for an hour is released even when memory is fine, unless an assistant, MCP session or keep-resident grant holds it, and Settings › Panel grid › "Cached project views" now caps views across all windows; a terminal hidden for 10 minutes keeps only its last 200 lines in the window and refills when shown, and Portal tabs hidden for an hour are released and rebuilt with logins intact (#14229, #14242, #14236, #14246, #14231, #14554, #14543)
- Launching an agent during a system memory episode shows a grid bar with the readings ("Swap is 91% full… 9 agents were running on this host"), once per episode and never holding the launch (#14310)

**Worktrees and files**

- Review Hub can mark a worktree reviewed at the exact commit, index and working tree it showed: "Reviewed 2h ago at a1b2c3d · 3 commits, 5 files since", a Since review mode with diffs against the reviewed version, and "Changed since review" on the card; it works on Remote Hosts and `worktree.openReviewHub` takes `mode: "since-review"` (#14740, #14761, #14765, #14662, #14682, #14684, #14723)
- Review Hub shows the worktree's linked issue and, for each terminal, the prompt its agent was launched with and its last hand-back with Go to terminal (#14642, #14893)
- The Review Hub PR checks popover can arm GitHub auto-merge ("Merge when ready"), joining the merge queue where the branch uses one, or merge a ready PR at once, after a confirm naming base, head and commits (#13838)
- Linear ships as a built-in issues provider (off by default; enable it in the Plugin Manager, add a Linear API key, choose Linear as the project's Issues provider and set the Linear team key): `ENG-42-fix` branches link to the issue, and the New Worktree dialog and toolbar pick and count its issues (#13755, #13837)

**Projects and settings**

- A project can use its own theme from Project settings › General › Theme, kept on this device, and a repository can suggest one through `theme` in `.daintree/project.json`, applied only if you choose Use theme (#14020)
- Project settings › General › Features sets per project whether a built-in surface is shown, demoted or hidden: the forge stats pill, Quiet git detail on worktree cards, and toolbar buttons ("Use this project's toolbar" on the toolbar's empty-space menu), with launcher groups in the Launcher section below it; a repo can suggest levels in `.daintree/presentation.json`, which change nothing until applied (#13859, #13905, #13948, #14041)

**Dev preview**

- Element Picker traces React 19 picks to source: the component chain with render parent and owner apart, and the element's, call site's and definition's file and line mapped through the dev server's source maps, marked verified only when the file on disk matches; Next.js 16 server components show in the chain (#14066, #14014, #14012, #14005, #14038, #14054, #14119)
- Element Picker reads Vue 3 and Nuxt, Angular, Preact, Astro and plain Svelte pages, taking lines only from stamps the project already emits and checking each against the file; a Solid, plain HTML, Lit or production page still gets selector, markup and styles, with the picker saying what it can't see (#14040, #14036, #14037, #14027, #14021, #14078, #14013, #14015, #14120)

**MCP Server**

- With no window open on a project, `host.call` and MCP clients get `slashCommands.list`, `workspace.list`, `actions.getContext`, `recipe.list`, `agent.listPresets`, `agent.listModels`, `worktree.waitForPullRequest`, `agentSessionHistory.list` and `git.getProjectPulse` instead of `NO_FRONTEND_ATTACHED`, and project rows add `frontendAttached` (#14148, #14172, #14556)
- `terminal.list` and `terminal.info.get` report how restore brought a pane back in `restored`, `terminal.info.get` answers for held panes, and the `terminal.close` family returns each pane's `processes` with when its 20 s trash window ends (#14124, #14486)
- `host.call` takes `newCallId`, so a caller that lost the answer can resend and get the original result without the call running twice (#14244)

**Plugins**

- Project plugins can ship an application: a top-level `application` with a Home view beside or instead of the grid, sidebar and settings views with back and forward, a welcome tour offered once, a default layout for the first open, and payload and `schemaVersion` checks before any code runs (#14130, #14152, #14188, #14197, #14153, #13936, #14058)
- A project plugin can take over surfaces after asking once per project: sidebar views beside Worktrees, the New worktree flow and the default editor for its files, each with a reset in Project settings › Plugins ("Set up by plugins", and "Sidebar" for the default view); installed and project plugins can contribute file editors offered as "Edit with…" (#13947, #14004, #13975, #13912, #14059, #13901)
- Plugins can let Daintree handle sign-in (`contributes.account`, OAuth2 with PKCE or a pasted token, kept in the OS keychain) with several named connections picked per project, including from a window on a remote host, and a setup checklist (`contributes.setup`) shown on the plugin's panel and settings page (#13949, #14173, #14194, #14061)
- Plugin toolbar buttons gain live state, popovers and menus, and plugins can add launch entries in the dock launcher and empty canvas, named layouts, context menu items on the project pill, browser pages and file types, prompt templates in the composer's ❯ picker, `@` context providers, terminal link matchers, quick switcher search providers, project templates, a worktree setup step (recipes now wait for setup before starting an agent), worktree delete notes, advisory Review Hub checks and clickable status chips on cards and terminal headers (#13908, #13945, #13957, #13973, #14006, #14030, #13955, #13956, #13979, #13966, #14045, #14048, #14046, #14117, #14043, #14055, #13976, #13904, #13985)
- Plugin panels can report activity (working, waiting, finished, failed), drawn like agent activity but labelled "Reported by <Plugin>" and shown in attention views only behind the plugin's "Show in attention views" switch; panel badges show on dock chips, and panels can open in the dock, rename themselves and ask before closing with unsaved changes (#14034, #14064, #13961, #13906, #13900, #13984, #14133)
- Plugin agent tools: `agentMcp` endpoints split into read and write groups switched on one by one in Project settings › Plugins, a plugin can bridge chosen tools from its own `mcpServers`, recipes can require them, plugin agents get Daintree's MCP via `launchMcp`, project plugins can ship skills, and the Assistant gets a per-plugin switch and the plugin's `assistantKnowledge` (#14182, #14210, #14134, #14026, #14062, #14032, #14063)
- `instanceMode: "project"` runs an installed plugin once per project, switched on with Project settings › Plugins › "Run in this project"; plugins can call each other through typed services, wake on `eventRoutes`, track project presence, run cancellable tasks in the sidebar work readout, store large files through `host.artifacts` and play them with the kit's `MediaPlayer`, and drive agents they launched with `host.agents.interrupt`, `sendKeys` and `submit` (#14198, #14282, #14289, #14300, #14196, #14065, #14033, #14060, #14170, #14149, #14118)
- Installed plugins can contribute themes, grouped under the plugin's name in Settings › Appearance and refused if they fail the contrast check; plugin notifications name their plugin and project, with "Silence <Plugin>" undone from Settings › Notifications › "Silenced plugins"; settings search finds plugin settings, accounts and custom pages (#13950, #14031, #13987, #14138)
- The action palette asks for a small plugin command's arguments itself instead of leaving it out; project plugins can contribute recipes, tours and file decorations; `help.tour.show` opens a plugin's own tour; `contributes.elementPickerProviders` teaches Element Picker a new framework; and the UI kit adds `VirtualGrid`, `FilterBuilder` and `SavedViews`, with `MarkdownEditor` taking `fill` and a `header` slot (#13959, #14016, #13911, #13971, #14025, #14137, #14177, #14200, #14207, #14047, #14044, #14028)

### Bug Fixes

**Voice**

- Dictation rides out network drops: OpenAI holds speech through a 30-second outage, sends it on reconnect and rolls over its 60-minute limit, Deepgram reconnects instead of ending on "Connection lost", a dead socket is spotted within seconds, and audio that still can't be delivered shows as "Dictation incomplete" or "Passage not transcribed" instead of vanishing (#14671, #14681, #14824, #14829, #14821, #14834, #14820)
- Dictation no longer loses words at either end of a short dictation, in a second window, across a project switch, when a second project starts dictating, or when the key is pressed while the last one is still finishing; the key stops a running session from any view instead of starting a second one (#14676, #14677, #14724, #14661, #14680, #14736, #14823)
- AI cleanup did nothing for anyone with a sizeable dictionary, rewrote text typed or pasted during the session, and recased a dictation that finished a typed sentence as if it stood alone; dictation no longer sends secrets or other projects' terminals to the transcription provider, and voice logs no longer carry dictated text or paths into crash reports (#14658, #14673, #14710, #14665, #14654)
- Losing the mic mid-dictation keeps what was said, dictation stays on the chosen mic when a headset connects, the dropdown marks a missing mic "(not connected)", a failed start says why in a toast with one recovery action, and the key in a panel with no composer says to focus an agent terminal instead of recording into nothing (#14669, #14860, #14667)
- Deepgram dictation arrives punctuated with a live preview, spoken file references no longer fire on ordinary speech or write `@?description` on a miss, new dictionary terms are sent first, terminal words joined by cursor moves no longer reach hints glued together, Escape is no longer swallowed for the whole window, the target panel's header carries a mic mark for the whole session and paused or reconnecting no longer looks like listening, dictating into a host pane gets that pane's terminal, branch and project context, and the composer follows a long dictation's newest words (#14670, #14686, #14672, #14889, #14674, #14663, #14678, #14817, #14931)

**Canopy**

- Parked and snoozed agents no longer rank as needing you or count toward the badge, opening Canopy no longer clears the badge for asks you never scrolled to, and `Cmd+W` in an agent's pane trashes that terminal again instead of closing Canopy (#14520, #14525, #14563)

**Remote Hosts**

- Host links survive this Mac sleeping and a host stalling under memory pressure, staying connected through up to 2 minutes of quiet instead of redialling at 20 s; the banner stays quiet for 30 s while a link retries, and switching to a host whose link was down takes its own "Switching to studio-02" screen with Cancel instead of yanking focus to the host whenever it answered (#14389, #14394, #14390, #14391, #14792, #14441, #14576)
- When a host's Daintree restarts under an open window, the agent panes it ended relaunch with the cold-start resume rules instead of reading "The host no longer has this terminal"; a relaunched Shell is no longer locked out of its own host projects for 15 s, restores each window's background host projects, and reconnects on its own after a host reboot (#14201, #14435, #13963, #13998, #13969)
- After a dropped link, opens, moves and closes made during the drop are repaired, another driver's panels and drafts are read back instead of overwritten, a spawn whose reply was lost attaches to the running agent, a refused launch waits for control with Take control, other views read "X is away" with the seconds left instead of "X is in control", and the sidebar retries on its own instead of sticking on Reconnecting or "Couldn't load worktrees" (#13968, #13993, #13982, #13960, #13958, #13752, #14383, #14312, #13965)
- An unreachable host fails at ssh's 10-second connect timeout instead of hanging until the 30-second deadline, a `RemoteCommand` or `RequestTTY` in your ssh config no longer breaks connecting, Add host names the next step when ssh refuses and filters long discovery lists, setup finds Daintree.app outside `/Applications`, a crashed host's network advert is reaped, a routine update no longer downgrades a newer host, and a host asks before quitting ends attached Shells' work (#13992, #13952, #13953, #14068, #13994, #13978, #13986, #13980)
- A window only watching a project can no longer save files through plugins, run plugin commits, write plugin databases or change session history without Take control, and a second Shell can no longer type into a project another machine drives by reusing its client id (#13990, #14144, #14288, #14716, #14281)
- File drops on a host queue, retry and resume after a dropped link, SSH port forwards close with the last panel using them, `Cmd+Click` (`Ctrl+Click` on Windows and Linux) on a host's localhost link opens the host's port, host errors read as the host's own message, and Keep workspace resident, the Assistant's Open folder and the missing-CLI prompt act on the host instead of this Mac (#13996, #13997, #13954, #13750, #13962, #13974)
- Notices an Assistant armed through `host.call` survive the link expiring, host-launched agents show in `terminal.list` there, an ended host terminal can be killed, memory-leak auto-restart runs once on the host even with no window open, a recipe worktree no longer waits about 10 s, toolbar issue counts hold steady across hosts, and a different-build refusal names both builds with an Update button (#14000, #14467, #14482, #13988, #14722, #14442, #14205, #13977, #13991, #14438)

**Terminals and agents**

- Closing, restarting or quitting with an agent at an approval prompt no longer types the quit keys into it, which could approve the pending action, and Sleep idle projects leaves a project with an agent waiting on an approval, question or error alone (#13860)
- Kimi, Aider and Cursor reopen their latest conversation after a sleep, quit or crash instead of starting fresh, Qwen and Mistral fall back to `--continue` when the session id wasn't captured, sleeping or quitting a project no longer drops its plain shells from the layout, and reordering recipe steps no longer hands one step's env values to another (#14035, #13899, #14388)
- In a Claude Code pane, Option+P, Option+T and Option+O reach Claude Code instead of typing π, † and ø into the draft; Option-drag selects text in an unfocused mouse-reporting TUI; a long hybrid-input draft no longer flips between narrow and full width; and pane CPU reads in cores instead of a percentage past 300% (#14894, #14711, #14787, #14123)
- The Assistant's "Daintree confirmations" default, now "Follow agent setting", follows the agent the session is actually running, a resumed Codex conversation keeps inline mode so answers can be scrolled back, and host runbooks stay available after you connect a host mid-conversation (#14155, #14192, #14468)

**Memory and stability**

- The watchdog no longer kills Daintree and every running agent after about 120 s of silence while the machine is deep in swap from the agents' own tool trees, as long as Daintree's own footprint is under a quarter of memory, and after the watchdog or an outside kill (OOM included) restore brings agent panes back held instead of resuming them all at once and rebuilding the load that killed it (#14397, #14401)
- "Close idle projects automatically" counted idle time from when a project was opened and could close one you'd worked in all afternoon; it now counts from when it was last on screen, and the idle reminder's "Close them" is "Sleep project", keeping agents' sessions for resume (#13863, #13893)
- Memory pressure trims scrollback of terminals you aren't looking at, and agent terminals keep at most 5,000 lines, the most a restore brings back, instead of 10,000 that a restart then lost (#14235, #14225)

**Worktrees and files**

- Review Hub showed the same whole-file diff under Staged and Changes for a partially staged file and kept Viewed on a file an agent changed afterwards; each row now diffs its own side and a Viewed mark lapses on change (#14651, #14657)
- SSH fetch failures from DNS errors or timeouts no longer raise "Forge authentication failed", a real Git auth failure says it's an SSH key or credential helper problem with Retry fetch, a worktree created outside the app no longer sits on "Checking status…" for five minutes, and a guided Git init no longer opens with an empty sidebar until restart (#14227, #13767, #14226)

**Settings**

- Terminal, agent and grid settings reach every open window, cached view and attached Shell as soon as they're saved, so another window can no longer launch an agent with options you'd already changed; an imported theme's `extensions` can no longer override contrast-checked tokens, and a missing theme falls back to one of the right light or dark polarity (#14760, #14762, #14763, #13894)

**Plugins**

- Reinstalling the same plugin archive no longer turns off its granted permissions, a secret saved while a plugin unloaded could be written as plaintext, hiding a plugin in a project now hides its recipes, menu items and decorations, session trust lasts the app run, and a plugin can no longer paint warning badges on agent terminals or another plugin's panels (#14079, #14125, #13855, #13897, #13857)
- Quick picks show more than 20 items, packaging and `doctor` check every file a manifest references, plugin dispatches reach the audit log, docked plugin panels stay docked across a restart, menus and overflow summaries show plugin names instead of internal ids, and dropdowns in a dialog over a dock preview stack above it (#13865, #14132, #13861, #14011, #13895, #13896, #14223, #14384)

**Notifications and panels**

- Notifications raised while the screen was locked toasted onto the lock screen and were marked read unseen; a locked screen now counts as away, and "While you were away" reports only this window's project with each event's time (#14888, #14652, #14845)
- Deleting worktrees, importing or exporting configuration and hiding the sidebar no longer raise toasts for what you can see, a tour pauses while its project isn't shown, and the GitHub Issues and Pull Requests lists no longer fill with duplicates or go blank when a refresh races Load more (#14719, #14712, #14142, #14076, #14424)

**Windows**

- At 125% display scaling the window no longer grows a few pixels on every relaunch, and Settings › Hosts' empty row offers to add a WSL distribution (#14925)

### Performance

- Each cached project view holds about 45 MB less (183 to 138 MB measured), about 114 KB gzip less code loads before first paint, and plain shells keep a 2,000-line mirror in the terminal host instead of 5,000 (#14243, #14245, #14287, #14305, #14230)
- Dictation's audio path stays warm between presses without holding an output device open, so the keep-alive no longer switches AirPods to the call profile, and cleanup inputs load while you talk so cleanup after a stop starts sooner (#14727, #14739, #14811)
- Terminal output no longer triggers a plugin panel scan, even with no plugins installed, and the Plugin Manager is ready as soon as plugins are scanned instead of waiting on the blocklist download (#14143, #14146, #14171)

## [0.46.0] - 2026-10-21

Memory pressure stops taking agents down: the watchdog gives a stalled main process about 120 s instead of 15 s, macOS memory reads match Activity Monitor, and at critical pressure agent launches and cold project opens wait instead of piling on. Other hosts' copies of a project show beside local worktrees, Canopy opens into search, a paired device can answer a waiting agent, SvelteKit Tools becomes Element Picker for any framework, and a robustness sweep hardens git, settings persistence and crash reports.

### Breaking Changes

- Git run by Daintree no longer inherits `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_TRACE`, `GIT_SSL_NO_VERIFY`, `GIT_HTTP_*`, `GIT_CONFIG_PARAMETERS` or `VISUAL` from the environment Daintree was launched in; identity and dates, TLS CA and client certs, LFS skip, `GIT_CONFIG_NOSYSTEM` and `GIT_CEILING_DIRECTORIES` still pass (#13556, #13551, #13669)

### Features

**Memory pressure**

- At critical memory pressure on macOS, agent launches and restored agents wait in a "Waiting to start" pane, and cold project opens, new windows and host switches ask before loading; each goes ahead once pressure eases, or on Launch anyway / Open anyway (#13530, #13638)

**Remote Hosts**

- In a local project, the sidebar's "On other hosts" section lists each connected host with the same project, one row per host counting quiet, unread and working agents and naming the waiting or blocked ones; a click switches to that host and pane, and `Cmd+Click` (`Ctrl+Click` on Windows and Linux) opens a new window (#13683)
- Add host discovers NetBird peers next to Tailscale and LAN, using the peer's name when it resolves and its NetBird IP otherwise (#13681)

**Terminals and agents**

- Settings › Hosts › "Answer from another device" (off by default): a paired phone or laptop, reached through your own `tailscale serve` or `ssh -L` (Daintree listens on 127.0.0.1 only), sees a waiting agent's screen with secrets redacted and picks one of its options; pairing is by one-time code, device tokens can be revoked and the last 50 answers are logged (#13684, #13701)
- The `! <command>` suggestions Claude Code prints are clickable: a click opens a terminal in the agent's worktree and runs exactly that command; wrapped or ambiguous suggestions stay inert (#13679)
- Codex account quota shows one row per distinct `CODEX_HOME`, the default plus each Codex preset that sets its own, and one login across several homes folds into one row (#13686, #13702)
- A finished agent's cost, tokens and "Nothing to commit" share one header chip with exact values in its tooltip; Codex and Gemini token-only summaries now show, and a worktree with no git status no longer reads as clean (#13737)

**Canopy**

- Canopy opens with the keyboard in a search field and the top run selected: words narrow the inbox and archived runs by project, title, worktree, agent and Canopy's own words, then fall back to a local search of each terminal's screen and recent history; nothing leaves the machine, and Tab hands the keys to the selected row (#13696)

**Dev preview**

- SvelteKit Tools is now Element Picker and works on any framework's dev preview: a picked element sends its selector, a redacted markup excerpt, computed styles and optionally a cropped screenshot to the agent, and SvelteKit pages still trace to source; enable it in the Plugin Manager (#13685)
- "Preview endpoint" in a worktree's environment popover opens its resource endpoint in the dev preview; only private addresses (loopback, RFC 1918, tailnet `100.64/10`, IPv6 ULA) are dialled, rechecked at connect time (#13688)

**Worktrees and files**

- Project attachments: a named resource (dev server, tunnel, simulator) declared under `attachments` in `.daintree/config.json` with attach, detach and status commands, held by one worktree at a time; attach, move, detach or check it from the card chip or Runtime › Attachments, and deleting the holder detaches it first (#13703)
- The file viewer's Source strip leads with the highlighted language and reports the real encoding (UTF-8 with BOM, Not valid UTF-8) and line endings (CRLF, CR, Mixed) instead of always "UTF-8" (#13736)

**MCP Server**

- `agent.launch` takes `location: "background"`, starting the agent parked with its PTY running and never mounted (#13661)
- `terminal.placeOwned` moves a panel the calling agent owns between background, dock and grid without taking focus, opening the dock popover or un-maximizing a neighbour (#13662)
- `project.runCommand` moves from the Full tool set to Core, the default; only the Daintree Assistant can call it, locally or through `host.call` (#13715)

**Plugins**

- `host.setWorktreeCardStatus` shows a short status chip under an expanded worktree card's header, one per plugin, limited to the plugin's own project (#13704)
- Plugin agents declare session resume with a `resume` block (`session-id` with an id pattern, or `project-scoped`) and resume after restart like built-in agents (#13687)
- Forge plugins can declare an issues-only provider (`roles: ["issues"]`, no git remote needed), and Project settings › Code forge › "Issues provider" lets a project take its issues from it while PRs and CI stay with the code forge (#13700)

### Bug Fixes

**Memory and stability**

- The watchdog waits about 120 s instead of 15 s before killing a stalled main process when memory is under pressure, its pings arrive late, or (Windows and Linux) under 5% of memory is free; the kill took the pty-host and every running agent with it (#13528, #13636)
- On macOS, terminal and Daintree process memory is read as physical footprint, the figure Activity Monitor shows, instead of resident size; the GPU process is still scored and badged at its resident size (#13526, #13637)
- The system memory notice escalates as pressure worsens and stays up through escalations, names Daintree's heaviest projects and its own memory, and "Show memory use" opens Why-slow with the top projects by terminal memory (#13529, #13639)
- Long terminal lines with no newline, a remote link's reassembly buffer, GitLab caches and completion discovery no longer grow without bound, and diff and file previews stop at their byte budget while still reading (#13591, #13594, #13597, #13602, #13592, #13593)
- Diagnostics bundles exported after a crash include the crash record, when it happened, and what was blocking input if a window went unresponsive (#13527)

**Security and privacy**

- Crash reports strip emails, URL paths and query strings, SSH remote owner/repo names and home-folder names before sending; Settings › Privacy & data lists every breadcrumb kind sent and discloses the approximate city and country Sentry derives from each report's IP (#13541, #13540)
- Dev preview's browser sign-in only completes on its own callback; stray, forged or malformed local requests are refused without using up or cancelling the flow in progress (#13547, #13549, #13548)

**Projects and settings**

- An unreadable project settings file is no longer saved over with empty settings (dev preview shows "Couldn't load project settings" with Retry), recipe edits abort rather than overwrite an unreadable recipe, and reads wait for queued saves (#13574, #13552, #13553)
- A slow project state read can no longer overwrite a newer save, and a failed settings save no longer leaves its notification overrides in effect (#13575, #13585)
- Project settings › Automation › Shell arguments keep arguments with spaces and empty arguments across a save, and importing `.env` text treats `KEY= # comment` as an empty value (#13563, #13571)
- Detected Yarn scripts run as `yarn run <script>`, and `devcontainer.json` with comments or trailing commas is read, with an array-form `postStartCommand` keeping its argument boundaries (#13567, #13569, #13568)
- A local-storage read error warns that persistence is off instead of silently going memory-only (#13590)
- A main-process error toasts and opens the Problems dock only in the project view you're looking at, instead of in every open project (#13711)
- With "Close idle projects automatically" on, a project you return to while it's closing stays open and keeps its plugins (#13570)
- The project switcher's Enter hint follows the modifiers actually held (#13584)

**Git**

- Branch comparison and the conflict panel keep file names with trailing spaces, tabs, quotes, backslashes or newlines exact, and on macOS and Linux a backslash in a file name is kept literally in the file tree and Git views (#13572, #13607, #13562)
- Added and untracked symlinks diff as their link target, as git does; dangling links and links to large files no longer fail (#13573)
- Committing a staged submodule add or update no longer fails the conflict-marker preflight (#13606)

**Terminals and agents**

- Agent panes keep Daintree's and plugins' MCP tools for the pane's whole life: Codex no longer loses them after 30 idle minutes, and a client at the 8-session cap retires its oldest session instead of getting a 429 (#13635, #13531)
- Panels sent to the background stay there across a view reload, eviction and restart, and stay asleep on worktree switch (#13661)
- Kiro panes resume their session on restore and restart (#13687)
- The subagents popover is a list with a page per child showing status, role, model, and the task and reply as Markdown with Copy; a filter appears past 8 children, and Escape steps back (#13739)
- The missing-CLI gate names what the probe saw ("Codex found only in WSL", "Running Gemini was denied") with one primary action per state, and wraps install commands instead of truncating them (#13728)
- The rate-limit chip reads "Rate limit reported" and its tooltip says when it appeared and when it clears; the hand-over dialog puts its approval warning in its own callout, and the Driven by, Hibernated and rate-limit chips take keyboard focus (#13730, #13726)
- Applied-patch results from the artifact overlay list only files the patch touched, and two applies can no longer overwrite each other's staged patch (#13582, #13576)
- Restart conversation after closing the only Assistant tab starts a working session instead of failing with "Workspace state is still loading" (#13544)

**Files, browser and dev preview**

- The file browser keeps working after a symlinked project root is retargeted (#13561)
- `Cmd+W` on a browser or dev preview pane that was moved to the dock or reordered closes the pane, not the window, and an open find in page resumes on the replaced page (#13634, #13565)
- Overlapping dev preview starts share one port probe, and a request whose URL resolver throws gets a 502 instead of hanging (#13608, #13550)
- Mermaid blocks say "Rendering diagram…" or why they failed, and a renderer that can't load offers Retry instead of staying pending (#13723)
- In-app browser alert, confirm and prompt dialogs use the page's origin as the title and the standard dialog layout (#13721)
- The Markdown text-size popover has a title and a "Reset to default · 14 px" button, the file tree options menu names the sort direction for the current key, and the hidden-dotfiles strip's Show is a real button (#13729, #13735, #13719)

**Remote Hosts**

- The prompt history palette in a remote project shows that project's prompts (#13587)
- Downloads from a host to FAT, exFAT and some network shares fall back to a copy where hard links aren't supported (#13558)
- A cancelled switch away from a host project is reported in the view you're still in, naming it, instead of as an app-wide error (#13713)

**Worktrees**

- The deleted-worktree cleanup countdown runs five times slower while the project isn't on screen, instead of pausing (#13538)
- Branch labels draw at one size with lighter glyphs and new refactor, infra, deps and backup icons, and show the full branch in a tooltip only when part is hidden; the plan-file row matches the branch line (#13733, #13732)
- Card Delete, Collapse and More buttons stay at full contrast on inactive cards and form one Tab stop, and the dev-server indicator reads `:port`, Starting or Installing, or Failed with a one-line reason (#13738, #13725)

**Canopy**

- Canopy rows always show their project line, also when the list holds one project or a row is titled after its project (#13697)

**Toolbar, menus and panels**

- Undo and redo of a layout change no longer delete trashed, dialog or non-persisted panels, or un-trash a panel closed since (#13560)
- The update toast keeps "Version X" from download to restart with a stage title and a steady progress bar, and screen readers no longer hear every percent (#13731)
- Diagnostics Logs rows sit in columns with the shared badges, plugin logs mark severity by glyph and open at the newest line, the dock's Unread popover offers Mark as read instead of Kill, and the tour invite reads "Don't show again" (#13722, #13724, #13734, #13727)

**MCP Server and plugins**

- `terminal.background`, `terminal.moveToDock` and `terminal.moveToGrid` fail an unknown or other-project id like `terminal.close`, refuse trashed, overlay and dialog panels, and return where the panel landed (#13663)
- MCP calls not bound to a project go to the window that has focus, not the last one in focus history (#13667)
- Plugin storage returns the same value before and after a reopen for top-level `NaN` and `Infinity` (stored as `null`) (#13588)

### Performance

- Commit history paging and search no longer count every revision per page (#13599)
- The file-search index survives in-place saves, and very wide directories list and poll with bounded metadata reads and about 10x less main-thread hashing (#13595, #13600, #13604)
- Concurrent commit-author avatar lookups share one forge request; providers opt in with `AvatarCapability.getCacheGeneration` (#13598)
- With Canopy reading on, far fewer background reads go to `canopy.daintree.org`: working agents, settled agents redrawing one row and unchanged busy screens aren't re-sent, and Claude Code 2.x and Gemini spinners count as working (#13695)

### Other Changes

- MCP SDK, Mermaid and `concurrently` updated to clear npm audit advisories (#13555)

## [0.45.0] - 2026-10-19

Assistant control across machines is rebuilt around `host.call`: the Daintree Assistant calls a remote host's own MCP tools directly and reaches other assistants through the ordinary terminal tools, replacing 0.44.0's inbox, and a host with no Daintree window open now runs the whole loop. Agent panes can be held on restart or resumed on focus, plugins gain actionable notifications, toolbar badges, context keys and dialog panels, and a design pass tidies file previews, the composer and the toolbar.

### Breaking Changes

- 0.44.0's assistant messaging tools are retired: `host.sendMessage`, `host.listAssistants`, `host.listTasks`, `host.getTask`, `host.cancelTask`, `host.readQuota`, `host.startAssistant`, `assistant.getInbox`, `assistant.reply` and `assistant.sendMessage` give way to `host.call` and the terminal tools, and exchanges still open from 0.44.0 end visibly as `messaging_retired` (#13514)
- The per-host messaging and start-assistant switches fold into one "Let the assistant work on this host" switch, with "Let other machines' assistants work here" on the host; an explicit opt-out on an ssh host carries over (#13499, #13514)

### Features

**Remote Hosts and the Daintree Assistant**

- `host.call` lets the assistant run a remote host's own MCP tools; each call passes the host's tier, grants and audit, writes run only in the asking Shell's driving view (otherwise `DRIVEN_ELSEWHERE`), and a relayed delete is confirmed in the Shell's own window (#13499, #13510)
- A host with no Daintree window open runs the orchestration loop itself: launching agents, terminals, worktrees and deletes work headless, and a later view picks up the same panels (#13498, #13510)
- A host can start its own assistant with no view, and a window that opens there adopts it and hands it back without ending it (#13512)
- Assistants reach other assistants with `terminal.sendCommand`, `getStatus`, `waitUntilIdle`, `notifyWhenIdle` and `readLastMessageOwned`, plus new `assistant.list`, `assistant.start` and `agent.readQuota`; assistant terminals stay invisible to every other caller (#13514)
- `terminal.notify` and `terminal.notifyWhenIdle` work through `host.call`: the host's idle notice is typed into the pane that asked, best effort, held across a dropped link for 10 minutes (#13508)
- `project.runCommand` (Daintree's own assistant, Full tool set) runs one non-interactive command in the project or a worktree and returns its exit code and output tail (#13498)

**Terminals and agents**

- Settings › General › Startup › "Resume agents after restart": Always, On focus (a held pane resumes when you look at it) or Never; held panes stay held across a second restart (#13518)

**Projects**

- `Cmd+Click` (`Ctrl+Click` on Windows and Linux) on a project in the project switcher opens it in a new window, like `Cmd+Enter` (#13525)

**Plugins**

- `host.notify` raises notifications with up to two action buttons that run the plugin's own actions; OS banners need the `notification:os` capability and the user's "Allow OS notifications" switch in the Plugin Manager (#13519)
- `host.setToolbarButtonBadge` badges a plugin's own toolbar buttons, on the tray, the overflow menu and promoted buttons (#13517)
- `host.setContext` publishes namespaced context keys that keybinding and context-menu `when` clauses can read (#13520)
- `panel.openPluginPanel` can present a plugin panel as a sized dialog, with `toggle` to close it again (#13515)
- `host.dispatch("terminal.close", …)` with project targeting closes a terminal in a project with no live view (#13516)

### Bug Fixes

**Terminals and agents**

- The composer's attach, stash and mic buttons sit beside the last line of a wrapped draft when there's room, instead of taking a row of their own (#13466)
- Plugin input sent to the active agent, CopyTree injection and `action.repeatLast` can no longer reach the Daintree Assistant's terminal (#13497)
- The selected-path menu says Reveal in Finder, Show in Explorer or Show in folder (Copy host path over SSH) instead of "Open folder" (#13472)
- The paused-output tooltip names the pause instead of "Buffer overflow", and the CPU sparkline's over-one-core stretch draws at the solid line's weight (#13485, #13491)

**Files and previews**

- Inline video previews fit small panes, the narrow audio player keeps its play button reachable, and the PDF loading frame fills its pane (#13474, #13488, #13486)
- The HTML preview fallback has a View source button, and the Markdown loading placeholder sits where the document lands (#13482, #13471)
- The diff change stepper's arrows hold still as the counter gains a digit (#13470)

**Worktrees**

- The Create worktree dialog's branch switch reads New | Existing, and its footer gives a long new branch name the larger share (#13478, #13489)
- Commit avatar initials are readable at 16px and in light themes (#13487)

**Toolbar, menus and panels**

- The forge status stripe is its own bar with no flash after each refresh, and quota resets pick out the countdown and name the day (#13481, #13490)
- The application menu on Windows and Linux opens the same 4px below its button as the other toolbar menus (#13479)
- Fleet chip worktree dots no longer draw a mismatched ring (#13476)
- The Canopy inbox no longer scrolls sideways when a row's meta line is long (#13524)
- A restored Portal tab's skeleton looks like a chat, the clear-logs confirm leads with what gets cleared, the memory-pause hint works for keyboard focus, and SvelteKit Tools property rows keep their controls whole (#13475, #13477, #13484, #13483)

### Other Changes

- The retired Daintree Assistant CLI is removed; a saved assistant preference that still names it is cleared (#13513)

## [0.44.0] - 2026-10-17

Remote Hosts ships: a window can drive another Mac or Linux machine's Daintree over ssh, or a Linux Host in a WSL 2 distro on Windows, and the Daintree Assistant can hand work to the assistants running there. Canopy arrives as an opt-in inbox of every agent ranked by what it needs from you, agent hand-backs are tracked as read or unread instead of counting as waiting, and Linux gains arm64 builds and a self-updating `.deb`.

### Breaking Changes

- Linux: the `.deb` needs glibc 2.34 or newer (Ubuntu 22.04, Debian 12, RHEL 9 and later) (#13247)
- Linux: cookie encryption is off, which removes the keyring password prompt at startup; existing users sign in again once to sites in browser panels (#13247)

### Features

**Remote Hosts**

- A window can attach to another machine's Daintree over the system `ssh`: terminals, git, worktrees, agents, plugins and MCP run on the host while this machine draws the UI, and terminal streams resume with replay after a dropped link (#11158)
- Settings › Hosts adds a host from Tailscale or Bonjour/Avahi discovery or an SSH target, installs or updates the matching build (Shell and Host run the same one), and turns on Host mode with start at login (#11158, #13294)
- Windows drives a Linux Host in a WSL 2 distro: Add host lists this PC's distros, Reveal in Explorer goes through `\\wsl.localhost` and Open in editor uses VS Code's WSL remote (#12830)
- Hosts are dialled on demand and released after 5 idle minutes, and updating a host first lists the terminals and Shells the restart will end (#13288)
- Switch host (`Cmd+Alt+U`, `Ctrl+Alt+U` on Linux) opens a recency-ordered palette with each host's agents, load and round trip; a slow switch shows progress with Cancel and holds typed input (#13268, #13329, #13308, #13311)
- Remote windows show an `SSH ·` or `WSL ·` host chip with the link's round trip, and a host tag in the Worktrees header (#13302, #13312, #13413)
- The project switcher lists other hosts' projects; opening one matches it by repository or clones it, and an unpushed branch can be pushed to its upstream before it continues there (#13290, #13286)
- One screen drives a host project at a time; other screens watch read-only, following the driver's panels, navigation, drafts and terminal grid, with Take control to switch (#13280, #13281, #13282, #13283, #13285)
- Drops, pastes and clipboard images upload to the host, host files open in a host-scoped picker and viewer, and host dev servers forward to this machine's browser panels (#11158, #13296)
- The Hosts overview shows per-host CPU and memory, agent CLIs, plugin parity, forwarded ports and least-loaded worktree placement, and fleet broadcast reaches agents on other hosts (#11158)
- Copy settings sends this computer's portable settings to a host by category with secrets withheld, shows drift since the last copy and can undo it (#13346, #13347)

**Canopy**

- Canopy, an inbox of every agent terminal across projects ranked by what each one needs from you, opens from the toolbar or `Cmd+E` (`Ctrl+Shift+O` on Windows and Linux) (#13220)
- Opt-in and free during the beta: nothing is read until you turn it on, then each agent's screen, recent scrollback, title and state go to `canopy.daintree.org` after key and password redaction (#13220)
- The inbox shows the selected agent's live terminal with one-key answers to permission prompts, a reply composer, read/unread, archive, rename and trash with undo, and pages you when an agent asks for something (#13220)
- With a remote host added, a host picker reads that host's Canopy, and you can watch and type into its agents and act on its runs (#13385, #13386, #13387, #13388)

**Fleet and attention**

- Agent hand-backs stay unread until you've looked at the pane, with Mark as read / Mark as unread in the terminal context menu (#13233)
- A handed-back agent draws a neutral unread disc, then a finished ring, instead of the amber waiting circle; amber now means an approval, question or error, and every state glyph shares one ring (#13235, #13271, #13320)
- The dock gets an Unread pill beside Waiting, and Waiting holds only agents asking for something (#13451)
- Agents can be parked and unparked from the terminal context menu, with a note and an optional release gate, or in bulk from a worktree card's Sessions submenu (#13236)
- A "Has an agent" filter narrows the worktree sidebar to worktrees with an agent terminal (#13232)

**Daintree Assistant**

- On macOS and Linux the assistant can run work across Remote Hosts: `host.*` tools read each host's projects, assistants, tasks and Codex quota, and on the Full tool set `host.sendMessage` delegates to a host's assistant and checks its reply (#13336, #13389, #13411)
- Host assistants message back with `assistant.getInbox`, `assistant.reply` and `assistant.sendMessage`; exchanges survive a dropped link or a restart, and the Hosts overview lists them (#13331, #13333, #13334, #13335, #13337, #13338, #13340)
- Messaging between machines is on by default for ssh hosts, with per-run and per-host switches; `host.startAssistant` needs its own per-host opt-in (#13339, #13441, #13389)
- Sessions can start on any installed assistant-capable agent, not only the default, from "New session with <agent>" (#13442)
- Each session tab's context menu has Restart conversation for that tab's lane (#13440)

**Projects and worktrees**

- Project groups and archive in the project switcher: named, reorderable groups, and an Archived section that drops out of the Welcome screen's recents (#13393)
- Worktree cards take a colour label and a custom title, searchable in the sidebar, overview, palette and pickers (#13408, #13409)
- 25 recognised branch types, 13 of them new, each with its own icon; agent namespaces group under Agents and bot branches under Dependencies or Releases (#13390)
- The bulk worktree dialog's issue mode has a Base picker (#13394)

**Files and panels**

- Changed-file rows and open files get the file tree's context menu, and selected text or an editable field gets a native Cut, Copy, Paste and Select all menu (#13423)
- Discard changes and Delete file in file row menus, behind a confirm; deleted files go to the OS Trash (#13424)
- Non-terminal panels open the panel context menu only from the title bar, so a right-click in the body no longer covers your work (#13422)
- The agent composer has a selected state, with the accent outline only while it has the keyboard (#13293)

**Plugins and MCP**

- Plugins can declare parameterised SQL queries under `contributes.databases[].queries` that the host serves as agent tools: reads by default, single-statement writes at Read and write access, with typed params checked before the SQL runs (#13449, #13450, #13455)
- `host.restartWorker()` lets a plugin restart its own worker, at most once every 30s (#13410)
- `plugin.capturePanel` (Full tool set) returns a PNG of a live plugin panel plus its recent console warnings and errors (#13384)
- `agent.launch` says why it didn't spawn in `spawnStatus` and returns a `panelLimit` snapshot; `terminal.list` reports panel headroom (#13382)
- `agent.listModels` returns each agent's model ids and names (#13437)

**Linux**

- Linux arm64 AppImage and `.deb` builds with their own update feed (#13253)
- `.deb` installs auto-update through one polkit prompt and add a `/usr/bin/daintree` CLI; the AppImage runs without libfuse2 and gets differential updates (#13247)

### Bug Fixes

**Fleet and attention**

- Hand-backs no longer count as waiting in the window title, macOS Dock badge, waiting pill, tab and dock highlights or launcher pips (#13271)
- The sidebar's Working, Attention and Finished buckets, Pilot and the project switcher's counts all come from the same fleet bands; agents at a plain prompt no longer fill Attention (#13234, #13237, #13238)
- Agent states use one vocabulary: "Completed" becomes "Finished" and "ready for review" becomes "unread" (#13271)
- An unsent composer draft keeps the agent in directing instead of dropping to waiting during a pause (#13272)

**Terminals and agents**

- A file dropped on an agent pane lands where the keyboard is, like a paste, and a notice offers insert or copy if the pane changed before it landed (#13275, #13327)
- The slash-command picker opens only in the composer that asked for it, instead of in every agent pane (#13251)
- The terminal find bar draws the current match distinctly and stops sliding as the count changes (#13263)
- Assistant-launched Codex panes no longer override your Codex default with `--model gpt-6-sol`; the Codex model picker lists what the installed CLI reports, and Gemini offers the CLI's `pro`, `flash` and `flash-lite` aliases (#13437)
- Composer attachment chips share one hover card with a visible remove control (#13397)
- Codex's Find session list tells apart sessions that open with the same words (#13403)

**Daintree Assistant and MCP**

- The assistant can read the last message of panes it launched again, a regression in 0.43.0 (#13439)
- Notices to an idle orchestrator pane are retried on a backoff instead of waiting for a pane event that never comes (#13405)
- Routed MCP dispatch into a cached project view sees worktrees created since it was cached (#13348)
- The assistant's agent and the default agent travel with settings export and import (#13345)
- A narrow pane that wraps prose onto a line starting with a question word no longer reads as asking a question (#13389)
- A non-force `worktree.delete` re-reads status before refusing a just-cleaned worktree as dirty (#13389)

**Keyboard**

- Colliding defaults moved: Send selection to another terminal is `Cmd+K Cmd+I`, Kill all armed terminals is `Cmd+K Cmd+Shift+K` and Next waiting dock agent is `Cmd+K Cmd+/` (#13299)
- User rebinds beat plugin bindings, a focused portal page gets `Cmd+W`, `Cmd+T` and tab switching, and Escape in the review commit box no longer drops the draft (#13299)
- `Cmd+Alt+N` and `Cmd+Alt+I` work outside a terminal on macOS (#13270)
- Switch to last workspace (`Cmd+Alt+=`) follows its configured binding (#13308)
- The shortcut reference lists every custom key, and Escape clears a typed search before closing it or the theme picker (#13248, #13264)

**Projects, worktrees and review**

- Opening a project that another window keeps cached opens it where you asked, instead of switching the other window to it (#13274, #13291)
- Create worktree from a PR pins the base to the PR head, and the prompt field is hidden when the recipe already starts an agent (#13260)
- Review & commit lists stash-pop conflicts with Open, Mark resolved and take-side actions, the push confirm lists what it will publish, and Retry re-runs the failed action (#13258, #13246)
- The PR CI badge no longer shows the previous commit's result after a push (#13399, #13400)
- The repository command approval dialog groups commands into Setup, Teardown and Resources and says when each runs (#13358)
- The agent approval dialog reads requester, action, then targets, names the approval's scope, and moves focus back to Cancel when the next request appears (#13341)

**Palettes, dialogs and panels**

- Command palette descriptions and keywords match only on the whole query, so "theme" no longer turns up "Abort Git operation" (#13255)
- The project switcher gets Shift+F10, PageUp/PageDown and IME support and fits shorter windows (#13257)
- The resume session palette and copy menu show an error with Retry when history can't be read, instead of looking empty (#13249, #13250)
- The recipe editor shows a recipe's real scope, and dialogs opened from menus return focus to the menu's trigger (#13254)
- The empty file pane's picker works from the keyboard and tells no matches apart from a failed search (#13396)
- Diff note cards stay inside their column, and wide Markdown tables scroll on their own (#13402, #13404)
- Browser address-bar suggestions keep the end of long URLs visible, the device bar wraps in narrow panes, and the portal's bulk-close confirm lists each tab (#13398, #13356, #13401)
- The Run command launcher keeps a pinned command's settings and offers Retry on a failed launch (#13252)
- The memory notice's two buttons become one menu (#13229)
- Pulse health chips stay neutral unless CI is failing or alerts are open (#13326)
- The running processes dialog, dev preview console, notification archive, diagnostics and audit logs get clearer rows, labels and full values (#13343, #13266, #13256, #13355, #13406)

**Plugins**

- Upgrading a plugin or rebuilding with `daintree-plugin dev` no longer cuts agents off from its MCP tools (#13267)
- Plugin worker host calls reject with `TIMEOUT` instead of hanging forever (#13410)
- `host.git.add` and `host.db.open` validate before the consent prompt, so a call that would fail can't bank a grant (#13456)

**Windows**

- Bare executable names (git, gh, npm, node, agent CLIs) resolve only from absolute PATH entries, so a same-named file in the project can't run in their place, and agent prompts reach the CLI verbatim (#13261)
- Ctrl+V and Ctrl+C work in terminals, restored terminals open in PowerShell 7, closing a terminal no longer leaks a conhost, and process-tree kills go through one batched helper (#13261)

**Linux**

- Default shortcuts moved off the Ctrl+Alt keys Linux desktops grab: New terminal, Scroll to last activity and Open file browser are Ctrl+Shift+Alt+T, L and F, and directional focus is Ctrl+Shift+arrows (#13247)
- Agent CLIs are found without `which`, terminals no longer inherit AppImage or Chromium variables, tiling window managers get a minimum size, and the packages are about 380 MB smaller (#13247)

**macOS**

- Programs run in a terminal can send Apple Events, such as `osascript` scripting Finder, after a one-time macOS prompt instead of failing with `-1743` (#13278)

**Everywhere else**

- `daintree://` links and double-clicked `.dntr` installs reach the primary window when it has a browser panel open (#13247)
- Export Configuration carries more settings and withholds per-agent permission-bypass flags and more kinds of secrets (#13346)
- Switching the update channel no longer stages the old channel's update (#13436)
- Menu separators and icons stay visible in forced-colours mode (#13302, #13328)

## [0.43.0] - 2026-10-11

Assistant conversations now survive quit and crash and can be picked back up from a past-session picker, and Codex carries on in the same conversation after it updates itself. Panel add and close settle the grid in about 60ms, plugins can publish contextual panel menu actions and read panel focus, and scratch and non-git folder rows get the actions worktree rows already had.

### Features

**Daintree Assistant**

- A past-session picker lists the project's Claude and Codex assistant conversations and resumes the one you pick, from the header overflow, the empty state or the palette (#13206)

**Plugins**

- Plugins can publish and update contextual actions for their panel's more-menu and right-click menu at runtime, including PTY-backed panels, through `setMenuItems`, `usePanelMenuItems` or `host.setPanelMenuItems` (#13213)
- `host.onDidChangeFocusedPanel` reports the kind of panel that has focus, behind a new `panel:focus-read` capability; project plugins only see focus inside their own project (#13221)

**Workspaces**

- Scratch and non-git folder rows get a more-actions menu and a matching right-click menu with launch, open, copy and recipe actions (#13225)
- Copy context copies the workspace root in a scratch or non-git project instead of refusing with "Open a worktree first" (#13210)

**MCP**

- Notices carry the agent's handback summary and a `terminal.getOutput` pointer instead of a screen quote when the summary is complete; `replyLines` still asks for the quote (#13202)

### Performance

- Surviving panes resize straight away when a panel is added or closed: grid settle drops from 257ms to 67ms on close and from 875ms to 65ms for Codex-style agents (#13214)

### Bug Fixes

**Terminals and agents**

- When Codex updates itself and exits, the same conversation is relaunched once instead of leaving the pane at a shell, and a Codex run that exits without a resume hint stays reachable from history (#13226)
- Relative paths that start with a hidden directory, like `.github/workflows/ci.yml`, are linked in terminal output (#13216)
- Codex `$` skill autocomplete includes personal skills in `~/.agents/skills` and follows symlinked skill folders (#13209)

**Daintree Assistant**

- Assistant conversations survive quit, crash and a CLI self-exit, and are offered for resume after a restart instead of vanishing (#13205)
- Assistant guidance points to the correct Tool set settings path (#13217)

**Memory**

- On macOS, a kernel warning combined with heavy swap now counts as real memory pressure for reclaiming cached project views, and the memory notice offers "Sleep idle projects" (#13223)

**Markdown**

- The Markdown editor's Edit mode no longer fails with `z is not defined` in production builds, a regression in 0.42.0 (#13204)

## [0.42.0] - 2026-10-06

A process-hygiene release: terminals, dev servers and plugin processes are now reaped reliably on kill, quit and host crash, and a new Running processes view shows everything alive across projects, including work that outlived its terminal. The file browser viewer gains a Diff mode and a Close control, and the assistant drops its deny list and read-only posture.

### Features

**Processes**

- Running processes in the sidebar footer's resource popover lists every live terminal across projects and windows, grouped by project, with PID, member processes, CPU and approximate memory, plus plugin workers and child processes; terminals and dev previews can be killed from it (#13175)
- Processes that outlive the terminal that spawned them are tracked by ancestry and start time, listed under "From closed terminals", and can be killed; a grid-bar notice appears when new survivors show up (#13174)
- Every terminal now registers with crash-safe reaping (Windows Job Object or the POSIX supervisor), so a pty-host crash no longer leaves terminal work running, including work that reparented away (#13176)

**File browser**

- Changed files get a Diff mode in the viewer, sharing the diff pane's wrap and view-type preferences (#13195)
- The viewer has a Close control; closing a file opened from a folder listing returns to that listing (#13194)

**Daintree Assistant**

- The assistant no longer runs under a hard deny list or read-only posture: Claude can edit and use forge create/merge/delete, Copilot is no longer forced into `--plan`, and off-topic questions are no longer refused. The MCP tier and confirmation rules are unchanged (#13193)

### Bug Fixes

**Terminals and processes**

- Every launch no longer forks a second, empty pty-host, which also left subagent lookups unable to find any terminal (#13164)
- Terminal kills take a fresh process census instead of trusting the cached one (#13165)
- After a pty-host crash, `cmd &` jobs and `setsid`'d agent work are reaped, and restarts wait for the reap instead of running beside survivors (#13166)
- Quit lets the pty-host finish reaping terminals instead of killing it mid-teardown (#13167)
- Terminal kills and exits are logged, and anything still running after a grace period is reported (#13168)
- Restore never re-runs a terminal's command while its original PTY may still be alive (#13172)
- Plugin process teardown reaches the whole process tree, not just the direct child (#13173)
- Home-relative `~/` paths in terminal output are linked (#13177)
- A restarted terminal's old PTY exit can no longer clobber its replacement across project views
- The subagent chip counts only working or blocked children and disappears when the agent exits (#13200)

**Dev preview**

- Stop stays in effect across remounts, hibernation and relaunch until you press Start (#13169)
- Servers that keep running after a stop or a project kill are no longer forgotten, and relaunch no longer starts a second server beside them (#13170)
- Removing a worktree outside Daintree stops its dev server (#13171)

**Daintree Assistant**

- Launch Help Agent opens in a free tab instead of replacing the live assistant session, and warns when every tab is in use (#13192)

## [0.41.0] - 2026-10-03

Plugins get a native UI kit, per-plugin performance and style tabs, a faster worker transport, and new host APIs for agents, terminals and cross-project dispatch. Dictation is reworked so the first words are no longer lost, Mermaid diagrams render in Markdown, and the assistant can close its finished panes and clean up worktrees at the core tier.

### Features

**Plugins**

- `@daintreehq/plugin-ui` 1.0.0 grows from one component to a full kit, served lazily and themed automatically: form controls, dialogs, menus, DataTable, VirtualList, charts, date pickers, a command palette and about 34 app components for dashboard- and settings-style plugins (#13125)
- Kit cards, display figures, stat tiles, ledger tables, meters and chart options let plugin views build real hierarchy, panel headers take plugin actions, and any Lucide icon can be used by name (#13149)
- Settings → Plugins has Performance and Styles tabs for each plugin, `daintree-plugin dev` prints the same numbers against budgets, and `daintree-plugin lint` adds perf and consistency rules (#13125)
- Plugin invokes get a deadline and payload caps with readable errors, pushes are batched and delivered only to the window hosting the panel, and worktree and agent-state subscriptions coalesce by default (pass `debounceMs: 0` for every event) (#13125)
- Plugins can ship their own SVG icons for panels, toolbar buttons and process tools (#13144)
- A plugin action's header button shows busy while its handler runs, however it was triggered (#13163)
- New host APIs: `host.dispatch` into a specific project behind a `project:dispatch` permission (#13123), `host.agents.listAll()` across every open project (#13158), terminal and workspace ids on agent state events (#13159), and `host.terminals.readScreen()` behind a new `terminal:read` consent (#13161)

**Markdown**

- `mermaid` fences render as diagrams in the file viewer, file browser and rendered Markdown diff, sanitized, themed from Daintree tokens, and loaded only when a diagram appears (#13126)

**Daintree Assistant and MCP**

- The assistant can close a pane it launched without an approval prompt once the agent has handed back and nothing has been typed since (#13134)
- The assistant can delete any eligible worktree at the core tier, still behind its confirmation (#13138)
- The MCP confirm dialog can change the assistant's Daintree confirmations policy in place (#13139)
- `agent.launch` reports `cwdOutsideWorktree` when the cwd is outside the worktree the pane was filed under (#13133)
- `terminal.close` on a terminal that lives in another project says so instead of "no panel with id" (#13122)
- API-key callers are told their ownership is session-scoped, on refusals and when they create resources (#13100)

**Interface**

- Terminal padding takes on a TUI's own background when every edge cell is painted, so normal-buffer apps like Grok are no longer framed in the theme colour (#13162)
- Menu copies confirm with a brief "Copied" card where you clicked instead of a 6 s corner toast (#13151)
- The high system memory reading moves from a sidebar bar to a quiet row in the sidebar footer (#13110)

### Bug Fixes

**Dictation**

- The mic opens immediately and audio is held until the session and transcription provider are ready, so the first words are kept (#13113, #13116)
- "Listening" shows only once the mic delivers real audio, so Bluetooth headsets like AirPods no longer swallow the opening words, and a silent mic is called out after 3 s (#13114)
- Stopping while still connecting keeps the captured audio, and an empty OpenAI `item.done` no longer drops the final transcript (#13112, #13115)
- Out-of-order completions land per transcription item instead of overwriting each other (#13118)
- The composer grows with interim dictation text (#13111)

**Terminals and agents**

- File paths containing spaces link as a whole (#13140)
- Claude Code's weekly and model-specific limit banners are detected as rate limits (#13131)
- Process badges survive stale prompts on Windows, and a flapping window focus no longer postpones the process census that drives agent detection

**Workspace**

- The workspace host no longer crashes on Linux when the last linked worktree is deleted, and a recreated worktrees root is no longer missed through inode reuse
- Dev preview re-detects project scripts when it opens, so a newly added `package.json` shows up (#13153)

**MCP**

- A help session retries a stale Daintree MCP session after a restart instead of giving up (#13132)

**Interface**

- File browser row menu Copy items work again, and menus and popovers no longer close when an ancestor takes focus mid-press (#13121)
- Moving the pointer across the theme browser no longer changes which theme Set theme saves (#13148)
- Every toolbar control presses the same way, with no size change and a fill that lands on the first frame, dropdowns sit 4 px below their trigger, and pressing a tooltip's trigger drops the caption at once (#13145)
- The assistant footer's terminal watch item says what it counts, and a failed Stop offers a retry (#13142)

### Performance

- Plugin views open without waiting out React's 300 ms Suspense throttle: first open 342 → 129 ms, warm opens about 31 ms (#13125)

## [0.40.0] - 2026-09-30

A third consistency pass brings rows, lists, keyboard handling, resize handles, icons, headers, popovers, drag and drop, wording and number formats down to one pattern each, and a 50-PR performance sweep stops terminals, the sidebar, dock and toolbar re-rendering on unrelated activity while cutting git and IPC work in the workspace host. Notifications now lead back to their source, and PR lists show merge conflicts.

### Features

**Notifications**

- Clicking a notification center row, or pressing Enter, goes to its panel or worktree; rows with nowhere to go say why, and the first row action moves to `Mod+Enter` (#13056)
- Notifications are grouped under their worktree or panel, and transient notifications are no longer dropped (#13057)
- The high memory use notice offers "Ask agent about memory", which launches the default agent with a read-only diagnosis prompt (#13036)

**Forge**

- The PR list and linked-PR badges show a merge-conflict icon on GitHub and GitLab instead of looking like CI never ran (#13070)

**Daintree Assistant and MCP**

- A "Never ask" option for Daintree confirmations lets assistant sessions skip prompts without turning on the global Skip permission prompts setting (#12989)
- The assistant can set model and reasoning effort for a single agent launch (#13045)
- An agent refused a terminal it doesn't own is told how the user hands the terminal over (#12980)

**Design system**

- File lists, palettes, pickers and popovers share one row shape, selection, hover and menu-target style, with 24px row controls, shared tooltips and one unavailable style (#13031, #13049, #13058)
- Pickers and lists follow one arrow, Home and End rule, file lists are a single Tab stop, and every resize handle takes Shift-step, Home/End and Enter-to-reset with a 12px hit area (#13024, #13031, #13086)
- Each action has one icon, and errors, warnings, info and success share one glyph set that stays readable in forced colours (#13016, #13064)
- Pane, assistant, Review and overlay headers share one compact frame; popover headers, dock chips and status popovers share one strip and list; floating surfaces share one elevation (#13029, #13034, #13073, #13087)
- Drag and drop uses one drop-target frame, ghost and grip, and portal tabs can be picked up from the keyboard (#13085)
- Choice cards look and press alike, and the bundled GitHub, SvelteKit and Markdown plugins draw with the host UI kit (#13060, #13090)
- Copy to clipboard confirms the same way everywhere (#13023)
- Restart session applies without a countdown, and saved-fleet delete, toolbar reset, portal-link remove and split-ratio reset apply immediately with Undo instead of a confirm (#13033)
- Correct plurals, ellipses and sentence case throughout, and one format each for times, sizes, diff stats, progress and paths (#13041, #13072)

### Bug Fixes

**Terminals and agents**

- Right-clicking a tab or session row targets that tab or row, not the active panel (#13022)
- Custom launch flags survive restart, resume, restore and missing-CLI recovery, and Codex `-c` pairs are no longer mangled (#13046)
- Closed terminals no longer leave per-terminal state held in the renderer (#12988, #13026)
- Dictation starts immediately instead of freezing for about 650 ms, stays in the chosen language, and gains an "Auto-detect (multiple languages)" option (#12979, #12981)

**MCP and plugins**

- Claude Code's Daintree MCP connection no longer drops after five idle minutes (#12994)
- The assistant keeps ownership of the worktrees and terminals it created across MCP reconnects (#12993)
- Plugin panels loaded early in startup no longer fail with 404s, and startup no longer waits up to 8 s on the plugin blocklist download (#12996, #13044)

**Interface**

- Kill confirmations appear above open dock status popovers, and Escape closes them (#13081)
- A cancelled project switch shows one plain toast with Try again (#13035)
- The project switcher says "waiting" instead of "need input", and the deleted-worktree cleanup notice reads in the past tense (#13047, #13055)
- Dialog selects and rename fields use the shared controls, and a typed scratchpad rename is no longer lost on blur (#13079)

### Performance

- The terminal grid, sidebar worktree cards, dock, launcher, toolbar, fleet chips and app root no longer re-render on unrelated panel, agent-state and worktree-status updates (#12999, #13004, #13005, #13040, #13074, #13077, #13084, #13089)
- Theme changes no longer refit every terminal, no-op fits are skipped, and project switches batch their redraws (#13003, #13019, #13020)
- Restore preloads only restored panes, restores the focused pane first with capped scrollback, and defers the assistant panel (#13021, #13051)
- The workspace host spawns fewer git processes, reuses sibling fetches, caches paged diffs, and stops re-sending unchanged worktrees and PRs over IPC (#13000, #13007, #13009, #13018, #13065, #13092, #13094)
- CLI and editor probes run once and off the main thread, store writes skip identical backups, terminal metrics go only to the owning project view, and PTY exits and echo route in constant time (#13017, #13032, #13038, #13043, #13088)
- Markdown, the file browser, Review Hub, branch picker and MCP audit log stop re-parsing and re-sorting on every tick (#12991, #13013, #13052, #13054, #13099)

## [0.39.0] - 2026-09-29

A second design pass takes buttons, fields, menus, tabs, dialogs, focus rings and motion down to one family each, and first opens of palettes, dialogs and settings now land in the opening frame. Project plugins can run as full applications with their own database and agent tools, and the assistant can hand work to other agents and get their replies back over a slimmer two-tier MCP surface.

### Breaking Changes

- The MCP workbench/action/system tiers are replaced by two tool sets: Core (27 orchestration tools, the default) and Full (Core plus 49 more). Git and forge writes, file reads, UI navigation and screenshot capture are no longer exposed over MCP, and stored tiers map to the nearest set (#12839)

### Features

**Agents and worktrees**

- The new worktree dialog can start an agent with a first prompt once setup is ready, and remembers the choice per project (#12823)
- New worktrees copy gitignored local files such as `.env` and certificates listed in a `.worktreeinclude` file (#12817)
- A per-terminal Scratchpad: a docked Markdown notepad beside the pane, toggled from its header and cleared when the terminal closes for good (#12836, #12933, #12945)
- Diff lines, ranges and files take notes with stale detection, and "Send notes" pastes them into an agent terminal (#12818)
- Settings › Agents shows the Codex account quota, and agent headers show a "Rate limit seen" chip when a pane's output matches a rate limit (#12821)
- The subagent chip shows which children are blocked or failed and sorts them first (#12908)
- The base branch picker names the worktree that already holds a branch (#12978)
- The dictation shortcut stops dictation from anywhere and moves to `Cmd+.` (`Ctrl+.` on Windows, `Ctrl+Alt+.` on Linux) (#12833)
- An agent preset can be made the default from the keyboard (#12961)

**Daintree Assistant and MCP**

- The assistant launches and drives other agents over MCP and gets their replies back: agents end with a `DAINTREE-DONE` marker, and the reply is typed into the caller's pane or returned from the wait (#12839, #12847)
- New batch tools `agent.launchMany`, `terminal.sendCommandMany` and `terminal.closeMany`, and `terminal.sendKeys` gains `choose` (#12839)
- The Daintree Assistant backend is retired; sessions start on the CLI's own default model unless one is picked from the list, and the choice is kept per agent (#12824, #12877)
- First run of the assistant panel asks which agent runs it when more than one is installed (#12839)
- A "Daintree confirmations" setting lets assistant sessions follow Skip permission prompts or always ask, and a project's existing skip-confirm opt-in carries across the upgrade (#12889, #12890)
- The help assistant opens the redacting Diagnostics Review instead of zipping raw logs, reads the last message of panes in its view, and asks before closing panels it didn't open (#12895, #12899, #12901)

**Plugins**

- Project plugins can work as full applications: a SQLite database declared in `contributes.databases` (`host.db`) with "Back up data…", panel menu actions, drag-to-agent hand-off, required settings, a richer `host.fs` and PDF rendering (#12842)
- Each plugin gets one named MCP server with a single Off / Read only / Read and write access setting and read-only `database_schema` and `database_query` tools for declared databases; enabling it warns that an installed plugin's database spans every project (#12849, #12868, #12873)
- `agentMcp` tools can declare destructive, idempotent and open-world hints, and the per-endpoint cap rises from 8 to 16 (#12875, #12924)

**Review Hub, diff and forge**

- The PR checks popover opens on a pass/fail summary with failures first (#12905)
- The commit composer lists blockers inline and reports push progress plainly (#12907)
- Conflict rows lead with Open and Mark resolved, which re-checks the file for leftover markers before staging (#12909)
- The compare worktrees dialog labels its pickers and groups files by directory (#12910)
- The image diff viewer compares both versions at one scale with a keyboard-operable divider (#12921)
- The forge token banner becomes a callout on the issues pill, shown only when a stored token is invalid, under-scoped or SSO-blocked (#12834)
- The issues, PRs and commits dropdowns share one layout with distinct offline, bad-token and error states (#12952)

**Worktree cleanup**

- Deleted-worktree rows show each terminal's agent state and cleanup countdown, and open a session in one click (#12917)
- The bulk remove confirm groups worktrees by outcome and re-reads the batch before it runs (#12918)

**Design system**

- Buttons, text fields, selects, checkboxes, segmented controls, tabs, menus, badges and chips each have one shared design, with one highlighted-row style and one focus ring across the app (#12929, #12934–#12944, #12949)
- Every icon button explains itself with the shared tooltip, and every keyboard shortcut is drawn as the user's live binding (#12928, #12939)
- Dialogs share one footer and close control, Enter submits single-line forms, and previously unguarded destructive actions confirm or offer Undo (#12932)
- Pane loading, empty and error states, validation errors and callouts look the same everywhere (#12943, #12947)
- Surfaces of the same kind open and close with the same motion, and "Reduce UI animations" now covers dialogs, palettes, menus, toasts and plugin views (#12958)
- Context and dropdown menu rows carry one icon per concept (#12953)
- Worktree palette and keyboard shortcut search highlights why a row matched (#12971)
- The Bondi Beach theme is refined for contrast (#12950)

**Diagnostics, settings and panels**

- Diagnostics review shows a match count per redaction rule, marks each replacement in the preview, and adds a "Since updating to {version}" log window (#12892, #12915)
- The Import .env dialog masks secret-looking values (#12919)
- The CLI agents, Code forge and project Plugins pages share one subject switcher, and project plugin failures show on their row with Retry (#12920, #12923, #12925)
- Dev Preview setup, empty and error states each offer one primary action and show the full command (#12912)

### Bug Fixes

**Terminals**

- Dropped and pasted images attach for Claude and Codex panes (#12813)
- A project's first terminal no longer opens blank when the pooled shell sits on a blocking prompt (#12756)
- Panes that lose sync with the host recover from its snapshot instead of staying blank (#12760)
- Restore no longer prints half-received escape sequences as text (#12814)
- Claude presets no longer pre-fill `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which turned off Claude Code's Monitor tool, push notifications and connectors (#12826)
- A clean exit reads as neutral in the terminal header (#12967)

**Worktrees**

- Deleting a worktree is refused while another worktree is nested inside it (#12811)
- Automatic `git worktree prune` no longer destroys absorbed submodule stores (#12812)
- Shift+click multi-select on worktree cards no longer throws (#12927)
- Saving a forge token no longer toasts "Refresh failed" (#12762)

**Stability and recovery**

- After a single crash, recovery restores the full window set, and renderer deaths no longer count as fatal crashes (#12819, #12900)
- Waiting-agent alerts are no longer swallowed while the screen is locked or idle (#12808)
- System sleep is no longer reported as event-loop lag (#12896)
- Pinned assistant views no longer crowd projects out of the view cache (#12897)
- Every child-process death is logged, and diagnostics bundles include crash records and pty-host logs (#12956, #12959)
- Oversized-changeset warnings no longer flood `daintree.log` (#12805)

**Interface**

- The toast options menu no longer opens under its toast, and the severity edge renders (#12906)
- F2 renames a focused tab, settings search opens the first result on Enter, Escape in the browser address bar reverts before focusing the page, and terminal font size applies on each step (#12963, #12964, #12965, #12970, #12973)
- Copying a path or branch confirms with a toast, with Retry on failure (#12960, #12966)
- The sidebar refresh button spins while any refresh runs (#12972)
- The Daintree Tour narrates and draws each platform's own shortcuts (#12763)

### Performance

- First opens of palettes, dialogs, dropdowns and settings tabs drop from about 300 ms to 15–80 ms (#12841)
- Terminals release rendering resources while the window is hidden (#12810)
- Restored windows come back one at a time, so the visible one isn't competing (#12807)
- On macOS, memory reclaim responds to the kernel's memory-pressure level (#12815)
- Tour narration stays out of the startup bundle (#12758)

### Other Changes

- Celebratory milestone toasts and checklist confetti are removed (#12840)

## [0.38.0] - 2026-09-25

A release-long design pass, judged against real rendered captures: every settings page is rebuilt on one layout grammar, and palettes, search fields, banners, dialogs and destructive confirms each become one family that says what is true. Opening a project across windows gets one set of rules: one live view per project, and external opens never replace an occupied window. The Daintree Tour ships as a narrated walkthrough of the app.

### Features

**Windows and projects**

- Folders opened from outside Daintree (Dock drop, Finder "Open With", `daintree <dir>`) reuse an empty window or open a new one, and never replace an occupied window (#12600)
- A project is live in one window at a time; opening it again focuses the window that already has it (#12603)
- Open Project, Open Recent, the welcome screen and the clone and create-folder dialogs offer an explicit Open in New Window, with an `Open folders in new window` setting for the default (#12601, #12604)
- The project switcher marks projects open in another window and offers "Go to window" for them (#12605)

**Daintree Tour**

- A narrated, animated 14-chapter walkthrough of the app, from Help › Daintree Tour, the `help.tour.show` action or the empty-grid invite card, with chapter scrubbing, keyboard controls and a hold (#12749)

**Settings**

- Every settings page follows one section → group → row layout, with dependent settings indented under their parent and disabled with the reason beside them (#12651)
- Search lands focus on the setting's own control, and the sidebar heading doubles as the Global/Project scope switcher (#12681, #12695)
- A new Import & export tab replaces the Help menu items, and importing a configuration names every item it will replace and offers a backup first (#12714)
- Pages that read or write state — plugins, forge, integrations, MCP, privacy, run history, assistant, voice — say what is actually set up, missing or failed, with Retry beside the failed control (#12671, #12682, #12686)
- Toolbar customization lists each button once, and buttons can be reordered and moved between sides without dragging (#12687, #12698)
- The keyboard shortcut and command override pages are rebuilt, and recording a shortcut no longer fires the action currently bound to it (#12679)

**Worktrees and sidebar**

- The worktree overview is a keyboard-first list that doubles as a quick switcher, now on `Cmd+Alt+R` (#12739)
- The sidebar's off-screen pills show whether anything past the edge needs attention and jump to the nearest one (#12667)
- The sidebar footer is one row, with the project status on the left and Run command on the right, and a resource popover that shows where memory is going (#12636)
- Quick Run groups its suggestions and says where a command will run before you run it (#12647)
- The commit hover card leads with the subject and body, then author, co-authors, exact time and SHA (#12657, #12662)
- The local commits dropdown marks unpushed commits and shares one list with the GitHub commits dropdown (#12676)
- The dock's project-wide status pills sit apart from the worktree's chips, and every pill's popover splits its rows into this worktree and other worktrees (#12642, #12708)

**Palettes, launcher and dialogs**

- The action palette, quick switcher, new-terminal palette, prompt history and command picker share one row design that leads with the title and shows why a row matched (#12670, #12675, #12732)
- The `+` launcher reflows into two columns and its highlight follows the pointer without lag (#12639)
- Every search field in the app is one quiet, neutral-focus control (#12697)
- The clone, create-folder, git init, move-or-rename and change-directory dialogs are rebuilt on one form layout, and the change-directory dialog offers real folders to pick (#12635, #12674, #12712)
- The keyboard shortcut reference opens on its search field, shows every key bound to an action on one row, and fits about twice as much (#12668)
- The notification centre shows where each entry came from and where the new ones end, even at fleet volume (#12672, #12700)
- Saved fleets are saved, listed, armed and deleted from their own dialogs, and the cold-start picker recalls one in a click (#12710)

**Destructive confirms**

- Terminal kill and trash confirms name the terminals they act on and lead with any agent still mid-work (#12727)
- The worktree delete dialog names the teardown it runs first and states refusals and losses plainly, including for submodules (#12683)
- The git push and pull-rebase confirms say what git will actually do and diagnose a refusal before you approve (#12691)
- The dev preview's clear-cache and reinstall confirm reads what is there first, and offers only what will actually run (#12724)

**Panels and terminals**

- The dev preview address bar shows the dev server's own address and route instead of the proxy origin (#12650)
- Dev preview console rows name their source file and line inline, and only errors, warnings and `console.trace` offer the full stack (#12743)
- The Portal is redesigned and adds Grok, Le Chat, Qwen and Kimi as built-in chat services (#12701)
- The file viewer keeps the file's name and a way out in every state, including deleted, binary and unsupported files (#12646)
- Grid pane title bars lead with the task, and the window controls sit in the same place on every pane kind (#12641)
- The pane resource badge shows CPU and memory on their own bands, with one fixed CPU scale across panes (#12706)
- Minimizing a panel animates from the pane to the dock chip it becomes, in both directions (#12744)
- The in-pane terminal banners, store errors and grid notification bar read as one banner family (#12660, #12733, #12738)
- A calm crash screen and error fallbacks say what broke in plain words and that terminals and agents are still running (#12677)

**Onboarding**

- The first-run journey leads with opening a project, so the setup wizard never launches an agent into the home folder, and skipping setup keeps the getting-started checklist (#12648)

**MCP**

- A project's MCP tier is the line below which agent-pane calls run without asking; calls above it prompt for approval instead of failing, with an "Allow for the rest of this session" option (#12694)
- `terminal.getStatus` reports `lastTypedInputAt`, so a supervisor can tell a CLI's pre-filled suggestion from input actually sent (#12745)
- `worktree.waitForPullRequest` waits, bounded, until any of up to 32 worktrees has a pull request detected (#12746)

**Daintree Assistant**

- The assistant folder gains trust tiers: `instructions.md`, `reference/`, commands and skills load from both global and project folders, while MCP servers and hooks load only from the global folder behind a setting that is off by default (#12734)
- Sessions receive the project's name, forge remote and worktrees, kept current on every launch (#12720)
- Session tabs are named from the agent's observed task title (#12748)
- The launch state shows the current phase, and the CLI version gate shows the agent's own update commands (#12725)

**Plugins**

- Plugin panels can be reloaded from the panel menu, by the view itself or by its backend via `host.reloadPanel`, with a loop guard and an unsaved-changes confirm (#12632, #12633, #12634)
- `createViewScope` in the plugin SDK releases a view's listeners, timers, observers and workers when it is disposed (#12624)
- A plugin outside its `engines.daintree` range loads with a warning instead of being skipped (#12591)
- The Plugin Manager leads with search, every row says whether the plugin is OK, and a failed load recovers in one click (#12689)
- The plugin author packages are ready for npm: `@daintreehq/plugin-sdk` (with a `./testing` entry), `@daintreehq/plugin-vite`, `daintree-plugin` and `create-daintree-plugin` (#12599)

### Bug Fixes

**Plugins and security**

- Confirming a plugin update could install a different archive from the one its preview read; the install is now bound to the previewed archive's hash (#12623)
- A project-scoped secret setting was written into the repository, in plaintext when no keychain was available (#12625)
- Plugin-shipped MCP servers inherited the host's full environment, including API tokens (#12629)
- `host.fs` writes without options skipped the containment recheck that catches a symlink swapped in after consent (#12628)
- Plugin agent MCP tools' declared input and output schemas were never enforced (#12631)
- Concurrent plugin MCP handshakes could exceed the per-credential session cap (#12627)
- On Linux the plugin secret store could report the OS keychain tier for a plaintext backend (#12620)
- A plugin panel shown in a dialog mounted without its persisted state (#12621)

**Worktrees**

- The sidebar flagged normal states as problems: "Counts may be out of date" after every app switch, and "Couldn't reach the remote" for repos with no remote (#12696)
- The upstream sync line faded its counts in degraded states and never offered Reconnect on an auth failure (#12661)
- A worktree that switched branches kept showing its old pull request (#12746)
- The worktree activity light never faded and its "4m" label never ticked in the built app (#12707)
- Relative times could sit a whole unit behind because they flipped on wall-clock boundaries (#12657)
- Agent pips hid a waiting session whenever a sibling session of the same agent was working (#12707)
- A failed worktree load left the loading skeleton shimmering under the error (#12705)
- The environment popover showed stale logs under a newer status, labelled local worktrees Remote, and its refresh could stay busy forever (#12693)

**UI**

- PDFs in the file viewer rendered as a blank box with no error (#12602)
- The canonical pane skeleton was invisible in every theme, and every skeleton blinked once per cycle (#12735)
- The shared empty state collapsed to one word per line in 23 places, and the diagnostics Events tab showed no events at the default dock height (#12649)
- The forge stats pill's activity chips never fired (#12640)
- Right-click opened nothing on twelve toolbar buttons (#12645)
- The keyboard shortcut reference showed the wrong key for actions bound to two keys (#12668)
- The Why slow? panel blamed a memory pause on output arriving too fast (#12663)
- The rate-limit panel hid the time that actually governs the pause, so a 47-second pause read as 51 minutes (#12664)
- The panel limit confirm miscounted open panels and reported the user's own Cancel as a failed recipe launch (#12665)
- The all-clear flash painted over dialogs and toasts and was nearly invisible on dark themes (#12659)
- Clearing run history never closed its confirm dialog (#12686)
- Picking an item from a menu inside the notification inbox closed the inbox (#12700)
- `InlineStatusBanner` actions dropped focus to the page when they became unavailable (#12711)
- The shared checkbox and switch had contrast failures across the 15 built-in themes (#12648)

**Security**

- Advisories in `smol-toml`, `vite` and a nested `js-yaml` are cleared (#12622)

## [0.37.0] - 2026-09-22

SvelteKit Tools ships as a built-in plugin: click an element in a running dev preview, see its source, and hand the request to an agent in the same worktree. Alongside it, a release-long push on battery and idle energy — one power policy composed from battery, focus, visibility and lock, and the end of the pty-host's `ps` forking, cached views painting, and animations holding the frame scheduler at display rate. MCP grew the primitives an orchestrator needs to supervise agents it did not launch.

### Features

**SvelteKit Tools**

- A new built-in plugin turns the dev preview into a way to point at your own site and hand the work to your own agent: click any element or component on a running SvelteKit site and the drawer shows the source file, line and component chain, then sends a written request to a Claude Code, Codex or Gemini session in the same worktree, or starts a fresh one (#12441)
- The plugin reports what the page's Svelte metadata actually supports, places an element by its template shape when the page's own location is wrong, and says plainly when a `svelte.config.js` or route config could not be read rather than guessing (#12550)

**Markdown editing**

- Markdown files in the file panel gain an Edit mode, shipped as a built-in plugin so the core panel stays read-only and the write path is capability-gated and audited (#12323)

**MCP**

- A user can hand an already-running terminal to an orchestrating agent pane from the terminal's own context menu, with a dialog that says what the orchestrator can do and a "Take back" to end it (#12490)
- `terminal.readLastMessageOwned` reads the last message a Claude agent wrote in its own transcript, and can page through a long message or reach up to 20 replies back (#12479, #12496)
- `terminal.registerWatch` and its siblings wake an idle orchestrator pane when a terminal it watches changes, instead of polling on a timer — off by default behind a settings toggle (#12491)
- `terminal.getStatus` reports `lastOutputChangeAt`, the moment the visible screen last changed with spinner and timer redraws ignored, so a frozen turn is distinguishable from a long one (#12428, #12495)
- A submission reports whether output was observed after its Enter, so a send dropped by a still-starting CLI can be told from one that landed (#12478)
- A caller can request a handback marker from an agent it prompts, on `agent.launch`, `terminal.sendCommand` and `terminal.sendCommandOwned` (#12488)
- `agent.launch` takes an agent-neutral `systemPrompt`, mapped to each CLI's own flag and replayed across restart, restore and resume (#12431)
- An agent pane launched with Daintree's injected endpoint routes every call to the workspace it launched in, rather than following whichever window has focus (#12486)

**Power**

- Keep awake while agents work is an explicit setting that honours power source: on by default on AC, off by default on battery, and honoured live as you plug and unplug (#12516)
- One power policy composed from battery state, window focus, window visibility and lock screen drives polling everywhere — lock, unlock and window hide/show are now observed at all (#12515)

**Plugins**

- A plugin can serve its own MCP tools to the agents running in Daintree terminals, scoped to a project and off until you turn it on in Project settings › Plugins › Agent tools (#12369)

**Forge**

- The GitHub credential `gh` already holds can be imported instead of pasting a token into Settings (#12480)
- The Review Hub's CI badge opens a popover listing every check with its outcome, requiredness and a link to its log, and hands the failing check to an agent (#12417)
- Right-clicking a forge stats pill leads with that segment's own navigation — all issues, all pull requests, commits on the active branch (#12354)

**Terminals and panels**

- A searchable "Move to worktree…" picker in the panel header menu, with the context-menu submenu capped at ten rows and handing off to it past that (#12444, #12446)
- The dev preview panel is dockable (#12397)
- Every composer gains an Attach files button, and the Expanded Editor accepts file drops (#12561, #12570)

**UI**

- Hidden toolbar buttons can be restored by right-clicking empty toolbar space, which is the only way back for the forge pill (#12355)
- The File menu is reorganised around what each item acts on, and `Open Directory…` is now `Open Project…` (#12473)
- The welcome screen measures its own container and scales its layout and type on wide surfaces (#12438)
- The project tree footer is rebuilt around what Daintree is doing: a filled dot while agents work, a hollow ring at rest, and QuickRun collapsed and remembered per project
- Redesigns of the theme browser, the worktree filter popover, the resume-session palette, the plugin manager, the fleet arming picker and ribbon, and the Settings General pane

**Memory and crash recovery**

- Sustained system memory pressure is observed and surfaced as a quiet, dismissible notice once it is clearly the machine and not the app (#12462)
- Local native crash dumps are pruned on the app's own schedule — 30 days, 20 dumps or 100 MiB — instead of sitting in `pending` forever (#12563)

### Bug Fixes

**Terminals**

- Hidden and backgrounded agent panes collapsed to a 2×1 terminal grid, and the CLI's overflow went permanently into scrollback; the floor is now refused at every boundary that records a measurement (#12442)
- A scrolled-back reader stayed stranded at line 0 when Codex rebuilt its whole transcript on a height change (#12398)
- A file path that an agent TUI hard-wrapped at the pane's right margin linked to the wrong file (#12449)
- A project open in two windows could leave its cached copy with no terminal output at all (#12557)
- The composer's trailing buttons reserved width beside every line of the draft, so a long prompt wrapped to thirteen lines in a narrow pane
- An untouched Claude pane was restored with `--resume` for an id Claude Code never wrote a transcript for (#12371)
- A Codex pane moved to another worktree was restored in its original checkout, and id-less panes competed for one resume slot (#12434)
- A terminal's spawn source was dropped before it reached the persisted snapshot, so Terminal Info read `Unknown` and QuickRun panes fell out of Running Tasks after a restart (#12419)
- A session captured on a natural PTY exit never reached the saved pane state cold restore reads from (#12433)
- Graceful shutdown could lose an agent's session handshake to a `pty-host` pause hold (#12432)

**Power and energy**

- Opening a second window while agents were working released the sleep blocker, and its four-hour safety timer released it outright rather than renewing; renewal now checkpoints to a 12-hour cap (#12498)
- On Linux the battery observation is read from sysfs, since Electron's battery APIs are no-op stubs there (#12533)
- Blurring the app ran the same teardown as backgrounding a project, so a Daintree left visible on a second screen learned nothing until focus came back (#12564, #12565, #12566)

**Privacy and security**

- Choosing Off in Settings › Privacy stops Sentry uploads immediately instead of at the next restart, and `sentry-trace` headers no longer leak onto third-party requests (#12404)
- The consent disclosure claimed crash reports and analytics were sampled. Nothing is sampled (#12405)
- The app agent could send an API key over plain HTTP to a non-loopback host (#12406)
- Clear cache covered only the default session and always reported success; it now covers every Daintree session partition and surfaces real failures (#12562)
- Repository-supplied lifecycle commands from `.daintree/config.json` no longer run until you approve them (#12408)
- An agent pane's MCP bearer could type into the user's own shell; agent terminal input is now scoped to terminals the session created (#12407)

**Memory and hosts**

- A warm macOS file cache made the cached-view sampler evict views continuously while the OS had gigabytes reclaimable (#12363)
- Cached project views, their guests and parked Portal tabs were CPU-throttled by a mechanism Chromium implements by busy-waiting, burning 25–40% of a core (#12456)
- About half of workspace host disposals ended in `SIGKILL`; teardown is now a bounded, phased shutdown that acks when it is genuinely done (#12460)
- A backgrounded project kept every watcher armed and kept polling for status (#12459)
- FD growth is reported once per episode against a post-restore baseline, and a streak is broken across a gap in sampling rather than stitched across a sleep (#12520, #12532)
- `pty-host` aborted with `SIGABRT` on quit through an upstream node-pty exit-callback defect (#12578)
- The voice VAD runs in a utility process, so a native ONNX abort takes out that child instead of the whole app (#12577)

**Worktrees**

- The active worktree could oscillate at 2 Hz after a cold start; the loop is now broken by a breaker and every switch is traceable (#12370)
- A worktree folder named for a number that belongs to a pull request rendered a phantom issue stacked on the PR (#12381)
- A branch-delete failure truncated the git stderr line that names the worktree still holding the branch, and never reached the log (#12418)
- Bulk worktree removal confirmed against store state up to 30 seconds stale, then force-deleted regardless (#12416)
- A cold start could leave the sidebar stuck on the empty state because the renderer never received its worktree port (#12576)
- Worktrees of repos with SSH submodules came up with empty gitlinks (#12475)

**UI**

- Status pills appearing and disappearing in the pane header pushed overflow, maximize and close sideways (#12374)
- A terminal host crossing its memory budget lit a "Paused (memory)" pill on every pane; it now shows once, app-wide (#12375)
- Closing one panel in the grid remounted its neighbours, restarting media and dropping the file browser's scroll and viewer state (#12476)
- Menu rows painted a focus ring on mouse hover depending on what the user had done before opening the menu (#12383)
- A project switch could reveal the incoming view before a frame had painted (#12394)
- The ten global recovery banners had drifted into three button shapes, three dismiss positions and severity-coloured text failing contrast on most themes
- A consistency pass across the app shell, judged against real captures of twenty surfaces, with the capture harness itself fixed to fail instead of silently skipping states
- Drag ghosts, drop placeholders and insertion lines are legible and read as the panel in hand
- Open in Browser and Show Console in the dev preview stayed clickable with nothing to act on (#12395)
- The send-to-agent palette never named the worktree, so two Claude panes in different worktrees were indistinguishable (#12420)
- The recently-closed list hid its countdown until hover, so it read like a trash can with indefinite retention; every row now carries its remaining time and a draining meter

**Agents**

- On Windows every extensionless native-install path could never match the real `.exe`, and one shared 10-second budget erased agents that had already resolved (#12352)
- Agent state was keyed by agent type, so two terminals running the same CLI shared one slot and `waitUntilIdle` could resolve on the sibling's transition (#12494)
- Relaunching an agent in a leftover shell moved nothing observable, so a queued request could be delivered into what the user sees as a different session (#12535)

**Plugins**

- Watcher streams were torn down and re-created on a non-fatal FSEvents rescan notice (#12457)
- Worktree watcher ignores never reached the OS level, so every write under `node_modules` and `dist` was delivered and thrown away, overflowing the FSEvents streams (#12458)

**MCP**

- Terminal tail reads exceeded the 50 KiB response cap and were cut into unparseable JSON (#12450)
- A pane that lost its MCP session to a reconnect or idle reap lost authority over the agents it had launched (#12487)
- The audit anomaly detector fired on a single slow call and held the signal until the record aged out, with every kind hardcoded to `danger` (#12507)
- Support bundles carried nothing from the MCP audit service (#12508)
- MCP health no longer shows as a pip on the Assistant toolbar button; Settings › MCP Server's audit log is the one surface for anomaly signals (#12509)

**Help**

- Help sessions that launch coding agents now handle their workspace-trust dialogs, stalled screens and per-agent interrupt keys openly instead of answering on the user's behalf
- The help prompts no longer let a session generalise a dead window into a product limitation, or step around a confirmation the user never gave

### Performance

- Cached project views stop receiving terminal chunks, painting them, holding foreground tiers and WebGL contexts, polling at foreground cadence, and taking a blind forced GC every minute (#12514)
- `pty-host` was forking `ps` up to 110 times a second while agents ran; both the identity probe and the process census now scale with events (#12513)
- Dense output from hidden terminals is coalesced and working spinners share one cycle across project views and windows — 39.7% less renderer CPU and 70.2% less GPU-process CPU on a 20-worktree fixture (#12552, #12553, #12554, #12556)
- A working agent repainting a few composer rows no longer triggers a full terminal refresh
- Remaining display-rate frame costs are gone: the composer cursor blinks on a timer, the overview ruler skips repaints with nothing to draw, and the working spinner is drawn in CSS so its spin composites (#12584)
- Scrolling a terminal no longer flips the whole app's resource profile and back (#12518)
- Memory pressure mitigation that reclaims nothing now backs off instead of re-running on the same cooldown forever (#12517)
- A workspace host stays resident and silent while its project's view is cached, instead of being disposed after 180 seconds and cold-started on return (#12519)

## [0.36.1] - 2026-09-10

A fix release on top of 0.36.0. Codex's new composer animation was holding idle panes in a working state; portaled overlays were unclickable wherever they painted over the toolbar; and a project plugin's empty-canvas surface now has host chrome, a remembered choice, and a way back to the launcher that nothing can paint over.

### Bug Fixes

**Terminals**

- Codex 0.154.0's animated composer field held idle panes in a working state and masked their real working and completion patterns; Codex now launches with the animation off, with a Composer sparkles toggle in Settings › Agents (#12351)
- The terminal input's placeholder stayed visible underneath dictation ghost text

**UI**

- Context menus, dropdowns, popovers, selects, toasts and the re-entry card were unclickable wherever they painted over the toolbar's window drag region (#12347)
- A segmented toggle's selected segment was barely distinguishable from its neighbours, and invisible under forced-colors

**Plugins**

- A project plugin claiming the empty-canvas surface read as a stuck panel and could paint over the way back to the launcher; the surface now has host-owned chrome, a first-show notice naming the plugin, and a keep-or-launcher choice remembered per project with a reset in project plugin settings (#12349)

### Other Changes

- The update-ready toast links to the site changelog instead of the GitHub release tag

## [0.36.0] - 2026-09-10

GitLab joins GitHub as a first-party forge — issues, merge requests, pipeline status and releases, against gitlab.com or a self-hosted instance. Alongside that, the MCP surface gained the primitives an external orchestrator actually needs — workspace discovery and residency, reconnect-durable panel ownership, interrupt and dispatch confirmation — and a relaunch now restores every project that was open rather than one per window.

### Features

**GitLab**

- GitLab ships as a built-in forge provider alongside GitHub: issues and merge requests with the full mutation set, branch-to-MR badges on worktree cards, CI status from the head pipeline, releases, repo stats, viewer identity and token health (#5167)
- Auth is a personal access token with scope and expiry introspection, and self-hosted instances are configured with an instance URL — the token is scoped strictly to the instance it was proven against and is never attached to a request for another host (#5167)

**MCP**

- `workspace.list` discovers workspace ids, so a client can resolve a `Daintree-Workspace-Id` binding instead of guessing (#12307)
- Panel ownership survives a client reconnect, and `terminal.list` takes an owned filter — `closeOwned` is usable again after a reconnect (#12308)
- A bound session can read its own binding, pin its workspace resident against eviction, and learn that it was evicted (#12313)
- A bound workspace is reachable even when it holds no live view, so an orchestrator is no longer limited to whatever the view cache happens to hold (#12316)
- A session can bring the user to a panel it owns, rather than creating an agent it can never surface (#12315)
- `terminal.getStatus` reports real PTY lifecycle, so a client can answer "is this process alive?" (#12336)
- A session-scoped interrupt works on owned agent panels — previously the only options were waiting for the agent or destroying its panel (#12338)
- A client can confirm that a send it dispatched was actually delivered, so a nudge can no longer be lost silently (#12337)
- A client can store its own metadata on a terminal, instead of every orchestrator keeping a sidecar that desynchronises (#12340)

**Sessions**

- A relaunch restores every project that was live, not one per window (#12320)

**Editors**

- Antigravity IDE joins the external editor picker (#12328)

**Plugins**

- Document packages are retained across a plugin reload (#12314)

### Bug Fixes

**Editors**

- External editor launches ignored the configured preference and reported success whether or not the editor started (#12327)
- A worktree's Open in editor used the OS handler instead of the configured editor (#12329)

**Forge**

- The token-expired banner survived saving a valid token — provider health is now re-probed when a credential is saved or cleared (#12325)
- Fork and un-fetched GitLab merge requests could not be checked out; the PR-head refspec was hardcoded to GitHub's `pull/<n>/head` shape and is now supplied by the provider (#12324)

**Settings**

- Closing the settings dialog reverted project settings that had been saved outside the form (#12326)

**Terminals**

- Grok's idle redraws held the agent in a busy state (#12321)

**Diffs**

- The diff viewer treated submodule gitlinks as readable files (#12309)

**MCP**

- An untracked terminal id resolved as idle on the wait tools, making "finished" and "gone" indistinguishable (#12339)

**Plugins**

- Plugin discovery recovers when native filesystem notifications are missed

## [0.35.0] - 2026-09-07

Projects can ship their own plugins. A plugin dropped in `.daintree/plugins/` loads only while that project is open, behind a per-project trust prompt, and plugin views get Tailwind and the app's own theme tokens as their styling contract. Alongside that: Markdown diffs can be read as rendered prose with word-level change marks, the worktree card grew a full Git menu, and switching back to an open project got roughly eight times faster.

### Features

**Plugins**

- A project can ship its own plugins in `.daintree/plugins/<name>/` — they load only while that project is open, behind a per-project trust banner that defaults to off (#12114, #12219)
- A Project → Plugins settings tab manages a project's own plugins and per-project enablement of installed ones, with a `local` scope for uncommitted per-machine choices (#12225)
- Plugin views style themselves with Tailwind, compiled at runtime against the app's theme tokens and scoped so plugin CSS cannot leak into host chrome (#12227)
- File browsing is shared plugin infrastructure: one watcher serves every plugin, `host.fs.readdir` returns detailed listings, and a headless file-tree module is published for authors (#12198)
- Plugins get a machine wake signal and a status-discriminated worktree read, so they can tell a real mismatch from a transient one after sleep or a project switch (#12186, #12191)
- The launcher, right-click menu and panel palette label a panel kind's origin — Plugin or Project plugin (#12273)
- Plugin-authoring agents get `plugin.validate`, `plugin.diagnostics`, a `daintree-plugin doctor` command, a published `plugin.json` schema, and per-plugin log tabs (#12222)

**Worktrees and git**

- The worktree card gains a Git submenu — Fetch and Fetch and prune, Pull and rebase, Push, Force push with lease, Rebase onto base and Merge base in, with Continue and Abort mid-operation — each previewing its real commit set and saying why it is unavailable (#12098, #12099, #12100)
- Worktrees in repos with submodules are populated on create, and deleting one refuses to discard commits that exist only in that worktree's submodule store (#12089)

**Diffs and files**

- Markdown diffs get a rendered layout — block-level insert, delete and modify treatment, with word- and sentence-level marks inside edited passages (#12173, #12184)
- Line wrap is a real toggle across the file panel, diff panel and cross-worktree compare, defaulting on for prose and off for code (#12172)
- Rendered documents get a reading text-size control, independent of window zoom (#12138)
- Copy file contents joins the file viewer toolbar and the file row menu (#12148)
- HTML files get a source view, matching Markdown (#12208)
- The file row menu nests its copies and plugin items into submenus, and Insert file reference says why it is disabled (#12209, #12210)

**Assistant**

- A project runs up to three concurrent Assistant sessions, each with its own conversation, worktree binding and capability approvals, fronted by an always-visible tab strip (#12111, #12194)
- Every lane of a project shares one session folder, so opening a second lane no longer costs a fresh workspace-trust and MCP approval prompt (#12194)

**Codex**

- A restored Codex pane with no saved session id resumes the exact conversation `codex resume --last` would pick, and a Find session action on the restart banner reopens a lost conversation from disk (#12193, #12200)

**MCP**

- The worktree and forge tool surface reports what it really does: a real batch PR lookup, a discriminated recipe source union, and post-create setup status via `worktree.waitUntilReady` (#12157)
- Out-of-tier tools are reported as visible-but-unavailable rather than denied outright, and routine worktree cleanup no longer requires elevating the whole session (#12139, #12140)
- A confirm-dialog approval covers a whole recipe run, so an approved multi-terminal recipe starts the terminals the human actually approved (#12271)
- Batch terminal kill raises one checklist confirmation instead of one dialog per terminal (#12141)

**Launcher**

- Customize toolbar moves into the More section, and every launcher row — plugin and user-defined agents, Review, File Viewer, recipes — can be pinned to the toolbar (#12226, #12228)

### Bug Fixes

**Plugins**

- Plugin calls — dispatch, settings, storage, filesystem roots and worktree-scoped storage — acted on whichever project had focus rather than the plugin's own (#12114, #12245)
- Sleeping or idle-closing a project now actually stops its plugins; timers, workers and watchers kept running behind a project the UI showed as closed (#12224, #12246)
- A crashed, timed-out or disposed plugin worker reports to its panel with a recovery action instead of leaving a frozen view (#12291, #12293)
- A malformed worker message can no longer crash the app, and installed plugin commands run in the plugin's own worker rather than the main process (#12289, #12292)
- Plugin diagnostics reports scrub the whole report — only the stack trace was redacted before, not the message, which can carry tokens or credentialed URLs (#12287)
- A plugin panel's saved layout is no longer pinned to the project id that created it (#12288)
- Unparseable manifests, failed trust saves and mid-session plugin creation no longer fail silently, and project plugins stop leaking their raw instance key into labels and errors (#12219, #12221, #12247, #12248)

**Dev Preview**

- The dev command's own exit is observed rather than the shell's, unsticking "starting" and "installing" states and reviving a dead crash-guard and restart path (#12303)
- Readiness reports what it actually saw, on a real deadline, and a recoverable 5xx no longer latches the outage overlay across probes (#12300, #12305)
- A redirect or typed URL crossing the proxy origin keeps its route instead of dropping back to the proxy root (#12302)
- Device emulation and console capture take effect and report real state instead of silently no-opping (#12304)

**Notifications**

- Sound and the all-clear flash default off on a fresh install — the earlier attempt migrated existing installs but left the code-level default on, so fresh installs still played (#12199, #12201)
- The all-clear sound and flash obey quiet hours, session mute and OS Do Not Disturb, and sound no longer fires once per open project or wakes backgrounded renderers (#12188, #12190)

**Sessions and terminals**

- Session-resume data survives quit and exit: a slow terminal no longer discards its project's captured siblings, a manually exited Codex session is journaled, and closing or sleeping a project captures the Assistant's own session (#12192, #12195, #12196)
- The Assistant's terminal no longer masquerades as a resumable ordinary pane (#12197)
- Detached processes an agent backgrounds — reparented to PID 1 — are reaped when their terminal closes instead of surviving the app (#12204)

**MCP and actions**

- Terminal kill and restart, batch kill-all and close-all, and forced worktree delete honour the real host confirmation, closing a silent no-op after approval, a way to spend one grant on an unbounded sweep, and a bypass of the typed-name delete gate (#12126, #12128, #12131)
- Forge issue creation, comments and reopen confirm against the real title, body and labels instead of a generic `<string: N chars>` disclosure (#12143)
- MCP session authentication no longer lets an unauthenticated caller name and revoke another session; dependency findings drop from 17 affected packages to 5 (#12254)
- An agent declaring MCP wiring Daintree does not implement is refused at launch rather than reporting a connection with nothing wired (#12270)
- Tier grant buttons describe what they actually grant and for how long (#12130)
- Audit records carry a tool call's real start time, so concurrent and serial calls can be told apart (#12127)

**Interface**

- Bulk-deleting worktrees no longer strands an unscrollable row, and the changed-files list gets its own surface with folder grouping (#12097, #12106)
- The sync tooltip separates ahead and behind counts instead of running them together as `origin/develop82` (#12112)
- Dialog bodies stop reserving a scrollbar gutter macOS overlay scrollbars never take, which had pushed header and footer out of line with the form (#12105)
- A duplicated panel lands next to its source rather than at the end of the list (#12104)
- Collapsed worktree cards get per-kind alarm icons and a smaller status tick, both legible under forced colors (#12096)
- The unified diff's horizontal scrollbar stays reachable mid-file, and its gutter marker prints only on the owning side (#12107, #12259)
- Select All scopes to the focused document rather than the whole app (#12146)
- Media playback survives a project being revealed again instead of resetting to zero (#12166)
- File browser glyphs no longer garble after a project switch, and the tree refreshes only the directories a change touched (#12202, #12266)
- The diagnostics dock reflows the panel grid when it takes its height (#12267)
- GitHub bulk selection is reachable with nothing ticked, pasted and spaced number lists read as a lookup, and the dropdown skeleton matches the loaded row (#12129, #12132, #12301)
- An in-repo recipe write that would strip unsupported content raises a conflict instead of silently overwriting (#12269)

### Performance

- Switching back to an open project no longer waits on animation frames throttled to roughly 2fps on a hidden view: warm-switch reveal drops from 64ms to 8ms at p50, and focus returns to the terminal you left (#12169)
- Idle windows stop sustaining a 1.6s git spawn loop — 230 `git.exe` spawns in 6.4 minutes at idle, from a watcher that went dark on a transient error and never recovered (#12064, #12145, #12161, #12257)
- Windows process-census polling talks to one long-lived PowerShell instead of starting a fresh one every 1.5–15s (#12265)
- The Review Hub and diff shelf virtualize past 80 files: a 2,000-file review mounts in 26ms instead of 2.1s, and reselecting a file is 98–99% faster (#12258)
- The file search cache behind `@`-mentions stops treating a 10-second pause as staleness, and idle indexes are freed after a minute rather than retained (#12253)
- Superseded diff tokenize jobs are dropped before reaching the single-threaded worker rather than after they return (#12250)
- A 60-second GPU-process memory purge running against every cached project view is removed — it never reclaimed renderer memory, and is the leading suspect behind file browser glyph corruption after a switch (#12187)
- Snapshotting a session after an agent's turn stops serializing and writing the same scrollback twice (#12252)
- Bursts of project-state writes fold into a single save, cutting save count by up to 90% (#12256)
- Repository discovery in CopyTree runs in parallel, speeding large bundles by 6–8% (#12151)
- Media previews stream from a standard scheme instead of loading the whole file into memory before the first frame (#12249)
- A long tail of hot-path work: PTY resume and viewport analysis, action manifest projection, sidebar facet counting, secret scrubbing, SQLite statement reuse, store migrations, notification routing, theme conversion caching, IPC payload sizes and topology debounce (#12137, #12142, #12144, #12147, #12149, #12150, #12152, #12153, #12155, #12158, #12159, #12160, #12162, #12163, #12164, #12167, #12168)

## [0.34.0] - 2026-08-30

A refinement release. Nearly every dialog and panel in the app went through a design pass, and the colour system underneath them was rebuilt: the legacy `daintree-*` vocabulary and the fifteen-step opacity ramp are retired onto semantic tokens, green no longer stands for "everything is fine", and status marks survive Windows High Contrast. Alongside that, Claude Code and Codex subagents became inspectable from the terminal header, the fleet overview learned to say when an agent has gone quiet, and the push and rebase confirms started previewing the commits they will actually touch.

### Features

**Agents**

- Claude Code subagents appear as inspectable child sessions in the terminal header, read from the session files Claude Code already writes (#11949)
- Codex subagent threads get the same treatment, read over Codex's own app-server protocol rather than scraped (#11948)
- Antigravity ships real agent-state detection patterns, derived from a recorded `agy` session instead of guesses (#12005)

**Fleet overview**

- A `quiet` band names the agent that has said nothing for twelve minutes — previously it had no band, no count and no filter, and read as ordinary work in flight
- Drilling into a project regroups its agents by worktree, with `Cmd+Alt+I` opening the overview already scoped to the current project (#11950)
- The cursor opens on the fleet's worst run rather than the top of the most recently opened project
- The worktree axis is derived from the project's worktrees rather than from wherever agents happen to be sitting, so the shortcut stops falling back in most projects (#11957)

**Worktrees**

- The card's `⋯` and right-click menus are reorganised from one flat list of ~25 commands into eleven named groups, with plugin items nested under Extensions instead of trailing after Delete
- Copy branch name joins Copy path on the card menu, hidden on a detached HEAD (#11930)
- Plan files open through the normal file viewer — rendered Markdown, source one click away, and promotable into the grid (#11942)
- The card path row opens the built-in file browser
- The status mark is a segmented vertical tick in the grip gutter instead of a corner wedge, so `cleanup` and `complete` separate by cut count rather than by how much of a 12px box they fill

**File browser**

- Sort and dotfile visibility move into one view-options menu owned by whichever column is rendering the tree, so the control for a setting that reorders the tree is on screen whenever the tree is (#11938)
- Symbolic links are listed rather than silently dropped; a link resolving inside the root expands like the real thing, one resolving outside is a terminal node naming its target (#11939)
- A strip under the tree says how many dotfiles are hidden and offers a one-click Show; both header rows get the APG toolbar contract and a collapse-all

**Dialogs and forms**

- The high-contrast neutral button is the standard dialog primary action, replacing the accent fill across every dialog footer (#11963)
- Seven more forms move onto the shared label rail, and the bulk-create worktree dialog is rebuilt on the same layout (#11965, #11964)
- New form, card and badge primitives land in `src/components/ui/`, with id generation, `aria-describedby` ordering and `aria-invalid` handled by the compound component rather than each call site (#12026)
- The redacted-payload disclosure rolls to the plugin approval dialogs, split by tier so D2 and above keep their evidence inline (#12015)

**Git**

- The push confirm previews the commits a push would actually publish, ranged against the resolved destination, and fails closed instead of rendering a broken read as "nothing to publish" (#11979)
- The rebase confirm previews the real replay set — `--no-merges --cherry-pick --right-only` against the upstream — instead of the branch's recent history (#11980)

### Bug Fixes

**Worktrees and fleet**

- New worktrees stopped tracking their base branch, and existing ones are healed on load; the same bad config was breaking push destination resolution and making three worktrees on one commit render three different sync states
- A worktree recreated at the same path is no longer swallowed by the removal tombstone for 30–60 seconds, counted as a ghost, or have its fresh terminals trashed (#11994)
- The fleet palette stopped filing every agent under "No worktree" — the pty-host terminal record now carries `worktreeId` through spawn, restart and both move paths (#12060, #12078)
- A long base branch name yields width to the sync counts instead of pushing them out of the card (#12074)
- Retry and Dismiss on the card's error banners are reachable again; the select overlay was painting over them (#12087)
- The sidebar scroll pill no longer lands on the card title you are scanning while you scroll (#12010)

**Workspaces and sessions**

- An external MCP client scoped to a workspace with no live view completes its handshake with an identity-only binding, instead of taking a terminal HTTP 400 at `initialize` that left it with no Daintree tools for the rest of the session (#12082)
- Relaunching with a scratch workspace active binds the window to it, rather than restoring a structurally unbound window with an empty grid and a dead assistant (#11958)
- `Cmd+Alt+=` returns to a scratch workspace, which two independent bugs had made unreachable (#11936)
- A terminal is no longer branded with an agent by an unrelated descendant process — argument paths were being read as executables, and the walk crossed into nested apps (#11931)
- A deleted in-repo recipe leaves the list immediately instead of lingering as an undeletable ghost until the next reload (#11993)
- The file viewer can reveal files living outside every project root, and the raw transport error no longer leaks into the UI when it cannot (#11934)

**Notifications**

- The notification center scrolls, and sizes itself against the room actually left under its anchor — the list previously painted its full height inside a 420px panel with no scrollbar, no wheel and no bottom fade, so a truncated list read as a finished one (#12061)
- The inbox row's trailing controls sit in one stable rail instead of an overlay that covered the timestamp and snooze state on hover (#11988)

**Accessibility**

- About 40 status marks survive `forced-colors: active`, where an author background is forced to `Canvas` and a `ring-*` compiles to a `box-shadow` the browser strips outright (#12000)
- Radix menu, context-menu and select rows get a real keyboard focus ring; their previous only signal cleared roughly 1.1:1 (#12035)
- Eight card-style option buttons across Settings and the issue picker stop falling through to the OS accent outline (#11997)
- 250 sites carrying prose, a label or a value move off a ramp step measuring about 3.26:1 onto a token that clears 4.5:1 on every surface in all fifteen bundled themes (#12003)
- Every "+N more" indicator has somewhere to go, each with the treatment its own surface calls for (#12001)
- Dialog footer actions use `aria-disabled` with a JS activation guard, so a disabled action stays focusable and the dialog's initial focus lands inside it (#12014)
- A label and its subordinate detail are ranked by weight and colour instead of an em dash that made the pair read as one run-on sentence (#12004)

**Interface**

- Overlay close-time focus is owned by the primitives, so a menu or popover no longer leaves a tooltip hanging open and an accent focus ring on a button a mouse user never asked for
- Green stops standing in for "everything is fine" across 55 places; it is kept for transient confirmations, finite checklists, named operation outcomes and live processes, and demoted or dropped everywhere else (#12002)
- The settings shell names its scope and the open project, splits the scope switch into a two-segment radiogroup, and attaches project load and save failures to the project with a Retry (#11986)
- The global skip-permissions toggle is weighted to match its consequence rather than reading like the cosmetic setting beneath it (#11999)
- The Review Hub opens with its changed files shown, gives its readiness rail a silent ready state and one condition at a constant height, tells the truth about the files its bulk stage button will act on, and renders its empty and failure states on one grammar (#11983, #11984, #11985)
- The clone and git-init dialogs become four exclusive modes of one surface — configuration, running, failure, success — with one live phase on a determinate bar instead of a transcript of racing spinners (#11974, #11975)
- The setup wizard names its step, counts it honestly against the route actually walked, and holds still (#11976)
- The MCP and plugin consent dialogs order themselves requester, consequence, evidence, arguments, and name an unidentified caller as unidentified rather than letting it inherit the assistant's standing (#11981, #11982)
- The delete dialog lists only what will actually happen, in cause-then-effect order, instead of striking through four non-events to find the one real one (#11977)
- The `.env` import previews what the chosen merge policy will actually do; the two modes were previously pixel-identical over the whole list (#11973)
- `WebviewDialog` names the page that wrote the text, so a web page can no longer render a `prompt()` that is pixel-identical to a system dialog (#11971)
- The project switcher lands every row on one alignment grid, replaces the selected row's four-sided outline with a leading rail, and gives every band a collapse that persists across restarts (#11943, #11944)
- The launcher row drops the trailing label that repeated the heading above it, and names the category only where a mixed search needs it (#11990)
- The issue and PR dropdowns pin their identity column, move the worktree marker onto the second line where it can name the worktree, and run one action per row
- The worktree overview composes the shared dialog frame, gaining the portal, focus trap, escape stack and scroll shadows, and its grid card is rebuilt on the sidebar card's construction (#11989)
- The sidebar worktree card gets a resting surface of its own on dark themes, one content column, one left indent, and a single narrative rail in place of four treatments of the same slot (#11992)
- The Worktrees sidebar header and its search rail read as one set of controls, and cost 73px before the first worktree instead of 90px (#11991)
- The terminal info dialog leads with whether the terminal is alive and what is running in it, and answers on a preserved terminal instead of `Terminal <id> not found` (#11978)
- The canvas home's panel palette button sits at a fixed offset under project identity rather than at a position determined by how many recipes the project happens to have (#11987)
- `AddPresetDialog` drops start-from options that were never available, rather than offering two choices that produce the same blank preset (#11972)
- The pending CI dot is back on the PR badge, matching what the forge dropdown rows already rendered, and stops blinking on every metadata refresh
- Identity editing moves off the project pill's emoji onto its context menu, so a habitual click-type-Enter into the switcher can no longer commit a rename (#12086)

### Other Changes

- The legacy `daintree-*` colour vocabulary is retired: 2,345 solid call sites renamed onto semantic tokens, and 1,876 opacity-ramp sites resolved against measured contrast across all fifteen themes — 1,422 onto solid tokens, 454 deliberately left dim and each one named (#12031, #12065)
- The type and radius scales are back in charge: the toolbar pill radius, `rounded-4xl` and about twenty fixed declarations in plain CSS and CodeMirror styles no longer bypass them (#12033)
- The component contract is documented in `docs/themes/component-contract.md` and enforced by five new lint rules over `src/**` and the builtin plugin renderers (#12029)

## [0.33.1] - 2026-08-24

A correctness patch on 0.33.0, mostly about surfaces that reported the wrong thing. A failed git probe stopped being read as "this folder has no repository" — the fault that left the worktree sidebar permanently empty on packaged Windows — and both memory-facing surfaces were recalibrated: the sidebar badge drops a figure that counted shared pages once per process, and cached-view reclaim starts scaling with installed RAM instead of flat-capping.

### Features

- Project switcher search survives one mistyped character: a typo is recovered at a word boundary and the row seated strictly below every clean match, so nothing you already had moves under the pointer (#11924)

### Bug Fixes

- A failed git probe no longer reports a real repository as non-git — on packaged Windows with a OneDrive-backed repo this left the worktree sidebar permanently empty, with Retry unable to recover it short of an app restart (#11922)
- Worktree-load diagnostics go through the app logger, so they survive the production build that was eliminating them from exactly the packaged builds where this failure appears (#11922)
- The sidebar memory badge stops showing an absolute figure that summed shared framework pages once per process; the reading still drives the state dot and the popover breakdown (#11925)
- The memory badge stops polling every 10 seconds in cached project views, where the visibility gate it relied on never flips (#11925)

### Performance

- Cached-view reclaim scales with installed RAM instead of flat-capping, so it stops being an emergency-only path on a large machine: on 64 GB it begins a full gigabyte earlier, in four 512 MB steps. Machines below the 10 GB knee are unchanged, and the critical edge that arms forced collapse doesn't move (#11926)

## [0.33.0] - 2026-08-22

The project switcher stops answering two questions with one dot: a row now reports what it wants from you and whether anything is still executing, separately. External MCP sessions bind to a workspace for their whole life instead of chasing window focus, so two agents driving two projects can no longer retarget each other. Elsewhere: a new dark theme, refinement passes on both defaults, and a file search that went from 102ms to 9ms on a large repository.

### Features

**Project switcher**

- Every row weighs running agents against waiting ones instead of picking one status out of a priority order, so a project with one agent still working and one waiting on you stops reading like a project where everything has stopped (#11832)
- The grey dot means the project has saved agent panels that will resume when you open it, and the row announces the count — on dormant, auto-parked and scratch rows alike (#11801, #11821, #11822)
- Search results break ties on live agent activity, so workspaces sharing a name prefix stop being ordered by frecency alone (#11861)

**MCP & automation**

- An external MCP session binds to one workspace at handshake and routes there for its whole life, or fails closed — no fallback to another window, ever (#11789)
- A workspace backing a live session is kept thawed and leased against memory-pressure eviction, so a bound session can't have its view frozen or destroyed underneath it (#11790)
- External sessions get a server-authoritative ownership ledger plus two narrow cleanup tools, so a caller can close what it opened without reaching the user's own panels (#11909)
- `actions.getSchema` carries session-scoped policy metadata — whether a target is callable, at what tier, whether it confirms, and whether a scoped grant could authorize it (#11910)
- `agent.listPresets` lets a caller discover preset ids before calling `agent.launch`, instead of reading one off a panel already running (#11859)
- `agentSessionHistory.resume` resumes an exact session by id, and the recipe-editor handoffs and bookmark mutations move to the Action tier (#11908)
- A terminal spawned over MCP records which surface asked for it, so a run you didn't start says where it came from (#11808)
- The tool surface sent to models every turn is smaller per tool: 44.8 KB to 42.5 KB for the 26 external tools, 197 KB to 183.5 KB for the full in-app 152 (#11905)

**Themes**

- Movile, a contrast-budget dark theme built around the sealed sulfur cave (#11874)
- Daintree, the default dark theme, gets its surface ladder repaired — five planes were made out of two different neutrals, and canvas-to-panel sat under the engine's own JND, so panel cards never lifted off the canvas at all
- Bondi, the default light theme, is rebuilt as warm cream: it was the least-chromatic light theme in the suite at half the chroma of the next lowest, decaying to pure achromatic white by the top of the ladder

**Elsewhere**

- Sleep shuts down a single project the way quitting shuts down all of them, including the project on screen — a case Free memory refused to touch. Reopening restores the layout and resumes the agents like a relaunch (#11802)
- Export and Import Configuration in the Help menu move a setup to a second machine as one versioned JSON bundle: custom agents, agent settings, keybindings, theme, notification preferences, the worktree path pattern and global recipes (#11889)
- The file browser panel is dockable, the last panel kind that wasn't (#11917)
- `forge.listPRs` takes a `search` option, so finding an old PR stops meaning paging through a listing by hand (#11897)
- Plugins can contribute recipes through `contributes.recipes`, declared inline in the manifest and disclosed in the install confirmation (#11860)
- Plugin subprocesses get a `duplex` mode — writable stdin with stdout kept separate from stderr — for the stdio JSON-RPC children that had been pushed toward raw `child_process` (#11871)

### Performance

- File search on a large repository drops from 102ms to 9ms, warm search and review-diff tokenization get the same treatment, and startup defers low-frequency main services, renderer panels and the xterm search, image and Unicode addons until first use

### Bug Fixes

**Terminals & agents**

- A slow submit keeps its exclusive hold on the composer, instead of a timed-out write landing its Enter after the next prompt's body — two prompts merged into one and the agent received neither (#11875)
- Codex quits on a gated Ctrl-C rather than an injected `/quit`, which mid-turn landed in the transcript and in Codex's own `/resume` picker, burned tokens and captured nothing; measured capture was 38% over 26 teardowns (#11851)
- A near-zero background resize box is refused instead of adopted at 2×1, which re-wrapped committed scrollback until the cap evicted the top of history for good (#11900)
- A paused xterm renderer is actually resumed, instead of a repair jittering padding every 3 seconds forever and logging success (#11800)
- Recipe panes keep the names the recipe gave them, so a ten-pane fleet with role names stops becoming nine identical `Claude` panes (#11872)
- A manual panel rename reaches the pty-host record, so the fleet overview and the panel header stop showing two names for one run (#11830)
- A soft-wrapped bare file path links as one path rather than only its continuation fragment, which opened the wrong file (#11865)
- Dropping a file selects the pane it landed on, so what you type next goes there (#11809)
- The Codex slash-command catalog matches Codex 0.147.0 exactly — 14 commands added, 8 that never existed dropped (#11843)

**Worktrees & panels**

- A worktree removed outside the app cleans up its agents instead of stranding them alive and invisible while the attention tally kept counting them; one report showed "7 need input" with 2 agents reachable and no way out but quitting (#11911)
- Dragging a running agent onto another worktree applies immediately, and the pane carries a dismissible banner offering to tell the agent to continue in the new directory — replacing a blocking dialog whose buffer-replay "session transfer" destroyed the live session it was meant to move (#11853, #11867, #11868)
- Duplicating a panel that had been dragged to another worktree reroots the copy, instead of spawning it in the old worktree while filing it under the new one (#11854)
- A lone grid pane shows whether it holds keyboard focus, so there's a way to tell where keystrokes will land without typing (#11837)
- Dock chips reorder for non-PTY panes and stop painting the pre-drag order (#11873)
- Sweeping the pointer across the launcher no longer drags the keyboard selection through every row it passes (#11919)
- Grid-bar notifications carrying action buttons get a dismiss control (#11855)
- The theme browser and portal dock offset below a global banner instead of being clipped by the toolbar it pushes down (#11893)

**Windows & Linux**

- The application menu is reachable from a new toolbar button — the Window Controls Overlay had removed the frame region it renders into, leaving menu-only actions with no route at all on Windows (#11813)
- The worktree sidebar no longer sticks on its loading skeleton forever on packaged builds, with the file browser reporting no resolved folder and nothing logged (#11818)
- Single-arch artifacts stop shipping the other arch's better-sqlite3 prebuild, about 2MB of dead weight in every build (#11829)

**MCP & actions**

- A session revoked mid-request fails closed instead of resuming on the `workbench` surface — the two tiers are peers, not rungs, so revocation was widening the surface by 46 tools including `file.read` and `git.getFileDiff` (#11799)
- `terminal.close` settles before it acks, so an MCP result means the panel is actually gone, and an unknown id reports as such instead of "OK" (#11805)
- `agent.listAvailable` stops hanging on a registry payload structured clone can't encode (#11795)
- Enabling the MCP server from Settings captures the window registry, instead of silently degrading every registry-aware path to whichever window was created last (#11842)
- A native automation grant pre-authorizes a `confirm` action the tier already permits — typing `worktree.delete` into Settings did nothing at all, and the modal still fired on every call (#11878)

**Icons**

- Brand marks resolve against the surface they actually paint on: the vendor's colour drawn one perceptual step away from the backdrop at rest, and the brand colour itself when active, floored at WCAG 3:1 and APCA Lc 35 (#11895, #11903)

## [0.32.0] - 2026-08-15

A lot of this release went into making Daintree stable on Windows: a new terminal picks up a PATH change without an app restart, the caption strip reads as part of the window instead of painted over it, and a machine without Git says so at startup rather than blaming the folder you opened. Elsewhere, a run can be parked or snoozed so a deliberate wait stops reading as something that needs you, and git stops parsing filenames as pathspecs — the route by which discarding one file's changes could destroy uncommitted work in another.

### Features

**Pilot & fleet**

- Park a run with a note and an optional gate: it drops into a quiet Parked band, stops counting as demand everywhere, and hands itself back with a notification the next time the gated terminal goes ready (#11781)
- A Parked filter segment isolates everything you've shelved, and park notes are searchable (#11781)
- Project group headers carry a demand chip — a count plus the worst band's glyph — so five projects scan without reading a single row (#11781)
- A working run that's been silent for over ten minutes shows a `quiet 12m` cue, so "working" and "working but wedged" stop rendering identically (#11781)
- Snooze an agent for 15 minutes, 30 minutes, 6 hours, or until you interact with it, so one agent sitting on a question stops making the whole project read as needing attention; any typed input wakes it (#11783)

**Setup & forge**

- A missing Git is caught at startup with a banner, a re-check on focus, and a one-click install where that's safe — instead of surfacing as a raw spawn error the first time you open the clone dialog (#11763)
- `forge.getChecks` reads per-check CI detail through the forge abstraction, so an agent can see which check failed rather than only that the roll-up is red (#11786)

### Bug Fixes

**Windows**

- A newly-opened terminal re-reads the registry PATH, so a tool you just installed is on PATH without restarting the app (#11773)
- The caption strip is tinted to the active global banner and follows the theme picker, instead of painting an opaque rectangle over the top-right corner (#11766)
- The cloud-folder warning states where the project is rather than asserting a sync that was never checked — Windows redirects Documents into OneDrive by default, so this fired whether sync was running, paused or switched off (#11767)

**Git & files**

- File paths reach git as literal pathspecs: a filename containing `[`, `*` or `?` could resolve to a different file, so discarding one file's changes destroyed uncommitted work in another (#11762)
- A missing Git binary is named as such instead of reporting a folder that can't be read, which had been retiring healthy worktrees (#11764)
- Binary detection is anchored to git's own marker line, so a text file whose content quotes "Binary files" stops having its whole diff blanked (#11756)
- Right-clicking a file gets a file menu on all four surfaces that list files — worktree card, file browser, Review Hub and the diff sidebar — rather than the worktree's menu acting on the whole worktree (#11757)

**Terminals & agents**

- A failed xterm attach rebuilds the pane and surfaces an error banner, instead of retrying into a state the library can never recover from — the pane rendered nothing at all while the agent kept working (#11776)
- Agent session ids are assigned at launch rather than scraped at teardown, so they survive a crash, a force quit or a SIGKILL, and quitting no longer writes into a mid-turn agent (#11782)
- Clicking an agent whose CLI is unavailable opens the launch gate with its diagnostics and a re-check, instead of deep-linking into Preferences (#11760)

**App**

- A slow cold project switch spends its paint budget from load settle, so a legitimately slow first load stops being abandoned and rolled back with an error toast (#11765)
- An Error passed inside a log context is serialized properly instead of reaching the log file as `{}` — for 110 call sites the failure record was empty (#11777)
- The diagnostics download shows a spinner while collecting rather than rotating the download arrow in place (#11775)

## [0.31.0] - 2026-08-11

The toolbar's agent and panel trays and the dock's `+` collapse into one searchable launcher, the copy-context button becomes a recents dropdown backed by per-project history, and the palette learns to browse its whole inventory under a quieter selection model. Underneath: terminal geometry work closes the last routes by which a restored or backgrounded pane commits output into the wrong grid, and every git write path stops assuming the remote is called `origin`.

### Features

**Launcher & toolbar**

- One searchable launcher serves both the toolbar and the dock `+`, replacing the separate agent and panel trays — same inventory, per-row pin, shortcut capture, preset rows and running-state pips on both surfaces (#11680, #11689, #11691)
- The file browser opens as a persistent grid panel from every global entry point — toolbar, Cmd+Alt+F, command palette, empty-grid launcher, worktree card — instead of only as a modal dialog (#11666)
- The file browser ships visible on the toolbar, and the web browser and dev preview move into a panel tray; no existing saved layout changes (#11667)
- Toolbar buttons declare a group, so a divider marks a real boundary instead of landing wherever a predicate flipped after a reorder (#11681)
- Every launcher surface routes a panel kind through one launch path: Dev Preview from the dock loads the project's configured command, and a second file browser focuses the one already open (#11668)

**Copy context**

- The toolbar copy-context button opens a dropdown — copy the full context, or re-run one of the five most recent copies for the project, each showing name, file count, size and age (#11732, #11733)
- Copies driven by the in-app assistant or an external MCP client can carry a name, and land in the same history and completion feedback as any other (#11722, #11734)
- Every route confirms a finished copy the same way: a tooltip on the toolbar button with file count and size, falling back to a toast when the button can't show it (#11735)
- A scoped copy can opt past the ignore rule pruning the folder you named, via `scopeIgnoresIgnoreFiles` (#11750)
- The MCP copy-tree schema states that patterns match file paths, and an empty bundle names the selector that matched nothing (#11731)

**Palette**

- The empty query browses the full action inventory grouped by category — Worktrees, Panels, Git, Projects — instead of favourites plus a short recents band (#11688)
- Palette selection and search-field focus drop the stacked accent for a neutral raised row and hairline, across all 16 palette surfaces (#11686)
- Palette chrome scales to the surface, so a toolbar launcher and a command palette no longer share one box, and a footer renders only when it names what Enter does (#11687, #11690, #11736)
- The project switcher marks the current project separately from where Enter lands, and rows collapse to one line (#11692)

**Elsewhere**

- Fleet overview groups read most-recently-opened first, so the project you're in stops sinking below one holding waiting agents (#11678)
- The fleet overview matches the rest of the app: working is green, review/finished blue, vocabulary follows the sidebar, ordering stays live, and the keyboard model grows past a single Enter (#11669)
- Hiding the worktree sidebar from the keyboard names the combo that did it and offers an Undo — Cmd+B sits next to Cmd+V (#11704)
- A visible button deletes all scratch workspaces, and the confirmation names every workspace instead of counting them (#11705)
- Both branch fields in the New Worktree dialog use one picker, with fuzzy search, a Recent band and full keyboard support (#11724)

### Bug Fixes

**Terminal**

- A pane restored into a background worktree builds on its persisted grid instead of xterm's 80×24 default, so a wide agent's repaints stop being committed into an 80-column buffer and surviving every redraw (#11718)
- The pty-host's headless mirror can no longer parse output at a geometry the PTY never had — the route by which corrupted scrollback replayed forever after an eviction or host restart (#11719)
- The Efficiency profile stops clipping the scrollback of every visible unfocused agent pane, and alt-buffer accounting measures the buffer that's actually trimmed (#11673)
- Tier-1 memory pressure trims only idle terminals instead of flattening every live agent's scrollback, and its reclaim measurement no longer authorizes the eviction it exists to prevent (#11674)
- A bottom-pinned terminal stays pinned when the hybrid input grows, instead of jumping into scrollback mid-sentence (#11709)
- Dropping a file onto the hybrid input inserts the reference chip without also pasting the file's raw text (#11710)
- File-reference chips show the full path and wrap, so two long paths differing only at the tail are distinguishable (#11725)

**Git & worktrees**

- Git writes — upstream set, rescue push, pull --rebase, force-with-lease and its discard preview — resolve the branch's real push remote instead of hardcoding `origin`, so a fork-configured branch stops writing to the wrong repository (#11746)
- Behind-counts and PR-branch fetches resolve the base branch's own remote, so a fork/`upstream` setup stops reading ↓0 while sitting hundreds of commits behind (#11747)
- Clicking an in-use base branch selects it instead of closing the New Worktree dialog and discarding the form (#11714)
- The new-branch name stops rewriting itself mid-typing when the debounced availability check resolves (#11715)

**Panels, plugins & app**

- Plugin capability consent prompts reach the app renderer instead of silently timing out five minutes later as a denial (#11708)
- A plugin panel restored from persisted state no longer 404s permanently on its view asset, unrecoverable without Force Reload (#11728)
- `app://` assets are read directly rather than through an ASAR extraction whose temp file can be reaped, which broke every project switch until restart (#11726)
- The file browser tree stays put when a folder above the cursor expands (#11684)
- Launching from the dock's `+` leaves focus on the new panel rather than on the button (#11664)
- CopyTree IPC resolves worktrees by the sender's own project rather than the window's current one, so a call from a backgrounded view stops failing or reaching a sibling project (#11751)
- The Node agent compile cache is bounded by TTL and budget — one report measured 9.3 GB across 890,589 files (#11699)

### Other Changes

- Agent provider reachability probes are gone: Daintree no longer pings Anthropic, OpenAI and Google every 30 minutes and on every window focus, regardless of which agents you use (#11702)
- xterm 6.1.0-beta.300 and copytree 0.17.0

## [0.30.1] - 2026-08-04

A correctness patch on 0.30.0. Most of it closes routes by which one project's state reached another's — a new project inheriting the legacy global terminal list, reconnect and spawn resolving across the project boundary, a non-git folder adopting a foreign worktree — alongside a round of terminal geometry repairs and a cold project switch that could land on a blank Not Found page.

### Bug Fixes

**Project isolation**

- A new project no longer inherits the legacy pre-multi-project terminal list, so it can't be minted with another project's panels, cwd and worktree (#11651)
- `terminal:reconnect` refuses a terminal belonging to another project instead of adopting it (#11652)
- Terminal spawn drops a `worktreeId` it can't prove belongs to the project stamped beside it, so resumable-session history stops crossing projects (#11653)
- A workspace with no repository stops adopting whichever worktree the last git-backed project left behind (#11650)

**Project & window switching**

- Switching to a project that needed a cold view could replace the workspace with a Not Found page, recoverable only by restarting (#11635)
- A project recorded as git-backed that has lost its `.git` can reach the demotion dialog from the switcher and from back/forward, not just from path-based entry points (#11649)

**Terminal**

- A background grid resize dedupes against the grid the terminal actually holds, not a queued target, so a stale target stops leaving the grid permanently narrower than its PTY (#11639)
- Redraw forces a full geometry resync, so it does something on a busy agent terminal instead of skipping the only step that corrects the grid (#11638)
- A worktree switch retries the repaint once the terminals mount, instead of discarding it while they're still offscreen (#11640)
- The pty-host reports the dimensions it applied, so a PTY grid drifting from the terminal's is detected rather than silent (#11641)

**Worktrees & panels**

- A worktree-less workspace clears an inherited worktree selection once its empty snapshot is authoritative, so agent launches stop failing with nothing shown (#11654)
- A restored panel backed by a plugin panel kind recovers when the plugin activates, instead of staying "Plugin unavailable" until it's closed and reopened (#11636)
- The worktree sidebar's bulk arm addresses only agent terminals, matching the state filters beside it, and counts them the same way (#11637)

## [0.30.0] - 2026-08-03

The MCP control surface gets a full overhaul — the external tool surface drops from 100 tools to 23 so real clients stop silently truncating it, results are bounded and versioned, and forge actions grow enough reach for an agent to run a whole work loop without leaving Daintree. Alongside that: Pilot, a cross-project view of every agent run at once; a file browser that feeds files straight into an agent; and a relaunch that brings back all your project windows instead of one.

### Features

**Pilot**

- New cross-project fleet overview on Cmd+Alt+O: every agent run across every project and scratch in one searchable palette, grouped by project and ordered by what needs you most (#11610)
- Rows read as a single line, with colour reserved for the three states that actually demand you, plus a filter bar to isolate them (#11631)

**MCP & agent control**

- The external tool surface is cut from 100 tools to 23 — clients like Cursor and Copilot were silently dropping or hard-erroring on the overflow and choosing for you (#11592)
- `mcp.surface` publishes the session's tool surface as versioned data with a stable hash, so a client can detect drift without diffing it (#11617)
- Per-client MCP connect config — Claude Code JSON, Codex TOML, or raw Streamable HTTP details — with the displayed URL and the copied snippet derived from one computation (#11554)
- The server sends workflow instructions at initialize (#11601)
- `project.runCheck` runs one of a project's detected runners and returns its real exit code instead of a best-effort scrollback parse (#11571)
- Every action result is parsed through its declared schema before it's returned, so the published shape is the delivered one (#11583)
- Payload budgets on tool results, session history, bookmark reads, the action manifest, and agent-facing git and worktree reads (#11559, #11560, #11561, #11570)
- CopyTree returns a file handle rather than the whole bundle (#11584)

**Forge over MCP**

- Read a PR's CI status (#11567) and an issue's comment thread (#11566)
- Issue and PR lists take `perPage`, `sort`, `direction` and a summary/full view, and reject an unknown filter instead of dropping it (#11558)
- The twelve forge write actions return the state they changed instead of void (#11569)

**File browser**

- Send a file to an agent as an `@file` reference by dragging a row (#11581) or with Cmd+I (#11580)
- Git status on tree rows, and a changed-files summary in the idle pane (#11618)
- File-type icons on tree rows (#11604)
- Selecting a folder renders its contents, with a toolbar sort menu that orders both the tree and the listing (#11622)
- Reachable from Cmd+Alt+F, a terminal right-click, the file viewer toolbar, and an opt-in toolbar button (#11486, #11504)
- Opens scratch and worktree-less project folders, not just git worktrees (#11488)
- The viewer collapses like the tree, and Enter or double-click opens a file as its own panel (#11502)

**Windows & palettes**

- A relaunch restores every open project window on the project it was showing, not just one (#11494)
- The palette family — switcher, command palette, theme, new terminal, quick create, Pilot — moves onto one surface, one width, and one grouped keyboard model (#11624, #11616, #11623)
- The dock's + launcher is complete and searchable: every spawnable panel kind, with agents and recipes ranked in one list, on a proper popover palette (#11523, #11609)
- Scratch rows in the switcher carry the same agent-activity status line project rows get (#11520)

**Terminal & plugins**

- Terminal process detection collapses into one registry, so a package manager stops masking the tool it wraps and `node vite.js` reads as Vite (#11619)
- Plugins can contribute terminal process detections through `contributes.processTools` (#11621)
- `/goal` is shared across Claude Code and Codex (#11491)
- The sidebar's worktree refresh button is a true full refresh — titles, pull requests and CI badges all re-resolve (#11634)

### Bug Fixes

**Terminal**

- A hidden pane's PTY no longer resizes without its grid, which corrupted cursor-addressed output in a way reflow could never undo (#11632)
- Scrollback snapshots carry the geometry they were captured at, so a replay aligns to the grid its payload was written on (#11573)
- Dropping a file on a terminal is agent-aware — an agent gets an `@file` token, a shell gets an escaped path — and a drag over a terminal shows feedback (#11579)
- Drop and paste emit the same cwd-relative `@file` form autocomplete already produces (#11578)
- A dismissed session-lost banner stays dismissed across worktree switches (#11603)
- Terminal limit errors only surface on an actual depletion (#11514)

**Durability & state**

- Scratch workspaces persist and restore their panel grid, so an eviction or restart no longer strands running PTYs (#11487)
- A non-project workspace never inherits legacy global state (#11501)
- Cancelling bulk worktree creation stops the in-flight items (#11519)
- Deleting a scratch confirms first and reports progress (#11551)
- Every workspace kind gets a sidebar row, so the toggle stops lying (#11503)
- Launching an unknown agent id is rejected instead of degrading to a plain terminal (#11500)

**Files**

- Files outside every worktree — scratch folders, worktree-less projects, unregistered repos — get a live change signal instead of showing whatever was on disk when they opened (#11605)
- File panels and the file browser re-read when a project view is revealed (#11615)
- Local images in markdown are re-requested when they change on disk (#11599)
- Media previews refresh, and Refresh is reachable with the tree collapsed (#11600)
- Clicking a folder in the tree expands it without hijacking the viewer (#11629)
- A promoted workspace-rooted browser keeps its own folder (#11493)

**MCP**

- `project.getSettings` no longer returns decrypted secrets over MCP (#11555)
- Introspection results are scoped to the calling session's tier (#11563)
- An unpinned tool call routes by focus order and reports the workspace it resolved to (#11564)
- Terminal dispatch from an agent or MCP requires an explicit terminal id (#11568)
- Agent-dispatched push and pull-rebase complete instead of stalling (#11565)
- `agent.launch` has a usable identity, and `startWorkOnIssue` publishes its schema (#11557)
- `worktree.resource` failures are reported rather than resolved (#11562)
- The idempotency dedup allowlist is rebuilt around its stated criterion (#11556)

**Dialogs & overlays**

- A shortcut hint no longer strands over the dialog it opened (#11508)
- Panels that open behind a maximized cell are revealed (#11509)
- A dialog opened from a docked panel lifts above its popover (#11511)
- Menu shortcut hints stay off the item label (#11607)

**Elsewhere**

- A failed macOS update install surfaces instead of vanishing (#11485)
- Recipe pickers show which scope each recipe comes from, and stop hiding shadowed ones (#11516)
- A PR whose CI reached a terminal state is re-polled — failure is exactly the state you re-run (#11515)
- Pilot's fleet search gates on match quality rather than bare subsequence (#11630)

### Other Changes

- Voice dictation moves from the retired Realtime Whisper to gpt-live-transcribe, and keyterm biasing from your branch, project name and custom dictionary finally reaches OpenAI (#11611)

## [0.29.0] - 2026-07-28

Daintree stops requiring a git repository — any folder opens as a lightweight workspace, with git init as an explicit upgrade — and a project's folder can now be moved or renamed without losing panels, terminals, or agent conversations. Alongside those: a new file browser panel, a file viewer that plays video and audio and previews PDFs, and a large durability wave protecting agent sessions, drafts, recipes, and uncommitted work.

### Features

**Projects & folders**

- Open any folder as a lightweight workspace — no git repository required, and Daintree never modifies it (#11417)
- Move or rename a project's folder from inside Daintree; panels, terminals, and agent conversations follow it (#11285, #11324, #11355, #11381, #11394)
- "Open in Daintree" in Finder, Explorer, and Linux file managers (#11412)
- Set a project's name and emoji when you create it (#11414)
- Dropping a non-repo folder on the Dock opens a guided git init, defaulting to a Minimal gitignore from an expanded template set (#11284, #11411)
- Folder-open failures report what went wrong instead of leaking git internals (#11418)

**Files**

- New read-only file browser panel, with a collapsible and resizable tree sidebar, live filesystem updates, a rethought hidden-file model, and Source/Rendered markdown previews (#11287, #11322, #11336, #11338, #11370)
- The file viewer plays video and audio inline, previews PDFs through Chromium's viewer, and recognises AVIF and APNG as images (#11385, #11429, #11430, #11428)
- Open a diff for any file with local changes straight from the file viewer, and reveal it in the system file manager (#11276, #11392)
- Click a re-rooted tree's root path to copy it (#11413)

**Diff & review**

- The diff panel can show the full file instead of only the changed hunks (#11268)
- Reveal and open-in-editor from the Diff Viewer toolbar (#11272)
- One step from a worktree to the diff of its changed files (#11422)

**Project switcher & windows**

- The switcher ranks by scores that decay with time and attention, labels agent state truthfully, and never dead-ends (#11449, #11450)
- Scratch workspaces are searchable, and the Other projects band gets a sort control (#11468, #11457)
- Each window title names its active project (#11460)

**Plugins**

- Plugin toolbar buttons collect into a single plugin tray (#11310)
- Plugin actions declare per-action capability intent, so a shell-capable plugin no longer forces a destructive confirm on every command (#11311)
- Plugin views distinguish a temporary unmount from a permanent teardown, so maximizing a neighbouring pane no longer kills a plugin's running process (#11312)
- Managed plugin processes support interactive stdio and PTY, with worker env scrubbing (#11314)
- Plugin detail tabs are earned by content, and installs report progress (#11313)

**Terminal & panels**

- Every panel kind is dockable by default, with explicit opt-out (#11374)
- file:// URLs in terminal output are clickable (#11421)
- One shared keybinding table drives both the renderer and the native menus, so menus can't drift from the real shortcuts; focused terminals own the readline and clipboard keys on Windows and Linux (#11337)
- Deleting several worktrees at once collapses into a single summary row and a single inbox entry (#11266)
- The Update ready toast links to the release notes (#11264)

**Context**

- CopyTree 0.16: the Max file size, total size, file count and character budgets actually apply now, and the context listing comes from CopyTree itself (#11440, #11446)

### Bug Fixes

**Durability**

- A pty-host crash replays the launch command so agents resume instead of dying (#11362)
- Agent sessions are journalled on project close, project remove, and scratch remove (#11360)
- A failed journal read no longer truncates session history (#11358)
- Typed but unsent terminal drafts survive a window close (#11376)
- Abandoning a worktree delete restores its terminals (#11377)
- Worktree delete confirms against fresh git status, and stale-scratch auto-cleanup no longer touches uncommitted work (#11361, #11378)
- Recipe writes are serialized, and local recipe env values survive a missing .daintree/recipes (#11372, #11357)
- An unreadable project state no longer deletes that project's terminal restore files (#11356)
- Concurrent layout writes from multiple project windows merge instead of clobbering, and project-scoped stores share the same write-merge (#11363, #11379, #11402)
- Spawning onto a terminal id that already has a live owner is rejected (#11373)
- Worktree "end all" and "clear history" confirm from every dispatch source (#11369)
- Restored panes no longer resume one another's agent conversation (#11464, #11471)

**MCP**

- Destructive MCP tool calls require host confirmation and never trust client elicitation (#11359)
- External arm and inject can no longer target the wrong terminal (#11368)

**Worktrees & sidebar**

- Panels are preserved when a worktree moves (#11395)
- Restore no longer collapses agent terminals onto a partial worktree list (#11393)
- Dock membership is hardened against stranding (#11396)
- Worktrees living outside the project directory are identified and sorted apart (#11436)
- develop worktrees stop being pinned out of the list and counts (#11435)
- Deleted-worktree ghosts anchor to a neighbour, the auto-close countdown times correctly, and a rescued terminal follows its drag (#11401, #11267, #11275)
- Dock chip reorder works for worktree-less panels, which adopt the active worktree when promoted to the grid (#11293, #11294)

**Terminal**

- Docked terminals pin to the bottom of the viewport on reveal (#11317)
- ArrowUp in an agent terminal goes to the terminal, not the command history (#11391)
- Terminal geometry is tracked for backgrounded project views (#11447)
- The worktree card stops flashing on every keystroke (#11448)
- Clicking an unfocused pane keeps the remembered focus target (#11467)
- Grok forces full-screen in alt-screen mode (#11424)

**Project views & memory**

- A slow cold project switch lands instead of being lost, and a pending view load cancels on teardown instead of reporting a phantom timeout (#11462, #11463)
- Cached-view memory reclaim is graduated and decoupled from the resource profile (#11470)

**Plugins**

- Plugin icons resolve identically across every surface, and real project and worktree context is threaded into invocations (#11307, #11308)
- The plugin SDK no longer bundles React 19 (#11309)
- Double-clicking a .dntr archive confirms before installing (#11283)
- The worktree colour stripe is gone from panel frames — its orange and amber entries read as warnings (#11306)

**Elsewhere**

- A wedged drag no longer disables all drag-and-drop until reload (#11305)
- --cli-path is hardened against Chromium argv displacement (#11415)
- The forgeRemote setting is honoured in toolbar issue and PR resolution (#11416)
- Arrow and Enter navigation stay alive in the palette after Tab (#11432)
- Open and reveal work for files in tracked worktrees (#11278)
- Folder context honours root ignore rules (#11442)
- Rename fields no longer start drags, and refresh buttons finish their spin (#11279, #11335)

### Other Changes

- Voice dictation moves to GPT-5.6 Luna ahead of the gpt-5-nano and gpt-5-mini shutdown; the correction-model dropdown is gone now that both tiers collapse to one model (#11380)
- better-sqlite3 13 brings in-package N-API prebuilds, removing the Electron rebuild step, alongside a batch of in-range dependency updates (#11315)

## [0.28.1] - 2026-07-20

A fast follow-up to 0.28.0 fixing two file viewer dialog regressions from the new panel-as-dialog model — long files now scroll, and markdown no longer collapses on the switch to rendered.

### Bug Fixes

- Long files opened in the file viewer dialog scroll instead of clipping past the first screen, in both Source and Rendered mode (#11254)
- The markdown viewer no longer collapses and re-expands the dialog when switching from source to rendered (#11255)

## [0.28.0] - 2026-07-20

The file viewer, diff viewer, review workspace and review hub all move onto one panel model — each opens as a dialog and can be promoted into the grid, retiring four hand-rolled modals along the way. Deleting a worktree no longer kills the agents running in it: their terminals stay alive on a deleted-worktree card you can drag them out of.

### Features

**Panels**

- Panels can present as dialogs, so the file viewer opens as a dialog and can be promoted into the grid (#11239)
- The diff viewer, multi-file review workspace and image compare open as a diff panel from every entry point (#11242)
- The review hub opens as a dialog-presented panel, and dialogs layer instead of replacing each other (#11243)

**Worktrees**

- Deleting a worktree keeps its agent terminals alive instead of killing them mid-session (#11232)
- The deleted-worktree card accepts dragged-out terminals, matches the live card design, and clears itself on a countdown (#11237)

**Terminal**

- Agent scrollback ceiling raised from 5000 to 10000 lines (#11223)

### Bug Fixes

**Files & Plugins**

- Images larger than 512 KB display in the file viewer instead of failing (#11222)
- Installing a plugin archive can no longer hang forever holding the install lock (#11227)
- Plugin panels take focus on click and carry the same pane chrome as every other panel kind (#11228)

**Git & Forge**

- git-lfs hooks no longer land as untracked files in every new worktree (#11226)
- The PR dropdown derives CI status from required checks, matching the worktree sidebar (#11251)

### Other Changes

- Electron 42.7 picks up the Node descriptor-regression revert; Chrome stays on the 148 train (#11227)

## [0.27.0] - 2026-07-16

This release hardens memory for long, multi-agent streaming sessions — renderer growth in project views is capped, idle cached views stop doing full-rate terminal work, and reclaim passes now free real memory. Alongside it, HTML files open in a proper in-app viewer with a Source/Rendered toggle, and a round of dock, plugin, and terminal fixes lands.

### Features

**Files**

- Render HTML files in the file panel via a sandboxed iframe, with a Source/Rendered toggle and open-in-browser from Rendered mode (#11191)
- View selected file paths from the composer and terminal context menus (#11204)

**Terminal & Dock**

- Grok and OpenCode default to inline mode (#11206)
- Plain terminal dock chips show running and finished state (#11187)

**Project & Launcher**

- The Project pulse strip populates on load and leads with active days (#11194)
- The empty-canvas launcher replays its entry animation on project switch (#11209)

**Plugins & Diagnostics**

- Plugin render errors surface real diagnostics for developers (#11207)
- Renderer processes are labeled with project names in the memory popover (#11213)

### Performance

- Hidden cached project views stop doing full-rate terminal work (#11212)

### Bug Fixes

**Memory**

- Renderer memory in project views is capped while agents stream, and the shared WebGL glyph atlas is bounded so a streaming view plateaus (#11210)
- Memory-pressure reclaim passes free real memory and report what each lever freed (#11211)

**Terminal & WebGL**

- WebGL stays on visible standard terminals, not only the focused one (#11193)
- WebGL fleet-flip thresholds track the raised context cap (#11192)
- The dock pane X dismisses the preview instead of killing the running terminal (#11186)

**Files, Plugins & Forge**

- Third-party plugins can import React in packaged builds (#11208)
- A missing COEP header no longer leaves the HTML preview blank (#11200)
- The open-in-GitHub button links to the default list instead of a raw search (#11201)

**PTY**

- Closed a 60-descriptor-per-run leak in PTY host pooling (#11199)

### Other Changes

- The version-monotonic release gate skips an already-published version on re-tag, and re-upload is skipped for an unchanged version (#11185)

## [0.26.0] - 2026-07-15

Terminal editing gains real power — word-by-word cursor jumps and a type-anywhere rescue that routes stray keystrokes back to the agent you were talking to — while the forge toolbar starts reacting to local git activity instead of a fixed poll. A broad multi-window pass makes project context follow the window that acted, and a motion sweep smooths theme changes, toggles, and settings controls.

### Features

**Terminal**

- Jump the cursor a word at a time with Option+←/→ in the shell line editor (#11159)
- Type-anywhere rescue routes stray keystrokes to the last agent you typed to, and a locator surfaces an off-screen focused pane (#11147)

**Forge**

- Toolbar counts refresh off local git signals — ref movement and origin-behind — instead of a fixed timer, so merge sprees update promptly (#11153)
- A newly-added git origin is detected without reloading the project (#11161)

**Worktree & Pulse**

- Sidebar activity recency is unified across worktrees (#11099)
- Pulse coaching reframes from commit streaks to shipped outcomes (#11182)

**Motion & polish**

- Programmatic theme changes crossfade instead of snapping (#11178)
- The SegmentedToggle slides a thumb between segments (#11181)
- The settings nav slides an active indicator between items (#11176), and the SettingsCheckbox animates its checkmark on check-in (#11175)
- The empty-grid launcher staggers its entry and adds press feedback (#11180)

### Bug Fixes

**Multi-window & project context**

- IPC project context resolves from the sending window's identity, not the last-created window (#11131), and every window's foreground project counts as visible (#11123)
- Outgoing layout (#11127), copytree settings (#11125), and notification state (#11146) are keyed to the owning window/renderer instead of leaking across projects

**Focus & keyboard**

- Keyboard focus and the selected pane stay in agreement (#11150)
- Docked-terminal arrow keys no longer rove the dock rail (#11160)

**Panels**

- Maximize state is scoped per worktree (#11184)
- Enter a focused panel of any kind from the macro grid (#11132)
- The Review panel's Close button and Escape hit the real close callback (#11138)
- Dev-preview panels keep their chrome during first load (#11094)

**Settings, actions & updater**

- Failed settings persistence is surfaced and rolled back (#11145), and a failed update-channel load no longer silently falls back to stable (#11140)
- ActionService dispatch failures surface at three UI call sites instead of failing silently (#11144)
- The updater stops double-notifying and lets late renderers pull update state (#11141), routes install through the graceful-shutdown coordinator (#11129), and stable builds no longer identify as Beta (#11139)

**Terminal**

- Column math reserves scrollbar width so wrapping is correct (#11097)
- Agent terminal resizing is coordinated to avoid races (#11098)
- An inherited NO_COLOR is respected when defaulting FORCE_COLOR (#11142)

**Menu, window & platform**

- File-menu enabled states track project open/close (#11152)
- Fullscreen uses platform-appropriate APIs, and the Project Settings menu item is wired (#11135)
- Windows can reach the mic prompt, and a missing Linux settings binary no longer kills the app (#11124)
- Enter on a webview dialog's Cancel button now cancels (#11126)

**Security & data**

- Persisted runtime data is written owner-only on POSIX (#11148)
- Database maintenance never overwrites a good backup with a corrupt one (#11130)

**UI & interaction**

- Accent CTA text paints with the contrast-validated foreground (#11149)
- The notification inbox gains scroll shadows (#11179), the forge stat pill eases its hover tint and press snap (#11177), the re-entry summary animates out instead of unmounting instantly (#11174), and the AppDialog keeps its opacity fade under reduced motion (#11173)
- The toolbar commit count stays stable on switch-back (#11096)
- Clear logs is gated behind a confirmation (#11128)

## [0.25.0] - 2026-07-13

Scratch workspaces become a first-class place to work — nameable, with a real first-run launcher and bulk cleanup — alongside a generalized agent-completion system that adds Codex's $ Skills/Apps/Plugins picker. Rounding it out: browser panels dock properly, dock and maximize interactions settle, and memory-pressure recovery is markedly more robust.

### Features

**Scratch workspaces**

- Name a Scratch workspace instead of the default timestamp, and see that name in the toolbar pill and project switcher (#11075)
- Fresh Scratch workspaces now open a proper first-run launcher instead of the onboarding Welcome screen (#11076)
- Delete every scratch at once from the switcher's Scratch section (#11086)

**Completions**

- Agent completion discovery is now declarative per agent, and Codex's $ trigger surfaces its Skills, Apps, and Plugins in the picker with category badges and trigger-neutral ranking (#11043)

**Other**

- Open the diff viewer directly from a file in Changed Files (#11041)
- New agent.listAvailable action lets external agents discover the effective agent registry, and agent.launch now reports spawn status

### Performance

- Launching a recipe fanout admits as a single spawn batch, worktree pickup / diff tokenizing / palette hot paths are faster, PTY output analysis is throttled, and recipe startup is bounded (#11038, #11039, #11044)

### Bug Fixes

**Dock & panels**

- Browser panels can now be docked without vanishing (#11053)
- The dock rejects panel kinds it can never render (#11054)
- The drag placeholder is clamped to dock-chip height (#11055), and chips snap into place on drop instead of reflow-animating (#11063)
- Opening a new terminal while maximized returns to the grid (#11060), and a maximized tab group keeps the dock popover open (#11065)
- Stuck MCP focus-suppression leases expire so dock launches recover

**Scratch & project switching**

- Deleting a scratch now kills its agent terminals instead of leaving them running (#11079)
- The switcher no longer reserves blank branch space for scratches (#11084), and previous-project navigation works from a scratch (#11085)
- Project-switcher selection no longer vanishes for a step when arrowing past visible rows (#11071)
- Repository counts persist across switch-back so the toolbar pills don't reload and shift (#11078)

**Memory & other**

- 'Free memory' no longer blocks the Electron main thread and drops clicks (#11069), and memory-pressure recovery and renderer responsiveness are hardened (#10498, #10660)
- A restarted agent resumes its own pane's session
- The issues dropdown refreshes as soon as a self-assign lands (#11087)

## [0.24.0] - 2026-07-10

The diff viewer grows into a full multi-file review workspace, worktree sidebar updates land far faster, and recipe fanout cold-spawns in a single batch — plus fixes for GitHub panels reading "not connected", stale diff content, stranded tooltips, and a swallowed first click on inactive macOS windows.

### Features

**Diff review workspace**

- Opening a multi-file changeset now opens a dedicated review workspace: a file sidebar with change counts, review progress, a filter, and per-file viewed markers, in a fixed frame that doesn't resize as you step between files (#11028)
- `n`/`p` navigation flows continuously across file boundaries, `v` marks the current file viewed and advances, and viewed state stays in sync with the Review Hub (#11028)
- Changed images get a compare view with two-up, swipe, and onion-skin modes, and diff text size is now an S/M/L preference that persists (#11028)

### Performance

- Worktree sidebar updates land far faster — a single file edit surfaces 3.6× sooner, 50 rapid edits 11.4×, and external worktree adds/removes 2.2–2.6× (#11029)
- Launching a recipe across worktrees cold-spawns as a single bounded batch instead of one at a time (#11038)
- Faster diff syntax tokenizing, command-palette ranking, and worktree pickup on the interactive hot paths (#11037, #11039)

### Bug Fixes

- GitHub panels no longer read "not connected" while the toolbar counts work — a legacy GitHub token is backfilled into forge credentials (#11033)
- The diff review no longer shows stale content while open — it surfaces a refresh banner when the underlying diff changes (#11032)
- Tooltips no longer strand on top of a modal — every dialog open and close clears them (#11030)
- The first click on an inactive Daintree window now registers on macOS instead of only focusing the window

## [0.23.1] - 2026-07-09

A fast follow-up to 0.23.0 focused on keeping terminals responsive under heavy output — smoother concurrent scrolling across mouse-reporting TUIs and snappier keystroke echo under load — plus fixes for the file viewer inflating the app layout and the forge toolbar starting up empty.

### Performance

- Scrolling several mouse-reporting TUIs at once no longer serializes their redraws — every actively-wheeled pane drains inline instead of stalling up to 250ms behind the others (#11026)
- Focused terminal keystroke echo stays responsive under heavy background output — saturated keystroke-to-paint latency roughly halves (p95 ~84ms → ~52ms) and frame pacing returns to 60fps (#11023)

### Bug Fixes

- The file viewer panel no longer blows out the app layout on tall files — long files scroll within their own pane (#11024)
- Forge toolbar repository counts populate immediately on a cold start instead of sitting empty for 30–60 seconds after launch

## [0.23.0] - 2026-07-08

A performance-focused release: the app boots 25% faster, switching back to a recent project is near-instant, agent terminals appear 5× faster, and steady-state memory drops across every process — plus a fix for the 45–60s freeze when revealing a project with backlogged terminals. A new file viewer panel opens any text file alongside your terminals, and agents now tell you why they're waiting.

### Features

**File viewer**

- Open any text file in a read-only viewer panel — markdown gets a rendered view, with source and wrap toggles (#10982)
- File viewer panels dock alongside terminals, keeping scroll position and view mode between dock and grid (#10988)

**Agents & terminals**

- Terminals now show why an agent is waiting — approval, question, error, or prompt — in the header chip, waiting popover, fleet badges, and OS notifications (#10949)
- File links pointing outside the project offer "Reveal in File Manager" instead of dead-ending on a copy-path toast (#10947)

**Memory & diagnostics**

- The memory badge popover shows real totals split into app memory and terminal workloads — the actual footprint of agent CLIs and dev servers running inside terminals (#10946)
- Background workers and utility hosts trim memory under the efficiency profile, and "Why am I slow?" gains a worker summary (#10951)

**Worktrees & review**

- Worktree cards show "Checking status…" while git resolves and offer "Review & Push" for unpushed commits; the review hub's clean-tree state gains a Push button naming the commit count (#10945)

**macOS**

- Drop a folder on the Dock icon to open it as a project (#10979)

### Performance

- Cold app startup is ~25% faster and warm startup ~8% faster (#10970)
- Switching back to a recently used project is near-instant — ~70–200ms instead of a ~1.5s stall (#10965)
- Agent terminals become visible ~5× faster after launch, and back-to-back launches no longer queue at one per second (#10972)
- Bulk worktree creation drops from 19 seconds to under one for 20 concurrent creates (#10977)
- Agent-output analysis costs ~3× less CPU — 30 streaming agents drop from ~12% to ~3.4% of a core (#10975)
- Quiet git-status polls no longer re-render the whole app, cutting idle re-rendering ~75% at high worktree counts (#10978)
- Background status polling spawns half the git subprocesses (#10974)
- Steady-state memory drops ~87MB in a four-project benchmark via renderer purges and slimmer terminal processes (#10981), and terminal processes compact their heaps when idle (#10973)
- Terminal resize and reflow are ~45% faster, keeping splitter drags across an 8-terminal grid under the jank threshold (#10983)
- Hot-path sweep: faster log scrubbing and agent-state detection, less git-poll and IPC overhead, quicker first render (#10968)

### Bug Fixes

**Terminals & agents**

- Fixed the 45–60 second renderer lockup when revealing a project view with backlogged terminals (#10957)
- Sidebar overlay terminals spawn at their real size instead of 80×24, fixing garbled startup output and progressive corruption (#10940)
- Agent session history is recorded exactly once per run, and relaunched terminals no longer inherit a predecessor's stale size or launch metadata (#10950)
- A window mid-reload can no longer abort terminal crash recovery for every other window after a pty-host restart (#10969)
- Terminal memory protection no longer goes blind to analysis-worker memory, preventing out-of-memory crashes under heavy load (#10953)
- Composer autocomplete no longer accepts stale file matches on quick Enter/Tab, and the input tints amber when fleet broadcast is armed (#10943)

**Worktrees & git**

- Git changes from agents in background worktrees stream in live instead of staying invisible until a commit, and new worktrees appear immediately rather than after up to 90 seconds (#10956)
- The forge toolbar error stripe appears only for persistent stats failures — transient blips retry quietly on a graduated backoff

**UI & panels**

- Cold launch shows your last project's accent color, name, and emoji on the boot skeleton instead of a gray placeholder (#10952)
- Snoozed notifications resurface when they escalate to errors, and the "Needs attention" list shows "+N more below" instead of silently dropping threads (#10944)
- Restored dialog, palette, and dropdown entrance animations that had degraded to fade-only snaps (#10963)
- Lazy-loaded panels show skeletons matching their own layout instead of a browser-shaped placeholder (#10987)
- Docked terminal title bars are draggable, and dock-to-grid drags can land in any slot (#10994, #10996)
- Docked file panels show the inline "Move to grid" button (#10992)

### Other Changes

- Automatic pre-agent git stash snapshots are removed — agent starts no longer accumulate auto-stashes in `git stash`

## [0.22.0] - 2026-07-04

A terminal-reliability and session-continuity release. The rendering pipeline now prioritizes whichever terminal you're looking at under heavy multi-agent load, CPU-bound work moves off the main thread, and a family of scroll and detection bugs is fixed. Closed agent sessions are now journaled and resumable from a searchable list, the empty grid becomes a recipe-forward launcher, and user plugins gain a full lifecycle — hot enable/disable, background updates, and a startup kill-switch.

### Features

**Session resume & history**

- Every terminal close now journals a resume record, so a closed agent session can be reopened later (#10849)
- Browsable, searchable resume-session list in the panel palette and a dedicated launcher palette (#10851)
- Reopen Last Closed falls back to the resume journal when no live snapshot exists (#10852)
- Clear session history per-project or globally from settings (#10853)
- Resumable agent sessions are exposed to automation over MCP (#10854)

**Terminal**

- Empty panel grid is reworked into a recipe-forward launcher with quick actions and resume shortcuts (#10930)
- Cmd+K chord indicator becomes a searchable command HUD
- Alt-screen mode is configurable per-agent and globally (#10876)
- Reveal in file manager added to the file-link context menu (#10873)
- Panel renames follow a title-ownership ladder so a user-set title survives respawn, records, and duplication (#10929)

**Diagnostics & fleet**

- "Why am I slow?" snapshot surfaces the current performance bottleneck on demand (#10910)
- Dev-preview gains a diagnostics timeline, classified proxy 502s, and a Diagnostics drawer tab (#10936)
- Fleet run supervisor keeps broadcasts supervised past submission, with richer run history and MCP visibility (#10935)
- Review hub gains a merge-readiness rail and a read-only readiness action (#10932)
- Transcript-driven agent-state eval harness, plus approval/error waiting reasons in state detection (#10934)
- Zen mode header surfaces the count of agents waiting on input

**Plugins**

- Hot enable/disable of user plugins with no restart (#10887)
- Background update checks and an Update all queue (#10893)
- Startup plugin blocklist / kill-switch to disable a plugin at load (#10891)
- Skills contribution point — plugins can ship skills (#10892)

### Performance

- Prioritize the focused terminal in pty-host backpressure and batching so background agents can't stall the pane you're watching (#10877, #10878, #10879, #10880, #10881)
- Offload CPU-bound analysis, SQLite, copytree, and diff work to persistent worker-thread pools (#10920)
- Fix PTY flow-control accounting to restore render quality under heavy output (#10933)
- Pace headless-mirror parsing and write-buffer entries to stop scroll stalls in long sessions (#10857, #10858)
- Speed up main-process persistence hot paths as session history grows (#10907)
- Back off idle-agent polling and async-serialize event snapshots (#10906)
- Stop panel status-buffer flushes fanning out into O(worktrees) recomputes every frame (#10908)
- Batch wheel reports and throttle agent-output diffing on the render path

### Bug Fixes

**Terminal & agents**

- Stop Codex agent-detection flapping that destroyed terminal scrollback (#10911)
- Restored sessions keep their provider — launch env is persisted, so a resumed session no longer resumes on the wrong provider (#10922)
- Scrolling a mouse-reporting TUI no longer flips the agent state to working (#10925)
- Bound the reconciliation watchdog with a circuit breaker so it can't re-wrap a diverged terminal every six seconds (#10909)
- Alt-screen mode hint no longer misattributes Grok's default to the global setting (#10894)
- Treat private-mode CSI sequences as non-keyboard input; keep invalid slash-command drafts editable

**Layout & panels**

- Terminal grid no longer flickers between two layouts on resize or when adding a 7th panel (#10871)
- Cmd+W closes just the panel, not the whole window, when a dev preview is the only panel (#10859)
- Terminal scrollbar gutter is conditional on scroll mode, fixing the inconsistent scrollbar across panels (#10883)
- WebGL DOM-fallback threshold holds under a resource-profile downgrade (#10858)
- Zen mode status label no longer truncates
- Forge toolbar pills no longer render duplicated in dev mode (#10937)
- Assistant no longer duplicates or garbles agent output on view reveal (#10863)

### Other Changes

- Continue/Abort rebase buttons are dropped from the worktree card (#10921)

## [0.21.1] - 2026-06-30

A follow-up to the full-screen TUI scroll work in 0.21.0. That release smoothed wheel and trackpad scrolling in mouse-reporting TUIs, but lag and stutter remained under load — most notably a "smooth at first, then slow and stays slow" case. This patch finishes the job, retuning the wheel-input path to VS Code parity.

### Bug Fixes

- Fix laggy, stuttering scroll in full-screen mouse-reporting TUIs like grok, lazygit, and btop — including the "smooth at first, then permanently slow" case where an actively-scrolled pane latched into the Efficiency profile and never recovered (#10848)
- Pace wheel and trackpad reports per animation frame so a trackpad momentum flood no longer saturates the PTY round-trip, and convert scroll distance off the live rendered cell height so the feel holds at any font size (#10848)

### Performance

- Trim terminal resize storms and reduce hover-regex cost on the render path (#10848)

## [0.21.0] - 2026-06-30

A memory-reclamation release: projects can now free their memory on demand and idle background projects auto-close, backed by a round of memory-hygiene and lazy-loading work. Grok (xAI) joins the agent roster — with terminal scrolling retuned for mouse-tracking TUIs — as the Gemini CLI agent is deprecated.

### Features

- Grok (xAI) agent support — launch Grok alongside Claude, Codex, and the rest of the roster
- "Free memory" action in the project switcher releases a project's renderer and terminals without closing it (#10829)
- Idle background projects with no terminals auto-close to reclaim memory (#10830)
- Press a terminal's Cmd+1..9 hotkey again to maximize it, once more to restore the grid
- MCP: agent.listToolbar discovery action surfaces pinned toolbar agents to automation consumers (#10838)
- Trackpad and mouse-wheel scrolling is smooth and precise in mouse-tracking TUIs like lazygit, btop, and the Grok CLI — sub-line trackpad motion is preserved, and each wheel notch advances a sensible number of lines

### Bug Fixes

- The idle-terminal "Close Them" action now actually kills the terminals it lists (#10831)
- Empty-state grid no longer renders narrow on first load before snapping to the sidebar width (#10827)
- Plugin consent prompts time out instead of hanging when a plugin abandons them (#10841)
- Preserved agent-terminal snapshots are now bounded, fixing unbounded in-memory growth (#10839)
- Full-screen TUIs no longer leave a dead overlay scrollbar thumb on screen — the terminal hides it while the alternate-screen buffer is active, where there's no scrollback to scroll
- The worktree assignment toast now auto-dismisses instead of staying stuck on screen

### Performance

- Lazy-load the xterm ImageAddon and Unicode11Addon so they load only when first needed (#10840)
- Prune unbounded add-only maps and sets to curb steady memory growth (#10842)

### Other Changes

- The Gemini CLI agent is deprecated (kept working, no longer recommended) rather than removed (#8811)

## [0.20.0] - 2026-06-28

The plugin system reaches its 1.0 contract, per-terminal hibernation is removed for good, and project switching becomes near-instant — the largest release since the project opened up, spanning 179 PRs. Most of the surface-level work is a deep terminal-rendering and project-switch reliability pass; underneath it, the plugin and MCP automation surfaces both grow substantially.

### Features

**Plugin system (1.0 contract)**

- Release-ready authoring toolchain: `@daintreehq/plugin-sdk` and `plugin-testing` packages, a `plugin-vite` preset, and `daintree-plugin dev` hot-reload (#10485, #10494)
- Manifest contract frozen for 1.0 — `experimental_views`/`experimental_mcpServers` promoted to stable `views`/`mcpServers` (#10478, #10495)
- Installed plugins run out-of-process in a utility worker with OS-level crash isolation (#10550)
- Fully Promise-returning host API with capability-gated `host.process.spawn`, `host.fs`, and `host.git` (#10540, #10543)
- Just-in-time consent for high-risk capabilities (shell, fs/git writes, agent input), revoked when a plugin updates (#10551, #10555)
- Plugin-contributed agents are fully launchable and drive the working/waiting/completed state UI (#10574, #10601)
- Plugins can decorate worktree file rows and set live panel-title badges (#10568, #10599)
- Native UI prompts mid-command via `host.showQuickPick` / `showInputBox` / `showConfirm` (#10549)
- Plugin MCP servers get a detail subtab (status, last error, stderr, restart) and auto-restart on secret rotation (#10595, #10628)
- Plugin-provided MCP tools route through consent → audit → rate-limit, re-prompting when a tool's danger tier escalates (#10486, #10535)

**MCP server**

- Forge write operations over MCP — PR create/merge/comment/edit, issue create/close/label, and PR-review approve/request-changes (#10657, #10658, #10659)
- Terminal/agent exit metadata (exit code, signal, timestamps) so a clean finish is distinguishable from a failure (#10642)
- Parsed pass/fail check results on `terminal.getStatus` from tsc, ESLint, Vitest, and Jest (#10691)
- `browser.captureScreenshot` returns real image bytes, plus console reads and dev-preview/portal control (#10689, #10692)
- Worktree resource lifecycle and a host-pressure resource-profile snapshot over MCP (#10690)
- Per-terminal and fleet arm/disarm, plus `terminal.restart`, over MCP tier allowlists (#10687, #10696, #10712)

**Agents & presets**

- Agent presets carry an optional display title (e.g. "Claude [Z.ai]"), surfaced across the agent button, dropdown, tray, and scope banner (#10740)
- The preset dropdown splits each row — click to launch with that preset, the left gutter sets the worktree default without launching (#10726)
- About Daintree shows the running build architecture (Apple Silicon, Intel, or Rosetta) (#10503)

### Performance

**Project switching**

- Cold switches reveal a themed skeleton in ~150ms instead of freezing on the outgoing project for seconds (#10751, #10760)
- A busy overlay covers slow switches while warm switches stay flash-free, with feedback flipped on before the heavy snapshot/IPC (#10737)
- RAM-scaled warm view cache and workspace-host pool eliminate the evict/respawn churn that froze the main loop when rotating projects (#10760)
- The efficiency profile freezes cached views instead of destroying them, ending cold-start storms on rapid switching (#10748)
- Background projects pause git-status polling, fetches, and PR checks while hidden (#10746)

**Terminal & memory**

- Faster priority terminal restore via parallel rehydrate, with the on-screen terminal repainting first (#10533, #10534)
- Project hibernation now evicts the cached renderer (~100-500MB) instead of just killing PTYs, while keeping terminals alive (#10796)
- Batched host-log writes and a coalesced worktree-update bus remove multi-second keystroke lag under multi-agent load (#10770)

### Bug Fixes

**Terminal & rendering**

- Removed per-terminal hibernation — backgrounded terminals stay live instead of suspending and resyncing on reveal. This eliminates the recurring agent-TUI corruption (zebra striping, double-spacing, dropped output) across OpenCode, Codex, Gemini, and Claude (#10811)
- Alt-screen TUIs (OpenCode, vim, Gemini CLI) no longer garble on click or reveal — previously only a manual window resize fixed it (#10805)
- Fixed a 60fps WebGL atlas-resync loop that pinned a CPU core and sheared glyphs after a refocus; bumps `@xterm/*` to 6.1.0-beta.287 (#10798)
- Eliminated DOM-renderer zebra banding for alt-buffer TUIs on HiDPI displays (#10771)
- Hidden streaming agents no longer steal WebGL contexts and drop visible terminals to the slower DOM renderer (#10673)
- Agent terminals no longer return garbled after a project switch-back (#10508, #10637)
- Windows: an invalid ConPTY pid 0 no longer starts process detection or spams warnings (#10791)

**Agents**

- A crashed agent CLI reports as "exited" instead of getting stuck on "waiting" (#10821)
- Agents no longer stick on "waiting" during long heavy-streaming output (#10666)
- OpenCode resumes its latest session on restart instead of showing a failed-restore banner (#10824, #10825)
- Typing into a backpressure-paused terminal wakes it (#10717)
- Pressing Enter at Claude's workspace-trust prompt no longer spawns a duplicate agent (#10631)

**Project views & crash recovery**

- The crash-recovery dialog no longer reappears after being resolved on switch-back (#10810)
- A project view that loads the wrong internal page rolls back instead of getting stuck (#10804)
- Fixed the forge status toolbar rendering twice, and a persistent red error line on it, during rapid switching (#10808, #10762)
- Workspace-host OOM crash-loops are detected and surfaced instead of looping silently in "Reconnecting…" (#10733)

**Git & forge**

- `git rebase/merge/cherry-pick/revert --continue` works again after the simple-git 3.36 upgrade (#10789)
- Background git-fetch auth failures retry with backoff instead of suspending fetches for the whole repo (#10675)
- Commit search matches commit-hash prefixes, not just message text (#10817)
- Self-assigning an issue during worktree creation reflects immediately in the open-issues dropdown (#10537, #10678)
- Stuck mid-rebase/merge worktrees get an inline abort/continue recovery row (#10716)

**Security & privacy**

- The external MCP API-key `fullToolSurface` opt-in no longer bypasses the curated allowlist (#10710)
- Plugin log output is secret-scrubbed before it reaches the log buffer and console mirror (#10781)
- V8 heap snapshots in the logs dir are auto-pruned, clearing previously unbounded backlogs (#10732)

**UI & onboarding**

- Creating a custom preset no longer hijacks the agent default, and recipe launches now honor the selected preset (#10730, #10725)
- Custom preset colors no longer wrap the agent icon in a near-white tile on dark themes (#10724)
- Toned down two passive notifications and persisted onboarding dismissals across restarts (#10553, #10554)
- Restored drag-to-grid, drag-to-worktree, and reorder on docked panel chips (#10799)
- Diff-viewer and commit-body wrapping fixes in the dropdowns (#10629, #10719)

## [0.19.1] - 2026-06-14

Same-day hotfix for two regressions introduced in 0.19.0: agent working/waiting state detection broke, and agent terminal grids came back with garbled line wrapping after switching away from a project and back.

### Bug Fixes

- Restore agent working/waiting state detection broken in 0.19.0, including background worktrees stuck on "waiting" under the Efficiency profile (#10487)
- Reflow the agent terminal grid on project switch-back so line wrapping stays correct without a manual Redraw (#10488)

## [0.19.0] - 2026-06-14

Finer-grained control over permission bypass and a round of panel/tab reliability work. Skip-permissions becomes a real setting — a global toggle, a first-run onboarding step, and a tri-state DangerousMode — while the in-app assistant gains the ability to name and rename its terminals. The bulk of the release hardens panel tabs, terminal rehydration, and tooltip/focus behavior.

### Features

- Global skip-permissions toggle, with a tri-state DangerousMode for permission-bypass control (#10432)
- First-run onboarding step to set the global skip-permissions preference (#10433)
- Assistant can name agent terminals at spawn time (#10439)
- Assistant and MCP can rename terminals via terminal.rename (#10436)

### Bug Fixes

**Panels & tabs**

- Prevent duplicate-as-tab crash with a two-pane split enabled (#10438)
- Keep grid order when a panel gains a second tab (#10440)
- Background the previous tab on a docked tab switch (#10442)
- Stop a tab drag from arming the parent panel drag (#10443)
- Clean up orphaned panels on add-tab failure and guard tab-group hydration against malformed groups (#10441)

**Terminal**

- Retry-until-stable reveal sweep recovers garbled panes
- Rehydrate hibernated agent terminals on foreground project-view reveal
- Repaint the assistant terminal after a project-view reveal

**UI polish**

- Suppress stuck tooltips on focus restore (ProjectSwitcher, AgentButton) and fix ContextMenu right-click
- Diff viewer keeps a persistent, always-visible horizontal scrollbar and no longer nests a double scrollbar
- Stop duplicate idle-terminal notification toasts
- Quick-run input border stays visible (#10429)

### Performance

- Forge hover prefetch fires instantly and cache-first

## [0.18.2] - 2026-06-09

A responsiveness and memory pass on top of 0.18.1. Structural UI changes now animate through View Transitions, several mutations apply optimistically instead of waiting on the round-trip, and a per-subsystem audit trims steady-state memory — rounded out with command-palette and console-scroll fixes.

### Features

- Structural UI changes animate via View Transitions instead of snapping (#10339)
- Optimistic UI for staging, fleet delete, and project rename — actions apply immediately and reconcile on confirm (#10339)

### Bug Fixes

- Console scroll-to-bottom now aligns to the true bottom when the last row is taller than the viewport step
- Runtime-gated actions no longer leak into the command-palette MRU or repeat-last when picked from the palette (#10336)

### Performance

- Steady-state memory reductions across subsystems from a per-subsystem audit (#10338)
- Cut main-thread stalls in terminal buffer capture, filtering, and broadcast (#10339)

## [0.18.1] - 2026-06-08

A same-day follow-up to 0.18.0 focused on cold-boot and first-paint speed, with a few UX-polish fixes. Most of the work trims the startup critical path — deferring non-essential imports, batching boot reads, and unblocking the deferred-init drain — alongside hover and dismiss refinements in notifications and global banners.

### Features

- Notification rows swap timestamp and snooze for action buttons on hover via an overlay layer
- Global recovery banners gain dismiss support and inset for the OS window controls

### Bug Fixes

- Worktree sidebar no longer animates from its default width on project switch (#10321)
- Sidebar refresh spinner now spins immediately on a direct user action instead of deferring behind the Doherty gate
- ScrollIndicator no longer leaks a stale count from abandoned concurrent renders (#10316)

### Performance

- Defer the PluginService import off the first-paint path (#10322)
- Fold `system:get-tmp-dir` into the batched boot payload (#10326)
- Eliminate redundant `config.json` reads on cold boot (#10324)
- Unblock the deferred-init drain from slow github-auth and sync-log prune (#10325)
- Lazy-load the E2E notification backdoor off the first-paint path (#10323)
- Preload the App entry chunk and disable the Chromium Translate feature (#9771)

## [0.18.0] - 2026-06-08

The Daintree Assistant learns to show its work, and GitHub stops being special. The Assistant gains a figure rail, lightbox, and inline doc images, and surfaces its MCP grant lifecycle and live session tier. Underneath, GitHub was rebuilt as one forge provider among many — issue creation, "assign to me", and worktree actions now route through a provider-neutral contract. The bulk of the release is terminal reliability: wake/hibernation correctness, memory-aware resource governing, and a deep round of flow-control and stall-recovery fixes that were previously dead in production.

### Features

**Daintree Assistant & help**

- Figure rail and lightbox in the help panel (#9829); animated WebP demo loops in the figure rail (#10278)
- Assistant displays doc-search images, with clickable `[image #N]` references in the terminal (#9831, #9830); `help.displayImage` MCP tool backs it (#9828)
- MCP grant lifecycle surfaced in the Assistant panel (#10042); live help-session tier and grants shown in settings (#10032)
- Agent-stuck and reasoning-loop outcomes surface as an ambient pip (#10018)

**Forge provider**

- `createIssue` added to the forge contract; `github:create-issue` routed through it (#9960)
- Provider identity capability makes "assign to me" provider-neutral (#9963); `github:work-issue` and worktree workflow lookups routed through the provider (#9957, #9959)

**Terminal reliability**

- Batch-scoped scrollback restore surface with in-progress badge and failure banner (#9806); restore-aware settle/wait primitive with a batch variant (#9804)
- Held-duration, queue-depth, and data-loss gauges on the reliability-metric event (#9807); tier-transition metric at the activity-tier chokepoint (#9797)
- Cycles-based Tier-3 watchdog for stalled terminals (#9808) and a reconciliation watchdog for visible-terminal rendering (#9781)
- Lost agent sessions now signal on silent respawn (#9802); five terminal recovery actions gained keybinding hints (#9803)
- Structured flow-control snapshot in the diagnostics bundle (#10060); `agent:state-transition-dropped` diagnostic event (#9868)

**Resource governing**

- Memory-aware targeted trim with per-terminal memory attribution (#9904)
- Non-empty `envHash` pool keys warmed on project restore (#9810)

**Fleet & automation**

- Saved fleets ranked by frecency (#9955); durable run history for recipe and fleet runs

**Demo & video**

- Video recording pipeline with a richer annotation system, plus a demo-video-creator skill
- Demo mode can type and send keys into agent terminals (#10138); bell-shaped cursor moves with subtle overshoot (#10153)

**MCP & diagnostics**

- Internal help-session connections shown in MCP server settings (#10036); audit anomaly signals surfaced as a Tier-1 ambient indicator (#10022)

**Toolbar & UI**

- Settings editor mirrors the toolbar's two-sided layout (#9826); segmented controls grouped and framed in the browser toolbar (#9815)
- Customize entry added to every toolbar right-click menu (#9825); project pill interaction states polished (#9824)
- Pulse heatmap gains a legend and high-contrast support (#9819)
- Dev preview warns when HMR live reload silently dies (#9975)

### Bug Fixes

**Terminal wake, hibernation & flow control**

- Wake no longer reports success when snapshot replay failed (#9896); background-to-active wake no longer writes the same bytes twice (#9897)
- Suspended terminals resync when the wake path declines the snapshot (#9894); late wake no longer leaves a hidden terminal streaming at full rate (#9906)
- Held ingest bytes no longer leak port acks on hibernate or double-paint on wake (#9910); data-loss markers survive a hibernate/wake cycle (#9907)
- IPC flow-control ledger no longer mixes UTF-8 bytes with UTF-16 ack units (#9893); drop pulse no longer erases pause tracking for a still-paused terminal (#9902)
- Destroying a hibernated terminal no longer leaks its host element (#9909); spurious "Output dropped" marker on fresh agent-terminal start suppressed (#10309)
- Stall escalation and held-duration UI now live in production (#9898); stall-recovery banner can actually appear (#9889)
- Multi-window fan-out no longer drops terminal output for a saturated window (#9891)

**Resource governor**

- Governor heap signal now includes external memory where scrollback lives (#9905); utilization measured against its own cap (#9905)
- Stale "Paused (memory)" pill cleared after the governor disengages and across exit/restart/host-crash (#9895, #9899)
- Throughput gauge no longer underreports after idle gaps or misattributes pause deltas (#9903)

**Forge & GitHub migration**

- Per-project forge provider override now honored by every forge operation (#9984); `forge.validateToken` carries provider identity so the Test button can't hit the wrong forge (#9985)
- Forge credential save now reaches the provider impl (#9983); forge IPC handlers regained the rate-limit guard (#9956)
- Projects with no matching forge provider stop polling every 5s forever (#9997); non-elected sibling windows no longer pinned to a 5s poll cadence (#9978)
- Transient forge errors no longer clear PR rows (#9994); worktree fetch backoff restored after the RPC-bridge migration (#9987)
- PR detection no longer collapses "declined" to "closed" before linked state is composed (#9981); worktree open-issue/PR actions no longer report success when nothing opens (#9980)
- Removed the `github.*` one-release action aliases, five releases overdue (#9989)

**Crash recovery**

- Crash cause is now surfaced, and marker-only crashes get a log file (#10063); marker-only entries no longer stamp relaunch time as the crash time (#10062)
- GPU-crash fallback relaunch no longer recorded as a crash (#10065); failed crash-recovery restore no longer treated as success (#10064)
- Renderer-crash recovery page now shows its panel count (#10066)

**Context injection**

- Test Configuration panel no longer always shows zero excluded files (#10000); preview populates the file list and respects cleared/unsaved settings (#10002, #10004)
- Malformed `copyTreeSettings` no longer corrupts context generation (#10001); file tree no longer leaks gitignored entries in very large directories (#10003)
- Context-injection progress and cancel UI are now wired up (#10034)

**Artifacts & code blocks**

- Code blocks larger than the 5KB analysis window are no longer silently dropped (#9999); patch extractor no longer misdetects Markdown rules and lists as diffs (#9998)
- Apply-patch now shows a confirm and diff preview before mutating the worktree (#10020); renderer artifact store no longer leaks entries when terminals close (#10023)

**Accessibility & color-vision**

- Diff viewer respects color-vision-deficiency overrides (#10049, #10028); status-success vs status-danger gated under simulated CVD (#10052)
- Agent state on panel and dock tabs exposed to screen readers (#10024); collapsed panels no longer keep focusable children in tab order (#10025)

**Notifications**

- Toasts fired into a blurred window no longer auto-dismiss unseen and marked read (#10056); grid-bar history no longer marked seen while notifications are disabled (#10058)
- Advisory global banners no longer suppress actionable pane-local error banners (#10038); passive eventKind policies no longer silently demote or drop producer notifications (#10051)
- Resume banner no longer claims a session was resumed when the renderer used `--continue` (#10057)

**Browser & dev preview**

- Browser panels no longer share one session partition across all projects (#9965); JS dialogs dismissed on guest navigation and renderer crash (#9966)
- Dev-preview proxy no longer 502s against an HTTPS dev server (#9974); `ERR_FILE_NOT_FOUND` on main-frame load surfaced (#9966)

**Agent detection**

- Busy-agent teardown no longer publishes a spurious waiting transition and false notification (#9867); 1Hz status-line repaints can now recover a waiting agent back to working (#9874)
- Parallel-output promotion no longer strands the agent FSM in working (#9875); simple-output mode now runs the full detection layer set (#9873)
- Kimi boot and working patterns corrected (#9876)

**Fleet**

- Per-target overrides/skips reconciled when a pane leaves the armed set (#9973); broadcast-result IPC re-subscribes under HMR/test reset (#9967)
- Recipe grid keyboard model runs the focused recipe on Enter (#9962)

**Security & IPC**

- IPC handlers no longer leak raw Zod error detail to the renderer (#9883); path scrubbers now cover WSL UNC and non-C-drive Windows user paths (#10046)
- Preload-backdoor gate now scans main-process E2E backdoors too (#10026); WSL UNC validation centralized (#9901)

**Plugins**

- Plugin agent icon/name/color now update mid-session in the renderer (#9879); `createMockHost` realigned with the real `PluginHostApi` (#9878)

**Lifecycle**

- Deferred init queue halts at quit so tasks can't re-init torn-down services (#9881); deferred-init task failures now surface instead of being swallowed (#9885)
- Always-mounted dialog hosts auto-recover from render errors (#10017); palettes and dialogs stay mounted through exit animation

**Worktree sidebar**

- Reduced-motion respected on card chevrons; double-click collapse scoped (#10319); reconnect announcements ordered and sidebar header shift stopped (#10318)
- Reorder announced using the card headline, not the bare name (#10317); scroll-indicator count latched through its fade-out (#10316)
- Empty-state title gated on the deferred query (#10314); restart-service button label sentence-cased (#10313)

**CI & infrastructure**

- Nightly failure reports keep Windows shards and survive re-runs (#10059); stale-quarantine scan made order-independent and closes resolved issues (#10040)
- arm64 Windows build now smoke-tested before publish (#10030); nightly publish verifies CDN-edge metadata (#10031)
- Perf baselines gained a freshness warning and coverage gate (#10007); CLAUDE.md/perf docs corrected to match real CI gating (#10069)

### Performance

- `app://` assets served from disk instead of `net.fetch`; first-render chunk closure preloaded in index.html
- Plugin-MCP audit pre-warming deferred off the cold-boot path (#10073); copytree graph lazy-loaded off the readiness path (#10071)
- Demo-mode tooling lazy-loaded out of the production first-paint chunk (#10074); first-paint work cut in the new-terminal cold path (#9809)
- Warm project switch no longer delays terminal output behind worktree git load (#10075)
- Issue/PR dropdown revalidation gated on open state (#10125); CI-status enrichment dropped on unattended instances (#10124); toolbar counts decoupled from the first-page query (#10122)
- Action manifest cached per pinned WebContents (#9887)

### Other Changes

- Upgraded to Electron 42 (Chromium 148); `better-sqlite3` carries a V8 14.8 source patch so it compiles against the new ABI

## [0.17.0] - 2026-06-05

Light mode looks designed. The light-theme token engine was rebuilt for perceptual contrast, Bondi Beach became the gold-standard template, and the six remaining light themes were redesigned on it. Alongside: a live MCP tool-call activity strip in the Daintree Assistant, context-aware keyterm biasing for voice dictation, and a deep round of terminal project-switch and GitHub-count fixes.

### Features

**Light themes**

- Light-mode token engine reworked for perceptual contrast, with status-surface tokens and per-theme design knobs (#9708)
- Depth-budget and border-separation audits plus a second-round contrast audit across all light palettes
- Bondi Beach redesigned as the gold-standard light theme (#9711)
- Svalbard, Atacama, Bali, Table Mountain, Serengeti, and Hokkaido rebuilt on the Bondi template (#9714, #9709, #9710, #9715, #9713, #9712)

**Daintree Assistant**

- Live MCP tool-call activity strip with result summaries (#9759)
- Expandable recent-call history popover (#9760)

**Voice dictation**

- Context keyterms wired into transcription session start and the Deepgram connection (#9743, #9744)
- Keyterm biasing with terminal-derived terms ranked by frequency and recency (#9745, #9750)
- Dictionary words learned from transcript corrections (#9749)

**Dock & sidebar**

- Insertion indicator when reordering Content Dock chips (#9685)
- Recency band and recipe first-run cue in the Dock launch menu (#9682)
- Clearer move-to-grid affordance on dock chips (#9683); tightened waiting-agents popover (#9658)
- Visible keyboard cursor on worktree sidebar rows (#9667); per-section active-filter state in the filter popover (#9661)
- GitHub avatars in PR/issue tooltips, with creator distinguished from assignee (#9695)

**Other features**

- Broadcasting from the fleet hybrid input no longer requires a confirm step (#9722)
- Toolbar badge shows real open issue/PR totals instead of capping at 20+ (#9717)
- Dev preview uses the agent-terminal spinner for loading and restart states (#9763)
- Tooltips auto-dismiss after a hold window, with a per-tooltip opt-out

### Bug Fixes

**Terminals & project switching**

- Terminals no longer show stale or blank content on project switch-back until clicked (#9702)
- Redraw on one agent terminal no longer blanks a sibling pane (#9701); stale WebGL flashes on reactivation fixed (#9679)
- Daintree Assistant no longer leaks into the panel grid as a second agent (#9699), resumes instead of restarting on project switch-back (#9639), and wakes properly on project return (#9637)
- Cmd+W closes the clicked docked terminal instead of the Assistant (#9659)

**Recipes**

- Recipe-launched agent terminals paint on first mount instead of staying blank (#9649)
- Agent launch flags persist across recipe spawn and resume (#9650); model id passed into recipe initial commands
- Clone layout preserves docked panel placement (#9764)

**GitHub & worktrees**

- Toolbar issue/PR counts stay fresh via recency arbitration and adaptive polling (#9741); count badge matches what the dropdown lists (#9693)
- Worktrees with only a closed or declined PR count as waiting, not finished (#9731)
- Stuck "GitHub authentication failed" stripe retries on sync-badge click (#9736)

**Themes & settings**

- Live theme switches re-apply every token without a restart (#9716)
- Settings dialog color components respect the active theme (#9707)
- Skeleton CSS no longer leaks stale optional tokens after a theme switch; theme browser panel occlusion fixed

**Dev preview**

- Proxy supports IPv6-only Vite dev servers instead of 502ing (#9747)
- Restart options use an overflow glyph instead of a duplicate chevron (#9748); loading state fills the panel height

**Other fixes**

- Auto-update relaunch no longer treated as a crash (#9638)
- Crash fixed in a CDP debugger teardown race (#9647); orphaned hibernate sessions cleaned up on project delete or relocate (#9642)
- Focus-mode gesture and toolbar toggle no longer fight over Assistant visibility (#9641)
- Worktree sidebar: instant search filtering (#9663), accurate offscreen-count pills (#9666), screen-reader announcement fixes (#9662, #9665)
- Shortcut hints name the action instead of a bare "Tip:" (#9648); panel context menu uses sentence case with destructive items isolated (#9680)

### Performance

- Voice correction prompt restructured to be prompt-cache-eligible (#9746)

## [0.16.0] - 2026-06-02

The plugin manager grows up. Per-plugin configuration, capabilities, and permissions move out of the settings tab into a dedicated first-class view with a master-detail layout, source/state grouping, and filter-operator search, and a `daintree://` deep-link scheme can install or open plugins from outside the app. Alongside it: a round of memory-leak and long-session fixes (xterm dispose, PTY fd, disk-state growth), tightened destructive-action gates, and a large internal E2E-coverage expansion.

### Features

**Plugin manager**

- Graduated into a dedicated first-class view with a back button and OS window-control spacers (#9558, #9548)
- Master-detail layout replacing the inline settings panel (#9555); per-plugin settings now shown for disabled plugins too (#9549)
- Plugin list grouped by source and state (#9554); filter-operator search (#9557)
- Declared capabilities and danger surfaced in the manager (#9556); restart-required banner for pending changes
- `daintree://` deep-link scheme for plugin install and open (#9559)
- `contributes.agents` contribution point for registering agents (#9560)

**Worktree & motion**

- "Finished" chip added to the Worktrees Overview quick-state filter (#9607)
- Coordinated notification toast-stack motion (#9618); spring physics on the panel drag-overlay pickup (#9617)

**Destructive actions**

- Hardened destructive-action confirm/danger enforcement gates (#9567); confirm dialogs now block when an async preview fails to load (#9570)

### Bug Fixes

**Leaks & long-session stability**

- Bumped `@xterm/*` to 6.1.0-beta to fix the Terminal graph leak on every dispose (#9540)
- Released the master PTY fd on live-terminal teardown and exit (#9539); guarded against Windows ConPTY double-free
- Re-run disk reclamation across long sessions instead of only at boot (#9537); pruned orphaned diagnostic-store entries on panel/worktree removal (#9536)

**Rendering & state**

- Project-switch WebContentsViews no longer flash white on cold-start swap (#9573)
- Renderer-gone handler now distinguishes OOM from memory-eviction (#9572)
- Persist docked popover height across restart; keep the default when hydrating an unset value
- Dropped the blur filter from the AnimatedLabel crossfade for crisp text (#9615); moved discrete-feedback keyframes onto the front-loaded easing token (#9616); froze evicted background toasts at their exit position
- Stopped the PR CI status dot flickering on refresh (#9551)

**Plugins & MCP**

- Derived MCP `destructiveHint` from the danger classification rather than kind (#9568)
- Isolated cached manifest schemas from nested mutation (#9569)
- Resolved settings for launch-disabled plugins; swapped the `Plug` icon for `Package` across plugin UI

### Performance

- Coalesced overlay/scroll layout reads through a shared rAF throttle (#9580)
- Visibility-gated stray ungated renderer timers (#9583)
- Trimmed redundant per-chunk allocations in agent-state detection (#9581)
- Migrated audit-log viewers onto the shared minute ticker (#9582)
- Bounded background git file-watchers via an LRU budget (#9538)

### Other Changes

- Large E2E-coverage expansion across GitHub, Review Hub, fleet broadcast, notifications, plugins, terminal agent-state, new-worktree, panel layout, settings/theme, recipes, command palette, and adaptive recovery (#9588–#9599), plus a minimal online suite against the real GitHub API (#9600)
- Sharded unit tests across 4 parallel CI runners; nightly infrastructure hardening and an E2E watchdog
- Architecture documentation overhaul

## [0.15.0] - 2026-05-30

Daintree gains a plugin platform. The `.dntr` archive format, an atomic install/uninstall pipeline, a `daintree-plugin` CLI, the `@daintreehq/plugin-sdk`, a compound-capability lattice, and an MCP supervisor together let third-party plugins contribute commands, menus, keybindings, settings forms, and experimental views — with manifest-declared capabilities informing host-side policy. Voice input matured with client-side VAD, push-to-talk, and dictation target locking; dev preview now persists sessions across relaunch and surfaces a cross-worktree dashboard; and notifications gained a persistent inbox with OS Do-Not-Disturb awareness.

### Features

**Plugin system**

- `.dntr` archive format specified with a reference implementation
- Atomic plugin install — temp-extract, validate, swap, rollback — with install provenance persisted
- `daintree-plugin` CLI for new/validate/package/install/uninstall
- `@daintreehq/plugin-sdk` public export boundary defined
- Compound-capability lattice with manifest scopes (#9247) and per-boundary exception containment
- Drag-and-drop `.dntr` install in the settings tab; sideload from Windows/Linux second-instance and macOS `.dntr` file association
- Bounded fetch for install-from-URL; manual update check with settings-preserving reinstall
- Uninstall with dispose cascade and secret-preservation prompt; enable/disable for user-installed plugins
- `contributes` wired end to end — commands, context menus (with `when` evaluation), keybindings, generated settings forms, and `experimental_views` as panel kinds (#9229, #9289)
- Inline renderer host for plugin views; `plugin://` static-asset protocol and `plugin:` CSP scheme
- Host API — `host.settings`, `host.dispatch`, `host.registerAction`, `host.showToast`, host import map
- `daintree.*` namespace locked to first-party plugins; typed `plugin.invoke` channels with Zod schema + capability gate
- Structured audit log for plugin-action dispatch and `plugin:invoke` failures
- `PluginMcpSupervisor` spawns stdio MCP subprocesses with inbound consent, permission gating, and lazy two-tier tool discovery (#9171)
- Plugin diagnostics export and a host contract test harness with sample plugin

**Voice input**

- Client-side VAD replaces the blind 2s commit timer
- Push-to-talk recording mode and a pre-recording arming state for target confirmation
- Dictation target lock with recent-targets memory; pause state (#9191); interim text rendered as a ghost widget to preserve undo (#9172)
- `TranscriptionProvider` abstraction with a Deepgram backend; WebSocket resilience
- Structured error model with severity-based recovery (#9171); data-flow disclosure in Voice Settings

**Dev preview**

- Running sessions persist across relaunch (#9094) with a PTY-layer crash-loop guard
- Promoted into a Portal tab; cross-worktree dev-server dashboard
- Framework-aware npm script detection with cached dirs; script picker in the running pane header
- Stable `*.localhost` proxy origin so cookies/localStorage survive restarts; sign-in token handoff for open-in-real-browser
- `Cmd+R` reloads the focused dev preview (#9497); cert/SSL failures get a distinct error overlay

**Notifications**

- Persistent inbox with age-based retention; OS-level Do-Not-Disturb awareness (#9188)
- Per-thread snooze with Linear-parity keybindings; "what will fire" gate summary
- Diagnostic row actions and a toggle action routed through `ActionService`

**Browser & file viewer**

- Back/forward sourced from Chromium NavigationHistory; webview crash and unresponsive state surfaced
- Match-case toggle in the find bar
- Diff-mode hunk position indicator and sticky scope header in the code viewer

**Recipes, themes & worktree**

- Batch-spawn recipe panels in a single layout commit; live variable-resolution preview in the editor; shadowed recipes surfaced (#9195)
- Cross-theme accent distinctness restored (#9225); contrast validator extended to rgba tokens; ANSI/syntax colors validated across all built-in themes; surface elevation ramps evened out
- Issue assignment made visible and reversible (#9181); dev-server state surfaced on the dashboard; focus restore and file-stepping in change viewers

**Diagnostics & recovery**

- Perf tab with live metrics and CI budget status; prebuilt redactions, time window, and GitHub handoff
- Pre-crash action trail and report preview in the crash dialog; central demotion hook with category opt-out
- macOS silent-install-failure detection for auto-update; bounded notarization wait with a recovery path

### Bug Fixes

**Security & privacy**

- Every `shell.openExternal` funneled through the `openExternalUrl` allowlist; renderer `authUrl` validated before side effects
- E2E test backdoors stripped from production builds
- PII leaks closed in crash report titles and Windows arg paths; scrubbed stack surfaced in the production crash fallback
- Path-bearing IPC handlers hardened, clipboard image bytes capped, and a symlink-extension bypass closed

**Terminal**

- Failed spawn state persisted and retry deadlock prevented; manual restart banner with locked input and parallelized IPCs (#9164)
- Hybrid input bar and voice-active guard gated on reconnecting/restarting state
- Single-action rule enforced on error banners

**Windows, portal & persistence**

- `win.show()` gated on dom-ready to eliminate the blank-window flash; show-fallback timer cleared on close
- Portal white flash eliminated and embedded state preserved across overlay cycles; focus returned on hide; drag listeners cleaned up on unmount
- User config preserved on corruption and write failure; backup kept consistent with the durable primary write

**Dock & accessibility**

- Empty dock stays interactive; spurious-close guard replaced with a migration-aware focus guard
- VoiceOver announcements kept alive while modals are open; close-then-announce formalized; correct `ariaNotify` priority with stale-replay prevention

## [0.14.1] - 2026-05-27

Bugfix follow-up to 0.14.0. Terminal regressions around Tab passthrough, F11 in screen-reader mode, and suspended process kill are fixed; dev preview now coordinates port release, Vite port injection, destructive-confirm content previews, and stuck-tier thresholds; worktree delete waits for a running dev preview to stop.

### Bug Fixes

**Terminal & keyboard**

- Tab passes through to PTY for shell autocomplete (#9082)
- Bare F11 no longer toggles fullscreen when the terminal is focused (#9104)
- Suspended PTY descendants woken with SIGCONT before SIGTERM (#9085)
- Focus-region rebinds to bare text keys no longer steal terminal input (#9105)

**Dev preview**

- Stop path waits for TCP port release before declaring stopped (#9088)
- `--port` injected into Vite-based dev commands so they honor the allocated PORT (#9092)
- Destructive confirm dialog shows the concrete content preview instead of a generic warning (#9086)
- Stuck-tier banners retuned and Tier 2 suppressed during mid-compile (#9099)

**Worktree**

- Running dev preview stopped before worktree delete (#9084)
- Portal option dropped from worktree sidebar issue/PR menus (#9103)

### Other Changes

- Lint guard prevents direct assignment to `autoUpdater.channel` from flipping `allowDowngrade` (#9123)

## [0.14.0] - 2026-05-26

GitHub and forge traffic was overhauled — host-side batch loading, cross-window GraphQL coalescing, an ETag-gated REST activity probe in front of PR detection, and in-band CI aggregates folded into the list query make PR and issue surfaces materially cheaper to poll. A broad accessibility sweep landed across menus, dialogs, palettes, the assistant, and forced-colors mode. The #8957 panel-refactor epic completed: `PanelInstance` is now the renderer carrier and `TerminalInstance` is gone. Five performance budgets gate every PR with a sticky summary comment.

### Features

**GitHub & forge**

- Host-side BatchLoader coalesces forge provider calls behind a single bridge (#9043)
- Forge contract gained freshness pass-through and `reviewDecision` (#9044)
- Caching, in-flight dedup, and a probe gate now flow through the forge provider (#9046)
- Per-query GraphQL `rateLimit.cost` captured for quota diagnostics (#9052)
- Budget throttle wired into renderer polls; redundant `/rate_limit` timer dropped (#9054)
- Repo-level REST ETag probe runs in front of PR detection (#9056)
- PR-poll boost cadence decays on stuck CI checks (#9057)

**Accessibility**

- Automated focus-ring visibility validation (#8940)
- `prefers-contrast: more` expanded beyond terminal panel borders (#8939)

**Notifications**

- Notify routing centralized in an EventKind policy manifest (#9007)
- Threads re-promoted on severity escalation and un-snooze (#9008)
- `useSkeletonDisplayFloor` minimum-dwell hook added with documented Suspense interaction (#9005)

**Panels & welcome**

- Panel kinds can now diverge on dock and focus behavior via per-kind descriptors (#8946)
- Property-syntax variance enforced on `PanelKindConfig` via lint rule (#8961)
- Backgrounded panels are now eligible for hibernation (#8965)
- Welcome screen drives one clear first step (#8955)
- First-run setup wizard split into discrete steps (#8966)
- Recipe runner empty state surfaces detected run-command suggestions (#8947)

**UI & interaction**

- Bulk Empty trash action with confirm dialog (#8962)
- Kinetic enter cue distinguishes fleet preview from multi-select (#8995)
- Slim panel grid scrollbar with tinted gutter (#8913)
- SkeletonHint long-wait escalation redesigned (#8910)
- Source PR captured when creating a worktree from the PR dropdown (#8888)

**CI & budgets**

- Five performance budgets gate every PR (renderer bundle, first-render chunk, renderer imports, import budget, compiler bailouts) (#8900)
- Module-set and per-T0-chunk gates added to the renderer-import budget (#8890)
- First-render chunk budget wired into CI with sticky PR comment (#8898)
- All five budget summaries post as one sticky PR comment (#8901)
- Compiler bailout ratchet is now severity-aware (#8892)
- Per-rule ESLint warning counts tracked in the ratchet (#8891)
- Markdown summary emission added to budget-check scripts (#8899)
- PR-trigger arm added to the fix-with-test ratio gate (#8897)

### Bug Fixes

**Accessibility & keyboard**

- `aria-keyshortcuts` exposed on context and dropdown menu items (#8941)
- ARIA live regions and list semantics added to the shortcut reference dialog (#8943)
- `EmptyState` aria-live announcements debounced to stop screen-reader floods (#8971)
- Three live-region bugs silently dropping screen-reader announcements (#8942)
- Macro-focus region landmarks polished for screen readers (#8931)
- Key-state transitions announced to screen readers (#8937)
- Command palette accessibility polished (#8929)
- Terminal pane accessibility gaps for screen-reader users closed (#8935)
- Toolbar shortcut discoverability gaps closed (#8938)
- Status indicators and toggles restored in forced-colors mode (#8936)
- Forced-colors fallbacks added for chrome selection states (#8932)
- Four JS reduced-motion gates now respect the Daintree reduce-animations toggle (#8930)
- Aria-modal dropped on exiting palette dialog (palette handoff overlap, #8948)
- Visible focus state restored on the Daintree Assistant (#8903)
- Focus rings restored on browser webview and sidebar rows (#8933)

**GitHub & forge**

- Caching and in-flight dedup restored in the CodeForge data path (#9053)
- Unbounded `reviewThreads` GraphQL pagination capped at 5 pages (#9059)
- Redundant tooltip GraphQL calls eliminated via list-query cache prewarm (#9058)
- GitHub rate-limit REST blocks now clear proactively via timer (#8974)
- Bulk worktree create surfaces self-assignment failures instead of swallowing (#8975)
- Drag preview status indicator matches the canonical agent state icon and color (#8973)

**Panels, focus & dialogs**

- New-panel focus policy decoupled from spawn provenance (#8945)
- Additive-direction gaps in panel-kind serializer ratchet closed (#8959)
- `BASE_PANEL_FIELDS` lockstep compile-time enforced in panel persistence (#8960)
- Remaining panel-kind registries pinned with `satisfies` (#8958)
- Trash and background group restore metadata de-anchored (#8944)
- Dialogs accept `restoreFocusTo` for logical-successor focus when the trigger unmounts (#8970)
- Open popovers reposition when the right-side panel toggles (#8969)
- Anti-flicker palette gate split into typed-input (200ms) and discrete-action (400ms) tokens (#8993)
- Review & Commit loading states shape-match with skeletons (close-mid-load crash fixed) (#8908)

**UI polish**

- Toast dwell defaults lowered toward the industry midpoint (#9009)
- Floating-UI entry motion tightened (slide and scale) (#8968)
- Armed-state ring on toolbar buttons now snaps instead of fading (#8967)
- Accent fills removed from multi-select checkboxes and switches (#8950)
- Fleet-preview enter cue stays invisible under performance mode (no #)
- Tooltip and shortcut-hint reopen on the command palette button suppressed after focus restore (no #)
- Surface-highlight lift scoped to the assistant header instead of the full aside (no #)
- Assistant grid terminal-selected chrome suppressed when the assistant has focus (no #)
- Voice keyframes cleanup + CLAUDE.md drift corrected (#8934)
- `Cmd+Shift+V` routed to the focused Daintree Assistant; assistant dictation shortcut added (#8887)

**Agents & dev preview**

- Antigravity auth detection uses inherited Gemini OAuth paths instead of a nonexistent path (#8918)
- Dev-preview server now stops on background, matching trash behavior (#8963)
- `GitInitDialog` spinner Doherty-gated and the silent commit-message default removed (#8956)

**Terminal**

- Redraw menu item added to the panel header and context menu (no #)

**CI & tests**

- Nightly fix-with-test ratio gate tightened against sampling noise (#8896)
- Bundle-budget failure message no longer references a non-existent label (#8894)
- Silent budget-override flag replaced with a linked-issue gate (#8902)
- `lint-ratchet` ESLint subprocess heap bumped to 4 GB (no #)
- Nightly workflow stabilized (no #)
- `opencode-online` E2E suite env-gated when OpenCode is absent (#8883)
- Voice-input Clear-button selector tightened to avoid disabled-button match (#8882)

### Performance

**GitHub & forge**

- GraphQL activity probe replaced with REST events + ETag (#9041)
- Numeric `#N` and range searches batched into a single GraphQL query (#9047)
- Required-checks signal folded into `LIST_PRS_QUERY` via in-band aggregates (#9060)
- Forge-bridge GraphQL calls coalesced across Electron windows (#9055)
- Tooltip and CI lookups batched at the forge bridge

**Layout & build**

- CSS layout containment added to resizable sidebar and assistant columns (#9014)
- First-render chunk seed list derived from the panel-kind registry (#8895)

### Other Changes

- TerminalInstance fully drained from the renderer store — `PanelInstance` is the carrier (closes #8957)
- `EmptyState` user-cleared scale narrowed to `sidebar | canvas` (#8972)
- Tab-group dissolve and recreate deduped across background and trash (#8964)
- Redundant motion wrapper removed from `SortableTabButton` (#8996)
- Shared agent welcome card eligibility check extracted from `WelcomeScreen` (#8952)
- Accent restraint tightened to per active focus region (#8953)
- Accent-guard allowlist hygiene checks added and stale entries audited (#8954)
- Forge `matches` contract corrected — exact-hostname only, no glob support (#8949)
- Stale forge/github routing comments corrected (#8951)
- Five performance budgets documented as PR-build gates (#8980)

## [0.13.0] - 2026-05-24

The panel grid was reworked from count-driven to size-driven and now scrolls when fleets exceed the viewport, with a custom scroll chrome that survives panel churn. Cold-start trimmed further — PTY and workspace hosts fork concurrently, app:boot IPC overlaps the first render, and four background services defer past first paint. The action palette grew pinning, scope chips, mode-prefix routing, and destructive-action disclosure. The Daintree Assistant surfaces launch failures, MCP cascade, and pinned context inline. Antigravity (agy) joins the built-in agent roster.

### Features

**Panel grid**

- Size-driven scrollable grid replaces the count-driven layout — large fleets scroll instead of crowding (#8805, #8830)
- Custom GridScrollbar replaces the native scrollbar and stabilizes against panel open/close (#8858)
- Automatic grid recalibrated for laptop and wide displays

**Action palette**

- Pinning and eviction on the empty-query rail (#8815)
- Scope chip and mode-prefix routing narrow the search context (#8812, #8814)
- Destructive classification surfaces on action rows (#8825)
- Frecency now drives the MRU bonus (#8823)
- Enter on a disabled row is a silent no-op

**Command palette**

- Dedicated command-palette toolbar button (#8813)

**Daintree Assistant**

- Inline banners surface launch failures instead of leaving the panel blank (#8773)
- Version gate gained a Check again button so an indeterminate probe is recoverable (#8774)
- Launch FSM phase is shown in HelpPanel during auto-launch (#8771)
- Pinned ActionContext binding shows in the HelpPanel footer (#8772)
- Resume-latest fallback when session-ID capture fails (#8787)
- Daintree Assistant tab discloses the MCP-server cascade (#8777)

**MCP server**

- Stopping the MCP server now confirms and gracefully drains (#8779)
- Settings tab surfaces currently connected clients (#8778)
- McpConfirmDialog hardened with a read-time cooldown (#8824)

**Agents**

- Antigravity CLI (agy) added as a built-in agent (#8808)
- Terminal agents identified by executable image path, not just title heuristics (#8790)
- Agent model lists and context windows resolve at runtime (#8789)

**Crash safety**

- Help-session PTY reaping extended to macOS and Linux (#8769)

**Theme**

- Low-contrast accent color overrides now surface a contrast warning (#8822)

**Worktree sidebar**

- Bordered-row loading state replaced with shimmer cards (#8804)

**Actions**

- New isVisible structural hide-tier on ActionDefinition (#8816)

### Bug Fixes

**Worktree**

- Worktree sidebar shows the linked PR under the issue title again — forge provider calls now route through the IPC bridge (#8870)
- Upstream sync badge no longer merges counts or pulses on every poll (#8872)
- Worktree sidebar branch indicator preserved when the GitHub fetch hasn't landed yet (#8851)
- Renderer preserves issueNumber on issue-not-found and derives a readable title from the branch

**Terminal & grid**

- Bulk-opening agent terminals no longer leaves a second pane blank (#8864)
- Clicking between agent terminals no longer flips state to working (#8865)
- Grid keyboard navigation reads column counts from the rendered grid snapshot (#8857)
- Move-up/move-down terminal actions use the real grid width (#8859)
- Terminal buffer repaints after DOM→WebGL renderer swap on attach
- Optimistic close wired to all grid panel close paths; pending resize cancelled
- Grid scrollbar uses scrollTo() and forwards wheel events correctly

**UI polish**

- Combobox trigger buttons restore truncation (#8843)
- Toolbar issue/PR count badge no longer shows a persistent dash (#8826)
- Freshness clock glyph no longer clips in the toolbar pill (#8849)

**Boot & host stability**

- Utility-host bootstraps hardened against native-load hang (#8829)
- GpuCrashMonitor kept eager so its listener installs before the GPU process spawns (#8817)
- Pre-ready spawn replay and PATH-refresh gate hardened (#8827)
- Cold-switch paint gate tightened (#8818)
- Workspace prewarm-path derivation hardened against errors

**MCP & GitHub**

- MCP confirm-dialog cooldown render-gap and timeout overlap closed
- GitHub toolbar count badge preserves confirmed-zero counts and bounds snapshot TTL
- GitHub bulk-create dialog view registered eagerly so it always opens

### Performance

**Cold start**

- PTY host fork deferred past first renderer load (#8827)
- Workspace host forks concurrently with the PTY host (#8828)
- app:boot IPC overlaps the first render via React `use()` (#8820)
- Four background service inits deferred and the DB-maintenance probe made lazy (#8817)

**Build**

- Package sideEffects declared to activate lazyBarrel (#8819)
- domMax chunk genuinely deferred via $initial-scoped vendor-motion split (#8821)

### Other Changes

- Worktree sidebar no longer shows a redundant 'dirty' label (#8868)
- `.antigravitycli` directory now ignored

## [0.12.1] - 2026-05-22

Patch release closing six issues found in 0.12.0 — the file diff viewer always failed to load, the workspace sidebar hung when a project folder was missing, and the Daintree Assistant silently dropped an unsupported saved agent preference. Also lands faster panel closing plus fleet-scope and picker-footer polish.

### Bug Fixes

- Daintree Assistant now explains when a saved preferred agent is unavailable instead of silently falling back to none (#8775)
- File diff viewer no longer fails with "Failed to load diff" (#8800)
- Workspace sidebar no longer hangs when a project folder no longer exists (#8796)
- Fleet broadcast no longer auto-enters fleet scope on raw input (#8797)
- Decluttered the footer in the cold-start arm-terminals picker (#8802)
- Removed the accent color from the sidebar arm-matching button
- Grid terminals now fit synchronously to avoid a layout flash on open

### Performance

- Closing a grid panel now feels instant — the panel hides immediately while teardown runs deferred and coalesced
- Chunked the terminal resize pass to prevent a renderer freeze when closing panels with Cmd+W

## [0.12.0] - 2026-05-21

A large release centered on cold-start and memory — the boot path was instrumented end to end and trimmed, and the memory-pressure mitigation ladder is now closed-loop. Fleet broadcast, crash recovery, and the worktree sidebar were each substantially reworked; forge integration was generalized off GitHub into a provider model, and the MCP server gained audit tooling and abuse caps.

### Features

**Forge & plugins**

- Forge provider model — remote-URL routing selects the active provider, with global default and per-project override settings (#8057, #8110, #8111, #8112)
- Plugins can register forge providers and contribute per-file forge badges via a file-decoration API (#8058, #8511)
- Unified Code Forge settings tab replaces the separate GitHub and Forge tabs, with real per-provider settings and auth surfaces (#8329, #8330, #8454, #8525)
- Preferences gained a Forge Integrations section (#8064)
- Commit-author avatars now resolve through a forge-agnostic provider system (#8514)

**Fleet broadcast**

- Per-target edit and skip in the broadcast popover (#8691)
- Fuzzy matching replaces substring/regex in the fleet picker (#8695)
- Cold-start fleet picker can toggle replace vs append (#8694)
- Broadcasts confirm on the resolved fan-out rather than the source draft (#8689)
- Saved fleets split into Pinned and Smart-Sets sections, with frecency ranking (#8692, #8693)
- Fleet preset menu items show armed panel count and dim unmatched panes on hover (#8688, #8696)

**Worktree sidebar & overview**

- Virtualized worktree sidebar with keyboard-accessible windowing (#8393)
- Worktree rows show blocking git states, dirty status, last commit author and time, base-branch divergence, and fetch staleness (#8380, #8381, #8382, #8483, #8484, #8485)
- Row badges are ordered by salience and surface alarms when the sidebar is collapsed (#8379, #8763)
- Worktrees overview gained multi-select, keyboard navigation, clickable aggregate stats, and bulk close/remove (#8385, #8653, #8655, #8766)
- Worktree filter chip counts switched to disjunctive faceting (#8390)
- Placeholder card renders while a worktree is being created; delete progress shows on the card (#8414, #8417)
- Sidebar surfaces filter scope, drag-disabled reasons, and a disabled drag handle when reorder is unavailable (#8391, #8395)
- Worktree lifecycle failures are now recoverable from the card (#8401)

**Terminal**

- Terminal search gained an overview ruler, regex error surface, whole-word toggle, and search history recall (#8532, #8539)
- Hibernated terminals are surfaced in pane chrome with a new Sleep action; hibernation is idle-aware and memory-pressure adaptive (#8534, #8536)
- Double-click a panel title to maximize it (#8707)
- Last-active panel per worktree is prioritized on restore (#8703)
- Terminal dock actions are exposed to the Daintree Assistant (#8594)

**Dev preview**

- Dev preview toolbar reaches parity with the browser pane — screenshot, devtools, console capture, rotation, DPR, and zoom-to-fit (#8262, #8268, #8279)
- Viewport presets use full device emulation instead of a user-agent swap (#8278)
- Staged stuck-start UX replaces silent auto-restart, with tiered restart vocabulary and an explicit Stop control (#8275, #8276, #8277)
- Empty state shows detection preview and a runner picker; blocked-navigation banner was rebuilt (#8263, #8267)
- Broader run-command detection with Procfile/mise.toml support and pre-launch port extraction (#8266)

**MCP server & assistant**

- MCP audit settings with filters, search, NDJSON export, and latency SLO bands (#8437)
- Audit records correlate to assistant turns; a turn-outcome diagnostics view and in-process anomaly detector surface operator signals (#8430, #8433, #8438)
- Progressive tool disclosure in the MCP manifest (#8459)
- Time-bounded per-tool grants replace sticky tier elevation, with an abuse cap on repeated auth failures (#8442, #8467)
- HybridInputBar is wired into the Daintree Assistant (#8185)
- Runaway-loop protection rate-limits the CallTool path (#8468)

**Crash recovery & safe mode**

- Crash recovery defaults to silent restore with a clearer opt-in (#8677)
- Safe mode quarantines repeat-suspect panels instead of dropping all panels; suspect panels are surfaced more visibly (#8679, #8704)
- Watchdog-disabled state now shows a recovery banner (#8674)

**Toolbar & dock**

- Right-click "Unpin from toolbar" works across all live toolbar buttons; plugin buttons render as hideable rows in settings (#8182, #8183)
- Keyboard navigation added to the dock chip rail (#8170)
- Voice recording stays pinned out of toolbar overflow while actively recording (#8158)
- "Copy path" surfaces in the modal and toolbar project pickers (#8222)

**Settings**

- Settings tab content prefetches on hover/focus (#8760)
- Cross-scope settings search merged with a per-row scope chip (#8235)
- Unified override-vs-inherit UI across project-settings tabs (#8238)
- Default worktree recipe selector moved onto the Recipes tab as a per-row pin (#8233)

**Other**

- Cross-project shortcut to focus the next waiting agent (#8418)
- Destructive confirms wired across terminal, session, and remaining direct-IPC bypass sites (#8242, #8245)
- No-worktree main-canvas empty state was reworked (#8645)

### Bug Fixes

**Fleet broadcast**

- Progress counter no longer hidden for small fleets; counter is duration-gated (#8686)
- Cancel announcement now includes the skipped count (#8687)
- Targets no longer left armed on ENOTCONN/ENXIO/EINVAL; dead PTYs auto-disarm on structured broadcast (#8690, #8706)
- Retry no longer fires empty writes; partial failures surface inline (#8705)
- Raw broadcast no longer leaves a stuck directing state or writes to hidden cross-worktree terminals (#8255)

**Worktree**

- Worktrees no longer marked finished while an agent is still working (#8223)
- Phantom sidebar rows clear after an external worktree removal (#8510)
- External worktree removes are no longer swallowed by the topology suppress window (#8412)
- Watcher degradation now has a persistent indicator and recovery path (#8413)
- Worktree-load failures surface instead of triggering a partial switch rollback (#8400)
- Teardown phase status is no longer overwritten when the next phase starts (#8406)
- "All caught up" no longer shown for empty worktree filters (#8650, #8745)
- Clone-into-project flow tightened, with a GitHub-aware recovery action on auth failure (#8408, #8411)
- Sidebar zero-result empty states now have a path back to the overview (#8383)
- In-flight worktree delete mutations recover across host crashes (#8405)

**Terminal**

- Focus no longer jumps from xterm back to the hybrid input on agent panes (#8487)
- Unfocused terminal panes no longer swallow shift+click or leak drag events (#8531)
- Scrollback restore failures surface as an inline warning instead of failing silently (#8535)
- Visible terminals fully refresh on project switch-back (#8562)
- Stale panel chrome from memo comparator drift fixed (#8588)
- Per-pane terminal banners are suppressed while the PTY host is down (#8676)
- Agent state detection no longer depends on terminal panel size (#8701)
- Panel grid no longer shrinks agent terminals below a usable size (#8702)
- ResourceGovernor no longer flaps between pause and force-resume under load (#8616)

**Crash recovery & safe mode**

- GPU crash monitor hardened against no-op restarts and non-atomic flag writes (#8671)
- Main-process watchdog hardened against false-positive SIGKILLs and slow-leak crash loops (#8672)
- Slow-flap blind spot closed in the crash-loop guard decay window (#8683)
- Corrupt crash-loop state is quarantined and stale temp files are swept (#8684)
- Global recovery banners coordinate with stacked precedence (#8678)
- GPU ANGLE fallback state now has a UI signal (#8673)
- Emergency recovery reset and crash-recovery reset are gated behind a confirm with preview (#8675, #8697)
- SafeModeBanner restart elevated to a destructive confirm with a View logs action (#8685)

**Dev preview**

- Dev preview joins project URL history and preserves its route on restart (#8273)
- render-process-gone and unresponsive states surface as inline banners (#8270)
- Scroll position is preserved when eviction follows a freeze (#8281)

**Cold-start & windows**

- Cold project switch no longer flashes on paint-gate timeout (#8606)
- Background throttling now applies to cached project views (#8599)
- Primary window tracks the active window rather than registration order (#8600)
- Global services stay alive across last-window-close, closing a re-init race (#8604)
- ResourceProfileService memory controls reach every window (#8605)
- Event-loop-lag detector no longer gets stuck in efficiency mode (#8615)

**MCP server & assistant**

- Daintree Assistant agent can be switched while a Codex session is bound (#8353)
- Codex assistant no longer tells users to switch to Claude despite having Daintree MCP wired (#8354)
- MCP dispatch no longer ignores the contextOverride field (#8317)
- MCP dedup no longer returns a cached result when a requestKey collides with new args (#8429)
- MCP session idle timer survives laptop suspend/resume (#8466)
- Help-session MCP dispatch no longer silently targets the wrong worktree (#8432)
- Daintree Assistant allowlist broadened for forge CLI commands (#8360)

**UI & toolbar**

- Toolbar roving-tabindex fixed under overflow and portal menus (#8163)
- Toolbar overflow no longer oscillates at boundary item widths (#8157)
- Dock shadow now visible on light themes (#8156)
- Dock popover stays open while typing into the agent input (#8368)
- Warm-cache flash on the Avatar and ProjectSwitcher trigger eliminated (#8244)
- Dismiss button no longer floats mid-banner in the panel-count warning (#8291)
- Open-in-grid button no longer overlaps the status indicator in docked agent panels (#8359)
- Non-launchable agents no longer dead-end in the dock launch menu (#8155)
- Attach Issue picker no longer shows stale or mislabeled search results (#8647)
- Project switcher MRU ordering targets the correct project (#8561)

**Settings & infrastructure**

- Env var editor no longer describes plaintext storage as "securely stored" (#8234)
- Invalid worktree path pattern no longer aborts auto-save of unrelated fields (#8236)
- Workspace host no longer respawns forever in a crash-ready loop (#8553)
- Worktree MessagePort transport hardened against silent failures (#8551)
- GitOperationError metadata is preserved across the contextBridge boundary (#8567)

### Performance

**Cold-start & memory**

- Cold-start IPC fan-out collapsed into a single batched boot invoke (#8620)
- Independent hydration steps run concurrently to cut serial IPC round-trips (#8619)
- Two blocking steps trimmed from the cold-start critical path (#8622)
- Synchronous shell spawn no longer blocks main-process startup (#8625)
- First React render no longer blocked by Sentry initialization (#8632)
- ActionService defers JSON Schema compilation to first use instead of compiling all schemas at cold start (#8614)
- app:// handler sends caching headers so the V8 code cache persists across launches (#8624)
- Renderer first-render import closure trimmed and the monolithic App.tsx chunk split (#8626, #8627)
- ProcessMemoryMonitor pressure thresholds scale with device RAM (#8633)
- Memory-pressure mitigation ladder is now closed-loop (#8634)

**Project views**

- Project-view eviction switched to pure LRU, targeting the least-used renderer (#8602)
- Efficiency profile no longer discards cached views without memory pressure (#8603)

**Rendering & multi-agent load**

- Agent-status and panel-store writes batched into one write per frame (#8589, #8592)
- GridPanel restructured to id-based store subscriptions; useContentGridContext subscription narrowed to stop per-agent re-renders (#8591, #8593)
- Panel grid resize batches reflows one frame at a time (#8597)
- Terminal refresh-tier classification is now fleet-aware (#8596)
- Agent terminals no longer flash when 20+ are visible (#8378)
- Renderer stops writing to xterm after a panel backgrounds (#8365)
- WebGL context cap and resource-profile ceilings raised; the circuit breaker coalesces memory-pressure context-loss bursts (#8540, #8541)
- ResourceProfileService reacts to many-agent fleet load (#8623)
- Per-row sidebar subscriptions stop full-list re-renders on each poll (#8389)

**Forge & git**

- PR detection batches lookups via a forge findPRsByBranches capability (#8384)
- Idle git-status cost cut in WorktreeMonitor (#8396)
- GitHub rate-limit throttling is now adaptive and budget-aware; wasteful polling in stats and health queries was cut (#8756, #8757)
- PortBatcher no longer allocates a fresh buffer on every flush (#8367)

## [0.11.1] - 2026-05-17

Stability follow-up to v0.11.0. Walks back two terminal rendering regressions, refreshes project stats on trash and restore without waiting for the 5s poll, and lets the Daintree Assistant resume across project-view LRU eviction. The release pipeline also splits into three independent per-OS workflows.

### Features

- Daintree Assistant survives project-view LRU eviction via PendingHelpHibernationStore — agent resume tokens are flushed before revocation and reclaimed on next open

### Bug Fixes

- Restore VISIBLE-tier WebGL eligibility for agent panes — fixes warped block / box-drawing glyphs (U+2584 and friends) on unfocused tiled fleet panes, walking back the focused-only mitigation
- Revert the 32 KiB terminal write slicer — restores correct backpressure ACK accounting and in-order writes (the slicer's batch fan-out broke `acknowledgePortData`)
- ProjectStatsService subscribes to `terminal:trashed` and `terminal:restored` so stats recompute on the next debounce window instead of waiting up to 5s
- Replace the Eclipse icon with Moon in BackgroundContainer

### Other Changes

- Release pipeline split into three per-OS workflows (release-macos.yml, release-linux.yml, release-windows.yml) — each OS publishes independently the moment its own pipeline goes green (#8052)
- Full-\* E2E buckets shard 4-way to cut serial Windows wall-time from ~39min to ~10min (#8053)
- Drop screenshot rendering from gating CI (#8054)
- Windows smoke timeouts and per-run retry support
- E2E concurrency scoped per platform so the per-OS release workflows don't cancel each other
- Poll-guard the duplicate-tab assertion in `core-terminal-panels` to stabilise it under shard 2/4 timing
- Remove dead ProjectMruSwitcherOverlay component

## [0.11.0] - 2026-05-16

Windows reaches feature parity with macOS and Linux — NSIS and Store builds, native menu/keybinding gaps closed, UTF-8 in fallback shells, agent command-launch parity. Alongside the Windows push: a deeper resilience pass on pty-host, watchers, and crash recovery; destructive-action confirms widened to every remote push; the banner family converges on shared chrome; and another EmptyState / skeleton sweep removes the last full-area Spinners.

### Features

**Windows**

- Non-Store NSIS installer with arm64 support (#7942)
- In-app update notification for Windows Store builds (#7980)
- Native application menu gaps closed (#7939)
- Ctrl+F4 close-tab and Menu key context-menu shortcuts (#7943)
- Agent command-launch parity with POSIX (#7945)
- Dedicated scratch folder for the Daintree Assistant (#7947)

**Sidebar & drag/drop**

- Sortable sidebar row directional drop indicator and Alt+Arrow keyboard reorder (#7972)
- canScroll and per-surface ARIA announcements on nested DndContexts (#8016)
- Alt+Arrow worktree-name announcement and debounce for screen readers (#8013)
- Snap-back motion on Escape-cancelled drags (#8019)
- Trash hint repetition capped, popover flipped to LIFO (#7977)
- Complete drop-armed visual on dock receptacles (#7978)

**Destructive actions**

- Commit-and-push confirm gate widened to every remote push (#8025)
- Missing D1–D3 confirm dialogs wired across UI surfaces (#8023)
- MCP rotate confirm tightened — rotate gate, severity, label (#8028)
- Confirm dialog before worktree.restartService (#7909)

**Banner family**

- Seven banners converged on shared InlineStatusBanner chrome (#8026)
- Extended severity, fixed duration drift (#7974)
- Verb and icon drift fixed across Terminal banners (#7975)
- Banner-swap height transitions smoothed to stop xterm jitter (#7976)

**Panels & navigation**

- Review registered as the fourth built-in panel kind (#7792)
- Project switcher cross-view gate, numpad/shift+= support, directional MRU fix
- Departing project lastOpened bumped for Alt+Tab MRU toggle
- Dock density submenu surfaced in dock context menu (#7979)

**Notifications**

- Bell-blip throttle and divergent thread previews (#7967)

**Voice & Assistant**

- Microphone input device selector (#7902)

**Keybindings**

- Cmd/Ctrl shortcut collisions and AltGr swallowing resolved on Windows (#7941)

### Bug Fixes

**Terminal & PTY**

- Working non-agent terminals stay streaming when unfocused (#7997)
- Visible terminals wake on project view activation and worktree switch (#7999)
- Restarting banner shown during pty-host auto-restart backoff (#7905)
- Time-windowed crash-loop guard ported to pty-host (#7904)
- ResourceGovernor surfaces flowStatus, warning band, triage, and profile awareness (#7910)
- chcp banner suppressed with `>/dev/null` redirect
- UTF-8 forced in Windows fallback shells (#7949)
- chcp / fallback-shell mojibake on Windows resolved (#7949)

**Windows platform**

- Caption-button space reserved in toolbar and pre-React skeleton (#7951)
- ms-windows-store: protocol allowlisted in openExternal
- Build-type detection no longer treats every Windows build as Store (#7940)
- WSL default distro identified by `*` marker, not list order (#7944)
- Path normalizer treats UNC share as unescapable root (#7948)
- Worktree-id inference normalizes mixed path separators (#7950)
- Windows update metadata written to `<prefix>.yml` (no `-win` suffix)

**Crash recovery & resilience**

- Lazy overlay surfaces wrapped in ErrorBoundary, preventing fullscreen crash escalation (#7906)
- Backup triggers wired into appState mutations and window blur (#7903)
- focusPanelState clearing handled, partial-write resilience added (#7903)
- Silent auto-restore surfaced via inline confirmation banner (#7913)
- Watcher retry budget resets on refresh and wake (#7907)
- pty stability timer cancelled on crash to preserve the sliding window

**Errors & recovery**

- Infinite retry loop stopped; cross-session error recurrence tracked (#7908)
- Retry button flips to View errors after dock promotion; dedup keys normalized (#7914)
- Missing recovery action IDs registered for git error CTAs (#7915)
- IPC error classifier consolidated into a single-pass classifier (#7916)
- isTransient boolean replaced with a retryability discriminant (#7912)

**UI & EmptyState**

- Picker dialog and combobox empty states routed through EmptyState (#8022)
- Settings tabs keep section chrome visible during loading; empties routed through EmptyState (#8021)
- Diagnostics dock empty states routed through canonical EmptyState (#8015)
- ReviewHub completed states routed through user-cleared EmptyState (#8020)
- Fleet picker popovers use canonical EmptyState (#8018)
- Last full-area Spinners replaced with shape-faithful skeletons (#8014)
- Scroll-shadow gradient, fade transitions, and scrollbar thumb minimum polished (#8010)
- Tooltip primitive defaults polished, focus-visible filter added (#8008)
- Shared ScrollPill chrome extracted (#8011)
- Tooltip root remounts on visibility flip to clear stale Radix state
- DRAG_GHOST_OPACITY threaded through outlier drag-source dim sites (#8017)
- Whitespace-only sortable labels treated as missing with fallback coverage
- Empty issue-search input trimmed before API query
- Render-phase side effects moved into useEffect

**GitHub**

- prCiStatus drift between dropdown and sidebar resolved (#8006)
- Stranded tooltips in keepMounted dropdowns cleaned up (#8001)
- AnimatePresence replaced with plain conditional render in keepMounted dropdowns
- Bulk-bar pointer-events and post-completion dismiss cleanup

**Worktree & search**

- Search bar clearing hardened against debounce race and focus loss (#7970)
- Sidebar search clearing aligned with ARIA APG combobox pattern (#7970)
- Restart confirm dialog state resets when the error clears
- Blue chip and slate circle used for finished worktree card state (#7925)
- Combined-axis empty state copy clarified; active-count contrast lifted

**Project switcher**

- Waiting state described instead of asserting review needed (#8002)
- Dead 'open in background' affordance removed (#8027)
- MRU switcher simplified to immediate-switch model

**Sidebar accessibility**

- Alt+Arrow reorder blocked when grouped or searching
- List/grid keyboard contracts aligned with WAI-ARIA APG (#8012)
- Tablist arrow nav bails out for non-tab focus anchors

**Dock & layout**

- Populated trash pill armed state gated on panel drag
- Persisted dockDensity validated in v8 preferences migration
- Trashed-items type assertion replaced with a type predicate

**Agent panel & MCP**

- Title edit input feels inline (#7926)
- Double-confirm guard added; rotate disabled without suffix

**Voice**

- System-default microphone uses a sentinel value
- Type errors and lint warnings resolved across voice surfaces

### Performance

- Idle relative-time labels no longer wake every second (#8009)

### Other Changes

- Notify() tier tightened on six audited surfaces (#8024)
- Settings tab section titles converted to sentence case (#7968)
- Notify timers cancelled on remove and context switch
- Renderer path-string handling unified onto a shared utility (#7946)
- Shared prCIStatus utility extracted; CI indicators aligned
- projectMru moved to shared/utils
- CI: job-level e2e retry with `--last-failed` scoping (#7952)
- CI: shared retry gate centralized in one step
- CI: release dry-run workflow stabilised

## [0.10.2] - 2026-05-14

Patch release: stability and polish updates addressing WebGL terminal rendering, voice transcription, and UI sizing.

### Bug Fixes

- Resolved WebGL glyph corruption that occurred during atlas merge and agent terminal switching
- Fixed voice transcription flow to align with the `?intent=transcription` protocol
- Corrected dock terminal focus outline positioning to stay within item bounds

### Style & UI

- Bumped filter bar icon and label sizes in worktree view for better visual hierarchy
- Tightened overall icon and filter bar sizing across the UI

### Other Changes

- Lifted GitHub issue selection into a keyed Zustand store for improved performance
- Updated agent skill configuration (renamed fix-release-nightly to fix-workflow)

## [0.10.1] - 2026-05-14

Patch release: a whole-passage AI cleanup pass for voice dictation, plus fixes for terminal split layout, WebGL atlas rendering, and worktree filter bar tooltips.

### Features

- Voice dictation runs a whole-passage AI correction pass when recording stops, cleaning up the full dictated text in one shot; the corrected range shows a pending decoration while the pass runs

### Bug Fixes

- Two-pane terminal split now uses CSS grid fr tracks, fixing layout breakage when the container width is zero on first paint or stale during sidebar transitions
- WebGL texture atlas resyncs after page merges, clearing the stale GPU texture cache that could leave terminal glyphs corrupted
- Worktree filter bar tooltips migrated to Radix for consistent cross-browser styling
- Terminal drag ghost is centered on the preview width so it tracks the cursor correctly
- Whole-passage voice correction IPC is now validated

### Other Changes

- QuickStateFilterBar compacted to icon + count segments; arm-matching affordance moved into the filter bar's trailing slot
- Removed an orphaned split-button component, fixing the nightly knip job (#7899)

## [0.10.0] - 2026-05-14

Major release centered on the new Review Hub for staging, diffing, and pushing worktree changes, alongside the voice-backend migration to OpenAI Realtime and a broad pass of worktree, settings, and UI polish.

### Breaking Changes

- **Voice transcription backend switched from Deepgram to OpenAI Realtime API.** The voice subsystem now connects to `wss://api.openai.com/v1/realtime` and uses the `input_audio_transcription` event family (`delta` / `completed`) for streaming results. Spoken dictation commands ("new paragraph", "period", etc.) are reproduced in post-processing via `applyDictationCommands` since the Realtime API has no native equivalent.
- **API key settings unified into a single `openaiApiKey`.** The separate `deepgramApiKey` and `correctionApiKey` fields have been removed. Settings are auto-migrated the first time Voice settings are read after upgrade: existing `correctionApiKey` or `apiKey` values beginning with `sk-` move into `openaiApiKey`; `deepgramApiKey` is dropped. Users who only had a Deepgram key configured need to add an OpenAI API key in Settings → Voice for transcription to resume.

### Features

**Review Hub**

- Commit composer dialog gates commit & push so the message is reviewed before it ships (#7880)
- Multi-select for partial-set staging (#7790); keyboard hunk nav, per-file Viewed marks, persisted view type
- Inline divergence recovery for non-fast-forward push rejections
- ConflictPanel rebuilt into operation-chrome, worklist, and Continue regions (#7791)
- Section header filter / sort / view options; body-line ruler, multi-line overflow, commit history recall
- File-row chrome — split clicks, churn summary, generated-diff dimming, unresolved review-comment count
- PR chip split into read-only status pill + external-link button; PR CI status surfaced on worktree cards and Review Hub chip
- Streaming push progress; target branch shown in Review Hub
- Inline review strip and zero-change pill on agent panes
- Consolidated worktree-card commit surfaces into the Review Hub (#7886)

**Worktree**

- QuickStateFilterBar with state icons and spinning indicator
- WorktreeDeleteDialog body replaced with a static consequence list (#7847)
- Generated diffs collapse by default in DiffViewer
- Refractor chunk-load failures surfaced in diff viewer
- Sessions submenu adds Close All / Terminate All
- Freshness indicators on PR + Issue badges; focus-driven sub-line on collapsed rows

**Voice**

- Replaced Deepgram client with OpenAI Realtime WS
- Dictation-command post-processor for the OpenAI realtime path

**Daintree Assistant**

- Cmd+L default keybinding with three-state toggle and terminal-first focus (#7842)
- Gemini CLI and GitHub Copilot CLI wired into Daintree Assistant MCP

**Notifications**

- Completed-with-changes agents routed to review inbox

**Performance / Resource handling**

- Project switching: hover prefetch + visible swap decoupled from data hydration (#7660)
- Cached project views evicted under low system memory; frozen under efficiency profile
- `@parcel/watcher` adopted to eliminate macOS EMFILE in worktree watching
- PTY throughput-rate gauge added to reliability metrics

**UI / UX**

- ConfirmDialog hardened against destructive-confirmation drift (#7846)
- EmptyState contract — scale discriminant + container-query density (#7844)
- In-progress rebase shown as a commit sequence in the conflict UI
- Inline keyboard shortcut assignment for agents in Settings
- Split Commit / Commit & Push buttons on the commit composer footer
- Toolbar tri-state pinned with availability-aware visibility (#7673)
- RadioTower broadcast indicator on agent panel titles
- Fleet-picker footer adds visible Select all / Select agents buttons

**Security / Internals**

- secretScrubber: 15 new vendor patterns from the gitleaks catalog
- Renderer import discipline codified as a lint rule (#7659)

**Marketing**

- 3-OS marketing screenshots pipeline for Microsoft Store

### Bug Fixes

**PTY / Terminal**

- PtyPool crash-loop and FD leak on fast-exit shells; per-key circuit breaker + `destroy()` on pooled PTYs (#7892)
- Backgrounded terminal grid coherence preserved at wake-time resize (#7741)
- Suppressed wheel→arrow translation inside agent alt-screen TUIs
- Guarded against truncated session-ID captures in graceful shutdown
- Copilot `/exit` shutdown: single-write `quitSubmitMode`; 200ms `submitEnterDelayMs` to fix Ink TUI input drop

**Worktree / Git**

- Push-retry and diff race in commit composer
- `isPushing` deadlock; target branch re-emitted after auto-retry
- `git push` lock scoped per-cwd to prevent silent concurrent no-op
- Sidebar auto-reconciles after external worktree deletion
- Degraded-state visuals on GitHub badges (#7697)
- Filter chip counts aligned with visible list and arm payload
- Search-bar X visibility subscribed to facet-filter state

**Settings / UI**

- Section chrome renders instantly instead of full-area Spinner (#7851)
- Mutation affordances guarded during loading; load races fixed
- IssueSelector typeahead spatial anchor preserved (#7852)
- Getting Started checklist no longer auto-exits on completion (#7850); dismiss vs collapse distinguished (#7849)
- animate-pulse-immediate flash under 200ms on warm cache gated (#7853)
- ActionPalette empty / warm-start states polished (#7843)
- NotificationCenter inbox chrome and Undo toast polish (#7854); per-row reveal on mouse + keyboard (#7855)
- CopyableCommand contrast boosted; native title replaced with Tooltip (#7848)
- TwoPaneSplit: container width recovered on drag-end after locked unlock; ResizeObserver gated behind sidebar transition lock
- File viewer Cmd+L go-to-line preserved while modal open

**Agent / Fleet**

- Fleet directing-state broadcast (#7799); enter directing via `notifyUserInput` before submit
- `fleetBroadcastConfirmStore`: function removed from Zustand state; full clear on "Deselect all" so drifted IDs don't survive
- Agent `supports` field added to `UserAgentConfigSchema`; `isEffectivelyRegisteredAgent` hardened
- Agent launch description shortened to fit 120-char metadata limit
- `panelKindHasPty` restored for `hasPty` checks

**Boot / Project switching**

- Pre-agent snapshot pruning deferred to deferred task queue (#7656)
- `previousEntry` undefined → null coalesced; paint gate review-findings addressed
- Resource profile: low-memory threshold pushed on start so balanced is armed at launch

**Diff / Review Hub**

- Stale-request races, retry loading state, type guard
- Empty parse results from `parseDiff` guarded
- Selection anchor reseated when original is evicted
- Push-failure banner wired to recovery hints with collapsible details
- Rebase current-step detection corrected (git moves the failed pick to done)

**A11y / Forced-colors**

- `outline-none` replaced with `outline-hidden` for forced-colors compatibility

### Performance

- CodeMirror language-data curated to shrink vendor-editor bundle
- Radix overlay primitives deferred off first-paint closure
- Stale `React.memo` wrappers retired (superseded by React Compiler)
- PortBatcher flush cadence scoped per-terminal (#7652)
- Settings: redundant `useCallback` wrappers retired

### Other Changes

- CI: release unit-tests now run on macOS, Linux, and Windows (#7895)
- CI: Windows added to release E2E core, online, and full gates
- ESLint warning baseline trimmed; renderer-import lint rule landed (#7659)
- Documentation: README overhaul with new hero, vision doc extraction, daintree.org install links

---

## [0.9.1] - 2026-05-10

Same-day follow-up to 0.9.0. Polish on the Daintree Assistant pip and help panel, GitHub bulk-selection cleanup, and several PTY/terminal robustness fixes.

### Features

- **Assistant working/waiting state** — Toolbar pip and panel header now reflect live agent state (working / waiting), not just connected/idle (#7630)
- **Help-panel first-launch links** — Replaced seed-prompt chips with assistant-settings and docs links; added title-bar help icon (#7628)
- **Mark-as-read on assistant pip** — Pip dims after the assistant button is opened, no longer nags after the agent has been seen
- **Promoted assistant action surface** — Terminal and agent operations are now first-class actions in the help-prompt restructure

### Bug Fixes

**Daintree Assistant / Toolbar**

- Fixed assistant pip positioning (icon now wrapped in a relative container)
- Reduced assistant button pip size and ring weight to stop it dominating the toolbar

**GitHub bulk selection** (#7644, #7645)

- Clear selection on dropdown/dialog dismissal; preserve across re-open within the same project; clear on project switch
- Disabled pointer events on the bulk-action bar's exit animation so the X button no longer feels dead
- Guarded `isOpen`-effect cleanup against double-fire

**Layout / drag** (#7627)

- Suppressed width transition during sidebar/assistant drag; restored parent transition if the sidebar unmounts mid-drag

**PTY / Terminal**

- Released pause token if the commit-side throws, preventing a backpressure leak (#7641)
- Raised IPC queue cap from 512 KB to 3 MB for agent bursts (Claude in particular) (#7640)
- Unified broadcast and scroll pills so they no longer overlap (#7636)
- Flipped fleet drafting-pill popover alignment to `start` for bottom-left anchors

### Other Changes

- CI: Manual workflow dispatch now supports Windows
- Refactor: replaced `hybridInputAutoFocus` with a session-wide focus preference
- E2E: stabilized full-terminal suite against palette overlay races

---

## [0.9.0] - 2026-05-09

### Features

**Daintree Assistant**

- Bundled help session with Claude, Gemini, and Codex backends
- Live version probe gates assistant launch when the CLI is too old (#7539)
- Tier picker splits skip-permissions into supervised tiers + explicit CLI bypass (#7532)
- Hibernation captures Claude resume code so idle assistants release agent slots
- Custom CLI args, drop in-panel agent picker, and "+ New session" header button
- Right-side push sidebar layout for the assistant pane
- Tier-mismatch banner, auto-snapshot indicator, and live working-state in the help panel
- Per-session MCP tokens with hash-gated provisioning and stale-token rejection
- Single-backend invariant per project; cross-agent token reuse is a hard fail (#7509, #7533)
- Replace operational empty state with intent-first hero
- Settings tab dedicated to assistant configuration

**MCP Server**

- Streamable HTTP transport at `/mcp` with SSE-path readiness probe
- Per-tier authorization enforced at dispatch time and per-project tier opt-in
- Audit log for every tool dispatch with latency rollup, tier hints, and 401 counter
- Idempotency dedup for creation tools with bounded memory
- New tools: `agent.getState`, `terminal.getStatus` (batched fleet polling), `triage_terminals` prompt
- Project edit actions, consolidated worktree creation tool with PR support
- Native confirmation modal for `danger:"confirm"` tool calls and elicitation/create migration
- Prompts capability with starter slash commands; Daintree state exposed as MCP resources
- Workflow macro tools, terminal close/kill actions, and waitingReason on terminal state
- Allowlisted focus, theme, and read-only settings actions; default cwd/worktreeId/projectId from active context
- `outputSchema` and `structuredContent` on tool responses; ToolAnnotations on exposed tools
- Curated allowlist shrinks the default tool surface; assistant turn outcomes recorded alongside tool calls
- Persistent api key dropped from electron-store with rotate action
- Daintree MCP exposed to per-project Claude Code agents
- Fleet-polling recipe lifted into the `triage_terminals` prompt
- 4-state runtime readiness API and supervised restart

**Fleet Broadcasting**

- `FleetPickerPalette` is the cold-start fleet entry point with keyboard navigation (#6471)
- Save and recall named fleets
- Smart-arm bar suggestion pill and additive filtered arming
- In-flight progress counter for large broadcasts
- `FleetDraftingPill` shows resolved per-target prompts
- Health, worktree scope, and a leading exit surfaced on the fleet bar
- "+ Add panes…" in-popover picker on `FleetCountChip`
- Selection discoverability shortcuts, lifted row-ref management, fixed tooltip binding
- Multi-cursor terminal selection refinements and broadcast lifecycle polish

**Notifications**

- Keyboard navigation in the inbox; muted-state empty state when inbox is empty
- Pin severe entries, group by context, and mark new since last looked
- Suppress toasts when the origin surface is on screen; transient flag for confirmation toasts
- Per-event-kind silence from toast and notification-center kebab
- Undo on bulk mark-read; dismiss entire thread on X click
- Day-boundary timestamp pivot with absolute fallback
- BellOff indicator on muted projects in sidebar and switcher
- Leading-edge unread dot; legibility polish on inbox open
- `GridNotificationBar` entry/exit animation; thread visualization polish
- Toast eviction surfaced via overflow pill and bell animation

**Onboarding**

- Welcome screen first-run polish with quieter completion empty states
- Getting Started checklist completion choreography (counter accent, confirmation beat)
- Cold-start skeleton with Doherty gate and stuck-state cue
- Removed post-creation project onboarding wizard (#6750)
- Quieter first-run empty states across sidebar and content grid
- First-run shortcut pedagogy with 500ms hold and biased tip rotation
- Silent privacy default confirmed; capture wizard step on abandon
- `AgentTrayButton` shows a labelled empty state when no agents are pinned

**GitHub Integration**

- ETag-based REST branch-to-PR discovery
- Toolbar pill counts hydrated from disk cache on cold start
- +N delta badge since dropdown last opened; rising-count digit flash (#6529)
- Per-bucket rate-limit details tooltip
- Pre-warmed PR tooltip cache from poll batch
- Focus-aware `PullRequestService` cadence
- Background git fetch for worktree ahead/behind counts; freshness on dashboard cards
- Skeleton-to-content crossfade in dropdown lists; status indicator microcopy

**Recipes & Scratch**

- Scratch entity for one-off agent tasks with 30-day auto-cleanup and save-as-project promotion (#6778)
- Partial spawn failure surfacing with retry banner
- Async lifecycle hazard handling in recipe runner banner
- Project-recipe empty-state copy and CTAs polish

**Resilience & Recovery**

- Global host-crash banner with recovery action
- Linux Wayland multi-GPU ANGLE/Vulkan fallback
- `GpuCrashMonitor` sliding-window crash counter and structured logger
- External main-process watchdog for deadlock recovery
- Concurrent-OOM and rejected-window-recreation handling; suppress `app.quit` during OOM recreate
- Persistence: `foreign_keys` pragma, `quick_check` upgrade, disk-space pre-flight, TOCTOU close (#7568)
- Schema-version header on `.restore` files
- `pendingErrors` cap unified across renderer and main paths
- Sentry `maxBreadcrumbs` raised to 250 in main and renderer
- `ErrorBoundary` `onReset` hook for upstream state invalidation

**Security**

- Trusted Types adopted in the Daintree renderer (#6397)
- IPC trust envelope size and arg-count gate; correlationId in error envelopes
- Secret scrubber covers Vercel, Perplexity, xAI, Together, Resend, Heroku, Telegram, and Datadog token shapes
- `process.env` suppressed in Node diagnostic reports
- Trust-boundary invariants documented in `csp.ts` and `trustedRenderer.ts`
- Cross-agent token reuse is a hard fail in spawn

**Auto-Updater**

- Lifecycle state surfaced in the application menu and last-checked timestamp in settings
- Retry on Electron `net::ERR_*` transient errors with permanent-wins precedence
- Blockmap files included in release artifacts and R2 upload (#7570)
- R2 binary reachability verified before publishing metadata (#7569)
- macOS notarization staple verified after build (#7574)
- Monotonic publish gate blocks `latest.yml` regressions (#7573)

**UI & Interaction Polish**

- Chord-pill tooltips rolled out to top chrome, panel header, dock, and stash
- Palette headers migrated to `KbdChord` pill rendering with `aria-keyshortcuts`
- Command palette dialog animates height when results filter; opt-in shell defaults for action label, empty-state chip, and no-match copy
- Pickup lift animation and cancel snap-back on drag overlay; `KeyboardSensor` wired through `DndProvider`
- Panel tabs use Priority+ overflow menu in place of chevron scroll (#6429)
- `ConfirmDialog` typed-name primitive for destructive confirmations
- Terminal close-confirm dialog replaced with undo toast
- Unicode 11 width tables for emoji and CJK rendering
- Browser toolbar polish (zoom, load-state visuals)
- Dev preview viewport presets refreshed for 2025-2026 devices
- Settings dialog tablist, primitives, and persistence polish
- Action palette: foreground emphasis match highlight, footer hint reflects selected row, "Recently used" empty state, async loading affordance
- Worktree per-chip match counts and quick-state-filter zero-result recovery
- Toast success-flash on action buttons; row-recency cue in `FileChangeList` (#6544)
- Trash-dock active tab title in group label; dock drop targets neutral ring + drag-to-trash + ghost pill
- View Transitions API smooths cold-start handoff
- Skeleton primitive shared; `SkeletonHint` companion for long-tail loads

**Accessibility**

- Sidebar one-tab-stop worktree list (#6422); ARIA tightened on worktree grid keyboard model
- ARIA semantics on logs and event inspector
- IME composition guard and ARIA improvements in palette shell
- WCAG 1.4.11 contrast on active `QuickStateFilterBar` pill
- Screen-reader noise reduction in theme browser and palette components
- `kbd` chips exposed via `aria-keyshortcuts`
- `AccessibilityAnnouncer` timer cleanup and identity tracking
- Reduced-motion support and ARIA attributes on Getting Started checklist
- Dev-preview viewport-preset radiogroup a11y with persisted last preset
- Diagnostics dock keyboard, ARIA, and resize behavior

### Performance

- Cold-start: CLS flush gap closed, LoAF aggregation hardened, four warn-only first-launch quality signals
- Spawn-blocking critical path tightened for agent launches; env-keyed pty pool serves agent terminal launches
- Lazy-loaded 24 modal, palette, and dialog hosts; `@xterm/addon-webgl` pulled off the eager critical path
- React compiler bailout reasons captured in report; `BrowserPane.tsx` bailouts cleared
- Panel store: per-row selectors scoped via worktree index; redundant `useShallow` removed
- Workspace host: watcher-driven cadence, watcher pipeline tuning (#7455)
- Terminal: cursor blink centralized and silenced in background panes; scrollback churn gated; coalesced writes sliced to 32 KiB
- Git: `GIT_OPTIONAL_LOCKS`, `--no-renames`, `safe.directory` write dedup, byte-by-byte null-scan replacement (#7041)
- Per-file diff insertion/deletion counts cached
- Boot: non-critical service init deferred; connectivity probes and token-health start deferred; ResourceProfileService import deferred to first-interactive
- Font: JetBrains Mono cold-paint loading optimized; refractor language pack deferred out of cold start
- Project switch: outgoing state save parallelized with SQLite operations
- File tree: `lstat` parallelized, `realpath` memoized, empty fields omitted
- Console: auto-collapse cursor tracked by tail id; render-path allocations cut
- Per-frame visible-cell snapshot skipped for plain terminals
- Resource profile: hysteresis tuned, max-lag diagnostics added; service intervals paused on system suspend
- LazyMotion provider consolidated with dynamic features (#6391)
- Palette filtering deferred via `useDeferredValue` (#6415)
- Theme: RAF-coalesced injection DOM writes; portal offsets moved to `documentElement`
- Pty host: per-terminal byte queue aligned with renderer watermarks (#7453)
- ProjectStore `getAllProjects` reconciliation batched in a transaction
- `useResizeObserverRaf` hook with four ResizeObserver callsites migrated
- Window-blur throttle extended to `DiskSpaceMonitor`, `ProcessMemoryMonitor`, `IdleTerminalNotificationService`, `PreAgentSnapshotService`
- Idle-window timer-pressure perf scenarios added (PERF-090, PERF-091)
- List-mount perf budget added to E2E core suite

### Bug Fixes

- 870+ targeted fixes across spawn, pty, terminal lifecycle, multi-window, project-switch race conditions, theme, palette, drag-and-drop, sidebar, settings, dialogs, recovery, MCP server, help session, fleet, notifications, browser, dev-preview, diagnostics, e2e harness, build, CI, and Windows-specific identity paths
- Notable: agent terminal blanks during bulk worktree creation; armed fleet panes kept visible; force GPU slot release on terminal destroy; Cmd+W focus to next panel; Windows agent identity preserved during PowerShell prompts; Claude welcome identity preserved on Windows; ctrl shortcuts matched on Windows; project switcher MRU cycle includes current project for cancel; webContentsRegistry listener leak fixed
- Pty host: `droppedBytes` forwarded through event routing; IPC fallback queue drops surfaced as terminal-status; pause tokens released on dispose (#7453)
- Workspace host: hysteresis preserved through `ensureState` and recovered on focus

### Other Changes

- Plugin system: panel-kind registry events on register/unregister
- IPC error envelope shape unified across MCP server paths
- E2E core: 31 fixed 35s CCR poll waits replaced with state-backed polling
- Build: `win-job-object` externalized and made cross-platform; `node-addon-api` knip silenced

---

## [0.8.0] - 2026-04-30

### Breaking Changes

- Plugin manifests now use a strict `permissions` enum; manifests with unknown permission values fail to load
- Notes panel removed entirely; existing notes data is no longer surfaced

### Features

**Fleet — Multi-Agent Broadcasting**

- Fleet Deck dockable tile grid with live terminal mirrors
- Scoped fleet mode (default) with armed-terminal filtering and grid pinning of the composer
- Broadcast bar with frosted surface, exit semantics, paste safety, and discoverable selection menu
- Live per-character broadcast and a dedicated broadcast composer for armed terminals
- Canary staged broadcast for large fan-outs and auto-exit on idle
- Fleet quick-action hotkeys (accept, reject, interrupt, restart, kill, trash) and `Cmd+J` arm-focused
- Saved scopes, action history, dry-run, retry-failed, and quorum confirmation
- Cluster attention pill for proactive nudges, drafting pill, and per-pane failure tracking
- Multi-cursor terminal selection with shift+click range select; arming dialog filters by recent terminal output
- Sidebar “Arm N matching” button via `armMatchingFilter`
- Broadcast eligibility extended to runtime-detected agents

**New Built-in Agents**

- Aider (#6131)
- Goose (#6132)
- Crush
- Qwen Code (#6134)
- Open Interpreter
- Mistral Vibe
- Kimi Code CLI
- Sourcegraph Amp
- Generalised registry schema with per-agent files (#6130)

**Agent System**

- Runtime-detected agent identity becomes a first-class panel field — drives chrome, focus nav, refresh tier, dock fade, trash fallback, orchestrator routing, fleet eligibility
- `unauthenticated` availability state for installed-but-not-signed-in CLIs (lets the CLI handle first-run auth itself)
- Capability ID sealed at PTY spawn from launch intent (#5804)
- Layered probing and `blocked` state for security-software interference (#5134)
- Decoupled CLI launch from credential sniffing
- Automatic fallback chain when a preset provider is unavailable
- Committable shared presets via `.daintree/presets`
- Per-worktree preset scoping
- Toolbar agent button: redesigned preset selection and launch menus, active preset surfaced
- Right-click context menu improvements on the agent button

**Plugin System**

- Manifest with permissions, runtime action registration, and host API/context injection
- `contributes.views` and `contributes.mcpServers` reserved
- Per-plugin unregister for contribution registries
- `engines.daintree` semver gating
- Scoped `publisher.name` plugin IDs required
- Read-only worktree state exposed to plugins
- Placeholder panel rendered when a plugin contributing a panel kind is unavailable

**GitHub**

- Instant dropdown opens via combined prefetch, eager chunk loading, and disk-persisted first-page cache
- `keepMounted` via React Activity for zero-latency re-opens
- Hover-prefetch on toolbar button
- Token-expiry detection with reconnect banner; high-priority notification on expiry
- Rate-limit-aware backoff using response headers; transient network retry
- Stale-data timestamp shown in inline error banner

**Performance**

- Optimistic panel commit decouples agent launch from PTY spawn
- Real cold-start scenario harness with A/B comparison (#5410)
- Renderer bundle size CI budget gate
- RAM-tiered cached project view defaults with LRU eviction; eviction telemetry on revival/cold-start
- FLIP panel motion on column-count changes; breakpoint hysteresis on auto grid columns
- WebGL context release when terminal goes off-screen
- Visibility-gated pollers and shared minute ticker for headers
- Migration-path latency regression gate (PERF-080)
- xterm `rescaleOverlappingGlyphs` and `reflowCursorLine` enabled
- Thermal and CPU speed-limit signals fed into ResourceProfileService
- GPU tile memory cap scaled by system RAM tier
- Knip dead-code analysis and expiring-TODO lint added to CI

**Settings**

- Radix-based primitives: Checkbox, Switch, native-select replacement
- Bordered env-var editor with `.env` paste flow and literal-secret warning
- Preset/default scope unified into a single editor; presets inherit from agent defaults with reset UI
- Hover preview in app theme picker
- Validation error indicators on settings tabs
- Tightened section boundaries on CLI Agents page
- Settings shortcut capture extracted as primitive
- Choicebox primitive extracted from DockDensityPicker

**Theme System**

- Theme browser panel with sticky hero and commit bar
- Semantic info-tone migration off accent token to `status-info`
- Bondi and Daintree theme tokens refined
- CSS color and hero-image validation on custom theme import
- Form-state semantic tokens for settings primitives

**Notifications**

- Quiet hours schedule
- Mute-from-toast for project notifications (#5401)
- Persistent banners replace transient toasts for cloud-sync and GitHub-token failures
- Same-entity toasts collapse instead of FIFO eviction
- DND state shown on toolbar bell; consolidated DND controls into a Pause popover
- “Clear all” moved into overflow menu

**Browser & Dev Preview**

- Favicons in URL bar and per-row history deletion
- Hard-reload action that bypasses HTTP cache
- Per-project approval for LAN, Docker, and TLD hosts
- Mobile and tablet viewport presets for dev preview
- Assigned URL and port registry in `DevPreviewSessionService`

**Onboarding**

- First-run welcome card and agent discovery badge (#5111)
- Setup wizard demoted to inline banner; visible section structure on its first step
- “Set Up Agents” footer item in agent tray
- Random emoji button and Enter-to-save on project onboarding

**Recovery & Resilience**

- Safe-mode banner with restart action and crash detail
- Crash-page copy varied by reason
- Diagnostics export and open-logs actions on the recovery screen
- Diagnostic bundle wrapped as zip with pre-save review step
- Quarantined project state surfaced via recovery notification
- Persistent transient errors escalated to user-visible toasts

**Terminal & PTY**

- Explicit PTY lifecycle state machine replacing implicit flags
- Scrollback repair and degraded-mode banner on runtime agent promotion
- Capability ID sealing at spawn from launch intent
- Command-launch pgid hardening and chrome-affinity tightening
- Linux copy-on-select and middle-click paste
- Match counter and highlight-all in the terminal find widget
- Preset args persisted and rehydrated through restart/resume
- Heartbeat RTT measurement with p50/p95/p99 logging

**Action Palette**

- Frecency-based MRU sorting replaces LRU
- Context-relevant action boost and keyword scoring
- Instant filter with origin-scaled entry animation
- `action.repeatLast` bound to `Cmd+Shift+.`
- Disabled-action reasons shown inline; toast on disabled-action dispatch

**Worktrees**

- WSL-mounted worktree detection — git routed through `wsl.exe`
- Linux inotify watch-limit degradation surfaced as a toast (#5229)
- Stale snapshot detection via heartbeat gap
- macOS EMFILE handling in the recursive worktree watcher
- Inline cleanup affordance on merged worktree cards
- Conditional tooltips for truncated paths and branch names
- Reviewhub surfaces merge/rebase/cherry-pick/revert conflicts
- Dubious-ownership git error gets an actionable toast

**Project**

- Fast MRU project switcher on `Cmd+Alt+−/=` (#5143)
- Auto-discover and offer to import context files
- Scope indicators on settings widgets

**Logs**

- Structured per-module log levels with named loggers
- Log rotation and previous-session log preservation
- Renderer console warnings and errors captured into the main log
- Log viewer polish — severity, tokens, tail, copy, dedup

**IPC**

- Typed handler migration across six batches; type-branded handler returns to forbid `{ok|success}` keys
- Typed event pub/sub foundation; channel-drift CI test
- `safeFireAndForget` wrapper for fire-and-forget IPC
- `AppError` class; rate limits on `github`, `files:search`, and `project:get-bulk-stats` handlers

**Security**

- CSP added to the `persist:daintree` session
- Secret scrubber catalog extended with 2026 vendor sigils
- Free-text secret scrubbing in telemetry and diagnostic bundles
- Outbound log and IPC error sinks scrubbed; IPC error envelope `userMessage` scrubbed
- Realpath containment in `daintree-file` protocol; symlinks resolved before containment check
- Sandboxed env vars and secret scrubbing in agent CLI probes

**Telemetry**

- Activation funnel instrumentation; newsletter checklist item replaced
- Sentry action breadcrumbs for crash triage
- Project state save/read latency and size telemetry
- Project-view eviction, revival, and cold-start events
- Outbound payload preview during a session
- `@sentry/electron` native minidump uploads disabled

**Animations**

- Structural micro-animations for spatial continuity across reflows
- Shared motion timing tiers and named constants in `animationUtils.ts`
- Component-level reduced-motion handling and continuous-loop dial-back (#5696)

**Accessibility**

- ARIA page landmarks for `F6` pane cycling (#5416)
- ARIA role corrections across panel layout

**Other Features**

- Empty states across recipes, MCP, GitHub, and agents — first-run, filtered, and cleared variants
- Reusable `EmptyState` component
- Held-modifier shortcut reveal in the toolbar
- Hover-based shortcut hints for unused actions
- Fuzzy search and chord prefix detection in shortcut reference dialog
- Inline unbind buttons for keybinding conflicts
- Per-agent launch keybinding model rethought
- Theme browser claims an overlay (hides Portal and blocks its toggle)
- Visual indicator for dangerous agent launch flags
- Demo runner replaces `capturePage` poll with `getDisplayMedia` + `MediaRecorder`
- CCR flavor system: shared types, IPC, store, registry merge helpers, picker UI, env-var hardening
- Persisted-store registry for diagnostics introspection
- Centralized boot migration pipeline; column probing replaced with drizzle migrations
- Boot-time WAL journal cap and `SQLITE_FULL` recovery wrapper
- Per-service connectivity awareness
- Resilient atomic write consolidation across all state writes
- Sound design — vary working pulse pitch to slow habituation
- Custom `BrandMark` icon wrapper for adaptive agent icon theming

### Bug Fixes

735 bug fixes across the categories above. Highlights:

- View-crash recovery: clear queued bytes, scope crash to active project, tear down ports, re-broker producer ports for cached-view reactivation
- Notify reentrancy guard, mute-confirmation priority, and fallback recovery actions
- Force-crash renderer instead of reload on unresponsive; clearer force-restart copy
- Files: `daintree-file` realpath containment; `..`-prefixed filenames allowed; close-error masking and POSIX-root edge cases addressed
- Crash-guard: state writes use `resilientAtomicWriteFileSync`
- Persistence: `withDiskRecovery` error matching tightened with coverage
- Disk-pressure: non-critical writers honour `writesSuppressed`
- Agent: waiting watchdog recovers from silently-dead subprocesses
- Workspace-host: scrubs secrets from recipe stdout before agent context injection
- Portal: `will-frame-navigate` gates subframe navigations; in-page navigations to non-`http(s)` schemes blocked
- Browser: localhost CSP overlay skipped for browser partition
- GitHub: clear stale rows when cache holds an empty page on Activity reveal; hover-prefetch race conditions closed; raw rollup fallback when no required checks
- Theme: hard-coded chromatic utilities replaced with semantic status tokens
- UI: residual accent uses demoted across dock, drag ghost ring, group badge, and AutomationTab create-recipe link
- Errors: silent `.catch` swallows replaced with logging and selective notifications
- Build: `tsc` typecheck output redirected away from esbuild bundle dir
- Memory: Blink memory unit corrected (KB not bytes); IPC validation hardened

### Other Changes

- Agent registry reordered by popularity; documentation updated to cover all 15 supported CLIs
- README and docs refreshed; `evaluate-feature` command removed
- Nightly CI gains an integration-test stage; PR/push CI tightened to Ubuntu-only smoke
- ESLint warning ratchet introduced for renderer hygiene rules
- Fix-with-test ratio tracking script added

---

## [0.7.1] - 2026-04-17

### Features

- Gate `--turbopack` injection on Next.js 15+ with a per-project settings toggle (#5154)
- Terminal Info dialog now shows spawn command, arguments, and agent metadata (#5169)
- Raise bulk worktree creation concurrency from 2 to 3 (#5163)
- Privacy & Data settings disclose the specific telemetry fields collected at each level (#5258)

### Bug Fixes

- Capture renderer-side errors via `@sentry/electron/renderer` so crashes reach Sentry (#5256)
- Consolidate telemetry consent into a single `privacy.*` store field, fixing stale-consent drift (#5257)
- Flush Sentry events before `app.exit` so queued crash reports are not lost (#5254)
- Stop dropping 90% of Sentry crash reports — sampleRate now fails closed (#5255)
- Generate the agent command when cloning a panel layout (#5179)
- Raise per-renderer tile memory cap and clean up GPU flag switches (#5180)
- Worktree cycle actions walk the sidebar-rendered order (#5170)
- Refresh sidebar immediately after saving a GitHub token (#5166)
- Suppress agent-tray tooltip from reappearing after its dropdown closes (#5153)
- Default-pin agents based on CLI install state instead of an opt-out list (#5158)
- Agent tray hides uninstalled agents and refreshes mid-session (#5157)
- Rebrand migration runs when an empty `daintree.db` is already present (#5156)

### Performance

- Eliminate bottlenecks in the worktree creation critical path (#5161)
- Batch pre-queries in the bulk worktree creation dialog (#5162)

### Other Changes

- Treat panel `worktreeId` as renderer-owned layout state (#5139)
- Update repo references from `canopyide/canopy` to `daintreehq/daintree`; add Canopy rename notice to README
- Release workflow gates publish jobs on unit tests and wires `SENTRY_DSN`

---

## [0.7.0] - 2026-04-16

### Features

**Daintree Rebrand**

- Rename Canopy to Daintree across types, icons, menu, and UI copy (#5149)
- Migrate userData and `.canopy` directory rename to `.daintree` (#5149)
- Flip protocol scheme app://canopy → app://daintree, canopy-file → daintree-file
- Rename `CANOPY_*` env vars to `DAINTREE_*` with back-compat shims
- Dual-variant release builds (Canopy + Daintree) via BUILD_VARIANT (#5151, #5130)

**Setup Wizard**

- Three-state CLI availability model: missing, installed, ready (#5057, #5043)
- Tiered agent list in setup wizard selection step (#5054, #5047)
- Replace embedded terminal with install cards (#5056, #5044)
- Animated step transitions with reduced-motion support (#5055, #5045)
- Auto-skip install step when all selected agents are installed (#5053, #5050)
- Fold system health check into agent selection step (#5060, #5046)
- Consolidate welcome step into agent setup wizard (#5061, #5048)
- Unify wizard and settings into shared agent card components (#5062, #5049)
- Skip-permissions toggle in agent CLI step (#5042, #5026)

**Theme System**

- Command palette and toggle for theme switching (#5081, #5069)
- Live preview on hover in theme pickers (#5088, #5068)
- Track recently used themes in picker (#5082, #5071)
- Accent color override for themes (#5095, #5074)
- Circular reveal animation for theme switches (#5087, #5073)
- Inline theme list with thumbnail previews replaces modal picker
- Updated theme hero images and tuned accent/terminal palettes

**Agents**

- Add GitHub Copilot CLI as built-in agent (#5067, #4555)
- Add Kiro CLI to README and improve auth detection (#5096, #5101, #5093)
- Agent tray button for unpinned and uninstalled agents (#5089, #5075)
- Default agents to pinned (opt-in toolbar) and rename selected to pinned (#5123, #5109)
- Active-session detection and focus shortcut on agent buttons
- Derive agent buttons dynamically from registry (#5078, #5070)
- Bulk operations can target specific agent terminals (#5086, #4772)

**Notes**

- Voice input in notes panel (#5063, #5059, #4425)

**Worktrees**

- Per-worktree remote compute lifecycle — lease, connect, manage cloud resources (#5007, #4426)
- Differentiate worktree card hover and selected states (#5077, #5065)

**Notifications**

- Notify user about idle terminals in background projects (#5083, #5064, #4745)

**Project Switching**

- Previous/next project shortcuts for fast MRU switching (#5142)

**Other Features**

- CONTRIBUTING.md for community contributors

### Bug Fixes

**Hydration & Persistence**

- Prefer saved worktreeId over stale backend value on rehydration (#5144)
- Preserve custom session names across project switches (#5105, #5103)
- Persist lastSelectedNoteId on save and harden notes save lifecycle (#5125, #5119)
- Apply same worktreeId precedence fix to reconnect path

**Workspace & Resources**

- Shell-escape substituted variables to prevent command injection (#5145, #5129)
- Serialize concurrent resource actions per worktree (#5147, #5127)
- Surface resource action failures to the user (#5146, #5128)
- Emit abort events and cleanup resource queues on dispose
- Exclude root worktree from PR branch-name matching (#5122, #5104)

**Multi-Window**

- Show project picker for user-triggered new windows (#5120, #5033, #5034)
- Resolve sender window for open dialog in multi-window (#5148)

**Terminal & PTY**

- Recover from xterm DOM renderer IntersectionObserver pause (#5092, #5085)
- Warm PTY pool at project cwd, skip on cwd mismatch (#5102, #5097, #5091)
- Replace sliding-window rate limit with leaky bucket for worktree creation (#5106, #5098)
- Cancel leaky bucket waiters on drain to match shutdown semantics

**UI**

- Stop FixedDropdown from self-closing on cold-start overlay race (#5090, #5084)
- Toggle thumb contrast on dark themes (#5099, #5094)
- Refresh LegacyMigrationBar design and copy
- Center migration bar layout and update rename messaging
- Hide worktree sidebar on welcome screen before project opens
- Increase notification panel opacity for legibility (#5051, #5040)
- Reload page when pressing Enter on unchanged URL (#5052, #5036)
- Hide uninstalled agents in System Status (#5079, #5072)
- Remove dedicated panel-palette toolbar button (#5121, #5116)
- Improve GitHub toolbar button UX when token not configured

**Cross-Platform**

- Cross-platform path handling in file stores and tree service
- Resolve Windows CI failures from path separator and shell quoting (#5152, #4708)

**Build & Release**

- Consolidate release output dir and harden nightly/update pipeline
- Preserve prerelease feeds and canopy-file links across rebrand
- GitHub Actions workflow to notify website on repo events

### Performance

- Adaptive backoff in ProcessTreeCache polling (#5124, #4818)

### Testing

- Adversarial test sweep — 22 rounds, 56 source bugs fixed across IPC, services, and stores (#5140)
- Repair nightly E2E onboarding and online agent flows (#5138)
- Propagate SKIP_FIRST_RUN_DIALOGS to sandboxed renderer (#5080, #5066)

---

## [0.6.0] - 2026-04-08

### Features

**Help System**

- Persistent HelpPanel with SearchSocket MCP for documentation search (#4939)
- Help agent dock button with agent picker and session continuity (#4938, #4937)
- Fast models used by default for help assistant (#4969)

**Project Switcher**

- Frecency-based project sorting with temporal sections (#4908, #4926)
- MRU ordering with second item pre-selected for quick toggle (#4989)
- Push-based project status replacing N+1 IPC polling (#4902)

**Panel Architecture**

- Unified PanelKindRegistry merging config, components, serializers, and defaults (#5002, #5003, #5004)
- Co-located panel kind modules into `src/panels/` directory (#5006)
- Renamed terminal store and types to panel (#5005)

**Per-View Worktree Stores**

- MessagePort broker with request/response protocol for per-view worktree data (#4834)
- Per-view worktree store replacing global store (#4862)
- Cached view rehydration and issue association hydration (#4862)

**Recipes**

- In-repo recipe storage with `.canopy/recipes/` as default for project-level recipes (#4936)
- Save-to-repo action for promoting user recipes to project storage (#4940)
- Support editing and deleting in-repo recipes (#4933)
- Custom CLI arguments per terminal in recipe editor (#4963)

**Demo System**

- Scene/Stage DSL with runner and capture pipeline for demo video production
- Scroll, drag, pressKey, spotlight, annotate, and waitForIdle primitives
- Raw BGRA bitmap piping with text-crisp encoding

**Other Features**

- Agent 'exited' state for cleanly terminated terminals (#4998, #4999)
- OAuth loopback flow for external auth redirects in dev preview (#4980)
- Git credential support for private repo operations (#4948)
- Per-agent assistant model selection in settings (#4962)
- Smart defaults for new worktree panel layout (#4993)
- Theme picker replaced with dedicated AppDialog modal (#4991)
- Existing branch mode in New Worktree dialog
- Terminal "Move to New Worktree" action for agent panels
- Cmd+T falls back to last-closed terminal config (#4717)
- Panel palette shows agent availability status (#4918)
- Clone Repository improved discoverability (#4884)
- Toolbar shows only installed agents with auto-open setup wizard (#4994)
- Include main worktree in bulk operations
- ScrollShadow component for scrollable containers
- Structural skeleton fallbacks replacing loading spinners
- Custom Canopy icon set additions
- Fullscreen state persisted and restored across sessions
- Blocked cross-origin navigations surfaced with Open in Browser action
- Standardized settings dialog layout and form components (#4883)
- Soundscape toned down to minimal defaults

### Bug Fixes

- Fix terminal blank panels on Linux/Windows from fit/resize race (#4913, #4935)
- Fix phantom agent terminals appearing on project open (#4911, #4881)
- Fix agent terminal getting stuck in working state (#4974)
- Fix dock state corruption on docked terminal expand and project switch (#4945)
- Fix project settings not persisting after dialog consolidation (#4958)
- Fix clone dialog hanging with cancellation support (#4949)
- Fix help terminal leaking into dock on project switch (#4978)
- Fix hybrid input bar drafts lost on project switch (#4977)
- Fix agent terminal panels not restored on cold app restart (#4973)
- Fix Windows voice correction path handling (#4979)
- Fix dev preview losing navigated URL on worktree/project switch (#5017)
- Fix palette not selecting first navigable item on open
- Fix tab group panels leaking between dock and grid
- Fix project switch losing active worktree selection (#5011)
- Fix project switch state capture and flush (#5009)
- Fix oversized window recovery regardless of visibility
- Fix menu DevTools and zoom items targeting wrong webContents
- Fix worktree delete dialog conflating untracked and uncommitted changes (#4927)
- Fix recipe editor dialog overflow scrolling (#4957)
- Fix terminal data loss and render freeze on project switch
- Fix stale draft restoring after submit and project switch (#4990)
- Fix dev preview auto-injecting --turbopack for Next.js (#4557)
- Fix Windows registry PATH expansion for tool discovery (#4932)

### Performance

- Startup performance capture pipeline with end-to-end timing (#4859)
- Lazy-load HybridInputBar for non-agent terminals (#4831)
- Lazy-load NewWorktreeDialog (#4835)
- Adaptive batching on MessagePort data path (#4899)
- Compile caching for UtilityProcess entry points (#4837)
- Throttle polling services when window is backgrounded (#4838)
- Bound coalesced terminal batch size to 256 KB (#4853)
- Normalize terminal store from array to Record for O(1) lookups (#4902)
- React Compiler switched to infer mode (#4836)
- Reduce scrollback multipliers to lower memory baseline
- Batch IPC broadcasts with 50ms flush window (#4834)
- Debounce MRU list persistence in store orchestrator (#4830)
- Singleflight cache for workspace state queries (#4832)
- Fire-and-forget recipe loading on initial hydration (#4852)
- Defer MessagePort ACK to xterm write callback (#4862)
- Pre-compute command queue count per terminal (#4833)
- Use replaceChildren() to clear hibernated terminal DOM (#4828)

---

## [0.5.3] - 2026-03-28

### Features

- Move notes storage from project directory to user data (#4399)
- Use first line of note content as display title instead of date-based default (#4397)
- Unify scroll indicator pill design across terminal and worktree sidebar (#4409)
- Disable text selection on app chrome for native feel (#4313)
- Add PtyPauseCoordinator for coordinated PTY flow control (#4384)
- Add Chromium GPU memory flags to reduce VRAM usage (#4365)
- Update logo to R5 design and rebrand to #36CE94
- Add Liquid Glass .icon bundle for macOS 26+

### Bug Fixes

- Fix EPIPE crash caused by console.log in CSP handler
- Fix notes losing content and disappearing after closing palette (#4396)
- Prevent loading flash during notes background revalidation (#4398)
- Fix notes debounced save flushing before auto-delete (#4396)
- Fix IME composition guard dropping Enter key after voice input (#4356)
- Fix grid arrow-key navigation using wrong column when moving up/down (#4297)
- Fix ReviewHub fatal git error when comparing same branch (#4352)
- Fix quit warning counting trashed agent panels as still running (#4350)
- Fix task assignment triggers dropped when orchestrator lock is held (#4366)
- Close SQLite connection explicitly during shutdown (#4354)
- Abort voice correction fetch on timeout via AbortSignal (#4359)
- Constrain dropdown and context menu height to available viewport space (#4239)
- Configure ImageAddon with memory-safe defaults (#4363)
- Revert privacy settings UI on IPC failure and show error toast (#4386)
- Add accessible names to GitHub settings token input and buttons (#4388)
- Add dialog accessibility to CrossWorktreeDiff modal (#4385)
- Suppress update error notifications for automatic checks (#4370)
- Add cursor-pointer to Button component and crash modal buttons (#4266)
- Clarify crash modal button and privacy warning text (#4264)
- Prevent dark-mode color-scheme inheritance into browser webview (#4351)
- Polish empty state spacing, recipe summary, and tip contrast (#4406)
- Fix agent state machine: add completed to waiting valid transitions (#4358)
- Suppress unhandled rejection in macOS editor open fallback (#4362)
- Add \_retried guard to getProjectHealth recursive call (#4353)
- Tone down hybrid input bar styling and fix bottom radius leak

### Performance

- Reduce V8 heap limits and remove --optimize-for-size (#4364)

---

## [0.5.2] - 2026-03-27

### Features

- Recover from renderer process crashes instead of showing blank window (#4274)
- Surface settings recovery status to user via toast notifications (#4272)
- Hardware-aware panel limits with permanent disable option (#4284)
- Proactive disk space monitoring with user warnings (#4278)
- Crash loop protection with safe mode boot (#4273)
- Prevent system sleep during active agent work with powerSaveBlocker (#4279)
- Warn users when project path is in a cloud-synced folder (#4282)
- SQLite database backup, WAL checkpoint, and corruption recovery (#4276)
- Add watchdog to WorkspaceClient matching PtyClient pattern (#4277)
- Auto-cleanup quarantined .corrupted files older than 30 days (#4281)
- Add hard timeout to graceful shutdown to prevent app hanging on exit (#4275)
- Enrich crash reports with environment metadata (#4270)
- Add backup and restore to settings store initialization (#4271)
- Update Canopy icon to V2 design

### Bug Fixes

- Scope focus fallback to active worktree on panel close (#4327)
- Add atomic write utilities and migrate all important file writes (#4280)
- Prevent worktree showing finished while agents are still active (#4268)
- Make empty toolbar space draggable for window management

---

## [0.5.1] - 2026-03-26

### Features

- Skip model selection in panel palette and launch agents directly (#4256)
- Auto-select next agent terminal when closing with Cmd+W (#4236)
- Auto-poll prerequisite status every 3 seconds during setup (#4244)
- Embed terminal in system health check step for interactive installation (#4243)
- Add OS-specific install instructions for system prerequisites (#4242)

### Bug Fixes

- Fix welcome screen buttons flashing when project switcher opens (#4255)
- Correct Notes font family from monospace to sans-serif (#4252)
- Fix agent terminal flash when focused or reparented (#4226)
- Move logger init after single-instance lock to prevent log clearing (#4237)
- Refresh PATH before recheck to detect newly installed tools (#4241)
- Persist agent setup IDs across restarts (#4245)
- Fix toolbar overflow menu alignment and collapse behavior

### Other Changes

- Split E2E tests into core (release gate) and full (nightly) tiers
- Add local unsigned packaging scripts
- Fix native module packaging and afterPack arch mapping for builds

---

## [0.5.0] - 2026-03-26

### Features

**Theme System Overhaul**

- 14 built-in themes with redesigned semantic token system, palette variables, and component overrides (#3992, #3993, #3994)
- Ecosystem imagery theme picker with animated selection (#4042)
- Bondi redesigned as premium warm light theme (#3993)
- Recipe tokens for pulse, heatmap, settings, toolbar, sidebar, and worktree sections

**Memory & Resource Management**

- 3-tier progressive panel limit system to prevent grid overload (#4135)
- Destroy hidden webviews under memory pressure (#4202)
- Lazy-load webviews for browser and dev-preview panels (#4198)
- Dispose xterm.js instances for background-tier terminals (#4200)
- LRU eviction for background Portal (formerly Sidecar) tabs (#4197)
- Per-terminal process resource monitoring with CPU and memory (#4149)
- Replace hardcoded memory estimate with real app.getAppMetrics() (#4219)
- Bridge PTY host ResourceGovernor signals to main process (#4203)
- FD monitoring to detect node-pty leaks on Linux (#4180)
- Reclaim renderer memory on minimize and memory pressure

**Agent Intelligence**

- Surface approval-waiting state with differentiated UI treatment (#3940)
- Classify waiting state reason as prompt, approval, or question (#3939)
- Universal approval prompt hint patterns for all agents (#3937)
- Prompt lexeme fallback heuristic for generic prompt detection (#3938)
- Two-phase directing state timeout
- Immediately transition to working on Enter press

**Bulk Operations**

- Bulk command center palette for multi-worktree operations (#3956, #3958)
- State filtering, templates, and recipe broadcasting (#3960)
- Per-item status tracking, error display, and retry for bulk worktree creation (#3950)
- Emergency bulk agent interrupt with sidebar button (#3955)

**Terminal Improvements**

- Route PTY output over direct MessagePort for lower latency
- Synchronized output wrapping with DEC Mode 2026
- "New output below" scroll indicator (#3815)
- Scroll-to-last-activity action
- Send-to-agent action for terminal selection
- Shell init noise suppression in agent terminals (#4205)
- Manual PTY host restart after auto-recovery exhausted
- PTY diagnostic fields in Terminal Info dialog

**Worktree UX**

- Live drag-to-reorder with persistent manual sort order and DragOverlay preview
- Collapsible worktree cards
- Quick state filter bar with counts above worktree list (#3936, #4231)
- Needs Attention triage section in sidebar
- Session state indicators on collapsed cards (#3975)
- Copy Path and Copy Context progress feedback in 3-dot menu (#4137, #4138)
- Improved root worktree display for non-standard branches (#4055)

**UI Polish**

- Custom Canopy icon set replacing cube logomark with tree mark
- Toolbar responsive design with priority-based overflow (#4133)
- Panel tab scroll arrow buttons for overflow
- Spring easing curves for palette and modal animations (#3818)
- Global Escape key LIFO stack for layered UI dismissal (#3813)
- Contextual shortcut hints replacing passive toasts
- Actionable CTAs in palette empty states (#3814)
- Double-click hint in maximize/restore tooltips
- Layout undo/redo for panel drag-and-drop operations

**GitHub Integration**

- Issue bulk actions with multi-select and floating action bar (#3960)
- Project health signals via GraphQL API
- Comment count in issue and PR list items
- Multi-number and range syntax in issue/PR search
- Select All and Select Unassigned buttons
- Cached issues/PRs shown instantly in toolbar dropdown

**Onboarding & Welcome**

- Theme selection as first onboarding step
- Rich Welcome View replacing minimal welcome screen
- Getting started checklist steps as clickable CTAs
- Celebration UX when checklist completes
- Simplified theme step to Daintree vs Bondi choice (#3996)

**Other**

- Global dev server detection and toolbar integration
- Project groups in project switcher palette
- Per-panel model selection with two-phase UI
- Portal rename (formerly Sidecar) across codebase (#3947)
- Auto-save project settings replacing Cancel/Save bar (#4069)
- Master toggle to disable notifications and hide bell icon (#4085)
- Settings tab memory within session (#4066)
- Demo recording infrastructure with ffmpeg encoding
- Multi-window foundation with WindowRegistry
- Startup skeleton UI shell to eliminate blank window flash

### Bug Fixes

- Fix agent state falsely transitioning to working on layout shifts (#4225)
- Fix commit textarea focus loss during re-renders (#4218)
- Fix 'external diff died' from broken diff.external override (#4214)
- Fix agent launch flags lost during crash recovery (#4215)
- Fix auto-updater errors on Linux .deb installs -- missing APPIMAGE check (#4179)
- Fix PTY pool overriding user's locale to en_US.UTF-8 (#4178)
- Fix Windows node-pty build requiring Spectre-mitigated libraries (#4145)
- Fix cross-platform path handling in EditorService tests (#4146)
- Fix changed file text turning gray on sidebar hover (#4147)
- Fix GitHub token error not linking to settings (#4148)
- Fix truncated file names in git staging window (#4154)
- Fix Bulk Command Center crash from maximum update depth exceeded (#4132)
- Fix commits dropdown ignoring selected worktree branch (#4056)
- Fix duplicate terminal tab issue (#4050)
- Fix layout issue with maximize feature (#4049)
- Fix Gemini CLI connection issues (#4048)
- Fix sessionPersistTimer causing serialization error on PTY exit (#4047)
- Fix unhandled promise rejection in PortalManager.navigate() (#4046)
- Fix View/Diff toggle not switching to View mode (#4045)
- Fix agent failed state unreliability -- remove failed state detection (#4043, #4037)
- Fix main worktree cards showing branch name instead of project name (#3789)
- Fix removeProject() orphaning PTY processes (#3788)
- Fix worktree deletion failures (#3946)
- Fix pasted URLs highlighted due to dual link handling (#3948)
- Fix agent viewport intermittently jumping to top (#3949)
- Fix URLs not clickable after WebLinksAddon removal (#3820)
- Fix worktree card click targets making selection difficult (#3809)
- Fix renderer cleanup gaps for inputControllers and SemanticAnalysisService (#3835)
- Fix PTY host cleanup not releasing SharedArrayBuffer references (#3839)
- Fix issue icon checkbox hover target (#3918)
- Fix project keybinding broken by group add/remove (#4117)
- Fix Daintree settings sidebar background color (#4075)
- Fix Pulse differentiating 'no internet' from 'no GitHub remote' (#4093)
- Fix dev preview slow start detection causing unnecessary restart (#4087)
- Fix "Loading agent status..." in dev mode (#4083)
- Fix bulk worktree creation running twice (#4011)
- Fix non-user-invocable slash commands appearing in hybrid input (#4181)
- Strip ELECTRON_RUN_AS_NODE from spawned environments (#4176)
- Reduce 2-panel split divider width from 12px to 6px (#4086)
- Remove Pulse current-day highlight ring, show commit count (#4082)
- Remove empty-state recipe buttons (#4079)
- Remove built-in Canopy commands and Agent Instructions (#4100)

### Security

- Harden simple-git against malicious repo config RCE
- Harden webview CSP with form-action directive
- Validate webContentsId ownership in CDP handlers
- Kill entire process tree on terminal close and app quit
- Add fetch timeouts to GitHub API and Git operations
- Global error handlers with crash logging and relaunch
- Unhandled promise rejection handler in renderer

### Accessibility

- Screen reader support for terminals
- Forced-colors CSS and form error linking
- axe-core coverage in E2E tests

### Performance

- React.lazy code splitting for heavy panel components
- V8 bytecode caching for faster startup
- React.memo on GridTabGroup, GridPanel, ActionPaletteItem, QuickSwitcherItem
- useDeferredValue for worktree list, event log, and palette search
- CSS containment on panel and terminal containers
- Memoize worktree data, selectors, and GitService instances
- Preserve object identity in store updates to reduce re-renders
- Replace requestIdleCallback with scheduler.postTask
- Event loop lag and long task monitoring
- CI optimizations: parallel build, reduced runner costs

### E2E Testing

- ~50 new E2E test suites covering terminals, worktrees, panels, crash recovery, accessibility, keyboard navigation, settings, onboarding, notes, portal, drag-and-drop, context injection, and more
- Shared focus assertion helpers and workflow step library
- PTY stress test helper infrastructure
- IPC fault injection infrastructure for error testing
- Single-file E2E test trigger in CI workflow (#3917)
- Nightly memory leak detection tests

---

## [0.4.0] - 2026-03-17

### Features

**Digital Ecology Theme Collection**

- 12 new nature-inspired themes: Daintree (default dark), Bondi, Fiordland, Highlands, Arashiyama, Galápagos, Namib, Redwoods, Atacama, Serengeti, Hokkaido, Svalbard (#3299, #3303, #3293, #3294, #3305, #3310, #3312, #3313, #3314, #3315, #3316, #3311)
- Full light-mode support with light-aware token factory and structural color variants (#3271, #3283)
- Terminal color scheme automatically matches the active app theme (#3345)
- Separate dark and light theme sections in the theme picker (#3334)
- Theme redesigns for improved contrast and identity across Arashiyama, Fiordland, Galápagos, Highlands, Namib, Redwoods, Hokkaido, Bondi, Atacama, Serengeti, Svalbard (#3387–#3404)

**Hybrid Input Bar**

- Fuzzy prompt history search with Ctrl+R (#3105)
- @diff, @terminal, and @selection context mentions for inline context bridging (#3158, #3241)
- Image paste and file drag-and-drop support (#3136, #3106)
- Attachment tray with context visibility (#3137)
- Pop-out expanded editor (#3104)
- Input stash — saves and restores draft text on context switch (#3090)
- Slash command support mid-text (#3085)
- URL paste detection with opt-in content resolution (#3089)

**Workflow Engine**

- Workflow execution status panel (#3248)
- Approval gate node for human-in-the-loop workflows (#3242)
- Loop node for bounded retry patterns (#3249)
- Typed data flow between workflow nodes (#3240)
- IPC bridge exposing WorkflowEngine to the renderer (#3239)

**Agent System**

- Directing state — detects when user is actively typing into a waiting terminal (#3140)
- Cursor CLI added as a supported agent (#3038)
- Resume agent sessions from stored session IDs (#3040)
- Gemini CLI window title used as structured state signal (#3201)
- Proactive per-process memory monitoring (#3237)
- Escalate waiting agent to OS notification after inactivity threshold (#3037)
- Re-entry summary notification when returning after background agent activity (#3099)
- Derive all agent references from central registry (#3178)
- Discover Claude Code skills as slash commands automatically (#3084)

**Settings & Preferences**

- Environment Variables tab (#3279)
- Privacy & Data tab (#3289)
- Sub-tab navigation for General and Panel Grid tabs (#3269, #3268)
- Appearance split into App and Terminal subtabs (#3329)
- Per-setting modified indicators with inline reset (#2931)
- Fuzzy search with @modified filter (#2923)
- Contextual entry points from the main UI (#2950)
- Searchable dropdown selector for CLI Agents (#3284)

**GitHub Integration**

- Redesigned issue and PR list items for better information density (#3095)
- Unified visual language across Issues, PR, and Commit dropdowns (#3234)
- Sort order controls with filter popover (#3330, #3342)
- CI status indicator on PR list items (#3063)
- Keyboard navigation in issue, PR, and commit dropdowns (#2989)
- Clickable issue/PR titles and linked PR refs (#3170)
- Indicate existing worktrees in the issue/PR dropdown (#2981)

**Per-Project Configuration**

- Per-project MCP server configuration (#3267)
- Per-project AI agent instructions (#3244)
- Per-project terminal shell and scrollback settings (#3247)
- Per-project worktree path pattern override (#3245)
- Per-project notification preference overrides (#3288)

**Worktree & Sidebar**

- Lifecycle stage indicator on worktree card header (#2832)
- Card-level visual treatment for waiting agent state (#2859)
- Worktree count badge in sidebar header (#2856)
- 4 priority-ordered state chips (#2959)
- Recipe-first quick worktree creation flow (#3045)
- Running QuickRun tasks shown with status in sidebar (#3098)

**Panel & Layout**

- Promote Move to Dock to visible header button (#3134)
- Background panel location for running tasks without visible panels (#3061)
- Macro-region focus cycling with F6/Shift+F6 (#3153)
- Trash icon pulse animation replacing close-panel toast (#3138)
- Keyboard access to panel context menus via Shift+F10 (#2951)

**Terminal Rendering**

- WebGL renderer for focused terminal (#3213)
- Tiered WebGL context leasing system (#3223)
- Renderer micro-optimizations: font preloading, cursor blur, offscreen visibility (#3139)
- Stagger terminal spawning during session restore (#3130)
- Evict orphaned restore session files on startup (#3187)

**Notifications**

- Action buttons on notification history entries (#2831)
- Improved notification center with read management and filtering (#2980)
- Coalesce rapid agent notifications into a single updating toast (#2982)
- Reduce notification noise for user-initiated actions (#3126)

**Notes**

- Markdown preview with Edit/Split/Preview toggle (#2830)
- Markdown formatting toolbar (#2922)
- Tag filtering and sort options (#2948)

**Onboarding**

- Unified resumable onboarding state machine (#2836)
- Getting-started checklist after setup wizard (#2952)
- Progress indicator between steps (#3450)

**Browser & Dev Preview**

- URL history autocomplete in address bar (#2835)
- Find-in-page (Cmd+F) in browser and dev-preview panels (#2949)
- CDP-based object inspection and stack traces in console panel (#2955)

**Accessibility**

- Color vision mode for colorblind accessibility (#3042)
- Screen reader announcements for drag-and-drop and status changes (#2945)
- Toolbar arrow key navigation with ARIA roles (#2921)

**Voice Input**

- Word-level confidence scoring for selective LLM correction (#2834, #2876)
- Dynamic project context injection into Deepgram keyterms (#2837)

**Other**

- Node.js compile cache for faster cold start (#3447)
- Demonstration mode for scripted video production (#2973)
- QuickRun Justfile and Taskfile.yml task detection (#2998)
- Arch-specific macOS builds alongside universal (#2958)

### Bug Fixes

- Fix terminal scrollback lost when hibernation kills processes (#3177)
- Fix scroll position jumping during wake-restore cycle (#3103)
- Fix new terminals not respecting selected color scheme (#3343)
- Fix terminal wrapper background bleed with active color scheme (#3328)
- Fix mouse/focus events falsely triggering directing state (#3325)
- Fix stacked restart indicators in terminal panels (#3463)
- Skip WebGL renderer on software-only GPU (#3362)
- Reduce WebGL context pool to stay under Chromium limit (#3358)
- Fix directing/waiting jitter on prompt submission (#3224)
- Allow user input to recover agent from failed state (#3195)
- Persist and restore agent launch flags on session resume (#3175)
- Filter cosmetic terminal redraws from activity tracking (#3200)
- Fix CPU% always reporting 0 on Windows (#3407)
- Fix panel position/size swap on project switch (#3424)
- Fix tab bar overflow — add indicators and active tab auto-scroll (#3465)
- Fix dock popover dismissing on outside click and header button interactions (#3133, #3125)
- Fix stale GitHub metadata in worktree sidebar (#3333)
- Fix PR list failing with GraphQL type mismatch on sort (#3339)
- Fix GitHub dropdown timeout — replace 90s wait with immediate reset on close (#3220)
- Fix worktree sidebar search for text and bare number queries (#3423)
- Remove spurious self-assign notification on worktree creation (#3446)
- Fix orphaned PTY process trees on Windows via taskkill /T (#3322)
- Make lifecycle service cross-platform — replace Unix-only process group kill (#3323)
- Expand Windows Git PATH discovery for x86, Scoop, and Chocolatey (#3425)
- Use native title bar on Linux (#3321)
- Fix background color flash on startup with light themes (#3461)
- Fix OpenCode TUI blank screen caused by CI env var poisoning (#3417)
- Discard orphaned dev-mode crash markers on startup (#3405)
- Cap concurrent toast display at 3 with overflow displacement (#3458)
- Replace emoji icons in error UI with Lucide SVGs for cross-platform consistency (#3449)
- Block browser-default file navigation on non-terminal drop (#3448)
- Fix default scrollback from 5000 to 1000 lines (#3172, #3365)
- Clear stale terminal state maps on panel removal (#3173)
- Show only user-selected agents in toolbar (#3210)
- Deep-link toolbar agent button to agent settings subtab (#3331)
- Show keyboard shortcut hints in all toolbar tooltips (#3462)

### Performance

- Graduated memory pressure mitigation — auto-reduce scrollback and hibernate idle terminals (#3366)
- Skip terminal wake cycle for warm terminals during project switch (#3235)
- Concurrent non-PTY panel restoration during hydration (#3199)
- Reduce reconnect fallback timeout from 10s to 2s (#3191)
- Tune Vite build target for Electron 40 / Chromium 144 (#3486)

### Other Changes

- Migrate from Vite 6 to Vite 8 with Rolldown bundler (#3490)
- Upgrade ESLint from v9 to v10 (#3489)
- Bump node-pty to 1.2.0-beta.12 (#3477)
- Strip debug console statements from production builds (#3452)
- 19 new E2E test suites covering action palette, terminal search, worktree interactions, crash recovery, accessibility, and more
- Major refactoring: decompose main.ts, WorkspaceService, ProjectStore, TerminalProcess, HybridInputBar, and 10+ other modules into focused collaborators

---

## [0.3.0] - 2026-03-11

### Features

- **Worktree Sidebar Redesign** — Visual hierarchy polish, unified search+filter input, persistent inline search bar, and header cleanup (#2756, #2758, #2747)
- **Voice Input Improvements** — Upgrade to GPT-5 Mini correction model, stable ID-based correction matching, canonical phase model, paragraphing strategy with spoken-command default, and distinct interim vs pending-AI visual treatment (#2754, #2694, #2692, #2697, #2695)
- **SQLite Project Registry** — Migrate project registry from electron-store JSON to SQLite for durability (#2707)
- **Project Relocation** — Relocate projects with automatic state and environment variable migration (#2688)
- **Check for Updates** — Add menu item to manually check for application updates (#2685)
- **File Viewer Images** — Display image files inline in the file viewer instead of showing binary error (#2739)
- **Settings Subtabs** — Formal subtab support for settings pages, CLI Agents tab restructured with subtabs and canonical default agent (#2698, #2699)
- **Review Hub Enhancements** — Surface PR state with clickable link, add base-branch diff toggle for PR-accurate review (#2684, #2683)
- **GitHub Issue Selector** — Show author and comment count in issue selector rows (#2690)

### Bug Fixes

- Fix cross-project contamination in worktree snapshot cache and refresh (#2741, #2703)
- Fix crash recovery destroying project list on Start Fresh (#2704)
- Exclude projects from crash recovery session snapshot (#2706)
- Fix dev mode triggering crash recovery dialog on every restart (#2705)
- Fix Cmd+W not closing the focused panel (#2689)
- Fix input field intermittently dropping text on submit (#2737)
- Fix Enter during voice dictation corrupting paragraph boundaries (#2693)
- Replace aggressive GitHub error box with stale data banner (#2740)
- Add actionable link to GitHub settings on token configuration error (#2738)
- Replace AI correction badge with green dotted underline decoration (#2755)
- Anchor plus button to right edge of worktrees header (#2765)
- Remove root worktree background tint collision with active selection (#2766)
- Remove inline Copy Context button and Inject Context menu item (#2763)
- Reduce noisy success toasts for user-initiated actions (#2752)
- Remove hardcoded onboarding wizard prompt sent to agent (#2700)
- Restore primary button text contrast (#2682)
- Hide Check for Updates menu item in development mode (#2753)
- Handle renamed or deleted project directories gracefully (#2686)

### Performance

- Throttle inactive dock webviews via CDP lifecycle freeze (#2702)
- Reduce renderer render churn from high-frequency store updates (#2701)

---

## [0.2.0] - 2026-03-09

### Features

- **Voice Input** — Real-time voice transcription via Deepgram Nova-3 with AI text correction, paragraph boundary detection, persistent dictation across navigation, and Escape-to-cancel (#2680, #2672, #2559, #2558)
- **MCP Server** — Expose action system as local MCP server with port config, auth, and settings UI (#2533)
- **Crash Recovery** — Recovery dialog with diagnostics, restore options, and hydration race protection (#2551)
- **Review Hub** — In-app git staging, commit, and push with auto-resync on git status changes (#2576)
- **Notification System** — Unified notify() API with priority-based routing, toast redesign, notification center dropdown, and agent completion sounds (#2541, #2670, #2671)
- **Settings Overhaul** — Searchable settings, consistent card layout, icons, improved keyboard UX, and modified indicators (#2553)
- **Theme System** — Semantic color tokens, editor/terminal theme subsystems, color scheme selection, brand accent shift to muted blue (#2595, #2539)
- **SQLite Persistence** — Migrate tasks and workflow runs from JSON to SQLite for improved reliability
- **Worktree Enhancements** — Lifecycle scripts (.canopy/config.json), cross-worktree diff comparison, configurable branch prefix, create worktree from PR action (#2530, #2641)
- **Editor Integration** — Configurable open-in-editor with first-class editor support
- **In-Repo Settings** — Read and write .canopy/project.json for portable project identity (#2526)
- **Terminal Watch** — One-shot terminal watch notifications and browser console capture with screenshots (#2539, #2557)
- **Keybinding Profiles** — Import/export keyboard shortcut profiles
- **Onboarding** — System health check during first-run setup
- **Telemetry** — Opt-in crash reporting with Sentry
- **Security** — Environment variable filter for terminal spawning

### Bug Fixes

- Fix layout corruption when adding third panel in two-pane split mode (#2638)
- Voice recording no longer stops when Canopy loses window focus (#2666)
- Fix toolbar project-switcher collision with CSS grid layout (#2584)
- Reliably switch renderer to newly created worktree (#2571)
- Fix hydration race conditions and false positive crash detection
- Upgrade node-pty to 1.2.0-beta.11 to fix Windows build (#2646)
- Fix toaster infinite re-render loop with useShallow
- Hide closed PRs from worktree card header badges (#2578)
- Fix root worktree toggle behavior and label clarity
- Standardize toolbar interactive state colors to shared token set (#2585)
- Fix notification badge over-counting with seenAsToast tracking (#2670)
- Fix text selection visibility in dark theme (#2617)
- Replace native Electron context menus with Radix UI for consistency
- Harden mic permission detection across all platforms

### Other Changes

- Migrate raw Tailwind color utilities to semantic design tokens
- Unify all settings tabs to consistent card layout
- Extensive test coverage additions across MCP, voice, persistence, and workspace modules

---

## [0.1.0] - 2026-02-26

### Highlights

Initial public release of Canopy Command Center — an Electron-based IDE for orchestrating AI coding agents.

### Core Features

- **Terminal Grid** — Multi-panel terminal layout with xterm.js v6, split panes, dock, and drag-and-drop reordering
- **Agent Orchestration** — First-class support for Claude, Gemini, and Codex agents with state detection (idle/working/waiting/completed)
- **Worktree Dashboard** — Visual git worktree management with real-time status, mood indicators, and file watching
- **Context Injection** — CopyTree integration for generating and injecting project context into agent terminals
- **Action System** — Unified dispatch layer for menus, keybindings, context menus, and agent automation (17 action categories)
- **Browser Panels** — Embedded browser with dev preview for local development servers
- **Multi-Project Support** — Fast project switching with optimistic UI updates and per-project state persistence
- **GitHub Integration** — Issue and PR status in toolbar, worktree linking to issues

### Security

- Hardened Electron runtime with sandbox and permission controls
- Electron fuses enabled, code signing enforced (macOS)
- Content Security Policy across all sessions
- IPC rate limiting and error sanitization

### Performance

- Non-blocking project switching with parallelized hydration
- Stale-while-revalidate caching for worktree snapshots
- Terminal container optimized for xterm v6 overlay scrollbar
- Adaptive polling with circuit breaker resilience
