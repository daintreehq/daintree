import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs/promises";
import path from "path";
import { readToolbarCss } from "@/__tests__/support/cssManifest";
import { extractAtRuleBlocks } from "./cssBlocks";
import { readIndexCss } from "@/__tests__/support/hostCss";
import { readToolbarSource } from "./toolbarSource";

const PROBLEMS_BUTTON_PATH = path.resolve(__dirname, "../ToolbarProblemsButton.tsx");
const SETTINGS_BUTTON_PATH = path.resolve(__dirname, "../ToolbarSettingsButton.tsx");
const LAUNCHER_BUTTON_PATH = path.resolve(__dirname, "../ToolbarLauncherButton.tsx");
const AGENT_BUTTON_PATH = path.resolve(__dirname, "../AgentButton.tsx");
const VOICE_RECORDING_PATH = path.resolve(__dirname, "../VoiceRecordingToolbarButton.tsx");
const PLUGIN_TRAY_PATH = path.resolve(__dirname, "../PluginTrayButton.tsx");
const COPY_TREE_ACTION_PATH = path.resolve(
  __dirname,
  "../../../services/actions/definitions/worktreeContextActions.ts"
);

describe("Toolbar shortcut tooltips — issue #3443", () => {
  let source: string;
  let problemsSource: string;
  let settingsSource: string;
  let launcherSource: string;
  let agentSource: string;
  let voiceSource: string;
  let pluginTraySource: string;

  beforeEach(async () => {
    [
      source,
      problemsSource,
      settingsSource,
      launcherSource,
      agentSource,
      voiceSource,
      pluginTraySource,
    ] = await Promise.all([
      readToolbarSource(),
      fs.readFile(PROBLEMS_BUTTON_PATH, "utf-8"),
      fs.readFile(SETTINGS_BUTTON_PATH, "utf-8"),
      fs.readFile(LAUNCHER_BUTTON_PATH, "utf-8"),
      fs.readFile(AGENT_BUTTON_PATH, "utf-8"),
      fs.readFile(VOICE_RECORDING_PATH, "utf-8"),
      fs.readFile(PLUGIN_TRAY_PATH, "utf-8"),
    ]);
  });

  describe("useKeybindingDisplay hooks", () => {
    it("uses dynamic hook for nav.toggleSidebar", () => {
      expect(source).toContain('useEffectiveCombo("nav.toggleSidebar")');
    });

    it("uses dynamic hook for panel.toggleDiagnostics", () => {
      expect(problemsSource).toContain('useEffectiveCombo("panel.toggleDiagnostics")');
    });

    it("uses dynamic hook for app.settings", () => {
      expect(settingsSource).toContain('useEffectiveCombo("app.settings")');
    });

    it("routes devServer.start and the file browser's binding to their overflow rows", () => {
      // The overflow menu draws the live binding for the action id it holds.
      expect(source).toMatch(/"dev-server":\s*"devServer\.start"/);
      expect(source).toMatch(/"file-browser":\s*"worktree\.openFileBrowserPanel"/);
    });
  });

  describe("file browser button accessibility — issue #11495", () => {
    it("announces its shortcut and shows the hover hint like its siblings", () => {
      // The three-hook set every shortcut-bearing toolbar button carries: the
      // tooltip display string, the aria-keyshortcuts value for screen readers,
      // and the press-and-hold hover hint.
      expect(source).toContain('useAriaKeyshortcuts("worktree.openFileBrowserPanel")');
      expect(source).toContain('useShortcutHintHover("worktree.openFileBrowserPanel")');
      expect(source).toContain("aria-keyshortcuts={fileBrowserAriaShortcut}");
      // Spread conditionally since #11499: with no workspace the action can
      // resolve no folder, so the button degrades to aria-disabled and the
      // press-and-hold hint would advertise a shortcut that only errors.
      expect(source).toContain("hasWorkspace ? fileBrowserHintHover : {}");
    });

    it("uses createTooltipContent for the file browser tooltip", () => {
      expect(source).toContain('createTooltipContent("Browse files", fileBrowserCombo)');
    });
  });

  describe("no hardcoded shortcut strings in tooltips", () => {
    it("does not hardcode Cmd+B as a tooltip argument", () => {
      expect(source).not.toMatch(/createTooltipContent\([^)]*"Cmd\+B"/);
    });

    it("does not hardcode Ctrl+Shift+M as a tooltip argument", () => {
      expect(source).not.toMatch(/createTooltipContent\([^)]*"Ctrl\+Shift\+M"/);
    });
  });

  describe("createTooltipContent usage", () => {
    it("uses createTooltipContent for terminal tooltip", () => {
      expect(launcherSource).toContain('tooltipLabel: "Open terminal"');
      expect(launcherSource).toContain("createTooltipContent(config.tooltipLabel, shortcut)");
    });

    it("uses createTooltipContent for browser tooltip", () => {
      expect(launcherSource).toContain('tooltipLabel: "Open browser"');
      expect(launcherSource).toContain("createTooltipContent(config.tooltipLabel, shortcut)");
    });

    it("uses createTooltipContent for settings tooltip", () => {
      expect(settingsSource).toContain('createTooltipContent("Open settings", settingsShortcut)');
    });

    it("uses createTooltipContent for problems tooltip with dynamic shortcut", () => {
      expect(problemsSource).toMatch(/createTooltipContent\([\s\S]*?diagnosticsShortcut\s*\)/);
    });

    it("uses createTooltipContent for dev-server tooltip", () => {
      expect(source).toContain('createTooltipContent("Open dev preview", devServerCombo)');
    });

    it("uses createTooltipContent for sidebar tooltip with dynamic shortcut", () => {
      const sidebarBlock = source.match(/"sidebar-toggle":\s*\{[\s\S]*?isAvailable/);
      expect(sidebarBlock).not.toBeNull();
      expect(sidebarBlock![0]).toContain("createTooltipContent");
      expect(sidebarBlock![0]).toContain("sidebarShortcut");
    });

    it("uses createTooltipContent for AgentButton primary tooltip", () => {
      expect(agentSource).toContain("createTooltipContent(tooltipLabel, tooltipShortcut)");
      expect(agentSource).toContain("const tooltipLabel");
      expect(agentSource).toContain("const tooltipShortcut");
    });
  });

  describe("aria-keyshortcuts exposure (issue #6874)", () => {
    it("Toolbar.tsx calls useAriaKeyshortcuts for each direct toolbar button", () => {
      expect(source).toContain('useAriaKeyshortcuts("nav.toggleSidebar")');
      expect(source).toContain('useAriaKeyshortcuts("worktree.openFileBrowserPanel")');
    });

    it("Toolbar.tsx renders aria-keyshortcuts on its direct buttons", () => {
      expect(source).toContain("aria-keyshortcuts={sidebarAriaShortcut}");
      expect(source).toContain("aria-keyshortcuts={fileBrowserAriaShortcut}");
    });

    it("ToolbarProblemsButton renders aria-keyshortcuts", () => {
      expect(problemsSource).toContain('useAriaKeyshortcuts("panel.toggleDiagnostics")');
      expect(problemsSource).toContain("aria-keyshortcuts={diagnosticsAriaShortcut}");
    });

    it("ToolbarSettingsButton renders aria-keyshortcuts", () => {
      expect(settingsSource).toContain('useAriaKeyshortcuts("app.settings")');
      expect(settingsSource).toContain("aria-keyshortcuts={settingsAriaShortcut}");
    });

    it("ToolbarLauncherButton renders aria-keyshortcuts", () => {
      expect(launcherSource).toContain("useAriaKeyshortcuts(config.keybindingAction)");
      expect(launcherSource).toContain("aria-keyshortcuts={ariaShortcut}");
    });

    it("AgentButton renders aria-keyshortcuts on both primary Buttons", () => {
      expect(agentSource).toContain("useAriaKeyshortcuts(`agent.${type}`)");
      const matches = agentSource.match(/aria-keyshortcuts=\{ariaShortcut\}/g) ?? [];
      expect(matches.length).toBeGreaterThanOrEqual(2);
    });
  });

  // Copy context left the toolbar for the file browser's File tree options
  // (#18514); nothing of the button may linger in the toolbar.
  describe("Copy context is no longer a toolbar button — issue #18514", () => {
    it("keeps no copy-tree entry, handler or completion notice", () => {
      expect(source).not.toMatch(/"copy-tree"/);
      expect(source).not.toContain("CopyTreeMenuContent");
      expect(source).not.toContain("useCopyTreeCompletionNotice");
      expect(source).not.toContain("worktree.copyTree");
    });
  });

  describe("sidebar toggle drops always-on armed highlight — issue #8357", () => {
    it("marks the sidebar toggle button with data-sidebar-toggle", () => {
      const sidebarBlock = source.match(/"sidebar-toggle":\s*\{[\s\S]*?isAvailable/);
      expect(sidebarBlock).not.toBeNull();
      expect(sidebarBlock![0]).toContain("data-sidebar-toggle");
    });

    it("retains aria-pressed on the sidebar toggle for accessibility", () => {
      const sidebarBlock = source.match(/"sidebar-toggle":\s*\{[\s\S]*?isAvailable/);
      expect(sidebarBlock).not.toBeNull();
      expect(sidebarBlock![0]).toContain("aria-pressed={!isFocusMode}");
    });

    it("carves both sidebar toggles out of the armed rules in toolbar.css (#8357, #11328)", async () => {
      const css = readToolbarCss();
      // The app sidebar toggle uses aria-pressed; the file-browser tree toggle
      // uses aria-expanded (a disclosure). Both carry data-sidebar-toggle and
      // must be excluded so neither shows a persistent armed chip.
      const pressedOptOut = css.match(
        /\.toolbar-icon-button\[aria-pressed="true"\]:where\(:not\(\[data-sidebar-toggle\]\)\)/g
      );
      const expandedOptOut = css.match(
        /\.toolbar-icon-button\[aria-expanded="true"\]:where\(:not\(\[data-sidebar-toggle\]\)\)/g
      );
      // Relational invariant: wherever the pressed rule is carved out (base,
      // light, forced-colors), the expanded rule is too — so reverting one
      // block's aria-expanded selector to the un-excluded form fails here.
      expect(expandedOptOut?.length ?? 0).toBeGreaterThan(0);
      expect(expandedOptOut?.length).toBe(pressedOptOut?.length);
      // Neither icon-button carve-out may regress to an un-excluded standalone selector.
      expect(css).not.toMatch(/\.toolbar-icon-button\[aria-pressed="true"\],/);
      expect(css).not.toMatch(/\.toolbar-icon-button\[aria-expanded="true"\],/);
      // Agent-button armed selectors stay intact so dropdowns keep the highlight.
      expect(css).toContain('.toolbar-agent-button[aria-pressed="true"]');
      expect(css).toContain('.toolbar-agent-button[aria-expanded="true"]');
    });
  });

  // PluginToolbarButton moved to PluginTrayButton.tsx in #11304, alongside the
  // tray that now owns un-promoted contributions.
  describe("PluginToolbarButton aria-keyshortcuts — issue #8938", () => {
    it("calls useAriaKeyshortcuts with the plugin actionId", () => {
      // A popover button has none (#13784), so the empty id names no binding.
      expect(pluginTraySource).toContain('useAriaKeyshortcuts(config.actionId ?? "")');
    });

    it("renders aria-keyshortcuts on the plugin Button", () => {
      expect(pluginTraySource).toContain("aria-keyshortcuts={ariaShortcut}");
    });
  });

  describe("VoiceRecordingToolbarButton hint-hover — issue #8938", () => {
    it("calls useShortcutHintHover with the voice-input actionId", () => {
      expect(voiceSource).toContain('useShortcutHintHover("voiceInput.toggle")');
    });

    it("spreads hover handlers onto the Button", () => {
      expect(voiceSource).toContain("{...hover}");
    });
  });

  describe("AgentButton hint-hover — issue #8938", () => {
    it("calls useShortcutHintHover keyed off the agent type", () => {
      expect(agentSource).toContain("useShortcutHintHover(`agent.${type}`)");
    });

    it("composes hover.onPointerEnter alongside clearFocusRestoreSuppression", () => {
      const composed = agentSource.match(
        /onPointerEnter=\{\(e\) => \{\s*clearFocusRestoreSuppression\(\);\s*hover\.onPointerEnter\(e\);\s*\}\}/g
      );
      expect(composed).not.toBeNull();
      expect(composed!.length).toBeGreaterThanOrEqual(2);
    });

    it("wires the remaining hover handlers explicitly on the primary Button(s)", () => {
      const leaveMatches = agentSource.match(/onPointerLeave=\{hover\.onPointerLeave\}/g) ?? [];
      const downMatches = agentSource.match(/onPointerDown=\{hover\.onPointerDown\}/g) ?? [];
      const focusMatches = agentSource.match(/onFocus=\{hover\.onFocus\}/g) ?? [];
      const blurMatches = agentSource.match(/onBlur=\{hover\.onBlur\}/g) ?? [];
      expect(leaveMatches.length).toBeGreaterThanOrEqual(2);
      expect(downMatches.length).toBeGreaterThanOrEqual(2);
      expect(focusMatches.length).toBeGreaterThanOrEqual(2);
      expect(blurMatches.length).toBeGreaterThanOrEqual(2);
    });

    it("leaves the chevron DropdownMenuTrigger Button without hover hint wiring", () => {
      // Chevron keeps the lone onPointerEnter={clearFocusRestoreSuppression}
      // form — no hover spread, since the chevron has no shortcut hint surface.
      expect(agentSource).toContain("onPointerEnter={clearFocusRestoreSuppression}");
    });
  });
});
