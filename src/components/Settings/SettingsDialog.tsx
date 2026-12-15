import {
  Suspense,
  startTransition,
  useState,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useContext,
  useSyncExternalStore,
  memo,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  SettingsDeepLinkProvider,
  createSettingsDeepLinkHolds,
  type SettingsDeepLink,
  type SettingsDeepLinkHolds,
} from "./settingsDeepLink";
import { InsetSurface } from "@/components/ui/insetSurface";
import { FactSeparator } from "@/components/ui/FactSeparator";
import { SettingsSubpageProvider, type SettingsSubpage } from "./SettingsSubpage";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isPointerClaimed } from "@/lib/pointerClaim";
import { logError } from "@/utils/logger";
import { actionService } from "@/services/ActionService";
import {
  usePerformanceModeStore,
  useScrollbackStore,
  useLayoutConfigStore,
  useTerminalInputStore,
  useTwoPaneSplitStore,
  usePreferencesStore,
  useSettingsStore,
} from "@/store";
import { Search, ChevronRight, ChevronDown, ChevronLeft, Info, ServerCog } from "lucide-react";
import { DismissButton } from "@/components/ui/DismissButton";
import { SearchField } from "@/components/ui/SearchField";
import { KbdChord } from "@/components/ui/Kbd";
import { ArrowLeftRight, TriangleAlert } from "@/components/icons";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ScrollShadow } from "@/components/ui/ScrollShadow";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { appClient } from "@/clients";
import type { AppVersionInfo } from "@shared/types/ipc/app";
import { AppDialog, useBodyEdgesReport } from "@/components/ui/AppDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { PALETTE_ROW_CLASS } from "@/components/ui/paletteRowStyles";
import { GeneralTab } from "./GeneralTab";
import {
  SETTINGS_REGISTRY,
  globalTabTitles,
  globalTabIcons,
  projectTabTitles,
  projectTabIcons,
  getSettingsNavGroups,
  preloadAllSettingsTabs,
  isSettingsTabLoaded,
  scopeForTab,
  contentScopeForTab,
  ownerForTab,
  isSettingsTab,
  type SettingsTab,
  type SettingsScope,
  type LazySettingsTabEntry,
} from "./settingsTabRegistry";
import { Badge } from "@/components/ui/badge";
import { SETTINGS_SEARCH_INDEX, type SettingsSearchEntry } from "./settingsSearchIndex";
import { usePluginSettingsSearchIndex } from "./pluginSettingsSearch";
import { landOnSettingsElement } from "./settingsLanding";
import {
  filterSettings,
  countMatchesPerTab,
  HighlightText,
  parseQuery,
} from "./settingsSearchUtils";
import { SCROLLBACK_DEFAULT } from "@shared/config/scrollback";
import {
  useProjectSettingsForm,
  type ProjectSettingsFormContext,
} from "@/hooks/useProjectSettingsForm";
import { useFlushOnHide } from "@/hooks/useFlushOnHide";
import { useDohertyGate } from "@/hooks/useDeferredLoading";
import { SettingsLoadErrorBanner } from "./SettingsLoadErrorBanner";
import {
  SettingsValidationProvider,
  SettingsValidationContext,
} from "./SettingsValidationRegistry";
import {
  SettingsFlushProvider,
  SettingsFlushContext,
  type FailedSettingsFlush,
  type SettingsFlushReason,
} from "./SettingsFlushRegistry";
import { useProgressiveRenderLimit } from "@/hooks/useProgressiveRenderLimit";
import { COUNT_BADGE_CLASS } from "@/components/ui/badge";
import { pluralize, pluralNoun } from "@/lib/pluralize";
import {
  deviceOwnerLabel,
  refreshSettingOwnersShown,
  settingsOwnerHeaderLabel,
  settingsOwnerMarker,
  useOwnerContext,
  useRemoteHostName,
  type OwnerContext,
} from "@/hooks/useSettingsOwner";
import { currentHostId } from "@/hooks/useHostPlatform";
import { useHostList } from "@/components/Hosts/hostList";
import { useSettingsTargetStore } from "@/store/settingsTargetStore";
import type { HostId } from "@shared/types/remoteHosts";
import { HostWorkSettingsPage } from "./Hosts/HostWorkSettingsPage";
import {
  SettingsMachinePicker,
  HostNameText,
  settingsMachineOptions,
} from "./Hosts/SettingsMachinePicker";
import { HostLinkStatus } from "./Hosts/HostLinkStatus";
import { requestHostSettings } from "./Hosts/hostSettingsRequests";
import { hostEnvDrafts } from "./Hosts/hostEnvDrafts";
import type { SettingsTabClose } from "./settingsTabClose";
import { onSettingsCloseRequest, type SettingsCloseRequest } from "./settingsCloseRequests";
import { availableSearchEntries, isSettingsTabAvailable } from "./settingsTabAvailability";

let rememberedTab: SettingsTab = "general";
let rememberedProjectTab: SettingsTab = "project:general";

// The project form's save error, above every project page: a close the form
// couldn't save lands here, since the form isn't one page's draft.
const PROJECT_SAVE_ERROR_ID = "project-settings-save-error";

// Hover-intent delay before speculatively mounting a settings tab's lazy
// panel. Short enough that the panel's IPC reads are usually settled by the
// time the user clicks; long enough that a mouse sweep across nav items
// doesn't mount every tab at once.
export const SETTINGS_TAB_HOVER_INTENT_MS = 150;

// Version info is immutable for the process lifetime — fetch it once and reuse
// across dialog opens so the About card never shows a placeholder.
let cachedVersionInfo: AppVersionInfo | null = null;

// Lowercase the first letter so the label reads naturally mid-sentence
// ("Requires voice input"), unless it starts with an initialism like
// MCP / AI / API — those stay uppercase.
function midSentenceLabel({ label, keepCase }: { label: string; keepCase?: boolean }): string {
  if (keepCase || /^[A-Z]{2,}/.test(label)) return label;
  return label.charAt(0).toLowerCase() + label.slice(1);
}

// The sidebar heading is the scope switcher, so it names the scope it is showing.
// Unlike a toggle's label this is a value, which is why it changes with state.
const SCOPE_TITLES: Record<SettingsScope, string> = {
  global: "Global settings",
  project: "Project settings",
};

const SEARCH_ENTRY_BY_ID = new Map(SETTINGS_SEARCH_INDEX.map((entry) => [entry.id, entry]));

/**
 * The settings whose change from default the dialog can see. Not every setting: the
 * rest report a change on their own row (the modified bar and reset button), so the
 * `@modified` empty state names this coverage rather than claiming nothing changed.
 */
export const MODIFIED_TRACKED_IDS = [
  "general-project-pulse",
  "general-developer-tools",
  "general-grid-agent-highlights",
  "general-dock-agent-highlights",
  "terminal-performance-mode",
  "terminal-scrollback",
  "terminal-grid-layout",
  "agents-hybrid-input",
  "agents-hybrid-focus",
  "terminal-two-pane-split",
  "terminal-preview-layout",
  "terminal-default-ratio",
  "appearance-dock-density",
] as const;
type TrackedSettingId = (typeof MODIFIED_TRACKED_IDS)[number];

/**
 * What `@modified` can see, said wherever its results are: "tracks selected settings in
 * General, Panel grid, CLI agents and Appearance — not project settings". A bare "2 results" read as
 * an exhaustive audit when it is a sample.
 */
export function modifiedCoverageNote(): string {
  const labels = [
    ...new Set(
      MODIFIED_TRACKED_IDS.map((id) => SEARCH_ENTRY_BY_ID.get(id)?.tabLabel).filter(
        (label): label is string => !!label
      )
    ),
  ];
  const pages =
    labels.length <= 1
      ? labels.join("")
      : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return `@modified tracks selected settings in ${pages} — not project settings`;
}

/** The tabs holding at least one of `settingIds` — what the sidebar's modified dot marks. */
export function modifiedTabsFor(settingIds: ReadonlySet<string>): Set<SettingsTab> {
  const tabs = new Set<SettingsTab>();
  for (const id of settingIds) {
    const tab = SEARCH_ENTRY_BY_ID.get(id)?.tab;
    if (tab) tabs.add(tab);
  }
  return tabs;
}

// The page a Tab out of the sidebar lands on. Inset, so the ring sits inside the
// scrollport instead of running under its edge fades and the header.
const SETTINGS_PANEL_CLASS =
  "rounded-[var(--radius-md)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2";

export interface SettingsNavTarget {
  tab: SettingsTab;
  subtab?: string;
  sectionId?: string;
}

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  defaultTab?: SettingsTab;
  defaultSubtab?: string;
  defaultSectionId?: string;
  /** Changes on every targeted open, so a repeat of the same target navigates again. */
  navNonce?: number;
  onSettingsChange?: () => void;
  projectId?: string | null;
}

// SettingsTab, SettingsScope, scopeForTab imported from settingsTabRegistry.
// Re-exported for backward compatibility.
export type { SettingsTab, SettingsScope } from "./settingsTabRegistry";
export { scopeForTab } from "./settingsTabRegistry";

/** Settings has gone: every flow waiting to carry on after it does. */
function settleCloseWaiters(waiters: Set<(closed: boolean) => void>): void {
  const settles = [...waiters];
  waiters.clear();
  for (const settle of settles) settle(true);
}

export function SettingsDialog(props: SettingsDialogProps) {
  // Provider must wrap SettingsDialogInner: the inner component reads the registry
  // via useContext to render nav-sidebar error dots.
  return (
    <SettingsValidationProvider>
      <SettingsFlushProvider>
        <SettingsDialogInner {...props} />
      </SettingsFlushProvider>
    </SettingsValidationProvider>
  );
}

function SettingsDialogInner({
  isOpen,
  onClose,
  defaultTab,
  defaultSubtab,
  defaultSectionId,
  navNonce,
  onSettingsChange,
  projectId,
}: SettingsDialogProps) {
  const initialTab = defaultTab ?? rememberedTab;
  const [activeScope, setActiveScope] = useState<SettingsScope>(scopeForTab(initialTab));
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  // A page opened inside a tab (one host's details) titles the header and
  // carries its back control there. Visited tabs stay mounted, so it belongs
  // to the tab that opened it and shows only while that tab does.
  const [subpage, setSubpage] = useState<(SettingsSubpage & { tab: SettingsTab }) | null>(null);
  const activeTabRef = useRef(activeTab);
  useLayoutEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  const [setTabSubpage] = useState(
    () => (next: SettingsSubpage | null) =>
      setSubpage(next ? { ...next, tab: activeTabRef.current } : null)
  );
  const [visitedTabs, setVisitedTabs] = useState<Set<SettingsTab>>(
    () => new Set<SettingsTab>([initialTab])
  );

  // AppDialog uses useAnimatedPresence and keeps children mounted through
  // the ~120ms exit animation, so a hover-intent timer scheduled near close
  // can fire while the dialog is animating out. Read this ref inside the
  // timer callback to skip the speculative mount when the dialog is closing.
  const isOpenRef = useRef(isOpen);
  // Closed but still animating out, until onCloseComplete has handed focus back.
  // Set in a layout effect: a zero-length exit (performance mode) completes in
  // the dialog's own passive effect, which runs before this component's.
  const exitingRef = useRef(false);
  const wasOpenRef = useRef(isOpen);
  useLayoutEffect(() => {
    exitingRef.current = !isOpen && (wasOpenRef.current || exitingRef.current);
    wasOpenRef.current = isOpen;
  }, [isOpen]);
  useEffect(() => {
    isOpenRef.current = isOpen;
    // Reopened before the exit finished: that close's follow-up hears it didn't close.
    if (isOpen) {
      const cancelled = afterCloseRef.current;
      afterCloseRef.current = null;
      cancelled?.(false);
    }
  }, [isOpen]);
  const afterCloseRef = useRef<((closed: boolean) => void) | null>(null);

  const hasProject = !!projectId;

  // Which machine's work settings are shown (#14706). With no other machine to
  // pick there is no picker, and the dialog is exactly as it always was.
  const { hosts: pairedHosts } = useHostList();
  const remoteHostName = useRemoteHostName();
  const machineOptions = settingsMachineOptions(pairedHosts, currentHostId(), remoteHostName);
  const targetHostId = useSettingsTargetStore((s) => s.hostId);
  const setTargetHostId = useSettingsTargetStore((s) => s.setHostId);
  const target =
    machineOptions.find((option) => option.hostId !== null && option.hostId === targetHostId) ??
    null;
  // Bumped when the picked host is removed or re-pointed: its page remounts,
  // since what it holds is the old machine's.
  const targetIdentity = useSyncExternalStore(hostEnvDrafts.subscribe, () =>
    target?.hostId ? hostEnvDrafts.identity(target.hostId) : 0
  );
  const showingDevicePage = useSettingsTargetStore((s) => s.showingDevicePage);
  const setShowingDevicePage = useSettingsTargetStore((s) => s.setShowingDevicePage);
  // Another machine's work settings own the page; this machine's device pages stay listed.
  const editingOther = target !== null && activeScope === "global";
  // Whether the picked host's page holds a reading, so its link status can say what is shown.
  const [hostHasReading, setHostHasReading] = useState(false);
  // The host whose unsaved environment edit held a close, counted so each held close lands again.
  const [closeHeldBy, setCloseHeldBy] = useState<{ hostId: HostId; count: number } | null>(null);

  useEffect(() => {
    const id = requestIdleCallback(
      () => {
        preloadAllSettingsTabs();
      },
      { timeout: 4000 }
    );
    return () => cancelIdleCallback(id);
  }, []);

  useEffect(() => {
    if (activeTab.startsWith("project:")) {
      rememberedProjectTab = activeTab;
    } else {
      rememberedTab = activeTab;
    }
  }, [activeTab]);
  const markTabVisited = (tab: SettingsTab) => {
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  };
  const [activeSubtabs, setActiveSubtabs] = useState<Partial<Record<SettingsTab, string>>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const setTab = useSettingsStore((s) => s.setTab);
  const setSubtab = useSettingsStore((s) => s.setSubtab);

  useEffect(() => {
    if (isOpen) refreshSettingOwnersShown();
  }, [isOpen]);

  const [appVersion, setAppVersion] = useState<string>(cachedVersionInfo?.appVersion ?? "");
  const [buildArch, setBuildArch] = useState<string | undefined>(cachedVersionInfo?.arch);

  const [hiddenSettingBanner, setHiddenSettingBanner] = useState<{
    label: string;
    settingId: string;
    keepCase?: boolean;
  } | null>(null);

  // Deep-link: scroll to a specific section after navigating.
  // The active tab's panel subtree fires a `useLayoutEffect` (via
  // `SettingsTabScrollEffect` / `LazyTabContent`) when it commits — that's
  // the only reliable signal that lazy-loaded content is in the DOM, so we
  // drive the scroll from the child rather than polling from the parent.
  // A link from search also carries what was typed, for a tab that picks one of
  // its subtabs by it (Code forge opens the provider the words name).
  const [scrollTarget, setScrollTarget] = useState<{ sectionId: string; query?: string } | null>(
    null
  );
  const scrollToSection = scrollTarget?.sectionId ?? null;
  const setScrollToSection = (sectionId: string | null | undefined) =>
    setScrollTarget(sectionId ? { sectionId } : null);

  // activeTab is read non-reactively via useEffectEvent to avoid re-running
  // this reset-on-open effect when the user changes tabs mid-session.
  const handleOpenChange = useEffectEvent(() => {
    if (isOpen) setTargetHostId(null);
    if (isOpen && defaultTab) {
      markTabVisited(defaultTab);
      if (defaultTab !== activeTab) {
        setActiveTab(defaultTab);
      }
      setActiveScope(scopeForTab(defaultTab));
      if (defaultSubtab !== undefined) {
        setActiveSubtabs((prev) => ({ ...prev, [defaultTab]: defaultSubtab }));
      }
      setScrollToSection(defaultSectionId ?? null);
      setSearchQuery("");
      setHiddenSettingBanner(null);
    } else if (isOpen) {
      // Untargeted open (toolbar/menu): always land on global scope
      const tab = rememberedTab;
      markTabVisited(tab);
      startTransition(() => {
        setActiveScope("global");
        setActiveTab(tab);
      });
      setScrollToSection(null);
      setSearchQuery("");
      setHiddenSettingBanner(null);
    }
  });
  useEffect(() => {
    void isOpen;
    void defaultTab;
    void defaultSubtab;
    void defaultSectionId;
    void navNonce;
    handleOpenChange();
  }, [isOpen, defaultTab, defaultSubtab, defaultSectionId, navNonce]);

  useEffect(() => {
    if (isOpen && cachedVersionInfo === null) {
      appClient
        .getVersionInfo()
        .then((info) => {
          cachedVersionInfo = info;
          setAppVersion(info.appVersion);
          setBuildArch(info.arch);
        })
        .catch((error) => {
          logError("Failed to fetch app version info", error);
          setAppVersion("Unavailable");
        });
    }
  }, [isOpen]);

  // Clear search when dialog closes
  useEffect(() => {
    if (!isOpen) {
      setSearchQuery("");
    }
  }, [isOpen]);

  // Sync active tab to store for theme browser bridge
  useEffect(() => {
    setTab(activeTab);
    setSubtab(activeSubtabs[activeTab] ?? null);
  }, [activeTab, activeSubtabs, setTab, setSubtab]);

  // Opening lands in search, the way a settings window's filter field does: the
  // likeliest next keystroke is the name of the setting. A deep link to a section
  // hands focus to that section's control instead, so it is left alone.
  useEffect(() => {
    if (!isOpen || defaultSectionId) return;
    const frame = requestAnimationFrame(() =>
      searchInputRef.current?.focus({ preventScroll: true })
    );
    return () => cancelAnimationFrame(frame);
  }, [isOpen, defaultSectionId]);

  // Keyboard shortcut: "/" or Cmd+F focuses search
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const isFindChord = (e.metaKey || e.ctrlKey) && e.key === "f";
      const activeEl = document.activeElement as HTMLElement | null;
      const isEditingField =
        ["INPUT", "TEXTAREA"].includes(activeEl?.tagName ?? "") ||
        activeEl?.contentEditable === "true" ||
        activeEl?.isContentEditable === true;

      // A bare "/" is text inside a field; the find chord never is.
      if (isFindChord || (e.key === "/" && !isEditingField)) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen]);

  // Modified-from-default tracking
  const performanceMode = usePerformanceModeStore((s) => s.performanceMode);
  const scrollbackLines = useScrollbackStore((s) => s.scrollbackLines);
  const layoutConfig = useLayoutConfigStore((s) => s.layoutConfig);
  const hybridInputEnabled = useTerminalInputStore((s) => s.hybridInputEnabled);
  const hybridInputAutoFocus = useTerminalInputStore((s) => s.hybridInputAutoFocus);
  const twoPaneSplitConfig = useTwoPaneSplitStore((s) => s.config);
  const showProjectPulse = usePreferencesStore((s) => s.showProjectPulse);
  const showDeveloperTools = usePreferencesStore((s) => s.showDeveloperTools);
  const showGridAgentHighlights = usePreferencesStore((s) => s.showGridAgentHighlights);
  const showDockAgentHighlights = usePreferencesStore((s) => s.showDockAgentHighlights);
  const dockDensity = usePreferencesStore((s) => s.dockDensity);

  // Tracked per setting so `@modified` lists what actually changed; the sidebar dot is
  // the same set rolled up to the tab each setting lives on.
  const modifiedSettingIds = useMemo(() => {
    const changed: Record<TrackedSettingId, boolean> = {
      "general-project-pulse": !showProjectPulse,
      "general-developer-tools": showDeveloperTools,
      "general-grid-agent-highlights": showGridAgentHighlights,
      "general-dock-agent-highlights": showDockAgentHighlights,
      "terminal-performance-mode": performanceMode,
      "terminal-scrollback": scrollbackLines !== SCROLLBACK_DEFAULT,
      "terminal-grid-layout": layoutConfig.strategy !== "automatic",
      "agents-hybrid-input": !hybridInputEnabled,
      "agents-hybrid-focus": !hybridInputAutoFocus,
      "terminal-two-pane-split": !twoPaneSplitConfig.enabled,
      "terminal-preview-layout": twoPaneSplitConfig.preferPreview,
      "terminal-default-ratio": Math.round(twoPaneSplitConfig.defaultRatio * 100) !== 50,
      "appearance-dock-density": dockDensity !== "normal",
    };
    return new Set(MODIFIED_TRACKED_IDS.filter((id) => changed[id]));
  }, [
    showProjectPulse,
    showDeveloperTools,
    showGridAgentHighlights,
    showDockAgentHighlights,
    dockDensity,
    performanceMode,
    scrollbackLines,
    layoutConfig.strategy,
    hybridInputEnabled,
    hybridInputAutoFocus,
    twoPaneSplitConfig.enabled,
    twoPaneSplitConfig.preferPreview,
    twoPaneSplitConfig.defaultRatio,
  ]);

  const modifiedTabs = useMemo(() => modifiedTabsFor(modifiedSettingIds), [modifiedSettingIds]);

  const projectForm = useProjectSettingsForm({ projectId: projectId ?? null, isOpen });
  const showProjectLoading = useDohertyGate(projectForm.projectIsLoading);
  // Never the id: a project id is a sha256, not something to read aloud.
  const projectLabel = projectForm.currentProject?.name ?? "project";

  // Validation error tracking from the registry provider
  const validationRegistry = useContext(SettingsValidationContext);
  const tabsWithErrors = validationRegistry?.tabsWithErrors ?? new Set();

  // Tabs with their own dirty buffer (env vars, worktree pattern) register
  // a flush callback here so the dialog can persist them on close or detach.
  const flushRegistry = useContext(SettingsFlushContext);
  const flushAllTabs = flushRegistry?.flushAll;

  // Coalesced: a cache or hide landing mid-close would otherwise re-issue
  // every registered tab flusher alongside the one already in flight.
  const flushInFlightRef = useRef<Promise<FailedSettingsFlush[]> | null>(null);
  const flushDialog = (reason: SettingsFlushReason) => {
    if (flushInFlightRef.current) return flushInFlightRef.current;
    const pending = (async () => {
      const failed = flushAllTabs ? await flushAllTabs(reason) : [];
      if (await projectForm.flush()) {
        // The project page shown, else the one last shown: that is where the
        // edit was made, and every project page carries the form's error.
        const tab =
          scopeForTab(activeTabRef.current) === "project"
            ? activeTabRef.current
            : rememberedProjectTab;
        return [...failed, { tab, landOn: PROJECT_SAVE_ERROR_ID }];
      }
      return failed;
    })();
    flushInFlightRef.current = pending;
    return pending.finally(() => {
      flushInFlightRef.current = null;
    });
  };

  // A project switch caches this view without beforeunload or
  // visibilitychange, so main's cached signal is what triggers this; minimizing
  // still arrives as a hide. Either way the debounced autosave and each tab's
  // dirty draft persist before the view can be frozen or evicted, and main
  // waits for the whole sequence on the cached edge. Unlike a close, neither
  // keeps Settings open, so a page that couldn't save is left as it is.
  useFlushOnHide(async () => {
    await flushDialog("hide");
  }, isOpen);

  const [globalEnvVars, setGlobalEnvVars] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!isOpen) return;
    window.electron.globalEnv
      .get()
      .then(setGlobalEnvVars)
      .catch((err) => {
        // Log only — EnvironmentSettingsTab owns the user-visible failure path
        // when the user opens that tab. Avoid double-toasting the same IPC fail.
        logError("Failed to preload global env vars for agent settings", err);
      });
  }, [isOpen]);

  // AppDialog-mediated closes (Escape, backdrop, the header's close button) have
  // already flushed via onBeforeClose, so this only dismisses. Flushing again
  // would re-issue every tab's persistence IPC and the full project save.
  const handleDialogClose = () => {
    onClose();
  };

  // Filtered in the keystroke's own render, not behind useDeferredValue: the
  // index is ~150 entries and a pass costs about a millisecond, so deferring
  // it only painted the search mode a frame before its results.
  const fullSearchIndex = usePluginSettingsSearchIndex(isOpen);
  const searchIndex = useMemo(() => availableSearchEntries(fullSearchIndex), [fullSearchIndex]);
  const searchResults = useMemo(
    () =>
      filterSettings(searchIndex, searchQuery, {
        modifiedTabs,
        modifiedSettingIds,
        scope: activeScope,
        hasProject,
      }).filter(
        // Another machine picked: only this machine's own pages can be opened from here.
        (result) => !editingOther || (!result.plugin && ownerForTab(result.tab) === "device")
      ),
    [
      searchIndex,
      searchQuery,
      modifiedTabs,
      modifiedSettingIds,
      activeScope,
      hasProject,
      editingOther,
    ]
  );

  const cleanSearchQuery = useMemo(() => parseQuery(searchQuery).cleanQuery, [searchQuery]);

  const matchCounts = useMemo(() => countMatchesPerTab(searchResults), [searchResults]);

  const isSearching = searchQuery.trim().length > 0;
  // Only this machine's own pages ever show under another machine's pick: anything
  // else (a page remembered from project scope) gives way to the picked machine's.
  const showHostPage = editingOther && (!showingDevicePage || ownerForTab(activeTab) !== "device");
  const panelsHidden = isSearching || showHostPage;
  const shownSubpage = subpage && subpage.tab === activeTab && !isSearching ? subpage : null;

  const [panelSettled, markPanelInteracted] = usePanelSettled(
    `${isOpen}|${isSearching}|${showHostPage ? `host:${target?.hostId}` : activeTab}|${activeSubtabs[activeTab] ?? ""}`
  );

  // What a gated result depends on, held until its landing reports whether the setting
  // was actually on the page. Showing the note up front claimed the setting was hidden
  // even when its parent was already on.
  const pendingRequirementRef = useRef<{
    settingId: string;
    label: string;
    keepCase?: boolean;
  } | null>(null);

  // A page whose close-time save didn't go through keeps Settings open on its
  // draft and error, rather than closing as if it had saved: the user fixes it
  // or uses that page's Discard. The page shown wins over others that failed.
  const flushBeforeClose = async () => {
    // A cache or hide flush still running took its list of drafts when it
    // started, so one made since isn't in it, and it left the writes only a close
    // makes: let it finish, then flush again.
    while (flushInFlightRef.current) await flushInFlightRef.current;
    const failed = await flushDialog("close");
    const shown = failed.find((f) => f.tab === activeTabRef.current) ?? failed[0];
    if (shown) {
      revealFailedFlush(shown);
      return false;
    }
    // A host's unsaved environment edit holds the close the same way, on that host's page.
    const unsavedHost = hostEnvDrafts.firstUnsaved((hostId) =>
      machineOptions.some((option) => option.hostId === hostId)
    );
    if (unsavedHost) {
      setSearchQuery("");
      setHiddenSettingBanner(null);
      if (activeScope !== "global") {
        setActiveScope("global");
        setActiveTab(rememberedTab);
      }
      setTargetHostId(unsavedHost);
      setCloseHeldBy((held) => ({
        hostId: unsavedHost,
        count: held?.hostId === unsavedHost ? held.count + 1 : 1,
      }));
      return false;
    }
    return true;
  };

  // Everything that could cover the page goes: search, another machine's page,
  // the hidden-setting note. A page's tab is already mounted, since only a mounted
  // tab registers a flush, so the switch can't suspend and needs no transition.
  // The project form's failure can name a project page that unmounted when the
  // user left project scope, so it is marked visited to mount again; every tab
  // is preloaded at idle, so that doesn't suspend either.
  const revealFailedFlush = ({ tab, landOn }: FailedSettingsFlush) => {
    const scope = scopeForTab(tab);
    // Judged by the scope the page is in, not the one shown: a close from project
    // scope still lands behind the other machine's page once global comes back.
    if (target !== null && scope === "global") {
      if (ownerForTab(tab) === "device") setShowingDevicePage(true);
      else setTargetHostId(null);
    }
    setSearchQuery("");
    setHiddenSettingBanner(null);
    pendingRequirementRef.current = null;
    markTabVisited(tab);
    setActiveScope(scope);
    setActiveTab(tab);
    setScrollToSection(landOn);
  };

  // Handed to tab content via the registry's `needsOnClose` flag. That route
  // never passes through onBeforeClose, so it keeps its own flush, or a caller
  // would close without persisting. `afterClose` hears once the dialog has gone
  // and handed focus back, so what it opens can take focus; a held close runs
  // nothing and answers false (`SettingsTabClose`).
  const handleClose: SettingsTabClose = async (afterClose) => {
    if (!(await flushBeforeClose())) return false;
    afterCloseRef.current = afterClose ?? null;
    onClose();
    return true;
  };

  // A flow that started here and carries on in a dialog of its own (a worktree
  // placed once its host's setup finishes) closes Settings the way Close does,
  // and carries on once Settings has gone and handed focus back: an unsaved
  // setting holds the close, and a reopen keeps the flow waiting for the next.
  // One that asks while Settings is already animating out waits for that exit.
  const closeWaitersRef = useRef(new Set<(closed: boolean) => void>());
  const answerCloseRequest = useEffectEvent((request: SettingsCloseRequest) => {
    if (!isOpen && !exitingRef.current) return;
    request.claim();
    closeWaitersRef.current.add(request.settle);
    // Not handleClose: its follow-up slot belongs to the tab that closed with one.
    if (isOpen) {
      void flushBeforeClose().then((closing) => {
        if (closing) onClose();
      });
    }
  });
  useEffect(() => {
    const waiters = closeWaitersRef.current;
    const stop = onSettingsCloseRequest((request) => answerCloseRequest(request));
    return () => {
      stop();
      // Gone without finishing its exit (its error boundary, the view going): nothing is left to wait for.
      settleCloseWaiters(waiters);
    };
  }, []);

  // A plugin's setting lives in the plugin manager or Project settings → Plugins,
  // so it goes through the action `host.settings.open` uses instead of a tab here.
  const openPluginSetting = async (plugin: NonNullable<SettingsSearchEntry["plugin"]>) => {
    // The action may open the plugin manager over this dialog, which closes it
    // without passing through the dialog's own close flush.
    if (!(await flushBeforeClose())) return;
    const result = await actionService.dispatch(
      "plugin.openSettings",
      {
        pluginId: plugin.instanceId,
        ...(plugin.settingId !== undefined ? { key: plugin.settingId } : {}),
        ...(plugin.section !== undefined ? { section: plugin.section } : {}),
        ...(plugin.page !== undefined ? { page: plugin.page } : {}),
        ...(plugin.scope !== undefined ? { scope: plugin.scope } : {}),
      },
      { source: "user" }
    );
    if (!result.ok) {
      logError("Failed to open plugin setting from search", undefined, { error: result.error });
      return;
    }
    setSearchQuery("");
    setHiddenSettingBanner(null);
    pendingRequirementRef.current = null;
    searchInputRef.current?.blur();
  };

  const handleResultClick = (
    { tab, subtab, sectionId }: SettingsNavTarget,
    requiresEnabled?: { settingId: string; label: string; keepCase?: boolean },
    plugin?: SettingsSearchEntry["plugin"]
  ) => {
    if (plugin) {
      void openPluginSetting(plugin);
      return;
    }
    markTabVisited(tab);
    if (editingOther && ownerForTab(tab) === "device") setShowingDevicePage(true);
    setSearchQuery("");
    setHiddenSettingBanner(null);
    pendingRequirementRef.current = requiresEnabled ?? null;
    if (subtab !== undefined) {
      setActiveSubtabs((prev) => ({ ...prev, [tab]: subtab }));
    }
    searchInputRef.current?.blur();
    // Clearing search shows the panels again in this urgent commit, so a link still
    // waiting from an earlier result goes now, before a tab can act on it once more.
    setScrollTarget(null);
    // Defer scrollToSection together with the tab change. Setting it
    // urgently would let the previously-active tab's effect consume the
    // pending id (it sees isActive=true after the urgent commit but
    // before the transition makes the new tab active). The scope switch
    // must share the transition so the scope toggle and tab content
    // commit together — splitting them yields a torn render where the
    // toggle flips while the panel still shows the previous scope.
    const nextScope = scopeForTab(tab);
    startTransition(() => {
      if (nextScope !== activeScope) {
        setActiveScope(nextScope);
      }
      setActiveTab(tab);
      setScrollTarget(sectionId ? { sectionId, query: cleanSearchQuery } : null);
    });
  };

  const [activeResultIndex, setActiveResultIndex] = useSearchResultCursor(
    searchQuery,
    searchResults.length
  );

  const searchComboboxAria = settingsSearchComboboxAria(
    searchResults,
    activeResultIndex,
    isSearching
  );

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // SearchField clears a query on Escape; an empty field gives up focus.
    if (e.key === "Escape") {
      if (!searchQuery) searchInputRef.current?.blur();
      return;
    }
    if (!isSearching) return;
    const action = settingsSearchKeyAction(e, activeResultIndex, searchResults.length);
    if (!action) return;
    e.preventDefault();
    if (action.type === "move") {
      setActiveResultIndex(action.index);
      return;
    }
    const result = searchResults[action.index];
    if (result) {
      handleResultClick(
        { tab: result.tab, subtab: result.subtab, sectionId: result.anchor ?? result.id },
        result.requiresEnabled,
        result.plugin
      );
    }
  };

  const handleScrollToSectionHandled = (sectionId: string, landed: boolean) => {
    setScrollTarget((current) => (current?.sectionId === sectionId ? null : current));
    const requirement = pendingRequirementRef.current;
    pendingRequirementRef.current = null;
    if (requirement && !landed) setHiddenSettingBanner(requirement);
  };

  const handleNavSelect = (tab: SettingsTab) => {
    setFocusedNavTab(null);
    if (editingOther && ownerForTab(tab) === "device") setShowingDevicePage(true);
    const cannotSuspend = visitedTabs.has(tab) || isSettingsTabLoaded(tab);
    markTabVisited(tab);
    setSearchQuery("");
    setScrollToSection(null);
    setHiddenSettingBanner(null);
    // A visited tab only un-hides, and a first visit whose chunk has already
    // loaded (the dialog preloads every tab at idle) mounts without
    // suspending — so either switches in the click's own commit. A transition
    // there only painted the old tab for one more frame. A cold chunk keeps
    // the transition, which holds the current tab instead of flashing blank.
    if (cannotSuspend) setActiveTab(tab);
    else startTransition(() => setActiveTab(tab));
  };

  const handleHostPageSelect = () => {
    setFocusedNavTab(null);
    setShowingDevicePage(false);
    setSearchQuery("");
    setScrollToSection(null);
    setHiddenSettingBanner(null);
  };

  const handleMachineChange = (hostId: HostId | null) => {
    setTargetHostId(hostId);
    setSearchQuery("");
    setHiddenSettingBanner(null);
  };

  const handleScopeSwitch = (scope: SettingsScope) => {
    if (scope === activeScope) return;
    // The picker isn't shown in project scope, so a pick kept there would come back unseen.
    if (scope === "project") setTargetHostId(null);
    setSearchQuery("");
    setHiddenSettingBanner(null);
    const tab = scope === "project" ? rememberedProjectTab : rememberedTab;
    markTabVisited(tab);
    // Scope rides in the same transition as the tab, for the reason handleResultClick
    // already documents: split across an urgent and a transitional update, a cold lazy
    // tab commits the new scope's chrome while the pane still shows the old scope's
    // content — the header would name the project over Daintree's settings.
    startTransition(() => {
      setActiveScope(scope);
      setActiveTab(tab);
    });
  };

  const tablistRef = useRef<HTMLDivElement>(null);
  // Manual activation: the arrow keys move focus without selecting, so the one tab
  // stop has to follow focus rather than stay on the selected tab. Null means "the
  // selected tab", which is also where it returns once focus leaves the list.
  const [focusedNavTab, setFocusedNavTab] = useState<SettingsTab | typeof HOST_WORK_TAB | null>(
    null
  );

  // A deep link or search hit can land on a tab below the nav's fold — MCP, Plugins,
  // Run history — leaving the page with no visible "you are here". Keep the active
  // item on screen, moving the list only as far as it has to.
  useEffect(() => {
    if (!isOpen || isSearching) return;
    const item = tablistRef.current?.querySelector<HTMLElement>(
      `[role="tab"][data-tab="${activeTab}"]`
    );
    item?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, isSearching, activeTab, activeScope]);

  const handleTablistKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const container = tablistRef.current;
    if (!container) return;

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    const focusedIndex = tabs.indexOf(document.activeElement as HTMLElement);
    if (focusedIndex === -1) return;

    // Forward Tab leaves the list for the page it selects, as the tabs pattern expects:
    // in DOM order the header's close button sat between them, one extra stop on every
    // trip into the content. Close stays reachable — Shift+Tab from the page.
    if (e.key === "Tab" && !e.shiftKey && !isSearching) {
      const panel = document.getElementById(
        showHostPage ? HOST_WORK_PANEL_ID : `settings-panel-${activeTab}`
      );
      if (panel) {
        e.preventDefault();
        panel.focus({ preventScroll: true });
      }
      return;
    }

    let nextIndex: number | null = null;

    switch (e.key) {
      case "ArrowDown":
        nextIndex = (focusedIndex + 1) % tabs.length;
        break;
      case "ArrowUp":
        nextIndex = (focusedIndex - 1 + tabs.length) % tabs.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }

    e.preventDefault();
    // Manual activation: arrow keys move focus only. Native <button role="tab">
    // already fires onClick on Enter/Space, so the existing onSelect handler
    // covers activation without an explicit keydown branch here.
    const next = tabs[nextIndex]!;
    const nextTab = next.dataset.tab;
    setFocusedNavTab(
      nextTab === HOST_WORK_TAB ? HOST_WORK_TAB : nextTab && isSettingsTab(nextTab) ? nextTab : null
    );
    next.focus();
  };

  const handleTablistBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusedNavTab(null);
  };

  // What the header says the change lands on. Derived from the ACTIVE TAB's content
  // scope, not the nav scope: `integrations` is filed under the global nav but every
  // control in it writes against the current project, and a header that announced
  // "Daintree" over it would state the wrong scope outright. While search owns the
  // pane there is no active tab to speak for, so the nav scope is the honest answer.
  const headerScope: SettingsScope = isSearching ? activeScope : contentScopeForTab(activeTab);

  // With another machine picked, this machine's own pages are one group under its name.
  const navGroups = editingOther
    ? [
        {
          label: deviceOwnerLabel(),
          entries: getSettingsNavGroups(activeScope).flatMap((group) =>
            group.entries.filter((entry) => ownerForTab(entry.id as SettingsTab) === "device")
          ),
        },
      ]
    : getSettingsNavGroups(activeScope);
  const navActiveTab = showHostPage ? null : activeTab;

  const tabTitles: Record<SettingsTab, string> = {
    ...globalTabTitles,
    ...projectTabTitles,
  };

  const tabIcons: Record<SettingsTab, React.ReactNode> = {
    ...globalTabIcons,
    ...projectTabIcons,
  };

  return (
    <AppDialog
      isOpen={isOpen}
      onClose={handleDialogClose}
      onBeforeClose={flushBeforeClose}
      // The pick lasts as long as the dialog: the next open edits this window's own machine.
      onCloseComplete={() => {
        setTargetHostId(null);
        hostEnvDrafts.clear();
        setCloseHeldBy(null);
        const afterClose = afterCloseRef.current;
        afterCloseRef.current = null;
        afterClose?.(true);
        exitingRef.current = false;
        settleCloseWaiters(closeWaitersRef.current);
      }}
      size="4xl"
      // Search owns first focus (below), not the first tabbable — which was the scope
      // control, so every open painted a focus ring on "Global" and typing did nothing.
      initialFocus="none"
      maxHeight="h-[75vh]"
      className="settings-shell min-h-[min(500px,100dvh_-_2rem)] max-h-[800px]"
    >
      <div className="flex h-full overflow-hidden">
        <div
          className="settings-sidebar w-52 border-r border-divider p-3 flex flex-col shrink-0"
          // Escape clears an active search before it closes the dialog wherever focus sits
          // in the sidebar, not only inside the field — Tab to the nav and back out was
          // otherwise one keypress from losing the whole dialog.
          onKeyDown={(e) => {
            if (e.key !== "Escape" || !searchQuery || e.target === searchInputRef.current) return;
            e.stopPropagation();
            setSearchQuery("");
            searchInputRef.current?.focus();
          }}
        >
          <div className="mb-2">
            {hasProject ? (
              <SettingsScopeMenu
                scope={activeScope}
                projectLabel={projectLabel}
                onScopeChange={handleScopeSwitch}
              />
            ) : (
              <h2 className="flex items-center h-8 px-3 text-sm font-semibold text-text-primary">
                Settings
              </h2>
            )}
            {machineOptions.length > 1 && activeScope === "global" && (
              <SettingsMachinePicker
                options={machineOptions}
                value={target?.hostId ?? null}
                onChange={handleMachineChange}
              />
            )}
          </div>

          <SearchField
            size="compact"
            // `settings-search` maps the theme's own field fill and muted ink onto
            // the shared field, so a theme that tunes this one keeps its tuning.
            fieldClassName="settings-search mb-3"
            inputRef={searchInputRef}
            placeholder="Search…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            onClear={() => setSearchQuery("")}
            aria-label="Search settings"
            {...searchComboboxAria}
          />

          {isSearching && (
            <p aria-live="polite" className="sr-only">
              {searchResults.length === 0
                ? "No results found"
                : `${pluralize(searchResults.length, "result")} found`}
            </p>
          )}

          <ScrollShadow
            className="flex-1 min-h-0"
            scrollClassName="space-y-4"
            // The nav always overflows at ordinary window heights, and the full fade
            // washed a whole row out until it read as a disabled item.
            compact
            ref={tablistRef}
            role="tablist"
            aria-orientation="vertical"
            aria-label="Settings sections"
            onKeyDown={handleTablistKeyDown}
            onBlur={handleTablistBlur}
          >
            {editingOther && target && (
              <NavGroup label={<HostNameText name={target.name} />}>
                <HostWorkNavItem
                  hostName={target.name}
                  selected={showHostPage}
                  tabStop={
                    (focusedNavTab ?? (showHostPage ? HOST_WORK_TAB : null)) === HOST_WORK_TAB
                  }
                  isSearching={isSearching}
                  onSelect={handleHostPageSelect}
                />
              </NavGroup>
            )}
            {navGroups.map((group) => (
              // A lone group's label only repeats the heading above it ("Project
              // settings" over "Project"), so it is dropped rather than shown twice.
              <NavGroup
                key={group.label}
                label={group.label}
                hideLabel={!editingOther && navGroups.length === 1}
              >
                {group.entries.map((entry) => {
                  const tabId = entry.id as SettingsTab;
                  const isLazy = entry.importKind === "lazy";
                  return (
                    <NavItem
                      key={entry.id}
                      tab={tabId}
                      icon={entry.icon}
                      label={entry.label}
                      activeTab={navActiveTab}
                      tabStop={(focusedNavTab ?? navActiveTab) === tabId}
                      isSearching={isSearching}
                      matchCount={matchCounts[tabId]}
                      modified={modifiedTabs.has(tabId)}
                      hasError={tabsWithErrors.has(tabId)}
                      onSelect={handleNavSelect}
                      onPrefetchImport={isLazy ? entry.importer : undefined}
                      onPrefetchMount={
                        isLazy
                          ? () => {
                              if (isOpenRef.current) markTabVisited(tabId);
                            }
                          : undefined
                      }
                    />
                  );
                })}
              </NavGroup>
            ))}
          </ScrollShadow>

          <div className="pt-2 mt-2 border-t border-divider px-3">
            <span className="settings-meta font-mono">{appVersion}</span>
          </div>
        </div>

        <SettingsSubpageProvider value={setTabSubpage}>
          <div className="settings-shell flex-1 flex flex-col min-w-0">
            {/* 56px, so the page title and the X centre on the sidebar's first
                row (12px padding + a 32px row) rather than 6px above it. */}
            <AppDialog.Header className="py-3.5">
              <div className="@container/title flex min-w-0 flex-1 items-center">
                {shownSubpage && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="-ml-2 mr-1 shrink-0"
                        aria-label={`Back to ${shownSubpage.parentLabel}`}
                        onClick={(event) => shownSubpage.onBack(event.detail === 0)}
                        data-testid="settings-subpage-back"
                      >
                        <ChevronLeft aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      Back to {shownSubpage.parentLabel}
                    </TooltipContent>
                  </Tooltip>
                )}
                <AppDialog.Title
                  as="h3"
                  icon={
                    shownSubpage ? undefined : isSearching ? (
                      <Search className="w-5 h-5 text-text-secondary" />
                    ) : showHostPage ? (
                      <ServerCog className="w-5 h-5" />
                    ) : (
                      tabIcons[activeTab]
                    )
                  }
                >
                  {/* The title is what aria-labelledby points at, so the scope has to be part
                  of it — otherwise opening the modal announces "General, dialog" and never
                  says whose General. It stays screen-reader-only: a second visible heading
                  over every section reads as a double title, and the nav the user just
                  clicked through is the sighted answer to the same question. */}
                  <span className="sr-only">
                    {showHostPage && !isSearching && target
                      ? `Work settings on ${target.name}`
                      : scopeAnnouncement(headerScope, hasProject ? projectLabel : null)}
                  </span>
                  {isSearching ? (
                    "Search results"
                  ) : showHostPage && target ? (
                    // Machine first, the way the sidebar groups it; the sr-only sentence above
                    // is the name. Short of room, the page name goes before the machine's.
                    <span aria-hidden="true" className="flex min-w-0 items-center gap-2">
                      <HostNameText name={target.name} />
                      <span className="flex min-w-0 shrink-[4] items-center gap-2 @max-[24rem]/title:hidden">
                        <ChevronRight className="h-4 w-4 shrink-0 text-text-secondary" />
                        <span className="min-w-0 truncate font-normal text-text-secondary">
                          Work settings
                        </span>
                      </span>
                    </span>
                  ) : shownSubpage ? (
                    <>
                      <span className="font-normal text-text-secondary">
                        {tabTitles[activeTab]}
                      </span>
                      <ChevronRight
                        className="h-4 w-4 shrink-0 text-text-secondary"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 truncate">{shownSubpage.title}</span>
                    </>
                  ) : (
                    tabTitles[activeTab]
                  )}
                  {headerScope !== activeScope && (
                    // The one exception to "the nav names the scope": a tab filed under
                    // Global whose controls all write to the project. Hidden from the
                    // accessible name, which already says so through the sr-only clause.
                    <span aria-hidden="true" className="flex font-normal">
                      <ScopeChip
                        scope={headerScope}
                        projectLabel={hasProject ? projectLabel : null}
                      />
                    </span>
                  )}
                  {/* Search results have no single owner to name; the host page names its own. */}
                  {!isSearching && !showHostPage && (
                    <SettingsOwnerHeaderChip tab={activeTab} devicePagePicked={editingOther} />
                  )}
                </AppDialog.Title>
              </div>
              {showHostPage && !isSearching && (
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-4 mr-2 shrink-0"
                  onClick={(event) => {
                    // The button goes with the page, so focus lands on the picker that now
                    // names this machine — ringed only when the press came from the keyboard.
                    const viaKeyboard = event.detail === 0;
                    handleMachineChange(null);
                    requestAnimationFrame(() =>
                      document
                        .querySelector<HTMLElement>("[data-settings-machine-trigger]")
                        ?.focus({ preventScroll: true, focusVisible: viaKeyboard })
                    );
                  }}
                >
                  Back to {machineOptions[0]?.name}
                </Button>
              )}
              <AppDialog.CloseButton aria-label="Close settings" />
            </AppDialog.Header>

            {/* Project trouble rides above the scrollport, not inside it: an autosave
              failure raised while the user is deep in a long form would otherwise
              render off-screen, and a message that scrolls away is a message the
              user never sees. Naming the project keeps the failure attached to the
              thing it happened to. */}
            {activeScope === "project" && projectId && (
              <div className="px-6 pt-6 space-y-2 shrink-0 empty:hidden">
                {projectForm.projectError && (
                  <SettingsLoadErrorBanner
                    title={`Couldn't load settings for ${projectLabel}`}
                    message={projectForm.projectError}
                    onRetry={projectForm.refreshProjectSettings}
                  />
                )}
                {projectForm.projectAutoSaveError && (
                  <SettingsLoadErrorBanner
                    id={PROJECT_SAVE_ERROR_ID}
                    title={`Couldn't save settings for ${projectLabel}`}
                    message={projectForm.projectAutoSaveError}
                    announceKey={projectForm.projectAutoSaveFailures}
                    onRetry={() => void projectForm.saveNow()}
                    // A close stays open while the edit won't save, so there has to
                    // be a way to give the edit up and close.
                    onDiscard={projectForm.discardUnsavedChanges}
                  />
                )}
                {showProjectLoading && (
                  <p className="text-xs text-text-secondary" aria-live="polite">
                    Loading settings for {projectLabel}…
                  </p>
                )}
              </div>
            )}

            {/* Above the scrollport for the same reason: the page under it may be long,
              and whether the host can be changed at all is what every row depends on. */}
            {showHostPage && !isSearching && target?.hostId && target.connection && (
              <div className="px-6 pt-6 shrink-0 empty:hidden">
                <HostLinkStatus
                  key={target.hostId}
                  hostId={target.hostId}
                  hostName={target.name}
                  connection={target.connection}
                  hasReading={hostHasReading}
                  onOpenHost={() => {
                    const hostId = target.hostId;
                    if (!hostId) return;
                    requestHostSettings({ kind: "detail", hostId });
                    handleNavSelect("hosts");
                  }}
                />
              </div>
            )}

            <SettingsPageScroll className="flex-1" scrollClassName="py-6 dialog-body-inset">
              {isSearching && (
                <div role="region" aria-label="Search results">
                  <SearchResults
                    results={searchResults}
                    query={searchQuery}
                    cleanQuery={cleanSearchQuery}
                    onResultClick={handleResultClick}
                    activeIndex={activeResultIndex}
                    onResultHover={setActiveResultIndex}
                    activeScope={activeScope}
                    projectLabel={hasProject ? projectLabel : null}
                  />
                </div>
              )}
              {/* Hidden rather than unmounted while search owns the pane. Every nav item
                is a role="tab" whose aria-controls points at one of these panels, and a
                tab pointing at an id that is not in the document is a broken reference
                for assistive tech — the panels have to outlive the search overlay. */}
              {editingOther && target?.hostId && (
                <HostWorkPanel
                  isActive={showHostPage && !isSearching}
                  panelSettled={panelSettled}
                  onInteract={markPanelInteracted}
                >
                  <HostWorkSettingsPage
                    key={`${target.hostId}:${targetIdentity}`}
                    hostId={target.hostId}
                    hostName={target.name}
                    connected={target.connected}
                    shellVersion={appVersion || undefined}
                    onReadingChange={setHostHasReading}
                    closeHeld={closeHeldBy?.hostId === target.hostId ? closeHeldBy.count : 0}
                  />
                </HostWorkPanel>
              )}
              <div
                className={panelsHidden ? "hidden" : undefined}
                onPointerDownCapture={markPanelInteracted}
                onKeyDownCapture={markPanelInteracted}
              >
                <>
                  {hiddenSettingBanner && (
                    // An explanation, not a warning: nothing is wrong, the setting is
                    // simply behind a switch. So it takes the neutral info treatment the
                    // dependents' disabled reason uses, and the link does the work.
                    <div
                      className="settings-card mb-6 flex items-start gap-2 rounded-[var(--radius-lg)] border border-border-default py-2.5 pl-4 pr-2 text-sm text-text-secondary"
                      role="status"
                    >
                      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <p className="min-w-0 flex-1 py-px">
                        The setting you opened only appears when{" "}
                        <Button
                          variant="link"
                          onClick={() => {
                            const parent = SETTINGS_SEARCH_INDEX.find(
                              (e) => e.id === hiddenSettingBanner.settingId
                            );
                            if (parent) {
                              handleResultClick(
                                {
                                  tab: parent.tab,
                                  subtab: parent.subtab,
                                  sectionId: parent.id,
                                },
                                parent.requiresEnabled
                              );
                            }
                          }}
                        >
                          {midSentenceLabel(hiddenSettingBanner)}
                        </Button>{" "}
                        is on
                      </p>
                      <DismissButton
                        aria-label="Dismiss"
                        onClick={() => setHiddenSettingBanner(null)}
                      />
                    </div>
                  )}
                  {SETTINGS_REGISTRY.filter((e) => e.scope === "global").map((entry) => {
                    const tabId = entry.id as SettingsTab;
                    const isActive = activeTab === tabId;
                    return (
                      <div
                        key={entry.id}
                        role="tabpanel"
                        id={`settings-panel-${entry.id}`}
                        aria-labelledby={`settings-tab-${entry.id}`}
                        tabIndex={0}
                        className={isActive ? SETTINGS_PANEL_CLASS : "hidden"}
                        data-settings-settling={isActive && panelSettled ? undefined : ""}
                      >
                        {entry.importKind === "eager" ? (
                          // Only GeneralTab is eager — render with its specific props
                          <>
                            <GeneralTab
                              appVersion={appVersion}
                              buildArch={buildArch}
                              onNavigateToAgents={(agentId?: string) => {
                                markTabVisited("agents");
                                setHiddenSettingBanner(null);
                                if (agentId) {
                                  setActiveSubtabs((prev) => ({ ...prev, agents: agentId }));
                                }
                                startTransition(() => setActiveTab("agents"));
                              }}
                              activeSubtab={activeSubtabs["general"] ?? null}
                              onSubtabChange={(id) =>
                                setActiveSubtabs((prev) => ({ ...prev, general: id }))
                              }
                              onClose={handleClose}
                            />
                            <SettingsTabScrollEffect
                              isActive={isActive && !panelsHidden}
                              scrollToSectionId={scrollToSection}
                              onScrollToSectionHandled={handleScrollToSectionHandled}
                            />
                          </>
                        ) : visitedTabs.has(tabId) ? (
                          <Suspense fallback={null}>
                            <LazyTabContent
                              entry={entry as LazySettingsTabEntry}
                              activeSubtabs={activeSubtabs}
                              setActiveSubtabs={setActiveSubtabs}
                              // Only the tab that uses it gets it: `handleClose` is
                              // rebuilt with the project form, and handing it to
                              // every tab would defeat LazyTabContent's memo.
                              onClose={
                                (entry as LazySettingsTabEntry).needsOnClose
                                  ? handleClose
                                  : undefined
                              }
                              onSettingsChange={onSettingsChange}
                              isActive={isActive && !panelsHidden}
                              scrollToSectionId={scrollToSection}
                              scrollTarget={scrollTarget}
                              onScrollToSectionHandled={handleScrollToSectionHandled}
                            />
                          </Suspense>
                        ) : null}
                      </div>
                    );
                  })}

                  {/* Project settings panels */}
                  {activeScope === "project" && projectId && (
                    <>
                      {SETTINGS_REGISTRY.filter(
                        (e) => e.scope === "project" && isSettingsTabAvailable(e.id)
                      ).map((entry) => {
                        const tabId = entry.id as SettingsTab;
                        const isActive = activeTab === tabId;
                        return (
                          <div
                            key={entry.id}
                            role="tabpanel"
                            id={`settings-panel-${entry.id}`}
                            aria-labelledby={`settings-tab-${entry.id}`}
                            tabIndex={0}
                            className={isActive ? SETTINGS_PANEL_CLASS : "hidden"}
                            data-settings-settling={isActive && panelSettled ? undefined : ""}
                          >
                            {visitedTabs.has(tabId) && (
                              <Suspense fallback={null}>
                                <ProjectFormTabContent
                                  entry={entry as LazySettingsTabEntry}
                                  projectForm={projectForm}
                                  projectId={projectId}
                                  isOpen={isOpen}
                                  globalEnvVars={globalEnvVars}
                                  globalScrollbackLines={scrollbackLines}
                                  projectLabel={projectLabel}
                                  isActive={isActive && !panelsHidden}
                                  scrollToSectionId={scrollToSection}
                                  onScrollToSectionHandled={handleScrollToSectionHandled}
                                  onClose={handleClose}
                                />
                              </Suspense>
                            )}
                          </div>
                        );
                      })}
                    </>
                  )}
                </>
              </div>
            </SettingsPageScroll>
          </div>
        </SettingsSubpageProvider>
      </div>
    </AppDialog>
  );
}

// Memoized: the panel list is rebuilt whenever search starts or the settled
// state flips, and without this every visited tab re-rendered on the first
// keystroke of a search even though only the active one changes.
const LazyTabContent = memo(LazyTabContentImpl);

function LazyTabContentImpl({
  entry,
  activeSubtabs,
  setActiveSubtabs,
  onClose,
  onSettingsChange,
  isActive,
  scrollToSectionId,
  scrollTarget,
  onScrollToSectionHandled,
}: {
  entry: LazySettingsTabEntry;
  activeSubtabs: Partial<Record<SettingsTab, string>>;
  setActiveSubtabs: React.Dispatch<React.SetStateAction<Partial<Record<SettingsTab, string>>>>;
  onClose?: SettingsTabClose;
  onSettingsChange?: () => void;
  isActive: boolean;
  scrollToSectionId: string | null;
  scrollTarget: { sectionId: string; query?: string } | null;
  onScrollToSectionHandled: (id: string, landed: boolean) => void;
}) {
  const id = entry.id as SettingsTab;
  const activeSubtab = activeSubtabs[id] ?? null;
  const onSubtabChange = entry.needsSubtabs
    ? (next: string) => setActiveSubtabs((prev) => ({ ...prev, [id]: next }))
    : undefined;

  const props: Record<string, unknown> = {};
  if (entry.needsSubtabs) {
    props.activeSubtab = activeSubtab;
    props.onSubtabChange = onSubtabChange;
  }
  if (entry.needsOnClose) {
    props.onClose = onClose;
  }
  if (entry.needsOnSettingsChange) {
    props.onSettingsChange = onSettingsChange;
  }
  if (entry.needsIsActive) {
    props.isActive = isActive;
  }

  // Lands after the lazy chunk's Suspense boundary commits, once nothing in the
  // tab holds it for values still loading in. Replaces the rAF polling loop that
  // was racing the Suspense reveal (#6878).
  const LazyComp = entry.LazyComponent;
  return (
    <SettingsDeepLinkScope
      isActive={isActive}
      scrollToSectionId={scrollToSectionId}
      query={scrollTarget?.query ?? null}
      request={scrollTarget}
      onHandled={onScrollToSectionHandled}
      tab={id}
    >
      <LazyComp {...props} />
    </SettingsDeepLinkScope>
  );
}

function ProjectFormTabContent({
  entry,
  projectForm,
  projectId,
  isOpen,
  globalEnvVars,
  globalScrollbackLines,
  projectLabel,
  isActive,
  scrollToSectionId,
  onScrollToSectionHandled,
  onClose,
}: {
  entry: LazySettingsTabEntry;
  projectForm: ProjectSettingsFormContext;
  projectId: string;
  isOpen: boolean;
  globalEnvVars: Record<string, string>;
  globalScrollbackLines: number;
  projectLabel: string;
  isActive: boolean;
  scrollToSectionId: string | null;
  onScrollToSectionHandled: (id: string, landed: boolean) => void;
  /** Handed on only to a tab registered with `needsOnClose`. */
  onClose: SettingsTabClose;
}) {
  useSettingsScrollToSection(
    isActive,
    scrollToSectionId,
    onScrollToSectionHandled,
    entry.id as SettingsTab
  );

  const LazyComp = entry.LazyComponent;

  switch (entry.id) {
    case "project:general":
      return (
        <LazyComp
          currentProject={projectForm.currentProject}
          name={projectForm.projectName}
          onNameChange={projectForm.setProjectName}
          emoji={projectForm.projectEmoji}
          onEmojiChange={projectForm.setProjectEmoji}
          color={projectForm.projectColor}
          onColorChange={projectForm.setProjectColor}
          devServerCommand={projectForm.devServerCommand}
          onDevServerCommandChange={projectForm.setDevServerCommand}
          devServerLoadTimeout={projectForm.devServerLoadTimeout}
          onDevServerLoadTimeoutChange={projectForm.setDevServerLoadTimeout}
          turbopackEnabled={projectForm.turbopackEnabled}
          onTurbopackEnabledChange={projectForm.setTurbopackEnabled}
          daintreeMcpTier={projectForm.daintreeMcpTier}
          onDaintreeMcpTierChange={projectForm.setDaintreeMcpTier}
          daintreeMcpSkipConfirmations={projectForm.daintreeMcpSkipConfirmations}
          onDaintreeMcpSkipConfirmationsChange={projectForm.setDaintreeMcpSkipConfirmations}
          projectIconSvg={projectForm.projectIconSvg}
          onProjectIconSvgChange={projectForm.setProjectIconSvg}
          enableInRepoSettings={projectForm.enableInRepoSettings}
          disableInRepoSettings={projectForm.disableInRepoSettings}
          projectId={projectId}
          isOpen={isOpen}
        />
      );

    case "project:context":
      return (
        <LazyComp
          excludedPaths={projectForm.excludedPaths}
          onExcludedPathsChange={projectForm.setExcludedPaths}
          copyTreeSettings={projectForm.copyTreeSettings}
          onCopyTreeSettingsChange={projectForm.setCopyTreeSettings}
          worktrees={projectForm.worktrees}
          isOpen={isOpen}
          projectId={projectId}
        />
      );

    case "project:variables":
      return (
        <LazyComp
          environmentVariables={projectForm.environmentVariables}
          onEnvironmentVariablesChange={projectForm.setEnvironmentVariables}
          settings={projectForm.projectSettings}
          isOpen={isOpen}
          onFlush={projectForm.saveNow}
          projectSaveFailed={projectForm.projectAutoSaveError !== null}
          projectLabel={projectLabel}
          globalEnvironmentVariables={globalEnvVars}
        />
      );

    case "project:automation":
      return (
        <LazyComp
          currentProject={projectForm.currentProject}
          runCommands={projectForm.runCommands}
          onRunCommandsChange={projectForm.setRunCommands}
          branchPrefixMode={projectForm.branchPrefixMode}
          onBranchPrefixModeChange={projectForm.setBranchPrefixMode}
          branchPrefixCustom={projectForm.branchPrefixCustom}
          onBranchPrefixCustomChange={projectForm.setBranchPrefixCustom}
          worktreePathPattern={projectForm.worktreePathPattern}
          onWorktreePathPatternChange={projectForm.setWorktreePathPattern}
          terminalShell={projectForm.terminalShell}
          onTerminalShellChange={projectForm.setTerminalShell}
          onTerminalShellReset={() => projectForm.setTerminalShell(undefined)}
          terminalShellArgs={projectForm.terminalShellArgs}
          onTerminalShellArgsChange={projectForm.setTerminalShellArgs}
          onTerminalShellArgsReset={() => projectForm.setTerminalShellArgs(undefined)}
          terminalDefaultCwd={projectForm.terminalDefaultCwd}
          onTerminalDefaultCwdChange={projectForm.setTerminalDefaultCwd}
          onTerminalDefaultCwdReset={() => projectForm.setTerminalDefaultCwd(undefined)}
          terminalScrollback={projectForm.terminalScrollback}
          onTerminalScrollbackChange={projectForm.setTerminalScrollback}
          onTerminalScrollbackReset={() => projectForm.setTerminalScrollback(undefined)}
          effectiveScrollbackLines={globalScrollbackLines}
          resourceEnvironments={projectForm.resourceEnvironments}
          onResourceEnvironmentsChange={projectForm.setResourceEnvironments}
          activeResourceEnvironment={projectForm.activeResourceEnvironment}
          onActiveResourceEnvironmentChange={projectForm.setActiveResourceEnvironment}
          defaultWorktreeMode={projectForm.defaultWorktreeMode}
          onDefaultWorktreeModeChange={projectForm.setDefaultWorktreeMode}
          isOpen={isOpen}
        />
      );

    case "project:recipes":
      return (
        <LazyComp
          projectId={projectId}
          defaultWorktreeRecipeId={projectForm.defaultWorktreeRecipeId}
          onDefaultWorktreeRecipeIdChange={projectForm.setDefaultWorktreeRecipeId}
          worktreeMap={projectForm.worktreeMap}
          isOpen={isOpen}
        />
      );

    case "project:schedules":
      return (
        <LazyComp
          isOpen={isOpen}
          isActive={isActive}
          onClose={entry.needsOnClose ? onClose : undefined}
        />
      );

    case "project:notifications":
      return (
        <LazyComp
          overrides={projectForm.notificationOverrides}
          onChange={projectForm.setNotificationOverrides}
        />
      );

    case "project:code-forge":
      return (
        <LazyComp
          forgeRemote={projectForm.forgeRemote}
          onForgeRemoteChange={projectForm.setForgeRemote}
          forgeProviderOverride={projectForm.forgeProviderOverride}
          onForgeProviderOverrideChange={projectForm.setForgeProviderOverride}
          issueProviderOverride={projectForm.issueProviderOverride}
          onIssueProviderOverrideChange={projectForm.setIssueProviderOverride}
          projectPath={projectForm.currentProject?.path}
        />
      );

    // Reads the project-plugin store and the installed-plugin list directly —
    // none of its state lives in the shared project form, so it takes no props.
    case "project:plugins":
      return <LazyComp />;

    default:
      // A project-scope registry entry exists but ProjectFormTabContent has no
      // matching case. Surfaces silent-null bugs when entries are added without
      // a renderer mapping.
      logError(
        "ProjectFormTabContent: no renderer for project tab",
        new Error(`Unhandled project settings tab id: ${entry.id}`)
      );
      return null;
  }
}

// Scrolls to the section with the given DOM id, focuses the first input
// within it, and applies the highlight pulse. Returns whether the element
// was found. Stays a module-level helper so it can be unit-tested in
// isolation without React's effect machinery.
const landOn = landOnSettingsElement;

function sameText(a: string | null | undefined, b: string): boolean {
  return (a ?? "").trim().toLowerCase() === b.trim().toLowerCase();
}

/** The settings row labelled `title` inside `root`, if one renders there. */
function findRowByLabel(root: ParentNode, title: string): HTMLElement | null {
  for (const label of root.querySelectorAll<HTMLElement>("[data-settings-row-label]")) {
    if (sameText(label.textContent, title))
      return label.closest<HTMLElement>("[data-settings-row]");
  }
  return null;
}

/** The section headed `heading` inside `root`. Compares the title text, not a badge. */
function findSectionByTitle(root: ParentNode, heading: string): HTMLElement | null {
  for (const h of root.querySelectorAll<HTMLElement>("[data-settings-section-title]")) {
    if (sameText(h.firstChild?.textContent, heading)) {
      return h.closest<HTMLElement>(".settings-section");
    }
  }
  return null;
}

export function scrollAndHighlightSettingsSection(sectionId: string): boolean {
  const el = document.getElementById(sectionId);
  if (!el) return false;
  // A section id can name a whole section; the result the user picked names one row
  // in it, so land on that row when it is there.
  const entry = SEARCH_ENTRY_BY_ID.get(sectionId);
  landOn((entry && findRowByLabel(el, entry.title)) || el);
  return true;
}

/**
 * Lands on a search target whose id is not in the DOM — most project settings index a
 * virtual id — by the words the page renders: the row labelled with the result's title,
 * else the section it names. Returns whether anything was found.
 */
export function landOnSettingByText(sectionId: string, tab: SettingsTab): boolean {
  const entry = SEARCH_ENTRY_BY_ID.get(sectionId);
  const panel = document.getElementById(`settings-panel-${tab}`);
  if (!entry || entry.kind !== "section" || !panel) return false;
  // A gated setting's section renders while the setting itself is hidden, so landing
  // on the heading would report "found" for a row that is not there. Only its own
  // row counts.
  const target =
    findRowByLabel(panel, entry.title) ??
    (entry.requiresEnabled ? null : findSectionByTitle(panel, entry.section));
  if (!target) return false;
  landOn(target);
  return true;
}

/**
 * Whether the user has pointed or typed inside the visible settings panel since
 * `visit` last changed. Until then the panel renders with transitions off (see
 * `[data-settings-settling]` in settings.css): switching tabs or subtabs reveals
 * values still loading in and controls measured while hidden, and none of that
 * should play out as motion. Every change of `visit` — a tab, a subtab, search,
 * a reopen — starts settling again, including a return to a tab settled before.
 *
 * Events on a tab control don't count: a subtab click is navigation, and
 * unsettling the panel just before it swaps content would animate the swap.
 */
export function usePanelSettled(
  visit: string
): [boolean, (event: { target: EventTarget }) => void] {
  const [state, setState] = useState({ visit, settled: false });
  // Reset during render, not in an effect: an effect would leave one painted frame in
  // which a revisited panel still counts as settled.
  if (state.visit !== visit) setState({ visit, settled: false });
  const markInteracted = (event: { target: EventTarget }) => {
    if (state.visit === visit && state.settled) return;
    if (event.target instanceof Element && event.target.closest('[role="tab"]')) return;
    setState({ visit, settled: true });
  };
  return [state.visit === visit && state.settled, markInteracted];
}

// Two-tier hover/focus prefetch for lazy settings tabs.
//
// - `onPrefetchImport` fires synchronously on enter — call the chunk's
//   `import()` thunk. Idempotent: the browser module map dedupes repeat calls.
// - `onPrefetchMount` fires after `delayMs` of sustained hover/focus — used
//   to flip the tab into `visitedTabs` so its hidden panel mounts and the
//   panel's `useEffect` IPC reads run before the user clicks.
//
// The delay timer is cancelled on leave/blur and on unmount to keep a
// mouse-sweep across nav items from mounting every tab at once.
export function useHoverIntentPrefetch({
  onPrefetchImport,
  onPrefetchMount,
  delayMs = SETTINGS_TAB_HOVER_INTENT_MS,
}: {
  onPrefetchImport?: () => void;
  onPrefetchMount?: () => void;
  delayMs?: number;
}): { onEnter: () => void; onLeave: () => void } {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    []
  );

  const onEnter = () => {
    onPrefetchImport?.();
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (onPrefetchMount) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        onPrefetchMount();
      }, delayMs);
    }
  };

  const onLeave = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  return { onEnter, onLeave };
}

// Fires the scroll/highlight when its host subtree commits (via
// useLayoutEffect — runs after DOM mutation, before paint). The active-tab
// guard keeps inactive panels from racing each other when state cycles.
// `onHandled` is called unconditionally so the parent can clear pending
// state even when the section id doesn't resolve to a real DOM element
// (e.g. project tab search entries with non-DOM ids).
// A target with no DOM section — a page result, or a project entry with a virtual id —
// lands on the page's own nav tab, so the keyboard user arrives somewhere that names
// the page and one Tab away from its content, instead of on a blurred search box.
//
// `onHandled` learns whether the setting itself was found. A section result that is
// not on the page is one hidden behind a switch, which is what the dialog's
// "only appears when" note exists to explain — and only then.
//
// `holds` defers the landing while the tab's content is still loading in: its values
// decide which rows render, and a miss on the first commit would report a setting the
// user has switched on as hidden. The effect reads the live hold, not the subscribed
// snapshot, because a child takes its hold in a layout effect of this same commit.
export function useSettingsScrollToSection(
  isActive: boolean,
  scrollToSectionId: string | null,
  onHandled: (id: string, landed: boolean) => void,
  tab?: SettingsTab,
  holds?: SettingsDeepLinkHolds
): void {
  const held = useSyncExternalStore(
    holds?.subscribe ?? subscribeToNoHolds,
    holds?.isHeld ?? isNeverHeld
  );
  // The link this instance has already landed. A release re-runs the effect on the
  // snapshot's way up as well as down, and the commit that releases can already land,
  // so without it one link could land twice before the dialog clears it.
  const handledRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!scrollToSectionId) {
      handledRef.current = null;
      return;
    }
    if (!isActive || holds?.isHeld() || handledRef.current === scrollToSectionId) return;
    handledRef.current = scrollToSectionId;
    const landed =
      scrollAndHighlightSettingsSection(scrollToSectionId) ||
      (tab !== undefined && landOnSettingByText(scrollToSectionId, tab));
    if (!landed && tab) {
      document.getElementById(`settings-tab-${tab}`)?.focus({ preventScroll: true });
    }
    onHandled(scrollToSectionId, landed);
  }, [isActive, scrollToSectionId, onHandled, tab, holds, held]);
}

const subscribeToNoHolds = () => () => {};
const isNeverHeld = () => false;

/**
 * A lazy tab's deep-link host: the holds its content takes while loading in, the
 * link it may act on while showing, and the landing, which runs in this component's
 * own layout effect and so after every hold its children take in the same commit.
 */
export function SettingsDeepLinkScope({
  isActive,
  scrollToSectionId,
  query,
  request,
  onHandled,
  tab,
  children,
}: {
  isActive: boolean;
  scrollToSectionId: string | null;
  query: string | null;
  /** The link's identity, so a tab can tell a new link to the same section from the last. */
  request: object | null;
  onHandled: (id: string, landed: boolean) => void;
  tab: SettingsTab;
  children: React.ReactNode;
}) {
  const [holds] = useState(createSettingsDeepLinkHolds);
  useSettingsScrollToSection(isActive, scrollToSectionId, onHandled, tab, holds);
  const deepLink: SettingsDeepLink = {
    sectionId: isActive ? scrollToSectionId : null,
    query: isActive ? query : null,
    request: isActive ? request : null,
    holds,
  };
  return <SettingsDeepLinkProvider value={deepLink}>{children}</SettingsDeepLinkProvider>;
}

function SettingsTabScrollEffect({
  isActive,
  scrollToSectionId,
  onScrollToSectionHandled,
}: {
  isActive: boolean;
  scrollToSectionId: string | null;
  onScrollToSectionHandled: (id: string, landed: boolean) => void;
}) {
  useSettingsScrollToSection(isActive, scrollToSectionId, onScrollToSectionHandled, "general");
  return null;
}

export function NavGroup({
  label,
  hideLabel,
  children,
}: {
  label: React.ReactNode;
  hideLabel?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div role="none">
      {!hideLabel && (
        <span
          // Sentence case like every other label in the dialog — the group names are
          // already written that way, and forcing them to capitals made the sidebar the
          // one place that shouted.
          className="text-xs font-medium text-text-secondary px-3 mb-1 block select-none"
          aria-hidden="true"
        >
          {label}
        </span>
      )}
      <div role="none" className="space-y-0.5">
        {children}
      </div>
    </div>
  );
}

/**
 * The sidebar heading, doubling as the scope switcher: one line that says whose settings
 * these are, and a menu button to change it. A menu, not the segmented tabs it replaced:
 * the two scopes rebuild the whole nav, so they are two views of the dialog rather than
 * two values of a field, and the heading was otherwise a bare "Settings" that needed a
 * second row to finish the sentence.
 *
 * The trigger's accessible name is its visible text ("Global settings"), not a generic
 * "Settings scope" label, so speech input can say what the user sees.
 */
export function SettingsScopeMenu({
  scope,
  projectLabel,
  onScopeChange,
}: {
  scope: SettingsScope;
  projectLabel: string;
  onScopeChange: (scope: SettingsScope) => void;
}) {
  return (
    <h2 className="text-sm font-semibold text-text-primary">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-haspopup="menu"
            data-settings-scope-trigger=""
            className={cn(
              "settings-scope-trigger group flex items-center gap-1 h-8 max-w-full px-3 rounded-[var(--radius-md)]",
              "transition-[background-color] duration-150 ease-out",
              "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2"
            )}
          >
            <span className="truncate">{SCOPE_TITLES[scope]}</span>
            <ChevronDown
              data-animated-chevron
              className="w-3.5 h-3.5 shrink-0 text-text-secondary transition-transform duration-150 ease-out group-data-[state=open]:rotate-180"
              aria-hidden="true"
            />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56 font-normal">
          <DropdownMenuRadioGroup
            value={scope}
            onValueChange={(value) => {
              if (value === "global" || value === "project") onScopeChange(value);
            }}
          >
            <DropdownMenuRadioItem value="global">
              <span className="flex flex-col min-w-0">
                <span>{SCOPE_TITLES.global}</span>
                <span className="text-2xs text-text-secondary">All projects</span>
              </span>
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="project">
              <span className="flex flex-col min-w-0">
                <span>{SCOPE_TITLES.project}</span>
                <span className="text-2xs text-text-secondary truncate">{projectLabel}</span>
              </span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </h2>
  );
}

interface NavItemProps {
  tab: SettingsTab;
  icon: React.ReactNode;
  label: string;
  /** Null while a page outside the tab list (another machine's work settings) is shown. */
  activeTab: SettingsTab | null;
  /** Holds the list's one tab stop. Defaults to the selected tab. */
  tabStop?: boolean;
  isSearching: boolean;
  matchCount?: number;
  modified?: boolean;
  hasError?: boolean;
  onSelect: (tab: SettingsTab) => void;
  // Fires synchronously on pointer-enter / focus. Use to start downloading
  // the tab's lazy chunk (import() is idempotent, no debounce needed).
  onPrefetchImport?: () => void;
  // Fires after SETTINGS_TAB_HOVER_INTENT_MS of sustained hover or focus.
  // Use to speculatively mount the hidden tab panel so its IPC reads fire
  // before the user clicks. Cancelled on leave/blur.
  onPrefetchMount?: () => void;
}

export function NavItem({
  tab,
  icon,
  label,
  activeTab,
  tabStop,
  isSearching,
  matchCount,
  modified,
  hasError,
  onSelect,
  onPrefetchImport,
  onPrefetchMount,
}: NavItemProps) {
  const active = activeTab === tab && !isSearching;
  const selected = activeTab === tab;
  const { onEnter, onLeave } = useHoverIntentPrefetch({
    onPrefetchImport,
    onPrefetchMount,
  });
  return (
    <button
      role="tab"
      id={`settings-tab-${tab}`}
      aria-selected={selected}
      aria-controls={`settings-panel-${tab}`}
      tabIndex={(tabStop ?? selected) ? 0 : -1}
      data-tab={tab}
      onClick={() => onSelect(tab)}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onFocus={onEnter}
      onBlur={onLeave}
      className={cn(
        // scroll-my clears the list's 16px scroll fade, so keeping the active item in
        // view never parks it under the fade where it reads as dimmed.
        "relative text-left px-3 h-7 rounded-[var(--radius-md)] text-sm transition-[background-color,color] duration-150 ease-out flex items-center gap-2 w-full scroll-my-6",
        // Inset, like the subtab bar: the item spans the scrollport, so a positive
        // offset had both vertical sides of the ring clipped away.
        "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2",
        "settings-nav-item",
        active ? "text-text-primary" : "text-text-secondary hover:text-text-primary"
      )}
      data-active={active ? "true" : undefined}
    >
      <span className="relative">
        {icon}
        {/* "Changed" and "broken" used to be the same dot in two hues, which is no
            distinction at all under achromatopsia or forced colors. The shapes differ
            now — a filled dot for modified, a triangle for a validation error — so the
            two survive colour being removed. */}
        {(hasError || modified) && (
          <span
            className="absolute -top-1.5 -right-1.5 flex items-center justify-center"
            role="img"
            aria-label={hasError ? "Contains validation errors" : "Modified from default"}
          >
            {hasError ? (
              <TriangleAlert
                className="w-2.5 h-2.5 text-status-warning forced-colors:text-[CanvasText]"
                strokeWidth={3}
                aria-hidden="true"
              />
            ) : (
              <span className="w-1.5 h-1.5 rounded-full bg-state-modified forced-colors:bg-[CanvasText]" />
            )}
          </span>
        )}
      </span>
      <span className="flex-1 truncate">{label}</span>
      {matchCount ? <MatchBadge count={matchCount} /> : null}
    </button>
  );
}

const HOST_WORK_TAB = "host-work";
const HOST_WORK_PANEL_ID = "settings-panel-host-work";

function HostWorkPanel({
  isActive,
  panelSettled,
  onInteract,
  children,
}: {
  isActive: boolean;
  panelSettled: boolean;
  onInteract: (event: { target: EventTarget }) => void;
  children: React.ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={HOST_WORK_PANEL_ID}
      aria-labelledby="settings-tab-host-work"
      tabIndex={0}
      className={isActive ? SETTINGS_PANEL_CLASS : "hidden"}
      data-settings-settling={isActive && panelSettled ? undefined : ""}
      onPointerDownCapture={onInteract}
      onKeyDownCapture={onInteract}
    >
      {children}
    </div>
  );
}

/**
 * The picked machine's work settings, one page outside the tab registry: it
 * is no tab of this machine's, so it is never a deep-link or search target.
 */
function HostWorkNavItem({
  hostName,
  selected,
  tabStop,
  isSearching,
  onSelect,
}: {
  /** Named in the tab itself: the group label above it is hidden from assistive tech. */
  hostName: string;
  selected: boolean;
  tabStop: boolean;
  isSearching: boolean;
  onSelect: () => void;
}) {
  const active = selected && !isSearching;
  return (
    <button
      role="tab"
      id="settings-tab-host-work"
      data-tab={HOST_WORK_TAB}
      aria-selected={selected}
      aria-controls={HOST_WORK_PANEL_ID}
      aria-label={`Work settings on ${hostName}`}
      tabIndex={tabStop ? 0 : -1}
      onClick={onSelect}
      className={cn(
        "relative text-left px-3 h-7 rounded-[var(--radius-md)] text-sm transition-[background-color,color] duration-150 ease-out flex items-center gap-2 w-full scroll-my-6",
        "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2",
        "settings-nav-item",
        active ? "text-text-primary" : "text-text-secondary hover:text-text-primary"
      )}
      data-active={active ? "true" : undefined}
    >
      <ServerCog className="w-4 h-4" aria-hidden="true" />
      <span className="flex-1 truncate">Work settings</span>
    </button>
  );
}

function MatchBadge({ count }: { count: number }) {
  return (
    <>
      <span aria-hidden="true" className={cn(COUNT_BADGE_CLASS, "ml-auto")}>
        {count}
      </span>
      <span className="sr-only">
        , {count} matching {count === 1 ? "setting" : "settings"}
      </span>
    </>
  );
}

/**
 * The clause the dialog's accessible name opens with, so a screen reader hears whose
 * General it just landed on rather than a bare "General, dialog". Nothing renders it
 * visibly — the sighted answer is the nav the user clicked through.
 *
 * The scope branches before the entity does, and the two are separate questions.
 * `integrations` is filed under the global nav but every control in it writes against
 * the current project, so a project-scoped pane is reachable with no project open;
 * folding that case into the global branch would announce "Global settings for
 * Daintree" over it outright. With no project there is simply no entity to name, which
 * is what the shorter project clause says.
 *
 * @param project the project's label, or null when no project is open.
 */
export function scopeAnnouncement(scope: SettingsScope, project: string | null): string {
  if (scope !== "project") return "Global settings for Daintree, ";
  return project === null ? "Project settings, " : `Project settings for ${project}, `;
}

/**
 * The scope marker on a search result. Unlike the header there is no scope control
 * beside it, so this one spells the scope out — and names the project, because a
 * result that says only "Project" does not tell you which one you are about to edit.
 */
export function ScopeChip({
  scope,
  projectLabel,
  crossScope,
}: {
  scope: SettingsScope;
  projectLabel: string | null;
  /** The result lives in the scope the user is NOT currently in. */
  crossScope?: boolean;
}) {
  const isProject = scope === "project" && projectLabel !== null;
  const scopeWord = scope === "project" ? "Project" : "Global";
  const entity = isProject ? projectLabel : null;
  const disclosure = crossScope
    ? `Switches to ${scopeWord.toLowerCase()} settings${entity ? ` for ${entity}` : ""}`
    : null;
  const chip = (
    <span
      className={cn(
        "inline-flex items-center gap-1 max-w-[14rem] min-w-0 shrink-0",
        "text-3xs font-medium leading-none px-1.5 py-0.5 rounded-full",
        // Neutral by construction: this sits next to N other results and the dialog's
        // one accent is already spent on the nav's active marker.
        crossScope ? "bg-tint/20 text-text-primary" : "bg-tint/10 text-text-secondary"
      )}
    >
      {crossScope && (
        <>
          <ArrowLeftRight className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
          <span className="sr-only">Switches to </span>
        </>
      )}
      <span className="shrink-0">{scopeWord}</span>
      {entity && (
        <>
          <FactSeparator />
          <span className="truncate">{entity}</span>
        </>
      )}
    </span>
  );
  if (disclosure === null) return chip;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{chip}</TooltipTrigger>
      <TooltipContent side="top">{disclosure}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Whose settings the page edits ("Settings on studio-01", "This Mac"). Nothing in a local
 * window with no hosts in use and Host mode off, which has one machine and nothing to tell
 * apart, nor on a mixed page, whose sections each name their own owner.
 * Neutral like the scope chip: it answers a question, it doesn't ask for attention.
 * Part of the title's accessible name, after a pause.
 */
export function SettingsOwnerHeaderChip({
  tab,
  devicePagePicked = false,
}: {
  tab: SettingsTab;
  /**
   * One of this machine's own pages while another machine is picked (#14706),
   * which says so even locally. The picked machine's page names it in its title.
   */
  devicePagePicked?: boolean;
}) {
  const ownerContext = useOwnerContext();
  const label = devicePagePicked
    ? deviceOwnerLabel()
    : settingsOwnerHeaderLabel(ownerForTab(tab), ownerContext);
  if (label === null) return null;
  return (
    <span className="flex font-normal" data-settings-owner-chip="">
      <span className="sr-only">, </span>
      <span
        className={cn(
          "inline-flex items-center max-w-[14rem] min-w-0 shrink-0",
          "text-3xs font-medium leading-none px-1.5 py-0.5 rounded-full",
          "bg-tint/10 text-text-secondary"
        )}
      >
        <span className="truncate">{label}</span>
      </span>
    </span>
  );
}

/**
 * Where a result lives, in the words the sidebar and the page use: page, then subtab,
 * then section. A page result is the page itself, so it says so instead of repeating
 * its own title, and a section named the same as the result's title (or its subtab)
 * is dropped rather than printed twice.
 */
export function resultBreadcrumb(result: {
  kind: "tab-nav" | "section";
  tabLabel: string;
  subtabLabel?: string;
  section: string;
  title: string;
}): string[] {
  // A subtab shown as a page of its own (a forge provider's tab) is filed under its page.
  if (result.kind === "tab-nav") return result.subtabLabel ? [result.tabLabel] : ["Page"];
  const crumbs = [result.tabLabel];
  const seen = new Set([result.tabLabel.toLowerCase(), result.title.toLowerCase()]);
  for (const part of [result.subtabLabel, result.section]) {
    if (!part || seen.has(part.toLowerCase())) continue;
    seen.add(part.toLowerCase());
    crumbs.push(part);
  }
  return crumbs;
}

/** The listbox half of the search combobox; `aria-controls` points here. */
export const SEARCH_RESULTS_LISTBOX_ID = "settings-search-results";

/**
 * Stable DOM id for a result row, shared by the row and by the search input's
 * `aria-activedescendant` — the accessible counterpart of the visual highlight.
 */
export function searchResultOptionId(resultId: string | undefined): string | undefined {
  return resultId === undefined ? undefined : `settings-search-result-${resultId}`;
}

/**
 * The combobox half of the APG pattern, spread onto the search input.
 *
 * The listbox only exists while results are on screen — `SearchResults` swaps
 * in an EmptyState at zero — so expanded/controls/activedescendant are gated on
 * that same condition rather than on the query alone, and the input never
 * points at an id that isn't in the document.
 */
export function settingsSearchComboboxAria(
  results: readonly { id: string }[],
  activeIndex: number,
  isSearching: boolean
) {
  const isOpen = isSearching && results.length > 0;
  return {
    role: "combobox" as const,
    "aria-autocomplete": "list" as const,
    "aria-expanded": isOpen,
    "aria-controls": isOpen ? SEARCH_RESULTS_LISTBOX_ID : undefined,
    "aria-activedescendant":
      isOpen && activeIndex >= 0 ? searchResultOptionId(results[activeIndex]?.id) : undefined,
  };
}

/**
 * The active result. Every new query starts on its first result, so the row
 * the Enter hint promises to open is the one that is lit — read in the
 * keystroke's own render, then made durable by the effect so going back to an
 * earlier query cannot resurrect the row it had. An index past the end (a live
 * `@modified` list that shrank) also falls back to the first result.
 */
export function useSearchResultCursor(query: string, count: number) {
  const [cursor, setCursor] = useState({ query, index: 0 });
  const index = cursor.query === query && cursor.index < count ? cursor.index : 0;
  const setIndex = (next: number) => setCursor({ query, index: next });

  useEffect(() => {
    setCursor((prev) => (prev.query === query ? prev : { query, index: 0 }));
  }, [query]);

  return [index, setIndex] as const;
}

/**
 * What a key in the search field does to the results list. Up/Down wrap, Enter
 * opens the active row; everything else — Home/End included — belongs to the
 * field's caret, as the APG combobox leaves it.
 */
export function settingsSearchKeyAction(
  e: Pick<React.KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey"> & {
    nativeEvent: { isComposing: boolean; keyCode: number };
  },
  activeIndex: number,
  count: number
): { type: "move" | "open"; index: number } | null {
  // Mid-composition, Enter commits the IME candidate — and a row is always lit,
  // so letting it through would open a result instead. Chromium can emit 229
  // before `isComposing` flips. Modified chords belong to whatever bound them.
  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return null;
  if (e.metaKey || e.ctrlKey || e.altKey || count === 0) return null;
  const { key } = e;
  if (key === "ArrowDown") {
    return { type: "move", index: activeIndex < count - 1 ? activeIndex + 1 : 0 };
  }
  if (key === "ArrowUp") {
    return { type: "move", index: activeIndex > 0 ? activeIndex - 1 : count - 1 };
  }
  if (key === "Enter" && activeIndex >= 0 && activeIndex < count) {
    return { type: "open", index: activeIndex };
  }
  return null;
}

interface SearchResultsProps {
  results: ReturnType<typeof filterSettings>;
  query: string;
  cleanQuery: string;
  onResultClick: (
    target: SettingsNavTarget,
    requiresEnabled?: { settingId: string; label: string; keepCase?: boolean },
    plugin?: SettingsSearchEntry["plugin"]
  ) => void;
  activeIndex?: number;
  /** Moves the active result to the row under the pointer — one cursor for pointer and keys. */
  onResultHover?: (index: number) => void;
  activeScope: SettingsScope;
  /** null when no project is open. */
  projectLabel: string | null;
}

function ownerLabelOf(
  settings: SettingsSearchEntry["settings"],
  context: OwnerContext
): string | undefined {
  return settings ? settingsOwnerMarker(settings, context) : undefined;
}

export function SearchResults({
  results,
  query,
  cleanQuery,
  onResultClick,
  activeIndex = -1,
  onResultHover,
  activeScope,
  projectLabel,
}: SearchResultsProps) {
  const activeRef = useRef<HTMLButtonElement>(null);
  const renderLimit = useProgressiveRenderLimit(results.length, query, activeIndex);
  const ownerContext = useOwnerContext();

  useEffect(() => {
    // A result under the pointer was just claimed by it; revealing it would
    // scroll a half-visible row out from under the pointer.
    if (isPointerClaimed(activeRef.current)) return;
    activeRef.current?.scrollIntoView({ block: "nearest" });
    // A new query re-lights row 0 without moving the index, and the pane may
    // still be scrolled from the page or the previous results.
  }, [activeIndex, query]);

  if (results.length === 0) {
    return cleanQuery ? (
      <EmptyState
        variant="filtered-empty"
        scale="canvas"
        title={`No results for "${query}"`}
        description="Try different keywords or check spelling"
      />
    ) : (
      <EmptyState
        variant="zero-data"
        scale="canvas"
        title="No tracked changes"
        description={`${modifiedCoverageNote()}. Other changes are marked on their own rows.`}
      />
    );
  }

  // One scope exists without a project, so a chip on every row would say nothing.
  const showScope = projectLabel !== null;
  const filteringModified = parseQuery(query).filterModified;

  return (
    <div>
      <div className={cn("flex items-center justify-between", filteringModified ? "mb-1" : "mb-3")}>
        <p className="text-xs text-text-secondary">
          <span className="tabular-nums">{results.length.toLocaleString()}</span>{" "}
          {pluralNoun(results.length, "result")}
        </p>
        {/* Real instructions, not a placeholder — they take the secondary ramp. */}
        <p className="shrink-0 whitespace-nowrap text-3xs text-text-secondary">
          {/* Up or Down — two keys, not a chord — so two chords side by side. */}
          <span className="inline-flex items-center gap-0.5 align-middle">
            <KbdChord shortcut="Up" density="compact" />
            <KbdChord shortcut="Down" density="compact" />
          </span>{" "}
          navigate <KbdChord shortcut="Enter" density="compact" className="align-middle" /> open
        </p>
      </div>
      {filteringModified && (
        // Its own line: beside the count it wrapped and crushed the key hints.
        <p className="mb-3 text-xs text-text-secondary">{modifiedCoverageNote()}</p>
      )}
      <div
        id={SEARCH_RESULTS_LISTBOX_ID}
        role="listbox"
        aria-label="Search results"
        className="space-y-1"
      >
        {results.slice(0, renderLimit).map((result, index) => {
          const crumbs = resultBreadcrumb(result);
          return (
            <button
              key={result.id}
              id={searchResultOptionId(result.id)}
              // The button IS the option — a role="option" wrapper around a button
              // would nest interactive roles. Overriding the implicit button role
              // keeps the click while giving the listbox the child it requires and
              // the input something to point at.
              //
              // Out of the Tab sequence: focus is virtual and owned by the input.
              // Left tabbable, a Tab into a row moved DOM focus without moving the
              // highlight, and the arrow keys — handled on the input — went dead.
              role="option"
              tabIndex={-1}
              aria-selected={index === activeIndex}
              ref={index === activeIndex ? activeRef : undefined}
              onPointerMove={
                onResultHover && index !== activeIndex ? () => onResultHover(index) : undefined
              }
              onClick={() =>
                onResultClick(
                  { tab: result.tab, subtab: result.subtab, sectionId: result.anchor ?? result.id },
                  result.requiresEnabled,
                  result.plugin
                )
              }
              className={cn(
                // The app's one "Enter acts on this row" treatment, moved by the
                // pointer as well as the arrow keys so only one row is ever lit.
                PALETTE_ROW_CLASS,
                "w-full text-left p-3 rounded-[var(--radius-md)]",
                "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2"
              )}
            >
              <div className="flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1 min-w-0">
                    {showScope && (
                      <ScopeChip
                        // What the setting writes to, which is not always the nav list
                        // it is filed under (`integrations`). Only a row whose nav and
                        // effect agree can promise that opening it switches scope.
                        scope={result.effectScope ?? result.scope}
                        projectLabel={projectLabel}
                        crossScope={
                          // A plugin result opens its own surface, not the other scope's pages.
                          !result.plugin &&
                          result.scope !== activeScope &&
                          (result.effectScope ?? result.scope) === result.scope
                        }
                      />
                    )}
                    <span className="flex min-w-0 items-center gap-1 text-3xs text-text-secondary">
                      {crumbs.map((crumb, i) => (
                        <span key={i} className="flex min-w-0 items-center gap-1">
                          {i > 0 && (
                            <ChevronRight
                              className="h-2.5 w-2.5 shrink-0 text-text-secondary"
                              aria-hidden="true"
                            />
                          )}
                          <span className={cn("truncate", i === 0 && "font-medium")}>{crumb}</span>
                        </span>
                      ))}
                    </span>
                    {ownerLabelOf(result.settings, ownerContext) && (
                      <Badge size="xs" data-settings-owner-tag="">
                        {ownerLabelOf(result.settings, ownerContext)}
                      </Badge>
                    )}
                    {result.requiresEnabled && (
                      // Where the row lives, not a verdict on it: true whether or not the
                      // parent is on right now, and plain text so it cannot be read as a
                      // second scope chip.
                      <span className="ml-auto shrink-0 text-3xs text-text-secondary">
                        Only when {midSentenceLabel(result.requiresEnabled)} is on
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-medium text-text-primary">
                    <HighlightText text={result.title} query={query} />
                  </div>
                  <div className="text-xs text-text-secondary mt-0.5 leading-relaxed">
                    <HighlightText text={result.description} query={query} />
                  </div>
                </div>
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    "w-4 h-4 shrink-0 transition-[color,translate] duration-150",
                    index === activeIndex
                      ? "text-text-secondary translate-x-0.5"
                      : "text-text-secondary"
                  )}
                />
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The page column: inset content, so a status banner in it is a box, not a band.
 * It reports its scroll edges to the dialog like `AppDialog.Body`, so the
 * header's rule shows only once a page runs under it; at rest the page and its
 * header are one surface, as in every other dialog.
 */
function SettingsPageScroll(props: ComponentProps<typeof ScrollShadow>) {
  const reportEdges = useBodyEdgesReport();
  return (
    <InsetSurface>
      {/* The fade stays: the header rule answers the top edge, but Settings
          has no footer whose rule could answer the bottom one. */}
      <ScrollShadow {...props} onEdgesChange={reportEdges} />
    </InsetSurface>
  );
}
