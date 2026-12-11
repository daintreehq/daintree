import { useRef, useState, type ReactNode } from "react";
import { Copy, Eraser, RefreshCw, RotateCcw } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuMeta,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useMenuActionSource, type MenuActionSourceValue } from "@/components/ui/menu-source";
import { TerminalSelectionMenuItems } from "@/components/Terminal/contextMenu/TerminalMenuItems";
import { ICON_CLASS } from "@/components/Terminal/contextMenu/menuShared";
import {
  activateCapturedLink,
  openTerminalPathInFileBrowser,
  runTerminalOutputMenuAction,
} from "@/components/Terminal/contextMenu/terminalOutputMenuActions";
import { useEscapeStack } from "@/hooks/useEscapeStack";
import { useSidebarWorktreeOrder } from "@/hooks/useSidebarWorktreeOrder";
import { systemClient } from "@/clients/systemClient";
import { actionService } from "@/services/ActionService";
import { resolveSelectedFilePath } from "@/services/terminal/filePathDetection";
import { peek as peekTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import type { TerminalLink } from "@/services/terminal/types";
import { copyTerminalId, terminalIdTail } from "@/lib/terminalIdCopy";
import { resolveWorktreePathScope } from "@shared/utils/path";

/** What the pointer and the selection held when the menu opened, and the run it opened on. */
interface OpenedOn {
  terminalId: string;
  slot: number;
  selection: string;
  hoveredLink: TerminalLink | null;
  hoveredUrl: string | null;
  hoveredUrlPluginName: string | null;
  hoveredFilePath: string | null;
  hoveredFileKind: "file" | "directory" | null;
  homeDir: string | undefined;
}

function readOpening(terminalId: string, slot: number): OpenedOn {
  const service = peekTerminalService();
  const managed = service?.get(terminalId) ?? null;
  // Read now: xterm clears the selection on the next forwarded key, and the
  // hover ends as the pointer reaches the menu.
  return {
    terminalId,
    slot,
    selection: managed?.terminal?.getSelection() ?? "",
    hoveredLink: managed?.hoveredLink ?? null,
    hoveredUrl: managed ? (service?.getHoveredLinkText(terminalId) ?? null) : null,
    hoveredUrlPluginName: managed ? (service?.getHoveredLinkPluginName(terminalId) ?? null) : null,
    hoveredFilePath: managed ? (service?.getHoveredFilePath(terminalId) ?? null) : null,
    hoveredFileKind: managed ? (service?.getHoveredFileKind(terminalId) ?? null) : null,
    homeDir: systemClient.getCachedHomeDir(),
  };
}

/**
 * The project assistant's terminal menu (#18451): the grid terminal's output
 * items, its screen repairs, Clear conversation and the terminal's id. The
 * lane's lifecycle beyond that stays in the header and the session strip, and
 * nothing of the grid's (fleet, layout, rename, trash, kill) is offered.
 *
 * Every item acts on the run the menu opened on. Opening on another lane, or
 * that lane's run being replaced, closes the menu, and Clear conversation
 * asks about that run only: a successor in its slot is left alone.
 *
 * `live` is false while the session is launching: there is then no menu at
 * all. `ended` keeps only what still reads the screen, and the way to start
 * over. The trigger stays mounted either way, so the terminal under it never
 * remounts, and the native edit menu (whose Cut and Select all would act on
 * xterm's helper textarea) never opens over it.
 */
export function AssistantTerminalContextMenu({
  terminalId,
  slot,
  cwd,
  live,
  ended,
  pasteLocked,
  canClearConversation,
  onClearConversation,
  children,
}: {
  terminalId: string;
  slot: number;
  /** Where a relative path selected in the output resolves from. */
  cwd: string;
  live: boolean;
  ended: boolean;
  pasteLocked: boolean;
  canClearConversation: boolean;
  /** Asks as the header's Clear conversation does, for the run named. */
  onClearConversation: (slot: number, terminalId: string) => void;
  children: ReactNode;
}) {
  const [openedOn, setOpenedOn] = useState<OpenedOn | null>(null);
  if (
    openedOn !== null &&
    (openedOn.terminalId !== terminalId || openedOn.slot !== slot || !live)
  ) {
    setOpenedOn(null);
  }
  const isOpen = openedOn !== null;
  useEscapeStack(isOpen, () => setOpenedOn(null));
  // Runs once the menu has closed and handed focus back, so a dialog it opens
  // records the terminal, not the vanishing item, as where focus returns.
  const pendingRef = useRef<(() => void) | null>(null);

  return (
    // Bubbles after the trigger: claiming the event first would keep the menu shut too.
    <div className="contents" onContextMenu={(event) => event.preventDefault()}>
      <ContextMenu
        open={isOpen}
        onOpenChange={(open) => {
          if (!open) {
            setOpenedOn(null);
            return;
          }
          pendingRef.current = null;
          setOpenedOn(readOpening(terminalId, slot));
        }}
      >
        <ContextMenuTrigger asChild disabled={!live}>
          {children}
        </ContextMenuTrigger>
        {openedOn && (
          <ContextMenuContent
            data-testid="assistant-terminal-menu"
            onCloseAutoFocus={() =>
              setTimeout(() => {
                const run = pendingRef.current;
                pendingRef.current = null;
                run?.();
              }, 0)
            }
          >
            <AssistantTerminalMenuItems
              openedOn={openedOn}
              ended={ended}
              pasteLocked={pasteLocked || ended}
              canClearConversation={canClearConversation}
              cwd={cwd}
              defer={(run) => {
                pendingRef.current = run;
              }}
              onClearConversation={onClearConversation}
            />
          </ContextMenuContent>
        )}
      </ContextMenu>
    </div>
  );
}

function AssistantTerminalMenuItems({
  openedOn,
  cwd,
  ended,
  pasteLocked,
  canClearConversation,
  defer,
  onClearConversation,
}: {
  openedOn: OpenedOn;
  cwd: string;
  ended: boolean;
  pasteLocked: boolean;
  canClearConversation: boolean;
  defer: (run: () => void) => void;
  onClearConversation: (slot: number, terminalId: string) => void;
}) {
  const source: MenuActionSourceValue = useMenuActionSource();
  // Only while open: the file browser row needs to know which worktree a path is in.
  const worktrees = useSidebarWorktreeOrder({ enabled: true });
  const { terminalId, slot } = openedOn;
  const selectionFilePath = openedOn.selection
    ? (resolveSelectedFilePath(openedOn.selection, cwd, openedOn.homeDir)?.absolutePath ?? null)
    : null;
  const hoveredFileScope = openedOn.hoveredFilePath
    ? resolveWorktreePathScope(openedOn.hoveredFilePath, worktrees)
    : null;

  const onAction = (actionId: string) => {
    if (
      runTerminalOutputMenuAction(
        actionId,
        {
          openHoveredLink: () => {
            if (openedOn.hoveredLink) activateCapturedLink(openedOn.hoveredLink);
          },
          openLink: (...args) => peekTerminalService()?.openLink(terminalId, ...args),
        },
        source
      )
    ) {
      return;
    }
    if (actionId === "copy" || actionId === "copy-clean" || actionId === "paste") {
      const id =
        actionId === "copy"
          ? "terminal.copy"
          : actionId === "copy-clean"
            ? "terminal.copyClean"
            : "terminal.paste";
      void actionService.dispatch(id, { terminalId }, { source });
    }
  };

  return (
    <>
      <TerminalSelectionMenuItems
        hasSelection={openedOn.selection !== ""}
        pasteLocked={pasteLocked}
        hoveredUrl={openedOn.hoveredUrl}
        hoveredUrlPluginName={openedOn.hoveredUrlPluginName}
        hoveredFilePath={openedOn.hoveredFilePath}
        hoveredFileKind={openedOn.hoveredFileKind}
        hoveredFileScope={hoveredFileScope}
        selectionFilePath={selectionFilePath}
        copyCleanKeybinding="terminal.copyClean"
        onOpenInFileBrowser={(scope, path, kind) =>
          openTerminalPathInFileBrowser(scope, path, kind, source)
        }
        onAction={onAction}
        separatorAfter={!ended || canClearConversation}
      />
      {!ended && (
        <>
          <ContextMenuItem
            onSelect={() =>
              void actionService.dispatch("terminal.redraw", { terminalId }, { source })
            }
          >
            <RefreshCw className={ICON_CLASS} aria-hidden="true" />
            Redraw
          </ContextMenuItem>
          <ContextMenuItem
            // With an agent running the action asks first, and its confirm
            // records the terminal as where focus goes back.
            onSelect={() =>
              defer(
                () => void actionService.dispatch("terminal.resetModes", { terminalId }, { source })
              )
            }
          >
            <RotateCcw className={ICON_CLASS} aria-hidden="true" />
            Reset terminal modes
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      {canClearConversation && (
        <ContextMenuItem
          destructive
          onSelect={() => defer(() => onClearConversation(slot, terminalId))}
        >
          <Eraser className={ICON_CLASS} aria-hidden="true" />
          Clear conversation
        </ContextMenuItem>
      )}
      {/* Only a running session's terminal is one MCP can address (#18308). */}
      {!ended && (
        <>
          {canClearConversation && <ContextMenuSeparator />}
          <ContextMenuItem
            onSelect={() => copyTerminalId(terminalId)}
            data-testid="assistant-terminal-copy-id"
          >
            <Copy className={ICON_CLASS} aria-hidden="true" />
            Copy terminal ID
            <ContextMenuMeta className="font-mono">…{terminalIdTail(terminalId)}</ContextMenuMeta>
          </ContextMenuItem>
        </>
      )}
    </>
  );
}
