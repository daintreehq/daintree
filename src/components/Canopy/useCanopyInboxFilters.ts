import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Project } from "@shared/types";
import type { FleetSnapshot } from "@shared/types/ipc/fleet";
import { isLocalHostId, type HostId } from "@shared/types/remoteHosts";
import { ALL_HOSTS_ID, useCanopyStore } from "@/store/canopyStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import { pluralize } from "@/lib/pluralize";
import { UI_DOHERTY_THRESHOLD } from "@/lib/animationUtils";
import { useAgentDirectory } from "@/hooks/useAgentDirectory";
import { useAssistantWork } from "@/hooks/useAssistantWork";
import type { HostMenuRow } from "@/components/Hosts/hostModel";
import type { CanopyInbox, CanopyItem } from "./canopyModel";
import { unmatchedAlternatives, type CanopySearchAlternatives } from "./canopySearch";
import {
  assistantMatches,
  buildAssistantItems,
  canopyAssistantId,
  type CanopyAssistantItem,
} from "./canopyAssistants";
import {
  hostsWithPartialWork,
  isWorkOf,
  workLinkLabel,
  workLinkOf,
  workLinksByRun,
} from "./canopyRelationships";
import { allHostsKey } from "./canopyAllHosts";
import { unlessHostDisconnected, type CanopyApi } from "./canopyHostSource";
import { placeOf } from "./canopyInboxPlace";
import { isWorkerEntry, projectCanopyInbox } from "./canopyInboxProjection";
import { useListReorderMotion } from "./useListReorderMotion";

/** This machine's global Daintree Assistant: the one Canopy can dock. */
export function isOwnGlobalAssistant(item: CanopyAssistantItem): boolean {
  return item.subject.scope.kind === "global" && isLocalHostId(item.subject.hostId);
}

/**
 * What the inbox lists: the roles shown, the assistants and the work one of
 * them did, the Unread filter and the folded sections over the ordered runs,
 * and the search's matches among them. Says what is shown to main and to the
 * toolbar badge, and a search's outcome to the screen reader once it settles.
 */
export function useCanopyInboxFilters({
  isOpen,
  hostId,
  otherHost,
  everyHost,
  ownHostId,
  hostRows,
  hasHostPicker,
  participants,
  projects,
  api,
  recoveries,
  fleet,
  inbox,
  band,
  query,
  appliedQuery,
  alternatives,
  searching,
  searchKey,
  screenAsk,
  onScreen,
  screenGap,
  screenRetry,
  listHidden,
}: {
  isOpen: boolean;
  /** The other host the panel shows, or null for the window's own. */
  hostId: HostId | null;
  otherHost: boolean;
  everyHost: boolean;
  ownHostId: HostId;
  /** The hosts read together when `hostId` is All hosts. */
  hostRows: readonly HostMenuRow[] | null;
  /** The panel can move to another host: the host picker is shown. */
  hasHostPicker: boolean;
  participants: readonly HostId[];
  projects: Project[];
  api: CanopyApi;
  recoveries: number;
  fleet: FleetSnapshot | null;
  inbox: CanopyInbox;
  /** Who sits in the Needs you band, held with the order. */
  band: ReadonlySet<string>;
  query: string;
  appliedQuery: string;
  alternatives: CanopySearchAlternatives;
  searching: boolean;
  searchKey: string;
  screenAsk: string | null;
  onScreen: ReadonlySet<string> | null;
  /** What the search says of the hosts whose terminals it couldn't search, or null when every one answered. */
  screenGap: string | null;
  /** The Retry the settled search was asked under. */
  screenRetry: number;
  listHidden: () => void;
}) {
  // Workers, Daintree Assistants or both. A role the filter hides keeps its
  // asks: nothing hidden is marked seen, and the Assistants choice counts them.
  const roleFilter = useCanopyStore((s) => s.roleFilter);
  const setRoleFilter = useCanopyStore((s) => s.setRoleFilter);
  const workersShown = roleFilter !== "assistants";
  const assistantsShown = roleFilter !== "workers";
  // Assistants come from this machine's own directory, never from the reader:
  // another host's can't be listed from here yet, and All hosts lists this one's.
  const assistantsReadable = !otherHost || everyHost;
  // The global assistant docked beside the agents (#16214) is this machine's
  // whichever host they run on, so its row is read while it is docked.
  const globalDocked = useCanopyStore((s) => s.globalDocked);
  const directory = useAgentDirectory(isOpen && (assistantsReadable || globalDocked));
  const handbacksSeen = useCanopyStore((s) => s.assistantHandbacksSeen);
  const seeAssistantHandback = useCanopyStore((s) => s.seeAssistantHandback);
  const ownHostName = everyHost
    ? ((hostRows ?? []).find((row) => row.hostId === ownHostId)?.name ?? "This Mac")
    : null;
  const assistantItems = useMemo(() => {
    if (!assistantsReadable) return [];
    const byId = new Map(projects.map((project) => [project.id, project]));
    return buildAssistantItems(directory, {
      projectName: (id) => byId.get(id)?.name ?? null,
      projectEmoji: (id) => byId.get(id)?.emoji || null,
      hostName: ownHostName,
      seen: handbacksSeen,
    });
  }, [assistantsReadable, directory, projects, ownHostName, handbacksSeen]);
  const assistantAsks = assistantItems.filter((item) => item.ask !== null).length;
  // Its rows, whatever the list shows: no filter or host hides the dock. A
  // machine may run two global sessions (#18142); the dock picks its own.
  const globalItems = useMemo(() => {
    if (!assistantsReadable) {
      return buildAssistantItems(directory, {
        projectName: () => null,
        seen: handbacksSeen,
      }).filter(isOwnGlobalAssistant);
    }
    return assistantItems.filter(isOwnGlobalAssistant);
  }, [assistantsReadable, directory, handbacksSeen, assistantItems]);
  const globalItem = globalItems[0] ?? null;
  // "Show its work" (#14166): the workers one assistant made or was handed,
  // from each host's own records of it. Every host shown is read, since an
  // assistant here starts workers on others too.
  const workOf = useCanopyStore((s) => s.workOf);
  const showWorkOf = useCanopyStore((s) => s.showWorkOf);
  const workHosts = useMemo(
    () =>
      everyHost ? (participants.length > 0 ? participants : [ownHostId]) : [hostId ?? ownHostId],
    [everyHost, participants, ownHostId, hostId]
  );
  // Read only while it has something to show: worker rows' links, or the filter.
  const workReadings = useAssistantWork(
    workHosts,
    ownHostId,
    isOpen && (workersShown || workOf !== null)
  );
  const workLinks = useMemo(
    () =>
      workLinksByRun(workReadings, everyHost ? allHostsKey : (_hostId, terminalId) => terminalId),
    [workReadings, everyHost]
  );
  const workPartial = workOf !== null && hostsWithPartialWork(workReadings, workHosts).length > 0;
  const assistantNames = useMemo(
    () =>
      new Map(assistantItems.map((item) => [item.id, `Daintree Assistant · ${item.scopeLabel}`])),
    [assistantItems]
  );
  const workLabelOf = (item: CanopyItem): string | null =>
    workLinkLabel(
      workLinkOf(item, workLinks),
      (subject) => assistantNames.get(canopyAssistantId(subject)) ?? null
    );
  const shownAssistants = useMemo(
    () =>
      !assistantsShown
        ? []
        : workOf !== null
          ? assistantItems.filter((item) => item.id === workOf.assistantId)
          : searching
            ? assistantItems.filter((item) => assistantMatches(item, alternatives))
            : assistantItems,
    [assistantsShown, workOf, searching, assistantItems, alternatives]
  );
  const showWork = (item: CanopyAssistantItem) => {
    if (workOf?.assistantId === item.id) {
      showWorkOf(null);
      useAnnouncerStore.getState().announce("Showing the whole inbox", "polite");
      return;
    }
    const name = `Daintree Assistant · ${item.scopeLabel}`;
    showWorkOf({ assistantId: item.id, name });
    useAnnouncerStore.getState().announce(`Showing the work of ${name}`, "polite");
    // Its workers can be anywhere it reaches: every project, and every host when there are others.
    if (roleFilter === "assistants") setRoleFilter("all");
    if (!everyHost && hasHostPicker) useCanopyStore.getState().setHostId(ALL_HOSTS_ID);
  };
  const inWork = useCallback(
    (item: CanopyItem) =>
      workOf === null || isWorkOf(workLinkOf(item, workLinks), workOf.assistantId),
    [workOf, workLinks]
  );
  const shownInbox = useMemo(() => {
    if (!workersShown) return { inbox: [], archived: [] };
    if (!searching && workOf === null) return inbox;
    const matches = (item: CanopyItem) =>
      inWork(item) &&
      (!searching ||
        onScreen?.has(item.runId) === true ||
        unmatchedAlternatives(item, alternatives) === null);
    return { inbox: inbox.inbox.filter(matches), archived: inbox.archived.filter(matches) };
  }, [inbox, workersShown, searching, onScreen, alternatives, workOf, inWork]);
  const unreadOnly = useCanopyStore((s) => s.unreadOnly);
  const setUnreadOnly = useCanopyStore((s) => s.setUnreadOnly);
  // A run read while the Unread filter is on stays listed until the filter is
  // turned off — or the panel closes, or shows another host: reading the row
  // in front of you must not pull it out from under you, nor shift every row
  // beneath it, but a fresh look starts from what is unread now.
  const [keptUnread, setKeptUnread] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setKeptUnread((kept) => (kept.size === 0 ? kept : new Set()));
  }, [isOpen, hostId]);
  useEffect(() => {
    setKeptUnread((kept) => {
      if (!unreadOnly) return kept.size === 0 ? kept : new Set();
      const added = inbox.inbox.filter((item) => item.unread && !kept.has(item.runId));
      return added.length === 0 ? kept : new Set([...kept, ...added.map((item) => item.runId)]);
    });
  }, [unreadOnly, inbox]);
  // The inbox as listed: every run in it, or with the filter on, the unread.
  const filtered = useMemo(
    () =>
      unreadOnly
        ? shownInbox.inbox.filter((item) => item.unread || keptUnread.has(item.runId))
        : shownInbox.inbox,
    [unreadOnly, shownInbox, keptUnread]
  );
  // The Needs you band leads, each group in rank order, then the rest.
  const { listed, bandSize } = useMemo(() => {
    const members = filtered.filter((item) => band.has(item.runId));
    if (members.length === 0 || members.length === filtered.length) {
      return { listed: filtered, bandSize: members.length };
    }
    return {
      listed: [...members, ...filtered.filter((item) => !band.has(item.runId))],
      bandSize: members.length,
    };
  }, [filtered, band]);
  const archivedExpanded = useCanopyStore((s) => s.archivedExpanded);
  const setArchivedExpanded = useCanopyStore((s) => s.setArchivedExpanded);
  // A search finds archived runs too, shown under their bar without unfolding it for good.
  const archivedShown = archivedExpanded || searching;
  // What the keyboard walks: the list, then the archived runs once they are shown.
  const visible = useMemo(
    () => [...listed, ...(archivedShown ? shownInbox.archived : [])],
    [listed, shownInbox, archivedShown]
  );
  // With both roles shown, an assistant asking for the user sits in the Needs you
  // band, after the workers there; the Assistants section keeps the rest. Under
  // the Assistants filter alone there is no band, and every assistant stays in it.
  const bandAssistants = useMemo(
    () => (workersShown ? shownAssistants.filter((item) => item.ask !== null) : []),
    [workersShown, shownAssistants]
  );
  const listedAssistants = useMemo(
    () => (workersShown ? shownAssistants.filter((item) => item.ask === null) : shownAssistants),
    [workersShown, shownAssistants]
  );
  const assistantsExpanded = useCanopyStore((s) => s.assistantsExpanded);
  const setAssistantsExpanded = useCanopyStore((s) => s.setAssistantsExpanded);
  // A search shows the assistants it matches without unfolding them for good.
  const assistantsOpen = assistantsExpanded || searching;
  // The section's rows as drawn. Shut, it still lists every assistant asking for
  // the user, so folding never hides a question: only the Assistants filter
  // leaves one here, since otherwise it sits in the band.
  const sectionAssistants = useMemo(
    () =>
      assistantsOpen ? listedAssistants : listedAssistants.filter((item) => item.ask !== null),
    [assistantsOpen, listedAssistants]
  );
  // Workers and assistants as one inbox: what needs the user, and the order
  // the keyboard walks.
  const projection = useMemo(
    () =>
      projectCanopyInbox({
        ownHostId,
        workers: inbox.inbox,
        band,
        assistants: assistantItems,
        listedWorkers: listed,
        shownAssistants,
        askingAssistantsInBand: workersShown,
        sectionAssistants,
        shownArchived: archivedShown ? shownInbox.archived : [],
        workerPlace: (item) => placeOf(item, hostId, ownHostId),
      }),
    [
      ownHostId,
      hostId,
      inbox,
      band,
      assistantItems,
      listed,
      shownAssistants,
      workersShown,
      sectionAssistants,
      archivedShown,
      shownInbox,
    ]
  );
  // Moving on, after an archive or ⌘↩ from a reply, lands on a worker: the cursor handlers act on a worker's run.
  // Landed on with nothing chosen, a quiet global session's row keeps the lead
  // while it is still drawn and another quiet global row tops the list (#18462):
  // the directory reordering this machine's sessions never moves the pane. An
  // ask, a search, a role, a work filter or a fresh opening lands afresh.
  const [heldGlobal, setHeldGlobal] = useState<{ id: string; key: string } | null>(null);
  const holdKey = `${roleFilter}|${appliedQuery}|${workOf?.assistantId ?? ""}`;
  const firstAssistant = useMemo(() => {
    const first = projection.navigation[0];
    if (first?.role !== "assistant") return null;
    if (heldGlobal === null || heldGlobal.key !== holdKey || !isOwnGlobalAssistant(first.item)) {
      return first.item;
    }
    // Only an ask the held row doesn't share is news; asks trading places are a reorder.
    const asking = first.item.ask !== null;
    const held = projection.navigation.find(
      (entry) =>
        entry.role === "assistant" &&
        entry.item.id === heldGlobal.id &&
        (entry.item.ask !== null) === asking &&
        isOwnGlobalAssistant(entry.item)
    );
    return held?.role === "assistant" ? held.item : first.item;
  }, [projection, heldGlobal, holdKey]);
  const nextHeld =
    isOpen && firstAssistant !== null && isOwnGlobalAssistant(firstAssistant)
      ? firstAssistant.id
      : null;
  if (
    nextHeld === null
      ? heldGlobal !== null
      : heldGlobal?.id !== nextHeld || heldGlobal.key !== holdKey
  ) {
    setHeldGlobal(nextHeld === null ? null : { id: nextHeld, key: holdKey });
  }
  const workerNavigation = useMemo(() => projection.navigation.filter(isWorkerEntry), [projection]);
  // Main holds a native page back only for an ask the panel shows: told the
  // rows as listed, filters included, whenever they change — and told again
  // when another host's link comes back, having dropped what it was told.
  const shownKey = isOpen ? visible.map((item) => item.runId).join(" ") : null;
  useEffect(() => {
    if (shownKey === null) return;
    safeFireAndForget(
      unlessHostDisconnected(api.setShown(shownKey === "" ? [] : shownKey.split(" ")))
    );
  }, [shownKey, api, recoveries]);
  const listRef = useRef<HTMLDivElement>(null);
  // A search narrows the list, and a terminal's matches landing widen it: neither is a move.
  const filterKey = searching ? `${searchKey}|${[...(onScreen ?? [])].join(" ")}` : "";
  useListReorderMotion(listRef, listed.map((item) => item.runId).join(" "), filterKey);
  // A list unmounted under the pointer never says the pointer left.
  const listShown = listed.length > 0;
  useEffect(() => {
    if (!listShown) listHidden();
  }, [listShown, listHidden]);

  // The search found runs, but only read ones the Unread filter hides: every
  // place that says why the list is empty says that, not "no match".
  const onlyReadMatch = searching && visible.length === 0 && shownInbox.inbox.length > 0;
  // A search's outcome is said once, when it settles: the runs are in, the
  // terminals have answered and the typing has stopped. Never per keystroke,
  // and never again for a match a terminal adds later.
  // A host that couldn't search has still answered: what the rest found is
  // said as far as it goes, with the gap. Losing or regaining a host's
  // terminals is said again for the same query.
  const searchSettled = fleet !== null && (screenAsk === null || onScreen !== null);
  const found =
    visible.length > 0
      ? pluralize(visible.length, "match", "matches")
      : onlyReadMatch
        ? "No unread matches"
        : "No matches";
  // Only workers' terminals are searched: with workers hidden, nothing listed is missing.
  const searchGap = workersShown ? screenGap : null;
  const outcome =
    !searching || !searchSettled
      ? null
      : searchGap === null
        ? found
        : `${found} so far. ${searchGap}`;
  // A Retry answered with the same gap is said again: one that closes the gap says so anyway.
  const announceKey = `${searchKey}|${unreadOnly}|${searchGap === null ? "" : `${searchGap}|${screenRetry}`}`;
  const announcedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!searching) {
      announcedRef.current = null;
      return;
    }
    if (outcome === null || query !== appliedQuery || announcedRef.current === announceKey) return;
    const timer = window.setTimeout(() => {
      announcedRef.current = announceKey;
      useAnnouncerStore.getState().announce(outcome, "polite");
    }, UI_DOHERTY_THRESHOLD);
    return () => window.clearTimeout(timer);
  }, [searching, outcome, announceKey, query, appliedQuery]);

  return {
    roleFilter,
    setRoleFilter,
    workersShown,
    assistantsShown,
    assistantsReadable,
    directory,
    seeAssistantHandback,
    assistantItems,
    assistantAsks,
    globalDocked,
    globalItem,
    globalItems,
    workOf,
    showWorkOf,
    workPartial,
    workLabelOf,
    shownAssistants,
    bandAssistants,
    listedAssistants,
    assistantsExpanded,
    setAssistantsExpanded,
    assistantsOpen,
    sectionAssistants,
    showWork,
    inWork,
    shownInbox,
    unreadOnly,
    setUnreadOnly,
    listed,
    bandSize,
    archivedExpanded,
    setArchivedExpanded,
    archivedShown,
    visible,
    projection,
    workerNavigation,
    firstAssistant,
    listRef,
    onlyReadMatch,
    searchGap,
  };
}
