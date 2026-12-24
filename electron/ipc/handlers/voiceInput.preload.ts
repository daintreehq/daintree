import type { IpcInvokeMap } from "../../types/index.js";

// The session-scoped invokes, the live session as other views see it, cleanup prefetched while one runs, the selection rewrite, and the on-device model's files. The rest of `voiceInput` (settings, permissions,
// correction, the audio send and the event subscriptions) is still wired by
// hand in `preload.cts`.
export const VOICE_INPUT_METHOD_CHANNELS = {
  start: "voice-input:start",
  stop: "voice-input:stop",
  cancel: "voice-input:cancel",
  flushParagraph: "voice-input:flush-paragraph",
  getLiveSession: "voice-input:get-live-session",
  stopLive: "voice-input:stop-live",
  revealLive: "voice-input:reveal-live",
  publishDetails: "voice-input:publish-details",
  setPausedLive: "voice-input:set-paused-live",
  prefetchCorrections: "voice-input:prefetch-corrections",
  rewrite: "voice-input:rewrite",
  listCleanupEndpoints: "voice-input:list-cleanup-endpoints",
  testCleanupEndpoint: "voice-input:test-cleanup-endpoint",
  getLastTerms: "voice-input:get-last-terms",
  isAppReplaced: "voice-input:is-app-replaced",
  restartReplacedApp: "voice-input:restart-replaced-app",
  getLocalModel: "voice-input:get-local-model",
  downloadLocalModel: "voice-input:download-local-model",
  cancelLocalModel: "voice-input:cancel-local-model",
  removeLocalModel: "voice-input:remove-local-model",
} as const satisfies Record<string, keyof IpcInvokeMap>;

type Methods = typeof VOICE_INPUT_METHOD_CHANNELS;

export type VoiceInputPreloadBindings = {
  [M in keyof Methods]: (
    ...args: IpcInvokeMap[Methods[M]]["args"]
  ) => Promise<IpcInvokeMap[Methods[M]]["result"]>;
};

type Invoker = (channel: string, ...args: unknown[]) => Promise<unknown>;

export function buildVoiceInputPreloadBindings(invoke: Invoker): VoiceInputPreloadBindings {
  const out: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of Object.keys(VOICE_INPUT_METHOD_CHANNELS) as Array<keyof Methods>) {
    const channel = VOICE_INPUT_METHOD_CHANNELS[method];
    out[method as string] = (...args) => invoke(channel, ...args);
  }
  return out as unknown as VoiceInputPreloadBindings;
}
