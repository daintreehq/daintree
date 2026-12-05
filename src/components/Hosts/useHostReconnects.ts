import { useEffect, useRef, useState } from "react";
import type { HostConnectionState, HostId } from "@shared/types/remoteHosts";
import { deepEqualIgnoringUndefined } from "@shared/utils/layoutMerge";
import { remoteHostsClient } from "@/clients/remoteHostsClient";
import { logWarn } from "@/utils/logger";
import type { HostMenuRow } from "./hostModel";

const DIALLING: HostConnectionState = { status: "connecting", attempt: 1 };

interface ReconnectAttempt {
  token: number;
  /** The live link when the dial was asked for; the attempt speaks only while it reads the same. */
  before: HostConnectionState | null;
  /**
   * Dialling, what the dial answered, or an error before any answer. Null
   * when the wait ran out with nothing heard: the live link says the rest.
   */
  view: HostConnectionState | "failed" | null;
  settled: boolean;
  /** The link reported something new for this host since the dial was asked for. */
  heard: boolean;
}

export type HostReconnectMark = "attempted" | "failed";

/**
 * Reconnects asked for from this view's host menu, each host on its own: one
 * that fails never holds up the others, and the window never moves. Whatever
 * the link reports for a host after the ask is what its row shows; until then
 * the row says it is dialling, then what the dial answered, or that the ask
 * itself failed. A later attempt for the same host supersedes an earlier one.
 */
export function useHostReconnects(liveRows: readonly HostMenuRow[]) {
  const [attempts, setAttempts] = useState<ReadonlyMap<HostId, ReconnectAttempt>>(() => new Map());
  const tokens = useRef(0);
  const listening = [...attempts.values()].some((attempt) => !attempt.heard);

  // Hearing something new from the link ends an attempt's say for good,
  // wherever the host sits in the list. A repeat of the state it was asked from
  // (a retry rescheduled, say) is not news.
  useEffect(() => {
    if (!listening) return undefined;
    return remoteHostsClient.onEvent((event) => {
      if (event.type !== "connection-changed") return;
      setAttempts((previous) => {
        const attempt = previous.get(event.hostId);
        if (!attempt || attempt.heard) return previous;
        if (deepEqualIgnoringUndefined(attempt.before, event.connection)) return previous;
        return new Map(previous).set(event.hostId, { ...attempt, heard: true });
      });
    });
  }, [listening]);

  const liveConnection = (hostId: HostId) =>
    liveRows.find((row) => row.hostId === hostId)?.connection ?? null;

  /** The attempt still speaking for the host: none once its link has been heard from or moved on. */
  const speaking = (row: HostMenuRow): ReconnectAttempt | null => {
    const attempt = attempts.get(row.hostId);
    if (!attempt || attempt.heard) return null;
    return deepEqualIgnoringUndefined(attempt.before, row.connection) ? attempt : null;
  };

  const rows = liveRows.map((row) => {
    const attempt = speaking(row);
    if (!attempt || attempt.view === null || attempt.view === "failed") return row;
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
        new Map(previous).set(hostId, {
          token,
          before,
          view: DIALLING,
          settled: false,
          heard: false,
        })
      );
      const settle = (view: ReconnectAttempt["view"]) =>
        setAttempts((previous) => {
          const attempt = previous.get(hostId);
          if (attempt?.token !== token) return previous;
          return new Map(previous).set(hostId, { ...attempt, view, settled: true });
        });
      // A person's Reconnect: also asks a host that disconnected this machine to let it back in.
      remoteHostsClient.connectAndSettle(hostId, { reconnect: true }).then(
        // Still "connecting" means the wait ran out unheard; the row reads the live link, and can be asked again.
        (state) => settle(state.status === "connecting" ? null : state),
        (error: unknown) => {
          logWarn("[Hosts] Reconnecting a host from the host menu failed", { hostId, error });
          settle("failed");
        }
      );
    }
  };

  /** Drop what finished, so a menu opened now reads only the live list. Dials under way stay. */
  const forgetSettled = () =>
    setAttempts((previous) => {
      if (![...previous.values()].some((attempt) => attempt.settled)) return previous;
      return new Map([...previous].filter(([, attempt]) => !attempt.settled));
    });

  return { rows, markFor, reconnect, forgetSettled };
}
