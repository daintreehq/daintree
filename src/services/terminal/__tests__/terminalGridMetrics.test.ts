// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { getGridCellDimensions, proposeGridDimensions } from "../terminalGridMetrics";

// A 7.7px advance on a 2x display: the DOM renderer keeps 7.7, WebGL floors the
// device width (15.4 → 15) to 7.5. A 2280px box less the 15px scrollbar holds
// 294 of the first and 302 of the second, the pair in the production log.
const CHAR_WIDTH = 7.7;
const CHAR_HEIGHT = 17;
const DPR = 2;

interface Fixture {
  liveRenderer: "dom" | "webgl";
  letterSpacing?: number;
  dpr?: number;
  liveHeight?: number;
  box?: { width: string; height: string; padding?: string };
}

function makeTerminal({
  liveRenderer,
  letterSpacing = 0,
  dpr = DPR,
  liveHeight = CHAR_HEIGHT,
  box = { width: "2280px", height: `${CHAR_HEIGHT * 90}px` },
}: Fixture): Terminal {
  const parent = document.createElement("div");
  parent.style.width = box.width;
  parent.style.height = box.height;
  const element = document.createElement("div");
  if (box.padding) element.style.padding = box.padding;
  parent.appendChild(element);
  document.body.appendChild(parent);
  const spacing = Math.round(letterSpacing);
  const liveWidth =
    liveRenderer === "webgl"
      ? (Math.floor(CHAR_WIDTH * dpr) + spacing) / dpr
      : (CHAR_WIDTH * dpr + spacing) / dpr;
  return {
    element,
    options: { letterSpacing, lineHeight: 1, scrollback: 1000, scrollbar: { width: 15 } },
    _core: {
      _renderService: { dimensions: { css: { cell: { width: liveWidth, height: liveHeight } } } },
      _charSizeService: { width: CHAR_WIDTH, height: CHAR_HEIGHT },
      _coreBrowserService: { dpr },
    },
  } as unknown as Terminal;
}

function fitAddonFor(terminal: Terminal) {
  return {
    proposeDimensions: vi.fn(() => {
      const width = (
        terminal as unknown as {
          _core: { _renderService: { dimensions: { css: { cell: { width: number } } } } };
        }
      )._core._renderService.dimensions.css.cell.width;
      return { cols: Math.floor(2265 / width), rows: 90 };
    }),
  };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("terminalGridMetrics", () => {
  it("counts a WebGL pane's grid in WebGL cells while it's still on the DOM renderer", () => {
    const terminal = makeTerminal({ liveRenderer: "dom" });
    const source = { terminal, rendersWithWebGLWhenShown: () => true };

    expect(getGridCellDimensions(source)).toEqual({ width: 7.5, height: CHAR_HEIGHT });
    expect(proposeGridDimensions({ ...source, fitAddon: fitAddonFor(terminal) })).toEqual({
      cols: 302,
      rows: 90,
    });
  });

  it("gives the same grid on both renderers, so a context coming or going moves nothing", () => {
    for (const liveRenderer of ["dom", "webgl"] as const) {
      const terminal = makeTerminal({ liveRenderer });
      expect(
        proposeGridDimensions({
          terminal,
          rendersWithWebGLWhenShown: () => true,
          fitAddon: fitAddonFor(terminal),
        })
      ).toEqual({ cols: 302, rows: 90 });
    }
  });

  it("counts a DOM-rendered pane's grid in DOM cells while it still holds a context", () => {
    const terminal = makeTerminal({ liveRenderer: "webgl" });
    const source = { terminal, rendersWithWebGLWhenShown: () => false };

    expect(getGridCellDimensions(source)?.width).toBeCloseTo(CHAR_WIDTH, 10);
    expect(proposeGridDimensions({ ...source, fitAddon: fitAddonFor(terminal) })).toEqual({
      cols: 294,
      rows: 90,
    });
  });

  it("takes away padding and the scrollbar, and floors on both axes, as FitAddon does", () => {
    const terminal = makeTerminal({
      liveRenderer: "dom",
      box: { width: "2338.9px", height: "1565.9px", padding: "3px 5px 5px 3px" },
    });

    // FitAddon reads whole pixels: (2338 - 8 - 15) / 7.5 = 308.7, (1565 - 8) / 17 = 91.6
    expect(
      proposeGridDimensions({
        terminal,
        rendersWithWebGLWhenShown: () => true,
        fitAddon: fitAddonFor(terminal),
      })
    ).toEqual({ cols: 308, rows: 91 });
  });

  it("returns FitAddon's own answer when the live renderer is the one the pane is shown with", () => {
    const terminal = makeTerminal({ liveRenderer: "webgl" });
    const sentinel = { cols: 123, rows: 45 };
    const fitAddon = { proposeDimensions: vi.fn(() => sentinel) };

    expect(
      proposeGridDimensions({ terminal, rendersWithWebGLWhenShown: () => true, fitAddon })
    ).toBe(sentinel);
  });

  it("follows the live renderer when nothing says which one the pane is shown with", () => {
    const terminal = makeTerminal({ liveRenderer: "webgl" });
    const sentinel = { cols: 302, rows: 90 };
    const fitAddon = { proposeDimensions: vi.fn(() => sentinel) };

    expect(getGridCellDimensions({ terminal })?.width).toBe(7.5);
    expect(proposeGridDimensions({ terminal, fitAddon })).toBe(sentinel);
  });

  it("counts rows in the device cell height both renderers share, whatever rows DOM holds", () => {
    // DPR 1.25: a 17px character is a 22-device-pixel cell, 17.6px. The DOM
    // renderer divides its rounded canvas by the rows it holds, so its CSS
    // height reads 510/29 at 29 rows and 528/30 at 30, and a grid counted in it
    // would flip between the two.
    for (const liveHeight of [510 / 29, 528 / 30]) {
      const terminal = makeTerminal({ liveRenderer: "dom", dpr: 1.25, liveHeight });
      expect(getGridCellDimensions({ terminal, rendersWithWebGLWhenShown: () => false })).toEqual({
        width: CHAR_WIDTH,
        height: 22 / 1.25,
      });
    }

    // Equal widths alone don't make FitAddon's answer the grid's.
    const terminal = makeTerminal({ liveRenderer: "dom", dpr: 1.25, liveHeight: 510 / 29 });
    const fitAddon = fitAddonFor(terminal);
    proposeGridDimensions({ terminal, rendersWithWebGLWhenShown: () => false, fitAddon });
    expect(fitAddon.proposeDimensions).not.toHaveBeenCalled();
  });

  it("keeps the live cell when xterm's measurement internals are missing", () => {
    const terminal = makeTerminal({ liveRenderer: "dom" });
    delete (terminal as unknown as { _core: { _charSizeService?: unknown } })._core
      ._charSizeService;

    expect(getGridCellDimensions({ terminal, rendersWithWebGLWhenShown: () => true })?.width).toBe(
      CHAR_WIDTH
    );
  });

  it("adds letter spacing in whole device pixels, as both renderers do", () => {
    const terminal = makeTerminal({ liveRenderer: "dom", letterSpacing: 1.6 });

    expect(getGridCellDimensions({ terminal, rendersWithWebGLWhenShown: () => true })?.width).toBe(
      (15 + 2) / DPR
    );
    expect(
      getGridCellDimensions({ terminal, rendersWithWebGLWhenShown: () => false })?.width
    ).toBeCloseTo((15.4 + 2) / DPR, 10);
  });

  it("keeps the live cell when the renderer question throws", () => {
    const terminal = makeTerminal({ liveRenderer: "dom" });

    expect(
      getGridCellDimensions({
        terminal,
        rendersWithWebGLWhenShown: () => {
          throw new Error("disposed");
        },
      })?.width
    ).toBe(CHAR_WIDTH);
  });
});
