import type { HostConnectionBlocker } from "../../../shared/types/remoteHosts.js";
import { AppError } from "../../utils/errorTypes.js";
import { sshAccessDenied } from "./sshAccessError.js";

const reconnectIsTheWayBack = new WeakSet<Error>();

/**
 * Whether a person's reconnect is the way back from the error: the host
 * disconnected this machine, or a reconnect asked for didn't get through.
 * Retrying without asking, or Settings, can't help.
 */
export function needsReconnect(error: unknown): boolean {
  return error instanceof Error && reconnectIsTheWayBack.has(error);
}

/**
 * A person's reconnect that didn't get through: what the host answered when
 * it refused, or that it didn't answer in time.
 */
export function reconnectFailedError(hostName: string, refusal: string | null): AppError {
  const said = refusal === null ? "" : sentence(refusal);
  const error = new AppError({
    code: "HOST_DISCONNECTED",
    message: `${hostName} didn't take the reconnect${said ? `: ${said}` : ""}`,
    userMessage: said
      ? `Couldn't reconnect to ${hostName}. ${said}`
      : `${hostName} didn't answer the reconnect in time. Check that it is on, then reconnect again.`,
  });
  reconnectIsTheWayBack.add(error);
  return error;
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
      reconnectIsTheWayBack.add(error);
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
