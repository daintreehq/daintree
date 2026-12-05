import { z } from "zod";
import type { HostProjectSummary } from "../../../shared/types/ipc/remoteHosts.js";
import type { HostPlatform } from "../../../shared/types/remoteHosts.js";
import { HOST_PROJECT_DRIVERS } from "../../../shared/types/hostControl.js";

/**
 * Session-level CALL methods the Shell and the Host ask each other, beside
 * the IPC channels that travel as INVOKE. Every payload and every answer is
 * validated on the receiving side.
 */
export const LinkMethod = {
  /** Shell → Host: the platform and directories commands and paths are built for. */
  HOST_INFO: "host.info",
  /** Shell → Host: the folder a project lives in on the Host, for a view about to open it. */
  DESCRIBE_PROJECT: "host.describe-project",
  /** Shell → Host: every project the Host has, for the Shell's other-hosts listings. */
  LIST_PROJECTS: "host.list-projects",
  /** Shell → Host: one of this Shell's windows now shows this project (or scratch). */
  NOTE_ACTIVE_PROJECT: "host.note-active-project",
  /** Shell → Host: the project this Shell last showed here, if the Host still has it. */
  LAST_ACTIVE_PROJECT: "host.last-active-project",
  /**
   * Shell → Host, right before the Shell acts on the Host's idleness (#17922):
   * the Host reads afresh and grants this link its ended idle time, at most
   * once per idle time. A Host from before it answers `UNSUPPORTED`.
   */
  CLAIM_IDLE: "host.claim-idle",
  /**
   * Shell → Host, for a Shell standing in for a cloud machine's own idle stop
   * that was refused (#17924): as {@link LinkMethod.CLAIM_IDLE}, but refused
   * while one of the Host's keepers would stop its machine itself, so a
   * keeper given a working key or permission meanwhile keeps that idle time.
   * A Host from before it answers `UNSUPPORTED`.
   */
  CLAIM_IDLE_STAND_IN: "host.claim-idle-stand-in",
  /**
   * Shell → Host, once, on the first link to a cloud machine whose person
   * asked for it when adding it (#18187): turn this host's MCP server on. It
   * only ever turns it on, and answers whether it runs. A Host from before it
   * answers `UNSUPPORTED`.
   */
  ENABLE_MCP_SERVER: "host.enable-mcp-server",
  /**
   * Shell → Host (#18257): the SSH host public keys of the sshd listeners this
   * Host's user can see on its machine, read here rather than over the SSH
   * path a caller means to pin. A Host from before it answers `UNSUPPORTED`.
   */
  SSH_HOST_KEYS: "host.ssh-host-keys",
  /**
   * Shell → Host, on a resumed session: the endpoints this Shell holds. Any
   * other the Host kept for it, and not opened again since, was closed in a
   * frame still queued when the link dropped.
   */
  ENDPOINT_RECONCILE: "endpoint.reconcile",
  /** Host → Shell: these endpoints missed events; repaint them from a fresh snapshot. */
  ENDPOINT_RESYNC: "endpoint.resync",
  /** Host → Shell: whether a live Daintree Assistant is pinned to each of these endpoints. */
  ENDPOINT_ASSISTANT: "endpoint.assistant",
  /** Host → Shell: whether an agent in each of these endpoints' projects is active here. */
  ENDPOINT_AGENT_ACTIVITY: "endpoint.agent-activity",
  /** Host → Shell: whether the user granted each of these endpoints' projects residency here. */
  ENDPOINT_RESIDENCY: "endpoint.residency",
  /** Host → Shell: whether an MCP session here is bound live to each of these endpoints' projects. */
  ENDPOINT_MCP_BINDING: "endpoint.mcp-binding",
} as const;

export interface HostInfo {
  platform: HostPlatform;
  homeDir: string;
  tmpDir: string;
}

export interface ProjectDescription {
  projectId: string;
  path: string;
  name: string;
}

export type HostProjectList = HostProjectSummary[];

/** Why a Shell is told to resync: its events were dropped, or it was away. */
export type EndpointResyncReason = "overflow" | "reattached";

export interface EndpointResyncPayload {
  endpointIds: string[];
  reason: EndpointResyncReason;
}

export interface EndpointReconcilePayload {
  endpointIds: string[];
}

/**
 * One endpoint's assistant, as the host sees it. `projectId` is the binding the
 * answer was computed for, so a Shell that has since moved the view to another
 * project ignores it rather than pinning the new binding.
 */
export interface EndpointAssistantState {
  endpointId: string;
  projectId: string | null;
  live: boolean;
}

export interface EndpointAssistantPayload {
  endpoints: EndpointAssistantState[];
}

/**
 * Whether an agent in an endpoint's project is working, waiting or directing
 * on the host. Same `projectId` rule as {@link EndpointAssistantState}.
 */
export interface EndpointAgentActivityState {
  endpointId: string;
  projectId: string | null;
  active: boolean;
}

export interface EndpointAgentActivityPayload {
  endpoints: EndpointAgentActivityState[];
}

/**
 * The host-side "keep this workspace resident" grant for an endpoint's project.
 * Same `projectId` rule as {@link EndpointAssistantState}.
 */
export interface EndpointResidencyState {
  endpointId: string;
  projectId: string | null;
  keepResident: boolean;
}

export interface EndpointResidencyPayload {
  endpoints: EndpointResidencyState[];
}

/**
 * Whether an external MCP session on the host is bound, over a live transport,
 * to an endpoint's project. Same `projectId` rule as {@link EndpointAssistantState}.
 */
export interface EndpointMcpBindingState {
  endpointId: string;
  projectId: string | null;
  liveBinding: boolean;
}

export interface EndpointMcpBindingPayload {
  endpoints: EndpointMcpBindingState[];
}

const endpointId = z.string().min(1).max(256);
const hostPath = z.string().min(1).max(4096);

export const HostInfoSchema = z.object({
  platform: z.enum(["darwin", "linux"]),
  homeDir: hostPath,
  tmpDir: hostPath,
});

export const EmptyPayloadSchema = z.union([z.null(), z.undefined(), z.object({}).strict()]);

/** The Host's answer to {@link LinkMethod.ENABLE_MCP_SERVER}: whether its server runs now. */
export const McpServerEnabledAnswerSchema = z.object({ running: z.boolean() });
export type McpServerEnabledAnswer = z.infer<typeof McpServerEnabledAnswerSchema>;

/**
 * The Host's answer to {@link LinkMethod.CLAIM_IDLE}: granted, the idle time
 * that ended is this link's alone to act on, now; refused, nothing is.
 */
export const IdleClaimAnswerSchema = z.object({ granted: z.boolean() });
export type IdleClaimAnswer = z.infer<typeof IdleClaimAnswerSchema>;

export const DescribeProjectPayloadSchema = z.object({ projectId: z.string().min(1).max(256) });

export const ProjectDescriptionSchema = z
  .object({
    projectId: z.string().min(1).max(256),
    path: hostPath,
    name: z.string().max(1024),
  })
  .nullable();

/** A Host's project list is bounded, so a hostile or broken Host can't flood the Shell. */
export const MAX_LISTED_PROJECTS = 2000;
export const MAX_PROJECT_EMOJI_LENGTH = 64;

export const HostProjectListSchema = z
  .array(
    z
      .object({
        id: z.string().min(1).max(256),
        name: z.string().max(1024),
        path: hostPath,
        emoji: z.string().max(MAX_PROJECT_EMOJI_LENGTH).optional(),
        /** Absent from a host that predates it (#14122). */
        frontendAttached: z.boolean().optional(),
        /** Absent from a host that predates it (#18355); a value a newer host adds reads as unknown. */
        driver: z.enum(HOST_PROJECT_DRIVERS).optional().catch(undefined),
      })
      .strip()
  )
  .max(MAX_LISTED_PROJECTS);

export const EndpointResyncPayloadSchema = z.object({
  endpointIds: z.array(endpointId).max(4096),
  reason: z.enum(["overflow", "reattached"]),
});

export const EndpointReconcilePayloadSchema = z.object({
  endpointIds: z.array(endpointId).max(4096),
});

export const EndpointAssistantPayloadSchema = z.object({
  endpoints: z
    .array(
      z.object({
        endpointId,
        projectId: z.string().min(1).max(256).nullable(),
        live: z.boolean(),
      })
    )
    .max(4096),
});

export const EndpointAgentActivityPayloadSchema = z.object({
  endpoints: z
    .array(
      z.object({
        endpointId,
        projectId: z.string().min(1).max(256).nullable(),
        active: z.boolean(),
      })
    )
    .max(4096),
});

export const EndpointResidencyPayloadSchema = z.object({
  endpoints: z
    .array(
      z.object({
        endpointId,
        projectId: z.string().min(1).max(256).nullable(),
        keepResident: z.boolean(),
      })
    )
    .max(4096),
});

export const EndpointMcpBindingPayloadSchema = z.object({
  endpoints: z
    .array(
      z.object({
        endpointId,
        projectId: z.string().min(1).max(256).nullable(),
        liveBinding: z.boolean(),
      })
    )
    .max(4096),
});

export {
  MAX_SSH_ANSWER_KEY_BYTES,
  MAX_SSH_HOST_KEYS_PER_LISTENER,
  MAX_SSH_LISTEN_ADDRESS_LENGTH,
  MAX_SSH_LISTEN_ADDRESSES,
  MAX_SSH_LISTENERS,
  MAX_SSH_PATH_LENGTH,
  SshHostKeyFileSchema,
  SshHostKeyGapSchema,
  SshHostKeysAnswerSchema,
  SshListenerGapSchema,
  SshListenerReadingSchema,
  type SshHostKeyFile,
  type SshHostKeyGap,
  type SshHostKeysAnswer,
  type SshListenerGap,
  type SshListenerReading,
} from "../../../shared/types/hostSshHostKeys.js";
