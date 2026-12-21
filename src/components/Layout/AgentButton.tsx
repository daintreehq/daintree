import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import { KbdChord } from "@/components/ui/Kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { getBrandColorHex } from "@/lib/colorUtils";
import { BrandMark, UserRoundCheck } from "@/components/icons";
import { getAgentConfig, getMergedPresets } from "@/config/agents";
import { getAgentConfigFolderAccount } from "@shared/config/agentRegistry";
import {
  defaultLoginLabel,
  resolveEffectiveAccountId,
  sanitizeAgentAccounts,
} from "@shared/utils/agentAccounts";
import { resolveSettledSavedPreset } from "@shared/utils/agentPresets";
import { useAriaKeyshortcuts, useEffectiveCombo, useShortcutHintHover } from "@/hooks";
import { createTooltipContent } from "@/lib/tooltipShortcut";
import { ROW_CONTROL_CLASS, RowControlTooltip } from "@/components/ui/RowControl";
import {
  PresetSwitchNoticeItems,
  PresetSwitchRestartDialog,
  buildPresetSwitchRestartRequest,
  usePanesLeftOnPreset,
  type PresetSwitchNoticeState,
  type PresetSwitchRestartRequest,
} from "./PresetSwitchNotice";
import {
  AccountSwitchDialog,
  AccountSwitchNoticeItems,
  buildAccountSwitchRequest,
  readUsageLimitedPaneIds,
  useAccountSwitchPaneIds,
  type AccountSwitchNoticeState,
  type AccountSwitchRequest,
} from "./AccountSwitchNotice";
import { AccountChoiceText } from "@/components/Terminal/AccountHeadroomHint";
import { useAgentAccountHeadroom } from "@/hooks/useAgentAccountHeadroom";
import { useWorktrees } from "@/hooks/useWorktrees";
import { presetNamesAccountFolder } from "@/utils/agentAccountHeadroom";
import { actionService } from "@/services/ActionService";
import {
  ContextMenu,
  ContextMenuActionItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuMeta,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useMenuActionSource } from "@/components/ui/menu-source";
import { useOverlayFocusRestore } from "@/components/ui/overlay-focus-restore";
import {
  Bookmark,
  Check,
  ChevronDown,
  Circle,
  ExternalLink,
  FolderGit2,
  PanelBottom,
  Plug,
  Settings2,
  Sprout,
  UserRound,
} from "lucide-react";
import { getWorktreeBranchLabel, getWorktreeHeadline } from "@/lib/worktreeHeadline";
import { useViewProjectName } from "@/hooks/useViewProjectIdentity";
import { useWorktreeFilterStore } from "@/store/worktreeFilterStore";
import { splitBranchType } from "@/components/Worktree/BranchLabel";
import type { BuiltInAgentId } from "@shared/config/agentIds";
import type { AgentExternalLink } from "@shared/config/agentRegistry";
import type { AgentAvailabilityState, AgentState } from "@shared/types";
import {
  isAgentLaunchable,
  isAgentInstalled,
  isAgentUnauthenticated,
} from "../../../shared/utils/agentAvailability";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { useAgentToolbarPinsStore } from "@/store/agentToolbarPinsStore";

import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { useShippedPresets } from "@/hooks/useShippedPresets";
import { usePanelStore } from "@/store/panelStore";
import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { useWorktreeStore } from "@/hooks/useWorktreeStore";
import { ToolbarContextMenuItems } from "./ToolbarContextMenuItems";
import { UseAccountEverywhereDialog } from "./UseAccountEverywhereDialog";
import { unavailableAgentHint } from "@/utils/agentAvailabilityCopy";

import { resolveEffectivePresetId } from "@shared/types";
import {
  agentStateDotColor,
  getAttentionAgentState,
  STATE_LABELS,
} from "@/components/Worktree/terminalStateConfig";
import { getRuntimeOrBootAgentId } from "@/utils/terminalType";
import { isPtyPanel } from "@shared/types/panel";
import { useFleetBandRunIds } from "@/hooks/useRunFleetBand";
import { NEEDS_YOU_BANDS } from "@/lib/fleetAttention";
import { sessionPipState } from "@/lib/agentAttentionStates";

type AgentType = BuiltInAgentId;

interface AgentButtonProps {
  type: AgentType;
  availability?: AgentAvailabilityState;
  "data-toolbar-item"?: string;
}

const DEFAULT_LOGIN_VALUE = "default-login";
const MISSING_ACCOUNT_VALUE = "missing-account";

const stopPointer = (e: ReactPointerEvent) => {
  e.stopPropagation();
};

// Owns its own leading separator so both ContextMenuContent blocks stay
// symmetrical — agents without links render nothing, including the separator.
function AgentExternalLinkItems({ links }: { links?: AgentExternalLink[] }) {
  if (!links || links.length === 0) return null;
  return (
    <>
      <ContextMenuSeparator />
      {links.map((link) => (
        <ContextMenuActionItem
          key={link.url}
          actionId="system.openExternal"
          args={{ url: link.url }}
        >
          <ExternalLink data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
          {link.label}
        </ContextMenuActionItem>
      ))}
    </>
  );
}

interface WorktreeMenuItemsProps {
  agentType: AgentType;
}

// Flattens the worktree picker from a nested 3-deep submenu (worktree →
// Grid/Dock) into one row per worktree. Row click (and keyboard Enter)
// launches in grid; the inline Dock affordance gives mouse users the
// secondary location without a second submenu hop, mirroring the pin
// button pattern in DockLaunchButton. D on a highlighted row is its keyboard
// twin, since the aria-hidden span has no focus of its own; the row names it
// to assistive tech.
//
// Closing-the-menu mechanics: Radix ContextMenu Root has no `open` prop,
// so we can't use a controlled-state shortcut. Instead, the Dock click (or
// D, via a synthetic click on the row, as Radix does for Enter) reaches the
// ContextMenuItem so Radix's normal handleSelect → onClose chain still fires
// (which is what closes the menu). Both set a ref first, and the row's
// onSelect is the only dispatch site: it launches where the ref says and
// resets it to grid. pointerDown/pointerUp still stopPropagation to keep
// Radix from treating the icon press as the row's primary selection event.
// Picking an account opens the confirm, which takes focus, so the menu's close
// is a handoff rather than a pick whose focus comes back to the button. A
// component of its own because only something under the ContextMenu root can
// reach its focus policy.
function EverywhereAccountRow({ onPick, children }: { onPick: () => void; children: ReactNode }) {
  const focusRestore = useOverlayFocusRestore();
  return (
    <ContextMenuItem
      onSelect={() => {
        focusRestore?.expectHandoff();
        onPick();
      }}
    >
      <UserRound data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
      {children}
    </ContextMenuItem>
  );
}

function WorktreeMenuItems({ agentType }: WorktreeMenuItemsProps) {
  const { worktrees } = useWorktrees();
  const customTitles = useWorktreeFilterStore((state) => state.worktreeCustomTitles);
  const mainProjectName = useViewProjectName();
  const locationRef = useRef<"grid" | "dock">("grid");
  const source = useMenuActionSource();
  const focusRestore = useOverlayFocusRestore();
  return (
    <>
      {worktrees.map((wt) => {
        // Named and marked as the sidebar card names and marks it: the
        // headline, the sprout for main, the branch's type mark otherwise.
        const headline = getWorktreeHeadline(wt, customTitles[wt.id], mainProjectName);
        const label = headline.label;
        // A branch-named headline is an identifier and set in mono, as the
        // palettes set it; main's folder, a custom title and issue/PR prose stay sans.
        const isBranchTitled = headline.kind === "branch" && headline.customTitle === undefined;
        const Glyph = wt.isMainWorktree
          ? Sprout
          : (splitBranchType(getWorktreeBranchLabel(wt)).Icon ?? FolderGit2);
        return (
          <ContextMenuItem
            key={wt.id}
            className="group/wt-row pr-1"
            data-testid={`agent-context-worktree-${wt.id}`}
            textValue={label}
            onSelect={() => {
              const location = locationRef.current;
              locationRef.current = "grid";
              void actionService.dispatch(
                "agent.launch",
                { agentId: agentType, worktreeId: wt.id, location },
                { source }
              );
            }}
            onKeyDown={(e) => {
              if (e.key !== "d" && e.key !== "D") return;
              if (e.metaKey || e.ctrlKey || e.altKey) return;
              e.preventDefault();
              e.stopPropagation();
              // The menu content resets its pointer-gesture flags on keydown, but
              // stopPropagation keeps this key from reaching it.
              focusRestore?.onContentKeyDown();
              locationRef.current = "dock";
              e.currentTarget.click();
            }}
          >
            <Glyph data-menu-icon className="mr-2 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className={cn("flex-1 truncate", isBranchTitled && "font-mono")}>{label}</span>
            <span className="sr-only">, press D to launch in dock</span>
            {/* Shown on :focus-visible only, so a hover never suggests D; always
                laid out so moving focus never resizes the menu. */}
            <span
              aria-hidden="true"
              className="ml-2 shrink-0 opacity-0 group-focus-visible/wt-row:opacity-100"
            >
              <KbdChord shortcut="D" density="compact" />
            </span>
            <RowControlTooltip label="Launch in dock" shortcut="D">
              <span
                role="presentation"
                aria-hidden="true"
                data-testid={`agent-context-worktree-dock-${wt.id}`}
                onPointerDown={stopPointer}
                onPointerUp={stopPointer}
                onClick={() => {
                  locationRef.current = "dock";
                }}
                className={cn(
                  ROW_CONTROL_CLASS,
                  "-my-1 ml-2 opacity-0 group-data-[highlighted]/wt-row:opacity-100"
                )}
              >
                <PanelBottom className="h-3 w-3" />
              </span>
            </RowControlTooltip>
          </ContextMenuItem>
        );
      })}
    </>
  );
}

// D on a highlighted row is the keyboard twin of a gutter click, mirroring the
// plugin tray's P-to-pin: Enter and Space stay on launch, the menu stays open.
// Modified presses pass through so app shortcuts still reach their handlers.
function setDefaultOnKey(e: ReactKeyboardEvent, setDefault: () => void) {
  if (e.key !== "d" && e.key !== "D") return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  e.stopPropagation();
  setDefault();
}

interface PresetLaunchRowProps {
  onSetDefault: () => void;
  onLaunch: () => void;
  children: ReactNode;
}

// Each preset row carries two click zones. The left gutter (data-zone
// "gutter") sets the worktree-scoped default without launching and keeps the
// menu open; the rest of the row (the label) launches immediately with that
// preset and closes the menu. onSelect is preventDefault'd so Radix never
// auto-dismisses — the label zone owns closing — and the zones live inside a
// single menuitem (no nested interactive element) so the row stays
// ARIA-valid. Keyboard activation lands on the row itself, which launches;
// D sets the default instead (setDefaultOnKey). See issue #10720.
//
// A launch hands focus to the panel it opens, so the close is a handoff rather
// than a pick whose focus comes back to the chevron. A component of its own
// because only something under the DropdownMenu root can reach its focus policy.
function PresetLaunchRow({ onSetDefault, onLaunch, children }: PresetLaunchRowProps) {
  const focusRestore = useOverlayFocusRestore();
  return (
    <DropdownMenuItem
      className="group/preset-row items-stretch py-0 pr-2.5 pl-0"
      onSelect={(e) => e.preventDefault()}
      onKeyDown={(e) => setDefaultOnKey(e, onSetDefault)}
      onClick={(e) => {
        // Element (not HTMLElement) so a click landing on the gutter's SVG
        // icon — an SVGElement — still resolves; closest() lives on Element.
        if (e.target instanceof Element && e.target.closest('[data-zone="gutter"]')) {
          onSetDefault();
          return;
        }
        focusRestore?.expectHandoff();
        onLaunch();
      }}
    >
      {children}
    </DropdownMenuItem>
  );
}

export function AgentButton({
  type,
  availability,
  "data-toolbar-item": dataToolbarItem,
}: AgentButtonProps) {
  const hasWorktrees = useWorktreeStore((s) => s.worktrees.size > 0);
  const effectiveCombo = useEffectiveCombo(`agent.${type}`);
  const ariaShortcut = useAriaKeyshortcuts(`agent.${type}`);
  const hover = useShortcutHintHover(`agent.${type}`);
  const agentSettings = useAgentSettingsStore((s) => s.settings);
  const setAgentPinned = useAgentToolbarPinsStore((s) => s.setAgentPinned);
  const ccrPresets = useCcrPresetsStore((s) => s.ccrPresetsByAgent[type]);
  const projectPresets = useProjectPresetsStore((s) => s.presetsByAgent[type]);

  const activeWorktreeId = useWorktreeSelectionStore((s) => s.activeWorktreeId);

  // Radix Tooltip reopens on focus restoration. When the chevron's
  // DropdownMenu or the right-click ContextMenu closes, Radix returns focus to
  // the trigger and the tooltip would reopen on top of the freshly-launched
  // action's surfaces. Gate both halves' tooltips on controlled state and hold
  // suppression open until the next genuine pointer hover. Same pattern as
  // DockLaunchButton.
  const [primaryTooltipOpen, setPrimaryTooltipOpen] = useState(false);
  const [chevronTooltipOpen, setChevronTooltipOpen] = useState(false);
  // The chevron dropdown is controlled so a label-zone click can close it
  // explicitly (see renderPresetRow). A worktree-default click in the gutter
  // zone must keep it open, which Radix's default per-item dismiss can't
  // express — controlled state is the only lever that lets one row both
  // close (launch) and stay open (set default). See issue #10720.
  const [dropdownOpen, setDropdownOpen] = useState(false);
  // Raised by a default pick in this picker and dropped when it closes: the
  // offer is said once, at the moment of the change (#13746).
  const [presetNotice, setPresetNotice] = useState<PresetSwitchNoticeState | null>(null);
  // The account version (#16136): the panes stopped on a usage limit the
  // account just picked could take.
  const [accountNotice, setAccountNotice] = useState<AccountSwitchNoticeState | null>(null);
  // Bumped by every pick and every close, so a save that resolves late can't
  // bring back an offer the user already moved past.
  const switchNoticeGenerationRef = useRef(0);
  const [presetRestartRequest, setPresetRestartRequest] =
    useState<PresetSwitchRestartRequest | null>(null);
  const [accountSwitchRequest, setAccountSwitchRequest] = useState<AccountSwitchRequest | null>(
    null
  );
  // "Use account everywhere" (#17893), new on every opening so each starts
  // from its own account and boxes.
  const [everywhereOpening, setEverywhereOpening] = useState<{
    key: number;
    account: { id: string | null; name: string };
  } | null>(null);
  const panesLeftOnPreset = usePanesLeftOnPreset(type, presetNotice);
  const panesOnAccountNotice = useAccountSwitchPaneIds(accountNotice);
  const isRestoringFocusRef = useRef(false);

  const handlePrimaryTooltipOpenChange = (open: boolean) => {
    if (open && isRestoringFocusRef.current) return;
    setPrimaryTooltipOpen(open);
  };

  const handleChevronTooltipOpenChange = (open: boolean) => {
    if (open && isRestoringFocusRef.current) return;
    setChevronTooltipOpen(open);
  };

  const suppressTooltipsDuringFocusRestore = () => {
    setPrimaryTooltipOpen(false);
    setChevronTooltipOpen(false);
    isRestoringFocusRef.current = true;
  };

  const clearFocusRestoreSuppression = () => {
    isRestoringFocusRef.current = false;
  };

  // Single useShallow selector — scoped to the active worktree's pre-computed
  // bucket so per-terminal ticks in unrelated worktrees do not re-evaluate this
  // selector body. When `activeWorktreeId` is null, fall back to scanning all
  // panel ids (rare, only during project switch hydration). See issue #7451.
  // Only a run in Needs you earns the amber pip.
  const needsYouRunIds = useFleetBandRunIds(NEEDS_YOU_BANDS);
  const activeSession = usePanelStore(
    useShallow((state) => {
      const ids = activeWorktreeId ? state.panelIdsByWorktreeId[activeWorktreeId] : state.panelIds;
      if (!ids || ids.length === 0) return null;
      const states: (AgentState | undefined)[] = [];
      let firstId: string | null = null;
      for (const pid of ids) {
        const p = state.panelsById[pid];
        if (!p || !isPtyPanel(p)) continue;
        if (getRuntimeOrBootAgentId(p) !== type) continue;
        if (p.location === "trash" || p.location === "background" || p.location === "overlay")
          continue;
        const pip = sessionPipState(needsYouRunIds, p);
        if (pip === undefined) continue;
        if (!firstId) firstId = pid;
        states.push(pip ?? undefined);
      }
      if (!firstId) return null;
      return { id: firstId, attentionState: getAttentionAgentState(states) };
    })
  );

  // Quota is read only while the picker is open and the agent has accounts to
  // choose between (#16407).
  const hasSavedAccounts =
    !!getAgentConfigFolderAccount(type) &&
    sanitizeAgentAccounts(agentSettings?.agents?.[type]?.accounts).length > 0;
  const accountHeadroom = useAgentAccountHeadroom(type, dropdownOpen && hasSavedAccounts);

  const customPresets = agentSettings?.agents?.[type]?.customPresets;
  const { registryPresets, shipped: shippedPresets } = useShippedPresets(
    type,
    customPresets,
    ccrPresets,
    projectPresets
  );

  const config = getAgentConfig(type);
  if (!config) return null;
  // The agent's own mark, as the launcher's agent rows draw it.
  const agentMenuMark = (
    <BrandMark brandColor={getBrandColorHex(type)} className="mr-2 h-3.5 w-3.5 shrink-0">
      <config.icon />
    </BrandMark>
  );

  const isSessionActive = activeSession !== null;
  const attentionState = activeSession?.attentionState ?? null;

  const entry = agentSettings?.agents?.[type] ?? {};
  const presets = getMergedPresets(
    type,
    customPresets,
    ccrPresets ?? registryPresets,
    projectPresets
  );
  // Show the split/chevron UI when there is at least one named preset; the
  // dropdown always renders the implicit "Default" entry alongside it, so one
  // named preset already gives the user two real launch choices.
  const hasPresets = presets.length >= 1;
  // Accounts are a choice of their own beside the preset (#16040).
  const accounts = getAgentConfigFolderAccount(type) ? sanitizeAgentAccounts(entry.accounts) : [];
  const hasAccounts = accounts.length > 0;
  const defaultLogin = defaultLoginLabel(entry.defaultLoginName);
  // Worktree-scoped pick wins over the agent-level default so switching
  // worktrees doesn't silently surface another worktree's selection.
  const savedPresetId = resolveEffectivePresetId(entry, activeWorktreeId);
  const activePreset = savedPresetId ? presets.find((p) => p.id === savedPresetId) : undefined;
  // What a plain launch signs in as: the worktree's pick, else the pin of the
  // preset it settles on (#16133), else the agent's default.
  const launchAccountId = resolveEffectiveAccountId(
    entry,
    activeWorktreeId,
    undefined,
    resolveSettledSavedPreset(presets, entry, activeWorktreeId)?.accountId
  );
  const activeAccount = launchAccountId
    ? accounts.find((account) => account.id === launchAccountId)
    : undefined;
  // The radio marks the slot a pick writes: the worktree's, which inherits the
  // pin, or outside a worktree the agent's own default, which a pin outranks.
  const savedAccountId = activeWorktreeId
    ? launchAccountId
    : resolveEffectiveAccountId(entry, null);
  const savedAccount =
    savedAccountId === null ? undefined : accounts.find((account) => account.id === savedAccountId);
  // A launch on the default login still runs the preset it settles on, whose
  // own folder, if it names one, is the login's (#16407).
  const defaultLoginHeadroom = accountHeadroom({
    kind: "default",
    presetNamesFolder: presetNamesAccountFolder(
      type,
      resolveSettledSavedPreset(presets, entry, activeWorktreeId)
    ),
  });
  // CCR presets carry the routing prefix in their stored name; strip it for
  // display so the tooltip and menu surfaces show the same human label.
  const presetDisplayName = (preset: { name: string; displayTitle?: string }) =>
    preset.displayTitle ?? preset.name.replace(/^CCR:\s*/, "");
  const activePresetName = activePreset ? presetDisplayName(activePreset) : null;
  // Group by source. Project presets are identified by membership so that a
  // project preset whose id happens to start with "ccr-" still lands in
  // "Project shared" rather than being stolen by the CCR group. Everything
  // that isn't CCR-prefixed, project-member or shipped with the agent (#18545)
  // falls through to the "Custom" bucket — this preserves the historical
  // rendering for user-authored presets regardless of whether they're also in
  // `entry.customPresets`.
  const projectPresetIds = new Set((projectPresets ?? []).map((f) => f.id));
  const shippedPresetIds = new Set(shippedPresets?.presets.map((f) => f.id));
  // A stored project preset the merge drops can share a shipped one's id.
  const projectPresetGroup = presets.filter(
    (f) => projectPresetIds.has(f.id) && !shippedPresetIds.has(f.id)
  );
  const shippedPresetGroup = presets.filter((f) => shippedPresetIds.has(f.id));
  const ccrPresetGroup = presets.filter(
    (f) => !projectPresetIds.has(f.id) && !shippedPresetIds.has(f.id) && f.id.startsWith("ccr-")
  );
  const customPresetGroup = presets.filter(
    (f) => !projectPresetIds.has(f.id) && !shippedPresetIds.has(f.id) && !f.id.startsWith("ccr-")
  );
  const presetGroupCount =
    (ccrPresetGroup.length > 0 ? 1 : 0) +
    (projectPresetGroup.length > 0 ? 1 : 0) +
    (shippedPresetGroup.length > 0 ? 1 : 0) +
    (customPresetGroup.length > 0 ? 1 : 0);
  const hasMultiplePresetGroups = presetGroupCount > 1;

  const isLoading = availability === undefined;
  const isLaunchable = isAgentLaunchable(availability);
  // `installed` now only fires for WSL-capped binaries (launch not wired
  // through wsl.exe yet); all other binary-on-PATH agents reach `ready`.
  // `needsSetup` dims the button for these genuinely non-launchable cases —
  // presentation only. Clicking still launches; the gate owns recovery (#11760).
  // The dim is the one unavailable level (50%); the cursor stays a pointer
  // because the click still goes somewhere.
  const needsSetup = isAgentInstalled(availability) && !isLaunchable;
  // Surfaced in the tooltip only — launchable agents whose passive auth
  // probe came back empty get a soft cue rather than a disabled look,
  // because the CLI itself will prompt for sign-in on first run.
  const signInUnconfirmed = isAgentUnauthenticated(availability);

  // Same gate the corner dot uses (issue #9823, #5900), so the tooltip and
  // accessible name never say less than the dot. Moved above the tooltip/aria
  // ternaries so they can consume it.
  const dotColor = attentionState ? agentStateDotColor(attentionState) : null;
  const visibleStateSuffix = attentionState && dotColor ? ` — ${STATE_LABELS[attentionState]}` : "";
  // The split's hover wash and inner partition only draw while the chevron is
  // usable — it blocks clicks when gated (issue #8131), so drawing it as a
  // second half would advertise a control that isn't there.
  const isSplitLive = !isLoading && isLaunchable;

  const presetSegment =
    (activePresetName ? ` · ${activePresetName}` : "") +
    (activeAccount ? ` · ${activeAccount.name}` : "");
  // The click still launches when the CLI is unavailable — it lands on the
  // recovery panel, not Settings — so both surfaces borrow the dock's hint
  // rather than naming an action this button no longer performs (#11760).
  const unavailableLabel = unavailableAgentHint(config.name, availability);
  // The pip draws whether or not the CLI is launchable, so every branch
  // carries its state — a waiting session outlives an availability re-probe.
  const tooltipLabel = isLoading
    ? `Checking ${config.name} CLI…${visibleStateSuffix}`
    : isLaunchable
      ? signInUnconfirmed
        ? `Start ${config.name}${presetSegment}${visibleStateSuffix} — sign-in not detected`
        : `Start ${config.name}${presetSegment}${visibleStateSuffix}`
      : `${unavailableLabel}${visibleStateSuffix}`;
  const tooltipShortcut = isLaunchable ? effectiveCombo : undefined;
  const chevronTooltip = isLoading
    ? `Checking ${config.name} CLI availability…`
    : isLaunchable
      ? // Its rows launch; only their trailing control sets a default, so
        // naming it "set" promised the one thing a click on a row doesn't do.
        hasAccounts
        ? `Start ${config.name} with a preset, or choose its account`
        : `Start ${config.name} with a preset`
      : needsSetup
        ? // The chevron blocks clicks when not launchable, so its copy names
          // the precondition alone — unlike the primary button, it opens
          // nothing, so it must not offer the recovery route.
          `${config.name} needs setup`
        : `${config.name} CLI not found`;
  const isChevronDisabled = isLoading || !isLaunchable;

  const ariaLabel = isLoading
    ? `Checking ${config.name} CLI${visibleStateSuffix}`
    : isLaunchable
      ? `Start ${config.name}${visibleStateSuffix}`
      : `${unavailableLabel}${visibleStateSuffix}`;

  const handleClick = (e?: ReactMouseEvent<HTMLElement>) => {
    if (isLoading) return;
    // Drop focus on launch so Enter at a CLI prompt can't re-fire this button
    // and spawn a duplicate agent before the input bar claims focus. See #10541.
    // Unconditional: an unavailable agent now opens a recovery panel that can
    // take Enter just as readily, so the blur can't be scoped to the ready path.
    e?.currentTarget?.blur();
    // Every click dispatches the launch, whatever the last probe reported.
    // `useAgentLauncher` re-probes availability and owns the decision to spawn a
    // PTY or a missing-CLI recovery panel, so routing to Settings here would
    // both act on a stale reading and skip the gate entirely (#11760).
    //
    // Defer all preset resolution to useAgentLauncher. Forwarding the
    // resolved savedPresetId explicitly would block the launcher's
    // stale-fallback path: when a worktree-scoped pick references a
    // deleted preset, an explicit presetId bypasses the agent-level
    // default and launches preset-free instead. Omitting presetId lets
    // the launcher run resolveEffectivePresetId + fallback in one place.
    void actionService.dispatch("agent.launch", { agentId: type }, { source: "user" });
  };

  // Per-agent unpin: agent IDs read pin state from agentToolbarPinsStore
  // (tri-state — see isAgentToolbarVisible / #7673), not from
  // pinnedButtons. The wrapper's default toggleButtonVisibility writes
  // to the wrong store, so override it here.
  const handleUnpinFromToolbar = () => {
    void setAgentPinned(type, false);
  };

  // Persist the toolbar pick to the worktree-scoped slot so repeated launches
  // on the same worktree stay stable, while other worktrees keep their own
  // defaults. Pass `null` to pin the bare agent to this worktree. Guard on
  // activeWorktreeId — when no worktree is active we skip persistence entirely
  // rather than polluting the global scope.
  const dismissSwitchNotices = () => {
    setPresetNotice(null);
    setAccountNotice(null);
    return ++switchNoticeGenerationRef.current;
  };

  const persistWorktreePick = (presetId: string | null) => {
    if (!activeWorktreeId) return;
    const worktreeId = activeWorktreeId;
    const previous = savedPresetId ? activePreset : undefined;
    const next = presetId ? presets.find((p) => p.id === presetId) : undefined;
    // Only a move onto a named preset is offered: the restart respawns on a
    // preset, never back to the bare agent.
    const notice: PresetSwitchNoticeState | null =
      next && next.id !== savedPresetId
        ? {
            worktreeId,
            fromPresetId: previous?.id,
            fromName: previous ? presetDisplayName(previous) : `${config.name} default`,
            toPresetId: next.id,
            toName: presetDisplayName(next),
          }
        : null;
    const generation = dismissSwitchNotices();
    void useAgentSettingsStore
      .getState()
      .updateWorktreePreset(type, worktreeId, presetId)
      .then(() => {
        if (switchNoticeGenerationRef.current === generation) setPresetNotice(notice);
      })
      .catch(() => {});
  };

  // The account rides with every launch from here, so picking one changes the
  // worktree's account (or the agent's, outside a worktree) rather than
  // launching once, and the radio mark is where it now stands.
  // A move to another account then offers the agent's panes stopped on a
  // usage limit (#16136), across every worktree: the new account helps any of
  // them, and the panes elsewhere stay as they are unless the user says so.
  const pickAccount = (value: string) => {
    const accountId = value === DEFAULT_LOGIN_VALUE ? null : value;
    const store = useAgentSettingsStore.getState();
    const write = activeWorktreeId
      ? store.updateWorktreeAccount(type, activeWorktreeId, accountId)
      : store.updateAgent(type, { accountId: accountId ?? undefined });
    const picked = accountId === null ? undefined : accounts.find((a) => a.id === accountId);
    // A saved account that's gone stands for none, so any pick moves off it.
    // Measured against where the radio stands, the slot this pick writes.
    const currentAccountId = savedAccountId === null ? null : savedAccount?.id;
    const moved = accountId !== currentAccountId;
    const generation = dismissSwitchNotices();
    void write
      .then(async () => {
        if (!moved || (accountId !== null && !picked)) return;
        const paneIds = await readUsageLimitedPaneIds(type, accountId);
        if (switchNoticeGenerationRef.current !== generation || paneIds.length === 0) return;
        setAccountNotice({
          agentId: type,
          account: { id: accountId, name: picked?.name ?? defaultLogin },
          paneIds,
        });
      })
      .catch(() => {});
  };

  // The agent-default row saves the bare agent to this worktree's slot rather
  // than clearing it: an empty slot falls through to the agent-level preset
  // (#6358), and clearing that instead would take it from every other
  // worktree inheriting it (#15054). Settings owns the agent-level preset.
  const pickAgentDefault = () => persistWorktreePick(null);

  // Screen readers get the row's default state or the D instruction as part of
  // its name. Sighted keyboard users get the same instruction in the trailing
  // column, shown only on :focus-visible — pointer hover never matches, so it
  // cannot suggest that clicking the label (which launches) sets the default.
  // The column is always laid out so moving focus never resizes the menu.
  const renderDefaultHint = (isDefault: boolean) => (
    <>
      <span className="sr-only">{isDefault ? "Current default" : "Press D to set as default"}</span>
      <span
        aria-hidden="true"
        className={cn(
          "ml-auto flex shrink-0 items-center gap-1.5 self-center pl-4 text-text-secondary opacity-0",
          !isDefault && "group-focus-visible/preset-row:opacity-100"
        )}
      >
        Set as default
        <KbdChord shortcut="D" density="compact" />
      </span>
    </>
  );

  // ContextMenuMeta is hidden from assistive tech, so the state is spoken
  // separately as part of the item's name.
  const renderContextDefaultMark = (isDefault: boolean) =>
    isDefault ? (
      <>
        <span className="sr-only">, current default</span>
        <ContextMenuMeta>Current default</ContextMenuMeta>
      </>
    ) : null;

  // Launch from a dropdown row's label zone. Unlike the primary button, the
  // row names an explicit preset, so we forward it directly rather than
  // deferring to the launcher's resolveEffectivePresetId path. The row has
  // already marked the close as a focus handoff (PresetLaunchRow).
  const launchWithPreset = (presetId: string | null) => {
    setDropdownOpen(false);
    dismissSwitchNotices();
    void actionService.dispatch("agent.launch", { agentId: type, presetId }, { source: "user" });
  };

  const renderPresetRow = (preset: {
    id: string;
    name: string;
    color?: string;
    displayTitle?: string;
  }) => {
    const isDefault = savedPresetId === preset.id;
    const presetColor = preset.color ?? getBrandColorHex(type);
    return (
      <PresetLaunchRow
        key={preset.id}
        onSetDefault={() => persistWorktreePick(preset.id)}
        onLaunch={() => launchWithPreset(preset.id)}
      >
        <RowControlTooltip
          label={isDefault ? "Current default" : "Set as default"}
          shortcut={isDefault ? undefined : "D"}
        >
          <span
            data-zone="gutter"
            // The whole gutter is the hit zone (the row's onClick routes it by
            // `data-zone`); the fill is a standard row control centred in it, so
            // hover reads as a button rather than a full-height band.
            className="group/gutter flex w-8 shrink-0 cursor-pointer items-center justify-center self-stretch"
          >
            <span
              aria-hidden="true"
              className={cn(
                ROW_CONTROL_CLASS,
                "group-hover/gutter:bg-overlay-hover group-hover/gutter:text-text-primary"
              )}
            >
              {isDefault ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Circle
                  className="h-2.5 w-2.5 opacity-0 transition-opacity duration-150 group-hover/preset-row:opacity-40 group-data-[highlighted]/preset-row:opacity-40"
                  aria-hidden="true"
                />
              )}
            </span>
          </span>
        </RowControlTooltip>
        <span data-zone="label" className="flex min-w-0 flex-1 items-center py-1.5">
          <span className="inline-flex h-4 w-4 items-center justify-center shrink-0 mr-1.5">
            <BrandMark brandColor={presetColor}>
              <config.icon />
            </BrandMark>
          </span>
          {preset.displayTitle ?? preset.name.replace(/^CCR:\s*/, "")}
        </span>
        {renderDefaultHint(isDefault)}
      </PresetLaunchRow>
    );
  };

  const toolbarBrandColor = getBrandColorHex(type);
  const iconElement = (
    <div className="relative">
      <BrandMark brandColor={toolbarBrandColor}>
        <config.icon />
      </BrandMark>
      <span
        className={cn("toolbar-pip toolbar-badge", dotColor)}
        data-visible={!!(isSessionActive && dotColor)}
        data-pip={attentionState ?? undefined}
        aria-hidden="true"
      />
    </div>
  );

  // Mounted in both branches: removing the agent's last account while the
  // confirm is open swaps the branch, and the confirm then asks for another.
  const everywhereDialog = everywhereOpening && (
    <UseAccountEverywhereDialog
      key={everywhereOpening.key}
      agentId={type}
      account={everywhereOpening.account}
      onClose={() => setEverywhereOpening(null)}
    />
  );

  if (!hasPresets && !hasAccounts) {
    return (
      <>
        <ContextMenu
          onOpenChange={(open) => {
            if (open) {
              setPrimaryTooltipOpen(false);
              setChevronTooltipOpen(false);
            }
          }}
        >
          <ContextMenuTrigger asChild>
            {/* Real DOM element as the trigger child: ContextMenuTrigger's
              asChild Slot binds onContextMenu + ref here. Wrapping <Tooltip>
              directly drops both (Tooltip.Root is a non-DOM provider), so
              right-click never opens the menu. Mirrors the presets branch. */}
            <span className="inline-flex">
              <Tooltip open={primaryTooltipOpen} onOpenChange={handlePrimaryTooltipOpenChange}>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={handleClick}
                      aria-disabled={isLoading || undefined}
                      data-toolbar-item={dataToolbarItem}
                      onPointerEnter={(e) => {
                        clearFocusRestoreSuppression();
                        hover.onPointerEnter(e);
                      }}
                      onPointerLeave={hover.onPointerLeave}
                      onPointerDown={hover.onPointerDown}
                      onFocus={hover.onFocus}
                      onBlur={hover.onBlur}
                      className={cn(
                        "toolbar-agent-button text-text-primary relative",
                        needsSetup && "opacity-50",
                        "aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
                      )}
                      aria-label={ariaLabel}
                      aria-keyshortcuts={ariaShortcut}
                    >
                      {iconElement}
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {createTooltipContent(tooltipLabel, tooltipShortcut)}
                </TooltipContent>
              </Tooltip>
            </span>
          </ContextMenuTrigger>
          <ContextMenuContent
            className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto"
            onCloseAutoFocus={suppressTooltipsDuringFocusRestore}
          >
            <ContextMenuActionItem actionId="agent.launch" args={{ agentId: type }}>
              {agentMenuMark}
              Launch {config.name}
            </ContextMenuActionItem>
            <ContextMenuActionItem
              actionId="agent.launch"
              args={{ agentId: type, location: "dock" }}
            >
              <PanelBottom data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
              Launch {config.name} in dock
            </ContextMenuActionItem>
            {hasWorktrees && (
              <ContextMenuSub>
                <ContextMenuSubTrigger>
                  <FolderGit2 data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                  Launch in worktree
                </ContextMenuSubTrigger>
                <ContextMenuSubContent className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto">
                  <WorktreeMenuItems agentType={type} />
                </ContextMenuSubContent>
              </ContextMenuSub>
            )}
            <ContextMenuSeparator />
            <ToolbarContextMenuItems buttonId={type} side="left" onUnpin={handleUnpinFromToolbar} />
            <ContextMenuActionItem
              actionId="app.settings.openTab"
              args={{ tab: "agents", subtab: type, sectionId: "agents-presets" }}
            >
              <Settings2 data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
              Manage {config.name} presets…
            </ContextMenuActionItem>
            <ContextMenuActionItem
              actionId="app.settings.openTab"
              args={{ tab: "agents", subtab: type }}
            >
              <Plug data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
              {config.name} settings…
            </ContextMenuActionItem>
            <AgentExternalLinkItems links={config.externalLinks} />
          </ContextMenuContent>
        </ContextMenu>
        {everywhereDialog}
      </>
    );
  }

  return (
    <>
      <ContextMenu
        onOpenChange={(open) => {
          if (open) {
            setPrimaryTooltipOpen(false);
            setChevronTooltipOpen(false);
          }
        }}
      >
        <ContextMenuTrigger asChild>
          {/* One control at rest: no seam, the chevron tucked against its own
            brand mark and a little extra room after it, so it can only be read
            as this agent's. The partition and the shared wash appear on hover
            or focus, when which half does what actually matters. */}
          <span className="toolbar-agent-split mr-1 inline-flex" data-split-live={isSplitLive}>
            <Tooltip open={primaryTooltipOpen} onOpenChange={handlePrimaryTooltipOpenChange}>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleClick}
                  aria-disabled={isLoading || undefined}
                  data-toolbar-item={dataToolbarItem}
                  onPointerEnter={(e) => {
                    clearFocusRestoreSuppression();
                    hover.onPointerEnter(e);
                  }}
                  onPointerLeave={hover.onPointerLeave}
                  onPointerDown={hover.onPointerDown}
                  onFocus={hover.onFocus}
                  onBlur={hover.onBlur}
                  className={cn(
                    "toolbar-agent-button text-text-primary rounded-r-none relative",
                    needsSetup && "opacity-50",
                    "aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
                  )}
                  aria-label={ariaLabel}
                  // The tooltip names the preset a click will use; the name stays
                  // stable for selectors and voice control, so the preset rides in
                  // the description instead.
                  aria-description={
                    isLaunchable && activePresetName ? `Preset: ${activePresetName}` : undefined
                  }
                  aria-keyshortcuts={ariaShortcut}
                >
                  {iconElement}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {createTooltipContent(tooltipLabel, tooltipShortcut)}
              </TooltipContent>
            </Tooltip>
            <DropdownMenu
              open={dropdownOpen}
              onOpenChange={(open) => {
                setDropdownOpen(open);
                if (!open) dismissSwitchNotices();
                if (open) {
                  setPrimaryTooltipOpen(false);
                  setChevronTooltipOpen(false);
                }
              }}
            >
              <Tooltip open={chevronTooltipOpen} onOpenChange={handleChevronTooltipOpenChange}>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      aria-disabled={isChevronDisabled || undefined}
                      onPointerDown={(e) => {
                        if (isChevronDisabled) e.preventDefault();
                      }}
                      onKeyDown={(e) => {
                        if (
                          isChevronDisabled &&
                          (e.key === "Enter" || e.key === " " || e.key === "ArrowDown")
                        ) {
                          e.preventDefault();
                        }
                      }}
                      onClick={(e) => {
                        if (isChevronDisabled) e.preventDefault();
                      }}
                      data-toolbar-item={dataToolbarItem}
                      onPointerEnter={clearFocusRestoreSuppression}
                      className={cn(
                        "group/split-toggle toolbar-agent-button toolbar-agent-split-toggle text-text-secondary aria-expanded:text-text-primary rounded-l-none",
                        // 24px keeps the target at the WCAG 2.5.8 minimum; the
                        // glyph sits at its leading edge so it reads as part of
                        // the mark beside it rather than centred between agents.
                        "h-8 w-6 p-0 pl-0.5 flex items-center justify-start",
                        "aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
                      )}
                      aria-label={chevronTooltip}
                    >
                      {/* Keyed off aria-expanded, not data-state: the tooltip
                        trigger stamps its own data-state over the menu's. */}
                      <ChevronDown
                        data-animated-chevron
                        className="h-3 w-3 transition-transform duration-150 ease-out group-aria-expanded/split-toggle:rotate-180"
                        aria-hidden="true"
                      />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">{chevronTooltip}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent
                align="start"
                sideOffset={4}
                className="min-w-[12rem] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto"
                onCloseAutoFocus={suppressTooltipsDuringFocusRestore}
              >
                <PresetLaunchRow
                  onSetDefault={pickAgentDefault}
                  onLaunch={() => launchWithPreset(null)}
                >
                  <RowControlTooltip
                    label={!savedPresetId ? "Current default" : "Set as default"}
                    shortcut={!savedPresetId ? undefined : "D"}
                  >
                    <span
                      data-zone="gutter"
                      // The whole gutter is the hit zone (the row's onClick routes it by
                      // `data-zone`); the fill is a standard row control centred in it, so
                      // hover reads as a button rather than a full-height band.
                      className="group/gutter flex w-8 shrink-0 cursor-pointer items-center justify-center self-stretch"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          ROW_CONTROL_CLASS,
                          "group-hover/gutter:bg-overlay-hover group-hover/gutter:text-text-primary"
                        )}
                      >
                        {!savedPresetId ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Circle
                            className="h-2.5 w-2.5 opacity-0 transition-opacity duration-150 group-hover/preset-row:opacity-40 group-data-[highlighted]/preset-row:opacity-40"
                            aria-hidden="true"
                          />
                        )}
                      </span>
                    </span>
                  </RowControlTooltip>
                  <span data-zone="label" className="flex min-w-0 flex-1 items-center py-1.5">
                    <span className="inline-flex h-4 w-4 items-center justify-center shrink-0 mr-1.5">
                      <BrandMark brandColor={getBrandColorHex(type)}>
                        <config.icon />
                      </BrandMark>
                    </span>
                    Agent default
                  </span>
                  {renderDefaultHint(!savedPresetId)}
                </PresetLaunchRow>
                {ccrPresetGroup.length > 0 && (
                  <>
                    {hasMultiplePresetGroups && <DropdownMenuSeparator />}
                    {hasMultiplePresetGroups && <DropdownMenuLabel>CCR routes</DropdownMenuLabel>}
                    {ccrPresetGroup.map((preset) => renderPresetRow(preset))}
                  </>
                )}
                {projectPresetGroup.length > 0 && (
                  <>
                    {hasMultiplePresetGroups && <DropdownMenuSeparator />}
                    {hasMultiplePresetGroups && (
                      <DropdownMenuLabel>Project shared</DropdownMenuLabel>
                    )}
                    {projectPresetGroup.map((preset) => renderPresetRow(preset))}
                  </>
                )}
                {shippedPresets && shippedPresetGroup.length > 0 && (
                  <>
                    {/* A plugin's are credited even when they're the only group:
                        nothing else in the menu says who wrote them. */}
                    {(hasMultiplePresetGroups || shippedPresets.pluginName !== undefined) && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="truncate">
                          {shippedPresets.label}
                        </DropdownMenuLabel>
                      </>
                    )}
                    {shippedPresetGroup.map((preset) => renderPresetRow(preset))}
                  </>
                )}
                {customPresetGroup.length > 0 && (
                  <>
                    {hasMultiplePresetGroups && <DropdownMenuSeparator />}
                    {hasMultiplePresetGroups && <DropdownMenuLabel>Custom</DropdownMenuLabel>}
                    {customPresetGroup.map((preset) => renderPresetRow(preset))}
                  </>
                )}
                {hasAccounts && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>Account</DropdownMenuLabel>
                    {/* A saved account that's gone checks nothing, so picking the
                        default login still registers as a change. */}
                    <DropdownMenuRadioGroup
                      value={
                        savedAccountId === null
                          ? DEFAULT_LOGIN_VALUE
                          : (savedAccount?.id ?? MISSING_ACCOUNT_VALUE)
                      }
                      onValueChange={pickAccount}
                    >
                      {/* A pick stays in the picker, as a preset default does: it
                          sets what launches use, and the offer it may raise
                          lands below. */}
                      <DropdownMenuRadioItem
                        value={DEFAULT_LOGIN_VALUE}
                        onSelect={(event) => event.preventDefault()}
                      >
                        <AccountChoiceText name={defaultLogin} headroom={defaultLoginHeadroom} />
                      </DropdownMenuRadioItem>
                      {accounts.map((account) => (
                        <DropdownMenuRadioItem
                          key={account.id}
                          value={account.id}
                          onSelect={(event) => event.preventDefault()}
                        >
                          <AccountChoiceText
                            name={account.name}
                            headroom={accountHeadroom({ kind: "account", accountId: account.id })}
                          />
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </>
                )}
                {presetNotice && (
                  <PresetSwitchNoticeItems
                    agentName={config.name}
                    notice={presetNotice}
                    paneIds={panesLeftOnPreset}
                    onRestart={() => {
                      setPresetRestartRequest(
                        buildPresetSwitchRestartRequest(presetNotice, panesLeftOnPreset)
                      );
                      setPresetNotice(null);
                    }}
                    onKeep={() => setPresetNotice(null)}
                  />
                )}
                {accountNotice && (
                  <AccountSwitchNoticeItems
                    agentName={config.name}
                    notice={accountNotice}
                    paneIds={panesOnAccountNotice}
                    onSwitch={() => {
                      setAccountSwitchRequest(
                        buildAccountSwitchRequest(accountNotice, panesOnAccountNotice)
                      );
                      setAccountNotice(null);
                    }}
                    onKeep={() => setAccountNotice(null)}
                  />
                )}
                <DropdownMenuSeparator />
                {/* Inset past the default-pick gutter so the icon and label sit in
                  the preset rows' columns. */}
                <DropdownMenuItem
                  inset
                  onSelect={() =>
                    void actionService.dispatch(
                      "app.settings.openTab",
                      { tab: "agents", subtab: type, sectionId: "agents-presets" },
                      { source: "user" }
                    )
                  }
                >
                  <Settings2 className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                  Manage presets…
                </DropdownMenuItem>
                {hasAccounts && (
                  <DropdownMenuItem
                    inset
                    onSelect={() =>
                      void actionService.dispatch(
                        "app.settings.openTab",
                        { tab: "agents", subtab: type, sectionId: "agents-accounts" },
                        { source: "user" }
                      )
                    }
                  >
                    <Settings2 className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                    Manage accounts…
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </ContextMenuTrigger>
        <ContextMenuContent
          className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto"
          onCloseAutoFocus={suppressTooltipsDuringFocusRestore}
        >
          <ContextMenuActionItem actionId="agent.launch" args={{ agentId: type }}>
            {agentMenuMark}
            Launch {config.name}
          </ContextMenuActionItem>
          <ContextMenuActionItem actionId="agent.launch" args={{ agentId: type, location: "dock" }}>
            <PanelBottom data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Launch {config.name} in dock
          </ContextMenuActionItem>
          {hasPresets && (
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={!isLaunchable}>
                <Bookmark data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Launch with preset
              </ContextMenuSubTrigger>
              <ContextMenuSubContent
                data-testid="context-submenu-content"
                className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto"
              >
                {/* Plain items, not radios: picking one launches it once and the
                    worktree default stays where it was, so a radio mark that
                    never moved to the picked row would misstate what happened.
                    The chevron's gutter and D are where the default changes. */}
                <ContextMenuActionItem
                  actionId="agent.launch"
                  args={{ agentId: type, presetId: null }}
                >
                  {agentMenuMark}
                  Agent default
                  {renderContextDefaultMark(!savedPresetId)}
                </ContextMenuActionItem>
                {presets.map((preset) => (
                  <ContextMenuActionItem
                    key={preset.id}
                    actionId="agent.launch"
                    args={{ agentId: type, presetId: preset.id }}
                  >
                    <BrandMark
                      brandColor={preset.color ?? getBrandColorHex(type)}
                      className="mr-2 h-3.5 w-3.5 shrink-0"
                    >
                      <config.icon />
                    </BrandMark>
                    {preset.displayTitle ?? preset.name.replace(/^CCR:\s*/, "")}
                    {renderContextDefaultMark(savedPresetId === preset.id)}
                  </ContextMenuActionItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          {hasWorktrees && (
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <FolderGit2 data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Launch in worktree
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto">
                <WorktreeMenuItems agentType={type} />
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          {hasAccounts && (
            // Moves the agent's running terminals, in every worktree, and only
            // those the confirm leaves checked (#17089). Unlike a pick in the
            // launcher, it leaves the account new launches use alone.
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <UserRound data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Move terminals to account
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto">
                <ContextMenuActionItem
                  actionId={`agent.moveTerminalsToAccount.${type}`}
                  args={{ accountId: null }}
                >
                  <UserRound data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                  {defaultLogin}
                </ContextMenuActionItem>
                {accounts.map((account) => (
                  <ContextMenuActionItem
                    key={account.id}
                    actionId={`agent.moveTerminalsToAccount.${type}`}
                    args={{ accountId: account.id }}
                  >
                    <UserRound data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                    {account.name}
                  </ContextMenuActionItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          {hasAccounts && (
            // The account new launches use, in every project (#17893): the
            // default, and the worktree picks and preset pins the confirm
            // leaves checked. Running terminals move only through the offer after.
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <UserRoundCheck data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Use account everywhere
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto">
                {[{ id: null, name: defaultLogin }, ...accounts].map((account) => (
                  <EverywhereAccountRow
                    key={account.id ?? DEFAULT_LOGIN_VALUE}
                    onPick={() =>
                      setEverywhereOpening((current) => ({
                        key: (current?.key ?? 0) + 1,
                        account: { id: account.id, name: account.name },
                      }))
                    }
                  >
                    {account.name}
                  </EverywhereAccountRow>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          <ContextMenuSeparator />
          <ToolbarContextMenuItems buttonId={type} side="left" onUnpin={handleUnpinFromToolbar} />
          <ContextMenuActionItem
            actionId="app.settings.openTab"
            args={{ tab: "agents", subtab: type, sectionId: "agents-presets" }}
          >
            <Settings2 data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Manage {config.name} presets…
          </ContextMenuActionItem>
          <ContextMenuActionItem
            actionId="app.settings.openTab"
            args={{ tab: "agents", subtab: type }}
          >
            <Plug data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            {config.name} settings…
          </ContextMenuActionItem>
          <AgentExternalLinkItems links={config.externalLinks} />
        </ContextMenuContent>
      </ContextMenu>
      <PresetSwitchRestartDialog
        request={presetRestartRequest}
        onClose={() => setPresetRestartRequest(null)}
      />
      <AccountSwitchDialog
        request={accountSwitchRequest}
        onClose={() => setAccountSwitchRequest(null)}
      />
      {everywhereDialog}
    </>
  );
}
