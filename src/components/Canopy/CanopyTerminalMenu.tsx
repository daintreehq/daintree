import { useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useMenuActionSource } from "@/components/ui/menu-source";
import { useEscapeStack } from "@/hooks/useEscapeStack";
import { TerminalSelectionMenuItems } from "@/components/Terminal/contextMenu/TerminalMenuItems";
import {
  runTerminalOutputMenuAction,
  type TerminalOutputMenuTarget,
} from "@/components/Terminal/contextMenu/terminalOutputMenuActions";

/** What the pointer and the selection held when the menu opened. */
export interface CanopyTerminalMenuState {
  selection: string;
  hoveredUrl: string | null;
  hoveredUrlPluginName: string | null;
}

/** The live view's side of its menu, for the xterm it has now. */
export interface CanopyTerminalMenuHandle extends TerminalOutputMenuTarget {
  /** Read as the menu opens: the hover ends once the pointer reaches the menu. */
  read(): CanopyTerminalMenuState;
  copy(text: string): void;
  /** Copies the selection cleaned, or `captured` cleaned when the selection has changed since. */
  copyClean(captured: string): void;
  paste(): void;
  /** Draws the screen again from a fresh snapshot of the run. */
  redraw(): void;
  /**
   * Back to the terminal once the menu has closed, unless the keyboard went to
   * something else: a right-click lands where nothing takes focus, and the menu
   * would otherwise hand it to whatever had it before, a row of the list.
   */
  refocus(): void;
}

/**
 * Rows a host of the live view adds after the output items: the global
 * assistant's (#18451). Canopy's own view adds none.
 */
export interface CanopyTerminalMenuExtras {
  /** Paste would be refused: this window doesn't hold the run's input. */
  pasteLocked?: boolean;
  /**
   * Rendered as the menu opens. `defer` runs an action once the menu has
   * closed and the terminal has the keyboard back; `redraw` reopens the view.
   */
  render(menu: { defer: (run: () => void) => void; redraw: () => void }): ReactNode;
}

/**
 * The grid terminal's menu of what is in the output — copy, paste, and the
 * link, file or folder under the pointer — on Canopy's live view. The pane's
 * own management (move, fleet, restart) stays with the pane.
 */
export function CanopyTerminalMenu({
  handle,
  extras,
  children,
}: {
  handle: RefObject<CanopyTerminalMenuHandle | null>;
  extras?: CanopyTerminalMenuExtras;
  children: ReactNode;
}) {
  const [state, setState] = useState<CanopyTerminalMenuState | null>(null);
  // Held here so Escape closes the menu, not the panel around it: a panel's own
  // Escape is taken at window capture, before Radix would see the key.
  const [open, setOpen] = useState(false);
  useEscapeStack(open, () => setOpen(false));
  // What an item opens waits for the menu to close and the terminal to have
  // the keyboard again: a dialog opened sooner records the vanishing item as
  // where to hand focus back, and the menu's own restore takes it from the dialog.
  // Kept by the opening it was chosen in, so another opening can't replace it;
  // one whose close never reaches the hook (reopened as it closed) is dropped.
  const pendingRef = useRef(new Map<number, () => void>());
  const nextOpeningRef = useRef(0);
  const [openingId, setOpeningId] = useState(0);
  return (
    <ContextMenu open={open} onOpenChange={setOpen}>
      <ContextMenuTrigger
        asChild
        onContextMenu={() => {
          nextOpeningRef.current += 1;
          setOpeningId(nextOpeningRef.current);
          setState(handle.current?.read() ?? null);
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        data-canopy-terminal-menu=""
        // After the menu's own restore, so it settles what that left.
        onCloseAutoFocus={() => {
          const pending = pendingRef.current;
          const run = pending.get(openingId);
          for (const id of [...pending.keys()]) if (id <= openingId) pending.delete(id);
          setTimeout(() => {
            handle.current?.refocus();
            run?.();
          }, 0);
        }}
      >
        <CanopyTerminalMenuItems
          state={state}
          handle={handle}
          extras={extras}
          defer={(run) => {
            pendingRef.current.set(openingId, run);
          }}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function CanopyTerminalMenuItems({
  state,
  handle,
  extras,
  defer,
}: {
  state: CanopyTerminalMenuState | null;
  handle: RefObject<CanopyTerminalMenuHandle | null>;
  extras: CanopyTerminalMenuExtras | undefined;
  defer: (run: () => void) => void;
}) {
  const source = useMenuActionSource();
  const onAction = (actionId: string) => {
    const current = handle.current;
    if (!current) return;
    // A link's own copy needs no project window, which the Canopy window isn't.
    if (actionId.startsWith("copy-link:")) {
      current.copy(actionId.slice("copy-link:".length));
      return;
    }
    if (actionId === "copy") {
      if (state?.selection) current.copy(state.selection);
      return;
    }
    if (actionId === "copy-clean") {
      if (state?.selection) current.copyClean(state.selection);
      return;
    }
    if (actionId === "paste") {
      current.paste();
      return;
    }
    defer(() => runTerminalOutputMenuAction(actionId, current, source));
  };
  const extraRows = extras?.render({ defer, redraw: () => handle.current?.redraw() });
  return (
    <>
      <TerminalSelectionMenuItems
        hasSelection={Boolean(state?.selection)}
        pasteLocked={extras?.pasteLocked}
        hoveredUrl={state?.hoveredUrl ?? null}
        hoveredUrlPluginName={state?.hoveredUrlPluginName ?? null}
        // Files open in the viewer and panels of a project window: the Canopy
        // window has neither, so no file is offered.
        hoveredFilePath={null}
        hoveredFileKind={null}
        hoveredFileScope={null}
        selectionFilePath={null}
        separatorAfter={false}
        onOpenInFileBrowser={noFileBrowser}
        onAction={onAction}
      />
      {extraRows && (
        <>
          <ContextMenuSeparator />
          {extraRows}
        </>
      )}
    </>
  );
}

function noFileBrowser() {}
