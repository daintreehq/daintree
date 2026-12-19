import { Copy, Eraser, RefreshCw, RotateCcw } from "lucide-react";
import {
  ContextMenuItem,
  ContextMenuMeta,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import { useMenuActionSource, type MenuActionSourceValue } from "@/components/ui/menu-source";
import { TerminalSelectionMenuItems } from "@/components/Terminal/contextMenu/TerminalMenuItems";
import { ICON_CLASS } from "@/components/Terminal/contextMenu/menuShared";
import {
  activateCapturedLink,
  openTerminalPathInFileBrowser,
  runTerminalOutputMenuAction,
} from "@/components/Terminal/contextMenu/terminalOutputMenuActions";
import { useSidebarWorktreeOrder } from "@/hooks/useSidebarWorktreeOrder";
import { actionService } from "@/services/ActionService";
import { resolveSelectedFilePath } from "@/services/terminal/filePathDetection";
import { peek as peekTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import type { TerminalLink } from "@/services/terminal/types";
import { copyTerminalId, terminalIdTail } from "@/lib/terminalIdCopy";
import { resolveWorktreePathScope } from "@shared/utils/path";

/** What the pointer and the selection held when the menu opened, and the run it opened on. */
export interface AssistantTerminalMenuOpening {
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

export interface AssistantTerminalMenuItemsProps {
  openedOn: AssistantTerminalMenuOpening;
  cwd: string;
  ended: boolean;
  pasteLocked: boolean;
  canClearConversation: boolean;
  defer: (run: () => void) => void;
  onClearConversation: (slot: number, terminalId: string) => void;
}

/** The project assistant terminal menu's rows, for the opening it was handed. */
export function AssistantTerminalMenuItems({
  openedOn,
  cwd,
  ended,
  pasteLocked,
  canClearConversation,
  defer,
  onClearConversation,
}: AssistantTerminalMenuItemsProps) {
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
