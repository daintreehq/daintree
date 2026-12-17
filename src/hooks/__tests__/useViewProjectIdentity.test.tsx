// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useProjectStore } from "@/store/projectStore";
import type { Project } from "@shared/types";
import { DEFAULT_PROJECT_EMOJI } from "@shared/utils/projectEmoji";
import { getViewProjectName, useViewProjectIdentity } from "../useViewProjectIdentity";

type SeededWindow = { __DAINTREE_INITIAL_PROJECT__?: { id: string } };

const project = (id: string, name: string, emoji: string): Project =>
  ({ id, name, emoji, path: `/repo/${id}` }) as Project;

const mine = project("p-mine", "My App", "📱");
const theirs = project("p-theirs", "Their App", "🚀");

beforeEach(() => {
  (window as SeededWindow).__DAINTREE_INITIAL_PROJECT__ = { id: mine.id };
  // A second window switched to its project: `currentProject` is broadcast to
  // every view, this one included.
  useProjectStore.setState({ projects: [mine, theirs], currentProject: theirs });
});

afterEach(() => {
  delete (window as SeededWindow).__DAINTREE_INITIAL_PROJECT__;
  useProjectStore.setState({ projects: [], currentProject: null });
});

describe("useViewProjectIdentity (#18533)", () => {
  it("names this view's own project, not the broadcast current one", () => {
    const { result } = renderHook(() => useViewProjectIdentity());
    expect(result.current).toEqual({ name: "My App", emoji: "📱" });
    expect(getViewProjectName()).toBe("My App");
  });

  it("follows a rename and a new emoji without a reload", () => {
    const { result } = renderHook(() => useViewProjectIdentity());
    act(() => {
      useProjectStore.setState({
        projects: [{ ...mine, name: "Renamed", emoji: "🧪" }, theirs],
      });
    });
    expect(result.current).toEqual({ name: "Renamed", emoji: "🧪" });
  });

  it("shows the selector's default emoji for a project with none", () => {
    useProjectStore.setState({ projects: [{ ...mine, emoji: "" }, theirs] });
    const { result } = renderHook(() => useViewProjectIdentity());
    expect(result.current?.emoji).toBe(DEFAULT_PROJECT_EMOJI);
  });

  it("is unknown until the view's project row arrives, and when disabled", () => {
    useProjectStore.setState({ projects: [theirs] });
    expect(renderHook(() => useViewProjectIdentity()).result.current).toBeUndefined();
    expect(getViewProjectName()).toBeUndefined();

    useProjectStore.setState({ projects: [mine, theirs] });
    expect(renderHook(() => useViewProjectIdentity(false)).result.current).toBeUndefined();
  });
});
