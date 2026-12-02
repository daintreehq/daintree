import { describe, it, expect, vi, beforeEach } from "vitest";

const { dispatchMock, reportMock } = vi.hoisted(() => ({
  dispatchMock: vi.fn(),
  reportMock: vi.fn(),
}));

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: dispatchMock },
}));

vi.mock("@/services/terminal/FileLinksAddon", () => ({
  reportFileLinkFailure: reportMock,
}));

import { openAttachmentInViewer } from "../openAttachmentInViewer";

const SHOT = "/var/folders/xy/T/daintree-clipboard/clipboard-1700000000000-a.png";

describe("openAttachmentInViewer (#18311)", () => {
  beforeEach(() => {
    dispatchMock.mockReset();
    reportMock.mockReset();
  });

  it("shows the file in the viewer dialog by its absolute path alone", async () => {
    dispatchMock.mockResolvedValue({ ok: true, result: { panelId: "p1" } });

    await openAttachmentInViewer(SHOT);

    expect(dispatchMock).toHaveBeenCalledWith("file.view", { path: SHOT }, { source: "user" });
    expect(reportMock).not.toHaveBeenCalled();
  });

  it("reports a viewer that couldn't open", async () => {
    const details = new Error("Could not open the file viewer");
    dispatchMock.mockResolvedValue({ ok: false, error: { code: "EXECUTION_ERROR", details } });

    await openAttachmentInViewer(SHOT);

    expect(reportMock).toHaveBeenCalledWith("Failed to open file", details, SHOT);
  });
});
