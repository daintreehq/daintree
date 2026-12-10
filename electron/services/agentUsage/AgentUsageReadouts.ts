/**
 * Every usage readout the sidebar can show (#17318): this machine's own
 * agents, from its watch, plus every linked host's, from the summaries those
 * hosts already send. One set per machine, whichever host a window shows.
 *
 * Wanted only while a view follows it, and sent only to views following it.
 * Following acquires this machine's watch; hosts are only listened to, never
 * dialled or kept linked for it.
 */

import { LOCAL_HOST_ID, type HostId } from "../../../shared/types/remoteHosts.js";
import type {
  AgentUsageReading,
  AgentUsageReadout,
  AgentUsageSidebarClears,
  AgentUsageSnapshot,
} from "../../../shared/types/ipc/agentUsage.js";
import { getAgentUsageWatch, type AgentUsageWatch } from "./AgentUsageWatch.js";
import {
  readAgentUsageSidebarClears,
  writeAgentUsageSidebarClears,
} from "./AgentUsageTracking.js";
import { webContents } from "electron";
import { CHANNELS } from "../../ipc/channels.js";

export interface RemoteAgentUsage {
  hostId: HostId;
  hostName: string;
  /** In this machine's clock. */
  readings: AgentUsageReading[];
  /** What was added to the host's clock to put its readings on this one's; 0 when absent. */
  clockOffset?: number;
  /** When the host took the sample these readings came in, on the host's own clock. */
  sampledAt?: number;
}

/** What the linked hosts last reported. Installed by the remote runtime where it runs. */
export interface RemoteAgentUsageSource {
  list(): RemoteAgentUsage[];
  /** Told when any host's report or link may have changed. */
  watch(listener: () => void): () => void;
}

export interface AgentUsageReadoutsDeps {
  watch(): AgentUsageWatch;
  /** To the views following now: never a broadcast, which a host forwards to its Shells' views. */
  publish(snapshot: AgentUsageSnapshot, followers: ReadonlySet<number>): void;
  /** This device's sidebar clears (#18425), read once; kept in memory only when absent. */
  readClears?(): AgentUsageSidebarClears;
  writeClears?(clears: AgentUsageSidebarClears): void;
  now?(): number;
}

/** A reading its machine observed after any clear of its agent there, judged on that machine's clock. */
function shownAfterClear(
  clears: AgentUsageSidebarClears,
  hostId: HostId,
  reading: AgentUsageReading,
  clockOffset: number
): boolean {
  const through = clears[hostId]?.[reading.agentId];
  return through === undefined || reading.observedAt - clockOffset > through;
}

export class AgentUsageReadouts {
  private readonly followers = new Set<number>();
  private remote: RemoteAgentUsageSource | null = null;
  private stopFollowing: (() => void) | null = null;
  private offRemote: (() => void) | null = null;
  private snapshot: AgentUsageSnapshot = { readouts: [], sidebarReadouts: [], revision: 0 };
  private key = JSON.stringify([[], []]);
  private clears: AgentUsageSidebarClears | null = null;

  constructor(private readonly deps: AgentUsageReadoutsDeps) {}

  /** A view starts showing readouts: what's known now comes back at once. */
  follow(followerId: number): AgentUsageSnapshot {
    this.followers.add(followerId);
    if (this.stopFollowing === null) this.start();
    this.recompute();
    return this.snapshot;
  }

  unfollow(followerId: number): void {
    if (!this.followers.delete(followerId) || this.followers.size > 0) return;
    this.stop();
  }

  /** Where linked hosts' reports come from; the returned call takes it away again. */
  setRemoteSource(source: RemoteAgentUsageSource): () => void {
    this.offRemote?.();
    this.offRemote = null;
    this.remote = source;
    if (this.stopFollowing !== null) {
      this.offRemote = source.watch(() => this.recompute());
      this.recompute();
    }
    return () => {
      if (this.remote !== source) return;
      this.offRemote?.();
      this.offRemote = null;
      this.remote = null;
      this.recompute();
    };
  }

  /**
   * Stops the sidebar showing what an agent on a machine was seen to use up
   * to now (#18425), in every view and after a restart; a reading observed
   * later shows as usual. A host's clear runs through the last sample this
   * machine had from it, on the host's own clock, so a reading it held then
   * never steps in. Nothing of a host this machine isn't hearing from can
   * be shown here, so there is nothing to clear.
   */
  clearSidebarReading(hostId: HostId, agentId: AgentUsageReading["agentId"]): void {
    const clears = this.readClears();
    let through = clears[hostId]?.[agentId] ?? -Infinity;
    if (hostId === LOCAL_HOST_ID) {
      through = Math.max(
        through,
        this.deps.now?.() ?? Date.now(),
        ...this.deps
          .watch()
          .latest()
          .filter((reading) => reading.agentId === agentId)
          .map((reading) => reading.observedAt)
      );
    } else {
      const host = this.remote?.list().find((entry) => entry.hostId === hostId);
      if (!host) return;
      const offset = host.clockOffset ?? 0;
      through = Math.max(
        through,
        host.sampledAt ?? -Infinity,
        ...host.readings
          .filter((reading) => reading.agentId === agentId)
          .map((reading) => reading.observedAt - offset)
      );
    }
    if (!Number.isFinite(through)) return;
    this.writeClearsFor({ ...clears, [hostId]: { ...clears[hostId], [agentId]: through } });
  }

  /** A host removed or re-pointed takes its clears with it: another machine's clock means nothing to them. */
  forgetHostClears(hostId: HostId): void {
    const clears = this.readClears();
    if (!(hostId in clears)) return;
    const { [hostId]: _forgotten, ...rest } = clears;
    this.writeClearsFor(rest);
  }

  private readClears(): AgentUsageSidebarClears {
    this.clears ??= this.deps.readClears?.() ?? {};
    return this.clears;
  }

  private writeClearsFor(clears: AgentUsageSidebarClears): void {
    this.clears = clears;
    this.deps.writeClears?.(clears);
    this.recompute();
  }

  dispose(): void {
    this.followers.clear();
    this.stop();
    this.remote = null;
  }

  private start(): void {
    const watch = this.deps.watch();
    const offChange = watch.onChange(() => this.recompute());
    const release = watch.acquire();
    this.stopFollowing = () => {
      offChange();
      release();
    };
    this.offRemote = this.remote?.watch(() => this.recompute()) ?? null;
  }

  private stop(): void {
    this.stopFollowing?.();
    this.stopFollowing = null;
    this.offRemote?.();
    this.offRemote = null;
  }

  private recompute(): void {
    if (this.stopFollowing === null) return;
    const clears = this.readClears();
    const readouts: AgentUsageReadout[] = [];
    const sidebarReadouts: AgentUsageReadout[] = [];
    const take = (readout: AgentUsageReadout, clockOffset: number) => {
      readouts.push(readout);
      if (shownAfterClear(clears, readout.hostId, readout.reading, clockOffset)) {
        sidebarReadouts.push(readout);
      }
    };
    for (const reading of this.deps.watch().latest()) {
      take({ hostId: LOCAL_HOST_ID, hostName: null, reading }, 0);
    }
    for (const { hostId, hostName, readings, clockOffset } of this.remote?.list() ?? []) {
      for (const reading of readings) take({ hostId, hostName, reading }, clockOffset ?? 0);
    }
    const key = JSON.stringify([readouts, sidebarReadouts]);
    if (key === this.key) return;
    this.key = key;
    this.snapshot = { readouts, sidebarReadouts, revision: this.snapshot.revision + 1 };
    this.deps.publish(this.snapshot, this.followers);
  }
}

let shared: AgentUsageReadouts | null = null;

/** This machine's one set, built on first use. */
export function getAgentUsageReadouts(): AgentUsageReadouts {
  shared ??= new AgentUsageReadouts({
    watch: getAgentUsageWatch,
    readClears: readAgentUsageSidebarClears,
    writeClears: writeAgentUsageSidebarClears,
    publish: (snapshot, followers) => {
      for (const id of followers) {
        const view = webContents.fromId(id);
        if (!view || view.isDestroyed()) continue;
        try {
          view.send(CHANNELS.AGENT_USAGE_CHANGED, snapshot);
        } catch {
          // A view on its way out takes the snapshot with it.
        }
      }
    },
  });
  return shared;
}
