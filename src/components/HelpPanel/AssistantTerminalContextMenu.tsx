import { lazy, Suspense, useRef, useState, type ComponentType, type ReactNode } from "react";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { useEscapeStack } from "@/hooks/useEscapeStack";
import { systemClient } from "@/clients/systemClient";
import { peek as peekTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import { logWarn } from "@/utils/logger";
import type {
  AssistantTerminalMenuItemsProps,
  AssistantTerminalMenuOpening,
} from "./AssistantTerminalMenuItems";

// Loaded on first open: the rows reach the action, worktree and file-routing
// modules, which the panel needn't carry until someone right-clicks.
const loadMenuItems = () => import("./AssistantTerminalMenuItems");
type MenuItems = ComponentType<AssistantTerminalMenuItemsProps>;
const NoMenuItems: MenuItems = () => null;
// A chunk that won't load leaves the menu empty rather than failing the panel around it.
const LazyAssistantTerminalMenuItems = lazy((): Promise<{ default: MenuItems }> =>
  loadMenuItems().then(
    (m) => ({ default: m.AssistantTerminalMenuItems }),
    (error: unknown) => {
      logWarn("[Assistant] couldn't load the terminal menu", { error });
      return { default: NoMenuItems };
    }
  )
);
// Started as the pointer reaches the terminal, as the menu primitive's own chunk
// is, so a right-click finds the rows ready rather than opening an empty menu.
const preloadMenuItems = () => {
  void loadMenuItems().catch(() => {});
};

/** One opening of the menu: what it read, and which opening it is. */
type OpenedOn = AssistantTerminalMenuOpening & { id: number };

function readOpening(id: number, terminalId: string, slot: number): OpenedOn {
  const service = peekTerminalService();
  const managed = service?.get(terminalId) ?? null;
  // Read now: xterm clears the selection on the next forwarded key, and the
  // hover ends as the pointer reaches the menu.
  return {
    id,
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
 * `live` is false while the session is launching, or the panel is hidden:
 * there is then no menu at all, and an open one closes. `ended` keeps only what still reads the screen, and the way to start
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
  // What an item chose, by the opening it was chosen in. It runs once that
  // opening's menu has closed and handed focus back, so a dialog it opens
  // records the terminal, not the vanishing item, as where focus returns; no
  // other opening can drop it, run it, or replace it.
  const pendingRef = useRef(new Map<number, () => void>());
  const nextOpeningRef = useRef(0);

  return (
    // Bubbles after the trigger: claiming the event first would keep the menu shut too.
    <div
      className="contents"
      onPointerEnter={live ? preloadMenuItems : undefined}
      onContextMenu={(event) => event.preventDefault()}
    >
      <ContextMenu
        open={isOpen}
        onOpenChange={(open) => {
          if (!open) {
            setOpenedOn(null);
            return;
          }
          nextOpeningRef.current += 1;
          setOpenedOn(readOpening(nextOpeningRef.current, terminalId, slot));
        }}
      >
        <ContextMenuTrigger asChild disabled={!live}>
          {children}
        </ContextMenuTrigger>
        {openedOn && (
          <ContextMenuContent
            data-testid="assistant-terminal-menu"
            onCloseAutoFocus={() => {
              const pending = pendingRef.current;
              const run = pending.get(openedOn.id);
              pending.delete(openedOn.id);
              if (run) setTimeout(run, 0);
            }}
          >
            <Suspense fallback={null}>
              <LazyAssistantTerminalMenuItems
                openedOn={openedOn}
                ended={ended}
                pasteLocked={pasteLocked || ended}
                canClearConversation={canClearConversation}
                cwd={cwd}
                defer={(run) => {
                  pendingRef.current.set(openedOn.id, run);
                }}
                onClearConversation={onClearConversation}
              />
            </Suspense>
          </ContextMenuContent>
        )}
      </ContextMenu>
    </div>
  );
}
