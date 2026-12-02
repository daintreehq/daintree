import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { PanelTop, RotateCw } from "lucide-react";
import { usePanelStore } from "@/store/panelStore";
import { usePanelDialogStore } from "@/store/panelDialogStore";
import {
  getPanelKindDefinitionsSnapshot,
  subscribeToPanelKindDefinitions,
} from "@/panels/registry";
import { AppDialog, type DialogSize } from "@/components/ui/AppDialog";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { buildPanelProps } from "@/utils/panelProps";
import { actionService } from "@/services/ActionService";
import { consultPanelCloseGuards } from "@/services/panelCloseGuard";
import {
  GENERIC_PANEL_RELOAD_ACTION_ID,
  canReloadPanelKind,
} from "@/components/Panel/genericPanelMenu";

/**
 * Presents panels as modal dialogs — the third presentation alongside
 * `GridPanel` and `DockedPanel`.
 *
 * Each panel is a normal registry record at `location: "dialog"`, so its kind's
 * component renders here unmodified rather than being duplicated as a bespoke
 * modal. `AppDialog` owns the surface, focus trap, Escape handling, and focus
 * restore; `ContentPanel` suppresses its own header for this location so the
 * title and close control aren't drawn twice.
 *
 * Every entry in the stack stays mounted, not just the top one: a dialog panel
 * can open another (the review hub drills into a per-file diff), and unmounting
 * the parent to show the child would discard all of the parent's local state
 * (#11243). Only the topmost frame is focused.
 *
 * Lifecycle is owned by the store, not by this component's effects: React 19
 * StrictMode double-invokes effects in dev, which would destroy and recreate
 * the panel record on mount.
 */
export function PanelDialogHost() {
  const dialogStack = usePanelDialogStore((state) => state.dialogStack);

  if (dialogStack.length === 0) return null;

  return (
    <>
      {dialogStack.map((panelId, index) => (
        <PanelDialogFrame
          key={panelId}
          panelId={panelId}
          // The base frame keeps the standard modal layer; anything layered on
          // top needs the nested tier or it would paint under its own parent.
          isNested={index > 0}
          isTop={index === dialogStack.length - 1}
        />
      ))}
    </>
  );
}

function PanelDialogFrame({
  panelId,
  isNested,
  isTop,
}: {
  panelId: string;
  isNested: boolean;
  isTop: boolean;
}) {
  const requestSeq = usePanelDialogStore((state) => state.requestSeq);
  const closePanelDialogById = usePanelDialogStore((state) => state.closePanelDialogById);
  const promoteToGrid = usePanelDialogStore((state) => state.promoteToGrid);
  const reconcileRemovedPanel = usePanelDialogStore((state) => state.reconcileRemovedPanel);
  // Chosen by whoever opened the frame (a plugin's `panel.openPluginPanel`
  // `size`); every other opener keeps the host's default surface.
  const size = usePanelDialogStore(
    useCallback((state) => state.dialogFrames[panelId]?.size ?? DEFAULT_DIALOG_SIZE, [panelId])
  );

  // Keyed read, not a subscription to the whole `panelsById` map: that map
  // churns on every panel update and would re-render the dialog with it.
  const panel = usePanelStore(useCallback((state) => state.panelsById[panelId], [panelId]));

  // A dialog-hosted panel with a close guard (unsaved plugin work) asks first;
  // the store's own close path stays unguarded for bulk and teardown callers.
  const handleClose = useCallback(() => {
    void consultPanelCloseGuards([panelId]).then((proceed) => {
      if (proceed) closePanelDialogById(panelId);
    });
  }, [closePanelDialogById, panelId]);

  const handlePromote = useCallback(() => {
    // A refused promotion (panel limit reached) leaves the dialog open and
    // surfaces its own notification from the store action.
    promoteToGrid();
  }, [promoteToGrid]);

  // Reconcile a pointer whose record was removed elsewhere (worktree teardown,
  // a bulk action). This only clears a dangling id — it never creates or
  // destroys the panel, so StrictMode's double invoke is harmless.
  useEffect(() => {
    if (!panel) reconcileRemovedPanel(panelId);
  }, [panelId, panel, reconcileRemovedPanel]);

  // Above the early returns below — hooks cannot be conditional. Subscribing
  // here is what lets a dialog whose plugin kind registers late resolve to its
  // real component instead of staying blank forever (#11636); the lookup reads
  // this snapshot rather than calling `getPanelKindDefinition` separately,
  // which React Compiler would cache keyed only on the kind.
  const definitions = useSyncExternalStore(
    subscribeToPanelKindDefinitions,
    getPanelKindDefinitionsSnapshot
  );

  // The same builder the grid and dock hosts use, so a field those hosts hand
  // the kind's component can't be silently dropped here — the persisted
  // `extensionState` and its version were, which mounted dialog-hosted plugin
  // views on an empty bag and skipped their version refusal (#12608).
  const panelProps = useMemo(() => {
    if (!panel) return null;
    return buildPanelProps({
      terminal: panel,
      isFocused: isTop,
      overrides: {
        location: "dialog" as const,
        onFocus: noop,
        onClose: handleClose,
      },
    });
  }, [panel, isTop, handleClose]);

  const handleReload = useCallback(() => {
    void actionService.dispatch(GENERIC_PANEL_RELOAD_ACTION_ID, { panelId }, { source: "user" });
  }, [panelId]);

  if (!panel || !panelProps) return null;

  const kind = panel.kind ?? "terminal";
  const definition = definitions[kind];
  if (!definition) return null;

  const PanelComponent = definition.component;
  // The dialog has no overflow menu, so the one panel command a hosted plugin
  // view needs from its header sits here directly (#12611).
  const canReload = !definition.hasPty && canReloadPanelKind(kind);

  return (
    <AppDialog
      isOpen={true}
      onClose={handleClose}
      size={size}
      maxHeight="max-h-[85vh]"
      // Full-height kinds pin the surface at the max rather than sizing to
      // content, so the dialog doesn't grow and shrink as the tree loads.
      // Another kind pins it while it shows a surface that fills whatever it is
      // given (`data-dialog-fill`, a file's zoomable image), which has no
      // content height of its own to size the dialog by.
      className={definition.dialogFullHeight ? "h-[85vh]" : "has-[[data-dialog-fill]]:h-[85vh]"}
      zIndex={isNested ? "nested" : "modal"}
      data-testid="panel-dialog"
    >
      <AppDialog.Header>
        <AppDialog.Title>{panel.title}</AppDialog.Title>
        <div className="flex items-center gap-1 self-start">
          {/* Promotion always targets the topmost dialog, so it is only offered
              there — a suspended parent's button would move the wrong panel. */}
          {canReload && (
            <Button
              variant="ghost"
              size="sm"
              onClick={handleReload}
              data-testid="panel-dialog-reload"
            >
              <RotateCw className="h-3.5 w-3.5" />
              Reload panel
            </Button>
          )}
          {isTop && (
            <Button
              variant="ghost"
              size="sm"
              onClick={handlePromote}
              data-testid="panel-dialog-open-as-panel"
            >
              <PanelTop className="h-3.5 w-3.5" />
              Open as panel
            </Button>
          )}
          <AppDialog.CloseButton />
        </div>
      </AppDialog.Header>
      {/* A plain element, not `AppDialog.Body`/`BodyScroll`: a hosted panel
          fills the dialog edge to edge and wants none of the dialog column.
          Both body variants reserve a scrollbar gutter, and `scrollbar-gutter`
          reserves its space on an `overflow: hidden` box too — so cancelling
          their padding would still leave the reservation behind as dead inset
          down both sides of the panel. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ErrorBoundary
          variant="component"
          componentName={`PanelDialog:${panel.kind ?? "terminal"}`}
          resetKeys={[requestSeq]}
        >
          <PanelComponent {...panelProps} />
        </ErrorBoundary>
      </div>
    </AppDialog>
  );
}

const DEFAULT_DIALOG_SIZE: DialogSize = "6xl";

// Focus inside a dialog is owned by AppDialog's trap; the panel's grid focus
// pointer must not move, so `onFocus` is intentionally inert here.
function noop() {}
