// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  KeptPreferenceEdit,
  KeptPreferencesListing,
} from "@shared/types/assistantKeptPreferences";
import { KeptPreferencesSection } from "../KeptPreferencesSection";

vi.mock("@/store/projectStore", () => ({
  useProjectStore: (select: (state: { currentProject: { id: string } }) => unknown) =>
    select({ currentProject: { id: "p1" } }),
}));

const LISTING: KeptPreferencesListing = {
  global: [{ id: "g1", text: "Answer in British English.", keptAt: 1 }],
  project: [{ id: "p-1", text: "Leave the sidebar as it is.", keptAt: 2 }],
};

let listKeptPreferences: ReturnType<typeof vi.fn>;
let editKeptPreference: ReturnType<typeof vi.fn>;

beforeEach(() => {
  listKeptPreferences = vi.fn(async () => LISTING);
  editKeptPreference = vi.fn(
    async (_scope: string, _projectId: string | null, edit: KeptPreferenceEdit) => ({
      status: "ok" as const,
      listing:
        edit.kind === "delete"
          ? { ...LISTING, project: [] }
          : { ...LISTING, project: [{ id: "p-1", text: edit.text, keptAt: 3 }] },
    })
  );
  (window as unknown as { electron: unknown }).electron = {
    help: { listKeptPreferences, editKeptPreference },
  };
});

afterEach(() => {
  delete (window as unknown as { electron?: unknown }).electron;
});

describe("KeptPreferencesSection (#18415)", () => {
  it("shows every project's and this project's preferences as plain text", async () => {
    render(<KeptPreferencesSection />);
    await screen.findByText("Answer in British English.");
    expect(screen.getByText("Leave the sidebar as it is.")).toBeTruthy();
    expect(listKeptPreferences).toHaveBeenCalledWith("p1");
  });

  it("saves an edit to the preference it was made on", async () => {
    render(<KeptPreferencesSection />);
    await screen.findByText("Leave the sidebar as it is.");

    fireEvent.click(screen.getAllByRole("button", { name: "Edit preference" })[1]!);
    fireEvent.change(screen.getByLabelText("Preference"), {
      target: { value: "Leave the sidebar alone." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await screen.findByText("Leave the sidebar alone.");
    expect(editKeptPreference).toHaveBeenCalledWith("project", "p1", {
      kind: "update",
      id: "p-1",
      text: "Leave the sidebar alone.",
    });
  });

  it("removes a preference only once the person confirms", async () => {
    render(<KeptPreferencesSection />);
    await screen.findByText("Leave the sidebar as it is.");

    fireEvent.click(screen.getAllByRole("button", { name: "Remove preference" })[1]!);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Leave the sidebar as it is\./)).toBeTruthy();
    expect(editKeptPreference).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove preference" }));
    await waitFor(() => expect(screen.queryByText("Leave the sidebar as it is.")).toBeNull());
    expect(editKeptPreference).toHaveBeenCalledWith("project", "p1", {
      kind: "delete",
      id: "p-1",
    });
  });

  it("says why an edit was refused", async () => {
    editKeptPreference.mockResolvedValueOnce({
      status: "refused",
      reason: "invalid",
      message: "A preference can't be empty.",
    });
    render(<KeptPreferencesSection />);
    await screen.findByText("Answer in British English.");

    fireEvent.click(screen.getAllByRole("button", { name: "Edit preference" })[0]!);
    fireEvent.change(screen.getByLabelText("Preference"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await screen.findByText("A preference can't be empty.");
  });
});
