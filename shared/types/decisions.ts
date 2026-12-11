import type { DeliverySubject } from "../utils/decisionsDeliveryReasons.js";

/**
 * Daintree Decisions, as kept in settings (#15998): one global switch on the
 * owner's machine, and the non-secret record of which relay this machine talks
 * to and who it is there. Claim secrets, keys and tokens never live here; the
 * identity itself is sealed by the OS keychain.
 *
 * A field added later gets a default in the sanitiser and an owner in the
 * settings catalog, and needs no migration: a value missing on disk reads as
 * its default.
 */
export interface DecisionsSettings {
  /** Off until the person turns it on. While off, nothing of Decisions loads. */
  enabled: boolean;
  /** The relay's origin, `https://…` (plain `http` only on loopback); null until one is entered. */
  relayOrigin: string | null;
  /** The relay installation this machine belongs to; null until it claims or restores one. */
  installationId: string | null;
  /**
   * This machine's device on that relay, as the owner's desktop. An enrolled
   * Remote Host keeps its own identity in its own keychain store, never here.
   */
  deviceId: string | null;
  /**
   * This machine's Decisions host id. Daintree's own "local" is only unique
   * per machine, so questions name their host by this instead.
   */
  hostId: string | null;
  /**
   * Whether the person chose to let the decision model answer in their place
   * (#18062): set by choosing a confidence under Answer automatically, and
   * cleared by choosing not to. The model arms only with it, and a question
   * with no trusted workflow gate may take a proxy answer (the client
   * library's `proxyAllowlisted`) only while the model is armed. Off unless
   * the person chooses.
   */
  proxyAllowlisted: boolean;
  /**
   * How long a question asked on this computer waits when its agent sets no
   * expiry (#16122), in ms, or null for no expiry: the library's
   * `PolicyRegistry.defaultQuestionExpiryMs`. One of
   * `QUESTION_EXPIRY_CHOICES`; 7 days unless the person picks another.
   */
  defaultQuestionExpiryMs: number | null;
  /**
   * When the person agreed to what Decisions sends and where (epoch ms), the
   * first time they turned it on; null until then. The switch asks first
   * while it is null.
   */
  consentedAt: number | null;
  /**
   * When the relay revoked this computer's identity (epoch ms), as observed:
   * a 4401 close, a refused socket ticket, or the ledger's own revocation of
   * this device. Null until then. Once set, Decisions never connects with
   * that identity again; disconnecting clears it with the relay's ids.
   */
  revokedAt: number | null;
  /**
   * The last time a recovery kit was verified against this computer's keys
   * (#16007), and the identity it was verified for. Setup counts as finished
   * only while it names the relay and ids recorded above; null until then.
   */
  recoveryKit: DecisionsRecoveryKitRecord | null;
  /**
   * Whether this computer, as the owner, enrolls each Remote Host it connects
   * to as a Decisions device when the Host's link comes up (#16021). On
   * unless the person turns it off; with it off, Settings offers Enroll per
   * connected Host instead.
   */
  autoEnrollHosts: boolean;
  /**
   * The latest setup check that ran to the end (#16024), and the identity it
   * checked. Setup is finished only while it passed and names the relay and
   * ids recorded above, with a recovery kit verified too; null until a check
   * finishes.
   */
  setupCheck: DecisionsSetupCheckRecord | null;
  /**
   * Whether the person's answers are kept for the decision model (#16026):
   * each question answered from a phone, with the secrets filter applied, in
   * the model's own history on this computer. Off unless the person turns it
   * on; while off nothing is recorded and no proxy answers anything.
   */
  modelLearning: boolean;
  /**
   * The agent CLI installed here that the decision model runs, which sends
   * its prompt (the question and past decisions like it) to that CLI's own
   * provider. Null until the person chooses one; no proxy answers without it.
   */
  modelAdapter: DecisionsModelAdapter | null;
  /**
   * When the person agreed to what the decision model keeps and sends
   * (#16027), the first time they turned learning on (epoch ms); null until
   * then. It is its own agreement, apart from Decisions' `consentedAt`, and
   * learning reads as off without it.
   */
  modelConsentedAt: number | null;
  /**
   * The agents whose launches get `ask_human` (#16223), by agent id. An agent
   * not listed launches without the `daintree-decisions` server, so each one
   * gets it only once the person switches it on; empty until then.
   */
  askHumanAgents: string[];
  /**
   * Whether the phone may show a pane that asked a question (#16228): its
   * title, the agent state Daintree observed and its last terminal lines,
   * redacted on a best-effort basis, only while that question is open. Off
   * unless the person turns it on, and on only with
   * `terminalSnapshotsConsentedAt`, so a setting saved before the field
   * existed reads as off. Whatever captures or publishes a snapshot reads it
   * from the setting each time, never once.
   */
  terminalSnapshots: boolean;
  /**
   * When the person last agreed to what terminal snapshots send (epoch ms).
   * Each turn on asks again and records the new time; turning off keeps it.
   * Null until they first agree.
   */
  terminalSnapshotsConsentedAt: number | null;
  /**
   * Whether this computer, as the owner, tells the relay while the person is
   * at it (#17240), so the relay briefly holds a new question's first phone
   * push and sends none if it's answered here first. Reported only while
   * desktop notifications are on, so the person is told here instead. On
   * unless the person turns it off, so a setting saved before the field
   * existed reads as on.
   */
  holdPhonePushes: boolean;
  /**
   * Whether this computer, as the owner, asks the relay to tell the person's
   * phone that an agent stopped (#17319): one of its own agents settled as
   * completed or exited while the person was away and outside quiet hours.
   * The push carries nothing about which agent, where or how many. Off unless
   * the person turns it on, so a setting saved before the field existed reads
   * as off. Standalone: it doesn't need desktop notifications on.
   */
  agentStoppedPushes: boolean;
}

/**
 * Turns terminal snapshots on or off (#16228). Turning on needs `consent`:
 * the person agreed to what they send just now.
 */
export interface SetDecisionsTerminalSnapshotsPayload {
  enabled: boolean;
  consent?: boolean;
}

/** Switches one agent's `ask_human` on or off for its launches from now on (#16223). */
export interface SetDecisionsAgentAskHumanPayload {
  agentId: string;
  enabled: boolean;
}

/** The agent CLIs the decision model can run (#16026), each one only when the person chooses it. */
export const DECISIONS_MODEL_ADAPTERS = ["claude", "codex", "gemini"] as const;

export type DecisionsModelAdapter = (typeof DECISIONS_MODEL_ADAPTERS)[number];

/** A verified recovery kit, recorded by the identity it held. Never the kit or its passphrase. */
export interface DecisionsRecoveryKitRecord {
  /** Epoch ms. */
  verifiedAt: number;
  relayOrigin: string;
  installationId: string;
  deviceId: string;
  /**
   * The fingerprint of the stored keys the kit was checked against (#18064),
   * dropped when the key file changes or is removed. Absent on a record from
   * before the field, or one whose keys changed while it was checked.
   */
  keys?: string;
}

/** A finished setup check, recorded by the identity it checked: when, and the step that failed if one did. */
export interface DecisionsSetupCheckRecord {
  /** Epoch ms. */
  checkedAt: number;
  relayOrigin: string;
  installationId: string;
  deviceId: string;
  /** Null when every step passed. */
  failedStep: DecisionsSetupCheckStep | null;
}

/**
 * Decisions as main last observed it (#16008 follows the relay socket):
 *
 * - `off`: the setting is off.
 * - `not-connected`: on, with no relay set up, or one that can't be used
 *   (`problem` says why).
 * - `connecting`: an attempt is under way: a socket ticket, then the socket,
 *   until the relay's first frame.
 * - `connected`: the relay's first frame arrived on an open socket.
 * - `reconnecting`: the last attempt or socket closed; the next attempt is
 *   at `nextAttemptAt`.
 * - `replaced`: the relay closed this socket for a newer one with the same
 *   identity (4409), most likely another Daintree using these keys. Daintree
 *   waits longer before trying again (`nextAttemptAt`), so the two don't take
 *   turns knocking each other off.
 * - `revoked`: the relay revoked this computer; nothing reconnects.
 */
export type DecisionsState =
  | "off"
  | "not-connected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "replaced"
  | "revoked";

/**
 * Why a relay that is set up isn't being connected to, while `not-connected`:
 *
 * - `keys`: this computer's Decisions keys couldn't be read (a locked or
 *   refused keychain, a missing or damaged file), or they belong to another
 *   relay or device than the one recorded.
 * - `storage`: the local Decisions database couldn't be opened or stopped
 *   accepting writes, so nothing received could be kept.
 * - `other-relay`: the local database holds what another relay identity
 *   sent, and its positions in that relay's ledger can't be reused here.
 */
export type DecisionsConnectionProblem = "keys" | "storage" | "other-relay";

export interface DecisionsStatus {
  state: DecisionsState;
  /** While `reconnecting` or `replaced`: when the next attempt starts (epoch ms). */
  nextAttemptAt?: number;
  /** While `not-connected` with a relay set up: why nothing connects. */
  problem?: DecisionsConnectionProblem;
  /** The relay this computer claimed or restored, as an origin; absent until it has one. */
  relayOrigin?: string;
  /** When the person agreed to what Decisions sends; absent until they have. */
  consentedAt?: number;
  /** Terminal snapshots are on (#16228); absent while off. */
  terminalSnapshots?: true;
  /** Holding phone pushes while the person is here is turned off (#17240); absent while on. */
  holdPhonePushes?: false;
  /** Telling the phone when an agent stops is turned on (#17319); absent while off. */
  agentStoppedPushes?: true;
  /**
   * Settings → Notifications has desktop notifications turned off, so no
   * question shows here and no presence is reported to hold a phone push
   * (#18061); absent while on.
   */
  desktopNotifications?: false;
  /**
   * This computer's Decisions key file exists. Read only while on, from the
   * file's presence alone, so it never asks the keychain. With no relay set
   * up, it is the keys of a setup that didn't finish.
   */
  keysStored?: true;
  /**
   * Increases with each change main pushes on `decisions:status-changed`, so
   * a read that lands after a newer push can't roll it back. Absent from an
   * answer main gave without Decisions loaded, which only an off switch does.
   */
  revision?: number;
  /**
   * When a recovery kit was last verified for the relay set up here (#16007).
   * Absent while setup is unfinished: no kit has been verified for this
   * identity, or its key file is known to be gone.
   */
  recoveryKitVerifiedAt?: number;
  /**
   * The verified kit holds every key this computer's key file holds now
   * (#18064). A rotation, revocation or any other change to the stored keys
   * since the verification clears it while `recoveryKitVerifiedAt` stays, so
   * the kit row can say a new one is needed and erasing the keys asks for the
   * stronger confirmation.
   */
  recoveryKitCurrent?: true;
  /**
   * What this computer's key file, and any keys an interrupted deletion set
   * aside, hold now, as an opaque version; absent when neither exists or they
   * weren't read (#18064). An erasure names the version its confirmation
   * showed, and main erases nothing once it differs.
   */
  keysVersion?: string;
  /**
   * The latest setup check that ran to the end for the relay set up here
   * (#16024). Absent until one has, or while its key file is known to be gone.
   */
  setupCheck?: { checkedAt: number; failedStep: DecisionsSetupCheckStep | null };
  /**
   * The guided relay deploy started from Settings this session (#16199), as
   * the CLI reported it over its host channel. Never the claim secret: only
   * whether main holds one.
   */
  relayDeploy?: DecisionsRelayDeploy;
  /**
   * The guided relay removals started in this run (#16202), newest last, as
   * main saw their terminals end. Absent until one starts; kept in memory only.
   */
  relayRemovals?: DecisionsRelayRemoval[];
}

/**
 * Where a guided deploy is: `waiting` for its CLI to connect, `running` once
 * it has the prefilled answers, then the CLI's own outcome. `interrupted` is
 * a channel that ended with no outcome: the CLI never started, its handshake
 * failed, or it stopped before it said how the deploy went.
 */
export type DecisionsRelayDeployState =
  | "waiting"
  | "running"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";

/** What the guided deploy's CLI reported about the relay's claim. */
export type DecisionsRelayDeployClaimState = "claimed" | "unclaimed" | "unknown";

export interface DecisionsRelayDeploy {
  id: string;
  state: DecisionsRelayDeployState;
  /** The Worker URL, once the CLI reported one, whatever the outcome. */
  url?: string;
  claimState?: DecisionsRelayDeployClaimState;
  /** Main holds the relay's claim secret, in memory, for this session. */
  holdsClaimSecret?: true;
  /** For `failed` or `interrupted`: what went wrong, with no secret in it. */
  error?: string;
  /**
   * Daintree's own claim of the relay with the secret the deploy handed over
   * (#16200), started by main when the deploy completes, or again from
   * Settings after one that didn't save. Distinct from `claimState`, which is
   * what the CLI saw before it.
   */
  claim?: DecisionsRelayDeployClaim;
}

/**
 * Why a claim of a deployed relay didn't save: what the claim observed, or a
 * message of main's own when it couldn't make the claim at all.
 */
export type DecisionsRelayDeployClaimFailure =
  | Exclude<DecisionsConnectResult, { result: "saved" }>
  | { result: "error"; message: string };

export type DecisionsRelayDeployClaim =
  | { state: "claiming" }
  | { state: "claimed"; origin: string }
  | { state: "failed"; failure: DecisionsRelayDeployClaimFailure };

/**
 * A guided deploy main is listening for (#16199): the pane runs the CLI with
 * `--host-channel <hostChannel>`. The path is not a secret.
 */
export interface PreparedDecisionsRelayDeploy {
  id: string;
  hostChannel: string;
}

/** Claiming the guided deploy's relay with the claim secret main holds for it. */
export interface ClaimDeployedDecisionsRelayPayload {
  deployId: string;
  acceptWeakStorage?: boolean;
}

/**
 * What became of this computer's record of a relay once its guided removal
 * ended. Only an exit with status 0 changes anything.
 */
export type DecisionsRelayRemovalLocal =
  /** The removal didn't exit with status 0, so the record, keys and history stay. */
  | "kept"
  /** It exited with status 0 and the record is being forgotten. */
  | "pending"
  /** It exited with status 0, but the relay wasn't the one recorded here: nothing to forget. */
  | "none"
  /** The record and keys are gone; the decision history stays. */
  | "forgotten"
  /** The record, keys and decision history are gone. */
  | "deleted"
  /** Deleting the decision history didn't finish; Data says what's left. */
  | "incomplete"
  /** Another relay identity was recorded meanwhile, so nothing was changed. */
  | "changed"
  /** Decisions was off by then, so nothing was changed. */
  | "off"
  /** Forgetting the relay failed, so the record stays. */
  | "failed";

/**
 * One guided relay removal (#16202): the `decisions remove` command running in
 * a terminal, and what its terminal's end showed. Its status is the CLI's own
 * only when the terminal ended by itself; anything Daintree ended (a close, a
 * restart, a lost pty-host, quitting) says nothing about Cloudflare.
 */
export interface DecisionsRelayRemoval {
  terminalId: string;
  /** The relay's origin, as the removal was started for it. */
  origin: string;
  /** It was the relay recorded on this computer when the removal started. */
  recorded: boolean;
  /** The person also asked for this computer's decision history to go, after a removal that exits 0. */
  deleteLocalHistory: boolean;
  outcome:
    | { state: "running" }
    /** The terminal ended by itself, with the command's exit status. */
    | { state: "exited"; exitCode: number; local: DecisionsRelayRemovalLocal }
    /** Daintree ended the terminal, or lost it, before the command said how it went. */
    | { state: "interrupted" };
}

/**
 * Starting a guided relay removal (#16202). Main watches `terminalId`, which
 * the pane is then opened under, and forgets `origin` only if it is still the
 * relay recorded here when the removal exits 0.
 */
export interface StartDecisionsRelayRemovalPayload {
  terminalId: string;
  origin: string;
  deleteLocalHistory: boolean;
}

/** How strictly a question needs a person: only a person, or a proxy answer may do. */
export type DecisionsRequirement = "human-required" | "proxy-ok" | "proxy-first";

/**
 * A trusted workflow gate as Daintree registers it (#16013), for Settings to
 * show. Daintree defines every gate; nothing an agent sends can add, change
 * or loosen one, and Settings only reads them.
 */
export interface DecisionsWorkflowGate {
  /** The id a question names in `workflow_gate_id`. */
  id: string;
  /** The least strict a question under it can be; an agent can only ask for stricter. */
  requirement: DecisionsRequirement;
  /** The only answers it accepts. Empty when the gate leaves the options to the agent. */
  choices: { id: string; label: string }[];
  /** Whether an answer may carry free text. */
  allowsText: boolean;
  /**
   * Whether an answer binds to the question's attached images: the question
   * must carry them, and `get_decision` reports whether the person's answer
   * came from a phone that showed exactly those.
   */
  bindsAttachments: boolean;
}

/** The rules questions are asked under on this computer, as main applies them. */
export interface DecisionsPolicy {
  gates: DecisionsWorkflowGate[];
  /**
   * How long a question with no origin gate waits when its agent sets no
   * expiry, in ms, or null for no expiry: the saved setting, as the library's
   * registry applies it.
   */
  defaultQuestionExpiryMs: number | null;
  /**
   * The latest expiry such a question's agent can ask for, in ms after asking,
   * as the library's `questionExpiryPolicy` computes it for that default; null
   * for no policy limit.
   */
  maxQuestionExpiryMs: number | null;
  /** The agents whose launches get `ask_human` (#16223), as saved; none until the person switches one on. */
  askHumanAgents: string[];
  /**
   * Increases with each change main saves, so a read that lands after a
   * newer change can't roll it back.
   */
  revision: number;
}

/**
 * Turning Decisions on or off from Settings. `consent` is the person agreeing,
 * in the consent dialog, to what leaves the machine; turning it on is refused
 * without it until they have agreed once.
 */
export interface SetDecisionsEnabledPayload {
  enabled: boolean;
  consent?: boolean;
}

export type DecisionsStatusEvent = { type: "status-changed"; status: DecisionsStatus };

/** A protocol range and relay release, as one side of the compatibility check reports them. */
export interface DecisionsRelayVersions {
  protocolMin: number;
  protocolMax: number;
  workerVersion: string;
}

/**
 * The relay's versions beside Daintree's own: the protocol range it speaks and
 * the relay release its Decisions libraries came with. `diverges` is whether
 * any of the three differ, compatible or not. Daintree updates a relay only
 * when asked, through Update relay's terminal, where the CLI asks too (#16201).
 */
export interface DecisionsRelayCompatibility {
  relay: DecisionsRelayVersions;
  daintree: DecisionsRelayVersions;
  diverges: boolean;
}

/** Which of the relay's two unsigned reads an observation came from. */
export type DecisionsRelayEndpoint = "health" | "info";

/** Why a request to the relay got no answer. Never the request's own error text. */
export type DecisionsRelayUnreachableReason =
  | "timeout"
  | "dns"
  | "refused"
  | "certificate"
  | "network";

/**
 * What main observed checking a relay URL, through its unsigned `/health`
 * then `/api/v1/info` (#16005). Only the normalised origin is ever echoed
 * back, never what was typed, so a token pasted into a URL goes no further.
 *
 * - `invalid-url`: not an `https://` address, or one carrying a user name or
 *   password; nothing was sent.
 * - `unreachable`: no HTTP answer at all.
 * - `http-error`: a server error or rate limit (`status`), as a failing relay would answer.
 * - `not-a-relay`: an answer, but not a Decisions relay's: a redirect elsewhere,
 *   another error status (a 404, say), or a body that isn't the relay's.
 * - `incompatible`: a Decisions relay whose protocol range doesn't overlap Daintree's.
 * - `claim-not-configured`: unclaimed, with no claim secret set on the relay, so it can't be claimed yet.
 * - `unclaimed`: ready to be claimed with its claim secret.
 * - `claimed`: an owner has already claimed it.
 */
export type DecisionsRelayCheck =
  | { result: "invalid-url"; reason: "unparsable" | "not-https" | "credentials" }
  | {
      result: "unreachable";
      origin: string;
      endpoint: DecisionsRelayEndpoint;
      reason: DecisionsRelayUnreachableReason;
    }
  | { result: "http-error"; origin: string; endpoint: DecisionsRelayEndpoint; status: number }
  | {
      result: "not-a-relay";
      origin: string;
      endpoint: DecisionsRelayEndpoint;
      answered: "redirect" | "status" | "body";
      /** The status when it `answered` one. */
      status: number | null;
    }
  | {
      result: "incompatible" | "claim-not-configured" | "unclaimed" | "claimed";
      origin: string;
      compatibility: DecisionsRelayCompatibility;
      /**
       * Its `/info` doesn't list `agent-stopped-push-v1`, so it won't tell a
       * phone an agent stopped (#18061); absent when it does.
       */
      advertisesAgentStoppedPushes?: false;
    };

/**
 * Claiming a fresh relay (#16006). The secret goes to the relay once, from
 * main, and is kept nowhere. `acceptWeakStorage` is the person accepting
 * Linux's fixed-key storage after Daintree said it was all there was.
 */
export interface ClaimDecisionsRelayPayload {
  url: string;
  claimSecret: string;
  acceptWeakStorage?: boolean;
}

/**
 * Restoring an identity from a recovery kit (#16006): the kit file's text
 * and its passphrase, neither kept after the attempt.
 */
export interface RestoreDecisionsIdentityPayload {
  url: string;
  kit: string;
  passphrase: string;
  acceptWeakStorage?: boolean;
}

/** Why the relay refused a claim outright. */
export type DecisionsClaimRefusal =
  | "wrong-secret"
  | "already-claimed"
  | "not-configured"
  | "rate-limited"
  | "rejected";

/** Why a recovery kit wasn't restored. Nothing was saved for any of them. */
export type DecisionsKitRefusal =
  /** Not a Decisions recovery kit, or one whose keys don't work. */
  | "not-a-kit"
  /** The passphrase didn't open it, or the file is damaged. */
  | "wrong-passphrase"
  /** A kit for a different relay than the one checked. */
  | "another-relay"
  /** An enrolled Host's identity, not the owner's. */
  | "not-owner"
  /** Saved from a setup the relay never confirmed. */
  | "unfinished"
  /** The relay doesn't accept this identity: not its owner, or revoked. */
  | "not-recognised";

/** The key store's refusals that stop a setup, as `DecisionsKeyStoreError` names them. */
export type DecisionsKeyStorageFailure =
  | "locked"
  | "unavailable"
  | "timeout"
  | "weak-storage-unconfirmed"
  | "unreadable"
  | "unsupported-format";

/**
 * What a claim or a restore observed (#16006). Only `saved` changed the
 * setting. Otherwise nothing new is left on this computer, except where
 * `kept` says the keys of an unfinished claim stay, because the relay may
 * have accepted it and only those keys could finish it.
 *
 * - `saved`: the identity is sealed and the relay origin and ids are recorded.
 * - `relay`: the relay's unsigned check stopped it first (unreachable, not a
 *   relay, incompatible, or claimed when claiming / unclaimed when restoring).
 * - `refused`: the relay refused the claim.
 * - `unreachable`: no answer from the relay (`server-error`: it answered with
 *   a failure), so it is unknown whether a claim arrived.
 * - `kit-refused`: the recovery kit wasn't restored.
 * - `conflict`: this computer already holds keys for another relay or
 *   identity (`unfinished` when they are an unfinished claim's), or a relay
 *   is already set up; they have to be removed first.
 * - `key-storage`: the keys couldn't be read or sealed.
 */
export type DecisionsConnectResult =
  | { result: "saved"; status: DecisionsStatus }
  | { result: "relay"; check: DecisionsRelayCheck }
  | { result: "refused"; origin: string; reason: DecisionsClaimRefusal; kept: boolean }
  | {
      result: "unreachable";
      origin: string;
      reason: DecisionsRelayUnreachableReason | "server-error";
      kept: boolean;
    }
  | { result: "kit-refused"; origin: string; reason: DecisionsKitRefusal }
  | { result: "conflict"; origin: string | null; unfinished: boolean }
  | {
      result: "key-storage";
      kind: DecisionsKeyStorageFailure;
      reason: string;
      /** The claim's staged keys saved before this failed, and stay, since the relay may have taken it. */
      kept?: true;
    };

/**
 * Exporting this computer's decision history (#16025). The archive is
 * encrypted with the passphrase, which goes no further than the encryption.
 */
export interface ExportDecisionsDataPayload {
  passphrase: string;
}

/** The shortest export passphrase the library's archive encryption accepts. */
export const DECISIONS_EXPORT_PASSPHRASE_MIN_LENGTH = 12;

/**
 * What an export observed (#16025). Only `saved` wrote a file.
 *
 * - `saved`: the encrypted archive is at `path`, holding the questions and
 *   audit events counted.
 * - `cancelled`: no file was chosen, or Decisions stopped before one was written.
 * - `no-identity`: this computer holds no complete Decisions identity, so the
 *   stored history, sealed under its keys, can't be opened.
 * - `key-storage`: the keys couldn't be read.
 * - `store-unavailable`: the stored history isn't open (it couldn't be opened
 *   when Decisions started).
 */
export type DecisionsExportResult =
  | { result: "saved"; path: string; questions: number; auditEvents: number }
  | { result: "cancelled" }
  | { result: "no-identity" }
  | { result: "key-storage"; kind: DecisionsKeyStorageFailure; reason: string }
  | { result: "store-unavailable" };

/**
 * Deleting the relay's stored questions, answers and attachments (#16025).
 * `origin` is the relay the person confirmed, so a relay set up since then is
 * never the one deleted from.
 */
export interface DeleteDecisionsRelayDataPayload {
  origin: string;
}

/** Why the relay refused a deletion. Nothing was deleted for any of them. */
export type DecisionsRelayDeleteRefusal =
  /** It doesn't accept this computer as its owner. */
  "not-recognised" | "rate-limited" | "rejected";

/**
 * What deleting the relay's data observed (#16025). This computer's history,
 * keys and settings are untouched by every one of them.
 *
 * - `deleted`: the relay answered that its questions, answers and attachments are deleted.
 * - `not-sent`: the request never reached the relay; nothing there changed.
 * - `unconfirmed`: the request may have reached the relay, but no answer
 *   confirmed it (`server-error`: it answered with a failure;
 *   `unexpected-answer`: a success that wasn't the relay's). The relay may
 *   have deleted some or all of it.
 * - `refused`: the relay refused the request.
 * - `changed`: the relay set up here is no longer the one confirmed (`origin`
 *   is the one set up now, null for none); nothing was sent.
 * - `no-identity`: this computer holds no owner identity for the relay, so it can't sign the request.
 * - `key-storage`: the keys couldn't be read.
 */
export type DecisionsRelayDeleteResult =
  | { result: "deleted"; origin: string }
  | { result: "not-sent"; origin: string; reason: DecisionsRelayUnreachableReason }
  | {
      result: "unconfirmed";
      origin: string;
      reason: DecisionsRelayUnreachableReason | "server-error" | "unexpected-answer";
    }
  | { result: "refused"; origin: string; reason: DecisionsRelayDeleteRefusal; status: number }
  | { result: "changed"; origin: string | null }
  | { result: "no-identity"; origin: string }
  | { result: "key-storage"; kind: DecisionsKeyStorageFailure; reason: string };

/**
 * What deleting this computer's Decisions data observed (#16025): its stored
 * history, the decision model's history (#16026), its keys and its record of
 * the relay. Nothing is sent to the relay.
 *
 * - `deleted`: all of it is gone; `status` is Decisions as it is now.
 * - `failed`: nothing was deleted (`disk-pressure`: writes are refused while
 *   disk space is critical; `storage`: the database refused; `keys`: the key
 *   file couldn't be moved; `model`: a decision model file couldn't be moved).
 * - `incomplete`: a step didn't finish. With `erased`, the stored rows are
 *   deleted but the keys, the decision model's files or the relay record are
 *   still to go; with it false, nothing was deleted, but what was set aside
 *   couldn't be put back where it was; null when the history couldn't be read
 *   to tell which. Deleting again finishes or undoes it, and so does the next
 *   start when files were set aside. Decisions holds no store until then.
 */
/**
 * How the person confirmed erasing this computer's keys (#18064). `oneClick`:
 * Settings showed no keys here, or a current recovery kit holding them, so a
 * click was enough. Main then erases nothing while the key file holds keys no
 * current kit covers, read once pending key writes have settled, since a
 * rotation from another window can land between the confirm and the erase.
 */
export interface DecisionsKeyErasurePayload {
  oneClick: boolean;
  /**
   * The relay the confirmation named, null for none. Main erases nothing once
   * another is recorded, as when a second window disconnected and set one up
   * while this one's dialog was open.
   */
  relayOrigin: string | null;
  /** The `keysVersion` the confirmation showed, null for none. */
  keys: string | null;
}

/**
 * `keys-changed` (#18064): the confirm was one click, but the key file holds
 * keys no current recovery kit covers, so nothing was deleted.
 */
export type DecisionsLocalDeleteResult =
  | { result: "deleted"; status: DecisionsStatus }
  | { result: "failed"; reason: "disk-pressure" | "storage" | "keys" | "model" | "keys-changed" }
  | { result: "incomplete"; erased: boolean | null; status: DecisionsStatus };

/**
 * What removing this computer's settled questions observed (#18033): the
 * answered, declined, withdrawn, expired and never-sent questions it asked
 * whose deliveries are finished, with their answers and follow-ups. Open
 * questions, stopped deliveries, anything still to be sent or typed, the
 * keys, the relay record, enrolled Hosts and the decision model stay, and
 * nothing is sent anywhere.
 *
 * - `removed`: `count` questions were removed; 0 when none was ready.
 * - `failed`: nothing was removed (`disk-pressure`: writes are refused while
 *   disk space is critical; `storage`: the database refused;
 *   `store-unavailable`: the stored history couldn't be opened when
 *   Decisions started).
 */
export type DecisionsHistoryRemoveResult =
  | { result: "removed"; count: number }
  | { result: "failed"; reason: "disk-pressure" | "storage" | "store-unavailable" };

/**
 * Saving a recovery kit for this computer's identity (#16007). The
 * passphrase locks the file, and is kept nowhere after it does.
 */
export interface ExportDecisionsRecoveryKitPayload {
  passphrase: string;
}

/** Checking a saved kit file: its text and passphrase, neither kept after the check. */
export interface VerifyDecisionsRecoveryKitPayload {
  kit: string;
  passphrase: string;
}

/**
 * Why there was no identity to save a kit of, or check one against.
 * `not-set-up`: no relay is recorded. `keys-missing`: none are sealed here.
 * `keys-mismatch`: the sealed keys aren't a working, confirmed owner identity
 * for the recorded relay.
 */
export type DecisionsKitIdentityProblem = "not-set-up" | "keys-missing" | "keys-mismatch";

/** Why a kit didn't verify. Nothing was recorded for any of them. */
export type DecisionsKitCheckRefusal =
  /** Not a Decisions recovery kit, or one whose keys don't work. */
  | "not-a-kit"
  /** The passphrase didn't open it, or the file is damaged. */
  | "wrong-passphrase"
  /** A kit, but of another identity than the one set up here. */
  | "another-identity"
  /** This identity's kit, without every key this computer holds now. */
  | "missing-epochs";

type DecisionsKitStorageFailure = Extract<DecisionsConnectResult, { result: "key-storage" }>;

/**
 * What saving a recovery kit observed. Saving alone never finishes setup:
 * the saved file has to be verified.
 */
export type DecisionsKitExportResult =
  | { result: "saved"; fileName: string }
  | { result: "cancelled" }
  | { result: "no-identity"; reason: DecisionsKitIdentityProblem }
  | DecisionsKitStorageFailure;

/** What checking a kit file observed. Only `verified` changed the setting. */
export type DecisionsKitVerifyResult =
  | { result: "verified"; status: DecisionsStatus }
  | { result: "kit-refused"; reason: DecisionsKitCheckRefusal }
  | { result: "no-identity"; reason: DecisionsKitIdentityProblem }
  | DecisionsKitStorageFailure;

/**
 * How far an answer has got on its way into the terminal, as the client
 * library records it per question. Mirrors its `LocalDeliveryStatus`.
 */
export type DecisionDeliveryStatus =
  | "not-sent"
  | "relay-queued"
  | "desktop-received"
  | "pending-host"
  | "needs-attention"
  | "delivery-uncertain"
  | "terminal-delivered";

/** A question the pane asked that has not been answered, cancelled or expired. */
export interface PaneDecisionQuestion {
  questionId: string;
  /** The `N` of the `q-N` the agent was told. */
  alias: number;
  /** `queued` until the relay has the question, then `open`. */
  status: "queued" | "open";
  /** When the pane asked, ISO 8601 as recorded. */
  askedAt: string;
  /** ISO 8601 as recorded; null when the question never expires. */
  expiresAt: string | null;
  /** Advisory while its round only offers advice; absent from a Host from before it (#18054). */
  replyMode?: "advisory" | "blocking";
  /**
   * A withdrawal (`withdrawing`) or the person's decline (`declining`)
   * started on the machine that owns the pane and not yet confirmed by the
   * relay (#18052), whichever view it was started from; absent otherwise,
   * and from a Host from before it.
   */
  closing?: "withdrawing" | "declining";
}

/**
 * An answered question whose agent asked the person for a reply they haven't
 * given yet (#18052): back in Needs you, and answered on the thread.
 */
export interface PaneDecisionReplyRequest {
  questionId: string;
  alias: number;
  /** When the agent asked for the reply, ISO 8601 as recorded. */
  requestedAt: string;
}

/**
 * A follow-up from the person, received for the pane and not yet typed into
 * it (#18052), on a question with no answer of its own still to type.
 */
export interface PaneDecisionFollowUp {
  questionId: string;
  alias: number;
}

/** Something received for the pane that has not been typed into it yet. */
export interface PaneDecisionWaiting {
  questionId: string;
  alias: number;
  /**
   * An answer (or correction), or only the notice that the question expired
   * unanswered, or (#17943) that its deadline passed before it ever reached
   * the relay, so no phone showed it.
   */
  kind: "answer" | "expired" | "never-published";
  deliveryStatus: Exclude<DecisionDeliveryStatus, "needs-attention" | "delivery-uncertain">;
}

/** A question whose delivery stopped and needs a person to decide what happens next. */
export interface PaneDecisionAttention {
  questionId: string;
  alias: number;
  /** `delivery-uncertain`: the answer may or may not have been typed. */
  deliveryStatus: "needs-attention" | "delivery-uncertain";
  /** The library's code for why (`pane_gone`, `inject_ambiguous`, …); `unspecified` when none was recorded. */
  reason: string;
  /**
   * What of the question needs a person, as the list of answers needing
   * attention and its notification name it (#18054); absent from a Host from
   * before it, which reads as the answer.
   */
  subject?: DeliverySubject;
}

/**
 * One pane's Decisions state as main last observed it, pushed on
 * `terminal:decision-state` to the pane's project views and read on mount
 * with `decisions:get-pane-state`. It names questions by id and alias only:
 * no question, option or answer text ever rides it. Empty lists mean
 * nothing is outstanding for the pane.
 */
export interface PaneDecisionState {
  terminalId: string;
  openQuestions: PaneDecisionQuestion[];
  waitingAnswers: PaneDecisionWaiting[];
  needsAttention: PaneDecisionAttention[];
  /**
   * Its answered questions waiting on the person's reply (#18052). Omitted
   * when there are none, and by a Host from before it: a list of its own,
   * so an older view never offers to dismiss an answered question.
   */
  replyRequests?: PaneDecisionReplyRequest[];
  /** The person's follow-ups waiting to be typed in, one per question (#18052); omitted as `replyRequests` is. */
  waitingFollowUps?: PaneDecisionFollowUp[];
  /**
   * Increases with every change, so a late snapshot never overwrites a newer
   * push. Never behind the sender's wall clock in ms, so a restarted Host's
   * pushes outrank its previous run's.
   */
  revision: number;
}

/** Why a signed request to the relay didn't go through. Nothing changed on the relay for any of them. */
export type DecisionsRelayRequestFailure =
  /** No relay is set up on this computer, or its keys aren't an owner's. */
  | { result: "not-set-up" }
  /** No answer from the relay (`server-error`: it answered with a failure). */
  | {
      result: "unreachable";
      origin: string;
      reason: DecisionsRelayUnreachableReason | "server-error";
    }
  /**
   * The relay refused this computer's request: it no longer accepts this
   * device (`not-recognised`), or it is limiting requests (`rate-limited`).
   */
  | { result: "refused"; origin: string; reason: "not-recognised" | "rate-limited" }
  | { result: "key-storage"; kind: DecisionsKeyStorageFailure; reason: string };

/** A role on the relay, as the device's owner-signed certificate states it. */
export type DecisionsDeviceRole = "owner-desktop" | "desktop-host" | "phone" | "tablet";

/**
 * A device paired with this computer's relay identity, as the relay listed it
 * and its owner-signed certificate verified (#16009). Revoked devices and this
 * computer itself aren't listed.
 */
export interface DecisionsDevice {
  deviceId: string;
  /** The name the device gave itself when it paired, as its certificate signs it. */
  label: string;
  role: DecisionsDeviceRole;
  /** When the relay registered it, ISO 8601. */
  pairedAt: string;
  /** The relay's last authenticated request from it, ISO 8601; null if none since pairing. */
  lastSeenAt: string | null;
  /**
   * The relay holds an enabled push subscription for it. It turns a
   * subscription off when the push service refuses it for good.
   */
  pushEnabled: boolean;
}

export type DecisionsDevicesResult =
  | { result: "listed"; devices: DecisionsDevice[] }
  | DecisionsRelayRequestFailure;

/** A one-time invitation for a phone to pair (#16009). Its secret is in `url`'s fragment. */
export interface DecisionsPairingInvitation {
  pairingId: string;
  /** `https://<relay>/pair#<payload>`: what the QR code holds, and the link shown as text. */
  url: string;
  /** Epoch ms. The relay refuses the invitation after this. */
  expiresAt: number;
}

/**
 * Making an invitation. `full`: the relay holds as many devices as it allows.
 * `busy`: it has too many invitations open; one frees within five minutes.
 */
export type DecisionsPairingStartResult =
  | { result: "started"; invitation: DecisionsPairingInvitation }
  | { result: "full" }
  | { result: "busy" }
  | DecisionsRelayRequestFailure;

/**
 * An invitation as main last read it from the relay.
 *
 * - `waiting`: no phone has answered it yet.
 * - `responded`: a phone answered. `code` is computed here from the keys the
 *   phone sent, never taken from the relay, so the person compares what this
 *   computer would approve with what the phone shows.
 * - `paired`: the phone that answered is now a device on the relay; read
 *   when an approval's answer was lost on the way back.
 * - `expired`: it lapsed with no approval.
 * - `unknown`: this computer didn't make it, or forgot it (Decisions turned
 *   off, the relay was disconnected).
 */
export type DecisionsPairingState =
  | { state: "waiting"; expiresAt: number }
  | {
      state: "responded";
      expiresAt: number;
      /** Six digits, ungrouped. */
      code: string;
      /** The name the phone gave itself. */
      label: string;
      role: "phone" | "tablet";
    }
  | { state: "paired"; label: string }
  | { state: "expired" }
  | { state: "unknown" }
  | DecisionsRelayRequestFailure;

/** Approving the phone that answered an invitation, once the person saw `code` on both screens. */
export interface ApproveDecisionsPairingPayload {
  pairingId: string;
  /** The code the person was shown and compared. Main approves only the keys it was computed from. */
  code: string;
}

/**
 * - `paired`: the relay registered the phone, with a certificate and this
 *   epoch's key sealed to it.
 * - `expired`: the invitation lapsed first.
 * - `changed`: what the relay holds isn't what was shown (another answer, or
 *   already settled), or the relay's own code disagreed with the phone's keys.
 *   Nothing was approved.
 * - `full`: the relay holds as many devices as it allows.
 */
export type DecisionsPairingApproveResult =
  | { result: "paired"; label: string }
  | { result: "expired" }
  | { result: "changed" }
  | { result: "full" }
  | DecisionsRelayRequestFailure;

/** Declining: the relay rejects the invitation, so the phone can't use it. */
export type DecisionsPairingDeclineResult = { result: "declined" } | DecisionsRelayRequestFailure;

/**
 * A revocation or key rotation that didn't finish (#16010). Unlike
 * `DecisionsRelayRequestFailure`, the first two may have changed the relay.
 *
 * - `unconfirmed`: the request went out and no answer came back. The new key
 *   is kept, and sent again until the relay holds it: when Daintree next
 *   connects, or with the next revocation or rotation.
 * - `unsaved`: the relay took it, but the new key couldn't be saved as
 *   current on this computer (`reason`). It is saved when Daintree next
 *   connects.
 * - `conflict`: the relay kept refusing because its devices or its key
 *   changed while this ran. Nothing changed.
 * - `unverified`: a device the relay lists has a certificate that doesn't
 *   verify against this computer's key, so no key was sealed to it and
 *   nothing was sent.
 */
export type DecisionsKeyRotationProblem =
  | { result: "unconfirmed"; origin: string }
  | { result: "unsaved"; reason: string }
  | { result: "conflict" }
  | { result: "unverified" };

/**
 * Revoking a paired device: the relay stops accepting it and holds a new
 * key, sealed to every device that remains, for what is sent from now on.
 * `not-found`: the relay lists no such active device (revoked already, or
 * never paired with this computer).
 */
export type DecisionsRevokeDeviceResult =
  | { result: "revoked"; keyEpoch: number }
  | { result: "not-found" }
  | DecisionsKeyRotationProblem
  | DecisionsRelayRequestFailure;

/** Rotating the key without revoking anyone. */
export type DecisionsRotateKeysResult =
  | { result: "rotated"; keyEpoch: number }
  | DecisionsKeyRotationProblem
  | DecisionsRelayRequestFailure;

/**
 * The setup check's steps (#16024), in the order it runs them: the relay's
 * unsigned reads, this computer's ownership of it, a socket on a fresh
 * ticket, the relay's push configuration, then one test question to the
 * paired phones, whose image makes the encrypted attachment round trip and
 * whose answer is typed into a diagnostic terminal that runs no agent.
 */
export const DECISIONS_SETUP_CHECK_STEPS = [
  "relay",
  "claim",
  "socket",
  "push",
  "attachment",
  "question",
] as const;

export type DecisionsSetupCheckStep = (typeof DECISIONS_SETUP_CHECK_STEPS)[number];

/** A step that couldn't be finished for a reason Daintree didn't foresee. Its error is never shown. */
export interface DecisionsSetupUnexpected {
  result: "unexpected";
}

/**
 * The claim: `recognised` when the relay lists this computer as its owner,
 * unrevoked, under the keys sealed here; `not-recognised` when it answered
 * with another owner or other keys. `not-connected`: the relay is set up, but
 * the connection stopped for `problem` (#16605), so nothing could be signed.
 */
export type DecisionsSetupClaimObservation =
  | { result: "recognised" }
  | { result: "not-recognised" }
  | { result: "not-connected"; problem: DecisionsConnectionProblem }
  | DecisionsRelayRequestFailure
  | DecisionsSetupUnexpected;

/**
 * A fresh attempt's socket: `connected` when the relay's first frame came on
 * a socket opened with a new ticket. `no-hello`: the attempt closed, or heard
 * nothing in time. `replaced`: the relay closed it for another connection
 * with this identity, or one did a moment ago and Daintree is waiting it out.
 */
export type DecisionsSetupSocketObservation =
  | { result: "connected" }
  | { result: "no-hello" }
  | { result: "replaced" }
  | { result: "revoked" }
  | { result: "not-connected"; problem?: DecisionsConnectionProblem }
  | DecisionsSetupUnexpected;

/**
 * The relay's push configuration and the paired phones' subscriptions.
 * `configured`: it has a push key and holds an enabled subscription for at
 * least one paired phone (`pushEnabled` of `phones`). `no-push-key`: it gave
 * none. `no-phone`: no phone is paired. `push-off`: no paired phone has
 * notifications on.
 */
export type DecisionsSetupPushObservation =
  | { result: "configured"; phones: number; pushEnabled: number }
  | { result: "no-push-key" }
  | { result: "no-phone" }
  | { result: "push-off"; phones: number }
  | DecisionsRelayRequestFailure
  | DecisionsSetupUnexpected;

/**
 * The test question's image, encrypted here, uploaded with the question,
 * downloaded again and decrypted. `matched`: the bytes came back the same.
 * `not-asked`: the test question couldn't be asked on this computer.
 * `not-published`: the relay hadn't taken the question in time;
 * `publish-failed`: it refused it. `mismatch`: what came back didn't decrypt
 * to the same image.
 */
export type DecisionsSetupAttachmentObservation =
  | { result: "matched"; bytes: number }
  | { result: "not-asked" }
  | { result: "not-published" }
  | { result: "publish-failed" }
  | { result: "mismatch" }
  | DecisionsRelayRequestFailure
  | DecisionsSetupUnexpected;

/**
 * The test question's answer. `typed`: a person answered on a phone and the
 * answer was typed into the diagnostic terminal, `text` being what was typed.
 * `not-answered`: no answer came in time. `expired` and `cancelled`: the
 * question ended without one. `not-typed`: it was answered, but delivery
 * didn't type it.
 */
export type DecisionsSetupQuestionObservation =
  | { result: "typed"; text: string }
  | { result: "not-answered" }
  | { result: "expired" }
  | { result: "cancelled" }
  | { result: "not-typed" }
  | DecisionsSetupUnexpected;

export interface DecisionsSetupCheckObservations {
  relay: DecisionsRelayCheck | DecisionsSetupUnexpected;
  claim: DecisionsSetupClaimObservation;
  socket: DecisionsSetupSocketObservation;
  push: DecisionsSetupPushObservation;
  attachment: DecisionsSetupAttachmentObservation;
  question: DecisionsSetupQuestionObservation;
}

/**
 * One step as the run last saw it: not reached yet, running, passed or
 * failed with what it observed, or `skipped` because an earlier step failed
 * or the run was cancelled.
 */
export type DecisionsSetupStepState<O> =
  | { state: "waiting" }
  | { state: "running" }
  | { state: "skipped" }
  | { state: "passed"; observation: O }
  | { state: "failed"; observation: O };

export type DecisionsSetupCheckSteps = {
  [S in DecisionsSetupCheckStep]: DecisionsSetupStepState<DecisionsSetupCheckObservations[S]>;
};

/**
 * The terminal a setup check's answer is typed into. It runs no agent and no
 * process at all, so nothing typed into it can run; `screen` is everything
 * typed so far.
 */
export interface DecisionsSetupDiagnosticTerminal {
  title: string;
  screen: string;
}

/**
 * One setup check, as main last saw it (#16024). `cancelled`: it was called
 * off (Cancel, Settings closed, Decisions turned off, a disconnect or quit),
 * and recorded nothing.
 */
export interface DecisionsSetupCheckRun {
  runId: string;
  /** Rises with every change, across runs, so a late read never replaces a newer push. */
  revision: number;
  state: "running" | "passed" | "failed" | "cancelled";
  /** Epoch ms. */
  startedAt: number;
  finishedAt?: number;
  steps: DecisionsSetupCheckSteps;
  /** The diagnostic terminal while the run has it open; null once it has closed. */
  diagnostic: DecisionsSetupDiagnosticTerminal | null;
}

/**
 * Starting a setup check: the run this started, the one already running
 * (`running`, which the asker didn't start), or why none can run.
 */
export type DecisionsSetupCheckStartResult =
  | { result: "started"; run: DecisionsSetupCheckRun }
  | { result: "running"; run: DecisionsSetupCheckRun }
  | { result: "not-set-up" }
  | { result: "revoked" };

/** Calling off the setup check with this run id, and no other. */
export interface CancelDecisionsSetupCheckPayload {
  runId: string;
}
