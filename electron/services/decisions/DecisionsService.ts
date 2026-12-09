import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DecisionLearner, PolicyRegistry, QuestionRow } from "@daintreehq/decisions-client";
import type {
  DecisionsHistoryRemoveResult,
  DecisionsSettings,
  DecisionsStatus,
  DecisionsStatusEvent,
  PaneDecisionState,
} from "../../../shared/types/decisions.js";
import type {
  AnswerDecisionQuestionPayload,
  CancelDecisionQuestionPayload,
  DeclineDecisionQuestionPayload,
  DecisionAnswerResultRead,
  DecisionDeclineResultRead,
  DecisionFollowUpResultRead,
  DecisionQuestionAnswerResult,
  DecisionQuestionCancelResult,
  DecisionQuestionDeclineResult,
  DecisionQuestionFollowUpResult,
  DecisionQuestionListItem,
  DecisionQuestionReference,
  SendDecisionFollowUpPayload,
} from "../../../shared/types/decisionsQuestion.js";
import type {
  DecisionsInvolvementRead,
  DecisionsInvolvementSaveResult,
  SetDecisionsInvolvementPayload,
} from "../../../shared/types/decisionsInvolvement.js";
import type { AnswerDelivery, AnswerDeliveryDeps } from "./answerDelivery.js";
import { createWorktreeAttachmentResolver } from "./attachmentResolver.js";
import { DecisionsAttachments } from "./attachmentSpool.js";
import {
  HANDLED_ANSWERS_META_KEY,
  readHandledAnswers,
  withoutHandled,
  type HandledAnswers,
  type MetaStore,
} from "./attentionList.js";
import type { DaintreeLocalStore, DecisionsStoreUnavailableReason } from "./daintreeLocalStore.js";
import {
  DecisionModelRuntime,
  decisionModelFiles,
  deleteDecisionModelFiles,
  type DecisionModelFiles,
  type DecisionModelRuntimeOptions,
} from "./decisionModel.js";
import { decisionsLibraries, type DecisionsLibraries } from "./libraries.js";
import { openDecisionsLocalStore, openDecisionsRows } from "./openLocalStore.js";
import { DecisionsPhoneImages, erasePhoneImages, phoneImageRootsFile } from "./phoneImages.js";
import { KeyRotations } from "./keyRotation.js";
import { decisionsKeyFilePath, SealedKeyStore } from "./keyStore.js";
import {
  eraseLocalDecisionsData,
  finishInterruptedErase,
  type DecisionsRows,
  type LocalEraseDeps,
  type LocalEraseOutcome,
} from "./localData.js";
import type { DecisionsQuestions } from "./mcpRoute.js";
import {
  PaneDecisionStates,
  closingsFor,
  type AnswerAttentionPublisher,
  type PaneDecisionStatePublisher,
  type PendingClosings,
  type QueuedClosing,
} from "./paneDecisionState.js";
import type { PaneSnapshotSources } from "./paneSnapshots.js";
import { QuestionRowsFeed } from "./questionFeed.js";
import {
  asksAboutAsker,
  projectDecisionQuestions,
  questionAsks,
  type QuestionListMemo,
} from "./questionList.js";
import { AskerPresence, type AskerPresenceSources } from "./askerPresence.js";
import type { AdvisoryHost } from "./questionRound.js";
import type { DecisionsHostQuestionPolicy } from "../../../shared/types/decisionsHosts.js";
import {
  QUESTION_MARKS_META_KEY,
  readQuestionMarks,
  unclearedQuestionsByTerminal,
  type QuestionMarks,
} from "./questionMarks.js";
import {
  asksByDeadline,
  deadlineMs,
  nextAskDeadline,
} from "../../../shared/utils/decisionDeadline.js";

import type { QuestionNotifications } from "./questionNotifications.js";
import type { DesktopPresenceOptions } from "./desktopPresence.js";
import type { AgentStoppedPushesOptions } from "./agentStoppedPushes.js";
import {
  RelayConnection,
  type QuestionSource,
  type RelayBinding,
  type RelayConnectionOptions,
} from "./relayConnection.js";
import { DAINTREE_DELIVERS_ADVISORY_OUTCOMES } from "./relayFeatures.js";
import type { SetupDiagnostics } from "./setupDiagnostic.js";
import { createTrustedPolicy } from "./workflowGates.js";
import {
  BUSY_RECOVERY,
  DISK_FULL_RECOVERY,
  isDiskSpaceFault,
  StorageRecovery,
} from "./storageRecovery.js";
import { getWritesSuppressed } from "../diskPressureState.js";
import { logInfo, logWarn } from "../../utils/logger.js";

/** How long a count of questions bound by deadlines goes before reading the clock again. */
const DEADLINE_RECHECK_MS = 60_000;

export type DecisionsStatusListener = (event: DecisionsStatusEvent) => void;

/**
 * Whose lifetime runs: this computer as the owner, under its switch, or as a
 * Remote Host its owner enrolled (#16022), serving its own panes with the
 * `desktop-host` identity it was given. One at a time: they share the key
 * file and the store.
 */
export type DecisionsRole = "owner" | "host";

/** A Remote Host lifetime's own questions (#17230), named by the host id they carry. */
export interface HostServedQuestions {
  hostId: string;
  questions: readonly DecisionQuestionListItem[];
  /** What each of them in Needs you asks now (#17895), by question id, for an owner that reads it. */
  asks: ReadonlyMap<string, string | null>;
}

/**
 * What an owner's list carries beside its questions (#17895): what each in
 * Needs you asks now, by question id, and the person's marks, as one read of
 * the store found them.
 */
export interface QuestionInboxFacts {
  asks: ReadonlyMap<string, string | null>;
  marks: QuestionMarks;
  /**
   * The withdrawals and declines this computer has queued for the relay
   * (#18052), by question id, its own questions' and its Hosts': a decline of
   * a Host's question is signed here, so only this computer knows of it.
   */
  closings?: PendingClosings;
}

/** What the service runs a relay connection with; tests hand in their own. */
export interface DecisionsRelayConnection {
  start(): void;
  /** Resolves, if it returns a promise, once the connection writes nothing more to the store. */
  stop(): void | Promise<void>;
  /** Starts a fresh attempt now; false when none can start. */
  refresh?(): boolean;
  /** The connection's answer delivery, while it runs; what the needs-attention list acts through. */
  getDelivery?(): AnswerDelivery | null;
  /** The decision model's proxy changed (#16026): an attempt asking the old one gives way. */
  modelChanged?(): void;
  /** The store's question rows after a write commits: the terminal snapshots follow them (#16230). */
  observeQuestions?(rows: readonly QuestionRow[]): void;
  /** The terminal snapshots switch may have turned (#16230). */
  snapshotsChanged?(): void;
  /** Whether presence may be reported may have changed (#17240). */
  presenceChanged?(): void;
  /** Whether agent-stopped pushes may be asked for may have changed (#17319). */
  agentStoppedPushesChanged?(): void;
}

/**
 * What reporting the person's presence needs from main (#17240): whether it
 * may be reported now. Only an owner's lifetime reports it.
 */
export type DecisionsPresenceDeps = Omit<DesktopPresenceOptions, "report">;

/**
 * What telling the phone that an agent stopped needs from main (#17319): the
 * switch, presence, quiet hours, runs put aside and this computer's agent
 * transitions. Only an owner's lifetime asks for one.
 */
export type DecisionsAgentStoppedDeps = Omit<AgentStoppedPushesOptions, "send">;

/** What delivery needs from main, apart from this machine's host id, which the service reads from its settings. */
export type DecisionsDeliveryDeps = Omit<AnswerDeliveryDeps, "hostId">;

/**
 * What terminal snapshots need from main (#16230), apart from the host id:
 * whether they may run for a lifetime of `role`, the owner's switch or what a
 * Host's owner last said.
 */
export type DecisionsSnapshotDeps = Omit<PaneSnapshotSources, "hostId" | "allowed"> & {
  allowed(role: DecisionsRole): boolean;
};

export type DecisionsConnectionFactory = (
  options: RelayConnectionOptions
) => DecisionsRelayConnection;

/** The service's own part of the status; the entry adds what the setting says. */
type ServiceStatus = Pick<DecisionsStatus, "state" | "nextAttemptAt" | "problem">;

/** The relay a lifetime's settings name, complete; null while one isn't set up. */
export function relayBindingOf(settings: DecisionsSettings | null): RelayBinding | null {
  if (!settings?.relayOrigin || !settings.installationId || !settings.deviceId) return null;
  return {
    relayOrigin: settings.relayOrigin,
    installationId: settings.installationId,
    deviceId: settings.deviceId,
  };
}

/** What removing settled history did, and which of this machine's questions it removed. */
export interface RemovedHistory {
  result: DecisionsHistoryRemoveResult;
  hostId: string | null;
  questionIds: readonly string[];
}

/** The meta the feed reads beside the rows: a commit writing one feeds what is held again. */
const FEED_META_KEYS = [HANDLED_ANSWERS_META_KEY, QUESTION_MARKS_META_KEY] as const;

/** Why the store refused a removal: its own refusal while disk space is critical, else the database's. */
function removalRefusal(error: unknown): "disk-pressure" | "storage" | null {
  const refusal = error as { name?: unknown; reason?: unknown } | null;
  if (refusal?.name !== "DecisionsStoreUnavailableError") return null;
  return refusal.reason === "disk-pressure" ? "disk-pressure" : "storage";
}

function bindingKey(relay: RelayBinding): string {
  return `${relay.relayOrigin}\n${relay.installationId}\n${relay.deviceId}`;
}

function sameServiceStatus(a: ServiceStatus, b: ServiceStatus): boolean {
  return a.state === b.state && a.nextAttemptAt === b.nextAttemptAt && a.problem === b.problem;
}

/** Opens the store for an enabled lifetime; null when `isCancelled` turned true before it opened. */
export type DecisionsStoreOpener = (
  isCancelled: () => boolean
) => Promise<DaintreeLocalStore | null>;

export interface DecisionsServiceOptions {
  openStore?: DecisionsStoreOpener;
  /**
   * Whether this Daintree delivers advisory outcomes, given to every
   * lifetime's connection, the owner's and a Remote Host's (#17942), as
   * `advisoryDeadlines`: `DAINTREE_DELIVERS_ADVISORY_OUTCOMES` unless a test
   * says otherwise.
   */
  advisoryOutcomes?: boolean;
  /** Where the sealed keys live: `userData/decisions/keys.bin` unless a test says otherwise. */
  keyFilePath?: () => string;
  /**
   * Where asked attachments' ciphertext waits to upload, given where the keys
   * live: `spool` beside the key file unless a test says otherwise.
   */
  attachmentSpoolDir?: (keyFilePath: string) => string;
  /** Sends one pane's state to its project's views (`terminal:decision-state`). */
  publishPaneState?: PaneDecisionStatePublisher;
  /** Tells the fleet which panes have answers needing a person (`runAnswerAttentionSource`). */
  publishAnswerAttention?: AnswerAttentionPublisher;
  /**
   * Every question this computer asked, after each write (#17229), with
   * `listing` true; an empty list with `listing` false once the lifetime ends
   * or its store closes. Only an owner's lifetime lists any.
   */
  publishQuestions?: (
    questions: readonly DecisionQuestionListItem[],
    listing: boolean,
    inbox?: QuestionInboxFacts
  ) => void;
  /**
   * A Remote Host lifetime's own questions, after each write (#17230), named
   * by its host id, for its owner's Shell to list; null once the lifetime
   * ends or its store closes.
   */
  publishHostQuestions?: (list: HostServedQuestions | null) => void;
  /**
   * Starts raising a desktop notification for each question asked (#17232),
   * reading and keeping what it has raised in `store`, once an owner's store
   * has been read; stopped before that store is let go of.
   */
  notifyQuestions?: (store: MetaStore) => QuestionNotifications;
  /**
   * Where an owner's lifetime observes the run that asked each of its open
   * questions (#18029), for its list; none observed without it.
   */
  askerPresence?: Omit<AskerPresenceSources, "resumeEnded">;
  /**
   * The relay revoked the identity this lifetime connected with. The entry
   * records it, in the setting or the Host's record, so no later lifetime
   * connects with it either.
   */
  onRelayRevoked?: (relay: RelayBinding, role: DecisionsRole) => void;
  /**
   * The relay's devices changed, as the running connection observed it: a
   * device event in the ledger, or a pending key rotation finished (#16010).
   */
  onDevicesChanged?: () => void;
  /** Makes the relay connection for a lifetime with a relay set up. */
  connect?: DecisionsConnectionFactory;
  /** The stored rows, for deleting them: the app database's unless a test says otherwise. */
  openRows?: () => Promise<DecisionsRows>;
  /**
   * Saves the setting without the relay's origin and ids, returning what was
   * saved; throws when it can't. A deletion of local data (#16025) calls it.
   */
  forgetIdentity?: () => DecisionsSettings;
  /**
   * Serves agents' questions over a connection that can take them
   * (`/mcp/decisions`, #16011), once `previousClosed` (the routes closed
   * before it letting go of the listener) has settled. Without it, no route
   * is served.
   */
  openQuestions?: (source: QuestionSource, previousClosed: Promise<void>) => DecisionsQuestions;
  /** Types received answers into the panes that asked (#16017); without it answers stay stored. */
  delivery?: DecisionsDeliveryDeps;
  /** Publishes the asking panes' snapshots while they're on (#16230); without it none are. */
  snapshots?: DecisionsSnapshotDeps;
  /** Tells the relay while the person is at this computer, for an owner (#17240); without it nothing does. */
  presence?: DecisionsPresenceDeps;
  /** Tells the phone when an agent here stops while the person is away, for an owner (#17319); without it nothing does. */
  agentStopped?: DecisionsAgentStoppedDeps;
  /** The setup check's diagnostic terminals (#16024), whose own image their questions attach. */
  diagnostics?: SetupDiagnostics;
  /** The decision model's history and CLIs (#16026): the library's unless a test says otherwise. */
  model?: Pick<DecisionModelRuntimeOptions, "openHistory" | "createAdapter">;
  /** Something Settings shows of the decision model changed (#16027), or the model came or went. */
  onModelChanged?: () => void;
  /**
   * What `getQuestionPolicy` answers changed without a status change: a
   * connection settled whether it types advisory outcomes (#17942).
   */
  onQuestionPolicyChanged?: () => void;
  /** Deletes the model's files with none running; the model package's files unless a test says otherwise. */
  deleteModelFiles?: (files: DecisionModelFiles) => Promise<void>;
  /**
   * Reads free space now (#16605): true when there is room to write again,
   * false while space is critical, null when it couldn't be read. A store
   * that ran out of room is replaced after it says so.
   */
  checkDiskSpace?: () => Promise<boolean | null>;
  /**
   * The store is about to be replaced after a disk-space fault (#16605) or a
   * busy database (#16840). Anything holding the old store or its connection
   * (a running setup check) lets go now; it runs inside the service's queue,
   * so it must not wait on it.
   */
  onStoreReplacing?: () => void;
}

/**
 * Decisions in main: one per process, made only once the setting is on. An
 * enabled lifetime runs from `start` to `stop`; the children that fill it in
 * (the store, keys, the relay socket) acquire their resources in `start` and
 * release them in `stop`, so turning Decisions off leaves nothing running.
 *
 * Transitions run one at a time, in the order asked, and a failed one doesn't
 * block the next. `dispose` is final: it wins over any start still queued.
 */
export class DecisionsService {
  readonly libraries: DecisionsLibraries = decisionsLibraries;

  private status: ServiceStatus = { state: "off" };
  private settings: DecisionsSettings | null = null;
  private role: DecisionsRole = "owner";
  private store: DaintreeLocalStore | null = null;
  private disposed = false;
  private readonly openStore: DecisionsStoreOpener;
  private readonly advisoryOutcomes: boolean;
  private transitions: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<DecisionsStatusListener>();
  private readonly keyFilePath: () => string;
  private keyStore: SealedKeyStore | null = null;
  private rotations: KeyRotations | null = null;
  /** Local data is being deleted (#16025): no key store or rotation is made until it finishes. */
  private erasing = false;
  private readonly panes: PaneDecisionStates;
  private readonly publishQuestions: (
    questions: readonly DecisionQuestionListItem[],
    listing: boolean,
    inbox?: QuestionInboxFacts
  ) => void;
  private readonly publishHostQuestions: (list: HostServedQuestions | null) => void;
  private readonly notifyQuestions: ((store: MetaStore) => QuestionNotifications) | null;
  private readonly askerSources: Omit<AskerPresenceSources, "resumeEnded"> | null;
  /** The run that asked each open question, observed while the owner's store is read. */
  private askers: AskerPresence | null = null;
  private readonly connect: DecisionsConnectionFactory;
  private readonly onRelayRevoked: (relay: RelayBinding, role: DecisionsRole) => void;
  private readonly onDevicesChanged: () => void;
  private readonly delivery: DecisionsDeliveryDeps | null;
  private readonly snapshots: DecisionsSnapshotDeps | null;
  private readonly presence: DecisionsPresenceDeps | null;
  private readonly agentStopped: DecisionsAgentStoppedDeps | null;
  private connection: DecisionsRelayConnection | null = null;
  private connectionKey: string | null = null;
  /**
   * The trusted policy for this enabled lifetime. One registry serves every
   * bridge the lifetime runs, attempt after attempt, so a change to the proxy
   * allowlist or the expiry reaches the running bridge without a reconnect.
   */
  private policy: PolicyRegistry | null = null;
  private readonly openQuestions: NonNullable<DecisionsServiceOptions["openQuestions"]> | null;
  /** The route agents ask through, while the connection can take questions. */
  private questions: DecisionsQuestions | null = null;
  /** What the running connection takes questions through, once it can; null otherwise. */
  private questionSource: QuestionSource | null = null;
  private readonly diagnostics: SetupDiagnostics | null;
  /** Routes closed and not yet let go of the listener; a stop waits for them. */
  private questionsClosing: Promise<void> = Promise.resolve();
  /**
   * A connection is loading its identity, or is about to be made once the one
   * before it settles: the route opens, or it stops, soon.
   */
  private questionsPending = false;
  /** Launches waiting on that, woken at every change to look again. */
  private readonly questionsWaiters = new Set<() => void>();
  /** Feeds the panes' state from the lifetime's store, for as long as it is open. */
  private feed: QuestionRowsFeed | null = null;
  /** Counts the fleet's open questions again when the next one's deadline passes. */
  private questionDeadline: ReturnType<typeof setTimeout> | null = null;
  /** The list items projected from the feed's rows, which it keeps while they don't change. */
  private readonly listMemo: QuestionListMemo = new WeakMap();
  /**
   * The questions a person's answer, decline or follow-up is on its way to
   * the outbox for, by how many: removing history leaves them be (#18033).
   */
  private readonly personWork = new Map<string, number>();
  /** Counts the removals of settled history that took anything, so an export read before one is never written. */
  private historyRemovals = 0;
  /** The desktop notifications for the store being fed, while it is an owner's. */
  private notifications: QuestionNotifications | null = null;
  private offCommit: (() => void) | null = null;
  private offFault: (() => void) | null = null;
  /** When the attached store stopped writing; null while it writes. */
  private faultedAt: number | null = null;
  /** Replaces a store the database ran out of room for (#16605). */
  private readonly diskRecovery: StorageRecovery;
  /** Replaces a store the database was busy for (#16840), on a budget of its own. */
  private readonly busyRecovery: StorageRecovery;
  private readonly onStoreReplacing: () => void;
  /** Connections stopped but still settling: the store closes only after them. */
  private readonly stopping = new Set<Promise<void>>();
  /**
   * No connection may start: a suspension until the next settings change or
   * resume, a stop until the next start. Set synchronously, so a reconcile
   * deferred behind a settling connection can't start one meanwhile.
   */
  private paused = false;
  /** The store didn't open for this lifetime; the next start tries it again. */
  private storeFailed = false;
  /** The open store's attachment spool and ask gate (#16014); null while it is closed. */
  private attachments: DecisionsAttachments | null = null;
  private readonly attachmentSpoolDir: (keyFilePath: string) => string;
  /** Where the open store's delivery puts a person's phone images (#16233); null while it is closed. */
  private phoneImages: DecisionsPhoneImages | null = null;
  private offQuestionDeleted: (() => void) | null = null;
  /**
   * The identity a connection saw revoked. Held until the settings name
   * another relay or none, so a start that carries settings read before the
   * revocation was recorded can't connect with it again.
   */
  private revokedKey: string | null = null;
  private readonly openRows: () => Promise<DecisionsRows>;
  private readonly forgetIdentity: () => DecisionsSettings;
  /** The owner lifetime's decision model (#16026), while its store is open; a Host's never has one. */
  private model: DecisionModelRuntime | null = null;
  private readonly modelOptions: DecisionsServiceOptions["model"];
  private readonly onModelChanged: () => void;
  private readonly onQuestionPolicyChanged: () => void;
  private readonly deleteModelFiles: (files: DecisionModelFiles) => Promise<void>;
  /** The model's files are being deleted with no model running, so none may open them meanwhile. */
  private clearingModel = false;
  /**
   * What every owner attempt's bridge offers the person's answers to: the
   * model of the moment, so a model made after the connection (or none) is
   * the one that learns.
   */
  private readonly learner: DecisionLearner = {
    learn: (decision) => this.model?.learner.learn(decision),
  };

  constructor(options: DecisionsServiceOptions = {}) {
    this.openStore = options.openStore ?? openDecisionsLocalStore;
    this.advisoryOutcomes = options.advisoryOutcomes ?? DAINTREE_DELIVERS_ADVISORY_OUTCOMES;
    this.keyFilePath = options.keyFilePath ?? decisionsKeyFilePath;
    this.attachmentSpoolDir =
      options.attachmentSpoolDir ?? ((keyFilePath) => join(dirname(keyFilePath), "spool"));
    this.panes = new PaneDecisionStates(
      options.publishPaneState ?? (() => {}),
      Date.now,
      options.publishAnswerAttention
    );
    this.publishQuestions = options.publishQuestions ?? (() => {});
    this.publishHostQuestions = options.publishHostQuestions ?? (() => {});
    this.notifyQuestions = options.notifyQuestions ?? null;
    this.askerSources = options.askerPresence ?? null;
    this.connect = options.connect ?? ((connection) => new RelayConnection(connection));
    this.onRelayRevoked = options.onRelayRevoked ?? (() => {});
    this.onDevicesChanged = options.onDevicesChanged ?? (() => {});
    this.openRows = options.openRows ?? openDecisionsRows;
    this.forgetIdentity =
      options.forgetIdentity ??
      (() => {
        throw new Error("Nothing saves the Decisions setting here");
      });
    this.openQuestions = options.openQuestions ?? null;
    this.delivery = options.delivery ?? null;
    this.snapshots = options.snapshots ?? null;
    this.presence = options.presence ?? null;
    this.agentStopped = options.agentStopped ?? null;
    this.diagnostics = options.diagnostics ?? null;
    this.modelOptions = options.model;
    this.onModelChanged = options.onModelChanged ?? (() => {});
    this.onQuestionPolicyChanged = options.onQuestionPolicyChanged ?? (() => {});
    this.deleteModelFiles = options.deleteModelFiles ?? deleteDecisionModelFiles;
    this.onStoreReplacing = options.onStoreReplacing ?? (() => {});
    const checkDiskSpace = options.checkDiskSpace ?? (async () => null);
    this.diskRecovery = new StorageRecovery({
      policy: DISK_FULL_RECOVERY,
      checkDiskSpace,
      restart: () => this.restartStore("disk-space"),
    });
    this.busyRecovery = new StorageRecovery({
      policy: BUSY_RECOVERY,
      restart: () => this.restartStore("busy"),
    });
  }

  getStatus(): DecisionsStatus {
    return { ...this.status };
  }

  private get state(): DecisionsStatus["state"] {
    return this.status.state;
  }

  /** The settings the running lifetime started with; null while stopped. */
  getSettings(): DecisionsSettings | null {
    return this.settings;
  }

  /** Whose lifetime runs; null while stopped. */
  getRole(): DecisionsRole | null {
    return this.settings === null ? null : this.role;
  }

  /** The policy this lifetime asks questions under; null while stopped. */
  getPolicy(): PolicyRegistry | null {
    return this.policy;
  }

  /**
   * How this lifetime asks its agents' questions, as a Host reports it to its
   * owner (#17942): advice only while its policy allows it and its running
   * connection has settled that it types the outcome, so a lifetime whose
   * connection hasn't got that far, or stopped, takes none; and the default
   * expiry its policy runs with. Null while stopped.
   */
  getQuestionPolicy(): DecisionsHostQuestionPolicy | null {
    const policy = this.policy;
    if (policy === null) return null;
    return {
      advisoryQuestions:
        this.questionSource?.advisoryDeadlines === true && policy.advisoryQuestions,
      defaultQuestionExpiryMs: policy.defaultQuestionExpiryMs,
    };
  }

  /** The running lifetime's store; null while stopped, or while it couldn't be opened. */
  getStore(): DaintreeLocalStore | null {
    return this.store;
  }

  /** The owner lifetime's decision model (#16026); null while stopped, for a Host, or with no store. */
  getDecisionModel(): DecisionModelRuntime | null {
    return this.model;
  }

  /** Where the decision model keeps what it learned, whether or not one runs. */
  getDecisionModelFiles(): DecisionModelFiles {
    return decisionModelFiles(this.keyFilePath());
  }

  /**
   * Deletes what the decision model learned (#16027), with learning on or
   * off: the running model clears its own history and reopens an empty one,
   * and with none running the files are deleted with nothing able to open
   * them meanwhile. In the service's queue, so a deletion of local data
   * can't run beside it. Only in the owner's lifetime.
   */
  clearModelHistory(): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed || this.settings === null || this.role !== "owner") {
        throw new Error("Decisions isn't running here as the owner, so there is no model to clear");
      }
      const model = this.model;
      if (model !== null) {
        await model.clearHistory();
        return;
      }
      this.clearingModel = true;
      try {
        await this.deleteModelFiles(this.getDecisionModelFiles());
      } finally {
        this.clearingModel = false;
        this.onModelChanged();
        this.applyModel();
      }
    });
  }

  /**
   * The sealed key store for this enabled lifetime. It is made on first use,
   * so starting reads no file and asks no keychain: a keychain prompt waits
   * for setup, or for something that needs the identity.
   */
  getKeyStore(): SealedKeyStore {
    if (this.disposed || this.settings === null) {
      throw new Error("Decisions is off, so its keys can't be used");
    }
    // A key store made now could write the key file back after it is deleted.
    if (this.erasing) throw new Error("Decisions is deleting its data, so its keys can't be used");
    this.keyStore ??= new SealedKeyStore(this.keyFilePath());
    return this.keyStore;
  }

  /**
   * The enabled lifetime's key rotations over its key store (#16010): every
   * revoke, rotation, approval and pending-rotation settle takes its turn
   * here. Stopping waits for the one running before the keys close.
   */
  getKeyRotations(): KeyRotations {
    const keys = this.getKeyStore();
    this.rotations ??= new KeyRotations(keys);
    return this.rotations;
  }

  /**
   * The running lifetime's settings changed under it: a relay was claimed,
   * restored or disconnected. Ignored while stopped, and for settings that are off.
   */
  updateSettings(settings: DecisionsSettings): void {
    if (this.disposed || this.settings === null || !settings.enabled) return;
    const hostChanged = this.settings.hostId !== settings.hostId;
    this.settings = settings;
    this.applyPolicy(settings);
    this.paused = false;
    this.applyModel();
    this.reconcileConnection();
    // The list names questions by this machine's host id: a forgotten or new one lists again now.
    if (hostChanged) {
      // What the old id counted raises no run meanwhile, however long the read takes.
      this.disarmQuestionDeadline();
      this.panes.setQuestions(new Map());
      void this.feed?.refresh([]);
    }
  }

  /**
   * Stops the relay connection until the next settings change or
   * `resumeConnection`: disconnecting removes the keys it runs on, so it
   * stops first. Resolves once nothing it started can reach the keys or the
   * store: an answer being typed settles first.
   */
  suspendConnection(): Promise<void> {
    this.paused = true;
    this.dropConnection();
    if (this.settings !== null && !this.disposed) this.setStatus({ state: "not-connected" });
    return this.settledConnections();
  }

  /**
   * What the running connection takes questions through, for the setup
   * check (#16024) to ask its test question the way an agent's is asked;
   * null while no connection can take one.
   */
  getQuestionSource(): QuestionSource | null {
    return this.questionSource;
  }

  /** Starts the running connection's fresh attempt (#16024); false when there is none, or it can't. */
  refreshConnection(): boolean {
    return this.connection?.refresh?.() ?? false;
  }

  /** Connects again after `suspendConnection`, if the settings still want it. */
  resumeConnection(): void {
    if (this.settings === null || this.disposed) return;
    this.paused = false;
    this.reconcileConnection();
  }

  /** Where this lifetime's sealed keys live, read or not. */
  getKeyFilePath(): string {
    return this.keyFilePath();
  }

  /**
   * Whether the key file exists, from its presence alone: no keychain is
   * asked and nothing is opened. Anything there but a missing file counts.
   */
  async hasKeyFile(): Promise<boolean> {
    try {
      await stat(this.keyFilePath());
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code !== "ENOENT";
    }
  }

  /** Called on every change of state, never for a repeat. Listeners outlive a stop, not a dispose. */
  onStatusChanged(listener: DecisionsStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * The listener port agents ask through (#16012), once this lifetime's
   * connection has opened `/mcp/decisions`. A connection still loading its
   * identity is waited for, up to `waitMs`. Null at once while stopped, with
   * no connection, or with one that stopped for the lifetime.
   */
  async questionsPort(waitMs: number): Promise<number | null> {
    const deadline = Date.now() + waitMs;
    // Woken by every change, since one connection can give way to the next
    // (a new identity) without the route ever being there in between.
    while (this.questions === null && this.questionsPending) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.questionsWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.questionsWaiters.add(done);
      });
    }
    return (await this.questions?.listenerPort()) ?? null;
  }

  /** A pane's state as last pushed; null while stopped, and for a pane with nothing outstanding. */
  /**
   * The running connection's answer delivery, which the needs-attention list
   * (#16020) reads and acts through; null while none runs (off, no relay set
   * up, revoked, or stopped for a problem).
   */
  getAnswerDelivery(): AnswerDelivery | null {
    if (this.disposed || this.state === "off") return null;
    return this.connection?.getDelivery?.() ?? null;
  }

  getPaneState(terminalId: string): PaneDecisionState | null {
    return this.state === "off" ? null : this.panes.get(terminalId);
  }

  /** Whether a pane's question is still listed open (#18343); undefined while off or before its rows are read. */
  questionListedOpen(terminalId: string, questionId: string): boolean | undefined {
    if (this.disposed || this.state === "off") return undefined;
    return this.panes.listsOpen(terminalId, questionId);
  }

  /**
   * A person withdrawing one of a pane's questions from the view of the
   * project it belongs to (#17099), on the route agents ask on; not running
   * while no route serves questions.
   */
  cancelQuestion(
    projectId: string | null,
    payload: CancelDecisionQuestionPayload
  ): Promise<DecisionQuestionCancelResult> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    return questions.cancelForPerson(payload.questionId, {
      hostId: this.settings?.hostId ?? null,
      projectId,
      terminalId: payload.terminalId,
    });
  }

  /**
   * A person withdrawing a question by its reference (#17229), from any
   * window on this computer: the reference's project and terminal stand in
   * for the view's, and a reference naming another machine finds nothing.
   */
  cancelQuestionByReference(
    reference: DecisionQuestionReference
  ): Promise<DecisionQuestionCancelResult> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    const hostId = this.settings?.hostId ?? null;
    if (hostId === null || reference.hostId !== hostId) {
      return Promise.resolve({ result: "refused", reason: "not-found" });
    }
    return questions.cancelForPerson(reference.questionId, {
      hostId,
      projectId: reference.projectId,
      terminalId: reference.terminalId,
    });
  }

  /**
   * The person's answer from Daintree's own view (#17101): signed with this
   * computer's key when it is the owner's, never a Remote Host's, on the
   * route agents ask on; not running while no route serves questions.
   */
  answerQuestion(payload: AnswerDecisionQuestionPayload): Promise<DecisionQuestionAnswerResult> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    if (this.role !== "owner") return Promise.resolve({ result: "refused", reason: "not-owner" });
    return this.withPersonWork(payload.reference.questionId, () =>
      questions.answerForPerson(payload, this.settings?.hostId ?? null)
    );
  }

  /** Where a person's answer stands, by the id it was submitted with (#17101). */
  getAnswerResult(answerId: string): Promise<DecisionAnswerResultRead> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    if (this.role !== "owner") return Promise.resolve({ result: "not-found" });
    return questions.answerResultForPerson(answerId);
  }

  /**
   * The person's decline from Daintree's own view (#17239): signed with this
   * computer's key when it is the owner's, as their answer is.
   */
  declineQuestion(payload: DeclineDecisionQuestionPayload): Promise<DecisionQuestionDeclineResult> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    if (this.role !== "owner") return Promise.resolve({ result: "refused", reason: "not-owner" });
    return this.withPersonWork(payload.reference.questionId, () =>
      questions.declineForPerson(payload, this.settings?.hostId ?? null)
    );
  }

  /** Where a person's decline stands, by the id it was submitted with (#17239). */
  getDeclineResult(declineId: string): Promise<DecisionDeclineResultRead> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    if (this.role !== "owner") return Promise.resolve({ result: "not-found" });
    return questions.declineResultForPerson(declineId);
  }

  /**
   * The person's follow-up from Daintree's own view (#17238): signed with
   * this computer's key when it is the owner's, never a Remote Host's, as
   * their answer is; not running while no route serves questions.
   */
  sendFollowUp(payload: SendDecisionFollowUpPayload): Promise<DecisionQuestionFollowUpResult> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    if (this.role !== "owner") return Promise.resolve({ result: "refused", reason: "not-owner" });
    return this.withPersonWork(payload.reference.questionId, () =>
      questions.followUpForPerson(payload, this.settings?.hostId ?? null)
    );
  }

  /** Where a person's follow-up stands, by the id it was submitted with (#17238). */
  getFollowUpResult(messageId: string): Promise<DecisionFollowUpResultRead> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    if (this.role !== "owner") return Promise.resolve({ result: "not-found" });
    return questions.followUpResultForPerson(messageId);
  }

  /**
   * The person's involvement preference for Daintree's own view (#17237),
   * from the copy agents read; not running while no route serves questions.
   */
  getInvolvement(): Promise<DecisionsInvolvementRead> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    return questions.involvementForPerson();
  }

  /** The person's change to it, signed with this computer's key when it is the owner's. */
  setInvolvement(payload: SetDecisionsInvolvementPayload): Promise<DecisionsInvolvementSaveResult> {
    const questions = this.questions;
    if (this.disposed || this.state === "off" || questions === null) {
      return Promise.resolve({ result: "not-running" });
    }
    if (this.role !== "owner") return Promise.resolve({ result: "refused", reason: "not-owner" });
    return questions.setInvolvementForPerson(payload);
  }

  /**
   * The store's question rows, all of them, after a write commits: each
   * pane's state becomes what they show, and the panes that changed are
   * pushed. Ignored while stopped, so nothing is pushed while Decisions is off.
   */
  observeQuestions(
    rows: readonly QuestionRow[],
    handled: HandledAnswers = new Map(),
    questions: ReadonlyMap<string, number> = new Map(),
    closings: PendingClosings = new Map()
  ): void {
    if (this.disposed || this.state === "off") return;
    // The panes read every row, so a handled one still decides which project its pane is in.
    this.panes.replace(rows, handled, questions, closings);
    this.connection?.observeQuestions?.(withoutHandled(rows, handled));
  }

  /**
   * Every question row, handled answers included, as this computer's list of
   * questions (#17229). Only an owner's lifetime lists any here: a Remote
   * Host's questions are its owner's to show, so its lifetime hands them to
   * its owner's Shell instead (#17230).
   */
  private listQuestions(
    rows: readonly QuestionRow[],
    handled: HandledAnswers,
    marks: QuestionMarks,
    closings: PendingClosings,
    presence: AskerPresence | null = null
  ): ReadonlyMap<string, number> {
    // Every read applied replaces what the last one counted, its deadline wait included.
    this.disarmQuestionDeadline();
    if (this.disposed || this.state === "off") return new Map();
    const hostId = this.settings?.hostId ?? null;
    const questions = projectDecisionQuestions(
      rows,
      handled,
      hostId,
      this.advisoryHost(),
      presence === null ? undefined : (origin) => presence.lookup(origin),
      this.listMemo
    );
    if (presence !== null) {
      const asking = new Set(
        questions
          .filter((item) => asksAboutAsker(item.standing))
          .map((item) => item.reference.questionId)
      );
      presence.track(rows.filter((row) => asking.has(row.question_id)).map((row) => row.origin));
    }
    const waiting = new Set(
      questions
        .filter((item) => item.standing.kind === "waiting" || item.standing.kind === "queued")
        .map((item) => item.reference.questionId)
    );
    const asks = questionAsks(rows, waiting);
    if (this.role === "owner") this.sendQuestions(questions, true, { asks, marks, closings });
    else this.sendHostQuestions(hostId === null ? null : { hostId, questions, asks });
    // What raises each run on the fleet: a Host's lifetime has no marks, so none is cleared there.
    return hostId === null ? new Map() : this.countQuestions(questions, hostId, asks, marks);
  }

  /**
   * Each terminal's open, uncleared questions now, counted again while any
   * still asks by a deadline: no row changes when one passes, so nothing else
   * would. The clock is read again at least every minute, since a timer runs
   * late after sleep and the wall clock can be set back past a deadline.
   */
  private countQuestions(
    questions: readonly DecisionQuestionListItem[],
    hostId: string,
    asks: ReadonlyMap<string, string | null>,
    marks: QuestionMarks
  ): ReadonlyMap<string, number> {
    this.disarmQuestionDeadline();
    const now = Date.now();
    const bound = questions.some(
      (item) => asksByDeadline(item.standing) && deadlineMs(item.expiresAt) !== null
    );
    const feed = this.feed;
    if (bound) {
      const next = nextAskDeadline(questions, now);
      this.questionDeadline = setTimeout(
        () => {
          this.questionDeadline = null;
          if (this.disposed || this.state === "off" || this.feed !== feed) return;
          if ((this.settings?.hostId ?? null) !== hostId) return;
          this.panes.setQuestions(this.countQuestions(questions, hostId, asks, marks));
        },
        next === null ? DEADLINE_RECHECK_MS : Math.min(next - now, DEADLINE_RECHECK_MS)
      );
      this.questionDeadline.unref?.();
    }
    return unclearedQuestionsByTerminal(questions, hostId, asks, marks, now);
  }

  private disarmQuestionDeadline(): void {
    if (this.questionDeadline !== null) clearTimeout(this.questionDeadline);
    this.questionDeadline = null;
  }

  /**
   * What the lifetime would type for an advisory question's untyped closing
   * notice, as its list describes it: what its connection settled once it
   * has, else what it was configured with, which the next connection uses.
   */
  private advisoryHost(): AdvisoryHost {
    return {
      outcomes:
        this.questionSource !== null
          ? this.questionSource.advisoryDeadlines === true
          : this.advisoryOutcomes,
      allowed: this.policy?.advisoryQuestions ?? false,
    };
  }

  /** Nothing is listed while no store is read: the lifetime ended, or its store closed. */
  private unlistQuestions(): void {
    this.sendQuestions([], false);
    this.sendHostQuestions(null);
  }

  /** The list is best effort, like pane chrome: a failed push must never unwind the write that caused it. */
  private sendQuestions(
    questions: readonly DecisionQuestionListItem[],
    listing: boolean,
    inbox?: QuestionInboxFacts
  ): void {
    try {
      this.publishQuestions(questions, listing, inbox);
    } catch (err) {
      console.warn("[Decisions] A question list update failed:", err);
    }
  }

  private sendHostQuestions(list: HostServedQuestions | null): void {
    try {
      this.publishHostQuestions(list);
    } catch (err) {
      console.warn("[Decisions] A Host question list update failed:", err);
    }
  }

  /**
   * The terminal snapshots switch, or a Host's word from its owner, may have
   * changed (#16230). Unlike `updateSettings` it may come out of turn: the
   * connection only reads whether snapshots may run now, and resumes nothing.
   */
  snapshotsChanged(): void {
    if (this.disposed) return;
    this.connection?.snapshotsChanged?.();
  }

  /**
   * Whether presence may be reported may have changed (#17240): the switch,
   * or desktop notifications. Out of turn, like `snapshotsChanged`.
   */
  presenceChanged(): void {
    if (this.disposed) return;
    this.connection?.presenceChanged?.();
  }

  /**
   * Whether agent-stopped pushes may be asked for may have changed (#17319):
   * the switch, or Decisions being turned off. Out of turn, like `presenceChanged`.
   */
  agentStoppedPushesChanged(): void {
    if (this.disposed) return;
    this.connection?.agentStoppedPushesChanged?.();
  }

  /**
   * Disk space is no longer critical (#16605): a store that stopped for disk
   * space is replaced. Resolves true when it was.
   */
  diskSpaceRecovered(): Promise<boolean> {
    return this.restartStore("disk-space");
  }

  /**
   * Replaces the lifetime's store, and everything bound to it, once it has
   * stopped for the fault `cause` covers: disk space, with writes allowed
   * again (#16605), or the database being busy (#16840). As turning
   * Decisions off and on would, without showing it off meanwhile. The old
   * store never writes again, so a library step it refused can't be recorded
   * as done after it; the fresh one reads on from the last commit, and the
   * connection that stopped on the old one is made again. The settings,
   * role, policy and keys carry on, and the panes keep what they show until
   * the fresh store's first read replaces it. True when it was replaced.
   *
   * Each cause replaces only its own fault, so a disk-space exit can't spend
   * a busy store's budget. A busy store is replaced even while disk space is
   * critical: the fresh one is refused its first write for disk pressure,
   * and the monitor's exit replaces it from there. Only the store attached
   * when it was asked is replaced: a stop and start queued ahead of it may
   * have opened another, which its own fault restarts on its own budget.
   */
  private restartStore(cause: "disk-space" | "busy"): Promise<boolean> {
    const asked = this.store;
    return this.enqueue(async () => {
      const store = this.store;
      const reason = store?.faultReason() ?? null;
      if (this.disposed || this.settings === null || store === null || store !== asked) {
        return false;
      }
      const covered =
        cause === "busy"
          ? reason === "storage-busy"
          : isDiskSpaceFault(reason) && !getWritesSuppressed();
      if (!covered) return false;
      const keyFilePath = this.keyFilePath();
      try {
        this.onStoreReplacing();
      } catch (error) {
        console.warn("[Decisions] Letting go of the old store failed:", error);
      }
      logInfo("[Decisions] Opening a fresh local store after it stopped writing", {
        reason,
        ...(this.faultedAt !== null ? { stoppedForMs: Date.now() - this.faultedAt } : {}),
      });
      this.dropConnection();
      // With no store attached, nothing connects or makes a model on the old one meanwhile.
      this.detachStore();
      // An answer being typed settles before the store stops taking its result.
      await this.settledConnections();
      await this.questionsClosing;
      await this.closeAttachments();
      await this.closePhoneImages();
      await this.closeModel();
      await store.close();
      if (this.disposed || this.settings === null) return false;
      let opened: DaintreeLocalStore | null;
      try {
        opened = await this.openStore(() => this.disposed);
      } catch (error) {
        this.storeFailed = true;
        // With no store there is nothing to list until the next start opens one,
        // and no pane or run keeps what the closed store showed.
        this.panes.clear(true);
        this.unlistQuestions();
        logWarn("[Decisions] The local store didn't reopen after it stopped writing", {
          reason,
          error: error instanceof Error ? error.name : "error",
        });
        this.reconcileConnection();
        return false;
      }
      if (this.disposed) {
        await opened?.close();
        return false;
      }
      this.storeFailed = false;
      await this.adoptStore(opened, keyFilePath);
      this.applyModel();
      this.reconcileConnection();
      return opened !== null;
    });
  }

  /**
   * Begins, or carries on, an enabled lifetime with these settings, as
   * `role`. Settings that are off start nothing. A lifetime of the other role
   * ends first, as a stop would. Rejects when the store can't be opened; the
   * lifetime stays on, and the next start tries the store again.
   */
  start(settings: DecisionsSettings, role: DecisionsRole = "owner"): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed || !settings.enabled) return;
      if (this.settings !== null && this.role !== role) await this.release(true);
      if (this.disposed) return;
      const hostChanged = this.settings?.hostId !== settings.hostId;
      this.role = role;
      this.settings = settings;
      if (hostChanged) void this.feed?.refresh([]);
      this.applyPolicy(settings);
      this.paused = false;
      // There is no relay identity until a relay is claimed or restored, and no
      // socket until one opens, so on is honestly "not connected" for now.
      if (this.state === "off") this.setStatus({ state: "not-connected" });
      if (!this.store) {
        const keyFilePath = this.keyFilePath();
        let opened: DaintreeLocalStore | null;
        try {
          // A deletion that stopped partway is finished or undone before any row
          // can be written, since the rows left are how it tells which.
          await finishInterruptedErase(this.eraseDeps(keyFilePath));
          if (this.disposed) return;
          opened = await this.openStore(() => this.disposed);
        } catch (error) {
          this.storeFailed = true;
          this.reconcileConnection();
          throw error;
        }
        if (this.disposed) {
          await opened?.close();
          return;
        }
        this.storeFailed = false;
        await this.adoptStore(opened, keyFilePath);
      }
      this.applyModel();
      this.reconcileConnection();
    });
  }

  /**
   * Deletes this computer's Decisions data (#16025): the stored rows, the key
   * file and the relay record in the setting. The relay connection stops and
   * the store and the key store close first, committing what was queued, and
   * an empty store opens after, so the lifetime carries on with nothing
   * stored. A deletion that didn't finish leaves the store closed, since a row
   * written now would read as one it never reached; the next start finishes
   * it first. Only while on. `mayErase`, when given, is asked once nothing can
   * write the keys any more and before anything is deleted; false deletes
   * nothing (`keys-changed`, #18064).
   */
  eraseLocalData(mayErase?: () => Promise<boolean>): Promise<LocalEraseOutcome> {
    return this.enqueue(async () => {
      if (this.disposed || this.settings === null) {
        throw new Error("Decisions is off, so its data can't be deleted");
      }
      // The connection goes first: nothing may reach the store or keys once they close.
      this.paused = true;
      let outcome: LocalEraseOutcome;
      const keyFilePath = this.keyFilePath();
      try {
        this.dropConnection();
        // An answer being typed settles before the store stops taking its result.
        await this.settledConnections();
        // An ask still spooling finishes too; the spool it leaves goes with the rows.
        await this.closeAttachments();
        await this.closePhoneImages();
        const store = this.detachStore();
        // With no store attached no settings change can make another model,
        // and its history closes before its files are set aside.
        await this.closeModel();
        const keyStore = this.keyStore;
        const rotations = this.rotations;
        this.keyStore = null;
        this.rotations = null;
        this.erasing = true;
        try {
          try {
            await store?.close();
          } finally {
            // A rotation saving its key finishes before the key file goes.
            await rotations?.close();
            await keyStore?.close();
          }
          outcome =
            mayErase && !(await mayErase())
              ? { result: "failed", reason: "keys-changed" }
              : await eraseLocalDecisionsData(this.eraseDeps(keyFilePath));
          // Once the rows are gone. One out of reach is deleted by a later sweep, when it's back.
          if (outcome.result === "deleted" || (outcome.result === "incomplete" && outcome.erased)) {
            await erasePhoneImages(phoneImageRootsFile(keyFilePath));
          }
        } finally {
          this.erasing = false;
        }
        // Every row is gone, so no pane has anything outstanding, and nothing is listed.
        if (outcome.result !== "failed") {
          this.panes.clear(true);
          this.unlistQuestions();
        }
        // A refusal leaves a store an unfinished deletion closed as it was, until one finishes it.
        const refusedClosed =
          outcome.result === "failed" && outcome.reason === "keys-changed" && !store;
        if (
          outcome.result !== "incomplete" &&
          !refusedClosed &&
          !this.disposed &&
          this.settings !== null
        ) {
          try {
            const reopened = await this.openStore(() => this.disposed);
            this.storeFailed = false;
            // No create is left, so its attachments' first sweep empties the spool.
            await this.adoptStore(reopened, keyFilePath);
          } catch (err) {
            // The next start tries again; the deletion stands either way.
            this.storeFailed = true;
            // With no store there is nothing to list until the next start opens one,
            // and no pane or run keeps what the closed store showed.
            this.panes.clear(true);
            this.unlistQuestions();
            console.warn("[Decisions] The store didn't reopen after deleting data:", err);
          }
        }
      } finally {
        this.paused = false;
      }
      // A deletion that changed nothing reconnects; one that forgot the relay has none to.
      if (!this.disposed && this.settings !== null) {
        this.applyModel();
        this.reconcileConnection();
      }
      return outcome;
    });
  }

  /**
   * Removes this computer's settled questions from its history (#18033):
   * those its list shows under History that nothing still works on, in one
   * write to the open store, which stays open. The connection, the keys, the
   * relay record, the enrolled Hosts and the decision model stay as they
   * are, and nothing is sent anywhere. Under the lifetime's lock when a
   * connection runs, so no answer, follow-up or delivery reads a question
   * between its check and its write. Only an owner's lifetime, while on.
   */
  removeSettledQuestions(): Promise<RemovedHistory> {
    return this.enqueue(async (): Promise<RemovedHistory> => {
      if (this.disposed || this.settings === null) {
        throw new Error("Decisions is off, so its history can't be removed");
      }
      if (this.role !== "owner")
        throw new Error("Only the owner computer's history can be removed");
      const store = this.store;
      const hostId = this.settings.hostId ?? null;
      const none = (result: DecisionsHistoryRemoveResult): RemovedHistory => ({
        result,
        hostId,
        questionIds: [],
      });
      if (store === null) return none({ result: "failed", reason: "store-unavailable" });
      // With no host id nothing is listed, so nothing is in History.
      if (hostId === null) return none({ result: "removed", count: 0 });
      const remove = () =>
        store.removeSettledQuestions(hostId, () => new Set(this.personWork.keys()));
      const lock = this.questionSource?.lock;
      let removed: string[];
      try {
        removed = await (lock ? lock.run(remove) : remove());
      } catch (error) {
        const reason = removalRefusal(error);
        if (reason === null) throw error;
        return none({ result: "failed", reason });
      }
      if (removed.length > 0) {
        this.historyRemovals += 1;
        // Their phone images go with them; one on a drive out of reach goes with a later sweep.
        void this.phoneImages?.sweep();
      }
      return { result: { result: "removed", count: removed.length }, hostId, questionIds: removed };
    });
  }

  /** Counts the removals of settled history that took anything, for as long as this service runs. */
  getHistoryRemovals(): number {
    return this.historyRemovals;
  }

  /** Runs a person's answer, decline or follow-up with its question held back from removal until it settles. */
  private withPersonWork<T>(questionId: string, run: () => Promise<T>): Promise<T> {
    this.personWork.set(questionId, (this.personWork.get(questionId) ?? 0) + 1);
    const release = () => {
      const left = (this.personWork.get(questionId) ?? 1) - 1;
      if (left > 0) this.personWork.set(questionId, left);
      else this.personWork.delete(questionId);
    };
    return run().finally(release);
  }

  /**
   * Deletes the stored rows, keeping the key file, while no lifetime runs: a
   * Remote Host's replaced device's questions (#16022), which only the device
   * that asked could have had answered.
   */
  eraseStoredRows(): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) return;
      if (this.settings !== null) {
        throw new Error("Decisions is running, so its stored rows can't be deleted");
      }
      const rows = await this.openRows();
      if (rows.exist()) rows.erase();
      await erasePhoneImages(phoneImageRootsFile(this.keyFilePath()));
    });
  }

  /**
   * Removes a revoked Remote Host's keys (#16022) while no lifetime runs, only
   * if the key file still holds that device's: keys an enrollment saved for
   * another device meanwhile stay. Resolves once that device's keys are
   * gone; rejects when the file can't be opened, removing nothing.
   */
  clearHostKeys(deviceId: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) throw new Error("Decisions has stopped for this run");
      if (this.settings !== null) {
        throw new Error("Decisions is running, so its keys can't be removed");
      }
      const keys = new SealedKeyStore(this.keyFilePath());
      try {
        await keys.clearIf(
          (stored) =>
            stored !== null && stored.role === "desktop-host" && stored.config.deviceId === deviceId
        );
      } finally {
        await keys.close();
      }
    });
  }

  /** Ends the enabled lifetime, keeping everything stored. Another `start` may follow. */
  stop(): Promise<void> {
    return this.enqueue(() => this.release(true));
  }

  /** App shutdown: ends the lifetime for good, and no later start is honoured. */
  dispose(): Promise<void> {
    this.disposed = true;
    this.diskRecovery.dispose();
    this.busyRecovery.dispose();
    return this.enqueue(async () => {
      await this.release(false);
      this.listeners.clear();
    });
  }

  /**
   * The stored rows and the key file stay: turning Decisions off keeps them
   * for the next time it is on. A stop tells each pane that showed something
   * that it has nothing now, so no view keeps a question that Decisions is no
   * longer tracking; at quit the views are going too, and nothing is pushed.
   * Panes are let go only once the store has closed, so a feed that lands
   * while it closes is cleared too.
   */
  private async release(clearViews: boolean): Promise<void> {
    // The next lifetime's faults get every restart again.
    this.diskRecovery.reset();
    this.busyRecovery.reset();
    // The connection goes first: nothing may reach the store or keys once they close.
    this.paused = true;
    this.dropConnection();
    // An answer being typed settles before the store stops taking its result.
    await this.settledConnections();
    // The route lets go of the listener before the lifetime ends.
    await this.questionsClosing;
    await this.closeAttachments();
    await this.closePhoneImages();
    const store = this.detachStore();
    // With no store attached no settings change can make another model meanwhile.
    await this.closeModel();
    const keyStore = this.keyStore;
    const rotations = this.rotations;
    this.keyStore = null;
    this.rotations = null;
    this.settings = null;
    this.policy = null;
    this.storeFailed = false;
    try {
      // Commits what the lifetime left queued; the rows stay until deleted.
      await store?.close();
    } finally {
      this.panes.clear(clearViews && !this.disposed && this.state !== "off");
      this.unlistQuestions();
      // A rotation that is saving its key finishes before the keys close.
      await rotations?.close();
      await keyStore?.close();
      this.setStatus({ state: "off" });
    }
  }

  /**
   * Runs the relay connection the settings call for: one per relay identity,
   * only with the store open and the identity not revoked. A different
   * identity (a disconnect and a new claim) gets a fresh connection.
   */
  private reconcileConnection(): void {
    const settings = this.settings;
    const relay = this.disposed ? null : relayBindingOf(settings);
    const relayKey = relay ? bindingKey(relay) : null;
    if (settings !== null && relayKey !== this.revokedKey) this.revokedKey = null;
    const revoked =
      relay !== null && (settings?.revokedAt !== null || relayKey === this.revokedKey);
    const wanted = relay !== null && !revoked && this.store !== null && !this.paused ? relay : null;
    const key = wanted ? relayKey : null;
    if (this.connectionKey !== key) this.dropConnection();
    if (wanted === null || key === null) {
      this.settleQuestions();
      if (this.disposed || settings === null) return;
      if (revoked) this.setStatus({ state: "revoked" });
      else if (relay !== null && this.storeFailed) {
        this.setStatus({ state: "not-connected", problem: "storage" });
      } else this.setStatus({ state: "not-connected" });
      return;
    }
    if (this.connection) return;
    const store = this.store;
    const policy = this.policy;
    if (!store || !policy) {
      this.settleQuestions();
      return;
    }
    if (this.stopping.size > 0) {
      // One connection's delivery at a time: a replacement waits for the one
      // stopped before it to settle what it was typing, or its recovery would
      // take that injection for a crashed one. Launches wait for it meanwhile.
      this.questionsPending = true;
      void this.settledConnections().then(() => {
        if (!this.disposed && this.store === store) this.reconcileConnection();
        else if (this.connection === null) this.settleQuestions();
      });
      return;
    }
    let connection: DecisionsRelayConnection | null = null;
    const feed = this.feed;
    const delivery = this.delivery;
    const snapshots = this.snapshots;
    const role = this.role;
    connection = this.connect({
      relay: wanted,
      role: role === "host" ? "desktop-host" : "owner-desktop",
      store,
      keys: this.getKeyStore(),
      rotations: this.getKeyRotations(),
      onDevicesChanged: () => {
        if (this.connection === connection) this.onDevicesChanged();
      },
      policy,
      // A Host's panes are answered by a person: its owner's model is the owner's own.
      ...(role === "owner"
        ? { model: { learner: this.learner, proxy: () => this.model?.proxy() ?? null } }
        : {}),
      ...(delivery
        ? { delivery: { ...delivery, hostId: () => this.settings?.hostId ?? null } }
        : {}),
      // A Host settles its own panes' advisory questions, owner or no owner (#17942).
      advisoryDeadlines: this.advisoryOutcomes,
      ...(snapshots
        ? {
            snapshots: {
              ...snapshots,
              hostId: () => this.settings?.hostId ?? null,
              allowed: () => snapshots.allowed(role),
            },
          }
        : {}),
      ...(this.attachments ? { attachments: this.attachments } : {}),
      ...(this.phoneImages ? { phoneImages: this.phoneImages } : {}),
      // A Host is never at its owner's desk: only the owner says whether the person is here.
      ...(role === "owner" && this.presence ? { presence: this.presence } : {}),
      ...(role === "owner" && this.agentStopped ? { agentStopped: this.agentStopped } : {}),
      onStatus: (status) => {
        if (this.connection !== connection) return;
        // Stopped for this lifetime: nothing could publish what an agent asks, nor settle advice.
        if (status.state === "not-connected" || status.state === "revoked") {
          this.forgetQuestionSource();
          this.closeQuestions();
          this.settleQuestions();
        }
        this.setStatus(status);
      },
      onQuestionsReady: (source) => {
        if (this.connection !== connection) return;
        const listed = this.advisoryHost();
        const reported = this.getQuestionPolicy()?.advisoryQuestions;
        this.questionSource = source;
        // Listed before the connection settled advisory delivery: again if it isn't what was assumed.
        if (this.advisoryHost().outcomes !== listed.outcomes) void feed?.refresh([]);
        // Reported as taking no advice until settled: told again, as no status change need follow.
        if (this.getQuestionPolicy()?.advisoryQuestions !== reported) {
          this.onQuestionPolicyChanged();
        }
        if (this.openQuestions !== null) {
          this.closeQuestions();
          try {
            this.questions = this.openQuestions(source, this.questionsClosing);
          } catch (error) {
            console.warn("[Decisions] /mcp/decisions couldn't be opened:", error);
          }
        }
        this.settleQuestions();
      },
      onRevoked: () => {
        if (this.connection !== connection) return;
        this.revokedKey = key;
        this.onRelayRevoked(wanted, role);
        // Revoked whether or not the setting recorded it.
        this.reconcileConnection();
      },
    });
    this.connection = connection;
    this.connectionKey = key;
    this.questionsPending = true;
    connection.start();
  }

  /**
   * The lifetime's policy, made on its first start and updated in place after
   * that: replacing it would leave the running bridge on the old one. Already
   * asked questions keep the level and expiry they were asked with.
   */
  private applyPolicy(settings: DecisionsSettings): void {
    if (!this.policy) {
      // A lifetime of the other role ends first and drops its policy, so the role never changes in place.
      this.policy = createTrustedPolicy({
        defaultQuestionExpiryMs: settings.defaultQuestionExpiryMs,
        proxyAllowlisted: this.proxyArmed(),
      });
      return;
    }
    this.policy.proxyAllowlisted = this.proxyArmed();
    this.policy.defaultQuestionExpiryMs = settings.defaultQuestionExpiryMs;
  }

  /**
   * Whether the decision model is armed to answer (#18062). A question with no
   * gate takes the agent's requested level only while it is: one asked while
   * it isn't is recorded as the person's, and stays theirs if the model arms
   * before the relay has it.
   */
  private proxyArmed(): boolean {
    return this.model?.proxy() != null;
  }

  /** Brings the policy's proxy allowlist to whether the model is armed now. */
  private syncProxyPolicy(): void {
    if (this.policy) this.policy.proxyAllowlisted = this.proxyArmed();
  }

  /**
   * The decision model (#16026) takes the settings as they are now, made the
   * first time learning is on. It runs only in the owner's lifetime and only
   * with the store attached: a deletion of local data closes it with the
   * store, and one that didn't finish leaves its files set aside, so nothing
   * may open them until the next start finishes it. A Remote Host's lifetime
   * never has one, whatever its settings say.
   */
  private applyModel(): void {
    const settings = this.settings;
    if (this.disposed || settings === null || this.role !== "owner" || this.store === null) return;
    // With learning off there is nothing to run: no history, no proxy.
    if (this.model === null && !settings.modelLearning) return;
    // The clear that set this calls again once its files are gone.
    if (this.model === null && this.clearingModel) return;
    this.model ??= new DecisionModelRuntime({
      files: decisionModelFiles(this.keyFilePath()),
      // The policy first, so the connection's new proxy is asked only questions it allows.
      onProxyChanged: () => {
        this.syncProxyPolicy();
        this.connection?.modelChanged?.();
      },
      onChanged: this.onModelChanged,
      ...this.modelOptions,
    });
    this.model.update(settings).catch((error: unknown) => {
      console.warn(
        "[Decisions] The decision model couldn't take its settings:",
        error instanceof Error ? error.name : "error"
      );
    });
  }

  /** Closes the decision model, after the connection that asked it has gone. Its files stay. */
  private async closeModel(): Promise<void> {
    const model = this.model;
    this.model = null;
    // Closing disarms without telling the connection, so the policy is told here.
    this.syncProxyPolicy();
    if (model === null) return;
    await model.close();
    this.onModelChanged();
  }

  /**
   * No connection takes questions any more. What an advisory question's
   * untyped notice would be falls back to what the lifetime was configured
   * with, so the list is shown again when that differs from what the
   * connection had settled.
   */
  private forgetQuestionSource(): void {
    if (this.questionSource === null) return;
    const listed = this.advisoryHost().outcomes;
    this.questionSource = null;
    if (this.advisoryHost().outcomes !== listed) void this.feed?.refresh([]);
  }

  private dropConnection(): void {
    const connection = this.connection;
    this.connection = null;
    this.connectionKey = null;
    this.forgetQuestionSource();
    this.closeQuestions();
    this.settleQuestions();
    const stopped = connection?.stop();
    if (!(stopped instanceof Promise)) return;
    const settling = stopped.catch(() => {}).finally(() => this.stopping.delete(settling));
    this.stopping.add(settling);
  }

  /** Makes `opened` the lifetime's store, and shows each pane what it holds before anything new arrives. */
  private async adoptStore(opened: DaintreeLocalStore | null, keyFilePath: string): Promise<void> {
    this.store = opened;
    this.faultedAt = null;
    if (opened) {
      this.offFault = opened.onFault((reason) => this.storeFaulted(opened, reason));
      this.openAttachments(opened, keyFilePath);
      this.openPhoneImages(opened, keyFilePath);
    }
    await this.feedFrom(opened);
  }

  /**
   * The attached store stopped writing. One that ran out of room is replaced
   * once there is room; while space is critical, the disk-space monitor's
   * exit replaces it (`diskSpaceRecovered`). One the database was busy for is
   * replaced after a wait. Each gets a few restarts per outage; any other
   * fault stays until the next start.
   */
  private storeFaulted(store: DaintreeLocalStore, reason: DecisionsStoreUnavailableReason): void {
    if (this.store !== store) return;
    this.faultedAt = Date.now();
    if (reason === "disk-full") this.diskRecovery.faulted();
    else if (reason === "storage-busy") this.busyRecovery.faulted();
  }

  /** Lets go of the lifetime's store, and stops feeding the panes from it; the caller closes it. */
  private detachStore(): DaintreeLocalStore | null {
    this.offFault?.();
    this.offFault = null;
    void this.feedFrom(null);
    const store = this.store;
    this.store = null;
    return store;
  }

  /** Resolves once every connection stopped so far has settled. */
  private async settledConnections(): Promise<void> {
    while (this.stopping.size > 0) await Promise.all([...this.stopping]);
  }

  /** The route opened or won't: launches waiting on it go ahead with what there is. */
  private settleQuestions(): void {
    this.questionsPending = false;
    for (const wake of [...this.questionsWaiters]) wake();
  }

  private eraseDeps(keyFilePath: string): LocalEraseDeps {
    return {
      keyFilePath,
      modelFiles: decisionModelFiles(keyFilePath).all,
      openRows: this.openRows,
      forgetIdentity: () => {
        const saved = this.forgetIdentity();
        if (this.settings !== null && saved.enabled) this.settings = saved;
      },
    };
  }

  /**
   * The panes show what `store` holds from now on, read once now and again
   * after every write it commits; null feeds them nothing, as while the store
   * is closed. Resolves once the first read has been shown.
   */
  private feedFrom(store: DaintreeLocalStore | null): Promise<void> {
    this.feed?.stop();
    this.feed = null;
    this.disarmQuestionDeadline();
    this.askers?.dispose();
    this.askers = null;
    this.offCommit?.();
    this.offCommit = null;
    this.notifications?.stop();
    this.notifications = null;
    if (store === null) return Promise.resolve();
    // What a person marked handled (#16020) shows nowhere: not on its pane, in Canopy or the
    // attention list. The list of every question keeps it, settled (#17229).
    // Reads run one at a time, so each is fed with the record it was read with.
    let handled: HandledAnswers = new Map();
    // The person's marks (#17895) are an owner's alone. One that can't be read keeps the last read.
    let marks: QuestionMarks = new Map();
    // Withdrawals and declines queued for the relay (#18052), read like the marks.
    let queued: readonly QueuedClosing[] = [];
    const owner = this.role === "owner";
    // The rows last listed, with what they were read with, while an asker is observed: a pane
    // event lists them again with what was observed since, without reading the store again.
    let listed: {
      rows: readonly QuestionRow[];
      handled: HandledAnswers;
      marks: QuestionMarks;
      closings: PendingClosings;
    } | null = null;
    const sources = this.askerSources;
    const presence =
      owner && sources !== null
        ? new AskerPresence(
            {
              ...sources,
              resumeEnded: (origin) => this.getAnswerDelivery()?.resumeEnded(origin) ?? false,
            },
            () => {
              if (this.feed !== feed || this.askers !== presence || listed === null) return;
              this.listQuestions(
                listed.rows,
                listed.handled,
                listed.marks,
                listed.closings,
                presence
              );
            }
          )
        : null;
    const readMeta = async (): Promise<void> => {
      handled = await readHandledAnswers(store);
      if (owner) marks = await readQuestionMarks(store).catch(() => marks);
      queued = await readQueuedClosings(store).catch(() => queued);
    };
    const feed = new QuestionRowsFeed(
      {
        all: async () => {
          await readMeta();
          return store.listQuestions();
        },
        some: async (ids) => {
          await readMeta();
          return store.getQuestions(ids);
        },
      },
      (rows) => {
        const closings = closingsFor(rows, queued);
        const questions = this.listQuestions(rows, handled, marks, closings, presence);
        // Kept only while an asker is observed, the one case a pane event can change the list.
        listed = presence?.tracking === true ? { rows, handled, marks, closings } : null;
        this.observeQuestions(rows, handled, questions, closings);
      }
    );
    this.feed = feed;
    this.askers = presence;
    // Only the questions a commit wrote are read again; one that wrote neither rows nor what the
    // feed reads beside them (the cursor, the audit log, an answer's send) reads nothing. A
    // queued withdrawal or decline names its question, so its closing is read again (#18052).
    this.offCommit = store.onCommit((commit) => {
      if (commit.questions.size > 0 || FEED_META_KEYS.some((key) => commit.meta.has(key))) {
        void feed.refresh(commit.questions);
      }
    });
    const first = feed.refresh();
    const notifyQuestions = this.notifyQuestions;
    if (notifyQuestions !== null && this.role === "owner") {
      // After the first read is listed, so the notifications never start from another store's list.
      void first.then(() => {
        if (this.feed !== feed || this.disposed) return;
        this.notifications = notifyQuestions(store);
      });
    }
    return first;
  }

  /**
   * The attachments of `store`, swept now of what an earlier run or lifetime
   * left, before any ask can spool.
   */
  private openAttachments(store: DaintreeLocalStore, keyFilePath: string): void {
    this.attachments = new DecisionsAttachments({
      dir: this.attachmentSpoolDir(keyFilePath),
      referenced: () => store.referencedAttachmentIds(),
      ...(this.diagnostics
        ? { resolver: this.diagnostics.attachmentResolver(createWorktreeAttachmentResolver()) }
        : {}),
    });
  }

  /**
   * The phone images `store`'s delivery writes, swept now of what has had its
   * time or lost its question, and again whenever the relay deletes one.
   */
  private openPhoneImages(store: DaintreeLocalStore, keyFilePath: string): void {
    const images = new DecisionsPhoneImages({
      rootsFile: phoneImageRootsFile(keyFilePath),
      facts: store,
    });
    this.phoneImages = images;
    this.offQuestionDeleted = store.onQuestionDeleted(() => void images.sweep());
  }

  /** Takes no more images, once the one being written (or a sweep) has settled. Files stay. */
  private async closePhoneImages(): Promise<void> {
    const images = this.phoneImages;
    this.phoneImages = null;
    this.offQuestionDeleted?.();
    this.offQuestionDeleted = null;
    await images?.close();
  }

  /** Takes no more asks, once the one spooling (and its cleanup) has settled. Files stay. */
  private async closeAttachments(): Promise<void> {
    const attachments = this.attachments;
    this.attachments = null;
    await attachments?.close();
  }

  /** Refuses agents' questions at once; the listener hold goes when the route has let go. */
  private closeQuestions(): void {
    const questions = this.questions;
    this.questions = null;
    if (questions === null) return;
    const closed = questions.close().catch((error: unknown) => {
      console.warn("[Decisions] Closing /mcp/decisions failed:", error);
    });
    this.questionsClosing = Promise.all([this.questionsClosing, closed]).then(() => {});
  }

  private enqueue<T>(step: () => T | Promise<T>): Promise<T> {
    const run = this.transitions.then(step);
    this.transitions = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  private setStatus(next: ServiceStatus): void {
    if (sameServiceStatus(this.status, next)) return;
    this.status = {
      state: next.state,
      ...(next.nextAttemptAt !== undefined ? { nextAttemptAt: next.nextAttemptAt } : {}),
      ...(next.problem !== undefined ? { problem: next.problem } : {}),
    };
    const event: DecisionsStatusEvent = { type: "status-changed", status: this.getStatus() };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.warn("[Decisions] A status listener threw:", err);
      }
    }
  }
}

/** The withdrawals and declines `store` has queued; a read that fails rejects, never throws. */
async function readQueuedClosings(store: DaintreeLocalStore): Promise<QueuedClosing[]> {
  return store.pendingClosings();
}
