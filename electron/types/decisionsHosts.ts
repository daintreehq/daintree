/**
 * How Decisions on the owner's computer reaches its Remote Hosts to enroll
 * them (#16021), without either side importing the other: the Remote Hosts
 * client publishes a port through `serviceRefs.ts`, and Decisions, loaded
 * only once it is on, reads it. Types and one bound, so importing this costs
 * nothing.
 */

import type {
  DecisionsHostAttentionAnswer,
  DecisionsHostAttentionRequest,
} from "../../shared/types/decisionsAttention.js";
import type { DecisionsHostRuntimeObservation } from "../../shared/types/decisionsHosts.js";
import type {
  DecisionQuestionCancelResult,
  DecisionQuestionContentResult,
  DecisionQuestionImagePartResult,
  DecisionQuestionLastRead,
  DecisionQuestionListItem,
  DecisionQuestionPaneResult,
  DecisionQuestionReference,
  DecisionQuestionSummariesResult,
} from "../../shared/types/decisionsQuestion.js";

/** The most a Host's or the library's own words may run to, wherever they are shown. */
export const MAX_HOST_DETAIL_LENGTH = 300;

/** Words bounded to {@link MAX_HOST_DETAIL_LENGTH}; undefined when there are none. */
export function boundedDetail(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  return trimmed.length > MAX_HOST_DETAIL_LENGTH
    ? `${trimmed.slice(0, MAX_HOST_DETAIL_LENGTH - 1)}…`
    : trimmed;
}

/** What a Host holds as its Decisions identity, public parts only. */
export type HostIdentityReport =
  | { kind: "none" }
  | {
      kind: "host";
      relayOrigin: string;
      installationId: string;
      deviceId: string;
      /** The owner the Host's certificate chains to. */
      ownerDeviceId: string;
      signingPub: string;
      exchangePub: string;
    }
  /** An owner's identity of its own, a staged setup included. */
  | { kind: "owner" }
  /** A key file the Host couldn't open (`detail` says why). */
  | { kind: "unreadable"; detail?: string };

/**
 * Why a Host refused a step:
 *
 * - `own-setup`: it holds an owner identity of its own.
 * - `enrolled`: it holds a Host identity other than the one named to replace.
 * - `no-keychain`: its keychain can't seal keys now (`detail` says why).
 * - `weak-storage-only`: it has no keychain, only the fixed-key storage, which
 *   the request didn't say the owner accepted for it.
 * - `unreadable`: its key file couldn't be read.
 * - `stale-attempt`: the attempt isn't one it holds for this link.
 * - `rejected`: the enrollment didn't verify against its request.
 * - `unsaved`: it verified, but the identity couldn't be saved.
 */
export type HostEnrollRefusalReason =
  | "own-setup"
  | "enrolled"
  | "no-keychain"
  | "weak-storage-only"
  | "unreadable"
  | "stale-attempt"
  | "rejected"
  | "unsaved";

export interface HostEnrollRefusal {
  step: "refused";
  reason: HostEnrollRefusalReason;
  detail?: string;
}

export type HostRequestResult =
  /** The Host's self-signed request: its device id, label and public keys, nothing private. */
  { step: "requested"; request: string } | HostEnrollRefusal;

export type HostAcceptResult = { step: "accepted"; deviceId: string } | HostEnrollRefusal;

/**
 * A CALL that didn't come back with an answer this Daintree reads:
 *
 * - `needs-update`: the Host doesn't know the method.
 * - `disconnected`: the link closed before the CALL went out.
 * - `outcome-unknown`: it went out and the link closed or timed out first,
 *   so the Host may have acted on it.
 * - `unexpected-answer`: an answer in a shape this side doesn't read.
 * - `failed`: the Host's handler failed (`detail`).
 */
export type HostCallFailure =
  | "needs-update"
  | "disconnected"
  | "outcome-unknown"
  | "unexpected-answer"
  | "failed";

export type HostCallOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; failure: HostCallFailure; detail?: string };

/** One Host link session. A new connection is a new link, never this one again. */
export interface DecisionsHostLink {
  readonly isOpen: boolean;
  onClose(listener: () => void): () => void;
  /** Keeps the Host's connection from idling out until released. */
  hold(): () => void;
  status(): Promise<HostCallOutcome<HostIdentityReport>>;
  request(input: {
    attempt: string;
    label: string;
    replace?: string;
    allowWeakStorage?: boolean;
  }): Promise<HostCallOutcome<HostRequestResult>>;
  accept(input: { attempt: string; response: string }): Promise<HostCallOutcome<HostAcceptResult>>;
}

/**
 * What the owner's Shell tells a Host of its Decisions (#16022), on each
 * connection and each change of the switch: whether it is on, and which
 * owner says so. A Host hears only the owner its enrollment chains to.
 */
export interface OwnerStateAnnouncement {
  installationId: string;
  ownerDeviceId: string;
  enabled: boolean;
  /**
   * Whether the owner's terminal snapshots are on (#16230), so the Host
   * shares its own asking panes'. A Shell from before them says nothing of
   * them, which a Host reads as off.
   */
  terminalSnapshots: boolean;
}

/** A Host identity this machine holds, public parts only (#16022). */
export interface HeldHost {
  relayOrigin: string;
  installationId: string;
  deviceId: string;
  ownerDeviceId: string;
}

export interface DecisionsHostEntry {
  hostId: string;
  name: string;
}

/** The Remote Hosts client's side of Host enrollment, as Decisions sees it. */
export interface DecisionsHostsPort {
  /** Every Host in this computer's host list. */
  hosts(): DecisionsHostEntry[];
  /** The Host's current link, or null while it has none. Never dials. */
  linkFor(hostId: string): DecisionsHostLink | null;
  /** Every new link as it comes up, before any view calls through it. */
  onLinkOpened(listener: (hostId: string, link: DecisionsHostLink) => void): () => void;
  /** The host list, a Host's connection, or what a Host reported of its Decisions changed. */
  onHostsChanged(listener: () => void): () => void;
  /** What the Host last reported of its own Decisions (#16022); null before it has. */
  runtimeOf(hostId: string): DecisionsHostRuntimeObservation | null;
  /** Tells every connected Host now whether Decisions is on here, as the setting says. */
  announceOwnerState(): void;
  /**
   * Every Host's questions as it last reported them to this computer's owner
   * (#17230), connected or not. A Host whose questions name an id another
   * Host's also name is left out, so neither can stand in for the other.
   */
  hostQuestions(): DecisionsHostQuestions[];
  /** A Host's questions, its connection or its name changed. */
  onHostQuestionsChanged(listener: () => void): () => void;
  /**
   * Reads one of a Host's questions on the Host whose questions name
   * `questionHostId`; null when no Host's do.
   */
  readHostQuestion<R extends DecisionsHostQuestionRead>(
    questionHostId: string,
    read: R
  ): Promise<HostCallOutcome<DecisionsHostQuestionAnswer<R>>> | null;
  /** Withdraws one of a Host's questions on that Host; null when no Host's questions name it. */
  cancelHostQuestion(
    reference: DecisionQuestionReference
  ): Promise<HostCallOutcome<DecisionQuestionCancelResult>> | null;
  /**
   * Reads or acts on one of a Host's stopped deliveries on that Host
   * (#18031); null when no Host's questions list the reference. A Host from
   * before it answers `needs-update`, and isn't asked again on that link.
   */
  hostAttention(
    request: DecisionsHostAttentionRequest
  ): Promise<HostCallOutcome<DecisionsHostAttentionAnswer>> | null;
  /**
   * What this computer last read of one of a Host's questions over its link
   * (#17946), for the owner to dismiss it by while the Host is away: only
   * while the Host whose questions name `reference.hostId` is still reported
   * to the owner this computer speaks as now, from the same Host device, and
   * its last report lists the question as waiting for the person. Null otherwise.
   */
  lastHostRead(reference: DecisionQuestionReference): DecisionQuestionLastRead | null;
  /**
   * Each connected Host's agents seen reaching `completed` or `exited`, and
   * each of those stops taken back: the agent took up work again, its run was
   * put aside, or the link it came on ended (#17933). Only links already up
   * report, and a stop is passed on only as it happens, never late.
   */
  onAgentStopChanges(listener: (hostId: string, change: HostAgentStopChange) => void): () => void;
}

/** One of a Host's agents' stops: `stopped` false takes back the one before it. */
export interface HostAgentStopChange {
  terminalId: string;
  stopped: boolean;
}

/** One Host's questions, as this computer last heard them (#17230). */
export interface DecisionsHostQuestions {
  /** The Host by the id and name this computer's host list gives it. */
  hostId: string;
  name: string;
  /** This computer has a link to the Host now, the one it last heard the list over. */
  connected: boolean;
  /** The id the Host's questions name it by: each one's `reference.hostId`. */
  questionHostId: string;
  questions: Omit<DecisionQuestionListItem, "remoteHost" | "inbox">[];
  /**
   * What each of its questions in Needs you asks now (#17895), by question
   * id; absent from a Host from before it, whose list says only which wait
   * for a reply.
   */
  asks?: ReadonlyMap<string, string | null>;
}

/** One of a Host's questions read on the Host by its reference (#17230). */
export type DecisionsHostQuestionRead =
  | { read: "content"; reference: DecisionQuestionReference }
  | {
      read: "image";
      reference: DecisionQuestionReference;
      attachmentId: string;
      offset: number;
    }
  | { read: "summaries"; references: DecisionQuestionReference[] }
  /** The pane that asked it, as it shows now (#18037). */
  | { read: "pane"; reference: DecisionQuestionReference };

export type DecisionsHostQuestionAnswer<R extends DecisionsHostQuestionRead> = R extends {
  read: "content";
}
  ? DecisionQuestionContentResult
  : R extends { read: "image" }
    ? DecisionQuestionImagePartResult
    : R extends { read: "pane" }
      ? DecisionQuestionPaneResult
      : DecisionQuestionSummariesResult;
