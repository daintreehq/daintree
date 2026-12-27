/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import {
  act,
  render,
  renderHook,
  screen,
  cleanup,
  fireEvent,
  within,
  waitFor,
} from "@testing-library/react";
import type { HostConnection } from "@shared/types/remoteHosts";
import type { PluginContextMenuItemEntry } from "@/hooks/usePluginContextMenuItems";
import type {
  InsertFileReference,
  InsertFileReferenceRefusalReason,
} from "@/hooks/useInsertFileReference";

// Typed rather than bare `vi.fn()`: the destructuring below reads positional
// args off `mock.calls`, and an untyped double makes those `unknown[]` — which
// is exactly how a wrong-shaped call slips past a test that looks strict.
type DispatchResult = { ok: true; result: unknown } | { ok: false; error: { message: string } };
const dispatchMock = vi.fn<(id: string, args?: unknown, opts?: unknown) => Promise<DispatchResult>>(
  () => Promise.resolve({ ok: true, result: undefined })
);
vi.mock("@/services/ActionService", () => ({
  actionService: (() => ({
    dispatch: (id: string, args?: unknown, opts?: unknown) => dispatchMock(id, args, opts),
  }))(),
}));

interface NotifyPayload {
  type: string;
  title?: string;
  message?: string;
  action?: { label: string; onClick: () => void };
}
const notifyMock = vi.fn<(payload: NotifyPayload) => string>(() => "toast-1");
vi.mock("@/lib/notify", () => ({ notify: (payload: NotifyPayload) => notifyMock(payload) }));

interface CopyContextOptions {
  modified?: boolean;
  includePaths?: string[];
  scopePaths?: string[];
  scopeKind?: "file" | "folder";
}
const copyContextMock = vi.fn<
  (
    worktreeId: string,
    source: string,
    options?: CopyContextOptions,
    runSource?: string
  ) => Promise<void>
>(() => Promise.resolve());
vi.mock("@/hooks/useWorktreeActions", () => ({
  copyContextWithFeedback: (
    worktreeId: string,
    source: string,
    options?: CopyContextOptions,
    runSource?: string
  ) => copyContextMock(worktreeId, source, options, runSource),
}));

const { itemsRef, insertRef } = vi.hoisted(() => ({
  itemsRef: { current: [] as PluginContextMenuItemEntry[] },
  insertRef: {
    current: {
      canInsert: true,
      refusalReason: null,
      insert: vi.fn(() => true),
    } as InsertFileReference,
  },
}));
vi.mock("@/hooks/usePluginContextMenuItems", () => ({
  usePluginContextMenuItems: () => itemsRef.current,
}));
vi.mock("@/hooks/useInsertFileReference", () => ({
  useInsertFileReference: () => insertRef.current,
}));

// The platform decides the reveal wording; pin it so the assertions name one
// label instead of a three-way alternation.
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isMac: () => true,
  isWindows: () => false,
}));

import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { primeRadix } from "@/components/ui/radix-loader";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { _resetPluginRuntimeStoreForTest, usePluginRuntimeStore } from "@/store/pluginRuntimeStore";
import { _resetCopyFlashForTests, getCopyFlash, invalidateCopyFlash } from "@/lib/copyFlash";
import { _resetHostPlatformForTests, setHostPlatformInfo } from "@/hooks/useHostPlatform";
import {
  isFileRowMenuKey,
  useFileRowMenuItems,
  type FileRowMenuItemOptions,
  type FileRowMenuSurface,
  type FileRowMenuTarget,
} from "../useFileRowMenuItems";

const WORKTREE = "/repo";

// Typed at the declaration rather than cast at each use: `navigator.clipboard`
// is `Clipboard`, so reading `.mock` off it needs an assertion that the ratchet
// counts. One typed double serves every assertion here.
const writeTextMock = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());

function target(overrides: Partial<FileRowMenuTarget> = {}): FileRowMenuTarget {
  return {
    absolutePath: "/repo/src/index.ts",
    relativePath: "src/index.ts",
    name: "index.ts",
    isDirectory: false,
    status: "modified",
    ...overrides,
  };
}

function Harness({
  surface,
  row,
  options,
}: {
  surface?: Partial<FileRowMenuSurface>;
  row?: Partial<FileRowMenuTarget>;
  options?: FileRowMenuItemOptions;
}) {
  const { renderItems } = useFileRowMenuItems({
    worktreePath: WORKTREE,
    worktreeId: "wt-1",
    copyTreeRunSource: "file-browser",
    ...surface,
  });
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div role="button" tabIndex={0} aria-label="row">
          row
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>{renderItems(target(row), options)}</ContextMenuContent>
    </ContextMenu>
  );
}

async function openMenu(props: React.ComponentProps<typeof Harness> = {}): Promise<HTMLElement> {
  render(<Harness {...props} />);
  fireEvent.contextMenu(screen.getByRole("button", { name: "row" }));
  return screen.findByRole("menu");
}

function labels(menu: HTMLElement): string[] {
  return within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent ?? "");
}

function separatorCount(menu: HTMLElement): number {
  return within(menu).queryAllByRole("separator").length;
}

/**
 * A menu's rows in DOM order — items, group labels and rules alike, with rules
 * written as `---`.
 *
 * `labels()` sees only menuitems and `separatorCount()` only counts, so between
 * them a rule moved to the top of a menu, or a group label rendered away from
 * the group it names, reads as correct. Placement is the whole claim in a
 * regrouped menu, so it gets an assertion that can see it. The content's own
 * scroll-shadow overlays are `aria-hidden` and drop out.
 */
function structure(menu: HTMLElement): string[] {
  return [...menu.children]
    .filter((node) => node.getAttribute("aria-hidden") !== "true")
    .map((node) => (node.getAttribute("role") === "separator" ? "---" : (node.textContent ?? "")));
}

/**
 * Opens a nested submenu and hands back its content.
 *
 * `SubContent` is Presence-gated: its items are not in the DOM at all until the
 * trigger fires, so an assertion that skipped this step would look for nothing,
 * find nothing, and pass for the wrong reason. Clicked rather than hovered —
 * Radix opens synchronously on click, while the pointer path arms a 100ms timer
 * this suite would then have to fake. The content is found by name because
 * `SubContent` is labelled by its trigger and lands in a portal outside `menu`.
 */
async function openSubmenu(menu: HTMLElement, name: string): Promise<HTMLElement> {
  fireEvent.click(within(menu).getByRole("menuitem", { name }));
  return screen.findByRole("menu", { name });
}

beforeAll(async () => {
  await primeRadix();
});

beforeEach(() => {
  // Reset the implementation, not just the calls: the reveal-failure test swaps
  // it, and restoring inline leaves the next test running against a rejecting
  // dispatch the moment an assertion before the restore fails.
  dispatchMock.mockReset();
  dispatchMock.mockImplementation(() => Promise.resolve({ ok: true, result: undefined }));
  notifyMock.mockClear();
  copyContextMock.mockClear();
  itemsRef.current = [];
  insertRef.current = { canInsert: true, refusalReason: null, insert: vi.fn(() => true) };
  writeTextMock.mockReset();
  writeTextMock.mockResolvedValue(undefined);
  _resetCopyFlashForTests();
  useAnnouncerStore.setState({ polite: null, assertive: null });
  Object.assign(navigator, { clipboard: { writeText: writeTextMock } });
});

afterEach(() => {
  // Unmounted first, so the reset doesn't notify a subscriber still on screen.
  cleanup();
  _resetPluginRuntimeStoreForTest();
});

describe("useFileRowMenuItems — canonical order", () => {
  it("keeps only the direct actions at the root and nests the copies", async () => {
    const menu = await openMenu();

    // The rule is asserted in place, not counted: it is the one thing here that
    // can end up leading, trailing or doubled as items drop out.
    expect(structure(menu)).toEqual([
      "Open diff",
      "Open file",
      "Open in editor",
      "Reveal in Finder",
      expect.stringContaining("Insert file reference"),
      "---",
      "Copy",
      "---",
      "Discard changes",
      "Trash file",
    ]);
  });

  it("renders the copies in the documented order inside the Copy submenu", async () => {
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    // CopyTree is set apart from the clipboard strings, and the rule sits
    // between them rather than merely existing somewhere in the submenu.
    expect(structure(copy)).toEqual([
      "Copy context",
      "---",
      "Copy path",
      "Copy relative path",
      "Copy file name",
      "Copy file contents",
    ]);
  });

  it("nests plugin items under Extensions rather than trailing the root", async () => {
    itemsRef.current = [
      { pluginId: "acme", item: { label: "Acme thing", actionId: "acme.do", location: "file" } },
    ];
    const menu = await openMenu();

    // The whole point of the nesting: the root is the same height whatever is
    // installed, and a third party can no longer render past the core. Pinned
    // as a sequence so the second rule has to sit between Copy and Extensions
    // rather than merely exist.
    expect(structure(menu)).toEqual([
      "Open diff",
      "Open file",
      "Open in editor",
      "Reveal in Finder",
      expect.stringContaining("Insert file reference"),
      "---",
      "Copy",
      "---",
      "Extensions",
      "---",
      "Discard changes",
      "Trash file",
    ]);

    const extensions = await openSubmenu(menu, "Extensions");
    // A lone contributor needs no provenance label above its own items, and no
    // rule to divide it from a group that isn't there.
    expect(structure(extensions)).toEqual(["Acme thing"]);
  });

  it("groups the submenu by contributor when more than one plugin adds items", async () => {
    itemsRef.current = [
      { pluginId: "acme", item: { label: "Acme thing", actionId: "acme.do", location: "file" } },
      { pluginId: "beta", item: { label: "Beta thing", actionId: "beta.do", location: "file" } },
      { pluginId: "acme", item: { label: "Acme other", actionId: "acme.other", location: "file" } },
    ];
    const menu = await openMenu();
    const extensions = await openSubmenu(menu, "Extensions");

    // Grouped by contributor in first-seen order — acme's second item joins its
    // first rather than staying where it happened to be contributed. Asserted
    // as one sequence because a label that doesn't sit above its own group is
    // worse than no label: it credits the wrong extension.
    expect(structure(extensions)).toEqual([
      "acme",
      "Acme thing",
      "Acme other",
      "---",
      "beta",
      "Beta thing",
    ]);
  });

  it("opens and closes the Copy submenu from the keyboard", async () => {
    // Nesting is only honest if it is reachable without a mouse. Every other
    // submenu test here opens by click, so a regression that kept the click
    // path and broke ArrowRight — or lost the trigger on the way back out —
    // would leave the whole suite green with the copies unreachable.
    const menu = await openMenu();
    const trigger = within(menu).getByRole("menuitem", { name: "Copy" });

    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowRight" });

    const copy = await screen.findByRole("menu", { name: "Copy" });
    await waitFor(() => expect(copy.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(copy, { key: "ArrowLeft" });

    await waitFor(() => expect(screen.queryByRole("menu", { name: "Copy" })).toBeNull());
    // Back on the trigger, not stranded on the document — the root menu is
    // still open and still navigable.
    expect(document.activeElement).toBe(trigger);
  });
});

describe("useFileRowMenuItems — Extensions group labels (#13764)", () => {
  // A contribution's `pluginId` is the host's instance key, so a project
  // plugin's raw id carries a machine-local project id (#12211).
  const PROJECT_KEY = "project__b6700c7a__gregpriday.video-manager";

  function contribution(pluginId: string, label: string, actionId: string) {
    return { pluginId, item: { label, actionId, location: "file" as const } };
  }

  function nameProjectPlugin(displayName: string, devMode = false) {
    usePluginRuntimeStore.setState({
      pluginMetaById: new Map([[PROJECT_KEY, { devMode, displayName }]]),
    });
  }

  it("labels each group with the plugin's display name, never its instance key", async () => {
    // An installed plugin and a project build of the same manifest are separate
    // instances, so each heading is looked up by its own key.
    usePluginRuntimeStore.setState({
      pluginMetaById: new Map([
        [PROJECT_KEY, { devMode: false, displayName: "Video Manager (project)" }],
        ["gregpriday.video-manager", { devMode: false, displayName: "Video Manager" }],
      ]),
    });
    itemsRef.current = [
      contribution(PROJECT_KEY, "Trim clip", "vm.trim"),
      contribution("gregpriday.video-manager", "Export clip", "vm.export"),
    ];
    const extensions = await openSubmenu(await openMenu(), "Extensions");

    expect(structure(extensions)).toEqual([
      "Video Manager (project)",
      "Trim clip",
      "---",
      "Video Manager",
      "Export clip",
    ]);
  });

  it("falls back to the manifest id before the runtime snapshot lands", async () => {
    itemsRef.current = [
      contribution(PROJECT_KEY, "Trim clip", "vm.trim"),
      contribution("beta", "Beta thing", "beta.do"),
    ];
    const extensions = await openSubmenu(await openMenu(), "Extensions");

    expect(structure(extensions)).toEqual([
      "gregpriday.video-manager",
      "Trim clip",
      "---",
      "beta",
      "Beta thing",
    ]);
  });

  it("renames an open submenu's heading when the snapshot lands", async () => {
    itemsRef.current = [
      contribution(PROJECT_KEY, "Trim clip", "vm.trim"),
      contribution("beta", "Beta thing", "beta.do"),
    ];
    await openSubmenu(await openMenu(), "Extensions");

    act(() => nameProjectPlugin("Video Manager"));

    expect(structure(screen.getByRole("menu", { name: "Extensions" }))[0]).toBe("Video Manager");
  });

  it("keeps renderItems stable across snapshots that rename no contributor", () => {
    // The runtime store rebuilds every meta record on each provenance pull. A
    // surface re-rendering on those would rebuild the menu of every row in a
    // long listing over a change it can't show.
    itemsRef.current = [
      contribution(PROJECT_KEY, "Trim clip", "vm.trim"),
      contribution("beta", "Beta thing", "beta.do"),
    ];
    nameProjectPlugin("Video Manager");
    const { result } = renderHook(() =>
      useFileRowMenuItems({
        worktreePath: WORKTREE,
        worktreeId: "wt-1",
        copyTreeRunSource: "file-browser",
      })
    );
    const initial = result.current.renderItems;

    act(() => nameProjectPlugin("Video Manager", true));
    expect(result.current.renderItems).toBe(initial);

    act(() => nameProjectPlugin("Video Manager 2"));
    expect(result.current.renderItems).not.toBe(initial);
  });
});

describe("useFileRowMenuItems — conditional items", () => {
  it("drops Open diff for a file with no changes", async () => {
    const menu = await openMenu({ row: { status: null } });
    expect(labels(menu)).not.toContain("Open diff");
    expect(labels(menu)).toContain("Open file");
  });

  it("keeps Open diff when the surface says the row has changes despite a null status", async () => {
    const menu = await openMenu({ row: { status: null }, options: { hasChanges: true } });
    expect(labels(menu)).toContain("Open diff");
  });

  it("drops Open file, and only that, where the surface already shows the file", async () => {
    // `file.view` opens a dialog onto the file. From the file panel or the file
    // browser's viewer that is the very content on screen, so the item is noise;
    // Open in editor and Copy file contents ride the same gate and stay.
    const menu = await openMenu({ options: { showOpenFile: false } });
    const rendered = labels(menu);

    expect(rendered).not.toContain("Open file");
    expect(rendered).toContain("Open in editor");
    expect(rendered).toContain("Open diff");
    const copy = await openSubmenu(menu, "Copy");
    expect(labels(copy)).toContain("Copy file contents");
  });

  it("drops every open item for a directory but keeps the rest of the core", async () => {
    const menu = await openMenu({
      row: { isDirectory: true, relativePath: "src", name: "src", status: null },
    });
    const rendered = labels(menu);

    expect(rendered).not.toContain("Open diff");
    expect(rendered).not.toContain("Open file");
    expect(rendered).not.toContain("Open in editor");
    // With every open item gone the direct-action block is Reveal and Insert,
    // so the rule below them still has something above it and never leads.
    expect(structure(menu)).toEqual([
      "Reveal in Finder",
      expect.stringContaining("Insert file reference"),
      "---",
      "Copy",
    ]);

    const copy = await openSubmenu(menu, "Copy");
    expect(labels(copy)).toContain("Copy path");
    expect(labels(copy)).toContain("Copy context");
  });

  it("drops the current-content items for a deleted file but keeps its diff", async () => {
    // The file is still listed — the change set would be a lie without it — but
    // nothing is on disk, so opening it would resolve to a file-not-found.
    const menu = await openMenu({ row: { status: "deleted" } });
    const rendered = labels(menu);

    expect(rendered).toContain("Open diff");
    expect(rendered).not.toContain("Open file");
    expect(rendered).not.toContain("Open in editor");
    // Two of the three opens gone still leaves the rule with items above it.
    // Nothing on disk to delete; Discard is what brings it back.
    expect(structure(menu)).toEqual([
      "Open diff",
      "Reveal in Finder",
      expect.stringContaining("Insert file reference"),
      "---",
      "Copy",
      "---",
      "Discard changes",
    ]);

    const copy = await openSubmenu(menu, "Copy");
    expect(labels(copy)).toContain("Copy path");
  });

  it("drops Copy context on a surface with no worktree behind it", async () => {
    const menu = await openMenu({ surface: { worktreeId: null } });
    const copy = await openSubmenu(menu, "Copy");

    expect(labels(copy)).not.toContain("Copy context");
    // The rest of the core is unaffected — a file must not lose Copy path by
    // which panel lists it — and the rule that set CopyTree apart goes with it
    // rather than leading the submenu.
    expect(labels(copy)).toContain("Copy path");
    expect(separatorCount(copy)).toBe(0);
  });

  it("disables Insert file reference when no agent resolves", async () => {
    insertRef.current = {
      canInsert: false,
      refusalReason: "no-eligible-agent",
      insert: vi.fn(() => false),
    };
    const menu = await openMenu();

    const item = within(menu).getByRole("menuitem", { name: /Insert file reference/ });
    expect(item.getAttribute("data-disabled")).not.toBeNull();
  });
});

/**
 * #12207: seven different gates used to share one grey item with nothing on the
 * row to tell them apart. Each reason has to reach BOTH registers — the visible
 * meta slot and the accessible name — because `ContextMenuMeta` is `aria-hidden`
 * and a screen reader would otherwise hear the same bare label every time.
 */
describe("useFileRowMenuItems — Insert file reference refusal reasons", () => {
  const CASES: Array<[InsertFileReferenceRefusalReason, string, string]> = [
    ["no-eligible-agent", "No agent available", "Insert file reference, no agent is available"],
    [
      "multiple-eligible-agents",
      "Type to an agent",
      "Insert file reference, type to an agent first",
    ],
  ];

  async function openDisabled(reason: InsertFileReferenceRefusalReason): Promise<HTMLElement> {
    insertRef.current = { canInsert: false, refusalReason: reason, insert: vi.fn(() => false) };
    const menu = await openMenu();
    return within(menu).getByRole("menuitem", { name: /^Insert file reference/ });
  }

  for (const [reason, meta, ariaLabel] of CASES) {
    it(`says "${meta}" when the refusal is ${reason}`, async () => {
      const item = await openDisabled(reason);

      expect(item.getAttribute("data-disabled")).not.toBeNull();
      expect(item.getAttribute("aria-label")).toBe(ariaLabel);
      // The element, not just the text: the reason has to be in the trailing
      // meta slot, and it has to stay hidden from assistive tech because the
      // accessible name above already carries it. A second announced copy is
      // the failure `ContextMenuMeta` is `aria-hidden` to prevent.
      const metaEl = within(item).getByText(meta);
      expect(metaEl.getAttribute("aria-hidden")).toBe("true");
    });
  }

  it("drops the shortcut hint while disabled — the keybinding would be a lie", async () => {
    const item = await openDisabled("no-eligible-agent");

    expect(item.textContent).not.toContain("⌘I");
    expect(item.hasAttribute("aria-keyshortcuts")).toBe(false);
  });

  it("advertises no shortcut unless the surface binds one", async () => {
    // Cmd+I belongs to the file browser tree's own key handler. On every other
    // surface a hint would name a key that does nothing, so the default is quiet
    // and the item stays a plain, working menu entry.
    const menu = await openMenu();
    const item = within(menu).getByRole("menuitem", { name: /Insert file reference/ });

    expect(item.getAttribute("data-disabled")).toBeNull();
    expect(item.textContent).not.toContain("⌘I");
    expect(item.hasAttribute("aria-keyshortcuts")).toBe(false);
  });

  it("keeps the refusal reason when a surface opts in but nothing resolves", async () => {
    insertRef.current = {
      canInsert: false,
      refusalReason: "no-eligible-agent",
      insert: vi.fn(() => false),
    };
    const menu = await openMenu({ options: { insertFileReferenceShortcut: true } });
    const item = within(menu).getByRole("menuitem", { name: /^Insert file reference/ });

    expect(item.textContent).toContain("No agent available");
    expect(item.textContent).not.toContain("⌘I");
    expect(item.hasAttribute("aria-keyshortcuts")).toBe(false);
  });

  it("shows the shortcut and no reason once a target resolves", async () => {
    const menu = await openMenu({ options: { insertFileReferenceShortcut: true } });
    const item = within(menu).getByRole("menuitem", { name: /Insert file reference/ });

    expect(item.getAttribute("data-disabled")).toBeNull();
    expect(item.textContent).toContain("⌘I");
    expect(item.getAttribute("aria-keyshortcuts")).toBeTruthy();
    // No `aria-label` override: the label plus the shortcut is the whole name.
    expect(item.hasAttribute("aria-label")).toBe(false);
    for (const [, meta] of CASES) {
      expect(item.textContent).not.toContain(meta);
    }
  });
});

describe("useFileRowMenuItems — Open diff routing", () => {
  it("calls the surface's own opener when one is injected", async () => {
    const onOpenDiff = vi.fn();
    const menu = await openMenu({ options: { onOpenDiff } });

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open diff" }));

    expect(onOpenDiff).toHaveBeenCalledTimes(1);
    // The injected opener replaces the action entirely — dispatching as well
    // would open a second, changeset-less diff.
    expect(dispatchMock.mock.calls.some(([id]) => id === "file.openDiff")).toBe(false);
  });

  it("falls back to file.openDiff with the row's real subject", async () => {
    const menu = await openMenu();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open diff" }));

    await waitFor(() => {
      const call = dispatchMock.mock.calls.find(([id]) => id === "file.openDiff");
      expect(call).toBeDefined();
      expect(call![1]).toMatchObject({
        path: "/repo/src/index.ts",
        worktreePath: WORKTREE,
        status: "modified",
      });
    });
  });
});

describe("useFileRowMenuItems — Reveal routing", () => {
  it("calls the surface's own reveal when one is injected", async () => {
    // The file panel's reveal takes the out-of-root fallback its toolbar uses;
    // the contained action would refuse a file outside every project root.
    const onReveal = vi.fn(() => Promise.resolve(true));
    const menu = await openMenu({ options: { onReveal } });

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Reveal in Finder" }));

    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls.some(([id]) => id === "file.showItemInFolder")).toBe(false);
  });

  it("keeps a local reveal's folder glyph and confirms nothing", async () => {
    const menu = await openMenu();
    const row = within(menu).getByRole("menuitem", { name: "Reveal in Finder" });
    expect(row.querySelector("svg")?.classList.contains("lucide-folder-open")).toBe(true);

    fireEvent.click(row);

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        "file.showItemInFolder",
        { path: "/repo/src/index.ts" },
        { source: "context-menu" }
      )
    );
    await act(async () => {});
    expect(useAnnouncerStore.getState().polite).toBeNull();
    expect(getCopyFlash()).toBeNull();
  });
});

describe("useFileRowMenuItems — Copy host path in a remote window (#15722)", () => {
  beforeEach(() => {
    window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
    setHostPlatformInfo({
      platform: "linux",
      connection: { kind: "ssh", target: "greg@studio-01" },
    });
  });

  afterEach(() => {
    cleanup();
    delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    _resetHostPlatformForTests();
  });

  it("wears the copy glyph and confirms the copy like the Copy rows", async () => {
    const menu = await openMenu();
    const row = within(menu).getByRole("menuitem", { name: "Copy host path" });
    expect(row.querySelector("svg")?.classList.contains("lucide-copy")).toBe(true);

    fireEvent.click(row);

    // Main writes the clipboard; the row has closed, so the flash and the
    // announcement are the only sign it happened.
    await waitFor(() => expect(useAnnouncerStore.getState().polite?.msg).toBe("Host path copied"));
    expect(getCopyFlash()).not.toBeNull();
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.showItemInFolder",
      { path: "/repo/src/index.ts" },
      { source: "context-menu" }
    );
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("confirms nothing when the copy fails, and a successful Retry confirms", async () => {
    dispatchMock.mockResolvedValueOnce({ ok: false, error: { message: "Host unreachable" } });
    const menu = await openMenu();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy host path" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const [payload] = notifyMock.mock.calls[0]!;
    expect(payload.title).toBe("Couldn't copy host path");
    expect(useAnnouncerStore.getState().polite).toBeNull();
    expect(getCopyFlash()).toBeNull();

    payload.action!.onClick();

    await waitFor(() => expect(useAnnouncerStore.getState().polite?.msg).toBe("Host path copied"));
    expect(getCopyFlash()).not.toBeNull();
  });

  it("confirms a surface's own reveal only once it succeeded", async () => {
    let settle: (ok: boolean) => void = () => {};
    const onReveal = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        })
    );
    const menu = await openMenu({ options: { onReveal } });

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy host path" }));
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(useAnnouncerStore.getState().polite).toBeNull();

    await act(async () => settle(true));

    expect(useAnnouncerStore.getState().polite?.msg).toBe("Host path copied");
    expect(getCopyFlash()).not.toBeNull();
  });

  it("leaves a surface's own failed reveal unconfirmed", async () => {
    // The file panel reports the failure in its own banner.
    const onReveal = vi.fn(() => Promise.resolve(false));
    const menu = await openMenu({ options: { onReveal } });

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy host path" }));
    await act(async () => {});

    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(useAnnouncerStore.getState().polite).toBeNull();
    expect(getCopyFlash()).toBeNull();
    expect(notifyMock).not.toHaveBeenCalled();
  });
});

describe("useFileRowMenuItems — Open in browser (#18578)", () => {
  const PAGE = {
    absolutePath: "/repo/docs/page.html",
    relativePath: "docs/page.html",
    name: "page.html",
  };

  function onHost(connection: HostConnection | null): void {
    window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
    setHostPlatformInfo({ platform: "linux", connection });
  }

  afterEach(() => {
    cleanup();
    delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    _resetHostPlatformForTests();
  });

  it.each(["page.html", "page.htm", "PAGE.HTML", "Page.Htm"])(
    "offers it beside Open in editor for %s",
    async (name) => {
      const menu = await openMenu({
        row: { absolutePath: `/repo/docs/${name}`, relativePath: `docs/${name}`, name },
      });

      expect(structure(menu).slice(0, 5)).toEqual([
        "Open diff",
        "Open file",
        "Open in browser",
        "Open in editor",
        "Reveal in Finder",
      ]);
    }
  );

  it("offers it for a page with no changes", async () => {
    const menu = await openMenu({ row: { ...PAGE, status: null } });

    expect(labels(menu)).toContain("Open in browser");
  });

  it("opens the clicked file and stays quiet on success", async () => {
    const menu = await openMenu({ row: PAGE });

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open in browser" }));
    await act(async () => {});

    expect(dispatchMock).toHaveBeenCalledExactlyOnceWith(
      "file.openInBrowser",
      { path: PAGE.absolutePath },
      { source: "context-menu" }
    );
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("stays where the surface already shows the file", async () => {
    const menu = await openMenu({ row: PAGE, options: { showOpenFile: false } });

    expect(labels(menu)).not.toContain("Open file");
    expect(labels(menu)).toContain("Open in browser");
  });

  it.each([
    ["a non-HTML file", {}],
    // The toolbars' other OS handoff: opens, but not in a browser.
    ["a PDF", { absolutePath: "/repo/a.pdf", relativePath: "a.pdf", name: "a.pdf" }],
    ["a deleted page", { ...PAGE, status: "deleted" as const }],
    ["a folder named like a page", { ...PAGE, isDirectory: true, status: null }],
  ])("leaves it out for %s", async (_case, row) => {
    const menu = await openMenu({ row });

    expect(labels(menu)).not.toContain("Open in browser");
  });

  it("toasts a failed open, and Retry opens the same file again", async () => {
    dispatchMock.mockResolvedValueOnce({ ok: false, error: { message: "No application" } });
    const menu = await openMenu({ row: PAGE });

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open in browser" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const [payload] = notifyMock.mock.calls[0]!;
    expect(payload.type).toBe("error");
    expect(payload.title).toBe("Couldn't open in browser");
    expect(payload.message).toBe("No application");
    expect(payload.action?.label).toBe("Retry");

    dispatchMock.mockClear();
    payload.action!.onClick();
    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledExactlyOnceWith(
        "file.openInBrowser",
        { path: PAGE.absolutePath },
        { source: "context-menu" }
      )
    );
  });

  it("leaves it out on an SSH host, whose files a browser here can't open", async () => {
    onHost({ kind: "ssh", target: "greg@studio-01" });
    const menu = await openMenu({ row: PAGE });

    expect(labels(menu)).not.toContain("Open in browser");
    expect(labels(menu)).toContain("Open in editor");
  });

  it("offers it for a WSL distro, whose files open from this PC", async () => {
    onHost({ kind: "wsl", distro: "Ubuntu" });
    const menu = await openMenu({ row: PAGE });

    expect(labels(menu)).toContain("Open in browser");
  });

  it("follows the connection main reports after the menu first rendered", async () => {
    onHost(null);
    const menu = await openMenu({ row: PAGE });
    expect(labels(menu)).not.toContain("Open in browser");

    act(() => setHostPlatformInfo({ connection: { kind: "wsl", distro: "Ubuntu" } }));

    expect(labels(menu)).toContain("Open in browser");
  });
});

describe("useFileRowMenuItems — path semantics", () => {
  it("does not re-derive the relative path from the absolute one", async () => {
    // The file browser's row path stays relative to the true worktree root even
    // when the tree is re-rooted, so a derived value would be wrong there.
    const writeText = navigator.clipboard.writeText as ReturnType<typeof vi.fn>;
    const menu = await openMenu({
      row: { absolutePath: "/elsewhere/pkg/a.ts", relativePath: "pkg/a.ts" },
    });
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy relative path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("pkg/a.ts"));
  });

  it.each([
    ["Copy path", "Path copied", "/repo/src/index.ts"],
    ["Copy relative path", "Relative path copied", "src/index.ts"],
    ["Copy file name", "File name copied", "index.ts"],
  ] as const)(
    "confirms %s by announcing what was copied, not with a toast",
    async (label, title, value) => {
      useAnnouncerStore.setState({ polite: null, assertive: null });
      const writeText = vi.mocked(navigator.clipboard.writeText);
      const menu = await openMenu();
      const copy = await openSubmenu(menu, "Copy");

      fireEvent.click(within(copy).getByRole("menuitem", { name: label }));

      // The row closes on select, so nothing on screen is left to confirm it.
      await waitFor(() => expect(useAnnouncerStore.getState().polite?.msg).toBe(title));
      expect(writeText).toHaveBeenCalledWith(value);
      expect(notifyMock).not.toHaveBeenCalled();
    }
  );

  it("raises a retryable toast when the clipboard rejects, and Retry rewrites the same path", async () => {
    const writeText = navigator.clipboard.writeText as ReturnType<typeof vi.fn>;
    writeText.mockRejectedValueOnce(new Error("nope"));
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy path" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const [payload] = notifyMock.mock.calls[0]!;
    expect(payload.type).toBe("error");
    expect(payload.action?.label).toBe("Retry");

    // A Retry that re-enters nothing would satisfy a label-only assertion, so
    // fire it and prove the same path goes back to the clipboard.
    writeText.mockClear();
    payload.action!.onClick();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/repo/src/index.ts"));
  });
});

describe("useFileRowMenuItems — Copy file contents", () => {
  it("reads through the contained file.read action and writes exactly what came back", async () => {
    dispatchMock.mockImplementation((id) =>
      id === "file.read"
        ? Promise.resolve({ ok: true, result: { content: "raw\nsource\n" } })
        : Promise.resolve({ ok: true, result: undefined })
    );
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy file contents" }));

    await waitFor(() => {
      const call = dispatchMock.mock.calls.find(([id]) => id === "file.read");
      expect(call).toBeDefined();
      // filesClient.read would skip the action's containment check, which is
      // what keeps this off arbitrary paths outside the project.
      expect(call![1]).toEqual({ path: "/repo/src/index.ts" });
      expect(call![2]).toEqual({ source: "context-menu" });
    });
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("raw\nsource\n"));
    await waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe("File contents copied")
    );
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("raises a retryable toast when the read fails, and writes nothing", async () => {
    dispatchMock.mockImplementation((id) =>
      id === "file.read"
        ? Promise.resolve({ ok: false, error: { message: "Binary file — cannot display" } })
        : Promise.resolve({ ok: true, result: undefined })
    );
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy file contents" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const [payload] = notifyMock.mock.calls[0]!;
    expect(payload.type).toBe("error");
    expect(payload.title).toBe("Couldn't copy file contents");
    // The reason has to survive: extension gating can't see a binary with a
    // text-like name, so this toast is where the user learns why.
    expect(payload.message).toBe("Binary file — cannot display");
    // Clobbering the clipboard with nothing would lose whatever was in it.
    expect(writeTextMock).not.toHaveBeenCalled();

    payload.action!.onClick();
    await waitFor(() =>
      expect(dispatchMock.mock.calls.filter(([id]) => id === "file.read").length).toBe(2)
    );
  });

  it("retries the clipboard write without re-reading the file", async () => {
    writeTextMock.mockRejectedValueOnce(new Error("nope"));
    dispatchMock.mockImplementation((id) =>
      id === "file.read"
        ? Promise.resolve({ ok: true, result: { content: "raw" } })
        : Promise.resolve({ ok: true, result: undefined })
    );
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy file contents" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const [payload] = notifyMock.mock.calls[0]!;
    expect(payload.title).toBe("Couldn't copy file contents");

    writeTextMock.mockClear();
    payload.action!.onClick();

    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("raw"));
    // The bytes are already in hand; a second read would be a wasted IPC round
    // trip against a file that may have changed underneath the first one.
    expect(dispatchMock.mock.calls.filter(([id]) => id === "file.read").length).toBe(1);
  });

  it.each([
    ["a directory", { isDirectory: true, name: "src", relativePath: "src", status: null }],
    ["a deleted file", { status: "deleted" as const }],
    ["an image", { absolutePath: "/repo/logo.png", name: "logo.png" }],
  ])("hides the item for %s", async (_case, row) => {
    const menu = await openMenu({ row });
    // The submenu has to be opened first: its content is Presence-gated, so a
    // check against the closed root would pass whether the item was dropped or
    // not.
    const copy = await openSubmenu(menu, "Copy");
    expect(labels(copy)).not.toContain("Copy file contents");
  });

  it("copies through the surface's own text when one is injected, skipping file.read", async () => {
    // The file panel holds the loaded text of a file `file.read` may refuse
    // (outside every project root); the item follows the text, not the
    // extension guess.
    const onCopyFileContents = vi.fn();
    const menu = await openMenu({
      row: { absolutePath: "/elsewhere/notes.custom", name: "notes.custom" },
      options: { onCopyFileContents },
    });
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy file contents" }));

    expect(onCopyFileContents).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls.some(([id]) => id === "file.read")).toBe(false);
  });

  it("copies an empty file as the empty string", async () => {
    useAnnouncerStore.setState({ polite: null, assertive: null });
    dispatchMock.mockImplementation((id) =>
      id === "file.read"
        ? Promise.resolve({ ok: true, result: { content: "" } })
        : Promise.resolve({ ok: true, result: undefined })
    );
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy file contents" }));

    // A truthiness gate on the read result would silently write nothing here.
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(""));
    await waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe("File contents copied")
    );
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("draws no flash for a read that settles after the view was switched away", async () => {
    let finishRead!: (value: DispatchResult) => void;
    dispatchMock.mockImplementation((id) =>
      id === "file.read"
        ? new Promise<DispatchResult>((resolve) => (finishRead = resolve))
        : Promise.resolve({ ok: true, result: undefined })
    );
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy file contents" }));
    await waitFor(() => expect(finishRead).toBeDefined());
    // Switched away and back while the read was in flight.
    invalidateCopyFlash();
    finishRead({ ok: true, result: { content: "body" } });

    await waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe("File contents copied")
    );
    expect(getCopyFlash()).toBeNull();
  });
});

describe("useFileRowMenuItems — Copy context", () => {
  it("scopes CopyTree to the row's relative path and names the scope kind", async () => {
    const menu = await openMenu();
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy context" }));

    await waitFor(() => expect(copyContextMock).toHaveBeenCalledTimes(1));
    const [worktreeId, source, options, runSource] = copyContextMock.mock.calls[0]!;
    expect(worktreeId).toBe("wt-1");
    expect(source).toBe("context-menu");
    expect(options).toMatchObject({ scopePaths: ["src/index.ts"], scopeKind: "file" });
    expect(runSource).toBe("file-browser");
  });

  it("reports a directory scope as a folder", async () => {
    const menu = await openMenu({
      row: { isDirectory: true, relativePath: "src", name: "src", status: null },
    });
    const copy = await openSubmenu(menu, "Copy");

    fireEvent.click(within(copy).getByRole("menuitem", { name: "Copy context" }));

    await waitFor(() => expect(copyContextMock).toHaveBeenCalledTimes(1));
    const [, , options] = copyContextMock.mock.calls[0]!;
    expect(options?.scopeKind).toBe("folder");
  });
});

describe("useFileRowMenuItems — reveal", () => {
  it("toasts with a Retry when the dispatch fails, and Retry reruns the same reveal", async () => {
    dispatchMock.mockImplementation((actionId: string) =>
      actionId === "file.showItemInFolder"
        ? Promise.resolve({ ok: false, error: { message: "gone" } })
        : Promise.resolve({ ok: true, result: undefined })
    );
    const menu = await openMenu();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Reveal in Finder" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const [payload] = notifyMock.mock.calls[0]!;
    expect(payload.type).toBe("error");
    expect(payload.message).toBe("gone");
    expect(payload.action?.label).toBe("Retry");

    dispatchMock.mockClear();
    payload.action!.onClick();
    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        "file.showItemInFolder",
        { path: "/repo/src/index.ts" },
        { source: "context-menu" }
      )
    );
  });

  it("stays quiet on success", async () => {
    const menu = await openMenu();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Reveal in Finder" }));

    await waitFor(() =>
      expect(dispatchMock.mock.calls.some(([id]) => id === "file.showItemInFolder")).toBe(true)
    );
    expect(notifyMock).not.toHaveBeenCalled();
  });
});

describe("useFileRowMenuItems — discard and delete (#13424)", () => {
  function mutationItems(menu: HTMLElement): string[] {
    return labels(menu).filter((label) => label === "Discard changes" || label === "Trash file");
  }

  it.each([
    ["modified", ["Discard changes", "Trash file"]],
    ["added", ["Discard changes", "Trash file"]],
    ["renamed", ["Discard changes", "Trash file"]],
    ["copied", ["Discard changes", "Trash file"]],
    ["deleted", ["Discard changes"]],
    // Nothing to restore to, so discarding and deleting are one operation.
    ["untracked", ["Trash file"]],
    ["ignored", ["Trash file"]],
    ["conflicted", []],
    [null, ["Trash file"]],
  ] as const)("offers the right items for a %s file", async (status, expected) => {
    const menu = await openMenu({ row: { status } });
    expect(mutationItems(menu)).toEqual(expected);
  });

  it("offers neither for a folder, and leaves no trailing rule", async () => {
    const menu = await openMenu({
      row: { isDirectory: true, relativePath: "src", name: "src", status: "modified" },
    });
    expect(mutationItems(menu)).toEqual([]);
    expect(structure(menu).at(-1)).toBe("Copy");
  });

  it.each([
    ["no worktree id", { worktreeId: null }],
    ["no worktree root", { worktreePath: "" }],
  ] as const)("offers neither on a surface with %s", async (_label, surface) => {
    const menu = await openMenu({ surface });
    expect(mutationItems(menu)).toEqual([]);
  });

  it("offers neither when the row's status is not the working tree's", async () => {
    const menu = await openMenu({ options: { statusIsLocal: false } });
    expect(mutationItems(menu)).toEqual([]);
  });

  it.each([
    ["Discard changes", "git.discardFileChanges"],
    ["Trash file", "file.trash"],
  ])("%s dispatches %s with the worktree-relative path", async (label, actionId) => {
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: label }));

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        actionId,
        { worktreePath: WORKTREE, filePath: "src/index.ts" },
        { source: "context-menu" }
      )
    );
  });

  it("toasts a failed discard with a Retry that dispatches again", async () => {
    dispatchMock.mockImplementation(() =>
      Promise.resolve({ ok: false, error: { message: "No trash on this volume" } })
    );
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Discard changes" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const payload = notifyMock.mock.calls[0]?.[0];
    expect(payload?.title).toBe("Couldn't discard changes");
    expect(payload?.message).toBe("No trash on this volume");

    payload?.action?.onClick();
    await waitFor(() =>
      expect(
        dispatchMock.mock.calls.filter(([id]) => id === "git.discardFileChanges")
      ).toHaveLength(2)
    );
  });

  function appError(code: string, message: string): Error {
    return Object.assign(new Error(message), { name: "AppError", code });
  }

  it("offers Review changes, not Retry, when the file changed after it was reviewed", async () => {
    const error = appError("FILE_CHANGED_SINCE_REVIEW", "'src/index.ts' changed");
    dispatchMock.mockImplementation(() =>
      Promise.resolve({ ok: false, error: { message: error.message, details: error } })
    );
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Discard changes" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const payload = notifyMock.mock.calls[0]?.[0];
    expect(payload?.message).toContain("'index.ts' changed after you reviewed it");
    expect(payload?.action?.label).toBe("Review changes");

    // Reviewing again is a fresh dispatch, which asks again with a new preview.
    payload?.action?.onClick();
    await waitFor(() =>
      expect(
        dispatchMock.mock.calls.filter(([id]) => id === "git.discardFileChanges")
      ).toHaveLength(2)
    );
  });

  it("stays quiet when the file is already gone", async () => {
    const error = appError("NOT_FOUND", "'src/index.ts' no longer exists.");
    dispatchMock.mockImplementation(() =>
      Promise.resolve({ ok: false, error: { message: error.message, details: error } })
    );
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Trash file" }));

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith("file.trash", expect.anything(), expect.anything())
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("points a refused Trash at the file manager rather than retrying", async () => {
    const error = appError("UNSUPPORTED", "Failed to move item to trash");
    dispatchMock.mockImplementation(() =>
      Promise.resolve({ ok: false, error: { message: error.message, details: error } })
    );
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Trash file" }));

    await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    const payload = notifyMock.mock.calls[0]?.[0];
    expect(payload?.title).toBe("Couldn't trash file");
    expect(payload?.message).not.toContain("Failed to move item");
    expect(payload?.action?.label).not.toBe("Retry");
  });
});

describe("isFileRowMenuKey", () => {
  const base = { shiftKey: false, ctrlKey: false, metaKey: false, altKey: false };

  it("accepts the dedicated menu key and Shift+F10", () => {
    expect(isFileRowMenuKey({ ...base, key: "ContextMenu" })).toBe(true);
    expect(isFileRowMenuKey({ ...base, key: "F10", shiftKey: true })).toBe(true);
  });

  it("rejects F10 without Shift and Shift+F10 with another modifier", () => {
    expect(isFileRowMenuKey({ ...base, key: "F10" })).toBe(false);
    expect(isFileRowMenuKey({ ...base, key: "F10", shiftKey: true, altKey: true })).toBe(false);
    expect(isFileRowMenuKey({ ...base, key: "F10", shiftKey: true, metaKey: true })).toBe(false);
    expect(isFileRowMenuKey({ ...base, key: "F10", shiftKey: true, ctrlKey: true })).toBe(false);
  });

  it("rejects unrelated keys", () => {
    expect(isFileRowMenuKey({ ...base, key: "Enter" })).toBe(false);
  });
});
