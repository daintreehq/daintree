import { describe, it, expect, vi, beforeEach } from "vitest";

const { dispatchMock, reportMock, grantMock, calls } = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls,
    dispatchMock: vi.fn(),
    reportMock: vi.fn(),
    grantMock: vi.fn(async () => {
      calls.push("grant");
    }),
  };
});

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: dispatchMock },
}));

vi.mock("@/services/terminal/FileLinksAddon", () => ({
  reportFileLinkFailure: reportMock,
}));

vi.mock("@/services/terminal/clickedHostFile", () => ({
  grantClickedHostFile: grantMock,
}));

import { openAttachmentInViewer } from "../openAttachmentInViewer";

const SHOT = "/var/folders/xy/T/daintree-clipboard/clipboard-1700000000000-a.png";

describe("openAttachmentInViewer (#18311)", () => {
  beforeEach(() => {
    dispatchMock.mockReset();
    reportMock.mockReset();
    grantMock.mockClear();
    calls.length = 0;
  });

  it("grants the file, then shows it in the viewer dialog by its absolute path alone", async () => {
    dispatchMock.mockImplementation(async () => {
      calls.push("view");
      return { ok: true, result: { panelId: "p1" } };
    });

    await openAttachmentInViewer(SHOT);

    expect(grantMock.mock.calls).toEqual([[SHOT]]);
    expect(dispatchMock.mock.calls).toEqual([["file.view", { path: SHOT }, { source: "user" }]]);
    // A remote host has to know about the file before the viewer asks for it.
    expect(calls).toEqual(["grant", "view"]);
    expect(reportMock).not.toHaveBeenCalled();
  });

  it("reports a viewer that couldn't open", async () => {
    const details = new Error("Could not open the file viewer");
    dispatchMock.mockResolvedValue({ ok: false, error: { code: "EXECUTION_ERROR", details } });

    await openAttachmentInViewer(SHOT);

    expect(reportMock.mock.calls).toEqual([["Failed to open file", details, SHOT]]);
  });
});
