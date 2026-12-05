import { useEffect, useId, useState } from "react";
import { ScreenShare } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { pluralize } from "@/lib/pluralize";
import { isRemoteHostSupported } from "@/lib/remoteHosts";
import { hostModeClient } from "@/clients/hostModeClient";
import { getViewHostId } from "@/hooks/useHostConnection";
import { actionService } from "@/services/ActionService";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import { useProjectStore } from "@/store/projectStore";
import { getViewWorkspaceId } from "@/store/viewWorkspaceId";
import { useDriveLeaseView } from "@/components/Recovery/driveLeaseState";
import { takeControl, useTakeControlPending } from "@/components/Recovery/takeControl";
import { takeControlConsequence } from "@/components/Recovery/recoveryCopy";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { toolbarIconButtonClass } from "@/components/Layout/toolbarItemClasses";
import type { AttachedClientInfo, HostModeStatus } from "@shared/types/ipc/hostMode";

/** Who is attached, from a status that may be missing (no Host mode answer yet). */
function attachedOf(status: HostModeStatus | null | undefined): AttachedClientInfo[] {
  return status?.listening ? (status.attachedClients ?? []) : [];
}

/**
 * Say who connected or left, and which other projects a connected machine
 * took or let go, from a push; the button's own label changing is silent. This
 * window's own project is said by its lease state, so it is left out here.
 */
function announcePresenceChanges(previous: AttachedClientInfo[], next: AttachedClientInfo[]): void {
  const announce = useAnnouncerStore.getState().announce;
  const thisProjectId = getViewWorkspaceId();
  const names = new Map(useProjectStore.getState().projects.map((p) => [p.id, p.name]));
  const projectName = (id: string) => names.get(id) ?? "a project";
  const earlier = new Map(previous.map((c) => [c.clientId, c]));
  const later = new Set(next.map((c) => c.clientId));
  for (const client of next) {
    const was = earlier.get(client.clientId);
    if (!was) {
      announce(`${client.clientName} connected to this machine`);
      continue;
    }
    const held = new Set(was.drivingProjectIds);
    const holds = new Set(client.drivingProjectIds);
    for (const id of holds) {
      if (!held.has(id) && id !== thisProjectId) {
        announce(`${client.clientName} has control of ${projectName(id)}`);
      }
    }
    for (const id of held) {
      if (!holds.has(id) && id !== thisProjectId) {
        announce(`${client.clientName} no longer controls ${projectName(id)}`);
      }
    }
  }
  for (const client of previous) {
    if (!later.has(client.clientId)) announce(`${client.clientName} disconnected`);
  }
}

/** The machines attached to this one now, kept current by Host mode's pushes. */
function useAttachedMachines(enabled: boolean): AttachedClientInfo[] {
  const [clients, setClients] = useState<AttachedClientInfo[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    // A push that lands first is newer than the read that was already out.
    let pushed = false;
    let current: AttachedClientInfo[] = [];
    const off = hostModeClient.onEvent((event) => {
      if (active && event.type === "status-changed") {
        pushed = true;
        const next = attachedOf(event.status);
        announcePresenceChanges(current, next);
        current = next;
        setClients(next);
      }
    });
    hostModeClient.getStatus().then(
      (status) => {
        if (!active || pushed) return;
        current = attachedOf(status);
        setClients(current);
      },
      () => {}
    );
    return () => {
      active = false;
      off();
    };
  }, [enabled]);
  return enabled ? clients : [];
}

/** Project names, this window's first; ids the host doesn't list here are counted, not named. */
function controlledProjects(
  client: AttachedClientInfo,
  names: ReadonlyMap<string, string>,
  thisProjectId: string | null
): { named: string[]; unnamed: number; includesThis: boolean } {
  const ids = [...client.drivingProjectIds].sort((a, b) =>
    a === thisProjectId ? -1 : b === thisProjectId ? 1 : 0
  );
  const named = ids.flatMap((id) => {
    const name = names.get(id);
    // "Open here", not "this window": the machine named above is not this window.
    return name ? [id === thisProjectId ? `${name} (open here)` : name] : [];
  });
  return {
    named,
    unnamed: ids.length - named.length,
    includesThis: thisProjectId !== null && ids.includes(thisProjectId),
  };
}

const listFormat = new Intl.ListFormat(undefined, { style: "long", type: "conjunction" });

function describeControl(
  client: AttachedClientInfo,
  names: ReadonlyMap<string, string>,
  thisProjectId: string | null
): string {
  const { named, unnamed } = controlledProjects(client, names, thisProjectId);
  if (named.length === 0 && unnamed === 0) return "Controls no projects";
  const parts = [...named];
  if (unnamed > 0) {
    parts.push(
      named.length > 0 ? pluralize(unnamed, "other project") : pluralize(unnamed, "project")
    );
  }
  return `Has control of ${listFormat.format(parts)}`;
}

function connectedAt(client: AttachedClientInfo): string {
  // A clock time, not "5 minutes ago": nothing re-renders the menu as time passes.
  return `Connected at ${new Date(client.connectedAt).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  })}`;
}

/**
 * The button's name, as who and what: who is connected, and whether any of
 * them has control of a project here.
 */
export function describeAttachedMachines(clients: readonly AttachedClientInfo[]): {
  who: string;
  state: string;
} {
  const controlling = clients.filter((c) => c.drivingProjectIds.length > 0);
  if (clients.length === 1) {
    const only = clients[0]!;
    return {
      who: only.clientName,
      state:
        controlling.length === 0
          ? "connected"
          : `controls ${pluralize(only.drivingProjectIds.length, "project")}`,
    };
  }
  return {
    who: pluralize(clients.length, "machine"),
    state:
      controlling.length === 0
        ? "connected"
        : `· ${controlling.length} ${controlling.length === 1 ? "has" : "have"} control`,
  };
}

/** What disconnecting a machine ends, said before it happens. */
export function disconnectConsequence(
  client: AttachedClientInfo,
  names: ReadonlyMap<string, string>
): string {
  const controlled = client.drivingProjectIds.flatMap((id) => {
    const name = names.get(id);
    return name ? [name] : [];
  });
  const loses =
    client.drivingProjectIds.length === 0
      ? ""
      : controlled.length === client.drivingProjectIds.length
        ? ` and control of ${listFormat.format(controlled)}`
        : ` and control of ${pluralize(client.drivingProjectIds.length, "project")}`;
  return `${client.clientName} loses its connection to this machine${loses}. Its terminals here keep running. It stays disconnected until someone on it reconnects.`;
}

/**
 * The machine a Disconnect names, told apart by when it connected wherever
 * another launch here shares its name, and by its place among them (oldest
 * first) when that is the same minute too: both rows read the same otherwise.
 */
export function disconnectTarget(
  client: AttachedClientInfo,
  clients: readonly AttachedClientInfo[]
): string {
  const namesakes = clients
    .filter((other) => other.clientName === client.clientName)
    .sort((a, b) => a.connectedAt - b.connectedAt || a.clientId.localeCompare(b.clientId));
  if (namesakes.length < 2) return client.clientName;
  const when = connectedAt(client).toLowerCase();
  const sameMinute = namesakes.some(
    (other) => other.clientId !== client.clientId && connectedAt(other).toLowerCase() === when
  );
  const place = namesakes.findIndex((other) => other.clientId === client.clientId) + 1;
  return `${client.clientName} (${when}${sameMinute ? `, #${place}` : ""})`;
}

/**
 * On the host's own screen: other machines connected to this one, and which
 * projects each has control of, as one toolbar button. Its menu offers Take
 * control of this window's project and Disconnect for each machine. Shown
 * while the host has a live session from one, or while a machine that went
 * away still holds this window's project, and only in a window that runs
 * here; a window showing another host is about that host, not this one.
 */
export function AttachedMachinesIndicator() {
  const enabled = isRemoteHostSupported() && getViewHostId() === null;
  const clients = useAttachedMachines(enabled);
  const projects = useProjectStore((s) => s.projects);
  const lease = useDriveLeaseView();
  const taking = useTakeControlPending(lease?.projectId);
  const rosterId = useId();
  const [confirming, setConfirming] = useState<AttachedClientInfo | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const controlledHere =
    enabled &&
    lease !== null &&
    lease.holder !== null &&
    !lease.drivingHere &&
    !lease.holder.isHostLocal
      ? lease
      : null;

  const names = new Map(projects.map((p) => [p.id, p.name]));
  const thisProjectId = lease?.projectId ?? null;
  const thisProjectName = (thisProjectId && names.get(thisProjectId)) ?? "this project";
  const holderName = controlledHere?.holder?.clientName ?? "the machine with control";
  // A holder away from this project (its link dropped, or its view closed) is
  // on no roster row for it while the lease waits for it.
  const holderListed =
    controlledHere !== null &&
    clients.some(
      (c) =>
        c.clientId === controlledHere.holder?.clientId &&
        c.drivingProjectIds.includes(controlledHere.projectId)
    );
  const holderAway = controlledHere !== null && controlledHere.holderAwayMs !== undefined;

  // The roster as it is now, so the consequence follows what the machine holds.
  const target =
    confirming && (clients.find((c) => c.clientId === confirming.clientId) ?? confirming);
  const closeConfirm = () => {
    setConfirming(null);
    setFailure(null);
  };
  const confirm = target && (
    <ConfirmDialog
      isOpen
      variant="destructive"
      onClose={closeConfirm}
      isBusy={disconnecting}
      onConfirm={async () => {
        setDisconnecting(true);
        setFailure(null);
        try {
          // False is a machine already gone: nothing is left to disconnect.
          await hostModeClient.disconnectClient(target.clientId);
          closeConfirm();
        } catch (error) {
          setFailure(error instanceof Error && error.message ? error.message : "Try again.");
        } finally {
          setDisconnecting(false);
        }
      }}
      title={`Disconnect ${disconnectTarget(target, clients)}?`}
      description={disconnectConsequence(target, names)}
      confirmLabel="Disconnect machine"
    >
      {failure !== null && (
        <p role="alert" className="text-sm text-status-error">
          {`Couldn't disconnect ${target.clientName}. ${failure}`}
        </p>
      )}
    </ConfirmDialog>
  );

  // The dialog keeps its slot whether or not the button is there, so a last
  // machine leaving while it is open doesn't remount it.
  if (clients.length === 0 && controlledHere === null)
    return (
      <>
        {null}
        {confirm}
      </>
    );

  const summary = clients.length > 0 ? describeAttachedMachines(clients) : { who: "", state: "" };
  const holding =
    controlledHere !== null && !holderListed
      ? `${holderName} has control of ${thisProjectName}${holderAway ? " · away" : ""}`
      : null;
  const label =
    clients.length === 0
      ? (holding ?? "")
      : holding !== null
        ? `${summary.who} ${summary.state} · ${holding}`
        : `${summary.who} ${summary.state}`;
  const hasControl = controlledHere !== null || clients.some((c) => c.drivingProjectIds.length > 0);

  // The menu's rows aren't items, so arrowing through it never reaches them;
  // the trigger carries the same roster as its description.
  const roster = clients
    .map((c) => `${c.clientName}: ${describeControl(c, names, thisProjectId)}`)
    .join(". ");

  return (
    <>
      <DropdownMenu>
        <span id={rosterId} className="sr-only">
          {roster}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                data-toolbar-item=""
                data-testid="attached-machines-indicator"
                data-has-control={hasControl}
                aria-label={label}
                aria-describedby={roster ? rosterId : undefined}
                className={cn("app-no-drag pointer-events-auto ml-0.5", toolbarIconButtonClass)}
              >
                <span className="relative inline-flex">
                  <ScreenShare aria-hidden="true" />
                  {/* Neutral and round: control elsewhere is a fact, not a fault. */}
                  <span
                    aria-hidden="true"
                    data-visible={hasControl}
                    className="toolbar-pip toolbar-badge bg-text-primary"
                  />
                </span>
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{label}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="start" className="w-88">
          {clients.length > 0 && <DropdownMenuLabel>Connected to this machine</DropdownMenuLabel>}
          {clients.map((client) => {
            const { includesThis } = controlledProjects(client, names, thisProjectId);
            return (
              <div key={client.clientId} className="px-2 py-1.5">
                <div className="min-w-0 wrap-anywhere text-sm font-medium text-text-primary">
                  {client.clientName}
                </div>
                <div
                  className={cn(
                    "mt-0.5 text-xs",
                    includesThis ? "text-text-primary" : "text-text-secondary"
                  )}
                >
                  {describeControl(client, names, thisProjectId)}
                </div>
                <div className="mt-0.5 text-2xs text-text-secondary">{connectedAt(client)}</div>
              </div>
            );
          })}
          {controlledHere !== null && !holderListed && (
            <>
              {clients.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuLabel>Control of this project</DropdownMenuLabel>
              <div className="px-2 py-1.5">
                <div className="min-w-0 wrap-anywhere text-sm font-medium text-text-primary">
                  {holderName}
                </div>
                {/* Not on this project now: the lease waits a while for it to come back. */}
                <div className="mt-0.5 text-xs text-text-primary">
                  {`Has control of ${thisProjectName} (open here)${holderAway ? " · away" : ""}`}
                </div>
              </div>
            </>
          )}
          <DropdownMenuSeparator />
          {controlledHere && (
            <DropdownMenuItem
              disabled={taking}
              onSelect={() => void takeControl(controlledHere.projectId)}
            >
              {/* What it does to the machine that has it, as every offer says. */}
              <span className="flex min-w-0 flex-col">
                <span>
                  {taking
                    ? `Taking control of ${thisProjectName}…`
                    : `Take control of ${thisProjectName}`}
                </span>
                <span className="text-xs text-text-secondary">
                  {takeControlConsequence({
                    holder: holderName,
                    holderIsHostScreen: false,
                    project: thisProjectName,
                    host: null,
                  })}
                </span>
              </span>
            </DropdownMenuItem>
          )}
          {clients.map((client) => (
            <DropdownMenuItem
              key={client.clientId}
              destructive
              focusHandoff
              data-testid="attached-machines-disconnect"
              onSelect={() => setConfirming(client)}
            >
              <span className="min-w-0 wrap-anywhere">{`Disconnect ${disconnectTarget(client, clients)}…`}</span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          {/* About this machine as a host, so it opens that section, not the host list. */}
          <DropdownMenuItem
            onSelect={() =>
              safeFireAndForget(
                actionService.dispatch(
                  "app.settings.openTab",
                  { tab: "hosts", sectionId: "host-mode" },
                  { source: "user" }
                ),
                { context: "Opening Host mode settings from the connected-machines menu" }
              )
            }
          >
            Host mode settings…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {confirm}
    </>
  );
}
