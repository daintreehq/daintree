/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useRef } from "react";

// Mutable terminal-instance state so each test can pick the delivery branch
// (bracketed paste on/off, managed instance present/absent) without swapping
// mock implementations, which would leak across tests.
const instanceState = vi.hoisted(() => ({
  bracketedPasteMode: false,
  hasManagedInstance: true,
  inputEpoch: 0,
  // xterm's own host inside the drop wrapper; set per test.
  hostElement: null as HTMLElement | null,
}));

vi.mock("@/clients", () => ({
  terminalClient: {
    // Typed so call payloads read back as string without a cast — the lint
    // ratchet counts `no-unsafe-type-assertion` per rule.
    write: vi.fn<(terminalId: string, data: string) => void>(),
  },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    // Mirrors the service: anything but a drop landing on its own moves the
    // input epoch, so queued drops are judged against what really happened.
    notifyUserInput: vi.fn((_id: string, _data?: string, options?: { automatic?: boolean }) => {
      if (!options?.automatic) instanceState.inputEpoch++;
    }),
    focus: vi.fn(),
    getUserInputEpoch: vi.fn(() => instanceState.inputEpoch),
    get: vi.fn(() =>
      instanceState.hasManagedInstance
        ? {
            terminal: { modes: { bracketedPasteMode: instanceState.bracketedPasteMode } },
            hostElement: instanceState.hostElement,
          }
        : null
    ),
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

// The real store constructs the terminal-instance singleton and several
// controllers at module scope. Only the panel's lifecycle fields are read
// here, so the mock stays that narrow — a wider fake would drift.
interface PanelFixture {
  worktreeId?: string;
  restartKey?: number;
  hasPty?: boolean;
  isRestarting?: boolean;
  runtimeStatus?: string;
}
const panelState = vi.hoisted(() => ({ panelsById: {} as Record<string, PanelFixture> }));
vi.mock("@/store/panelStore", () => ({
  usePanelStore: {
    getState: () => ({ panelsById: panelState.panelsById }),
  },
}));

// The request module has its own suite. Nothing takes the request by default,
// as for the Assistant and Dev Preview consoles, which own no pane.
const requestPaneFocus = vi.hoisted(() =>
  vi.fn<(paneId: string, surface: string) => boolean>(() => false)
);
vi.mock("../paneFocusRequest", () => ({ requestPaneFocus }));

vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));
vi.mock("@/lib/copyWithToast", () => ({ copyWithToast: vi.fn() }));

// The agent-context drop has its own suite
// (useTerminalFileTransfer.agentContext.test.ts). Its real draft module reaches
// the project store graph, which the narrow client mock above cannot satisfy,
// and no drag in this suite carries that type.
vi.mock("@/services/agentHandoff/agentDraft", () => ({
  draftAgentContext: vi.fn(),
  getDraftRefusal: vi.fn(() => "not-agent"),
}));

import type { EditorView } from "@codemirror/view";
import { IMAGE_EXTENSIONS, useTerminalFileTransfer } from "../useTerminalFileTransfer";
import { useDragDrop } from "../hooks/useDragDrop";
import { formatAtFileToken } from "../hybridInputParsing";
import { terminalClient } from "@/clients";
import { createTerminalPaintPlane } from "@/services/TerminalInstanceService";
import { notify } from "@/lib/notify";
import { copyWithToast } from "@/lib/copyWithToast";
import { setHostInputBlock } from "@/services/terminal/inputGate";
import { quoteLaunchArgOptional } from "@shared/utils/shellEscape.js";
import * as hostPlatform from "@/hooks/useHostPlatform";
import {
  BRACKETED_PASTE_START,
  BRACKETED_PASTE_END,
  formatWithBracketedPaste,
} from "@shared/utils/terminalInputProtocol.js";
import { FILE_DRAG_MIME, encodeFileDragPaths } from "@/lib/fileDragPayload";
import { setRemoteMaterializer } from "@/services/materialize";
import {
  _resetPaneDropRoutingForTests,
  registerPaneDropTarget,
  routePaneDrop,
  usePaneDropHighlight,
  type PaneDropTarget,
} from "../uploads/paneDropRouting";
import {
  _resetPendingUploadsForTests,
  getPendingUploads,
  hasPendingUploads,
  terminalUploadSurface,
} from "../uploads/pendingUploads";
import { _resetCtrlVImagePasteForTests, getClipboardImagePaster } from "../uploads/ctrlVImagePaste";
import {
  _resetUploadConfirmForTests,
  askUploadQuestion,
  currentUploadQuestion,
  registerUploadConfirmHost,
} from "../uploads/uploadConfirm";
import { createRemoteMaterializer } from "@/services/remoteMaterializer";
import type {
  LocalFolderSummaryResult,
  UploadLocalFolderResult,
} from "@shared/types/ipc/fileTransfer";
import type { MaterializeResult, MaterializeSource } from "@shared/types/remoteHosts";
import type { TransferSource } from "@/lib/transferSources";
import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";

const terminalInstanceService = createTerminalPaintPlane();

/** What `clipboard.saveImage` resolves to, taken from the IPC surface itself. */
type SavedImage = Awaited<ReturnType<typeof window.electron.clipboard.saveImage>>;

/** The payload handed to `terminalClient.write` for the most recent call. */
function lastWrittenPayload(): string {
  const calls = vi.mocked(terminalClient.write).mock.calls;
  return calls[calls.length - 1]![1];
}

/** A worktree root the fixture paths below sit inside. */
const CWD = "/Users/test/proj";

// The service mock never evaluates the real module, so nothing registers it;
// loading caches the mock for the synchronous peek() call sites.
beforeAll(async () => {
  await loadTerminalService();
});

describe("IMAGE_EXTENSIONS", () => {
  it("matches common image formats", () => {
    expect(IMAGE_EXTENSIONS.test("photo.png")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.jpg")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.jpeg")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.bmp")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.tiff")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.tif")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.avif")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.heic")).toBe(true);
  });

  it("is case insensitive", () => {
    expect(IMAGE_EXTENSIONS.test("photo.PNG")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.JPG")).toBe(true);
    expect(IMAGE_EXTENSIONS.test("photo.HEIC")).toBe(true);
  });

  it("does not match non-image formats", () => {
    expect(IMAGE_EXTENSIONS.test("file.pdf")).toBe(false);
    expect(IMAGE_EXTENSIONS.test("file.ts")).toBe(false);
    expect(IMAGE_EXTENSIONS.test("file.txt")).toBe(false);
    expect(IMAGE_EXTENSIONS.test("file.svg")).toBe(false);
    expect(IMAGE_EXTENSIONS.test("file.gif")).toBe(false);
  });
});

describe("useTerminalFileTransfer hook", () => {
  let container: HTMLDivElement;
  let originalElectron: unknown;

  beforeEach(() => {
    vi.clearAllMocks();
    instanceState.bracketedPasteMode = false;
    instanceState.hasManagedInstance = true;
    instanceState.inputEpoch = 0;
    panelState.panelsById = {};
    container = document.createElement("div");
    document.body.appendChild(container);
    instanceState.hostElement = document.createElement("div");
    container.appendChild(instanceState.hostElement);

    originalElectron = (window as unknown as Record<string, unknown>).electron;
    (window as unknown as Record<string, unknown>).electron = {
      clipboard: {
        saveImage: vi.fn().mockResolvedValue({
          filePath: "/tmp/daintree-clipboard/clipboard-123-abc.png",
          thumbnailDataUrl: "data:image/png;base64,abc",
        }),
        thumbnailFromPath: vi.fn(),
      },
      files: {
        getDroppedFilePaths: vi.fn((files: readonly File[]) =>
          files.map((file) => (file as unknown as { _testPath?: string })._testPath ?? "")
        ),
      },
    };
  });

  afterEach(() => {
    setRemoteMaterializer(null);
    setHostInputBlock(null);
    _resetPaneDropRoutingForTests();
    cleanup();
    if (container.parentNode) document.body.removeChild(container);
    (window as unknown as Record<string, unknown>).electron = originalElectron;
  });

  // Derived from the hook's own options type, so a tightened contract surfaces
  // here as a type error instead of being papered over by a cast.
  type HookProps = Omit<Parameters<typeof useTerminalFileTransfer>[1], "terminalId">;

  function renderFileTransferHook(options: HookProps = {}) {
    return renderHook(
      (props: HookProps) => {
        const ref = useRef<HTMLDivElement>(container);
        return useTerminalFileTransfer(ref, { terminalId: "term-1", ...props });
      },
      { initialProps: options }
    );
  }

  function makePasteEvent(hasImage: boolean): ClipboardEvent {
    const items = hasImage
      ? [{ kind: "file", type: "image/png", getAsFile: () => new File([""], "img.png") }]
      : [{ kind: "string", type: "text/plain", getAsFile: () => null }];

    const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", {
      value: {
        items,
        getData: () => "some text",
        types: hasImage ? ["Files"] : ["text/plain"],
      },
    });
    return event;
  }

  function fileAt(name: string, path?: string): File {
    const file = new File([""], name);
    if (path !== undefined) Object.defineProperty(file, "_testPath", { value: path });
    return file;
  }

  function makeDropEvent(files: File[]): DragEvent {
    const event = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, "dataTransfer", {
      value: {
        files,
        types: ["Files"],
        dropEffect: "none",
      },
    });
    return event;
  }

  function makeDragEvent(type: string, hasFiles: boolean): DragEvent {
    const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, "dataTransfer", {
      value: {
        types: hasFiles ? ["Files"] : ["text/plain"],
        dropEffect: "none",
      },
    });
    return event;
  }

  /**
   * A hover from an in-app file drag. Returns the transfer alongside the event
   * so `dropEffect` reads back without narrowing the event to a `DragEvent`.
   */
  function makeInternalDragEvent(type: string): {
    event: Event;
    dataTransfer: { dropEffect: string };
  } {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = {
      types: [FILE_DRAG_MIME],
      dropEffect: "none",
      // Present so a gate that wrongly reached for the payload would still
      // run — Chromium blanks it until the drop, which is what this returns.
      getData: () => "",
    };
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    return { event, dataTransfer };
  }

  /**
   * A drop resolves its paths through `materialize` before writing, so the
   * write lands a few microtasks after the event; this settles them.
   */
  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  async function dropFiles(files: File[]): Promise<DragEvent> {
    const event = makeDropEvent(files);
    await act(async () => {
      container.dispatchEvent(event);
      await settle();
    });
    return event;
  }

  /**
   * A drop from the file browser (#11576): the paths arrive on a custom type
   * and there is no `File` behind any of them.
   */
  function makeInternalDropEvent(serialized: string): Event {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        files: [],
        types: [FILE_DRAG_MIME],
        dropEffect: "none",
        getData: (type: string) => (type === FILE_DRAG_MIME ? serialized : ""),
      },
    });
    return event;
  }

  async function dropInternalPaths(paths: string[]): Promise<Event> {
    const event = makeInternalDropEvent(encodeFileDragPaths(paths));
    await act(async () => {
      container.dispatchEvent(event);
      await settle();
    });
    return event;
  }

  async function pasteImage(): Promise<ClipboardEvent> {
    const event = makePasteEvent(true);
    await act(async () => {
      container.dispatchEvent(event);
      await settle();
    });
    return event;
  }

  // --- Image paste tests ---

  it("inserts Windows clipboard paths as PowerShell literals", async () => {
    const dialect = vi.spyOn(hostPlatform, "hostShellDialect").mockReturnValue("windows");
    try {
      vi.mocked(window.electron.clipboard.saveImage).mockResolvedValue({
        filePath: String.raw`C:\temp\x’$(Get-Date)&y.png`,
        thumbnailDataUrl: "data:image/png;base64,abc",
      });
      renderFileTransferHook();
      await pasteImage();
      expect(lastWrittenPayload()).toBe(String.raw`'C:\temp\x’’$(Get-Date)&y.png' `);
    } finally {
      dialect.mockRestore();
    }
  });

  it("image paste calls saveImage and writes escaped path to terminal", async () => {
    renderFileTransferHook();
    const event = await pasteImage();

    expect(terminalClient.write).toHaveBeenCalledWith(
      "term-1",
      `${quoteLaunchArgOptional("/tmp/daintree-clipboard/clipboard-123-abc.png")} `,
      { source: "person" }
    );
    // Lands on its own once saved, like a drop, so it can't make another
    // transfer still landing here look overtaken by the user.
    expect(terminalInstanceService.notifyUserInput).toHaveBeenCalledWith("term-1", "", {
      automatic: true,
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it("image paste calls onInput with the escaped path", async () => {
    const onInput = vi.fn();
    renderFileTransferHook({ onInput });
    await pasteImage();

    expect(onInput).toHaveBeenCalledWith(
      `${quoteLaunchArgOptional("/tmp/daintree-clipboard/clipboard-123-abc.png")} `
    );
  });

  it("text-only paste does not call saveImage and is not prevented", () => {
    renderFileTransferHook();
    const event = makePasteEvent(false);

    container.dispatchEvent(event);

    expect(window.electron.clipboard.saveImage).not.toHaveBeenCalled();
    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("image paste with saveImage failure does not write to terminal", async () => {
    vi.mocked(window.electron.clipboard.saveImage).mockRejectedValue(
      Object.assign(new Error("No image in clipboard"), {
        name: "AppError",
        code: "CLIPBOARD_EMPTY",
      })
    );

    renderFileTransferHook();
    const event = await pasteImage();

    expect(event.defaultPrevented).toBe(true);
    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(terminalInstanceService.notifyUserInput).not.toHaveBeenCalled();
  });

  it("image paste is blocked when isInputLocked is true", () => {
    renderFileTransferHook({ isInputLocked: true });
    const event = makePasteEvent(true);

    container.dispatchEvent(event);

    expect(window.electron.clipboard.saveImage).not.toHaveBeenCalled();
    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("image paste escapes paths with spaces", async () => {
    vi.mocked(window.electron.clipboard.saveImage).mockResolvedValue({
      filePath: "/tmp/daintree clipboard/my screenshot.png",
      thumbnailDataUrl: "data:image/png;base64,abc",
    });

    renderFileTransferHook();
    await pasteImage();

    expect(terminalClient.write).toHaveBeenCalledWith(
      "term-1",
      `${quoteLaunchArgOptional("/tmp/daintree clipboard/my screenshot.png")} `,
      { source: "person" }
    );
  });

  it("image paste into an agent terminal writes an @ token, not a shell path", async () => {
    renderFileTransferHook({ detectedAgentId: "claude" });
    await pasteImage();

    expect(terminalClient.write).toHaveBeenCalledWith(
      "term-1",
      `${formatAtFileToken("/tmp/daintree-clipboard/clipboard-123-abc.png")} `,
      { source: "person" }
    );
  });

  it("locking while the image is still saving suppresses the write", async () => {
    let releaseSave: (value: SavedImage) => void = () => {};
    vi.mocked(window.electron.clipboard.saveImage).mockReturnValue(
      new Promise<SavedImage>((resolve) => {
        releaseSave = resolve;
      })
    );

    const { rerender } = renderFileTransferHook({ isInputLocked: false });

    act(() => {
      container.dispatchEvent(makePasteEvent(true));
    });

    // Lock lands after the paste started but before saveImage settles.
    rerender({ isInputLocked: true });

    await act(async () => {
      releaseSave({ filePath: "/tmp/late.png", thumbnailDataUrl: "" });
      await settle();
    });

    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(terminalInstanceService.notifyUserInput).not.toHaveBeenCalled();
  });

  it("offers rather than types the path when an agent took over during the save", async () => {
    let releaseSave: (value: SavedImage) => void = () => {};
    vi.mocked(window.electron.clipboard.saveImage).mockReturnValue(
      new Promise<SavedImage>((resolve) => {
        releaseSave = resolve;
      })
    );

    // Pasted while a shell owned the terminal…
    const { rerender } = renderFileTransferHook({});

    act(() => {
      container.dispatchEvent(makePasteEvent(true));
    });

    // …but an agent is detected before the image finishes saving, so the
    // path was meant for a program that is no longer there.
    rerender({ detectedAgentId: "claude" });

    await act(async () => {
      releaseSave({ filePath: "/tmp/shot.png", thumbnailDataUrl: "" });
      await settle();
    });

    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "The agent in the terminal changed before the transfer finished.",
        inboxMessage: expect.stringContaining("/tmp/shot.png"),
      })
    );
  });

  it("unmounting while the image is still saving suppresses the write", async () => {
    let releaseSave: (value: SavedImage) => void = () => {};
    vi.mocked(window.electron.clipboard.saveImage).mockReturnValue(
      new Promise<SavedImage>((resolve) => {
        releaseSave = resolve;
      })
    );

    const { unmount } = renderFileTransferHook();

    act(() => {
      container.dispatchEvent(makePasteEvent(true));
    });

    unmount();

    await act(async () => {
      releaseSave({ filePath: "/tmp/late.png", thumbnailDataUrl: "" });
      await settle();
    });

    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(terminalInstanceService.notifyUserInput).not.toHaveBeenCalled();
  });

  // --- File drop tests ---

  it("file drop resolves paths and writes them to terminal", async () => {
    renderFileTransferHook();

    const event = await dropFiles([
      fileAt("document.pdf", "/Users/test/document.pdf"),
      fileAt("script.sh", "/Users/test/script.sh"),
    ]);

    expect(terminalClient.write).toHaveBeenCalledWith(
      "term-1",
      `${quoteLaunchArgOptional("/Users/test/document.pdf")} ${quoteLaunchArgOptional("/Users/test/script.sh")} `,
      { source: "person" }
    );
    // A drop landing on its own is activity, not the user changing the input.
    expect(terminalInstanceService.notifyUserInput).toHaveBeenCalledWith("term-1", "", {
      automatic: true,
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it("file drop escapes paths with spaces", async () => {
    renderFileTransferHook();
    await dropFiles([fileAt("my file.pdf", "/Users/test/my file.pdf")]);

    expect(terminalClient.write).toHaveBeenCalledWith(
      "term-1",
      `${quoteLaunchArgOptional("/Users/test/my file.pdf")} `,
      { source: "person" }
    );
  });

  it("file drop with unresolved path skips that file", async () => {
    renderFileTransferHook();
    await dropFiles([fileAt("resolved.pdf", "/Users/test/resolved.pdf"), fileAt("unresolved.pdf")]);

    expect(terminalClient.write).toHaveBeenCalledWith(
      "term-1",
      `${quoteLaunchArgOptional("/Users/test/resolved.pdf")} `,
      { source: "person" }
    );
  });

  it("file drop with all unresolved paths does not write to terminal", async () => {
    renderFileTransferHook();
    await dropFiles([fileAt("unresolved.pdf")]);

    expect(terminalClient.write).not.toHaveBeenCalled();
  });

  it("file drop is blocked when isInputLocked is true", async () => {
    renderFileTransferHook({ isInputLocked: true });
    await dropFiles([fileAt("file.pdf", "/Users/test/file.pdf")]);

    expect(terminalClient.write).not.toHaveBeenCalled();
  });

  it("file drop calls onInput with the joined paths", async () => {
    const onInput = vi.fn();
    renderFileTransferHook({ onInput });
    await dropFiles([fileAt("file.ts", "/Users/test/file.ts")]);

    expect(onInput).toHaveBeenCalledWith(`${quoteLaunchArgOptional("/Users/test/file.ts")} `);
  });

  // --- Runtime identity decides the content format (#11574) ---

  const AGENT_IDENTITIES: Array<[string, HookProps]> = [
    ["a detected agent", { detectedAgentId: "claude" }],
    ["a launched agent with no detection yet", { launchAgentId: "claude" }],
    [
      "a detected agent even while an exit signal is present",
      { detectedAgentId: "claude", launchAgentId: "claude", agentState: "exited" },
    ],
  ];

  it.each(AGENT_IDENTITIES)(
    "formats dropped paths as @ tokens for %s",
    async (_label, identity) => {
      renderFileTransferHook(identity);
      await dropFiles([fileAt("App.tsx", "/Users/test/src/App.tsx")]);

      expect(terminalClient.write).toHaveBeenCalledWith(
        "term-1",
        `${formatAtFileToken("/Users/test/src/App.tsx")} `,
        { source: "person" }
      );
    }
  );

  const SHELL_IDENTITIES: Array<[string, HookProps]> = [
    ["a plain shell", {}],
    ["a launched agent that has since exited", { launchAgentId: "claude", agentState: "exited" }],
  ];

  it.each(SHELL_IDENTITIES)("shell-escapes dropped paths for %s", async (_label, identity) => {
    renderFileTransferHook(identity);
    await dropFiles([fileAt("App.tsx", "/Users/test/src/App.tsx")]);

    expect(terminalClient.write).toHaveBeenCalledWith(
      "term-1",
      `${quoteLaunchArgOptional("/Users/test/src/App.tsx")} `,
      { source: "person" }
    );
  });

  it("quotes @ tokens for paths containing whitespace", async () => {
    renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
    await dropFiles([fileAt("my notes.md", `${CWD}/my notes.md`)]);

    // Pinned to the literal wire format an agent CLI has to parse, rather than
    // re-deriving it from the same formatter the hook calls — an unquoted space
    // would split the reference into two arguments.
    expect(lastWrittenPayload()).toBe('@"my notes.md" ');
  });

  it("writes the plain @ wire format for a path needing no quoting", async () => {
    renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
    await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

    expect(lastWrittenPayload()).toBe("@src/App.tsx ");
  });

  // --- The @ token agrees with every other producer (#11575) ---

  /**
   * Runs the hybrid input bar's own drop handler over the same file and returns
   * the `@file` token it inserted.
   *
   * Dropping a file on the terminal and dropping it on the input bar are one
   * gesture to the user, so the two surfaces have to spell the reference
   * identically. Comparing the producers is what catches a divergence: pinning
   * either one to its own literal passes happily while they disagree.
   */
  async function hybridInputBarToken(
    name: string,
    absolutePath: string,
    cwd: string
  ): Promise<string> {
    const dispatch = vi.fn<(transaction: { changes: { insert: string } }) => void>();
    const viewRef = {
      current: {
        state: { selection: { main: { head: 0 } } },
        dispatch,
        focus: vi.fn(),
      } as unknown as EditorView,
    };

    const { result } = renderHook(() => useDragDrop(viewRef, cwd));

    await act(async () => {
      await result.current.handleDrop({
        preventDefault: () => {},
        stopPropagation: () => {},
        dataTransfer: { files: [fileAt(name, absolutePath)], types: ["Files"] },
      } as unknown as React.DragEvent);
    });

    return dispatch.mock.calls[0]![0].changes.insert.trimEnd();
  }

  it("spells a dropped file exactly as the hybrid input bar does", async () => {
    const absolute = `${CWD}/src/App.tsx`;
    renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
    await dropFiles([fileAt("App.tsx", absolute)]);

    const terminalToken = lastWrittenPayload().trimEnd();
    expect(terminalToken).toBe(await hybridInputBarToken("App.tsx", absolute, CWD));
    // …and both are the relativized spelling, not both surfaces staying absolute.
    expect(terminalToken).not.toContain(CWD);
  });

  it("spells a whitespace-bearing path exactly as the hybrid input bar does", async () => {
    const absolute = `${CWD}/src/my notes.md`;
    renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
    await dropFiles([fileAt("my notes.md", absolute)]);

    expect(lastWrittenPayload().trimEnd()).toBe(
      await hybridInputBarToken("my notes.md", absolute, CWD)
    );
  });

  it("keeps a file dropped from outside the worktree absolute, like the input bar", async () => {
    const outside = "/etc/hosts.ts";
    renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
    await dropFiles([fileAt("hosts.ts", outside)]);

    const terminalToken = lastWrittenPayload().trimEnd();
    expect(terminalToken).toBe(await hybridInputBarToken("hosts.ts", outside, CWD));
    // Relative would not resolve out there — absolute is the only usable form.
    expect(terminalToken).toContain(outside);
  });

  // The live PTY cwd moves as the user cd's, so the provider handed to the pane
  // on the latest commit is the one a drop has to consult — not the closure the
  // DOM listeners were registered with.
  it("relativizes against the cwd provider current at drop time", async () => {
    const absolute = `${CWD}/src/App.tsx`;
    const { rerender } = renderFileTransferHook({
      detectedAgentId: "claude",
      cwdProvider: () => "/somewhere/else",
    });

    rerender({ detectedAgentId: "claude", cwdProvider: () => CWD });
    await dropFiles([fileAt("App.tsx", absolute)]);

    expect(lastWrittenPayload().trimEnd()).toBe(
      await hybridInputBarToken("App.tsx", absolute, CWD)
    );
  });

  it("leaves the shell form absolute even for a file inside the cwd", async () => {
    const absolute = `${CWD}/src/App.tsx`;
    renderFileTransferHook({ cwdProvider: () => CWD });
    await dropFiles([fileAt("App.tsx", absolute)]);

    // A shell resolves a relative path against its own cwd, which the pane only
    // observes — it has no way to know the two still agree.
    expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional(absolute)} `);
  });

  it("relativizes a pasted image saved inside the worktree", async () => {
    vi.mocked(window.electron.clipboard.saveImage).mockResolvedValue({
      filePath: `${CWD}/.daintree/clipboard/shot.png`,
      thumbnailDataUrl: "",
    });

    renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
    await pasteImage();

    expect(lastWrittenPayload()).toBe("@.daintree/clipboard/shot.png ");
  });

  it("switches format when the detected agent changes, without re-registering listeners", async () => {
    const addSpy = vi.spyOn(container, "addEventListener");
    const { rerender } = renderFileTransferHook({});
    const registrationsAfterMount = addSpy.mock.calls.length;

    await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
    expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional("/Users/test/a.ts")} `);

    rerender({ detectedAgentId: "claude" });

    await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
    expect(lastWrittenPayload()).toBe(`${formatAtFileToken("/Users/test/a.ts")} `);

    expect(addSpy.mock.calls.length).toBe(registrationsAfterMount);
    addSpy.mockRestore();
  });

  // --- Bracketed paste decides the delivery (#11574) ---

  it("wraps the whole batch once when the program has bracketed paste on", async () => {
    instanceState.bracketedPasteMode = true;
    renderFileTransferHook({ detectedAgentId: "claude" });

    await dropFiles([
      fileAt("a.ts", "/Users/test/a.ts"),
      fileAt("b.ts", "/Users/test/b.ts"),
      fileAt("c.ts", "/Users/test/c.ts"),
    ]);

    const payload = lastWrittenPayload();
    const logical = `${formatAtFileToken("/Users/test/a.ts")} ${formatAtFileToken("/Users/test/b.ts")} ${formatAtFileToken("/Users/test/c.ts")} `;

    expect(payload).toBe(formatWithBracketedPaste(logical));
    // One wrapper for the batch, not one per token.
    expect(payload.split(BRACKETED_PASTE_START).length - 1).toBe(1);
    expect(payload.split(BRACKETED_PASTE_END).length - 1).toBe(1);
  });

  it("does not wrap when the program has bracketed paste off", async () => {
    instanceState.bracketedPasteMode = false;
    renderFileTransferHook({ detectedAgentId: "claude" });
    await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

    const payload = lastWrittenPayload();
    expect(payload).toBe(`${formatAtFileToken("/Users/test/a.ts")} `);
    expect(payload).not.toContain(BRACKETED_PASTE_START);
  });

  // The renderer instance is created asynchronously, so a live PTY can exist
  // while `get()` still returns null. "Unknown" must not be read as "on".
  it("falls back to wrapping for an agent when no managed instance exists", async () => {
    instanceState.hasManagedInstance = false;
    renderFileTransferHook({ detectedAgentId: "claude" });
    await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

    expect(lastWrittenPayload()).toBe(
      formatWithBracketedPaste(`${formatAtFileToken("/Users/test/a.ts")} `)
    );
  });

  it("falls back to raw text for a shell when no managed instance exists", async () => {
    instanceState.hasManagedInstance = false;
    renderFileTransferHook();
    await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

    const payload = lastWrittenPayload();
    expect(payload).toBe(`${quoteLaunchArgOptional("/Users/test/a.ts")} `);
    // A shell that never enabled DECSET 2004 would echo these as literal input.
    expect(payload).not.toContain(BRACKETED_PASTE_START);
  });

  it.each([
    ["carriage return", "\r"],
    ["newline", "\n"],
    ["escape", String.fromCharCode(27)],
  ])("skips a path containing a %s rather than risk submitting it", async (_label, char) => {
    // Bracketed paste off is the dangerous case: the program reads CR as Enter.
    instanceState.bracketedPasteMode = false;
    renderFileTransferHook({ detectedAgentId: "claude" });

    await dropFiles([fileAt("bad", `/tmp/we${char}ird.ts`), fileAt("good", "/tmp/fine.ts")]);

    // The safe sibling still lands; the unsafe path is dropped like an
    // unresolved one, and nothing that could submit reaches the PTY.
    expect(lastWrittenPayload()).toBe(`${formatAtFileToken("/tmp/fine.ts")} `);
  });

  it("writes nothing when every dropped path carries a control character", async () => {
    renderFileTransferHook({ detectedAgentId: "claude" });
    await dropFiles([fileAt("bad", "/tmp/we\rird.ts")]);

    expect(terminalClient.write).not.toHaveBeenCalled();
  });

  it("hands onInput the logical text, never the bracket markers", async () => {
    instanceState.bracketedPasteMode = true;
    const onInput = vi.fn<(data: string) => void>();
    renderFileTransferHook({ onInput, detectedAgentId: "claude" });

    await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

    const forwarded = onInput.mock.calls[0]![0];
    expect(forwarded).toBe(`${formatAtFileToken("/Users/test/a.ts")} `);
    expect(forwarded).not.toContain(BRACKETED_PASTE_START);
    expect(forwarded).not.toContain(BRACKETED_PASTE_END);
  });

  it("never submits the insertion", async () => {
    instanceState.bracketedPasteMode = true;
    renderFileTransferHook({ detectedAgentId: "claude" });
    await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

    const payload = lastWrittenPayload();
    expect(payload).not.toContain("\r");
    expect(payload).not.toContain("\n");
  });

  it("writes a mixed image/non-image drop as one ordered batch", async () => {
    renderFileTransferHook({ detectedAgentId: "claude" });

    await dropFiles([
      fileAt("notes.md", "/Users/test/notes.md"),
      fileAt("shot.png", "/Users/test/shot.png"),
      fileAt("missing.txt"),
      fileAt("my file.ts", "/Users/test/my file.ts"),
    ]);

    // With bracketed-paste mode off, images take the same @ token as any other
    // path: a lone raw-path paste, the only form that attaches, is unavailable.
    expect(lastWrittenPayload()).toBe(
      `${formatAtFileToken("/Users/test/notes.md")} ${formatAtFileToken("/Users/test/shot.png")} ${formatAtFileToken("/Users/test/my file.ts")} `
    );
    expect(terminalClient.write).toHaveBeenCalledTimes(1);
    expect(terminalInstanceService.notifyUserInput).toHaveBeenCalledTimes(1);
  });

  // --- Image attachments (#12792) ---

  describe("images to an agent that attaches them", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      instanceState.bracketedPasteMode = true;
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const payloads = () => vi.mocked(terminalClient.write).mock.calls.map((call) => call[1]);

    it.each(["claude", "codex"])(
      "pastes each image alone as its raw path, in drop order, for %s",
      async (agentId) => {
        renderFileTransferHook({ detectedAgentId: agentId });

        await dropFiles([
          fileAt("notes.md", "/Users/test/notes.md"),
          fileAt("Screen Shot.png", "/Users/test/Screen Shot.png"),
          fileAt("b.jpg", "/Users/test/b.jpg"),
        ]);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });

        expect(payloads()).toEqual([
          formatWithBracketedPaste(`${formatAtFileToken("/Users/test/notes.md")} `),
          formatWithBracketedPaste("/Users/test/Screen Shot.png"),
          formatWithBracketedPaste(" "),
          formatWithBracketedPaste("/Users/test/b.jpg"),
          formatWithBracketedPaste(" "),
        ]);
      }
    );

    it("spaces the pastes rather than writing them in one tick", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });

      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(payloads()).toEqual([formatWithBracketedPaste("/Users/test/a.png")]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(payloads()).toEqual([
        formatWithBracketedPaste("/Users/test/a.png"),
        formatWithBracketedPaste(" "),
      ]);
    });

    it("pastes a clipboard screenshot as its raw path", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await pasteImage();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(payloads()).toEqual([
        formatWithBracketedPaste("/tmp/daintree-clipboard/clipboard-123-abc.png"),
        formatWithBracketedPaste(" "),
      ]);
    });

    it("offers a pasted screenshot still queued behind a drop once the user types", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await pasteImage();
      terminalInstanceService.notifyUserInput("term-1", "x");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(payloads()).toEqual([formatWithBracketedPaste("/Users/test/a.png")]);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(vi.mocked(notify).mock.calls[0]![0]).toMatchObject({
        message: "The terminal's input changed before the transfer finished.",
        inboxMessage: expect.stringMatching(/\/tmp\/daintree-clipboard\/clipboard-123-abc\.png$/),
      });
    });

    it("stops a pasted screenshot's trailing space once the agent changes after its path", async () => {
      const { rerender } = renderFileTransferHook({ detectedAgentId: "claude" });
      await act(async () => {
        await expect(getClipboardImagePaster("term-1")!()).resolves.toBe("inserted");
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      rerender({ detectedAgentId: "codex" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(payloads()).toEqual([
        formatWithBracketedPaste("/tmp/daintree-clipboard/clipboard-123-abc.png"),
      ]);
      // The image already landed; there is nothing left to offer.
      expect(notify).not.toHaveBeenCalled();
    });

    it("keeps the @ token for an agent without a verified image protocol", async () => {
      renderFileTransferHook({ detectedAgentId: "gemini" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(payloads()).toEqual([
        formatWithBracketedPaste(`${formatAtFileToken("/Users/test/a.png")} `),
      ]);
    });

    it("keeps the @ token when bracketed-paste mode is off or unknown", async () => {
      instanceState.bracketedPasteMode = false;
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      instanceState.hasManagedInstance = false;
      await dropFiles([fileAt("b.png", "/Users/test/b.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(payloads()).toEqual([
        `${formatAtFileToken("/Users/test/a.png")} `,
        formatWithBracketedPaste(`${formatAtFileToken("/Users/test/b.png")} `),
      ]);
    });

    it("keeps a remote-share image as a text reference", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "//server/share/a.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(payloads()).toEqual([
        formatWithBracketedPaste(`${formatAtFileToken("//server/share/a.png")} `),
      ]);
    });

    it("queues a second drop behind images still being paced", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await dropFiles([fileAt("b.ts", "/Users/test/b.ts")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(payloads()).toEqual([
        formatWithBracketedPaste("/Users/test/a.png"),
        formatWithBracketedPaste(" "),
        formatWithBracketedPaste(`${formatAtFileToken("/Users/test/b.ts")} `),
      ]);
    });

    it("waits a gap before a queued image drop's first paste", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await dropFiles([fileAt("b.png", "/Users/test/b.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      // a.png, then its trailing space one gap later — b.png must not share that tick.
      expect(payloads()).toEqual([
        formatWithBracketedPaste("/Users/test/a.png"),
        formatWithBracketedPaste(" "),
      ]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(payloads()[2]).toBe(formatWithBracketedPaste("/Users/test/b.png"));
    });

    it("keeps three queued drops in order across a plain-file drop", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await dropFiles([fileAt("b.ts", "/Users/test/b.ts")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      // a.png has finished pacing; b.ts is still waiting its gap.
      await dropFiles([fileAt("c.png", "/Users/test/c.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(payloads()).toEqual([
        formatWithBracketedPaste("/Users/test/a.png"),
        formatWithBracketedPaste(" "),
        formatWithBracketedPaste(`${formatAtFileToken("/Users/test/b.ts")} `),
        formatWithBracketedPaste("/Users/test/c.png"),
        formatWithBracketedPaste(" "),
      ]);
    });

    it("drops the rest of a paced drop once input locks, even if it unlocks again", async () => {
      const { rerender } = renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png"), fileAt("b.png", "/Users/test/b.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      rerender({ detectedAgentId: "claude", isInputLocked: true });
      rerender({ detectedAgentId: "claude", isInputLocked: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(payloads()).toEqual([formatWithBracketedPaste("/Users/test/a.png")]);
    });

    it("offers a queued drop's path when the user types while images still pace", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await dropFiles([fileAt("b.md", "/Users/test/b.md")]);
      terminalInstanceService.notifyUserInput("term-1", "x");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(payloads()).not.toContain(
        formatWithBracketedPaste(`${formatAtFileToken("/Users/test/b.md")} `)
      );
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "The terminal's input changed before the transfer finished.",
          inboxMessage: expect.stringContaining("/Users/test/b.md"),
        })
      );
    });

    it("offers only the files a cut-short image drop never wrote", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png"), fileAt("b.png", "/Users/test/b.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      terminalInstanceService.notifyUserInput("term-1", "x");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(payloads()).toEqual([formatWithBracketedPaste("/Users/test/a.png")]);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(vi.mocked(notify).mock.calls[0]![0]).toMatchObject({
        title: "File not inserted",
        inboxMessage: expect.stringMatching(/\/Users\/test\/b\.png$/),
      });
    });

    it("offers nothing when only the trailing space was left to write", async () => {
      renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      terminalInstanceService.notifyUserInput("term-1", "x");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(payloads()).toEqual([formatWithBracketedPaste("/Users/test/a.png")]);
      expect(notify).not.toHaveBeenCalled();
    });

    it("stops pacing once the pane unmounts", async () => {
      const { unmount } = renderFileTransferHook({ detectedAgentId: "claude" });
      await dropFiles([fileAt("a.png", "/Users/test/a.png"), fileAt("b.png", "/Users/test/b.png")]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      unmount();
      await vi.advanceTimersByTimeAsync(2000);

      expect(payloads()).toEqual([formatWithBracketedPaste("/Users/test/a.png")]);
    });
  });

  // --- Drag event tests ---

  it("dragover with files sets dropEffect to copy and prevents default", () => {
    renderFileTransferHook();
    const event = makeDragEvent("dragover", true);
    container.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(event.dataTransfer!.dropEffect).toBe("copy");
  });

  it("dragover without files does not prevent default", () => {
    renderFileTransferHook();
    const event = makeDragEvent("dragover", false);
    container.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
  });

  it("dragover while locked does not advertise a copy target", () => {
    renderFileTransferHook({ isInputLocked: true });
    const event = makeDragEvent("dragover", true);
    container.dispatchEvent(event);

    expect(event.dataTransfer!.dropEffect).toBe("none");
  });

  // --- Drag-over state (#11574) ---

  function dispatchDrag(type: string, hasFiles = true) {
    act(() => {
      container.dispatchEvent(makeDragEvent(type, hasFiles));
    });
  }

  it("reports drag-over state while files are over the terminal", () => {
    const { result } = renderFileTransferHook();

    dispatchDrag("dragenter");
    expect(result.current).toBe(true);

    dispatchDrag("dragleave");
    expect(result.current).toBe(false);
  });

  it("survives nested dragenter/dragleave over child elements", () => {
    const { result } = renderFileTransferHook();

    dispatchDrag("dragenter");
    dispatchDrag("dragenter");
    expect(result.current).toBe(true);

    // Leaving the inner element must not clear the state — the pointer is
    // still inside the terminal.
    dispatchDrag("dragleave");
    expect(result.current).toBe(true);

    dispatchDrag("dragleave");
    expect(result.current).toBe(false);
  });

  it("clears drag-over state on drop even when nothing resolved", async () => {
    const { result } = renderFileTransferHook();

    dispatchDrag("dragenter");
    expect(result.current).toBe(true);

    await dropFiles([fileAt("unresolved.pdf")]);

    expect(result.current).toBe(false);
    expect(terminalClient.write).not.toHaveBeenCalled();
  });

  it("ignores drags that carry no files", () => {
    const { result } = renderFileTransferHook();

    dispatchDrag("dragenter", false);

    expect(result.current).toBe(false);
  });

  it("does not advertise a drop target while input is locked", () => {
    const { result } = renderFileTransferHook({ isInputLocked: true });

    dispatchDrag("dragenter");

    expect(result.current).toBe(false);
  });

  it("clears an active drag-over state when input becomes locked", () => {
    const { result, rerender } = renderFileTransferHook({ isInputLocked: false });

    dispatchDrag("dragenter");
    expect(result.current).toBe(true);

    act(() => {
      rerender({ isInputLocked: true });
    });

    expect(result.current).toBe(false);
  });

  it("restores the affordance when input unlocks mid-drag", () => {
    const { result, rerender } = renderFileTransferHook({ isInputLocked: true });

    // The pointer entered while locked, so no further dragenter will arrive.
    // Depth is tracked physically, so unlocking alone must restore feedback —
    // otherwise the drop is silently accepted with nothing on screen.
    dispatchDrag("dragenter");
    expect(result.current).toBe(false);

    act(() => {
      rerender({ isInputLocked: false });
    });

    expect(result.current).toBe(true);
  });

  // --- In-app file drag (#11576) ---
  //
  // Only where the paths come from changes. Both axes the OS drop established
  // — content (agent `@token` vs shell-escaped absolute) and delivery
  // (bracketed paste per the live xterm mode) — have to keep deciding
  // independently, so the matrix below is the point of this block.

  describe("in-app file drag", () => {
    it("writes the agent's @token for a dragged file", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    // The invariant the whole feature is measured against: a dragged row and
    // an OS drop of the same file cannot disagree about what reaches the PTY.
    it("writes exactly what an OS drop of the same file writes", async () => {
      const absolute = `${CWD}/src/App.tsx`;
      const { unmount } = renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
      });
      await dropFiles([fileAt("App.tsx", absolute)]);
      const fromOs = lastWrittenPayload();
      unmount();

      vi.mocked(terminalClient.write).mockClear();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([absolute]);

      expect(lastWrittenPayload()).toBe(fromOs);
    });

    // Content follows identity, not provenance: a shell cannot consume an
    // `@token`, and a relative path only resolves if its cwd still matches.
    it("keeps a shell's absolute escaped path", async () => {
      renderFileTransferHook({ cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/my notes.md`]);

      expect(lastWrittenPayload().trimEnd()).toBe(quoteLaunchArgOptional(`${CWD}/src/my notes.md`));
    });

    it("relativizes against the cwd read at drop time", async () => {
      const { rerender } = renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => "/somewhere/else",
      });
      act(() => {
        rerender({ detectedAgentId: "claude", cwdProvider: () => CWD });
      });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    // Delivery is the other axis and answers to the live xterm mode alone.
    it("wraps in bracketed paste when the foreground program asked for it", async () => {
      instanceState.bracketedPasteMode = true;
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(lastWrittenPayload()).toBe(formatWithBracketedPaste("@src/App.tsx "));
    });

    it("leaves the write unwrapped when it did not", async () => {
      instanceState.bracketedPasteMode = false;
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(lastWrittenPayload()).toBe("@src/App.tsx ");
    });

    // The mode is read at drop time, not captured when the listeners were
    // registered: a program that enables bracketed paste after the pane
    // mounted must still get a wrapped batch.
    it("reads the bracketed-paste mode live, not at mount", async () => {
      instanceState.bracketedPasteMode = false;
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      instanceState.bracketedPasteMode = true;
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(lastWrittenPayload()).toBe(formatWithBracketedPaste("@src/App.tsx "));
    });

    // Content and delivery are independent. A shell in bracketed-paste mode —
    // readline enables it — must get a wrapped ABSOLUTE path, so an
    // implementation that folded the two axes into one flag fails here.
    it("wraps a shell's absolute path when the shell asked for bracketed paste", async () => {
      instanceState.bracketedPasteMode = true;
      renderFileTransferHook({ cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(lastWrittenPayload()).toBe(
        formatWithBracketedPaste(`${quoteLaunchArgOptional(`${CWD}/src/App.tsx`)} `)
      );
    });

    // With no managed instance the mode is unknown, so identity decides: an
    // agent must never be fed raw `@` keystrokes, a shell must never see the
    // delimiters as literal input.
    it("falls back to identity when no managed instance answers", async () => {
      instanceState.hasManagedInstance = false;
      const { rerender } = renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
      });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);
      expect(lastWrittenPayload()).toBe(formatWithBracketedPaste("@src/App.tsx "));

      // Drops the agent identity on the same hook rather than rendering a
      // second one: both would bind to the shared container and answer the
      // drop below, and reading only the last payload would hide it.
      vi.mocked(terminalClient.write).mockClear();
      rerender({ cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);
      expect(vi.mocked(terminalClient.write)).toHaveBeenCalledTimes(1);
      expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional(`${CWD}/src/App.tsx`)} `);
    });

    it("references a dragged folder", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/components`]);

      expect(lastWrittenPayload().trimEnd()).toBe("@src/components");
    });

    it("writes several dragged paths as one insertion", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/a.ts`, `${CWD}/b.ts`]);

      expect(vi.mocked(terminalClient.write)).toHaveBeenCalledTimes(1);
      expect(lastWrittenPayload().trimEnd()).toBe("@a.ts @b.ts");
    });

    it("reports the unwrapped text to input tracking", async () => {
      instanceState.bracketedPasteMode = true;
      const onInput = vi.fn();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD, onInput });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(onInput).toHaveBeenCalledWith("@src/App.tsx ");
    });

    // An OS drop skips only the undeliverable path and writes the rest,
    // because its paths came from real files the user picked. This channel is
    // writable by anything that can start a drag, so a control character is
    // evidence the payload is not ours and the whole batch is refused — the
    // terminal never gets the chance to write the "good" half of a forgery.
    it("writes nothing when any path carries a terminal control character", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/we${String.fromCharCode(10)}ird.ts`, `${CWD}/fine.ts`]);

      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    // ETX is the one that matters most: the line discipline raises SIGINT
    // before any shell parses the argument, so shell-escaping cannot defuse it.
    it("writes nothing for a path carrying ETX", async () => {
      renderFileTransferHook({ cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/a${String.fromCharCode(3)}b.ts`]);

      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("writes nothing while input is locked", async () => {
      renderFileTransferHook({ isInputLocked: true, detectedAgentId: "claude" });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("writes nothing for a malformed payload", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await act(async () => {
        container.dispatchEvent(makeInternalDropEvent("not json"));
        await settle();
      });

      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("never asks the OS to resolve a path it was handed", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(window.electron.files.getDroppedFilePaths).not.toHaveBeenCalled();
    });

    // Draining both sources would write every reference twice.
    it("prefers the in-app payload when files ride along too", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", {
        value: {
          files: [fileAt("from-os.ts", `${CWD}/from-os.ts`)],
          types: ["Files", FILE_DRAG_MIME],
          dropEffect: "none",
          getData: () => encodeFileDragPaths([`${CWD}/src/App.tsx`]),
        },
      });
      await act(async () => {
        container.dispatchEvent(event);
        await settle();
      });

      expect(vi.mocked(terminalClient.write)).toHaveBeenCalledTimes(1);
      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    it("shows the drop affordance for the in-app type", () => {
      const { result } = renderFileTransferHook();
      const { event } = makeInternalDragEvent("dragenter");
      act(() => {
        container.dispatchEvent(event);
      });

      expect(result.current).toBe(true);
    });

    it("advertises a copy over an unlocked terminal", () => {
      renderFileTransferHook();
      const { event, dataTransfer } = makeInternalDragEvent("dragover");
      act(() => {
        container.dispatchEvent(event);
      });

      expect(event.defaultPrevented).toBe(true);
      expect(dataTransfer.dropEffect).toBe("copy");
    });

    // Advertising a drop the terminal will discard is false feedback, and the
    // cursor is the only thing that says so before the gesture completes.
    it("refuses the drop with the cursor while input is locked", () => {
      renderFileTransferHook({ isInputLocked: true });
      const { event, dataTransfer } = makeInternalDragEvent("dragover");
      // Starts at "copy" so a handler that ignored the drag entirely would
      // leave it there rather than passing by accident.
      dataTransfer.dropEffect = "copy";
      act(() => {
        container.dispatchEvent(event);
      });

      expect(event.defaultPrevented).toBe(true);
      expect(dataTransfer.dropEffect).toBe("none");
    });
  });

  // --- Every path goes through materialize before it is written ---
  describe("materialize seam", () => {
    /** Records each source and holds every call until the test releases it. */
    function holdMaterialize(hostPathFor: (source: MaterializeSource) => string = pathOf) {
      const seen: MaterializeSource[] = [];
      const waiting: Array<() => void> = [];
      setRemoteMaterializer(
        (source) =>
          new Promise<MaterializeResult>((resolve) => {
            seen.push(source);
            waiting.push(() =>
              resolve({ hostPath: hostPathFor(source), displayName: "x", bytes: null })
            );
          })
      );
      const release = async () => {
        await act(async () => {
          for (const resolve of waiting.splice(0)) resolve();
          await settle();
        });
      };
      return { seen, release };
    }

    function pathOf(source: MaterializeSource): string {
      return "path" in source ? source.path : "/tmp/daintree-clipboard/clip.png";
    }

    it("hands an OS drop over as local files", async () => {
      const { seen, release } = holdMaterialize();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);
      await release();

      expect(seen).toEqual([{ kind: "local-file", path: `${CWD}/src/App.tsx` }]);
      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    it("hands a file-browser drag over as host files", async () => {
      const { seen, release } = holdMaterialize();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);
      await release();

      expect(seen).toEqual([{ kind: "host-file", path: `${CWD}/src/App.tsx`, hostId: "local" }]);
    });

    it("writes the path materialize returns, not the one that was dropped", async () => {
      const { release } = holdMaterialize(() => "/host/inbox/files/App.tsx");
      renderFileTransferHook({});
      await dropFiles([fileAt("App.tsx", "/Users/me/App.tsx")]);
      await release();

      expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional("/host/inbox/files/App.tsx")} `);
    });

    it("pastes an image through materialize rather than saving it directly", async () => {
      const { seen, release } = holdMaterialize();
      renderFileTransferHook({});
      await pasteImage();
      await release();

      expect(seen).toEqual([{ kind: "clipboard-image" }]);
      expect(window.electron.clipboard.saveImage).not.toHaveBeenCalled();
      expect(lastWrittenPayload()).toBe(
        `${quoteLaunchArgOptional("/tmp/daintree-clipboard/clip.png")} `
      );
    });

    it("skips a file that fails to materialize and writes the rest", async () => {
      setRemoteMaterializer(async (source) => {
        if ("path" in source && source.path.endsWith("bad.ts")) throw new Error("refused");
        return { hostPath: pathOf(source), displayName: "x", bytes: null };
      });
      renderFileTransferHook({});
      await dropFiles([fileAt("bad.ts", "/Users/me/bad.ts"), fileAt("ok.ts", "/Users/me/ok.ts")]);

      expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional("/Users/me/ok.ts")} `);
    });

    it("writes nothing when the input locks while the drop resolves", async () => {
      const { release } = holdMaterialize();
      const { rerender } = renderFileTransferHook({ isInputLocked: false });
      await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

      rerender({ isInputLocked: true });
      await release();

      expect(terminalClient.write).not.toHaveBeenCalled();
      expect(terminalInstanceService.focus).not.toHaveBeenCalled();
    });

    it("writes nothing when the input locks and unlocks again while the drop resolves", async () => {
      const { release } = holdMaterialize();
      const { rerender } = renderFileTransferHook({ isInputLocked: false });
      await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

      rerender({ isInputLocked: true });
      rerender({ isInputLocked: false });
      await release();

      expect(terminalClient.write).not.toHaveBeenCalled();
      expect(terminalInstanceService.focus).not.toHaveBeenCalled();
    });

    it("writes nothing when the pane unmounts while the drop resolves", async () => {
      const { release } = holdMaterialize();
      const onDropSelect = vi.fn();
      const { unmount } = renderFileTransferHook({ onDropSelect });
      await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

      unmount();
      await release();

      expect(terminalClient.write).not.toHaveBeenCalled();
      expect(onDropSelect).not.toHaveBeenCalled();
    });

    /** Holds each source until the test resolves that path by name. */
    function holdEachMaterialize() {
      const waiting = new Map<string, () => void>();
      setRemoteMaterializer(
        (source) =>
          new Promise<MaterializeResult>((resolve) => {
            const path = pathOf(source);
            waiting.set(path, () => resolve({ hostPath: path, displayName: "x", bytes: null }));
          })
      );
      return async (path: string) => {
        await act(async () => {
          waiting.get(path)!();
          await settle();
        });
      };
    }

    it("writes drops in the order they were made, not the order they resolve", async () => {
      const resolvePath = holdEachMaterialize();
      renderFileTransferHook();
      await dropFiles([fileAt("big.bin", "/Users/test/big.bin")]);
      await dropFiles([fileAt("small.txt", "/Users/test/small.txt")]);

      await resolvePath("/Users/test/small.txt");
      expect(terminalClient.write).not.toHaveBeenCalled();

      await resolvePath("/Users/test/big.bin");
      expect(vi.mocked(terminalClient.write).mock.calls.map(([, data]) => data)).toEqual([
        `${quoteLaunchArgOptional("/Users/test/big.bin")} `,
        `${quoteLaunchArgOptional("/Users/test/small.txt")} `,
      ]);
    });

    it("does not wait on an earlier drop the guards discarded", async () => {
      const resolvePath = holdEachMaterialize();
      const { rerender } = renderFileTransferHook({ isInputLocked: false });
      await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
      rerender({ isInputLocked: true });
      await resolvePath("/Users/test/a.ts");

      rerender({ isInputLocked: false });
      await dropFiles([fileAt("b.ts", "/Users/test/b.ts")]);
      await resolvePath("/Users/test/b.ts");

      expect(vi.mocked(terminalClient.write).mock.calls.map(([, data]) => data)).toEqual([
        `${quoteLaunchArgOptional("/Users/test/b.ts")} `,
      ]);
    });

    it("drops a queued drop when a lock comes and goes while it waits its turn", async () => {
      const resolvePath = holdEachMaterialize();
      const { rerender } = renderFileTransferHook({ isInputLocked: false });
      await dropFiles([fileAt("big.bin", "/Users/test/big.bin")]);
      await dropFiles([fileAt("small.txt", "/Users/test/small.txt")]);
      await resolvePath("/Users/test/small.txt");

      rerender({ isInputLocked: true });
      rerender({ isInputLocked: false });
      await resolvePath("/Users/test/big.bin");

      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("leaves focus where the user moved it while the drop resolved", async () => {
      const { release } = holdMaterialize();
      const onDropSelect = vi.fn();
      renderFileTransferHook({ onDropSelect });
      const elsewhere = document.createElement("input");
      document.body.appendChild(elsewhere);
      try {
        await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
        elsewhere.focus();
        await release();

        // The paths still land where they were dropped; only the keyboard stays.
        expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional("/Users/test/a.ts")} `);
        expect(onDropSelect).not.toHaveBeenCalled();
        expect(requestPaneFocus).not.toHaveBeenCalled();
        expect(terminalInstanceService.focus).not.toHaveBeenCalled();
      } finally {
        elsewhere.remove();
      }
    });

    function notice() {
      const calls = vi.mocked(notify).mock.calls;
      const payload = calls[calls.length - 1]![0];
      return {
        title: payload.title,
        message: payload.message,
        labels: (payload.actions ?? []).map((action) => action.label),
        act: (label: string) =>
          act(async () => {
            await (payload.actions ?? []).find((action) => action.label === label)!.onClick();
            await settle();
          }),
      };
    }

    describe("a drop that lands after the terminal moved on", () => {
      it("offers the path instead of typing it when the agent changed", async () => {
        const { release } = holdMaterialize();
        const { rerender } = renderFileTransferHook({ cwdProvider: () => CWD });
        await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

        rerender({ detectedAgentId: "claude", cwdProvider: () => CWD });
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice()).toMatchObject({
          title: "File not inserted",
          message: "The agent in the terminal changed before the transfer finished.",
          labels: ["Insert path", "Copy path"],
        });
      });

      it("offers the path instead of typing it when the user typed meanwhile", async () => {
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
        await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

        terminalInstanceService.notifyUserInput("term-1", "x");
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().message).toBe("The terminal's input changed before the transfer finished.");
      });

      it("offers the path when the pane moved to another worktree", async () => {
        panelState.panelsById = { "term-1": { worktreeId: "wt-a" } };
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
        await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

        panelState.panelsById = { "term-1": { worktreeId: "wt-b" } };
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().message).toBe(
          "The terminal moved to another worktree before the transfer finished."
        );
      });

      it("offers the path when the agent restarted under the same name", async () => {
        panelState.panelsById = { "term-1": { restartKey: 1 } };
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
        await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

        panelState.panelsById = { "term-1": { restartKey: 2 } };
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().title).toBe("File not inserted");
      });

      it("only offers a copy once the PTY has exited", async () => {
        panelState.panelsById = { "term-1": { hasPty: true } };
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
        await dropFiles([fileAt("a.ts", "/Users/test/a.ts"), fileAt("b.ts", "/Users/test/b.ts")]);

        panelState.panelsById = { "term-1": { hasPty: false, runtimeStatus: "exited" } };
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        const offered = notice();
        expect(offered).toMatchObject({
          title: "2 files not inserted",
          message: "The terminal isn't taking input.",
          labels: ["Copy paths"],
        });
        await offered.act("Copy paths");
        expect(copyWithToast).toHaveBeenCalledWith("Paths", "/Users/test/a.ts\n/Users/test/b.ts");
      });

      it("only offers a copy while the window can't send input", async () => {
        const { release } = holdMaterialize();
        renderFileTransferHook({});
        await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

        setHostInputBlock({ kind: "disconnected", hostName: "studio-01" });
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().labels).toEqual(["Copy path"]);
      });

      it("inserts the offered path, formatted for what runs now, when asked", async () => {
        const { release } = holdMaterialize();
        const onDropSelect = vi.fn();
        const { rerender } = renderFileTransferHook({ cwdProvider: () => CWD, onDropSelect });
        await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);
        rerender({ detectedAgentId: "claude", cwdProvider: () => CWD, onDropSelect });
        await release();

        await notice().act("Insert path");

        expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
        expect(onDropSelect).toHaveBeenCalledTimes(1);
        expect(terminalInstanceService.focus).toHaveBeenCalledWith("term-1");
      });

      it("falls back to a copy when the terminal stopped taking input before Insert", async () => {
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
        await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
        terminalInstanceService.notifyUserInput("term-1", "x");
        await release();

        const offered = notice();
        setHostInputBlock({ kind: "disconnected", hostName: "studio-01" });
        await offered.act("Insert path");

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice()).toMatchObject({ title: "Couldn't insert path", labels: [] });
        expect(vi.mocked(notify).mock.calls.at(-1)![0].action?.label).toBe("Copy path");
      });

      it("names a lock that came and went, and still offers Insert", async () => {
        const { release } = holdMaterialize();
        const { rerender } = renderFileTransferHook({});
        await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
        rerender({ isInputLocked: true });
        rerender({ isInputLocked: false });
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice()).toMatchObject({
          message: "The terminal was locked before the transfer finished.",
          labels: ["Insert path", "Copy path"],
        });
      });

      it("offers no Insert while the terminal is still locked", async () => {
        const { release } = holdMaterialize();
        const { rerender } = renderFileTransferHook({});
        await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
        rerender({ isInputLocked: true });
        await release();

        expect(notice()).toMatchObject({
          message: "The terminal isn't taking input.",
          labels: ["Copy path"],
        });
      });

      it("drops the offer's Insert once the pane unmounted", async () => {
        const { release } = holdMaterialize();
        const { unmount } = renderFileTransferHook({});
        await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);
        unmount();
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice()).toMatchObject({
          message: "The terminal was moved or closed before the transfer finished.",
          labels: ["Copy path"],
        });
      });

      it("still types the path when only the cwd moved", async () => {
        const { release } = holdMaterialize();
        let cwd = "/srv/elsewhere";
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => cwd });
        await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);
        cwd = CWD;
        await release();

        expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
        expect(notify).not.toHaveBeenCalled();
      });
    });

    // A clipboard image crosses the same link a drop does, through either the
    // DOM paste event or the paster the paste keys call, so it lands under the
    // same rules. Only the key route reports an outcome; the event has none.
    interface StartedPaste {
      reports: (outcome: "inserted" | "failed") => Promise<void>;
    }
    const pasteThroughEvent = async (): Promise<StartedPaste> => {
      await pasteImage();
      return { reports: async () => {} };
    };
    const pasteThroughKey = async (): Promise<StartedPaste> => {
      const outcome = getClipboardImagePaster("term-1")!();
      await act(async () => {
        await settle();
      });
      return { reports: (expected) => expect(outcome).resolves.toBe(expected) };
    };

    describe.each([
      { route: "the paste event", paste: pasteThroughEvent },
      { route: "a paste key", paste: pasteThroughKey },
    ])("a clipboard image pasted through $route that lands late", ({ paste }) => {
      const CLIP = "/tmp/daintree-clipboard/clip.png";

      afterEach(() => {
        _resetCtrlVImagePasteForTests();
      });

      it("types the path when the terminal is still the one it was pasted into", async () => {
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude" });
        const pasted = await paste();
        await release();

        expect(lastWrittenPayload()).toBe(`${formatAtFileToken(CLIP)} `);
        expect(notify).not.toHaveBeenCalled();
        await pasted.reports("inserted");
      });

      it("offers the path instead of typing it when the user typed meanwhile", async () => {
        const { release } = holdMaterialize();
        const onInput = vi.fn();
        renderFileTransferHook({ detectedAgentId: "claude", onInput });
        const pasted = await paste();

        terminalInstanceService.notifyUserInput("term-1", "x");
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(onInput).not.toHaveBeenCalled();
        expect(notice()).toMatchObject({
          title: "File not inserted",
          message: "The terminal's input changed before the transfer finished.",
          labels: ["Insert path", "Copy path"],
        });
        await pasted.reports("failed");
        await notice().act("Copy path");
        expect(copyWithToast).toHaveBeenCalledWith("Path", CLIP);
      });

      it("offers the path when the agent exited to a shell meanwhile", async () => {
        const { release } = holdMaterialize();
        const { rerender } = renderFileTransferHook({ launchAgentId: "claude" });
        const pasted = await paste();

        rerender({ launchAgentId: "claude", agentState: "exited" });
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().message).toBe(
          "The agent in the terminal changed before the transfer finished."
        );
        await pasted.reports("failed");
      });

      it("offers the path when another agent took the terminal meanwhile", async () => {
        const { release } = holdMaterialize();
        const { rerender } = renderFileTransferHook({ detectedAgentId: "claude" });
        const pasted = await paste();

        rerender({ detectedAgentId: "codex" });
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().message).toBe(
          "The agent in the terminal changed before the transfer finished."
        );
        await pasted.reports("failed");
      });

      it("offers the path when the agent restarted under the same name", async () => {
        panelState.panelsById = { "term-1": { restartKey: 1 } };
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude" });
        const pasted = await paste();

        panelState.panelsById = { "term-1": { restartKey: 2 } };
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().message).toBe(
          "The agent in the terminal changed before the transfer finished."
        );
        await pasted.reports("failed");
      });

      it("offers the path when the pane moved to another worktree", async () => {
        panelState.panelsById = { "term-1": { worktreeId: "wt-a" } };
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude" });
        const pasted = await paste();

        panelState.panelsById = { "term-1": { worktreeId: "wt-b" } };
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice().message).toBe(
          "The terminal moved to another worktree before the transfer finished."
        );
        await pasted.reports("failed");
      });

      it("only offers a copy once the PTY has exited", async () => {
        panelState.panelsById = { "term-1": { hasPty: true } };
        const { release } = holdMaterialize();
        renderFileTransferHook({ detectedAgentId: "claude" });
        const pasted = await paste();

        panelState.panelsById = { "term-1": { hasPty: false, runtimeStatus: "exited" } };
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice()).toMatchObject({
          message: "The terminal isn't taking input.",
          labels: ["Copy path"],
        });
        await pasted.reports("failed");
      });

      it("inserts the offered path, formatted for what runs now, when asked", async () => {
        const { release } = holdMaterialize();
        const { rerender } = renderFileTransferHook({ detectedAgentId: "claude" });
        const pasted = await paste();
        rerender({});
        await release();
        expect(terminalClient.write).not.toHaveBeenCalled();
        await pasted.reports("failed");

        await notice().act("Insert path");

        expect(terminalClient.write).toHaveBeenCalledTimes(1);
        expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional(CLIP)} `);
      });

      it("offers the path when the input locked and unlocked again meanwhile", async () => {
        const { release } = holdMaterialize();
        const { rerender } = renderFileTransferHook({ detectedAgentId: "claude" });
        const pasted = await paste();

        rerender({ detectedAgentId: "claude", isInputLocked: true });
        rerender({ detectedAgentId: "claude", isInputLocked: false });
        await release();

        expect(terminalClient.write).not.toHaveBeenCalled();
        expect(notice()).toMatchObject({
          message: "The terminal was locked before the transfer finished.",
          labels: ["Insert path", "Copy path"],
        });
        await pasted.reports("failed");
      });

      it("still types the path when only the cwd moved", async () => {
        const { release } = holdMaterialize(() => `${CWD}/shots/clip.png`);
        let cwd = "/srv/elsewhere";
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => cwd });
        const pasted = await paste();
        cwd = CWD;
        await release();

        expect(lastWrittenPayload().trimEnd()).toBe("@shots/clip.png");
        expect(notify).not.toHaveBeenCalled();
        await pasted.reports("inserted");
      });
    });
  });

  describe("where a drop on an agent terminal goes", () => {
    const sourceFor = (path: string) => ({
      kind: "local",
      path,
      name: path.split("/").pop(),
      size: 0,
    });

    /** The pane's input bar, as the drop routing sees it. */
    function registerInputBar(overrides: Partial<PaneDropTarget> = {}) {
      const take = vi.fn<PaneDropTarget["take"]>(() => true);
      registerPaneDropTarget("term-1", "hybridInput", {
        canTake: () => true,
        take,
        ...overrides,
      });
      return overrides.take ? vi.mocked(overrides.take) : take;
    }

    it.each([
      ["a local", false],
      ["a remote", true],
    ])(
      "goes to the input bar in %s window when a click on the terminal would focus it",
      async (_, remote) => {
        if (remote) window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
        try {
          const materializer = vi.fn();
          setRemoteMaterializer(materializer);
          const take = registerInputBar();
          const onDropSelect = vi.fn();
          renderFileTransferHook({
            detectedAgentId: "claude",
            onDropSelect,
            dropClickTarget: () => "hybridInput",
          });
          await dropFiles([fileAt("a.png", "/Users/me/a.png")]);

          expect(take).toHaveBeenCalledWith([sourceFor("/Users/me/a.png")]);
          expect(onDropSelect).toHaveBeenCalled();
          expect(materializer).not.toHaveBeenCalled();
          expect(terminalClient.write).not.toHaveBeenCalled();
        } finally {
          delete window.__DAINTREE_HOST_ID__;
        }
      }
    );

    it("lands on the terminal when a click there would focus it, whatever holds the keyboard", async () => {
      const take = registerInputBar();
      const barEditor = document.createElement("div");
      barEditor.tabIndex = 0;
      document.body.appendChild(barEditor);
      barEditor.focus();
      try {
        renderFileTransferHook({
          detectedAgentId: "claude",
          cwdProvider: () => CWD,
          dropClickTarget: () => "xterm",
        });
        await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);
      } finally {
        barEditor.remove();
      }

      expect(take).not.toHaveBeenCalled();
      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    it("asks where a click would go at each drop", async () => {
      const take = registerInputBar();
      let onClick: "hybridInput" | "xterm" = "hybridInput";
      renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
        dropClickTarget: () => onClick,
      });
      await dropFiles([fileAt("a.ts", `${CWD}/a.ts`)]);
      expect(take).toHaveBeenCalledTimes(1);
      expect(terminalClient.write).not.toHaveBeenCalled();

      onClick = "xterm";
      await dropFiles([fileAt("b.ts", `${CWD}/b.ts`)]);
      expect(take).toHaveBeenCalledTimes(1);
      expect(lastWrittenPayload().trimEnd()).toBe("@b.ts");
    });

    it("asks the pane's latest callback, and xterm once it has none", async () => {
      const take = registerInputBar();
      const { rerender } = renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
        dropClickTarget: () => "xterm",
      });

      rerender({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
        dropClickTarget: () => "hybridInput",
      });
      await dropFiles([fileAt("a.ts", `${CWD}/a.ts`)]);
      expect(take).toHaveBeenCalledTimes(1);
      expect(terminalClient.write).not.toHaveBeenCalled();

      rerender({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropFiles([fileAt("b.ts", `${CWD}/b.ts`)]);
      expect(take).toHaveBeenCalledTimes(1);
      expect(lastWrittenPayload().trimEnd()).toBe("@b.ts");
    });

    it("lands on the terminal when there is no pane to ask", async () => {
      const take = registerInputBar();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

      expect(take).not.toHaveBeenCalled();
      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    it("lands on the terminal when the pane has no input bar", async () => {
      renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
        dropClickTarget: () => "hybridInput",
      });
      await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    it("lands on the terminal when the input bar declines it", async () => {
      const take = registerInputBar({ take: vi.fn(() => false) });
      const onDropSelect = vi.fn();
      renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
        onDropSelect,
        dropClickTarget: () => "hybridInput",
      });
      await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

      expect(take).toHaveBeenCalledTimes(1);
      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
      expect(onDropSelect).toHaveBeenCalledTimes(1);
    });

    it("lands on the terminal when the bar a click would focus can't take a drop", async () => {
      const take = registerInputBar({ canTake: () => false });
      renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
        dropClickTarget: () => "hybridInput",
      });
      await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

      expect(take).not.toHaveBeenCalled();
      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");
    });

    it("keeps a plain shell's drop on the terminal wherever a click would go", async () => {
      const take = registerInputBar();
      renderFileTransferHook({ dropClickTarget: () => "hybridInput" });
      await dropFiles([fileAt("a.ts", "/Users/test/a.ts")]);

      expect(take).not.toHaveBeenCalled();
      expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional("/Users/test/a.ts")} `);
    });

    it("lights the input bar rather than the terminal for a drag the bar would take", async () => {
      registerInputBar();
      let onClick: "hybridInput" | "xterm" = "hybridInput";
      const { result } = renderFileTransferHook({
        detectedAgentId: "claude",
        dropClickTarget: () => onClick,
      });
      const bar = renderHook(() => usePaneDropHighlight("term-1", "hybridInput"));

      act(() => {
        container.dispatchEvent(makeDragEvent("dragenter", true));
      });
      expect(result.current).toBe(false);
      expect(bar.result.current).toBe(true);

      onClick = "xterm";
      act(() => {
        container.dispatchEvent(makeDragEvent("dragover", true));
      });
      expect(result.current).toBe(true);
      expect(bar.result.current).toBe(false);

      act(() => {
        container.dispatchEvent(makeDragEvent("dragleave", true));
      });
      expect(result.current).toBe(false);
      expect(bar.result.current).toBe(false);
    });

    it("hands the input bar a drop the terminal can't take", async () => {
      panelState.panelsById = { "term-1": { runtimeStatus: "exited" } };
      const take = registerInputBar();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropFiles([fileAt("a.ts", `${CWD}/a.ts`)]);

      expect(take).toHaveBeenCalledTimes(1);
      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("takes a drop the input bar hands it, and declines one while locked", async () => {
      const handed: TransferSource[] = [
        { kind: "local", path: `${CWD}/src/App.tsx`, name: "App.tsx", size: 0 },
      ];
      const { rerender } = renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
      });
      let taken = false;
      await act(async () => {
        taken = routePaneDrop("term-1", "xterm", handed);
        await settle();
      });
      expect(taken).toBe(true);
      expect(lastWrittenPayload().trimEnd()).toBe("@src/App.tsx");

      vi.mocked(terminalClient.write).mockClear();
      rerender({ detectedAgentId: "claude", cwdProvider: () => CWD, isInputLocked: true });
      expect(routePaneDrop("term-1", "xterm", handed)).toBe(false);
      expect(terminalClient.write).not.toHaveBeenCalled();
    });
  });

  describe("in a window attached to a remote host", () => {
    beforeEach(() => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
    });

    afterEach(() => {
      delete window.__DAINTREE_HOST_ID__;
      _resetPaneDropRoutingForTests();
      _resetPendingUploadsForTests();
      _resetCtrlVImagePasteForTests();
    });

    function holdUploads(hostPathFor: (source: MaterializeSource) => string) {
      const waiting: Array<() => void> = [];
      const failing: Array<() => void> = [];
      setRemoteMaterializer(
        (source) =>
          new Promise<MaterializeResult>((resolve, reject) => {
            waiting.push(() =>
              resolve({ hostPath: hostPathFor(source), displayName: "x", bytes: null })
            );
            failing.push(() => reject(new Error("Not connected to studio-01.")));
          })
      );
      const finish = async (ok = true) => {
        await act(async () => {
          for (const settleOne of (ok ? waiting : failing).splice(0)) settleOne();
          await settle();
        });
      };
      return finish;
    }

    it("uploads under the terminal's chip when the input bar declines", async () => {
      const finish = holdUploads(() => "/tmp/daintree-inbox/files/x/a.md");
      const take = vi.fn(() => false);
      registerPaneDropTarget("term-1", "hybridInput", { canTake: () => true, take });
      renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => "/tmp",
        dropClickTarget: () => "hybridInput",
      });
      await dropFiles([fileAt("a.md", "/Users/me/a.md")]);

      expect(take).toHaveBeenCalledWith([
        { kind: "local", path: "/Users/me/a.md", name: "a.md", size: 0 },
      ]);

      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(true);
      expect(terminalClient.write).not.toHaveBeenCalled();
      await finish();

      expect(lastWrittenPayload().trimEnd()).toContain("daintree-inbox/files/x/a.md");
    });

    it("writes a plain shell's path only once its upload completes, tracked meanwhile", async () => {
      const finish = holdUploads(() => "/tmp/daintree-inbox/files/x/a.txt");
      registerPaneDropTarget("term-1", "hybridInput", {
        canTake: () => true,
        take: vi.fn(() => true),
      });
      renderFileTransferHook({ dropClickTarget: () => "hybridInput" });
      await dropFiles([fileAt("a.txt", "/Users/me/a.txt")]);

      expect(terminalClient.write).not.toHaveBeenCalled();
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(true);
      await finish();

      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);
      expect(lastWrittenPayload()).toBe(
        `${quoteLaunchArgOptional("/tmp/daintree-inbox/files/x/a.txt")} `
      );
    });

    it("inserts nothing when the upload fails", async () => {
      const finish = holdUploads(() => "/unused");
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropFiles([fileAt("a.txt", "/Users/me/a.txt")]);
      await finish(false);

      expect(terminalClient.write).not.toHaveBeenCalled();
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);
    });

    it("formats against the cwd the terminal is in once the upload lands", async () => {
      const finish = holdUploads(() => "/srv/proj/docs/a.md");
      let cwd = "/srv/elsewhere";
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => cwd });
      await dropFiles([fileAt("a.md", "/Users/me/a.md")]);
      cwd = "/srv/proj";
      await finish();

      expect(lastWrittenPayload().trimEnd()).toContain("@docs/a.md");
    });

    it("keeps the host a tree drag names", async () => {
      const seen: MaterializeSource[] = [];
      setRemoteMaterializer(async (source) => {
        seen.push(source);
        throw new Error("That file is on studio-02; this window is studio-01.");
      });
      renderFileTransferHook({});
      const event = makeInternalDropEvent(encodeFileDragPaths(["/srv/a.ts"], "studio-02"));
      await act(async () => {
        container.dispatchEvent(event);
        await settle();
      });

      expect(seen).toEqual([{ kind: "host-file", path: "/srv/a.ts", hostId: "studio-02" }]);
      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("offers Ctrl+V a clipboard-image paster that reports an empty clipboard", async () => {
      setRemoteMaterializer(async () => {
        throw Object.assign(new Error("No image in clipboard"), { code: "CLIPBOARD_EMPTY" });
      });
      renderFileTransferHook({ detectedAgentId: "claude" });
      const paster = getClipboardImagePaster("term-1");
      expect(paster).not.toBeNull();
      await expect(paster!()).resolves.toBe("empty");
      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("pastes the uploaded clipboard image path on Ctrl+V", async () => {
      setRemoteMaterializer(async () => ({
        hostPath: "/tmp/daintree-inbox/clipboard/clipboard-1.png",
        displayName: "clipboard-1.png",
        bytes: null,
      }));
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await act(async () => {
        await expect(getClipboardImagePaster("term-1")!()).resolves.toBe("inserted");
      });
      expect(lastWrittenPayload()).toContain("/tmp/daintree-inbox/clipboard/clipboard-1.png");
    });

    // A clipboard image crosses the same link a drop does, so it gets the same
    // chip: progress on a slow link, and a way to stop it before a path lands.
    function holdClipboardUpload() {
      const seen: MaterializeSource[] = [];
      let finish!: () => void;
      let progress!: (fraction: number) => void;
      setRemoteMaterializer(
        (source, options) =>
          new Promise<MaterializeResult>((resolve, reject) => {
            seen.push(source);
            options?.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("Upload cancelled"), { code: "CANCELLED" }))
            );
            progress = (fraction) => options?.onProgress?.(fraction);
            finish = () =>
              resolve({
                hostPath: "/tmp/daintree-inbox/clipboard/clipboard-1.png",
                displayName: "clipboard-1.png",
                bytes: null,
              });
          })
      );
      return { seen, finish: () => finish(), progress: (fraction: number) => progress(fraction) };
    }

    it("tracks a Ctrl+V clipboard image under the terminal's chip until it lands", async () => {
      const { seen, finish, progress } = holdClipboardUpload();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      const pasted = getClipboardImagePaster("term-1")!();
      await act(async () => {
        await settle();
      });

      expect(seen).toEqual([{ kind: "clipboard-image" }]);
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(true);
      expect(terminalClient.write).not.toHaveBeenCalled();
      act(() => progress(0.5));
      expect(getPendingUploads(terminalUploadSurface("term-1"))[0]!.fraction).toBe(0.5);

      await act(async () => {
        finish();
        await expect(pasted).resolves.toBe("inserted");
      });
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);
      expect(lastWrittenPayload()).toContain("/tmp/daintree-inbox/clipboard/clipboard-1.png");
    });

    it("writes nothing when a Ctrl+V clipboard upload is cancelled from its chip", async () => {
      holdClipboardUpload();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      const pasted = getClipboardImagePaster("term-1")!();
      await act(async () => {
        await settle();
      });

      const [chip] = getPendingUploads(terminalUploadSurface("term-1"));
      expect(chip).toBeDefined();
      await act(async () => {
        chip!.cancel();
        // A cancel is not an empty clipboard: Ctrl+V must not fall through to ^V.
        await expect(pasted).resolves.toBe("failed");
      });
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);
      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("types a pasted clipboard image's host path once its tracked upload lands", async () => {
      const { finish } = holdClipboardUpload();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await act(async () => {
        container.dispatchEvent(makePasteEvent(true));
        await settle();
      });
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(true);
      expect(terminalClient.write).not.toHaveBeenCalled();

      await act(async () => {
        finish();
        await settle();
      });
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);
      expect(terminalClient.write).toHaveBeenCalledTimes(1);
      expect(lastWrittenPayload()).toContain("/tmp/daintree-inbox/clipboard/clipboard-1.png");
    });

    it("tracks a pasted clipboard image under the terminal's chip, and a cancel writes nothing", async () => {
      holdClipboardUpload();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await act(async () => {
        container.dispatchEvent(makePasteEvent(true));
        await settle();
      });

      const [chip] = getPendingUploads(terminalUploadSurface("term-1"));
      expect(chip).toBeDefined();
      await act(async () => {
        chip!.cancel();
        await settle();
      });
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);
      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    describe("a folder dropped from this machine", () => {
      // A name a shell would split, so a plain shell's spelling has to quote it.
      const FOLDER_HOST_PATH = "/tmp/daintree-inbox/files/20261105-a1/Q3 designs";

      beforeEach(() => {
        _resetUploadConfirmForTests();
        registerUploadConfirmHost(Symbol("host"));
      });

      /** The view's real remote materializer over a fake bridge where every path is a folder. */
      function installFolderSends() {
        const fileTransfer = {
          statLocalFile: vi.fn(async () => ({ size: 96, isDirectory: true })),
          uploadLocalFile: vi.fn(),
          uploadBytes: vi.fn(),
          summarizeLocalFolder: vi.fn(async (): Promise<LocalFolderSummaryResult> => ({
            status: "ready",
            summary: {
              rootName: "Q3 designs",
              totals: { fileCount: 2, folderCount: 1, totalBytes: 30 },
              lowerBound: false,
              hidden: { fileCount: 0, folderCount: 0, totalBytes: 0, paths: [] },
              largest: [],
              notCopied: { count: 0, items: [] },
            },
            handle: "fedcba9876543210fedcba9876543210",
          })),
          uploadLocalFolder: vi.fn(async (): Promise<UploadLocalFolderResult> => ({
            status: "sent",
            hostPath: FOLDER_HOST_PATH,
            totals: { fileCount: 2, folderCount: 1, totalBytes: 30 },
          })),
          cancel: vi.fn(async () => {}),
          onEvent: () => () => {},
        };
        let opIds = 0;
        setRemoteMaterializer(
          createRemoteMaterializer({
            hostId: "studio-01",
            hostLabel: () => "studio-01",
            localLabel: "This Mac",
            fileTransfer,
            saveClipboardImage: vi.fn(),
            confirmLargeUpload: vi.fn(async () => true),
            confirmReplace: vi.fn(async () => true),
            confirmFolder: (request, signal) =>
              askUploadQuestion({ kind: "folder", ...request }, signal ? { signal } : {}),
            addToProjectKey: "Option",
            reportFailure: vi.fn(),
            mintOperationId: () => `op-${++opIds}`,
          })
        );
        return fileTransfer;
      }

      /** Answers the folder question; a yes waits for the path to be typed. */
      async function answerFolderQuestion(yes: boolean) {
        await vi.waitFor(() => expect(currentUploadQuestion()?.question.kind).toBe("folder"));
        await act(async () => {
          currentUploadQuestion()!.answer(yes);
          await vi.waitFor(() =>
            yes
              ? expect(terminalClient.write).toHaveBeenCalled()
              : expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false)
          );
          await settle();
        });
      }

      it("types an agent the folder's host path as an @ token once it is sent", async () => {
        installFolderSends();
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => "/srv/proj" });
        await dropFiles([fileAt("Q3 designs", "/Users/me/Q3 designs")]);
        expect(terminalClient.write).not.toHaveBeenCalled();

        await answerFolderQuestion(true);
        expect(lastWrittenPayload().trimEnd()).toBe(formatAtFileToken(FOLDER_HOST_PATH));
      });

      it("types a plain shell the folder's shell-quoted host path", async () => {
        installFolderSends();
        renderFileTransferHook({});
        await dropFiles([fileAt("Q3 designs", "/Users/me/Q3 designs")]);
        await answerFolderQuestion(true);
        expect(lastWrittenPayload()).toBe(`${quoteLaunchArgOptional(FOLDER_HOST_PATH)} `);
        expect(lastWrittenPayload()).not.toBe(`${FOLDER_HOST_PATH} `);
      });

      it("types nothing when the question is closed", async () => {
        const fileTransfer = installFolderSends();
        renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => "/srv/proj" });
        await dropFiles([fileAt("Q3 designs", "/Users/me/Q3 designs")]);
        await answerFolderQuestion(false);
        expect(fileTransfer.uploadLocalFolder).not.toHaveBeenCalled();
        expect(terminalClient.write).not.toHaveBeenCalled();
      });

      it("types nothing when its chip is cancelled while the question is open", async () => {
        const fileTransfer = installFolderSends();
        renderFileTransferHook({});
        await dropFiles([fileAt("Q3 designs", "/Users/me/Q3 designs")]);
        await vi.waitFor(() => expect(currentUploadQuestion()?.question.kind).toBe("folder"));
        await act(async () => {
          getPendingUploads(terminalUploadSurface("term-1"))[0]!.cancel();
          await settle();
        });
        expect(currentUploadQuestion()).toBeNull();
        expect(fileTransfer.uploadLocalFolder).not.toHaveBeenCalled();
        expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);
        expect(terminalClient.write).not.toHaveBeenCalled();
      });
    });
  });

  describe("a folder dropped in a window on this machine", () => {
    it("types the local folder in as it always has, without asking", async () => {
      _resetUploadConfirmForTests();
      registerUploadConfirmHost(Symbol("host"));
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropFiles([fileAt("designs", `${CWD}/designs`)]);
      expect(currentUploadQuestion()).toBeNull();
      expect(lastWrittenPayload().trimEnd()).toBe("@designs");
    });
  });

  // The Windows/Linux paste keys reach the clipboard image through this paster
  // in a local window too; only the Ctrl+V takeover stays remote-only, which
  // `isClipboardImageCtrlV` decides.
  describe("clipboard-image paster in a window on this machine", () => {
    afterEach(() => {
      _resetCtrlVImagePasteForTests();
    });

    it("saves the clipboard image locally and types its path", async () => {
      renderFileTransferHook();
      const paster = getClipboardImagePaster("term-1");
      expect(paster).not.toBeNull();

      await act(async () => {
        await expect(paster!()).resolves.toBe("inserted");
      });

      expect(window.electron.clipboard.saveImage).toHaveBeenCalledTimes(1);
      expect(terminalClient.write).toHaveBeenCalledWith(
        "term-1",
        `${quoteLaunchArgOptional("/tmp/daintree-clipboard/clipboard-123-abc.png")} `,
        { source: "person" }
      );
    });

    it("saves without an upload chip: nothing crosses a link here", async () => {
      let finishSave!: (value: SavedImage) => void;
      vi.mocked(window.electron.clipboard.saveImage).mockReturnValue(
        new Promise<SavedImage>((resolve) => {
          finishSave = resolve;
        })
      );
      renderFileTransferHook();
      const pasted = getClipboardImagePaster("term-1")!();
      await act(async () => {
        await settle();
      });
      expect(hasPendingUploads(terminalUploadSurface("term-1"))).toBe(false);

      await act(async () => {
        finishSave({
          filePath: "/tmp/daintree-clipboard/clipboard-123-abc.png",
          thumbnailDataUrl: "data:image/png;base64,abc",
        });
        await expect(pasted).resolves.toBe("inserted");
      });
    });

    it("reports an empty clipboard as empty and writes nothing", async () => {
      vi.mocked(window.electron.clipboard.saveImage).mockRejectedValue(
        Object.assign(new Error("No image in clipboard"), {
          name: "AppError",
          code: "CLIPBOARD_EMPTY",
        })
      );
      renderFileTransferHook({ detectedAgentId: "claude" });

      await expect(getClipboardImagePaster("term-1")!()).resolves.toBe("empty");
      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("writes nothing when input locks while the image is saved", async () => {
      let finishSave!: (value: SavedImage) => void;
      vi.mocked(window.electron.clipboard.saveImage).mockReturnValue(
        new Promise<SavedImage>((resolve) => {
          finishSave = resolve;
        })
      );
      const { rerender } = renderFileTransferHook({ isInputLocked: false });
      const pasted = getClipboardImagePaster("term-1")!();
      rerender({ isInputLocked: true });

      await act(async () => {
        finishSave({
          filePath: "/tmp/daintree-clipboard/clipboard-123-abc.png",
          thumbnailDataUrl: "data:image/png;base64,abc",
        });
        await expect(pasted).resolves.toBe("failed");
      });
      expect(terminalClient.write).not.toHaveBeenCalled();
    });

    it("unregisters the paster on unmount", () => {
      const { unmount } = renderFileTransferHook();
      unmount();
      expect(getClipboardImagePaster("term-1")).toBeNull();
    });
  });

  // --- Cleanup test ---

  it("removes event listeners on unmount", () => {
    const { unmount } = renderFileTransferHook();
    unmount();

    // After unmount, events should not trigger any behavior
    const event = makePasteEvent(true);
    container.dispatchEvent(event);

    expect(window.electron.clipboard.saveImage).not.toHaveBeenCalled();
    expect(terminalClient.write).not.toHaveBeenCalled();
  });

  // The paste case above cannot see the four drag listeners, so dropping every
  // drag cleanup would still pass it.
  it("removes the drag listeners on unmount", async () => {
    const { unmount } = renderFileTransferHook({ detectedAgentId: "claude" });
    unmount();

    const { event: over, dataTransfer } = makeInternalDragEvent("dragover");
    dataTransfer.dropEffect = "copy";
    container.dispatchEvent(over);
    container.dispatchEvent(makeInternalDropEvent(encodeFileDragPaths([`${CWD}/src/App.tsx`])));
    await settle();

    expect(over.defaultPrevented).toBe(false);
    expect(dataTransfer.dropEffect).toBe("copy");
    expect(terminalClient.write).not.toHaveBeenCalled();
  });

  // --- The drop leaves the pane selected and ready to type into (#11809) ---
  describe("selection", () => {
    it("selects the pane, then asks it for its terminal", async () => {
      const onDropSelect = vi.fn();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD, onDropSelect });
      await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

      // The request is what keeps the selected pane's focus pass off the input
      // bar the paths bypassed. Nothing about the pane moves until the paths
      // are actually delivered.
      expect(requestPaneFocus).toHaveBeenCalledExactlyOnceWith("term-1", "xterm");
      expect(vi.mocked(terminalClient.write).mock.invocationCallOrder[0]!).toBeLessThan(
        onDropSelect.mock.invocationCallOrder[0]!
      );
      expect(onDropSelect.mock.invocationCallOrder[0]!).toBeLessThan(
        requestPaneFocus.mock.invocationCallOrder[0]!
      );
      expect(terminalInstanceService.focus).toHaveBeenCalledWith("term-1");
    });

    // A pane takes the request itself, and a held one hands the keyboard to
    // its recovery controls instead of the terminal behind them.
    it("leaves the keyboard to a pane that took the request", async () => {
      requestPaneFocus.mockReturnValueOnce(true);
      const onDropSelect = vi.fn();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD, onDropSelect });
      await dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]);

      expect(onDropSelect).toHaveBeenCalledTimes(1);
      expect(requestPaneFocus).toHaveBeenCalledExactlyOnceWith("term-1", "xterm");
      expect(terminalInstanceService.focus).not.toHaveBeenCalled();
    });

    // The gesture is one drop however many files rode on it, so the pane is
    // selected once — not once per path, which would be invisible here but real
    // in the wake and MRU stamping `setFocused` drives.
    it("selects once per drop, not once per path", async () => {
      const onDropSelect = vi.fn();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD, onDropSelect });
      await dropInternalPaths([`${CWD}/a.ts`, `${CWD}/b.ts`, `${CWD}/c.ts`]);

      expect(terminalClient.write).toHaveBeenCalledTimes(1);
      expect(onDropSelect).toHaveBeenCalledTimes(1);
    });

    it("selects the pane for an in-app drag exactly as it does for an OS drop", async () => {
      const onDropSelect = vi.fn();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD, onDropSelect });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(requestPaneFocus).toHaveBeenCalledExactlyOnceWith("term-1", "xterm");
      expect(onDropSelect).toHaveBeenCalledTimes(1);
      expect(terminalInstanceService.focus).toHaveBeenCalledWith("term-1");
    });

    /**
     * Nothing about the pane moved, and then a drop that IS accepted moves it —
     * so the absence above is the guard doing its job rather than a hook that
     * never selects anything. Renders its own hook per call: the hook binds to
     * the shared container, so two live at once would both answer one drop.
     */
    async function expectRejectedThenAcceptedDrop(
      options: HookProps,
      rejectedDrop: () => Promise<unknown>,
      accept: (
        hook: ReturnType<typeof renderFileTransferHook>,
        onDropSelect: () => void
      ) => Promise<unknown>
    ) {
      const onDropSelect = vi.fn();
      const hook = renderFileTransferHook({ cwdProvider: () => CWD, onDropSelect, ...options });
      await rejectedDrop();

      expect(terminalClient.write).not.toHaveBeenCalled();
      expect(requestPaneFocus).not.toHaveBeenCalled();
      expect(onDropSelect).not.toHaveBeenCalled();
      expect(terminalInstanceService.focus).not.toHaveBeenCalled();

      await accept(hook, onDropSelect);

      expect(requestPaneFocus).toHaveBeenCalledWith("term-1", "xterm");
      expect(onDropSelect).toHaveBeenCalledTimes(1);
      expect(terminalInstanceService.focus).toHaveBeenCalledWith("term-1");
    }

    // A terminal that took nothing has not been pointed at in any sense that
    // should move the selection off whatever the user was already typing into.
    it("selects nothing while the input is locked", async () => {
      await expectRejectedThenAcceptedDrop(
        { isInputLocked: true },
        () => dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)]),
        async (hook, onDropSelect) => {
          // Unlocking reuses the same hook rather than rendering a second one,
          // which would leave two listener sets answering the one drop below.
          hook.rerender({ cwdProvider: () => CWD, onDropSelect, isInputLocked: false });
          await dropInternalPaths([`${CWD}/src/App.tsx`]);
        }
      );
    });

    // The OS declined to resolve a path, so there is nothing referenceable.
    it("selects nothing when no dropped file resolves to a path", async () => {
      await expectRejectedThenAcceptedDrop(
        { detectedAgentId: "claude" },
        () => dropFiles([fileAt("no-path.txt")]),
        () => dropFiles([fileAt("App.tsx", `${CWD}/src/App.tsx`)])
      );
    });

    // A relative path names nothing the agent could open, so the whole payload
    // is rejected rather than partially delivered.
    it("selects nothing when the in-app payload is rejected", async () => {
      await expectRejectedThenAcceptedDrop(
        { detectedAgentId: "claude" },
        () => dropInternalPaths(["relative/App.tsx"]),
        () => dropInternalPaths([`${CWD}/src/App.tsx`])
      );
    });

    // Pasting an image writes the same kind of reference, but the pointer never
    // pointed anywhere — the pane the user is typing into is already the target.
    it("does not select the pane for an image paste", async () => {
      const onDropSelect = vi.fn();
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD, onDropSelect });
      await pasteImage();

      expect(terminalClient.write).toHaveBeenCalledTimes(1);
      expect(onDropSelect).not.toHaveBeenCalled();
      expect(requestPaneFocus).not.toHaveBeenCalled();
      expect(terminalInstanceService.focus).not.toHaveBeenCalled();

      // The same hook, now given a gesture that did point somewhere.
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(onDropSelect).toHaveBeenCalledTimes(1);
      expect(terminalInstanceService.focus).toHaveBeenCalledWith("term-1");
    });

    // The owning pane rebuilds this callback every render. Reading it through a
    // ref is what lets the listeners stay registered across those renders, so a
    // stale capture would only ever show up after one.
    it("calls the callback the latest render supplied", async () => {
      const stale = vi.fn();
      const fresh = vi.fn();
      const { rerender } = renderFileTransferHook({
        detectedAgentId: "claude",
        cwdProvider: () => CWD,
        onDropSelect: stale,
      });
      rerender({ detectedAgentId: "claude", cwdProvider: () => CWD, onDropSelect: fresh });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(stale).not.toHaveBeenCalled();
      expect(fresh).toHaveBeenCalledTimes(1);
    });

    // The Assistant overlay and the Dev Preview console both run this hook over
    // a PTY that owns no selectable pane, so they pass no callback. Their own
    // surface still takes the keyboard; what they must never do is reach for a
    // panel id they don't have.
    it("still focuses the xterm when no pane owns the terminal", async () => {
      renderFileTransferHook({ detectedAgentId: "claude", cwdProvider: () => CWD });
      await dropInternalPaths([`${CWD}/src/App.tsx`]);

      expect(terminalClient.write).toHaveBeenCalledTimes(1);
      expect(terminalInstanceService.focus).toHaveBeenCalledWith("term-1");
    });
  });
});
