// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { InferenceEndpointDialog } from "../InferenceEndpointDialog";
import { useCliAvailabilityStore } from "@/store";
import type { InferenceEndpointView } from "@shared/types/ipc/inferenceEndpoints";

const create = vi.fn();
const update = vi.fn();

function installed(...agentIds: string[]) {
  act(() => {
    useCliAvailabilityStore.setState({
      availability: Object.fromEntries(agentIds.map((id) => [id, "ready"])) as never,
      hasRealData: true,
      isLoading: false,
      error: null,
      lastCheckedAt: 1,
    });
  });
}

function checkbox(name: string): HTMLElement {
  return screen.getByRole("checkbox", { name });
}

function fill(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

beforeEach(() => {
  create.mockReset().mockResolvedValue({ endpoints: [], keyStorage: "keychain" });
  update.mockReset().mockResolvedValue({ endpoints: [], keyStorage: "keychain" });
  window.electron = {
    inferenceEndpoints: { create, update },
  } as unknown as typeof window.electron;
});

afterEach(() => {
  cleanup();
});

describe("InferenceEndpointDialog", () => {
  it("creates presets in every installed CLI the endpoint can reach, and says why not for the rest", async () => {
    installed("claude", "codex", "kimi", "aider");
    const onClose = vi.fn();
    render(<InferenceEndpointDialog isOpen onClose={onClose} keyStorage="keychain" />);

    fill("inference-endpoint-name", "Gateway");
    fireEvent.click(checkbox("Anthropic Messages"));
    fill("inference-endpoint-url-anthropic-messages", "https://gw.example.com");
    fill("inference-endpoint-key", "sk-gw");

    // Claude speaks Anthropic Messages; Codex only Responses; Aider only Chat
    // Completions; Kimi takes no endpoint from outside its own config.
    expect(checkbox("Claude").getAttribute("data-state")).toBe("checked");
    expect(checkbox("Codex").hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Kimi Code reads other providers' keys only/)).toBeTruthy();
    expect(screen.getByText("Speaks OpenAI Chat Completions")).toBeTruthy();

    // Ticking Responses reaches Codex, starting from the URL already typed.
    fireEvent.click(checkbox("OpenAI Responses"));
    expect(
      (screen.getByTestId("inference-endpoint-url-openai-responses") as HTMLInputElement).value
    ).toBe("https://gw.example.com");
    expect(checkbox("Codex").getAttribute("data-state")).toBe("checked");
    fireEvent.click(checkbox("Codex"));

    fireEvent.click(screen.getByRole("button", { name: "Create presets" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith({
      fields: {
        name: "Gateway",
        baseUrls: {
          "anthropic-messages": "https://gw.example.com",
          "openai-responses": "https://gw.example.com",
        },
        claudeModels: {},
      },
      key: "sk-gw",
      agentIds: ["claude"],
    });
  });

  it("asks for a default model before offering an agent that needs one", () => {
    installed("aider");
    render(<InferenceEndpointDialog isOpen onClose={() => {}} keyStorage="keychain" />);
    fireEvent.click(checkbox("OpenAI Chat Completions"));
    fill("inference-endpoint-url-openai-chat", "https://gw.example.com/v1");
    expect(screen.getByText("Needs a default model")).toBeTruthy();
    fill("inference-endpoint-model", "glm-5");
    expect(checkbox("Aider").getAttribute("data-state")).toBe("checked");
  });

  it("says the agent search failed rather than that none are installed", () => {
    act(() => {
      // A cached result with nothing found, then a probe that failed.
      useCliAvailabilityStore.setState({
        availability: {} as never,
        hasRealData: true,
        isLoading: false,
        error: "probe failed",
      });
    });
    render(<InferenceEndpointDialog isOpen onClose={vi.fn()} keyStorage="keychain" />);
    expect(screen.getByText(/Couldn't check which agent CLIs are installed/)).toBeTruthy();
    expect(screen.queryByText("No agent CLIs are installed")).toBeNull();
    act(() => {
      useCliAvailabilityStore.setState({ error: null });
    });
    expect(screen.getByText("No agent CLIs are installed")).toBeTruthy();
    // A first probe that failed with nothing cached says the same.
    act(() => {
      useCliAvailabilityStore.setState({ hasRealData: false, error: "probe failed" });
    });
    expect(screen.getByText(/Couldn't check which agent CLIs are installed/)).toBeTruthy();
    expect(screen.queryByText("No agent CLIs are installed")).toBeNull();
    // While the first probe runs, it says it's looking rather than that none are installed.
    act(() => {
      useCliAvailabilityStore.setState({ isLoading: true, error: null });
    });
    expect(screen.getByText("Looking for installed agents…")).toBeTruthy();
    expect(screen.queryByText("No agent CLIs are installed")).toBeNull();
    // A refresh over a cached result doesn't say it's looking again.
    act(() => {
      useCliAvailabilityStore.setState({ hasRealData: true });
    });
    expect(screen.queryByText("Looking for installed agents…")).toBeNull();
  });

  it("won't take a key the keychain can't seal", () => {
    installed("claude");
    render(<InferenceEndpointDialog isOpen onClose={() => {}} keyStorage="unavailable" />);
    fill("inference-endpoint-name", "Gateway");
    fireEvent.click(checkbox("Anthropic Messages"));
    fill("inference-endpoint-url-anthropic-messages", "https://gw.example.com");
    fill("inference-endpoint-key", "sk-gw");
    expect(screen.getByText(/Secure storage is unavailable on this device/)).toBeTruthy();
    const submit = screen.getByRole("button", { name: "Create presets" });
    expect(submit.getAttribute("aria-disabled") === "true" || submit.hasAttribute("disabled")).toBe(
      true
    );
    fireEvent.click(submit);
    fireEvent.submit(screen.getByTestId("inference-endpoint-name").closest("form")!);
    expect(create).not.toHaveBeenCalled();
  });

  it("won't save an API ticked without its URL", () => {
    installed("claude");
    render(<InferenceEndpointDialog isOpen onClose={() => {}} keyStorage="keychain" />);
    fill("inference-endpoint-name", "Gateway");
    fireEvent.click(checkbox("Anthropic Messages"));
    fill("inference-endpoint-url-anthropic-messages", "https://gw.example.com");
    fireEvent.click(checkbox("OpenAI Chat Completions"));
    fill("inference-endpoint-url-openai-chat", "");
    fill("inference-endpoint-key", "sk-gw");
    fireEvent.submit(screen.getByTestId("inference-endpoint-name").closest("form")!);
    expect(create).not.toHaveBeenCalled();
  });

  it("edits without a key, keeps linked presets, and adds only the agents ticked", async () => {
    installed("claude", "codex");
    const endpoint: InferenceEndpointView = {
      id: "gw-1",
      revision: 3,
      name: "Gateway",
      color: "#336699",
      baseUrls: {
        "anthropic-messages": "https://gw.example.com",
        "openai-responses": "https://gw.example.com/v1",
      },
      presets: [
        {
          agentId: "claude",
          presetId: "user-1",
          presetName: "Gateway",
          family: "anthropic-messages",
        },
      ],
    };
    const onClose = vi.fn();
    render(
      <InferenceEndpointDialog isOpen onClose={onClose} endpoint={endpoint} keyStorage="locked" />
    );

    expect(screen.getByText('Linked as "Gateway"')).toBeTruthy();
    expect(checkbox("Codex").getAttribute("data-state")).toBe("unchecked");
    // No new key, so a locked keychain doesn't stand in the way.
    expect(screen.queryByText(/gave Daintree no key this session/)).toBeNull();
    fireEvent.click(checkbox("Codex"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith({
      id: "gw-1",
      revision: 3,
      fields: {
        name: "Gateway",
        color: "#336699",
        baseUrls: endpoint.baseUrls,
        claudeModels: {},
      },
      addAgentIds: ["codex"],
    });
  });
});
