import type { SpawnError, SpawnErrorCode } from "@shared/types/pty-host";
import { boundedErrorText } from "@/utils/errorText";
import { requiredPluginToolsReason } from "@shared/utils/requiredPluginTools";

export interface SpawnErrorBannerCopy {
  title: string;
  description: (error: SpawnError, cwd?: string) => string;
}

export const SPAWN_ERROR_BANNER_COPY = {
  ENOENT: {
    title: "Couldn't find shell or command",
    description: (error) => {
      const safePath = error.path ? boundedErrorText(error.path) : "";
      return safePath ? `Couldn't find: ${safePath}` : boundedErrorText(error.message);
    },
  },
  EACCES: {
    title: "Couldn't execute shell",
    description: (error) => {
      const safePath = error.path ? boundedErrorText(error.path) : "";
      return `Couldn't execute ${safePath || "the shell"} — check permissions`;
    },
  },
  ENOTDIR: {
    title: "Invalid working directory",
    // The banner's directory line already shows the path, so the sentence
    // says what to do about it rather than repeating it.
    description: () => "It's missing or isn't a directory. Change it to start the terminal.",
  },
  EIO: {
    title: "Couldn't allocate terminal",
    description: () =>
      "Couldn't allocate a terminal session. The system may be running low on resources.",
  },
  EMFILE: {
    title: "File descriptor limit reached",
    description: () =>
      "The per-process file descriptor limit was reached. Try closing some terminals to free up descriptors.",
  },
  EAGAIN: {
    title: "Process limit reached",
    description: () =>
      "The system process limit was hit (fork failed). Wait a moment and retry, or close some terminals.",
  },
  ENOMEM: {
    title: "Out of memory",
    description: () =>
      "The system is out of memory. Try closing other applications to free up memory.",
  },
  ENXIO: {
    title: "PTY pool exhausted",
    description: () =>
      "The pseudo-terminal pool is exhausted. Try closing some terminals and retrying.",
  },
  EBUSY: {
    title: "Terminal device busy",
    description: () => "The terminal device is busy. Retry or close the conflicting terminal.",
  },
  DISCONNECTED: {
    title: "Terminal disconnected",
    description: () => "The terminal process is no longer running.",
  },
  PENDING_SPAWNS_CAPPED: {
    title: "Too many pending restarts",
    description: () =>
      "Restart requests are being throttled to prevent a restart storm. Wait a moment and retry.",
  },
  TERMINAL_ALREADY_LIVE: {
    title: "Terminal already running",
    description: () =>
      "This terminal already has a running process, so the existing one was kept. Retry to restart it.",
  },
  SPAWN_TIMEOUT: {
    title: "Terminal hasn't started",
    description: () =>
      "The terminal backend hasn't confirmed the launch. It may be busy — retry, or wait for it to catch up.",
  },
  REQUIRED_PLUGIN_TOOLS: {
    title: "Plugin tools not ready",
    // Each missing plugin and why, so the person knows whether waiting, a
    // setting, or starting without them is the way forward.
    description: (error) => {
      const missing = (error.pluginTools ?? []).flatMap((tool) => {
        const reason = requiredPluginToolsReason(tool.state);
        return reason === null ? [] : [`${tool.pluginDisplayName}: ${reason}`];
      });
      return missing.length > 0
        ? boundedErrorText(`This agent needs them to start. ${missing.join("; ")}.`)
        : boundedErrorText(error.message);
    },
  },
  PROJECT_NOT_READY: {
    title: "Project still cloning",
    description: () =>
      "There's no checkout to start a terminal in yet. Wait for the clone to finish, then retry.",
  },
  AGENT_UPDATING: {
    title: "Agent is updating",
    description: () => "Its CLI is being replaced. Wait for the update to finish, then retry.",
  },
  UNKNOWN: {
    title: "Couldn't start terminal",
    description: (error) => boundedErrorText(error.message),
  },
} as const satisfies Record<SpawnErrorCode, SpawnErrorBannerCopy>;
