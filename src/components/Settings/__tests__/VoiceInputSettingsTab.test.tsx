// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { VoiceInputSettingsTab } from "../VoiceInputSettingsTab";

const mockNotify = vi.fn();
vi.mock("@/lib/notify", () => ({ notify: (...args: unknown[]) => mockNotify(...args) }));

vi.mock("@/lib/utils", () => ({ cn: (...args: unknown[]) => args.filter(Boolean).join(" ") }));

vi.mock("@/lib/voiceInputSettingsEvents", () => ({
  dispatchVoiceInputSettingsChanged: vi.fn(),
}));

vi.mock("@/utils/logger", () => ({ logWarn: vi.fn() }));

const mockStartMicTest = vi.fn();
vi.mock("@/services/voiceMicTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/voiceMicTest")>()),
  startMicTest: (...args: unknown[]) => mockStartMicTest(...args),
}));

vi.mock("@/components/ui/button", () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
}));

vi.mock("../SettingsSection", () => ({
  SettingsSection: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("../SettingsSwitchCard", () => ({
  SettingsSwitchCard: () => null,
}));

vi.mock("../SettingsSelect", () => ({
  SettingsSelect: ({
    label,
    description,
    value,
    onValueChange,
    options,
  }: {
    label: string;
    description?: React.ReactNode;
    value: string;
    onValueChange: (v: string) => void;
    options: Array<{ value: string; label: string }>;
  }) => (
    <div data-testid={`settings-select-${label}`}>
      {/* The provider row carries the data-flow disclosure as its description. */}
      {description && <p>{description}</p>}
      <span data-testid={`settings-select-value-${label}`}>{value}</span>
      {options.map((opt) => (
        <button
          key={opt.value}
          data-testid={`settings-select-option-${label}-${opt.value}`}
          onClick={() => onValueChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("../SettingsTextarea", () => ({
  SettingsTextarea: () => null,
}));

vi.mock("../SettingsLoadErrorBanner", () => ({
  SettingsLoadErrorBanner: () => null,
}));

vi.mock("../SettingsValidationRegistry", () => ({
  useSettingsTabValidation: vi.fn(),
}));

vi.mock("@/hooks/useAudioDevices", () => ({
  useAudioDevices: () => ({
    devices: [{ value: "__system_default__", label: "System default" }],
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
  SYSTEM_DEFAULT_VALUE: "__system_default__",
}));

// The dialog frame reaches for hooks this suite's `@/hooks` mock doesn't carry;
// the key-removal confirm is exercised in the states suite with the real one.
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }));

vi.mock("@/hooks", async () => {
  const { useEffect } = await vi.importActual<typeof import("react")>("react");
  return {
    useTabLoad: ({ initialize }: { initialize: () => Promise<unknown> }) => {
      useEffect(() => {
        initialize();
      }, []);
      return {
        isLoading: false,
        loadError: null,
        retryAction: vi.fn(),
      };
    },
  };
});

function createVoiceInputApi(overrides: Partial<typeof window.electron.voiceInput> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({
      enabled: false,
      openaiApiKey: "",
      language: "en",
      dictionary: [],
      transcriptionModel: "gpt-live-transcribe",
      correctionEnabled: false,
      correctionModel: "gpt-6.1-terra",
      correctionCustomInstructions: "",
      paragraphingStrategy: "spoken-command",
      resolveFileLinks: true,
      deviceId: "",
    }),
    setSettings: vi.fn().mockResolvedValue(undefined),
    checkMicPermission: vi.fn().mockResolvedValue("unknown"),
    requestMicPermission: vi.fn().mockResolvedValue(undefined),
    openMicSettings: vi.fn(),
    validateApiKey: vi.fn().mockResolvedValue({ valid: true }),
    listCleanupEndpoints: vi.fn().mockResolvedValue([]),
    getLastTerms: vi.fn().mockResolvedValue(null),
    onStatus: vi.fn(() => () => {}),
    onSessionEnded: vi.fn(() => () => {}),
    ...overrides,
  };
}

describe("VoiceInputSettingsTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.electron = {
      voiceInput: createVoiceInputApi(),
    } as unknown as typeof window.electron;
  });

  it("does not render data-flow disclosure when voice is disabled", async () => {
    window.electron = {
      voiceInput: createVoiceInputApi({
        getSettings: vi.fn().mockResolvedValue({
          enabled: false,
          openaiApiKey: "",
          language: "en",
          dictionary: [],
          transcriptionModel: "gpt-live-transcribe",
          correctionEnabled: false,
          correctionModel: "gpt-6.1-terra",
          correctionCustomInstructions: "",
          paragraphingStrategy: "spoken-command",
          resolveFileLinks: true,
          deviceId: "",
        }),
      }),
    } as unknown as typeof window.electron;

    render(<VoiceInputSettingsTab />);

    await waitFor(() => {
      expect(screen.queryByText(/receives your audio/)).toBeNull();
      expect(screen.queryByText(/train on it/)).toBeNull();
    });
  });

  it("renders the recording-mode row with the stored value when voice is enabled", async () => {
    window.electron = {
      voiceInput: createVoiceInputApi({
        getSettings: vi.fn().mockResolvedValue({
          enabled: true,
          openaiApiKey: "sk-test",
          language: "en",
          dictionary: [],
          transcriptionModel: "gpt-live-transcribe",
          correctionEnabled: false,
          correctionModel: "gpt-6.1-terra",
          correctionCustomInstructions: "",
          paragraphingStrategy: "spoken-command",
          resolveFileLinks: true,
          deviceId: "",
          recordingMode: "push-to-talk",
        }),
      }),
    } as unknown as typeof window.electron;

    render(<VoiceInputSettingsTab />);

    await waitFor(() => {
      const group = screen.getByRole("radiogroup", { name: "Recording mode" });
      const checked = group.querySelector('[aria-checked="true"]');
      expect(checked?.textContent).toBe("Push to talk");
    });
  });

  it("stops a running microphone test when the page is hidden", async () => {
    Object.assign(window.electron.voiceInput, {
      getSettings: vi.fn().mockResolvedValue({
        enabled: true,
        openaiApiKey: "sk-test",
        language: "en",
        dictionary: [],
        transcriptionModel: "gpt-live-transcribe",
        correctionEnabled: false,
        correctionModel: "gpt-6.1-terra",
        correctionCustomInstructions: "",
        paragraphingStrategy: "spoken-command",
        resolveFileLinks: true,
        deviceId: "",
      }),
    });
    const stop = vi.fn();
    mockStartMicTest.mockResolvedValue({
      opened: { label: "Headset", substituted: false, bluetooth: false },
      stop,
    });

    const { rerender } = render(<VoiceInputSettingsTab isActive />);
    fireEvent.click(await screen.findByRole("button", { name: "Test microphone" }));
    await screen.findByRole("button", { name: "Stop test" });
    expect(stop).not.toHaveBeenCalled();

    rerender(<VoiceInputSettingsTab isActive={false} />);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("saves the new recording mode when the user picks 'Push to talk'", async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined);
    window.electron = {
      voiceInput: createVoiceInputApi({
        getSettings: vi.fn().mockResolvedValue({
          enabled: true,
          openaiApiKey: "sk-test",
          language: "en",
          dictionary: [],
          transcriptionModel: "gpt-live-transcribe",
          correctionEnabled: false,
          correctionModel: "gpt-6.1-terra",
          correctionCustomInstructions: "",
          paragraphingStrategy: "spoken-command",
          resolveFileLinks: true,
          deviceId: "",
          recordingMode: "toggle",
        }),
        setSettings,
      }),
    } as unknown as typeof window.electron;

    render(<VoiceInputSettingsTab />);

    const group = await screen.findByRole("radiogroup", { name: "Recording mode" });
    const pttButton = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (el) => el.textContent === "Push to talk"
    );
    pttButton?.click();

    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledWith({ recordingMode: "push-to-talk" });
    });
  });

  it("renders data-flow disclosure even when API key is empty", async () => {
    window.electron = {
      voiceInput: createVoiceInputApi({
        getSettings: vi.fn().mockResolvedValue({
          enabled: true,
          openaiApiKey: "",
          language: "en",
          dictionary: [],
          transcriptionModel: "gpt-live-transcribe",
          correctionEnabled: false,
          correctionModel: "gpt-6.1-terra",
          correctionCustomInstructions: "",
          paragraphingStrategy: "spoken-command",
          resolveFileLinks: true,
          deviceId: "",
        }),
      }),
    } as unknown as typeof window.electron;

    render(<VoiceInputSettingsTab />);

    await waitFor(() => {
      expect(screen.getByText(/OpenAI receives your audio/)).toBeTruthy();
      expect(screen.getByText(/doesn't train on it/)).toBeTruthy();
      expect(screen.getByText(/abuse monitoring/)).toBeTruthy();
      // Keyterms leave the machine too, so the disclosure names every source.
      const disclosure = screen.getByText(/OpenAI receives your audio/).textContent ?? "";
      expect(disclosure).toMatch(/up to 30 days/);
      expect(disclosure).toMatch(/dictionary/);
      expect(disclosure).toMatch(/project, host and worktree names/);
      expect(disclosure).toMatch(/branch/);
      expect(disclosure).toMatch(/terminal output/);
      expect(disclosure).toMatch(/go with the audio/);
      // Where the key will live is said before it's saved, not only after.
      expect(screen.getByText(/stored locally in plain text/)).toBeTruthy();
    });
  });

  it("names the recognition hints in the Deepgram disclosure too", async () => {
    window.electron.voiceInput.getSettings = vi.fn().mockResolvedValue({
      enabled: true,
      openaiApiKey: "",
      deepgramApiKey: "",
      transcriptionProvider: "deepgram",
      language: "en",
      dictionary: [],
      transcriptionModel: "gpt-live-transcribe",
      correctionEnabled: false,
      correctionModel: "gpt-5.6-luna",
      correctionCustomInstructions: "",
      paragraphingStrategy: "spoken-command",
      resolveFileLinks: true,
      deviceId: "",
    });

    render(<VoiceInputSettingsTab />);

    await waitFor(() => {
      const disclosure = screen.getByText(/Deepgram receives your audio/).textContent ?? "";
      expect(disclosure).toMatch(/may keep audio and transcripts to improve its models/);
      expect(disclosure).toMatch(/dictionary/);
      expect(disclosure).toMatch(/project, host and worktree names/);
      expect(disclosure).toMatch(/branch/);
      expect(disclosure).toMatch(/terminal output/);
      expect(disclosure).toMatch(/go with the audio/);
    });
  });

  it("saves the cleanup model the user picks", async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined);
    window.electron = {
      voiceInput: createVoiceInputApi({
        getSettings: vi.fn().mockResolvedValue({
          enabled: true,
          openaiApiKey: "sk-test",
          language: "en",
          dictionary: [],
          transcriptionModel: "gpt-live-transcribe",
          correctionEnabled: true,
          correctionModel: "gpt-6.1-terra",
          correctionCustomInstructions: "",
          paragraphingStrategy: "spoken-command",
          resolveFileLinks: true,
          deviceId: "",
        }),
        setSettings,
      }),
    } as unknown as typeof window.electron;

    render(<VoiceInputSettingsTab />);

    const group = await screen.findByRole("radiogroup", { name: "Cleanup model" });
    const luna = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]')).find((el) =>
      el.textContent?.includes("GPT-6 Luna")
    );
    luna?.click();

    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledWith({ correctionModel: "gpt-6-luna" });
    });
  });

  describe("microphone permission request on Windows", () => {
    const originalNavigator = globalThis.navigator;

    const stubWindowsNavigator = (getUserMedia: ReturnType<typeof vi.fn>) => {
      Object.defineProperty(globalThis, "navigator", {
        value: {
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
          mediaDevices: { getUserMedia },
        },
        writable: true,
        configurable: true,
      });
    };

    const renderWithMic = async (api: Partial<typeof window.electron.voiceInput>) => {
      window.electron = {
        voiceInput: createVoiceInputApi({
          getSettings: vi.fn().mockResolvedValue({
            enabled: true,
            openaiApiKey: "sk-test",
            language: "en",
            dictionary: [],
            transcriptionModel: "gpt-live-transcribe",
            correctionEnabled: false,
            correctionModel: "gpt-6.1-terra",
            correctionCustomInstructions: "",
            paragraphingStrategy: "spoken-command",
            resolveFileLinks: true,
            deviceId: "",
          }),
          ...api,
        }),
      } as unknown as typeof window.electron;

      render(<VoiceInputSettingsTab />);
      const button = await screen.findByRole("button", { name: /Request/ });
      fireEvent.click(button);
    };

    afterEach(() => {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNavigator,
        writable: true,
        configurable: true,
      });
    });

    it("reaches getUserMedia, since Windows has no native request API", async () => {
      // The preflight only clears the way on Windows — without this capture
      // attempt the Request button can never actually prompt for the mic.
      const track = { stop: vi.fn() };
      const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
      stubWindowsNavigator(getUserMedia);

      const requestMicPermission = vi.fn().mockResolvedValue(true);
      await renderWithMic({
        requestMicPermission,
        checkMicPermission: vi.fn().mockResolvedValue("not-determined"),
      });

      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
      expect(requestMicPermission).toHaveBeenCalledTimes(1);
      // The probe must never hold the mic open past the request.
      expect(track.stop).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.getByText(/access granted/)).toBeTruthy());
    });

    it("reports a denial when the capture attempt is refused", async () => {
      const getUserMedia = vi
        .fn()
        .mockRejectedValue(new DOMException("Permission denied", "NotAllowedError"));
      stubWindowsNavigator(getUserMedia);

      await renderWithMic({
        requestMicPermission: vi.fn().mockResolvedValue(true),
        checkMicPermission: vi.fn().mockResolvedValue("not-determined"),
      });

      await waitFor(() => expect(screen.getByText(/Microphone denied/)).toBeTruthy());
    });

    it("does not blame permission when the machine simply has no microphone", async () => {
      // NotFoundError is a device problem, not a refusal — calling it "denied"
      // would send the user to the privacy settings for a mic they don't have.
      const getUserMedia = vi
        .fn()
        .mockRejectedValue(new DOMException("No device", "NotFoundError"));
      stubWindowsNavigator(getUserMedia);

      await renderWithMic({
        requestMicPermission: vi.fn().mockResolvedValue(true),
        checkMicPermission: vi.fn().mockResolvedValue("not-determined"),
      });

      await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
      // Let the handler settle fully before asserting the absence of a denial.
      await waitFor(() => expect(screen.getByText(/not yet requested/)).toBeTruthy());
      expect(screen.queryByText(/Microphone denied/)).toBeNull();
    });

    it("still probes when the OS reports an unsettled 'unknown' status", async () => {
      // unknown is as unsettled as not-determined — treating it as an answer
      // would dead-end the button exactly like the bug being fixed here.
      const track = { stop: vi.fn() };
      const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
      stubWindowsNavigator(getUserMedia);

      await renderWithMic({
        requestMicPermission: vi.fn().mockResolvedValue(true),
        checkMicPermission: vi
          .fn()
          .mockResolvedValueOnce("not-determined")
          .mockResolvedValue("unknown"),
      });

      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByText(/access granted/)).toBeTruthy());
    });

    it("keeps a successful capture when the status re-check fails transiently", async () => {
      const track = { stop: vi.fn() };
      const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
      stubWindowsNavigator(getUserMedia);

      await renderWithMic({
        requestMicPermission: vi.fn().mockResolvedValue(true),
        checkMicPermission: vi
          .fn()
          .mockResolvedValueOnce("not-determined")
          .mockRejectedValue(new Error("IPC dropped")),
      });

      await waitFor(() => expect(screen.getByText(/access granted/)).toBeTruthy());
    });

    it("skips capture when the native preflight denies, as it does on macOS", async () => {
      const getUserMedia = vi.fn();
      stubWindowsNavigator(getUserMedia);

      await renderWithMic({
        requestMicPermission: vi.fn().mockResolvedValue(false),
        // not-determined on mount is what surfaces the Request button at all; the
        // native prompt settles it to denied by the time the handler re-checks.
        checkMicPermission: vi
          .fn()
          .mockResolvedValueOnce("not-determined")
          .mockResolvedValue("denied"),
      });

      await waitFor(() => expect(screen.getByText(/Microphone denied/)).toBeTruthy());
      expect(getUserMedia).not.toHaveBeenCalled();
    });

    it("trusts a native refusal even when the OS status has not caught up", async () => {
      // Only macOS can return false, and it is authoritative — don't reopen the
      // mic just because getMediaAccessStatus is still lagging on not-determined.
      const getUserMedia = vi.fn();
      stubWindowsNavigator(getUserMedia);

      await renderWithMic({
        requestMicPermission: vi.fn().mockResolvedValue(false),
        checkMicPermission: vi.fn().mockResolvedValue("not-determined"),
      });

      await waitFor(() => expect(screen.getByText(/Microphone denied/)).toBeTruthy());
      expect(getUserMedia).not.toHaveBeenCalled();
    });

    it("falls through to the capture gate when the preflight IPC fails", async () => {
      // A broken preflight must not block the only real gate on Windows.
      const track = { stop: vi.fn() };
      const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
      stubWindowsNavigator(getUserMedia);

      await renderWithMic({
        requestMicPermission: vi.fn().mockRejectedValue(new Error("IPC dropped")),
        checkMicPermission: vi.fn().mockResolvedValue("not-determined"),
      });

      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByText(/access granted/)).toBeTruthy());
    });
  });
});
