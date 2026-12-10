import type { DecisionsConnectionProblem } from "./decisions.js";

/**
 * Remote Hosts as Decisions devices (#16021), as the owner's computer last
 * observed each one. Every enrolled Host is its own `desktop-host` device on
 * the relay, holding its own keys; this computer issues its certificate and
 * grant over the Host's authenticated link.
 */

/**
 * Why an enrollment didn't finish, as observed:
 *
 * - `no-keychain`: the Host has no keychain that could seal its keys (a Linux
 *   Host with no keyring, a locked or refused keychain). Nothing was sent to
 *   the relay.
 * - `weak-storage-only`: the Host has no keychain, only the fixed-key storage
 *   (a Linux Host with no keyring, as WSL usually is). Enroll can use it once
 *   the person accepts that for this Host; nothing was sent to the relay.
 * - `host-keys-unreadable`: the Host has a Decisions key file it couldn't read.
 * - `host-refused`: the Host refused the enrollment (`detail` says why).
 * - `relay-unreachable` / `relay-refused`: the relay didn't answer, or refused
 *   this computer's signed request.
 * - `owner-keys`: this computer's own Decisions keys couldn't be opened.
 * - `relay-full`: the relay already holds as many devices as it allows.
 * - `relay-rejected`: the relay or the enrollment itself refused the Host's
 *   request (`detail` says why).
 * - `disconnected`: the Host's link closed before the enrollment finished.
 * - `outcome-unknown`: the link dropped while the Host was saving its
 *   identity, so it may hold it; its next connection says.
 * - `unexpected-answer`: the Host answered in a shape this Daintree doesn't read.
 * - `records-unavailable`: this computer's Decisions store couldn't be read
 *   or written, so nothing was enrolled.
 */
export type DecisionsHostFailureReason =
  | "no-keychain"
  | "weak-storage-only"
  | "host-keys-unreadable"
  | "host-refused"
  | "relay-unreachable"
  | "relay-refused"
  | "owner-keys"
  | "relay-full"
  | "relay-rejected"
  | "disconnected"
  | "outcome-unknown"
  | "unexpected-answer"
  | "records-unavailable";

export interface DecisionsHostFailure {
  reason: DecisionsHostFailureReason;
  /** The Host's or the library's own words, bounded; absent when the reason says it all. */
  detail?: string;
  /** When it failed (epoch ms). */
  at: number;
}

/**
 * One Host's enrollment, as observed:
 *
 * - `unchecked`: connected, but not asked yet (Decisions isn't connected).
 * - `checking` / `enrolling`: being asked, or being enrolled, now.
 * - `enrolled`: the Host holds an identity the relay lists as active.
 * - `not-enrolled`: the Host holds no identity, and automatic enrollment is
 *   off (or was refused for it).
 * - `revoked`: its device was revoked. It is never enrolled automatically
 *   again; Enroll does it.
 * - `stale`: the Host holds an identity from this relay that the relay
 *   doesn't list.
 * - `own-setup`: the Host has its own Decisions setup as an owner, which is
 *   never replaced from here.
 * - `other-setup`: the Host is enrolled with another relay or owner, which
 *   is never replaced from here.
 * - `needs-update`: the Host's Daintree doesn't know enrollment.
 * - `failed`: the last attempt didn't finish (`failure`); it is tried again
 *   on the Host's next connection.
 */
export type DecisionsHostEnrollment =
  | { state: "unchecked" }
  | { state: "checking" }
  | { state: "enrolling" }
  | { state: "enrolled"; deviceId: string }
  | { state: "not-enrolled" }
  | { state: "revoked" }
  | { state: "stale" }
  | { state: "own-setup" }
  | { state: "other-setup" }
  | { state: "needs-update" }
  | { state: "failed"; failure: DecisionsHostFailure };

/**
 * What an enrolled Host keeps of its enrollment, on the Host (#16022): the
 * public half only, beside the sealed keys, so it can tell at startup that it
 * runs Decisions without opening them. Never a secret.
 */
export interface DecisionsHostRecord {
  relayOrigin: string;
  installationId: string;
  /** This Host's device on the relay. */
  deviceId: string;
  /** The owner its certificate chains to: only that owner's Shell turns it off or on. */
  ownerDeviceId: string;
  /** The id its panes' questions carry, minted on this Host. */
  hostId: string;
  /** When the owner's Shell last said Decisions is off there (epoch ms); null while on. */
  ownerOffAt: number | null;
  /** When the relay refused this device as revoked (epoch ms); null until it does. */
  revokedAt: number | null;
  /** When its keys and stored questions were removed after the revocation; null until they are. */
  credentialsRemovedAt: number | null;
  /**
   * The owner's Shell last said its terminal snapshots are on (#16230), so
   * this Host shares its own asking panes'. False until a Shell that knows
   * of them says so.
   */
  ownerTerminalSnapshots: boolean;
}

/**
 * How a Host's own Decisions asks its agents' questions (#17942), as it
 * reports it. Its own: none of this comes from this computer's settings, and
 * a Host settles its questions from the relay itself, so it holds while this
 * computer sleeps.
 */
export interface DecisionsHostQuestionPolicy {
  /**
   * Its agents may ask advisory questions: it signs their deadline, records
   * it in its own store and types the outcome into the asking terminal itself.
   */
  advisoryQuestions: boolean;
  /** How long a question asked there without a deadline waits, in ms; null for never. */
  defaultQuestionExpiryMs: number | null;
}

/**
 * An enrolled Host's own Decisions, as the Host reports it (#16022):
 *
 * - `not-enrolled`: it holds no enrollment from this owner.
 * - `running`: it runs Decisions for its own panes; `connection` is its relay
 *   connection as it observes it, and `questionPolicy` how it asks (#17942),
 *   absent from a Host from before it.
 * - `owner-off`: the owner's Shell said Decisions is off, so it stopped. Its
 *   keys stay, so it carries on where it left off once Decisions is on again.
 * - `revoked`: the relay refused its device as revoked, so it stopped and
 *   removed its keys and stored questions (`credentialsRemoved`), or couldn't yet.
 */
export type DecisionsHostRuntime =
  | { state: "not-enrolled" }
  | {
      state: "running";
      deviceId: string;
      connection:
        | "not-connected"
        | "connecting"
        | "connected"
        | "reconnecting"
        | "replaced"
        | "revoked";
      nextAttemptAt?: number;
      problem?: DecisionsConnectionProblem;
      questionPolicy?: DecisionsHostQuestionPolicy;
    }
  | { state: "owner-off"; deviceId: string; since: number }
  | { state: "revoked"; deviceId: string; since: number; credentialsRemoved: boolean };

/** A Host's last report of its own Decisions, as this computer received it. */
export interface DecisionsHostRuntimeObservation {
  runtime: DecisionsHostRuntime;
  /** When it arrived (epoch ms). */
  at: number;
  /** It came over the link that is up now; false once that link has closed. */
  live: boolean;
}

export interface DecisionsHost {
  /** The Host's id in this computer's host list. */
  hostId: string;
  /** Its name in the host list. */
  name: string;
  /** Its link is up now. Enroll needs it. */
  connected: boolean;
  enrollment: DecisionsHostEnrollment;
  /** Enroll would do something now: connected, and not enrolled or busy. */
  canEnroll: boolean;
  /**
   * The device this computer recorded the Host accepting, while that device
   * isn't seen revoked; absent when there is none. It stays while a check or
   * a failed attempt replaces `enrollment`, so Settings can join the Host to
   * the relay's device for it (#16222).
   */
  recordedDeviceId?: string;
  /** What the Host last reported of its own Decisions; absent until it has. */
  runtime?: DecisionsHostRuntimeObservation;
}

/**
 * The Hosts Settings shows: every connected one, and every one this computer
 * has enrolled or seen revoked. `not-set-up`: no relay identity of an owner here.
 */
export type DecisionsHostsResult = (
  | { result: "listed"; autoEnroll: boolean; hosts: DecisionsHost[] }
  | { result: "not-set-up" }
) & {
  /**
   * The Hosts whose questions this computer's inbox lists now (#18049), by
   * host-list id: each whose last report of its questions was taken,
   * connected or not, and with no question in it or some, whether or not
   * this computer can enroll Hosts now. A read through `listHosts` carries
   * it; an answer to a Settings change may not.
   */
  inboxHostIds?: string[];
};

export interface EnrollDecisionsHostPayload {
  hostId: string;
  /** The person accepted the fixed-key storage for this Host, which has no keychain. */
  allowWeakStorage?: boolean;
}

/** Enroll on one Host: what became of it, or why it couldn't start. */
export type DecisionsHostEnrollResult =
  | { result: "done"; host: DecisionsHost }
  | { result: "not-connected" }
  | { result: "not-set-up" };
