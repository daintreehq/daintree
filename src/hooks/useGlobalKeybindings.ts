import { useEffect, useSyncExternalStore } from "react";
import {
  combosFieldsEqual,
  keybindingService,
  normalizeKeyForBinding,
} from "../services/KeybindingService";
import { actionService } from "../services/ActionService";
import { logError } from "@/utils/logger";
import { isMac } from "@/lib/platform";
import { dispatchEscape, hasHandlers } from "@/lib/escapeStack";
import { ESCAPE_BACKSTOP_DIALOG_ATTR } from "@/lib/dialogEscapeBackstop";
import { nestedLayerOwnsEscape } from "@/lib/pluginManagerEscape";
import { isInPaneDialog } from "@/lib/paneDialog";
import { hasAppModal } from "@/lib/appModal";
import { isTerminalReservedKey } from "@/services/terminalReservedKeys";
import { codeViewerOwnsKey } from "@/lib/codeViewerKeys";
import { CLOSE_OWNER_ATTR, requestOwnedClose } from "@/lib/closeRequest";
import { DICTATION_OWNER_ATTR } from "@/services/canopyReplyDictation";
import { buildKeybindingWhenContext } from "@/services/keybindingWhenContext";
import { usePluginContextKeyStore } from "@/store/pluginContextKeyStore";
import { usePaletteStore, usePanelStore } from "../store";
import { isStagedConfirmation } from "@/services/actions/confirmationStaged";
import { resolveInteractiveActionId } from "@/services/actions/resolveInteractiveActionId";
import { routeVoiceWaitKey } from "@/lib/voiceWaitKeys";
import { hasWaitingStopAndSend } from "@/services/voiceDraftSend";
import { isVoiceStartAction, noteVoiceShortcutKeydown } from "@/services/voiceRecordingRuntime";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { reportFileBrowserRefusal } from "@/lib/fileBrowserRefusal";
import {
  UNDO_CLOSE_ACTION_ID,
  isTextUndoKey,
  noteUndoCloseKeyPress,
  undoCloseTakesKey,
} from "@/services/terminal/undoCloseKey";

const COPY_CLEAN_ACTION_ID = "terminal.copyClean";
const MODIFIER_KEY_NAMES = new Set(["Meta", "Control", "Alt", "AltGraph", "Shift"]);

// The keys a surface that owns its own dictation (Canopy's reply) still lets
// through: stopping it, and stopping it with a send.
const DICTATION_KEYS = ["voiceInput.toggle", "voiceInput.stopAndSend"] as const;

function isDictationKey(actionId: string | undefined): boolean {
  return DICTATION_KEYS.some((key) => key === actionId);
}

/**
 * Whether this keystroke is one of the combos that triggers the action right
 * now. Reads every combo of an override (and every registered default), not
 * just the first, and skips chords: a single event can't complete one.
 */
function matchesTriggerCombo(e: KeyboardEvent, actionId: string): boolean {
  return keybindingService
    .getTriggerCombos(actionId)
    .some((combo) => !combo.includes(" ") && keybindingService.matchesEvent(e, combo));
}

/**
 * Canonical first-step combo of every chord (they all begin `Cmd+K`). Opening
 * this chord shows the command HUD; the service stores it in `eventToCombo`
 * form (`"Cmd+k"`), so compare with `combosFieldsEqual`, never `===`.
 */
export const COMMAND_HUD_PREFIX = "Cmd+K";

/**
 * Fired on `window` with the action id as `detail` when a direct Cmd+K
 * completion is refused because the command is disabled, so the HUD can move
 * its selection onto that row and bring its inline reason into view.
 */
export const COMMAND_HUD_BLOCKED_EVENT = "daintree:command-hud-blocked";

/**
 * Global keybinding handler that provides:
 * 1. Chord sequence support (e.g., Cmd+K Cmd+K)
 * 2. Priority-based resolution (scoped bindings override globals)
 * 3. Centralized handling to prevent multiple handlers firing
 *
 * This hook should be called once at the app root level.
 * It uses capture phase to intercept events before other handlers.
 */
export function useGlobalKeybindings(enabled: boolean = true): void {
  useEffect(() => {
    if (!enabled) return;

    // Region-focus bypass: let every combo currently bound to focusRegion
    // next/prev escape the editable/.xterm bailouts, even when the user has
    // rebound them away from the default F6 / Shift+F6 or given them several
    // combos. Match the full combo via matchesEvent so a Ctrl+F6 rebind doesn't
    // accidentally let bare F6 through.
    const isFocusRegionEvent = (e: KeyboardEvent): boolean =>
      matchesTriggerCombo(e, "nav.focusRegion.next") ||
      matchesTriggerCombo(e, "nav.focusRegion.prev");

    // The physical key whose press reopened a panel or copied clean text, while
    // it is held.
    let heldRepeatSwallowCode: string | null = null;

    const handler = (e: KeyboardEvent) => {
      // Skip repeat events. Held down, the undo-close key reopens once: its
      // repeats are swallowed too, or each would reach the field or the Edit
      // menu's Undo behind the panel it reopened. Copy clean text's likewise:
      // xterm would send each one as Alt+Ctrl+C, an interrupt.
      if (e.repeat) {
        if (heldRepeatSwallowCode !== null && e.code === heldRepeatSwallowCode) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      // A modifier pressed again while the key is still down (Shift let go and
      // retaken) is no new press of it; nor is leaving the window, which is
      // why a blur leaves this alone. Only a repeat of the same key reads it.
      if (!MODIFIER_KEY_NAMES.has(e.key)) heldRepeatSwallowCode = null;

      // A shortcut recorder owns every key, including the one it is recording.
      if (keybindingService.isCapturingShortcut()) return;

      // During IME composition, let the browser/IME own the event lifecycle.
      // keyCode 229 is Chromium's "Process" key signal during active composition
      // where isComposing may not yet be set on the first keydown.
      if (e.isComposing || e.keyCode === 229) return;

      // Enter and Escape for a dictated send still waiting are its own.
      if (routeVoiceWaitKey(e)) return;

      // Skip if user is typing in an input/textarea or editable content
      // Exception: allow shortcuts with modifiers (Cmd, Ctrl)
      const target = e.target as HTMLElement;

      // A surface that types to one terminal outside the grid (the canopy
      // panel's live view and its composer) keeps every shortcut but its own
      // toggle away from it: the rest act on the focused pane or the armed
      // fleet, neither of which is the terminal the user is typing to.
      // Close is the exception inside a surface that owns it (below), and so is
      // the dictation key inside one that routes it (Canopy's, to its reply).
      const isolated =
        typeof target.closest === "function" &&
        target.closest("[data-keybindings-isolated]") !== null;
      const ownsClose = isolated && target.closest(`[${CLOSE_OWNER_ATTR}]`) !== null;
      const ownsDictation = isolated && target.closest(`[${DICTATION_OWNER_ATTR}]`) !== null;
      // A send the stop-and-send key started, still waiting, takes that key
      // again wherever the keyboard is, a surface that keeps it out included.
      const skipsWaitingSend = isolated && hasWaitingStopAndSend();
      if (isolated) {
        // A chord begun outside is abandoned once the user types in here: the
        // keys are the terminal's, and the surface's own shortcuts are single.
        if (keybindingService.getPendingChord() !== null) keybindingService.clearPendingChord();
        // One keystroke only: a chord's first key would have to reach the
        // resolver, and with it every other binding the surface keeps out.
        const matches = (
          actionId: "canopy.toggle" | "terminal.close" | (typeof DICTATION_KEYS)[number]
        ) => matchesTriggerCombo(e, actionId);
        if (
          !matches("canopy.toggle") &&
          !(ownsDictation && DICTATION_KEYS.some(matches)) &&
          !(skipsWaitingSend && matches("voiceInput.stopAndSend")) &&
          !(ownsClose && matches("terminal.close"))
        ) {
          return;
        }
      }
      const isEditable =
        target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;

      const isInTerminal = target.closest(".xterm") !== null;

      // Get the normalized key to check if it's a modifier-only keypress
      const normalizedKey = normalizeKeyForBinding(e);
      const isModifierOnly = ["Meta", "Control", "Alt", "Shift"].includes(normalizedKey);

      // Don't process modifier-only keypresses
      if (isModifierOnly) return;

      // Dead-key keydowns (accent layout first-press, e.g. ´ on macOS Romance
      // layouts) emit `key === "Dead"` and aren't a valid chord step on any
      // layout. Bail entirely so they neither start nor clear a chord. The
      // exception is Cmd on macOS: Chromium's dead-key check ignores Command,
      // so Cmd+Alt+U, I and N report "Dead" on a US layout although nothing
      // composes, and normalizeKeyForBinding resolves them by physical key.
      if (e.key === "Dead" && !(e.metaKey && isMac())) return;

      // Handle Shift+F10 and ContextMenu key for panel context menus.
      // Must be checked before the editable/terminal bailouts below.
      // Respects user overrides — the keys route here only while they are still
      // among the action's current combos. Rebound or disabled, they fall
      // through to ordinary resolution, where whatever else holds them runs.
      // Target-guarded twice. A surface marked `data-row-menu` (the file
      // browser's tree, the worktree card's changed files, the Review Hub list,
      // the diff sidebar) routes these keys to its own row-level menu, and this
      // capture handler consuming them first would make that menu mouse-only.
      // An already-open menu is the second case: Radix portals its content to
      // `document.body`, outside every `data-row-menu` marker, so a repeat
      // press inside the open menu would otherwise fall through to here and
      // open the focused panel's menu on top of it.
      const isMenuKey =
        e.key === "ContextMenu" ||
        (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey);
      // Gated on isMenuKey: every keystroke passes through here, and these are
      // ancestor walks up to <html>.
      const ownsMenuKey =
        isMenuKey &&
        (target.closest("[data-row-menu]") !== null || target.closest('[role="menu"]') !== null);
      // A full stand-down, not just a skip of the branch below: these combos
      // are `terminal.contextMenu`'s own default bindings, so general
      // resolution further down would consume them all the same.
      if (isMenuKey && ownsMenuKey) return;
      if (
        isMenuKey &&
        // An isolated surface types to its own terminal: the focused grid
        // pane's menu is not what these keys mean there.
        !isolated &&
        matchesTriggerCombo(e, "terminal.contextMenu")
      ) {
        e.preventDefault();
        e.stopPropagation();
        const focusedId = usePanelStore.getState().focusedId;
        if (focusedId) {
          void actionService.dispatch(
            "terminal.contextMenu",
            { terminalId: focusedId },
            { source: "keybinding" }
          );
        }
        return;
      }

      // Escape cancels any pending chord — consume the event to prevent xterm leakage
      const pendingChord = keybindingService.getPendingChord();
      const hudPending =
        pendingChord !== null && combosFieldsEqual(pendingChord, COMMAND_HUD_PREFIX);
      const activePaletteId = usePaletteStore.getState().activePaletteId;
      // Both flags only gate Escape handling. They are whole-document scans, so
      // skip them for every other keystroke (all typing flows through here).
      const isEscape = e.key === "Escape";
      // A page's dialog blocks only its own pane, so it owns Escape only from
      // inside (#15037): elsewhere, Escape does what it would without it.
      const inPaneDialog = isEscape && isInPaneDialog(target);
      const hasModalDialog = isEscape && (hasAppModal() || inPaneDialog);
      const hasDialogBackstop =
        isEscape && document.querySelector(`[${ESCAPE_BACKSTOP_DIALOG_ATTR}]`) !== null;
      // The command HUD's search input is the active typing surface while the
      // Cmd+K chord is pending AND focus sits inside the HUD.
      const insideHud = hudPending && target.closest("[data-command-hud]") != null;

      // A second Cmd+K closes the command HUD (toggle) rather than starting a
      // fresh chord. Cmd+K Cmd+K is intentionally reserved for this close
      // toggle — no chord binds it (terminal.killAll stays reachable from the
      // command palette).
      if (hudPending && keybindingService.matchesEvent(e, COMMAND_HUD_PREFIX)) {
        e.preventDefault();
        e.stopPropagation();
        keybindingService.clearPendingChord();
        return;
      }

      // A direct completion (Cmd+K then Cmd+P) of a command that can't run
      // right now keeps the HUD open and says why, the same as choosing that
      // row with Enter — rather than closing it on a dispatch that returns
      // DISABLED with nothing on screen to explain it. The command that runs is
      // the redirect target, so that is whose state decides.
      if (hudPending && (e.metaKey || e.ctrlKey)) {
        const completion = keybindingService
          .getChordCompletions(COMMAND_HUD_PREFIX)
          .find(
            (entry) => entry.actionId !== "" && keybindingService.matchesEvent(e, entry.secondKey)
          );
        const action = completion
          ? actionService.get(
              resolveInteractiveActionId(
                completion.actionId as Parameters<typeof actionService.get>[0]
              ),
              undefined,
              { includeSchemas: false }
            )
          : null;
        if (action && !action.enabled) {
          e.preventDefault();
          e.stopPropagation();
          window.dispatchEvent(
            new CustomEvent(COMMAND_HUD_BLOCKED_EVENT, { detail: completion!.actionId })
          );
          useAnnouncerStore
            .getState()
            .announce(
              action.disabledReason ?? `${completion!.description} isn't available`,
              "polite"
            );
          return;
        }
      }

      if (e.key === "Escape" && pendingChord) {
        keybindingService.clearPendingChord();
        // A modal that opened from the chord now owns Escape. Under renderer
        // saturation its committed DOM can become visible one frame before the
        // command HUD retires, so consuming the key for that stale chord would
        // force users to press Escape twice to close the modal.
        if (activePaletteId === null && !hasModalDialog) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      // The dialog's own handler answers the page; no escape-stack entry
      // behind it is what this Escape was aimed at.
      if (inPaneDialog) return;

      // AppDialog/AppPaletteDialog arbitrate layered Escape at document bubble
      // through their dedicated LIFO backstop. Let that owner see the event;
      // dispatching the general escape stack here can hit a retiring entry and
      // stop propagation before the visible modal gets a chance to close.
      if (e.key === "Escape" && hasDialogBackstop) return;

      // A popover, select or drawer open inside the plugin manager closes on
      // its own Escape, which runs after this capture handler. Popping the
      // stack here would take the manager down underneath it.
      if (isEscape && activePaletteId === null && nestedLayerOwnsEscape(e)) return;

      if (
        e.key === "Escape" &&
        hasHandlers() &&
        (activePaletteId !== null || (!isEditable && (hasModalDialog || !isInTerminal)))
      ) {
        e.preventDefault();
        e.stopPropagation();
        dispatchEscape();
        return;
      }

      // Keys inside the open command HUD belong to its search input: bail before
      // the chord state machine so they neither invalidate the pending chord
      // (closing the HUD) nor pop it. Bare keys are text/navigation; Backspace —
      // bare OR modifier-held (Cmd+Backspace to delete a word) — always edits the
      // search since no chord binds it. Other modifier-held keys deliberately
      // fall through so chords still complete (e.g. Cmd+W → terminal.closeAll);
      // Escape (above) still closes the HUD.
      if (insideHud && (e.key === "Backspace" || (!e.metaKey && !e.ctrlKey))) {
        return;
      }

      // Open→render→focus gap: the HUD is pending but its input hasn't grabbed
      // focus yet. Swallow bare printable keys so they neither leak into the
      // focused terminal nor invalidate the chord and close the HUD; the input
      // takes over on the next tick.
      if (hudPending && !insideHud && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Backspace pops the last key off the pending chord. The current chord buffer
      // holds a single token, so a pop empties it. During IME composition, bail
      // out entirely — otherwise the resolveKeybinding fallthrough below would
      // silently clear the chord while the user is mid-composition. Skip inside
      // the HUD (handled above — Backspace edits the search there).
      if (e.key === "Backspace" && pendingChord && !insideHud) {
        if (e.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        keybindingService.popPendingChord();
        return;
      }

      // For editable contexts without modifiers, let native behavior happen.
      // Exception: chord completion, region-focus cycling (default F6 / Shift+F6,
      // user-rebindable), and bare keys that are scope-gated (e.g. X in
      // worktreeGrid scope for fleet arming). Scope-gated bindings are checked
      // below in resolveKeybinding → canExecute.
      const hasModifier = e.metaKey || e.ctrlKey;
      // A single-character key (letter, digit, punctuation, Space) is text input
      // that belongs to the terminal/editor — even if it happens to match a
      // focus-region rebind. Only non-text keys (F-keys, arrows, Home/End/etc.)
      // may bypass the editable/terminal bailouts as a focus-region escape.
      // Length check first: it short-circuits the combo lookup/parse work in
      // isFocusRegionEvent for ordinary printable typing.
      const isFocusRegionNonTextKey = e.key.length !== 1 && isFocusRegionEvent(e);
      const isTerminalTabInput =
        isInTerminal &&
        (e.key === "Tab" || e.code === "Tab" || e.keyCode === 9) &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey;

      if (isEditable && !hasModifier && !pendingChord && !isFocusRegionNonTextKey) {
        return;
      }

      // Tab and Shift+Tab are xterm-owned input for completion/TUI navigation.
      // Do not let focus-region rebinds or native focus traversal steal them
      // before xterm's key handler has a chance to emit the terminal sequence.
      if (isTerminalTabInput && !pendingChord) {
        return;
      }

      // Let xterm handle its own keys except for global shortcuts with modifiers,
      // chord completion, or region focus. Bare keys (like X for fleet arming)
      // are blocked inside terminals so they don't steal typing — scoped
      // bindings only match when focus is outside .xterm.
      if (isInTerminal && !hasModifier && !pendingChord && !isFocusRegionNonTextKey) {
        return;
      }

      // Terminal-first ownership: readline Ctrl+keys and the Windows/Linux
      // clipboard conventions belong to the PTY while a terminal has focus.
      // This capture handler runs before xterm's custom key handler, so the
      // exemption must live here — the xterm-side allowlist can't protect a
      // key this handler already consumed (on non-mac, Ctrl+W would resolve
      // as Cmd+W → terminal.close instead of deleting a word). A pending
      // chord still wins: the user explicitly opened it.
      if (isInTerminal && !pendingChord && isTerminalReservedKey(e)) {
        return;
      }

      // A code viewer's go to line shares its combo with the Assistant toggle.
      if (!pendingChord && codeViewerOwnsKey(e, target)) {
        return;
      }

      // Use resolveKeybinding for proper chord and priority resolution
      const result = keybindingService.resolveKeybinding(e);

      // The combo let the key into the isolated surface; the action it
      // resolved to must be one the surface allows too — another binding on
      // the same keys (a plugin's, say) must not act from inside it. The key
      // goes on to the terminal or composer untouched.
      if (
        isolated &&
        result.match?.actionId !== "canopy.toggle" &&
        !(ownsDictation && isDictationKey(result.match?.actionId)) &&
        !(skipsWaitingSend && result.match?.actionId === "voiceInput.stopAndSend") &&
        !(ownsClose && result.match?.actionId === "terminal.close")
      ) {
        if (result.chordPrefix) keybindingService.clearPendingChord();
        return;
      }

      // Cmd+Z reopens a closed panel only where it isn't text undo (#17107);
      // otherwise it goes on untouched to the field or the Edit menu.
      if (
        result.match?.actionId === UNDO_CLOSE_ACTION_ID &&
        !undoCloseTakesKey(target, isInTerminal, isTextUndoKey(e))
      ) {
        return;
      }

      if (result.shouldConsume) {
        e.preventDefault();
        e.stopPropagation();
        if (result.match?.actionId === COPY_CLEAN_ACTION_ID) heldRepeatSwallowCode = e.code;
        if (result.match?.actionId === UNDO_CLOSE_ACTION_ID) {
          heldRepeatSwallowCode = e.code;
          noteUndoCloseKeyPress(isTextUndoKey(e));
        }

        if (result.match) {
          // Cmd+W resolves to terminal.close, but where it actually lands
          // depends on focus: the Daintree Assistant closes itself, an open
          // dialog/palette dismisses its topmost layer, and a focused grid or
          // dock panel closes that panel. See the branches below.
          if (result.match.actionId === "terminal.close") {
            // Element (not HTMLElement) — only closest() is needed below, and
            // an unchecked HTMLElement cast trips no-unsafe-type-assertion.
            const active = document.activeElement;
            // A surface inside an overlay that holds a terminal of its own —
            // the canopy panel's agent pane — closes that terminal, as a grid
            // pane's Cmd+W would, rather than the overlay around it.
            if (requestOwnedClose(active)) return;
            // Cmd+W inside the Daintree Assistant closes the assistant itself.
            // Its escape handler intentionally bails when the embedded xterm /
            // CodeMirror has focus (so a bare Escape reaches the running PTY),
            // which would otherwise swallow Cmd+W and leave the panel open
            // (#10509). Route to help.togglePanel — focus is inside the aside,
            // so its open-and-focused branch closes the panel.
            if (active?.closest("#daintree-assistant-panel") != null) {
              void actionService
                .dispatch("help.togglePanel", undefined, { source: "keybinding" })
                .then((dispatchResult) => {
                  if (!dispatchResult.ok) {
                    logError('[GlobalKeybinding] Action "help.togglePanel" failed', undefined, {
                      error: dispatchResult.error,
                    });
                  }
                });
              return;
            }
            // When a dialog/palette keeps an escape handler registered, route
            // Cmd+W to the escape stack so it dismisses the topmost layer
            // instead of falling through to the terminal — unless focus is
            // inside a grid or dock panel, where Cmd+W must close that panel.
            if (hasHandlers()) {
              const isFocusInsidePanel =
                active?.closest("[data-panel-location='grid'],[data-panel-location='dock']") !=
                null;
              if (!isFocusInsidePanel) {
                dispatchEscape();
                return;
              }
            }
          }

          // A shortcut carries no arguments, so an action whose palette pick
          // redirects runs its interactive sibling here too (git.commit →
          // Review Hub) instead of failing its own validation.
          const dispatchId = resolveInteractiveActionId(result.match.actionId);
          // Before the dispatch awaits anything, so a hold is on record for the
          // start even while the voice service is still loading.
          if (isVoiceStartAction(dispatchId)) noteVoiceShortcutKeydown(e);
          void actionService
            .dispatch(dispatchId, undefined, {
              source: "keybinding",
            })
            .then((dispatchResult) => {
              // `terminal.kill`/`restart`/`restartAll` are bound by default and
              // park a confirmation when an agent is mid-work. That now reports
              // CONFIRMATION_REQUIRED instead of a silent ok (#12120), but the
              // shortcut did exactly what it should — the dialog is up — so it
              // must not be logged as a failure.
              if (!dispatchResult.ok && !isStagedConfirmation(dispatchResult.error)) {
                logError(`[GlobalKeybinding] Action "${dispatchId}" failed`, undefined, {
                  error: dispatchResult.error,
                });
                // The shortcut stays live while the toolbar button is disabled,
                // so its refusal needs the same cause and recovery (#18436).
                if (dispatchId === "worktree.openFileBrowserPanel") {
                  reportFileBrowserRefusal(dispatchResult.error);
                }
              }
            });
        }
        // If chordPrefix but no match, event is consumed to prevent terminal leakage
      }
    };

    const handleBlur = () => {
      keybindingService.clearPendingChord();
    };
    const handleVisibilityChange = () => {
      if (document.hidden) keybindingService.clearPendingChord();
    };

    // Use capture phase to intercept before other handlers
    window.addEventListener("keydown", handler, { capture: true });
    window.addEventListener("blur", handleBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    // Live `when`-clause context for bindings that carry one (plugin
    // contributions). Registered here, alongside the handler that consumes it.
    keybindingService.setWhenContextProvider(buildKeybindingWhenContext);
    usePluginContextKeyStore.getState().init();
    return () => {
      window.removeEventListener("keydown", handler, { capture: true });
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      keybindingService.setWhenContextProvider(null);
    };
  }, [enabled]);
}

const subscribeToPendingChord = (callback: () => void) =>
  keybindingService.subscribeChord(callback);
const getPendingChordSnapshot = () => keybindingService.getPendingChord();

export function usePendingChord(): string | null {
  return useSyncExternalStore(subscribeToPendingChord, getPendingChordSnapshot);
}

const subscribeToLastInvalidKey = (callback: () => void) =>
  keybindingService.subscribeChord(callback);
const getLastInvalidKeySnapshot = () => keybindingService.getLastInvalidKey();

export function useLastInvalidKey(): string | null {
  return useSyncExternalStore(subscribeToLastInvalidKey, getLastInvalidKeySnapshot);
}
