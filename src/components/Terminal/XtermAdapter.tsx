import { useCallback, useLayoutEffect, useMemo, useRef, useEffect, useState } from "react";
import type { ITerminalOptions } from "@xterm/xterm";
import type { AgentState } from "@shared/types/agent";
import { cn } from "@/lib/utils";
import { reportCanopySent } from "@/lib/canopySeen";
import {
  UI_ENTER_DURATION,
  UI_EXIT_DURATION,
  UI_ENTER_EASING,
  UI_EXIT_EASING,
} from "@/lib/animationUtils";
import { isMac } from "@/lib/platform";
import { isWindowCloseChord } from "@/services/terminal/inputUtils";
import { TerminalRefreshTier } from "@/types";
import {
  load as loadTerminalService,
  onReady as onTerminalServiceReady,
  peek as peekTerminalService,
  with as withTerminalService,
} from "@/services/terminal/terminalInstanceServiceAccessor";
import { writeTerminalInputOrFleet } from "@/services/terminal/fleetInputRouter";
import { isOptimisticallyClosing } from "@/services/terminal/optimisticPanelClose";
import { useTerminalAppearance } from "@/hooks/useTerminalAppearance";
import {
  buildGridRemainderBackground,
  buildPaddingBackgroundStyle,
  NO_PADDING_PAINT,
  type TerminalPaddingPaint,
} from "@/services/terminal/terminalPaddingPaint";
import { getScrollbackForType, PERFORMANCE_MODE_SCROLLBACK } from "@/utils/scrollbackConfig";
import { getXtermOptions } from "@/config/xtermConfig";
import { getSoftNewlineSequence } from "../../../shared/utils/terminalInputProtocol.js";
import { keybindingService } from "@/services/KeybindingService";
import { actionService } from "@/services/ActionService";
import { logError } from "@/utils/logger";
import { getErrorMessage } from "@/utils/errorContext";
import { usePanelStore } from "@/store/panelStore";
import { useTerminalFileTransfer } from "./useTerminalFileTransfer";
import { getOptionWordJumpSequence } from "./terminalWordNavigation";
import {
  isTerminalClipboardCopyKey,
  isTerminalClipboardPasteKey,
  isTuiReservedKey,
  isWindowsTerminalCopyKey,
  isWindowsTerminalPasteKey,
} from "@/services/terminalReservedKeys";
import { isRemoteWindow } from "@/hooks/useHostPlatform";
import {
  getClipboardImagePaster,
  isClipboardImageCtrlV,
  refreshUploadPreferences,
} from "./uploads/ctrlVImagePaste";
import { PendingUploadChips } from "./uploads/PendingUploadChips";
import { LazyUploadConfirmHost } from "./uploads/LazyUploadConfirmHost";
import { terminalUploadSurface } from "./uploads/pendingUploads";
import { noteOsc52Gesture } from "@/services/terminal/osc52";
import type { TerminalFocusTarget } from "./terminalFocus";
import { isStagedConfirmation } from "@/services/actions/confirmationStaged";
import { resolveInteractiveActionId } from "@/services/actions/resolveInteractiveActionId";
import type { TerminalInputWriter } from "@shared/types/terminalInputWriter";
import { pasteFrom, writerOfEvent } from "@/services/terminal/typedInputWriter";

export interface XtermAdapterProps {
  terminalId: string;
  launchAgentId?: string;
  /** Runtime-detected agent identity. Drives agent-specific input protocol
   *  (soft-newline sequences, bracketed paste) when a live agent is running. */
  detectedAgentId?: string;
  /** Live agent lifecycle state. Needed alongside the two agent ids so an
   *  exited agent stops being treated as one — `launchAgentId` is durable and
   *  outlives the process it launched. */
  agentState?: AgentState;
  isInputLocked?: boolean;
  onReady?: () => void;
  onExit?: (exitCode: number | null) => void;
  onInput?: (data: string) => void;
  /**
   * Selects the panel that owns this terminal after a file drop writes to it.
   * Omitted by consumers whose xterm is not a selectable panel of its own —
   * the Assistant overlay and the Dev Preview console (#11809).
   */
  onDropSelect?: () => void;
  /**
   * Where a click on this terminal would put the keyboard right now, which is
   * where a file dropped on it lands. Omitted where there is no pane, so the
   * drop goes to xterm.
   */
  dropClickTarget?: () => TerminalFocusTarget;
  /**
   * Fired once per live `attach()`, after the service has been told the
   * terminal is visible. Lets the owning pane re-arm anything that captured an
   * attach generation before this async setup landed (#11445).
   */
  onAttached?: () => void;
  className?: string;
  getRefreshTier?: () => TerminalRefreshTier;
  cwd?: string;
  restoreOnAttach?: boolean;
  hasBottomBar?: boolean;
}

const MIN_CONTAINER_SIZE = 50;

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift"]);

export function XtermAdapter({
  terminalId,
  launchAgentId,
  detectedAgentId,
  agentState,
  isInputLocked,
  onReady,
  onExit,
  onInput,
  onDropSelect,
  dropClickTarget,
  onAttached,
  className,
  getRefreshTier,
  cwd,
  restoreOnAttach = false,
  hasBottomBar = false,
}: XtermAdapterProps) {
  // No font-ready Suspense gate: `terminalFontReady` is an unannotated native
  // promise, so `use()` suspended for at least one React cycle on every cold
  // open even when JetBrains Mono was already cached — blanking the pane via the
  // `<Suspense fallback={null}>` in TerminalPane for no benefit. We open against
  // whatever font is resolved; if JBM arrives late, `TerminalInstanceService`
  // repairs the mis-sized grid out-of-band via `repairFontGrid()` (wired once to
  // `onTerminalFontArrivedLate` in its constructor) (#9809).
  const containerRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const prevDimensionsRef = useRef<{ cols: number; rows: number } | null>(null);
  const exitUnsubRef = useRef<(() => void) | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const resizeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFitRef = useRef(false);
  const initialFitDoneRef = useRef(false);
  const launchAgentIdRef = useRef(launchAgentId);
  const detectedAgentIdRef = useRef(detectedAgentId);
  const agentStateRef = useRef(agentState);
  const onReadyRef = useRef(onReady);
  const onExitRef = useRef(onExit);
  const onInputRef = useRef(onInput);
  const onAttachedRef = useRef(onAttached);
  const cwdRef = useRef(cwd);

  useLayoutEffect(() => {
    launchAgentIdRef.current = launchAgentId;
    detectedAgentIdRef.current = detectedAgentId;
    agentStateRef.current = agentState;
    onReadyRef.current = onReady;
    onExitRef.current = onExit;
    onInputRef.current = onInput;
    onAttachedRef.current = onAttached;
    cwdRef.current = cwd;
  }, [launchAgentId, detectedAgentId, agentState, onReady, onExit, onInput, onAttached, cwd]);

  // The Ctrl+V image preference is device-wide and can change from another view.
  const isRemote = isRemoteWindow();
  useEffect(() => {
    if (!isRemote) return;
    void refreshUploadPreferences();
    const onFocus = () => void refreshUploadPreferences();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [isRemote]);

  const stableOnInput = useCallback((data: string) => {
    onInputRef.current?.(data);
  }, []);

  const stableCwdProvider = useCallback(() => cwdRef.current ?? "", []);

  // Store the latest getRefreshTier in a ref to prevent stale closures.
  // This ensures the service always calls the current version of the callback.
  const getRefreshTierRef = useRef(getRefreshTier);
  useLayoutEffect(() => {
    getRefreshTierRef.current = getRefreshTier;
  }, [getRefreshTier]);

  // Create a STABLE proxy function that always calls the latest getRefreshTier.
  // This function's identity never changes, preventing stale closure issues.
  const stableRefreshTierProvider = useCallback(() => {
    return getRefreshTierRef.current ? getRefreshTierRef.current() : TerminalRefreshTier.FOCUSED;
  }, []);

  const {
    fontSize,
    fontFamily,
    performanceMode,
    scrollbackLines,
    projectScrollback,
    effectiveTheme,
    wrapperBackground,
    screenReaderMode: screenReaderEnabled,
  } = useTerminalAppearance();

  // Calculate effective scrollback: performance mode overrides, then project override, then app default
  const effectiveScrollback = useMemo(() => {
    if (performanceMode) {
      return PERFORMANCE_MODE_SCROLLBACK;
    }
    const isAgent = launchAgentId !== undefined;
    const baseScrollback = !isAgent && projectScrollback ? projectScrollback : scrollbackLines;
    return getScrollbackForType(isAgent, baseScrollback);
  }, [performanceMode, scrollbackLines, projectScrollback, launchAgentId]);

  // Alt buffer state for TUI applications (OpenCode, vim, htop, etc.)
  // When in alt buffer, we remove padding and let the TUI fill the entire space
  // Initialize from service to avoid flash of wrong padding on mount
  const [isAltBuffer, setIsAltBuffer] = useState(
    () => peekTerminalService()?.getAltBufferState(terminalId) ?? false
  );

  // App-painted edge colours (#13160): a normal-buffer TUI that paints its own
  // background extends it into the padding instead of being framed by the
  // theme colour. Changes only when the sampled edges change, not per frame.
  const [paddingPaint, setPaddingPaint] = useState<TerminalPaddingPaint>(NO_PADDING_PAINT);
  const paddingPaintUnsubRef = useRef<(() => void) | null>(null);
  const altBufferUnsubRef = useRef<(() => void) | null>(null);

  // Attach image paste and file drag-and-drop handlers to the padded wrapper
  // rather than the xterm host: in normal-buffer mode the wrapper adds a 12px
  // gutter that reads as part of the terminal, so listening on the host alone
  // would leave a visible border that silently rejects drops. Paste still
  // intercepts correctly — the wrapper is an ancestor, and the listener is
  // registered in the capture phase. The agent identity decides whether a
  // dropped path arrives as an `@` token or a shell-escaped path (#11574).
  const isDragOverFiles = useTerminalFileTransfer(wrapperRef, {
    terminalId,
    isInputLocked,
    onInput: stableOnInput,
    onDropSelect,
    dropClickTarget,
    // The same stable reader the instance service gets, so a drop relativizes
    // its `@file` token against the cwd the terminal is in when it lands.
    cwdProvider: stableCwdProvider,
    launchAgentId,
    detectedAgentId,
    agentState,
  });
  const showFileDropOverlay = isDragOverFiles && !isInputLocked;

  const hasVisibleBufferContent = useCallback(() => {
    const managed = peekTerminalService()?.get(terminalId) ?? null;
    if (!managed) return false;

    const buffer = managed.terminal.buffer.active;
    if (buffer.baseY > 0) return true;
    const firstLine = buffer.getLine(0)?.translateToString(true) ?? "";
    return firstLine.trim().length > 0;
  }, [terminalId]);

  const terminalOptions = useMemo(
    () =>
      getXtermOptions({
        fontSize,
        fontFamily,
        scrollback: effectiveScrollback,
        performanceMode,
        theme: effectiveTheme,
        screenReaderMode: screenReaderEnabled,
      }),
    [
      effectiveScrollback,
      performanceMode,
      fontSize,
      fontFamily,
      effectiveTheme,
      screenReaderEnabled,
    ]
  );

  // Appearance changes must not re-run the attach effect — detaching and
  // reattaching every mounted terminal made theme-picker hover previews
  // heavyweight and silently blurred the focused terminal (#9929). The attach
  // effect reads the latest options through this ref instead of closing over
  // `terminalOptions`; `appliedOptionsRef` records what the terminal actually
  // received so the options effect below only forwards real deltas.
  const terminalOptionsRef = useRef(terminalOptions);
  const appliedOptionsRef = useRef<ITerminalOptions | null>(null);
  // The lock effect below can't reach a terminal that doesn't exist yet, so
  // attach re-reads the latest prop once getOrCreate has built it.
  const isInputLockedRef = useRef(!!isInputLocked);
  // Bumped when the service arrives after this pane's own load failed, so the
  // attach effect runs again against it.
  const [serviceLoadRetry, setServiceLoadRetry] = useState(0);
  useLayoutEffect(() => {
    terminalOptionsRef.current = terminalOptions;
  }, [terminalOptions]);

  // Push-based resize handler using ResizeObserver dimensions directly
  const handleResizeEntry = useCallback(
    (entry: ResizeObserverEntry) => {
      const instance = peekTerminalService()?.get(terminalId);
      if (instance?.isAttaching) {
        return;
      }

      // Get dimensions from observer (zero DOM reads)
      const rect = entry.contentRect;
      const width = rect.width;
      const height = rect.height;

      // Filter collapsed/zero states and hidden windows (clientWidth/Height return 0 when hidden)
      if (width === 0 || height === 0) return;
      if (width < MIN_CONTAINER_SIZE || height < MIN_CONTAINER_SIZE) return;
      if (document.visibilityState !== "visible") {
        pendingFitRef.current = true;
        return;
      }

      const dims = peekTerminalService()?.resize(terminalId, width, height);

      if (dims) {
        prevDimensionsRef.current = dims;
      }
    },
    [terminalId]
  );

  // Fallback fit for initial mount and visibility changes. Uses a ref to
  // break the RAF self-reference — the React Compiler rejects accessing
  // `performFit` before its declaration, so the retry reads the latest
  // performFit via performFitRef.current instead.
  const performFitRef = useRef<(() => void) | null>(null);
  const performFit = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    if (container.clientWidth === 0 || container.clientHeight === 0) {
      if (document.visibilityState !== "visible") {
        pendingFitRef.current = true;
        return;
      }
      // Retry on next frame for drag/mount transitions where container isn't sized yet
      requestAnimationFrame(() => {
        if (containerRef.current) performFitRef.current?.();
      });
      return;
    }

    // Container has no padding (padding is on wrapper), so use clientWidth/Height directly
    const width = container.clientWidth;
    const height = container.clientHeight;

    if (width < MIN_CONTAINER_SIZE || height < MIN_CONTAINER_SIZE) return;

    // A mount or a return to view, not a person resizing: the controller
    // holds the grid while output written for the old one is unparsed.
    const dims = peekTerminalService()?.resize(terminalId, width, height, {
      immediate: true,
      automatic: true,
    });
    if (dims) {
      prevDimensionsRef.current = dims;
      initialFitDoneRef.current = true;
    }
  }, [terminalId]);
  useEffect(() => {
    performFitRef.current = performFit;
  }, [performFit]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    // Captured inside the async setup below and read by the synchronous cleanup
    // closure. Stays undefined if the component unmounts before attach runs —
    // detach()/setVisible() both tolerate the never-attached state.
    let attachGen: number | undefined;
    let cancelServiceLoadRetry: (() => void) | null = null;

    // The service may still be loading, and getOrCreate is async because the
    // lazy Unicode11 addon (#10840) is awaited during terminal construction.
    // Run the attach sequence in an IIFE and guard every post-await step with
    // `disposed` so a fast unmount during either wait can't attach a terminal
    // whose cleanup has already run.
    void (async () => {
      // Only await when unloaded: a loaded service must create synchronously,
      // before the later layout effects run against this id.
      let service = peekTerminalService();
      if (!service) {
        try {
          service = await loadTerminalService();
        } catch (err) {
          if (disposed) return;
          // Without the service there is no terminal to paint, so raise the
          // pane's attach-error banner. Its Retry loads the service again
          // (a failed load is not cached) and this pane attaches once it lands.
          logError("[XtermAdapter] Terminal service failed to load", err);
          usePanelStore.getState().setTerminalAttachError?.(terminalId, getErrorMessage(err));
          cancelServiceLoadRetry = onTerminalServiceReady(() => {
            if (disposed) return;
            usePanelStore.getState().clearTerminalAttachError?.(terminalId);
            setServiceLoadRetry((n) => n + 1);
          });
          return;
        }
        if (disposed) return;
      }
      const managed = await service.getOrCreate(
        terminalId,
        launchAgentId,
        terminalOptionsRef.current,
        stableRefreshTierProvider,
        stableOnInput,
        stableCwdProvider
      );
      if (disposed) return;
      // Lock only: never unlock here, or this would undo the temporary lock a
      // restart holds while its replacement spawns.
      if (isInputLockedRef.current) service.setInputLocked(terminalId, true);
      // getOrCreate applies the current options itself (creation or its internal
      // updateOptions call for existing instances) — record them so the options
      // effect doesn't re-apply the same values on this commit.
      appliedOptionsRef.current = terminalOptionsRef.current;

      const wasDetachedForSwitch = managed.isDetached === true;
      const hasSavedTargetDims = !!(managed.targetCols && managed.targetRows);
      managed.isAttaching = true;

      service.attach(terminalId, container);
      attachGen = service.getAttachGeneration(terminalId);
      // Force visibility immediately on mount - don't wait for IntersectionObserver.
      // This prevents data from being dropped during the brief window before the observer fires.
      service.setVisible(terminalId, true);
      // Announce the generation this attach produced. The pane's visibility
      // observer captured one before this async setup resumed, and only the
      // service flag was forced above — the store field it owns would otherwise
      // stay frozen behind the stale capture (#11445).
      onAttachedRef.current?.();

      if (!managed.keyHandlerInstalled) {
        const writeWordJump = (event: KeyboardEvent, sequence: string): boolean => {
          event.preventDefault();
          event.stopPropagation();
          if (!managed.isInputLocked) {
            writeTerminalInputOrFleet(terminalId, sequence, writerOfEvent(event));
            // `return false` bypasses xterm's onData, so the listener-installed
            // input tracking is replicated here (#8255). The payload stays empty
            // on purpose: a cursor jump composes no text, and a non-empty one
            // would count toward the agent's composition total.
            service.notifyUserInput(terminalId);
            stableOnInput(sequence);
          }
          return false;
        };

        // One clipboard-image paste at a time: a second Ctrl+V (or paste key)
        // while the first is uploading would send the same image twice.
        let imagePasteInFlight = false;

        // The Windows/Linux paste keys. Text pastes as before; a clipboard
        // with no text gets the image route the DOM paste event takes on
        // macOS, so a screenshot arrives as a path. Text goes first because a
        // copy that carries both (spreadsheet cells, rich text) means the text.
        const pasteFromClipboard = (writer: TerminalInputWriter | undefined) => {
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (managed.isInputLocked) return;
              if (text) {
                pasteFrom(managed.terminal, text, writer);
                return;
              }
              const pasteImage = getClipboardImagePaster(terminalId);
              if (!pasteImage || imagePasteInFlight) return;
              imagePasteInFlight = true;
              void pasteImage().finally(() => {
                imagePasteInFlight = false;
              });
            })
            .catch((error) => {
              logError("[XtermClipboard] Paste failed", error);
            });
        };

        const customKeyEventHandler = (event: KeyboardEvent): boolean => {
          // Only process keydown events to avoid double-firing
          if (event.type !== "keydown") {
            return true;
          }

          // Before any branch below can consume the key: plain Enter, Ctrl+C
          // and a bare modifier are all the user at this pane.
          noteOsc52Gesture(managed, event);

          // Get normalized key for modifier-only detection
          const normalizedKey = keybindingService.normalizeKeyForBinding(event);
          const isModifierOnly = MODIFIER_KEYS.has(normalizedKey);

          // Don't process modifier-only keypresses
          if (isModifierOnly) {
            return true;
          }

          if (isWindowCloseChord(event)) return false;

          // During IME/voice composition, let xterm's CompositionHelper handle the
          // full lifecycle (composed text + \r). keyCode 229 is Chromium's "Process"
          // key signal during active composition where isComposing may not yet be set.
          if (event.isComposing || event.keyCode === 229) {
            return true;
          }

          // Plain Tab and Shift+Tab are terminal input. xterm v6 intentionally
          // leaves key events uncanceled in screen-reader mode, which lets
          // Chromium's native focus traversal run after xterm accepts Tab.
          // Cancel only the DOM/default path; return true so xterm still emits
          // HT for Tab and CSI Z for Shift+Tab.
          if (
            (event.key === "Tab" || event.code === "Tab" || event.keyCode === 9) &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            return true;
          }

          // Bare F11 is Electron's fullscreen accelerator on Linux/Windows. xterm
          // v6 leaves handled keys uncanceled in screen-reader mode, so the event
          // bubbles to the menu accelerator. Cancel the DOM/default path; return
          // true so xterm still emits the F11 sequence to the PTY.
          if (
            (event.key === "F11" || event.code === "F11" || event.keyCode === 122) &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey &&
            !event.shiftKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            return true;
          }

          // Only the shell line editor needs the rewrite: it binds ESC b / ESC f
          // to word motion but not the CSI modifier arrows xterm emits for
          // Option+Arrow. A full-screen TUI decodes those arrows itself, so on
          // the alt buffer we leave the key alone rather than handing the app a
          // Meta+B/F it never asked for.
          const wordJumpSequence =
            isMac() && !service.getAltBufferState(terminalId)
              ? getOptionWordJumpSequence(event)
              : null;

          // Skip repeat events. A held Option+Arrow is the exception — word jump
          // has to keep firing while the key is down — and it resolves here so
          // auto-repeats never reach the chord resolution below, where they could
          // complete or invalidate a pending chord the user never re-pressed.
          if (event.repeat) {
            // A held Ctrl+V belongs to the image paste its first press started,
            // never to the agent's own read of the host's clipboard.
            if (
              isClipboardImageCtrlV(event, {
                launchAgentId: launchAgentIdRef.current,
                detectedAgentId: detectedAgentIdRef.current,
                agentState: agentStateRef.current,
              }) &&
              getClipboardImagePaster(terminalId)
            ) {
              event.preventDefault();
              event.stopPropagation();
              return false;
            }
            return wordJumpSequence ? writeWordJump(event, wordJumpSequence) : true;
          }

          // Let Shift+F10 and ContextMenu key bubble to DOM for panel context menu
          if (
            event.key === "ContextMenu" ||
            (event.key === "F10" &&
              event.shiftKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey)
          ) {
            return false;
          }

          // Intercept F6 for macro-region focus cycling before terminal processing
          if (event.key === "F6") {
            return false;
          }

          // An agent's own Ctrl+V would read the host's clipboard. In a remote
          // window, send this machine's clipboard image instead when it holds
          // one; with none, the agent gets the key exactly as typed. Plain
          // shells and local windows are never intercepted.
          if (
            isClipboardImageCtrlV(event, {
              launchAgentId: launchAgentIdRef.current,
              detectedAgentId: detectedAgentIdRef.current,
              agentState: agentStateRef.current,
            }) &&
            // A pending chord (Cmd+K Cmd+V) owns the key.
            !keybindingService.getPendingChord()
          ) {
            const pasteImage = getClipboardImagePaster(terminalId);
            if (pasteImage) {
              event.preventDefault();
              event.stopPropagation();
              if (!managed.isInputLocked && !imagePasteInFlight) {
                imagePasteInFlight = true;
                void pasteImage().then((outcome) => {
                  imagePasteInFlight = false;
                  if (outcome !== "empty" || managed.isInputLocked) return;
                  const literalNext = "\x16";
                  writeTerminalInputOrFleet(terminalId, literalNext, writerOfEvent(event));
                  service.notifyUserInput(terminalId);
                  stableOnInput(literalNext);
                });
              }
              return false;
            }
          }

          // Windows conventions: Ctrl+V pastes and Ctrl+C copies a selection.
          // Ctrl+V sent to the PTY did nothing visible — bash took it as
          // "literal next", agent CLIs ignored it. With no text on the
          // clipboard (an image, say) the PTY still gets ^V, so an agent that
          // pastes images on Ctrl+V keeps doing so.
          if (isWindowsTerminalPasteKey(event) && !keybindingService.getPendingChord()) {
            event.preventDefault();
            event.stopPropagation();
            if (!managed.isInputLocked) {
              void navigator.clipboard
                .readText()
                .catch(() => "")
                .then((text) => {
                  if (managed.isInputLocked) return;
                  if (text) {
                    pasteFrom(managed.terminal, text, writerOfEvent(event));
                    return;
                  }
                  const literalNext = "\x16";
                  writeTerminalInputOrFleet(terminalId, literalNext, writerOfEvent(event));
                  service.notifyUserInput(terminalId);
                  stableOnInput(literalNext);
                });
            }
            return false;
          }
          if (isWindowsTerminalCopyKey(event) && managed.terminal.hasSelection()) {
            event.preventDefault();
            event.stopPropagation();
            navigator.clipboard.writeText(managed.terminal.getSelection()).catch((error) => {
              logError("[XtermClipboard] Copy failed", error);
            });
            managed.terminal.clearSelection();
            return false;
          }

          // Allow critical Ctrl+<key> bindings to reach the TUI before checking global shortcuts
          if (isTuiReservedKey(event)) {
            return true;
          }

          // Windows/Linux terminal clipboard conventions (Ctrl+Shift+C/V,
          // Shift+Insert). Handled before global resolution — Ctrl+Shift+C/V
          // would otherwise resolve to unrelated app bindings on non-mac. The
          // window capture handler reserves the same keys via
          // isTerminalReservedKey so they reach this handler at all.
          if (isTerminalClipboardCopyKey(event)) {
            event.preventDefault();
            event.stopPropagation();
            // Consume even with no selection: falling through would fire an
            // app shortcut the user didn't intend from inside a terminal.
            if (managed.terminal.hasSelection()) {
              navigator.clipboard.writeText(managed.terminal.getSelection()).catch((error) => {
                logError("[XtermClipboard] Copy failed", error);
              });
            }
            return false;
          }
          if (isTerminalClipboardPasteKey(event)) {
            event.preventDefault();
            event.stopPropagation();
            // terminal.paste() follows the normal typed-input path (onData →
            // PTY + input accounting) and applies bracketed-paste wrapping.
            if (!managed.isInputLocked) pasteFromClipboard(writerOfEvent(event));
            return false;
          }

          // Intercept global keybindings before terminal processing
          // Check when: (1) modifier is pressed, OR (2) chord is pending
          const hasModifier = event.metaKey || event.ctrlKey;
          const pendingChord = keybindingService.getPendingChord();
          if (hasModifier || pendingChord) {
            const result = keybindingService.resolveKeybinding(event);
            if (result.shouldConsume) {
              event.preventDefault();
              event.stopPropagation();

              if (result.match) {
                // Resolved like the global handler: a redirecting action runs
                // its interactive sibling, since a shortcut carries no args.
                const dispatchId = resolveInteractiveActionId(
                  result.match.actionId as Parameters<typeof actionService.dispatch>[0]
                );
                void actionService
                  .dispatch(dispatchId, undefined, {
                    source: "keybinding",
                  })
                  .then((dispatchResult) => {
                    // A destructive action that parked a confirmation reports
                    // CONFIRMATION_REQUIRED rather than a silent ok (#12120).
                    // terminal.kill/restart are bound by default and land here
                    // when the terminal has focus, so logging that as a failure
                    // would fire on the normal "the dialog opened" path.
                    if (!dispatchResult.ok && !isStagedConfirmation(dispatchResult.error)) {
                      logError(`[XtermKeybinding] Action "${dispatchId}" failed`, undefined, {
                        error: dispatchResult.error,
                      });
                    }
                  })
                  .catch((error) => {
                    logError("[XtermKeybinding] Unexpected error", error);
                  });
              }
              // Chord prefix consumed to prevent terminal leakage
              return false;
            }
          }

          // Let the OS handle meta combinations (e.g., Cmd+C/V).
          // Paste (Cmd+V) is handled by Electron's native Edit > Paste menu role,
          // which dispatches a paste event that xterm.js processes natively
          // (including bracketed paste mode wrapping).
          // Keep Alt/Option available for word navigation/editing inside the TUI.
          if (event.metaKey) {
            return false;
          }

          // Allow critical Ctrl+<key> bindings to reach the TUI
          if (isTuiReservedKey(event)) {
            return true;
          }

          if (wordJumpSequence) {
            return writeWordJump(event, wordJumpSequence);
          }

          if (
            event.key === "Enter" &&
            event.shiftKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            if (event.type === "keydown" && !managed.isInputLocked) {
              // "Soft" newline for agent CLIs.
              // Codex CLI commonly expects LF (\n / Ctrl+J) for a newline without submit.
              // Other agent CLIs use the legacy ESC+CR sequence.
              // Soft-newline sequence follows the live process. If a Codex
              // session is currently running, use its sequence even if this
              // terminal was launched as Claude or as a plain shell.
              const softNewline = getSoftNewlineSequence(
                detectedAgentIdRef.current ?? launchAgentIdRef.current
              );
              writeTerminalInputOrFleet(terminalId, softNewline, writerOfEvent(event));
              service.notifyUserInput(terminalId);
              stableOnInput(softNewline);
            }
            return false;
          }

          if (
            (event.key === "Enter" || event.key === "Return" || event.code === "NumpadEnter") &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            if (event.type === "keydown" && !managed.isInputLocked) {
              const submit = "\r";
              writeTerminalInputOrFleet(terminalId, submit, writerOfEvent(event));
              service.notifyUserInput(terminalId);
              // Typed here by the user: what it sets going is their own doing.
              reportCanopySent(terminalId);
              stableOnInput(submit);
              // Plain Enter is a submit. The custom key handler returns `false`
              // before xterm's onKey/onData fire, so the listener-installed
              // onEnterPressed path is bypassed — call it explicitly to close
              // the `directing` synthetic state. No-op when not in directing.
              service.notifyEnterPressed(terminalId);
            }
            return false;
          }
          return true;
        };

        // Recorded on the instance as well as attached: this effect runs once
        // per mount and does NOT re-run when a poisoned terminal is rebuilt
        // underneath it (#11776), so the service re-attaches this exact handler
        // to the replacement. Without it `keyHandlerInstalled` would stay true
        // against a fresh Terminal that has no handler, and the rebuilt pane
        // would silently stop accepting keyboard input.
        managed.customKeyEventHandler = customKeyEventHandler;
        managed.terminal.attachCustomKeyEventHandler(customKeyEventHandler);
        managed.keyHandlerInstalled = true;
      }

      exitUnsubRef.current = service.addExitListener(terminalId, (code) => {
        onExitRef.current?.(code);
      });
      paddingPaintUnsubRef.current = service.addPaddingPaintListener(terminalId, setPaddingPaint);
      // Subscribed once the terminal exists: before then (the service or the
      // instance still loading) the service has nothing to attach it to. It
      // reports the current state on attach. TUIs (OpenCode, vim, htop) in the
      // alt buffer fill the pane, so the container drops its padding.
      altBufferUnsubRef.current = service.addAltBufferListener(terminalId, setIsAltBuffer);

      if (!wasDetachedForSwitch || !hasSavedTargetDims) {
        performFit();
      }

      if (
        restoreOnAttach &&
        !(wasDetachedForSwitch && hasSavedTargetDims) &&
        !hasVisibleBufferContent()
      ) {
        void service
          .fetchAndRestore(terminalId)
          .then((restored) => {
            if (disposed) return;
            if (restored) {
              requestAnimationFrame(() => performFit());
            }
          })
          .catch((err) => {
            if (!disposed) logError("Failed to restore terminal buffer", err);
          });
      }

      onReadyRef.current?.();
    })().catch((err) => {
      if (!disposed) logError("[XtermAdapter] Terminal attach failed", err);
    });

    return () => {
      disposed = true;
      cancelServiceLoadRetry?.();
      // Pass the captured generation so stale dock→grid unmount cleanup
      // doesn't background a terminal that has already been re-attached elsewhere.
      peekTerminalService()?.setVisible(terminalId, false, attachGen);

      // Settle pending resizes before unmount. For a panel the user just
      // optimistically closed, *cancel* the pending resize rather than flush
      // it — flushing force-drains queued output and reflows scrollback
      // synchronously inside the close click. Cancelling still clears the
      // job/debounce so no stale resize fires after teardown or on undo.
      if (isOptimisticallyClosing(terminalId)) {
        peekTerminalService()?.cancelPendingResize(terminalId);
      } else {
        peekTerminalService()?.flushResize(terminalId);
      }

      peekTerminalService()?.detach(terminalId, container);

      if (exitUnsubRef.current) {
        exitUnsubRef.current();
        exitUnsubRef.current = null;
      }
      paddingPaintUnsubRef.current?.();
      paddingPaintUnsubRef.current = null;
      altBufferUnsubRef.current?.();
      altBufferUnsubRef.current = null;
      setPaddingPaint(NO_PADDING_PAINT);

      prevDimensionsRef.current = null;
      initialFitDoneRef.current = false;
    };
  }, [
    terminalId,
    launchAgentId,
    performFit,
    stableRefreshTierProvider,
    stableOnInput,
    stableCwdProvider,
    restoreOnAttach,
    hasVisibleBufferContent,
    serviceLoadRetry,
  ]);

  // Apply appearance changes in-place. updateOptions keys on presence
  // ("theme" in options → full-row refresh; any text-metric key → refit and
  // dimension-cache reset), so only the keys that actually changed are
  // forwarded — a theme hover must not refit every mounted terminal, and an
  // unchanged scrollback write must not touch xterm's CircularList. The
  // applied-vs-current check also makes this a no-op on the commits where the
  // attach effect already passed current options to getOrCreate. The five
  // diffed keys are the only runtime-variable outputs of getXtermOptions —
  // everything else is a static BASE_TERMINAL_OPTIONS constant; extend the
  // diff if a new option ever becomes user-configurable.
  useLayoutEffect(() => {
    const applied = appliedOptionsRef.current;
    appliedOptionsRef.current = terminalOptions;
    if (!applied || applied === terminalOptions) return;

    const delta: Partial<ITerminalOptions> = {};
    if (applied.theme !== terminalOptions.theme) delta.theme = terminalOptions.theme;
    if (applied.fontSize !== terminalOptions.fontSize) delta.fontSize = terminalOptions.fontSize;
    if (applied.fontFamily !== terminalOptions.fontFamily) {
      delta.fontFamily = terminalOptions.fontFamily;
    }
    if (applied.screenReaderMode !== terminalOptions.screenReaderMode) {
      delta.screenReaderMode = terminalOptions.screenReaderMode;
    }
    if (applied.scrollback !== terminalOptions.scrollback) {
      delta.scrollback = terminalOptions.scrollback;
    }
    if (Object.keys(delta).length === 0) return;

    peekTerminalService()?.updateOptions(terminalId, delta);
  }, [terminalId, terminalOptions]);

  // A click or a mouse release in the pane opens its OSC 52 window as a key
  // press does: tmux's mouse-drag copy and Zellij's copy-on-select both send
  // the sequence when the button comes up. Captured, so it lands even when
  // xterm forwards the mouse to the program.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onPointer = (event: PointerEvent) => {
      const managed = peekTerminalService()?.get(terminalId);
      if (managed) noteOsc52Gesture(managed, event);
    };
    container.addEventListener("pointerdown", onPointer, true);
    container.addEventListener("pointerup", onPointer, true);
    return () => {
      container.removeEventListener("pointerdown", onPointer, true);
      container.removeEventListener("pointerup", onPointer, true);
    };
  }, [terminalId]);

  useLayoutEffect(() => {
    isInputLockedRef.current = !!isInputLocked;
    peekTerminalService()?.setInputLocked(terminalId, !!isInputLocked);
  }, [terminalId, isInputLocked]);

  // Resolve current tier on every render. The provider identity is intentionally
  // stable, while the store state it reads changes as activity/runtime status
  // updates; memoizing by provider identity left stale BACKGROUND policies in
  // place until a focus click changed the callback.
  const currentTier = getRefreshTier ? getRefreshTier() : TerminalRefreshTier.FOCUSED;

  useLayoutEffect(() => {
    // Use the stable proxy to avoid stale closures in the service
    peekTerminalService()?.updateRefreshTierProvider(terminalId, stableRefreshTierProvider);
    withTerminalService(
      (service) => service.applyRendererPolicy(terminalId, currentTier),
      terminalId
    );
  }, [terminalId, stableRefreshTierProvider, currentTier]);

  // Refit terminal when window becomes visible again after being hidden.
  // useLayoutEffect ensures the listener is registered synchronously before
  // paint, closing a race on Windows where the hidden→visible transition fires
  // before a useEffect listener would be attached (see #4913).
  useLayoutEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && pendingFitRef.current) {
        pendingFitRef.current = false;
        performFit();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    // Defense-in-depth: if the hidden→visible transition already fired before
    // this listener was registered, recover immediately.
    if (pendingFitRef.current && document.visibilityState === "visible") {
      pendingFitRef.current = false;
      performFit();
    }

    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [performFit]);

  const activePaddingPaint = isAltBuffer ? NO_PADDING_PAINT : paddingPaint;
  const paddingBackgroundStyle = buildPaddingBackgroundStyle(activePaddingPaint);

  // xterm's scrollable element carries an inline theme background and shows
  // right of the whole-cell grid; paint that remainder to match so the
  // extension has no seam. xterm only ever writes its backgroundColor.
  useLayoutEffect(() => {
    const remainder = buildGridRemainderBackground(activePaddingPaint);
    const scrollable = containerRef.current?.querySelector<HTMLElement>(
      ".xterm-scrollable-element"
    );
    if (!scrollable || !remainder) return;
    scrollable.style.backgroundImage = remainder.image;
    scrollable.style.backgroundPosition = remainder.position;
    scrollable.style.backgroundSize = remainder.size;
    scrollable.style.backgroundRepeat = "no-repeat";
    return () => {
      scrollable.style.backgroundImage = "";
      scrollable.style.backgroundPosition = "";
      scrollable.style.backgroundSize = "";
      scrollable.style.backgroundRepeat = "";
    };
  }, [activePaddingPaint]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const resizeObserver = new ResizeObserver((entries) => {
      // On the first non-zero observation, bypass the debounce and fit
      // synchronously. This prevents blank panels on Linux where the
      // compositor commits layout after the initial rAF-based retry in
      // performFit — the 50ms debounce would delay the fit past first paint.
      if (!initialFitDoneRef.current) {
        for (const entry of entries) {
          const instance = peekTerminalService()?.get(terminalId);
          if (instance?.isAttaching) continue;

          const rect = entry.contentRect;
          if (rect.width >= MIN_CONTAINER_SIZE && rect.height >= MIN_CONTAINER_SIZE) {
            const dims = peekTerminalService()?.resize(terminalId, rect.width, rect.height, {
              immediate: true,
              automatic: true,
            });
            if (dims) {
              prevDimensionsRef.current = dims;
              initialFitDoneRef.current = true;
              pendingFitRef.current = false;
              // Cancel any pending debounce/rAF from earlier zero-dim observations
              if (resizeDebounceRef.current !== null) {
                clearTimeout(resizeDebounceRef.current);
                resizeDebounceRef.current = null;
              }
              if (rafIdRef.current !== null) {
                cancelAnimationFrame(rafIdRef.current);
                rafIdRef.current = null;
              }
              return;
            }
          }
        }
      }

      // xterm.js v6's DomScrollableElement triggers layout mutations that can
      // re-enter the ResizeObserver synchronously. Debounce with a short delay
      // to let the DOM settle, then sync with the paint cycle via rAF.
      if (resizeDebounceRef.current !== null) {
        clearTimeout(resizeDebounceRef.current);
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }

      // Capture entries for the closure
      const latestEntries = entries;
      resizeDebounceRef.current = setTimeout(() => {
        resizeDebounceRef.current = null;
        rafIdRef.current = requestAnimationFrame(() => {
          rafIdRef.current = null;
          for (const entry of latestEntries) {
            handleResizeEntry(entry);
          }
        });
      }, 50);
    });
    resizeObserver.observe(container);

    return () => {
      if (resizeDebounceRef.current !== null) {
        clearTimeout(resizeDebounceRef.current);
        resizeDebounceRef.current = null;
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      resizeObserver.disconnect();
    };
  }, [handleResizeEntry, terminalId]);

  return (
    <div
      ref={wrapperRef}
      className={cn(
        "w-full h-full text-text-primary overflow-hidden",
        // Full-screen TUIs run on the alternate buffer, which has no scrollback —
        // `terminal-alt-buffer` hides xterm's overlay scrollbar (see index.css) so
        // it doesn't draw a dead full-height thumb over the TUI.
        isAltBuffer
          ? "terminal-alt-buffer"
          : ["pl-3 pt-3 pb-3 pr-3", !hasBottomBar && "rounded-b-[var(--radius-lg)]"],
        className
      )}
      style={{ backgroundColor: wrapperBackground, ...paddingBackgroundStyle, contain: "strict" }}
    >
      <div
        ref={containerRef}
        className="w-full h-full min-h-0 min-w-0"
        aria-label="Terminal output"
        aria-keyshortcuts="F6 Shift+F6"
        role="application"
      />
      {/* Drop-target confirmation. Stays mounted so the exit fade can play, and
          is pointer-transparent so it never becomes a drag boundary of its own.
          Decorative: the drag itself is the announcement, and a live region
          inside a role="application" terminal would just be noise. The wrapper's
          `contain: strict` supplies the containing block. */}
      <div
        aria-hidden="true"
        data-visible={showFileDropOverlay ? "true" : "false"}
        className={cn(
          "pointer-events-none absolute inset-0 z-10 flex select-none items-center justify-center",
          "border border-border-strong bg-surface-panel/90",
          "opacity-0 transition-opacity data-[visible=true]:opacity-100"
        )}
        style={{
          transitionDuration: `${showFileDropOverlay ? UI_ENTER_DURATION : UI_EXIT_DURATION}ms`,
          transitionTimingFunction: showFileDropOverlay ? UI_ENTER_EASING : UI_EXIT_EASING,
        }}
      >
        <span className="rounded-[var(--radius-md)] border border-border-default bg-overlay-subtle px-3 py-1.5 text-xs font-medium text-text-primary">
          Drop to insert
        </span>
      </div>
      {isRemote && (
        <>
          <PendingUploadChips
            surface={terminalUploadSurface(terminalId)}
            className="pointer-events-auto absolute bottom-2 left-3 right-3 z-20"
            onReturnFocus={() => peekTerminalService()?.focus(terminalId)}
          />
          <LazyUploadConfirmHost />
        </>
      )}
    </div>
  );
}
