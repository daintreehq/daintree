import { useRef, useState } from "react";
import type { HostConnectionState, HostId } from "@shared/types/remoteHosts";
import { remoteHostsClient } from "@/clients/remoteHostsClient";
import { logWarn } from "@/utils/logger";
import type { HostMenuRow } from "./hostModel";

const DIALLING: HostConnectionState = { status: "connecting", attempt: 1 };

interface ReconnectAttempt {
  token: number;
  /** The live link when the dial was asked for; the attempt speaks only while it is unchanged. */
  before: HostConnectionState | null;
  /** Dialling, what the dial settled on, or an error before any answer. */
  view: HostConnectionState | "failed";
  settled: boolean;
}

export type HostReconnectMark = "attempted" | "failed";

/**
 * Reconnects asked for from this view's host menu, each host on its own: one
 * that fails never holds up the others, and the window never moves. The host
 * list is what a row shows once its link reports anything; until then the
 * row says it is dialling, then what the dial answered, or that the ask
 * itself failed. A later attempt for the same host supersedes an earlier one.
 */
export function useHostReconnects(liveRows: readonly HostMenuRow[]) {
  const [attempts, setAttempts] = useState<ReadonlyMap<HostId, ReconnectAttempt>>(
    () => new Map()
  );
  const tokens = useRef(0);

  const liveConnection = (hostId: HostId) =>
    liveRows.find((row) => row.hostId === hostId)?.connection ?? null;

  /** The attempt still speaking for the host: none once its live link has moved on. */
  const speaking = (row: HostMenuRow): ReconnectAttempt | null => {
    const attempt = attempts.get(row.hostId);
    return attempt && attempt.before === row.connection ? attempt : null;
  };

  const rows = liveRows.map((row) => {
    const attempt = speaking(row);
    if (!attempt || attempt.view === "failed") return row;
    return { ...row, connection: attempt.view };
  });

  const markFor = (hostId: HostId): HostReconnectMark | null => {
    const attempt = attempts.get(hostId);
    if (!attempt) return null;
    const live = liveRows.find((row) => row.hostId === hostId);
    if (live && attempt.view === "failed" && speaking(live)) return "failed";
    return "attempted";
  };

  const reconnect = (hostIds: readonly HostId[]) => {
    for (const hostId of hostIds) {
      const token = ++tokens.current;
      const before = liveConnection(hostId);
      setAttempts((previous) =>
        new Map(previous).set(hostId, { token, before, view: DIALLING, settled: false })
      );
      const settle = (view: ReconnectAttempt["view"]) =>
        setAttempts((previous) => {
          if (previous.get(hostId)?.token !== token) return previous;
          return new Map(previous).set(hostId, { token, before, view, settled: true });
        });
      remoteHostsClient.connectAndSettle(hostId).then(settle, (error: unknown) => {
        logWarn("[Hosts] Reconnecting a host from the host menu failed", { hostId, error });
        settle("failed");
      });
    }
  };

  /** Drop what finished, so a menu opened later reads only the live list. Dials under way stay. */
  const forgetSettled = () =>
    setAttempts((previous) => {
      if (![...previous.values()].some((attempt) => attempt.settled)) return previous;
      return new Map([...previous].filter(([, attempt]) => !attempt.settled));
    });

  return { rows, markFor, reconnect, forgetSettled };
}
