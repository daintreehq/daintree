/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, cleanup } from "@testing-library/react";
import { LiveAgeText } from "../LiveAgeText";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("LiveAgeText", () => {
  it("advances the label as the clock moves, with the timestamp unchanged", () => {
    vi.useFakeTimers();
    const created = Date.now() - 3 * 60_000;
    const { container } = render(
      <span data-testid="age">
        <LiveAgeText timestamp={created} />
      </span>
    );
    expect(container.textContent).toBe("3m ago");
    act(() => {
      vi.advanceTimersByTime(11 * 60_000);
    });
    expect(container.textContent).toBe("14m ago");
  });

  it("changes within a minute of crossing a minute boundary", () => {
    vi.useFakeTimers();
    const created = Date.now() - 3 * 60_000 + 1_000;
    const { container } = render(<LiveAgeText timestamp={created} />);
    expect(container.textContent).toBe("2m ago");
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(container.textContent).toBe("3m ago");
  });

  it("accepts an ISO string timestamp", () => {
    vi.useFakeTimers();
    const iso = new Date(Date.now() - 2 * 3600_000).toISOString();
    const { container } = render(<LiveAgeText timestamp={iso} />);
    expect(container.textContent).toBe("2h ago");
  });
});
