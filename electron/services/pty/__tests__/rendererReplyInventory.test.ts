import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

/**
 * Every place the renderer's pinned xterm and image addon put bytes on the
 * terminal's input, keyed by the method that does it and counted per call
 * site, so a new reply, or a new branch in an existing one, fails here until
 * it is classified (#18364):
 *
 * - `parity`: the host mirror gives the same reply (rendererReplyParity.test.ts);
 * - `renderer-only`: the reply needs the renderer's display (pixel metrics,
 *   theme, focus) or its image store, and the host mirror stays silent;
 * - `input`: the user's keys, mouse, paste or focus, not a reply to output.
 */
const REPLY_PRODUCERS: Record<
  string,
  { sites: number; host: "parity" | "renderer-only" | "input"; covers: string }
> = {
  "xterm/src/common/InputHandler.ts#InputHandler.sendDeviceAttributesPrimary": {
    sites: 2,
    host: "parity",
    covers: "DA1, which the image addon answers first",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.sendDeviceAttributesSecondary": {
    sites: 4,
    host: "parity",
    covers: "DA2",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.sendXtVersion": {
    sites: 1,
    host: "parity",
    covers: "XTVERSION, reworded with the renderer's version",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.requestMode": {
    sites: 32,
    host: "parity",
    covers: "DECRQM, ANSI and DEC",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.deviceStatus": {
    sites: 2,
    host: "parity",
    covers: "DSR 5 and CPR",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.deviceStatusPrivate": {
    sites: 1,
    host: "parity",
    covers: "DEC CPR; CSI ?996n goes to the browser's _reportColorScheme",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.windowOptions": {
    sites: 1,
    host: "parity",
    covers: "CSI 18t, enabled by the image addon; 14t/16t go to _reportWindowsOptions",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.requestStatusString": {
    sites: 7,
    host: "parity",
    covers: "DECRQSS",
  },
  "xterm/src/common/InputHandler.ts#InputHandler.kittyKeyboardQuery": {
    sites: 1,
    host: "parity",
    covers: "CSI ?u, silent without vtExtensions.kittyKeyboard",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._reportFocus": {
    sites: 2,
    host: "parity",
    covers: "the report DECSET 1004 sends: focus-out matches, focus-in is the renderer's",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._reportWindowsOptions": {
    sites: 2,
    host: "renderer-only",
    covers: "CSI 14t and 16t, in CSS pixels",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._handleColorEvent": {
    sites: 1,
    host: "renderer-only",
    covers: "OSC 4/10/11/12 colours from the theme; OscResponder owns 10/11",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._reportColorScheme": {
    sites: 1,
    host: "renderer-only",
    covers: "CSI ?996n and DEC 2031 notices, from the theme",
  },
  "addon-image/src/ImageAddon.ts#ImageAddon._report": {
    sites: 1,
    host: "parity",
    covers: "the addon's reply helper",
  },
  "addon-image/src/ImageAddon.ts#ImageAddon._da1": {
    sites: 1,
    host: "parity",
    covers: "DA1 advertising SIXEL",
  },
  "addon-image/src/ImageAddon.ts#ImageAddon._xtermGraphicsAttributes": {
    sites: 11,
    host: "parity",
    covers: "XTSMGRAPHICS, except the SIXEL canvas size the renderer measures",
  },
  "addon-image/src/IIPHandler.ts#IIPHandler.end": {
    sites: 1,
    host: "renderer-only",
    covers: "OSC 1337 ReportCellSize, in pixels",
  },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler._sendResponse": {
    sites: 1,
    host: "parity",
    covers: "the kitty graphics reply helper",
  },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler.put": {
    sites: 1,
    host: "parity",
    covers: "kitty i/I conflict",
  },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler._handleNoPayloadCommand": {
    sites: 3,
    host: "parity",
    covers: "kitty commands without a payload",
  },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler._handleCommandWithBytesAndCmd":
    {
      sites: 3,
      host: "parity",
      covers: "kitty transmit acknowledgement and unsupported actions, in one APC",
    },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler._handleTransmit": {
    sites: 1,
    host: "parity",
    covers: "kitty unsupported transmission medium",
  },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler._handleQuery": {
    sites: 7,
    host: "parity",
    covers: "kitty capability query, in one APC",
  },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler._handlePlacement": {
    sites: 2,
    host: "renderer-only",
    covers: "kitty placement, from the image store",
  },
  "addon-image/src/kitty/KittyGraphicsHandler.ts#KittyGraphicsHandler._handleTransmitDisplay": {
    sites: 2,
    host: "parity",
    covers:
      "kitty transmit-and-display's invalid data error; the display's own reply is the renderer's",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._handleTextAreaFocus": {
    sites: 1,
    host: "input",
    covers: "focus gained",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._handleTextAreaBlur": {
    sites: 1,
    host: "input",
    covers: "focus lost",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._keyDown": {
    sites: 1,
    host: "input",
    covers: "keys",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._keyUp": {
    sites: 1,
    host: "input",
    covers: "keys",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._keyPress": {
    sites: 1,
    host: "input",
    covers: "keys",
  },
  "xterm/src/browser/CoreBrowserTerminal.ts#CoreBrowserTerminal._inputEvent": {
    sites: 1,
    host: "input",
    covers: "text input",
  },
  "xterm/src/browser/Clipboard.ts#-.paste": { sites: 1, host: "input", covers: "paste" },
  "xterm/src/browser/input/CompositionHelper.ts#CompositionHelper._finalizeComposition": {
    sites: 2,
    host: "input",
    covers: "IME",
  },
  "xterm/src/browser/input/CompositionHelper.ts#CompositionHelper._handleAnyTextareaChanges": {
    sites: 3,
    host: "input",
    covers: "IME",
  },
  "xterm/src/browser/services/MouseService.ts#MouseService._handlePassiveWheel": {
    sites: 1,
    host: "input",
    covers: "wheel",
  },
  "xterm/src/browser/services/MouseService.ts#MouseService._handleTouchScrollAsKeys": {
    sites: 1,
    host: "input",
    covers: "touch scroll",
  },
  "xterm/src/browser/services/MouseService.ts#MouseService._triggerMouseEvent": {
    sites: 1,
    host: "input",
    covers: "mouse reports",
  },
  "xterm/src/browser/services/SelectionService.ts#SelectionService._handleMouseUp": {
    sites: 1,
    host: "input",
    covers: "click to move the cursor",
  },
  "xterm/src/browser/public/Terminal.ts#Terminal.input": {
    sites: 1,
    host: "input",
    covers: "the embedder's own input",
  },
  "xterm/src/common/CoreTerminal.ts#CoreTerminal.input": {
    sites: 1,
    host: "input",
    covers: "the embedder's own input",
  },
};

// Calls that put bytes on the input: xterm's own, the image addon's helpers, and
// the local `f` the DECRQM and DECRQSS handlers reply through.
const REPLY_CALLS = new Set(["triggerDataEvent", "_report", "_sendResponse"]);

function scanReplyProducers(packageRoot: string, sourceDirs: string[]): Record<string, number> {
  const sites: Record<string, number> = {};
  const visitFile = (file: string): void => {
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true
    );
    const visit = (node: ts.Node, owner: { cls?: string; fn?: string }): void => {
      let next = owner;
      if (ts.isClassDeclaration(node) && node.name) next = { ...next, cls: node.name.text };
      if (
        (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
        node.name !== undefined
      ) {
        next = { ...next, fn: node.name.getText(source) };
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isReply =
          (ts.isPropertyAccessExpression(callee) &&
            (REPLY_CALLS.has(callee.name.text) ||
              (callee.name.text === "input" && node.arguments.length === 2))) ||
          (ts.isIdentifier(callee) && callee.text === "f");
        if (isReply) {
          const relative = path.relative(packageRoot, file).split(path.sep).join("/");
          const key = `${relative}#${next.cls ?? "-"}.${next.fn ?? "-"}`;
          sites[key] = (sites[key] ?? 0) + 1;
        }
      }
      ts.forEachChild(node, (child) => visit(child, next));
    };
    visit(source, {});
  };
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/(?<!\.test|\.d)\.ts$/.test(entry.name)) visitFile(full);
    }
  };
  for (const dir of sourceDirs) walk(dir);
  return sites;
}

describe("renderer reply producers (#18364)", () => {
  it("classifies every place the pinned xterm and image addon reply", () => {
    const require = createRequire(import.meta.url);
    const scope = path.dirname(path.dirname(require.resolve("@xterm/xterm/package.json")));
    const found = scanReplyProducers(scope, [
      path.join(scope, "xterm", "src"),
      path.join(path.dirname(require.resolve("@xterm/addon-image/package.json")), "src"),
    ]);

    const expected = Object.fromEntries(
      Object.entries(REPLY_PRODUCERS).map(([key, { sites }]) => [key, sites])
    );
    expect(found).toEqual(expected);
  });
});
