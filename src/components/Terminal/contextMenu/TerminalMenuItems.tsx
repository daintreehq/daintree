import type React from "react";
import { isMac } from "@/lib/platform";
import { useRevealCopy } from "@/components/FileViewer/revealCopy";
import {
  AGENT_SNOOZE_DURATION_OPTIONS,
  AGENT_SNOOZE_LABEL,
} from "@shared/utils/agentSnoozeDurations";
import { comboToAriaKeyshortcuts } from "@/lib/kbdShortcut";
import { terminalClipboardCombos } from "@/services/terminalReservedKeys";
import type { PtyPanelData } from "@shared/types/panel";
import type { WorktreeScope } from "@shared/utils/path";
import { terminalHasRunningAgentSession } from "@/utils/destructiveSessionConfirm";
import type { PluginPanelMenuItem } from "@/components/Panel/genericPanelMenu";
import { pluginMenuCommandId } from "@/components/Panel/genericPanelMenu";
import { useAriaKeyshortcuts, useEffectiveCombo } from "@/hooks/useKeybinding";
import {
  ContextMenuCheckboxItem,
  ContextMenuItem,
  ContextMenuMeta,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import type { TerminalWhenDone } from "@shared/types/ipc/terminalWhenDone";
import {
  RestartOnPresetSubmenu,
  type RestartOnPresetRequest,
} from "@/components/Terminal/RestartOnPreset";
import {
  RestartOnAccountSubmenu,
  type RestartOnAccountRequest,
} from "@/components/Terminal/RestartOnAccount";
import { SelectedFileMenuItems } from "../SelectedFileMenuItems";
import { TerminalHandOverMenuItems } from "../TerminalHandOver";
import {
  Bell,
  Clipboard,
  Clock,
  Copy,
  CopyPlus,
  ExternalLink,
  Globe,
  Info,
  Mail,
  MailOpen,
  Mic,
  OctagonX,
  Pencil,
  Play,
  Puzzle,
  Radio,
  RadioTower,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Send,
  SquareTerminal,
  Trash2,
} from "lucide-react";
import { CirclePause, FlagTriangleRight, FolderTree } from "@/components/icons";
import { copyTerminalId, terminalIdTail } from "@/lib/terminalIdCopy";
import { ICON_CLASS, type MenuActionHandler } from "./menuShared";
import type { useFleetRunMenuState } from "./useFleetRunMenuState";

const WHEN_DONE_ROWS: ReadonlyArray<{ choice: TerminalWhenDone; label: string }> = [
  { choice: "keep", label: "Keep open" },
  { choice: "background", label: "Move to background" },
  { choice: "close", label: "Close, keeping the session" },
];

/** Copy, paste and what the pointer or the selection found in the output. */
export function TerminalSelectionMenuItems({
  hasSelection,
  pasteLocked = false,
  hoveredUrl,
  hoveredUrlPluginName,
  hoveredFilePath,
  hoveredFileKind,
  hoveredFileScope,
  selectionFilePath,
  onViewSelectedFile,
  separatorAfter = true,
  onSendToAgent,
  copyCleanKeybinding,
  onOpenInFileBrowser,
  onAction,
}: {
  hasSelection: boolean;
  /** Input is locked, so `terminal.paste` would do nothing. */
  pasteLocked?: boolean;
  hoveredUrl: string | null;
  hoveredUrlPluginName: string | null;
  hoveredFilePath: string | null;
  hoveredFileKind: "file" | "directory" | null;
  hoveredFileScope: WorktreeScope | null;
  selectionFilePath: string | null;
  /** Opens a selected file instead of the grid panel View file opens by default. */
  onViewSelectedFile?: (absolutePath: string) => void;
  /** False when nothing follows the group in the menu. */
  separatorAfter?: boolean;
  /** Absent where there is no agent picker to send to. */
  onSendToAgent?: () => void;
  /** Absent where the shortcut can't reach the terminal (Canopy keeps app keys out). */
  copyCleanKeybinding?: string;
  onOpenInFileBrowser: (
    scope: WorktreeScope,
    path: string,
    kind: "file" | "directory" | null
  ) => void;
  onAction: MenuActionHandler;
}) {
  const mac = isMac();
  const clipboardCombos = terminalClipboardCombos(mac);
  const reveal = useRevealCopy();
  return (
    <>
      <ContextMenuItem
        disabled={!hasSelection}
        onSelect={() => onAction("copy")}
        aria-keyshortcuts={comboToAriaKeyshortcuts(clipboardCombos.copy, mac)}
      >
        <Copy className={ICON_CLASS} aria-hidden="true" />
        Copy
        <ContextMenuShortcut shortcut={clipboardCombos.copy} />
      </ContextMenuItem>
      <ContextMenuItem
        disabled={!hasSelection}
        onSelect={() => onAction("copy-clean")}
        keybinding={copyCleanKeybinding}
      >
        <Copy className={ICON_CLASS} aria-hidden="true" />
        Copy clean text
      </ContextMenuItem>
      <ContextMenuItem
        disabled={pasteLocked}
        onSelect={() => onAction("paste")}
        aria-keyshortcuts={comboToAriaKeyshortcuts(clipboardCombos.paste, mac)}
      >
        <Clipboard className={ICON_CLASS} aria-hidden="true" />
        Paste
        <ContextMenuShortcut shortcut={clipboardCombos.paste} />
      </ContextMenuItem>
      {onSendToAgent && (
        <ContextMenuItem
          disabled={!hasSelection}
          onSelect={onSendToAgent}
          keybinding="terminal.sendToAgent"
        >
          <Send className={ICON_CLASS} aria-hidden="true" />
          Send to agent
        </ContextMenuItem>
      )}
      {hoveredUrl && (
        <>
          <ContextMenuSeparator />
          {hoveredUrlPluginName ? (
            <>
              <ContextMenuItem onSelect={() => onAction(`open-link-claimed:${hoveredUrl}`)}>
                <Puzzle className={ICON_CLASS} aria-hidden="true" />
                Open with {hoveredUrlPluginName}
              </ContextMenuItem>
              {/* A claimed URL still reaches the browser from here. */}
              <ContextMenuItem onSelect={() => onAction(`open-link-external:${hoveredUrl}`)}>
                <Globe className={ICON_CLASS} aria-hidden="true" />
                Open in external browser
              </ContextMenuItem>
            </>
          ) : (
            <ContextMenuItem onSelect={() => onAction("open-link")}>
              <ExternalLink className={ICON_CLASS} aria-hidden="true" />
              Open link
            </ContextMenuItem>
          )}
          <ContextMenuItem onSelect={() => onAction(`copy-link:${hoveredUrl}`)}>
            <Copy className={ICON_CLASS} aria-hidden="true" />
            Copy link address
          </ContextMenuItem>
        </>
      )}
      {hoveredFilePath && (
        <>
          <ContextMenuSeparator />
          {hoveredFileScope && (
            <ContextMenuItem
              onSelect={() =>
                onOpenInFileBrowser(hoveredFileScope, hoveredFilePath, hoveredFileKind)
              }
            >
              <FolderTree className={ICON_CLASS} aria-hidden="true" />
              Open in file browser
            </ContextMenuItem>
          )}
          {/* Right-clicking a selected path usually hovers the same path,
                so its View file joins this group and one reveal serves both. */}
          {selectionFilePath === hoveredFilePath && (
            <SelectedFileMenuItems
              absolutePath={selectionFilePath}
              reveal={false}
              onView={onViewSelectedFile}
            />
          )}
          <ContextMenuItem onSelect={() => onAction(`reveal-in-finder:${hoveredFilePath}`)}>
            <reveal.icon className={ICON_CLASS} aria-hidden="true" />
            {reveal.label}
          </ContextMenuItem>
        </>
      )}
      {selectionFilePath && selectionFilePath !== hoveredFilePath && (
        <>
          <ContextMenuSeparator />
          <SelectedFileMenuItems absolutePath={selectionFilePath} onView={onViewSelectedFile} />
        </>
      )}
      {separatorAfter && <ContextMenuSeparator />}
    </>
  );
}

/**
 * Who keeps an eye on this agent: the watch toggle, then a Fleet submenu with
 * membership and the run's Pilot state. Parking follows the snapshot, not
 * broadcast eligibility: a docked or exited agent can still be parked, and a
 * parked one must always offer its inverse, so Fleet holds Park on its own when
 * there is no membership to offer.
 */
export function TerminalFleetMenuItems({
  fleetEligible,
  isArmed,
  fleetSize,
  fleetRun,
  isAgent,
  isWatched,
  whenDone,
  continueAtLimitReset,
  onRequestPark,
  onAction,
}: {
  fleetEligible: boolean;
  isArmed: boolean;
  fleetSize: number;
  fleetRun: ReturnType<typeof useFleetRunMenuState>;
  isAgent: boolean;
  isWatched: boolean;
  /** The pane's When done choice (#16171); absent where it can't be armed. */
  whenDone?: TerminalWhenDone;
  /** Whether the pane continues once its usage limit resets (#17909); absent where it can't. */
  continueAtLimitReset?: boolean;
  onRequestPark: () => void;
  onAction: MenuActionHandler;
}) {
  const {
    isKnownRun,
    isSnoozed,
    handBackState,
    isParked,
    canPark,
    handleSnooze,
    handleToggleHandBackRead,
    handleUnpark,
    handleUnsnooze,
  } = fleetRun;
  const watchShortcut = useEffectiveCombo("terminal.watch");
  const watchAriaShortcut = useAriaKeyshortcuts("terminal.watch");
  const canSnooze = fleetEligible && isKnownRun;
  const hasReadMark = fleetEligible && handBackState !== "none";
  const hasRunItems = canSnooze || canPark || isParked || hasReadMark;
  const hasFleetMenu = fleetEligible || hasRunItems;
  const showWhenDone = whenDone !== undefined && (isAgent || whenDone !== "keep");
  if (!isAgent && !hasFleetMenu && !showWhenDone && continueAtLimitReset === undefined) return null;

  return (
    <>
      {isAgent && (
        <ContextMenuCheckboxItem
          checked={isWatched}
          onSelect={() => onAction("toggle-watch")}
          aria-keyshortcuts={watchAriaShortcut}
        >
          Watch
          <ContextMenuShortcut shortcut={watchShortcut} />
        </ContextMenuCheckboxItem>
      )}
      {continueAtLimitReset !== undefined && (
        <ContextMenuCheckboxItem
          checked={continueAtLimitReset}
          onSelect={() => onAction("toggle-continue-at-limit-reset")}
        >
          Continue when usage limit resets
        </ContextMenuCheckboxItem>
      )}
      {hasFleetMenu && (
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <RadioTower className={ICON_CLASS} aria-hidden="true" />
            Fleet
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {fleetEligible && (
              <>
                <ContextMenuItem onSelect={() => onAction("fleet-toggle")}>
                  {isArmed ? (
                    <Radio className={ICON_CLASS} aria-hidden="true" />
                  ) : (
                    <RadioTower className={ICON_CLASS} aria-hidden="true" />
                  )}
                  {isArmed ? "Remove from fleet" : "Add to fleet"}
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => onAction("fleet-arm-worktree")}>
                  <RadioTower className={ICON_CLASS} aria-hidden="true" />
                  Arm all in this worktree
                </ContextMenuItem>
                {isArmed && fleetSize >= 2 && (
                  <ContextMenuItem onSelect={() => onAction("fleet-clear")}>
                    <Radio className={ICON_CLASS} aria-hidden="true" />
                    Clear fleet
                  </ContextMenuItem>
                )}
                {hasRunItems && <ContextMenuSeparator />}
              </>
            )}
            {canSnooze && (
              <ContextMenuSub>
                <ContextMenuSubTrigger>
                  <Clock className={ICON_CLASS} aria-hidden="true" />
                  Snooze
                </ContextMenuSubTrigger>
                <ContextMenuSubContent>
                  {AGENT_SNOOZE_DURATION_OPTIONS.map((option) => (
                    <ContextMenuItem key={option} onSelect={() => handleSnooze(option)}>
                      <Clock className={ICON_CLASS} aria-hidden="true" />
                      {AGENT_SNOOZE_LABEL[option]}
                    </ContextMenuItem>
                  ))}
                  {/* Only once there is something to lift. An always-present
                      "Wake now" would be a no-op the user has to read past on
                      every run that was never snoozed. */}
                  {isSnoozed && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem onSelect={handleUnsnooze}>
                        <Bell className={ICON_CLASS} aria-hidden="true" />
                        Wake now
                      </ContextMenuItem>
                    </>
                  )}
                </ContextMenuSubContent>
              </ContextMenuSub>
            )}
            {/* One label whatever the state: the dialog's own title says whether
                it is a new park or an edit. Unpark sits beside it only once there
                is a park to lift — the discoverable inverse that lets parking
                skip a confirm. */}
            {canPark && (
              <ContextMenuItem onSelect={onRequestPark}>
                <CirclePause className={ICON_CLASS} aria-hidden="true" />
                Park…
              </ContextMenuItem>
            )}
            {isParked && (
              <ContextMenuItem onSelect={handleUnpark}>
                <Bell className={ICON_CLASS} aria-hidden="true" />
                Unpark
              </ContextMenuItem>
            )}
            {hasReadMark && (
              <ContextMenuItem onSelect={handleToggleHandBackRead}>
                {handBackState === "unseen" ? (
                  <MailOpen className={ICON_CLASS} aria-hidden="true" />
                ) : (
                  <Mail className={ICON_CLASS} aria-hidden="true" />
                )}
                {handBackState === "unseen" ? "Mark as read" : "Mark as unread"}
              </ContextMenuItem>
            )}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      {showWhenDone && (
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <FlagTriangleRight className={ICON_CLASS} aria-hidden="true" />
            When done
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {/* Each pick acts, the current one too: picking it again renews
                the agent's instruction. */}
            <ContextMenuRadioGroup value={whenDone}>
              {WHEN_DONE_ROWS.map((row) => (
                <ContextMenuRadioItem
                  key={row.choice}
                  value={row.choice}
                  onSelect={() => onAction(`when-done:${row.choice}`)}
                >
                  {row.label}
                </ContextMenuRadioItem>
              ))}
            </ContextMenuRadioGroup>
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      <ContextMenuSeparator />
    </>
  );
}

/**
 * The session itself: Restart and a paused session's way out a click away, and
 * the rest of its upkeep (redraw, presets, input and dictation locks,
 * hand-over) behind one Session submenu.
 */
export function TerminalSessionMenuItems({
  terminalId,
  terminalPty,
  hasPty,
  canResetModes,
  isPaused,
  isInputLocked,
  isVoiceLockedHere,
  canDictateHere,
  resend,
  liveRecentVoiceTargets,
  orchestratorCandidateIds,
  onRequestHandOver,
  onRequestRestartOnPreset,
  onRequestRestartOnAccount,
  onAction,
}: {
  terminalId: string;
  terminalPty: PtyPanelData | undefined;
  hasPty: boolean;
  /** A live screen to reset: hidden once the process exits or while restore holds the pane. */
  canResetModes: boolean;
  isPaused: boolean;
  isInputLocked: boolean | undefined;
  isVoiceLockedHere: boolean;
  /** The pane has a composer to dictate into, so it can be taken as the lock (#14955). */
  canDictateHere: boolean;
  /** Resend last message (#16746), with why it can't go now; absent where it isn't offered. */
  resend?: { unavailableReason: string | undefined };
  liveRecentVoiceTargets: ReadonlyArray<{ panelId: string; label: string }>;
  orchestratorCandidateIds: readonly string[];
  onRequestHandOver: (orchestratorPaneId: string) => void;
  onRequestRestartOnPreset: (request: RestartOnPresetRequest) => void;
  onRequestRestartOnAccount: (request: RestartOnAccountRequest) => void;
  onAction: MenuActionHandler;
}) {
  return (
    <>
      {hasPty && (
        <ContextMenuItem onSelect={() => onAction("restart")}>
          <RotateCw className={ICON_CLASS} aria-hidden="true" />
          Restart terminal
        </ContextMenuItem>
      )}
      {isPaused && (
        <ContextMenuItem onSelect={() => onAction("force-resume")}>
          <Play className={ICON_CLASS} aria-hidden="true" />
          Force resume (paused)
        </ContextMenuItem>
      )}
      <ContextMenuSub>
        <ContextMenuSubTrigger>
          <SquareTerminal className={ICON_CLASS} aria-hidden="true" />
          Session
        </ContextMenuSubTrigger>
        <ContextMenuSubContent>
          {hasPty && (
            <ContextMenuItem onSelect={() => onAction("redraw")}>
              <RefreshCw className={ICON_CLASS} aria-hidden="true" />
              Redraw
            </ContextMenuItem>
          )}
          {canResetModes && (
            <ContextMenuItem onSelect={() => onAction("reset-modes")}>
              <RotateCcw className={ICON_CLASS} aria-hidden="true" />
              Reset terminal modes
            </ContextMenuItem>
          )}
          {terminalPty?.launchAgentId && !terminalPty.restoreRecovery && (
            <RestartOnPresetSubmenu
              agentId={terminalPty.launchAgentId}
              currentPresetId={terminalPty.agentPresetId}
              accountBound={terminalPty.agentAccountId !== undefined}
              onPick={(preset) =>
                onRequestRestartOnPreset({
                  terminalId,
                  terminalTitle: terminalPty.title,
                  agentWorking: terminalHasRunningAgentSession(terminalPty),
                  preset,
                })
              }
            />
          )}
          {terminalPty?.launchAgentId && !terminalPty.restoreRecovery && (
            <RestartOnAccountSubmenu
              agentId={terminalPty.launchAgentId}
              currentAccountId={terminalPty.agentAccountId}
              currentPresetId={terminalPty.agentPresetId}
              onPick={(account) =>
                onRequestRestartOnAccount({
                  terminalId,
                  terminalTitle: terminalPty.title,
                  agentWorking: terminalHasRunningAgentSession(terminalPty),
                  account,
                })
              }
            />
          )}
          {/* Redraw always heads the group when there is a PTY; without one the
              preset row may draw nothing, so no separator to strand. */}
          {hasPty && <ContextMenuSeparator />}
          {resend && (
            <ContextMenuItem
              disabled={resend.unavailableReason !== undefined}
              onSelect={() => onAction("resend-last-message")}
              // The reason beside it is decoration, so it is part of the name.
              aria-label={
                resend.unavailableReason === undefined
                  ? undefined
                  : `Resend last message, ${resend.unavailableReason}`
              }
            >
              <RefreshCw className={ICON_CLASS} aria-hidden="true" />
              Resend last message
              {resend.unavailableReason !== undefined && (
                <ContextMenuMeta>{resend.unavailableReason}</ContextMenuMeta>
              )}
            </ContextMenuItem>
          )}
          <ContextMenuCheckboxItem
            checked={isInputLocked ?? false}
            onSelect={() => onAction("toggle-input-lock")}
          >
            Lock input
          </ContextMenuCheckboxItem>
          {(isVoiceLockedHere || canDictateHere) && (
            <ContextMenuCheckboxItem
              checked={isVoiceLockedHere}
              onSelect={() =>
                onAction(isVoiceLockedHere ? "voice-unlock-target" : "voice-lock-target")
              }
            >
              Lock dictation to this panel
            </ContextMenuCheckboxItem>
          )}
          {hasPty && liveRecentVoiceTargets.length > 0 && (
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <Mic className={ICON_CLASS} aria-hidden="true" />
                Recent dictation targets
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {liveRecentVoiceTargets.map((target) => (
                  <ContextMenuItem
                    key={target.panelId}
                    onSelect={() => onAction(`recall-voice-target:${target.panelId}`)}
                  >
                    <Mic className={ICON_CLASS} aria-hidden="true" />
                    {target.label}
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          {hasPty && (
            <TerminalHandOverMenuItems
              terminalId={terminalId}
              candidateIds={orchestratorCandidateIds}
              onRequestHandOver={onRequestHandOver}
            />
          )}
        </ContextMenuSubContent>
      </ContextMenuSub>
    </>
  );
}

/** Naming and lifetime: rename, duplicate, the kind's own entries, trash and kill. */
export function TerminalIdentityMenuItems({
  terminalId,
  canDuplicate,
  pluginMenuItems,
  kindOwnedItems,
  onAction,
}: {
  /** The id MCP tools address this panel by, offered raw beside its info. */
  terminalId: string;
  canDuplicate: boolean;
  pluginMenuItems: readonly PluginPanelMenuItem[];
  /** The kind's tour and its plugin's own entries, after its `menu` items. */
  kindOwnedItems: React.ReactNode;
  onAction: MenuActionHandler;
}) {
  return (
    <>
      <ContextMenuItem onSelect={() => onAction("rename")}>
        <Pencil className={ICON_CLASS} aria-hidden="true" />
        Rename
      </ContextMenuItem>
      {/* A PTY-backed plugin kind has no duplicate recipe. */}
      {canDuplicate && (
        <ContextMenuItem onSelect={() => onAction("duplicate")}>
          <CopyPlus className={ICON_CLASS} aria-hidden="true" />
          Duplicate
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => onAction("view-info")}>
        <Info className={ICON_CLASS} aria-hidden="true" />
        View terminal info
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={() => copyTerminalId(terminalId)}
        data-testid="terminal-copy-id"
      >
        <Copy className={ICON_CLASS} aria-hidden="true" />
        Copy terminal ID
        <ContextMenuMeta className="font-mono">…{terminalIdTail(terminalId)}</ContextMenuMeta>
      </ContextMenuItem>
      {/* A PTY-backed plugin kind's own entries, above its tour and
              settings as on the generic list (#13213). */}
      {pluginMenuItems.map((item) => (
        <ContextMenuItem
          key={item.actionId}
          onSelect={() => onAction(pluginMenuCommandId(item.actionId))}
        >
          <Puzzle className={ICON_CLASS} aria-hidden="true" />
          {item.label}
        </ContextMenuItem>
      ))}
      {kindOwnedItems}
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => onAction("trash")}>
        <Trash2 className={ICON_CLASS} aria-hidden="true" />
        Trash
      </ContextMenuItem>
      <ContextMenuItem destructive onSelect={() => onAction("kill")}>
        <OctagonX className={ICON_CLASS} aria-hidden="true" />
        Kill terminal…
      </ContextMenuItem>
    </>
  );
}
