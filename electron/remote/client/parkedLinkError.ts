import type { HostConnectionBlocker } from "../../../shared/types/remoteHosts.js";
import { AppError } from "../../utils/errorTypes.js";
import { sshAccessDenied } from "./sshAccessError.js";

const disconnectedByHost = new WeakSet<Error>();

/**
 * Whether the error says a person on the host disconnected this machine: a
 * person's reconnect is the way back, where retrying or Settings can't help.
 */
export function isDisconnectedByHostError(error: unknown): boolean {
  return error instanceof Error && disconnectedByHost.has(error);
}

/**
 * Why a host whose link stopped retrying can't be used, in the words of what
 * stopped it (Host mode off is answered before this). Only an ssh refusal is
 * said as one: a WSL host never ran ssh.
 */
export function parkedLinkError(
  hostName: string,
  blocker: HostConnectionBlocker | undefined,
  detail: string | null
): AppError {
  switch (blocker?.kind) {
    case "ssh-access":
      return sshAccessDenied(hostName, detail);
    case "wsl-distro-missing": {
      const subject =
        blocker.distro === hostName ? blocker.distro : `${blocker.distro} for ${hostName}`;
      return new AppError({
        code: "HOST_CONNECTION_UNUSABLE",
        message: `WSL has no distribution named ${blocker.distro}`,
        userMessage: `WSL couldn't find ${subject}. Restore it under that name, then try again.`,
      });
    }
    case "host-disconnected": {
      const error = new AppError({
        code: "HOST_CONNECTION_UNUSABLE",
        message: `${hostName} disconnected this machine`,
        userMessage: `${hostName} disconnected this machine. Reconnect to it to use it again.`,
      });
      disconnectedByHost.add(error);
      return error;
    }
    case "unusable": {
      const said = sentence(blocker.message);
      if (said) {
        return new AppError({
          code: "HOST_CONNECTION_UNUSABLE",
          message: `${hostName} can't be reached as set up`,
          userMessage: `Couldn't connect to ${hostName}. ${said}`,
        });
      }
      break;
    }
  }
  return new AppError({
    code: "HOST_CONNECTION_UNUSABLE",
    message: `${hostName} stopped retrying`,
    userMessage: `Couldn't connect to ${hostName}, and automatic retries have stopped.`,
  });
}

/** A transport's message as a sentence, or "" when it has no words. */
function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
