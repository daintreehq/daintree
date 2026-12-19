import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { app } from "electron";
import { resilientAtomicWriteFile, resilientUnlink } from "../utils/fs.js";
import type { DaintreeMcpTier } from "../../shared/types/project.js";
import type { PaneWorkspaceBinding } from "./mcp-server/shared.js";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import {
  pluginMcpGrantRegistry,
  type PluginMcpGrantRegistry,
} from "./pluginAgentMcp/grantRegistry.js";
import { createLogger } from "../utils/logger.js";
import { pluginMcpRoutePath, type AgentMcpToolScope } from "./pluginAgentMcp/types.js";
import { RESERVED_PLUGIN_SERVER_KEYS } from "./pluginAgentMcp/serverKeys.js";
import type { LaunchMcpInjection } from "../../shared/config/launchMcp.js";
import { MCP_CONFIRMABLE_CALL_MAX_MS } from "../../shared/config/mcpConfirmWindow.js";
import { buildMcpServerUrl } from "../../shared/config/mcpClientConfigs.js";
import {
  LAUNCH_MCP_FILE_EXTENSIONS,
  LAUNCH_MCP_FILE_PLACEHOLDER,
  launchMcpFileExtension,
  renderLaunchMcp,
  type LaunchMcpFileExtension,
  type LaunchMcpServer,
} from "./launchMcp/renderLaunchMcp.js";
import { resolveLaunchMcpBase } from "./launchMcp/resolveLaunchMcpBase.js";

const CLAUDE_INJECTION: LaunchMcpInjection = { format: "claude-mcp-config" };
const logger = createLogger("main:PluginAgentMcp");

const PANE_CONFIG_DIR_NAME = "mcp-pane-configs";
const MCP_SERVER_KEY = "daintree";
const DAINTREE_MCP_TOKEN_ENV = "DAINTREE_MCP_TOKEN";
// Plugin bearers never share the orchestration bearer's name: that one also
// marks a help-session launch in the spawn path.
const PLUGIN_MCP_TOKEN_ENV_PREFIX = "DAINTREE_PLUGIN_MCP_TOKEN_";
// `/mcp/decisions` (#16011). Its own key, path and bearer name: the Decisions
// bearer is never one the control surface or a plugin route would accept.
const DECISIONS_SERVER_KEY = "daintree-decisions";
const DECISIONS_MCP_PATH = "/mcp/decisions";
const DECISIONS_MCP_TOKEN_ENV = "DAINTREE_DECISIONS_MCP_TOKEN";

interface PaneRecord {
  /** Null for a format that hands the agent everything through args and env. */
  configPath: string | null;
  /** Null when the tier is "off" and the file carries plugin entries only. */
  token: string | null;
  /** The pane's Decisions bearer; null when the launch got no Decisions entry. */
  decisionsToken: string | null;
  /** The launch's ownership principal, shared by both bearers; null with neither. */
  principal: string | null;
  tier: DaintreeMcpTier;
}

/** What a Decisions bearer was minted for: the pane, its launch's principal and project. */
export interface DecisionsPaneBearer {
  paneId: string;
  principal: string;
  workspaceId: string;
}

interface TokenRecord {
  paneId: string;
  tier: DaintreeMcpTier;
  // The identity MCP resource ownership is held under for this bearer
  // (#12487). Minted per token rather than derived from the pane id, so a
  // relaunch's fresh bearer starts owning nothing even if a revocation were
  // ever missed.
  ownershipPrincipal: string;
  // Launch-workspace binding for an agent pane (#12486). Stored on the token
  // record so that `revokePaneConfig` (PTY exit / spawn failure) tears it down
  // for free.
  workspaceBinding?: PaneWorkspaceBinding;
}

/** What the MCP server needs to know about a pane before handing it a terminal (#12490). */
export interface OrchestratorPaneIdentity {
  principalId: string;
  tier: DaintreeMcpTier;
  /** The workspace the pane's MCP calls land in, when its launch bound one (#12486). */
  workspaceId?: string;
}

/** One plugin's MCP server for a launch: its key (`pluginServerKeysFor`) and what it reaches. */
export interface PanePluginServer {
  readonly pluginInstanceId: string;
  readonly serverKey: string;
  readonly scope: AgentMcpToolScope;
}

export interface PreparePanePluginServers {
  projectId: string;
  servers: readonly PanePluginServer[];
  launchAgentIdHint?: string;
  /**
   * Re-checked for each server immediately before its grant is minted, with no
   * await in between. The list was resolved before this call's awaits; a
   * plugin unloaded or its access reduced meanwhile must not come back as a
   * grant the unload or revocation sweep never saw.
   */
  isEligible?: (server: PanePluginServer) => boolean;
  /** The launch is a Daintree Assistant session's: its grants answer to the Assistant's access too. */
  consumer?: "assistant";
}

/** A launch handed `/mcp/decisions` (#16012), and the project its questions belong to. */
export interface PreparePaneDecisions {
  workspaceId: string;
}

export interface PreparePaneConfigParams {
  paneId: string;
  port: number;
  /** "off" writes no Daintree entry and registers no pane token; only valid alongside plugin or Decisions servers. */
  tier: DaintreeMcpTier;
  /** Plugins with agent access in this project, each given its own grant and server entry. */
  plugin?: PreparePanePluginServers;
  /**
   * Adds the `daintree-decisions` entry with a bearer of its own, whatever the
   * tier. That bearer authorises `/mcp/decisions` alone: the control surface
   * and the plugin routes never accept it.
   */
  decisions?: PreparePaneDecisions;
  /** The launching agent's dialect; Claude's `--mcp-config` file when omitted. */
  injection?: LaunchMcpInjection;
  /** The env the agent will inherit, for formats that must carry an existing value forward. */
  inheritedEnv?: Readonly<Record<string, string | undefined>>;
  /** The agent's working directory, for a relative path in `inheritedEnv`. */
  cwd?: string;
}

export interface PreparedPaneConfig {
  /** The 0600 file written for this launch, or null when the format needs none. */
  configPath: string | null;
  /** The Daintree orchestration bearer, or null when no Daintree entry was written. */
  token: string | null;
  /** The Decisions bearer, or null when no Decisions entry was written. */
  decisionsToken: string | null;
  /** Server keys of the plugin entries written, one per grant minted. */
  pluginServerKeys: string[];
  /** Args to append to the agent command, unquoted, file path already substituted. */
  args: string[];
  /** Env to merge into the PTY spawn env. */
  env: Record<string, string>;
}

/** What a call without plugin servers gets back: always carries the Daintree entry. */
export interface PreparedDaintreePaneConfig extends PreparedPaneConfig {
  token: string;
}

async function unlinkPaneFile(file: string): Promise<void> {
  try {
    await resilientUnlink(file);
  } catch (err) {
    const code =
      err != null && typeof err === "object" && "code" in err
        ? (err as NodeJS.ErrnoException).code
        : undefined;
    if (code !== "ENOENT") console.error("[MCP] Failed to delete pane config:", err);
  }
}

export class McpPaneConfigService {
  private records = new Map<string, PaneRecord>();
  private tokens = new Map<string, TokenRecord>();
  // Kept apart from `tokens`, which the control surface's auth reads.
  private decisionsTokens = new Map<string, DecisionsPaneBearer>();
  // Every pane this service has minted plugin grants for and not yet revoked,
  // including one whose file write failed, so `revokeAll` reaches them all.
  private grantedPanes = new Set<string>();
  // The live preparation attempt per pane. Revocation deletes the entry and a
  // newer preparation replaces it, so an attempt that finds itself no longer
  // current knows its grants may be gone or no longer its own, and must neither
  // publish a record nor roll back what now belongs to its successor.
  private attempts = new Map<string, number>();
  private nextAttempt = 0;
  // Preparations for one pane run one at a time. Interleaved, an older one
  // could finish its atomic write after a newer one published, leaving the
  // newer launch's file holding the older launch's (revoked) bearers.
  private prepareChains = new Map<string, Promise<unknown>>();
  private ownershipPrincipalRevokedListener: ((principal: string) => void) | null = null;

  constructor(private readonly pluginGrants: PluginMcpGrantRegistry = pluginMcpGrantRegistry) {}

  private get baseDir(): string {
    return path.join(app.getPath("userData"), PANE_CONFIG_DIR_NAME);
  }

  private configPathFor(paneId: string, extension: LaunchMcpFileExtension = ".json"): string {
    const baseDir = this.baseDir;
    const candidate = path.join(baseDir, `${paneId}${extension}`);
    // Defense in depth: paneIds are normally crypto.randomUUID(), but the
    // callers' schemas allow arbitrary strings. Require the resulting file to
    // be a direct child of the base dir — rejects `../escape`, `subdir/leak`,
    // and similar.
    if (path.dirname(candidate) !== baseDir) {
      throw new Error(`Invalid paneId: ${paneId}`);
    }
    return candidate;
  }

  /**
   * Mint the pane's MCP wiring and render it in the launching agent's dialect:
   * the Daintree orchestration entry (unless the tier is "off"), one
   * Streamable HTTP entry per plugin with agent access, each with its own
   * freshly minted grant, and the Decisions entry when asked for. Formats that
   * need a file get one, written 0600 under userData; the rest come back as
   * args and env for the spawn.
   *
   * Returns null when the tier is "off", Decisions wasn't asked for and no
   * plugin grant could be minted: there is nothing to hand the agent, so
   * nothing is written. Any grant minted here is revoked again before a
   * failure propagates.
   */
  preparePaneConfig(
    params: PreparePaneConfigParams & { plugin?: undefined; decisions?: undefined }
  ): Promise<PreparedDaintreePaneConfig>;
  preparePaneConfig(
    params: PreparePaneConfigParams & { decisions: PreparePaneDecisions }
  ): Promise<PreparedPaneConfig>;
  preparePaneConfig(params: PreparePaneConfigParams): Promise<PreparedPaneConfig | null>;
  preparePaneConfig(params: PreparePaneConfigParams): Promise<PreparedPaneConfig | null> {
    const prior = this.prepareChains.get(params.paneId) ?? Promise.resolve();
    const run = prior.catch(() => {}).then(() => this.prepareExclusive(params));
    const tail = run.catch(() => {});
    this.prepareChains.set(params.paneId, tail);
    void tail.then(() => {
      if (this.prepareChains.get(params.paneId) === tail) this.prepareChains.delete(params.paneId);
    });
    return run;
  }

  private async prepareExclusive({
    paneId,
    port,
    tier,
    plugin,
    decisions,
    injection = CLAUDE_INJECTION,
    inheritedEnv = {},
    cwd,
  }: PreparePaneConfigParams): Promise<PreparedPaneConfig | null> {
    if (!paneId) {
      throw new Error("paneId is required");
    }
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid MCP port: ${port}`);
    }
    const pluginServerList = plugin?.servers ?? [];
    if (tier === "off" && pluginServerList.length === 0 && decisions === undefined) {
      throw new Error(
        'preparePaneConfig should not be called with tier "off" and no plugin servers'
      );
    }
    // Validate paneId early — configPathFor throws on traversal attempts.
    const configPath = this.configPathFor(paneId, launchMcpFileExtension(injection.format));

    // Also revokes every plugin grant a previous launch of this pane id held,
    // so a restart never leaves the old launch's credentials live.
    await this.revokePaneConfig(paneId, "relaunched");
    const attempt = ++this.nextAttempt;
    this.attempts.set(paneId, attempt);
    const isCurrent = () => this.attempts.get(paneId) === attempt;
    const hasSuccessor = () => this.attempts.has(paneId) && !isCurrent();

    await fs.mkdir(this.baseDir, { recursive: true });
    if (process.platform !== "win32") {
      await fs.chmod(this.baseDir, 0o700).catch((err) => {
        console.error("[MCP] Failed to chmod pane config directory:", err);
      });
    }

    // Read before anything is minted, like every other await here. A base that
    // cannot be carried forward fails the preparation, and the launch goes on
    // without Daintree's servers instead of hiding the user's configuration.
    let base: Awaited<ReturnType<typeof resolveLaunchMcpBase>>;
    try {
      base = await resolveLaunchMcpBase(injection, inheritedEnv, {
        ...(cwd !== undefined ? { cwd } : {}),
        managedDir: this.baseDir,
      });
    } catch (err) {
      if (isCurrent()) this.attempts.delete(paneId);
      throw err;
    }

    // A revocation with no successor is the previous launch's exit landing
    // late. Before anything is minted it costs nothing, so re-claim the pane
    // and carry on, as this path always has.
    if (hasSuccessor()) {
      throw new Error(`Pane config for ${paneId} was superseded while preparing`);
    }
    this.attempts.set(paneId, attempt);

    const token = tier === "off" ? null : randomUUID();
    const pluginServers = plugin ? this.mintPluginServers(paneId, port, plugin) : [];
    const pluginServerKeys = pluginServers.map((server) => server.key);
    const decisionsToken = decisions !== undefined ? randomUUID() : null;

    if (token === null && pluginServerKeys.length === 0 && decisionsToken === null) {
      this.attempts.delete(paneId);
      return null;
    }

    // Bearers are literals wherever a format carries them: Claude Code's
    // `${VAR}` substitution in `headers` is still broken as of v2.1.83 through
    // v2.1.133 (tested May 2026): placeholders aren't forwarded to the wire
    // (anthropics/claude-code#6204). `claude mcp add`/`remove` also rewrite
    // `${VAR}` to its literal env value (#18692, #57131), which would leak the
    // session bearer to disk — the literal-token path sidesteps that leak
    // class. (#28293 separately drops headers on SSE POSTs regardless of value;
    // neither path fixes it.) Same reason as HelpSessionService.ts. A file is
    // written 0600 under userData and is the only place one lands on disk;
    // formats without a file carry them in the PTY env, never in argv.
    const servers: LaunchMcpServer[] = [
      ...(token !== null
        ? [
            {
              key: MCP_SERVER_KEY,
              url: buildMcpServerUrl(port),
              claudeSseUrl: `http://127.0.0.1:${port}/sse`,
              bearer: token,
              bearerEnvVar: DAINTREE_MCP_TOKEN_ENV,
              // Long enough for a call that waits on the approval dialog.
              toolTimeoutSec: Math.ceil(MCP_CONFIRMABLE_CALL_MAX_MS / 1_000),
            },
          ]
        : []),
      ...pluginServers,
      // Streamable HTTP only, and no long tool timeout: `ask_human` returns
      // once the question is stored, never waiting on the person.
      ...(decisionsToken !== null
        ? [
            {
              key: DECISIONS_SERVER_KEY,
              url: `http://127.0.0.1:${port}${DECISIONS_MCP_PATH}`,
              bearer: decisionsToken,
              bearerEnvVar: DECISIONS_MCP_TOKEN_ENV,
            },
          ]
        : []),
    ];

    let rendered: ReturnType<typeof renderLaunchMcp>;
    try {
      rendered = renderLaunchMcp(injection, servers, base);
      if (rendered.file !== null) {
        await resilientAtomicWriteFile(configPath, rendered.file, "utf-8", { mode: 0o600 });
      }
    } catch (err) {
      if (isCurrent()) {
        this.attempts.delete(paneId);
        this.revokePluginGrants(paneId);
      }
      throw err;
    }
    const writtenPath = rendered.file !== null ? configPath : null;
    const substitute = (value: string) =>
      writtenPath !== null ? value.split(LAUNCH_MCP_FILE_PLACEHOLDER).join(writtenPath) : value;
    const args = rendered.args.map(substitute);
    const env = Object.fromEntries(
      Object.entries(rendered.env).map(([key, value]) => [key, substitute(value)])
    );

    if (hasSuccessor()) {
      // The successor owns the path and whatever grants the pane now holds.
      throw new Error(`Pane config for ${paneId} was superseded while preparing`);
    }
    if (!isCurrent()) {
      // Revoked mid-write. The Daintree token was never registered, so a
      // Daintree-only config is still good and goes ahead as it always has;
      // plugin grants were live and are gone now, so that file would hand the
      // agent dead bearers.
      if (pluginServerKeys.length > 0) {
        if (writtenPath !== null) {
          await resilientUnlink(writtenPath).catch(() => {
            // best-effort cleanup
          });
        }
        throw new Error(`Pane config for ${paneId} was revoked while preparing`);
      }
      this.attempts.set(paneId, attempt);
    }

    // One principal per launch: a question asked through the Decisions bearer
    // belongs to the same run the control bearer acts for.
    const principal = token !== null || decisionsToken !== null ? randomUUID() : null;
    this.records.set(paneId, { configPath: writtenPath, token, decisionsToken, principal, tier });
    if (token !== null && principal !== null) {
      this.tokens.set(token, { paneId, tier, ownershipPrincipal: principal });
    }
    if (decisions !== undefined && decisionsToken !== null && principal !== null) {
      this.decisionsTokens.set(decisionsToken, {
        paneId,
        principal,
        workspaceId: decisions.workspaceId,
      });
    }

    return { configPath: writtenPath, token, decisionsToken, pluginServerKeys, args, env };
  }

  /**
   * Mint one grant per plugin and build its server entry. A plugin the
   * registry refuses (a project plugin bound to another project, a non-project
   * workspace) is skipped rather than failing the launch.
   */
  private mintPluginServers(
    paneId: string,
    port: number,
    { projectId, servers, launchAgentIdHint, isEligible, consumer }: PreparePanePluginServers
  ): LaunchMcpServer[] {
    const seenInstances = new Set<string>();
    const seenKeys = new Set<string>([MCP_SERVER_KEY, ...RESERVED_PLUGIN_SERVER_KEYS]);
    const minted: Array<{ server: PanePluginServer; token: string }> = [];
    for (const server of servers) {
      if (seenInstances.has(server.pluginInstanceId) || seenKeys.has(server.serverKey)) continue;
      seenInstances.add(server.pluginInstanceId);
      seenKeys.add(server.serverKey);
      try {
        if (isEligible && !isEligible(server)) {
          logger.info("Skipped plugin MCP server: no longer eligible at launch", {
            pluginInstanceId: server.pluginInstanceId,
            terminalId: paneId,
          });
          continue;
        }
        const { token } = this.pluginGrants.issue({
          pluginInstanceId: server.pluginInstanceId,
          scope: server.scope,
          serverName: server.serverKey,
          projectId,
          terminalId: paneId,
          ...(launchAgentIdHint !== undefined ? { launchAgentIdHint } : {}),
          ...(consumer !== undefined ? { consumer } : {}),
        });
        this.grantedPanes.add(paneId);
        minted.push({ server, token });
      } catch (err) {
        console.warn(
          `[MCP] Skipping plugin MCP server ${server.pluginInstanceId}:`,
          formatErrorMessage(err, "grant refused")
        );
      }
    }

    // Streamable HTTP only: the plugin route does not serve SSE.
    return minted.map(({ server, token }, i) => ({
      key: server.serverKey,
      url: `http://127.0.0.1:${port}${pluginMcpRoutePath(server.pluginInstanceId)}`,
      bearer: token,
      bearerEnvVar: `${PLUGIN_MCP_TOKEN_ENV_PREFIX}${i + 1}`,
    }));
  }

  private revokePluginGrants(
    paneId: string,
    reason: "terminal-exited" | "relaunched" = "terminal-exited"
  ): void {
    this.grantedPanes.delete(paneId);
    this.pluginGrants.revokeTerminal(paneId, reason);
  }

  /** `reason` labels the plugin grants' revocation; "relaunched" when a new launch of the pane replaces them. */
  async revokePaneConfig(
    paneId: string,
    reason: "terminal-exited" | "relaunched" = "terminal-exited"
  ): Promise<void> {
    // Unconditional, and first: grants are keyed by terminal id in their own
    // registry, so they go even when this pane has no record here (a write that
    // failed, a record already torn down), and before any await so no request
    // can authenticate with them once revocation has started.
    this.attempts.delete(paneId);
    this.revokePluginGrants(paneId, reason);

    const record = this.records.get(paneId);
    if (!record) {
      // Defensive: try to remove a stale file even if no record exists.
      await this.unlinkPaneFiles(paneId);
      return;
    }

    this.records.delete(paneId);
    if (record.token !== null) this.tokens.delete(record.token);
    if (record.decisionsToken !== null) this.decisionsTokens.delete(record.decisionsToken);
    // Same step as the bearers, before any await: from here neither token
    // authenticates, and nothing they created may still be driven through the
    // ownership they earned (#12487).
    if (record.principal !== null) this.notifyOwnershipPrincipalRevoked(record.principal);

    // Only the recorded file when there is one: a sibling under another
    // extension could be a successor's by the time a retried unlink lands. A
    // launch without a file still clears what an earlier launch left behind.
    if (record.configPath !== null) {
      await unlinkPaneFile(record.configPath);
    } else {
      await this.unlinkPaneFiles(paneId);
    }
  }

  /** Best effort: the pane's file under every extension a format writes. */
  private async unlinkPaneFiles(paneId: string): Promise<void> {
    let paths: string[];
    try {
      paths = LAUNCH_MCP_FILE_EXTENSIONS.map((extension) => this.configPathFor(paneId, extension));
    } catch {
      return;
    }
    await Promise.all(paths.map(unlinkPaneFile));
  }

  async revokeAll(): Promise<void> {
    const ids = new Set([...this.records.keys(), ...this.grantedPanes]);
    for (const id of ids) {
      await this.revokePaneConfig(id);
    }
  }

  isValidPaneToken(token: string): boolean {
    if (!token) return false;
    return this.tokens.has(token);
  }

  getTierForToken(token: string): DaintreeMcpTier | undefined {
    if (!token) return undefined;
    return this.tokens.get(token)?.tier;
  }

  /**
   * Resolver consulted at MCP handshake for the principal a pane bearer's
   * resource ownership is held under (#12487), so a session that replaces
   * another with the same bearer keeps authority over what the pane launched.
   * Null once the token is revoked. Covers every pane token, the assistant
   * pane's included: all of them are minted and revoked here.
   */
  getOwnershipPrincipalForToken(token: string): string | null {
    if (!token) return null;
    return this.tokens.get(token)?.ownershipPrincipal ?? null;
  }

  /**
   * The bearer identity of a pane that could be handed a terminal (#12490): an
   * ordinary agent pane holding a live Daintree bearer, minted before its first
   * connection. Null for a pane with no bearer (a shell, an agent launched
   * without Daintree MCP, a revoked token). The tier is reported rather than
   * judged here: whether it can drive a terminal is the
   * MCP server's allowlist to answer.
   */
  getOrchestratorPane(paneId: string): OrchestratorPaneIdentity | null {
    const token = this.records.get(paneId)?.token;
    if (!token) return null;
    const record = this.tokens.get(token);
    if (record === undefined) return null;
    return {
      principalId: record.ownershipPrincipal,
      tier: record.tier,
      ...(record.workspaceBinding !== undefined
        ? { workspaceId: record.workspaceBinding.workspaceId }
        : {}),
    };
  }

  /** Every pane {@link getOrchestratorPane} resolves, for the hand-over menu. */
  listOrchestratorPanes(): Array<{ paneId: string } & OrchestratorPaneIdentity> {
    const panes: Array<{ paneId: string } & OrchestratorPaneIdentity> = [];
    for (const paneId of this.records.keys()) {
      const identity = this.getOrchestratorPane(paneId);
      if (identity !== null) panes.push({ paneId, ...identity });
    }
    return panes;
  }

  /**
   * Resolver consulted at MCP handshake for the terminal a pane bearer was
   * minted for — the pane its terminal notices are typed into. Null once the
   * token is revoked.
   */
  getPaneIdForToken(token: string): string | null {
    if (!token) return null;
    return this.tokens.get(token)?.paneId ?? null;
  }

  /**
   * The pane a Decisions bearer was minted for, for `/mcp/decisions` alone.
   * Null for any other token, a control bearer included, and once revoked.
   */
  getDecisionsBearerForToken(token: string): DecisionsPaneBearer | null {
    if (!token) return null;
    const bearer = this.decisionsTokens.get(token);
    return bearer === undefined ? null : { ...bearer };
  }

  /**
   * The launch's ownership principal, whichever bearers it holds (#16187):
   * the key its notices are held under. Null with neither.
   */
  getLaunchPrincipal(paneId: string): string | null {
    return this.records.get(paneId)?.principal ?? null;
  }

  /** The principal of the pane's current Decisions bearer; null while it holds none. */
  getDecisionsPrincipal(paneId: string): string | null {
    const token = this.records.get(paneId)?.decisionsToken;
    if (!token) return null;
    return this.decisionsTokens.get(token)?.principal ?? null;
  }

  /**
   * Told the principal of every bearer {@link revokePaneConfig} revokes, in
   * the same synchronous step, so the MCP server drops its ownership records
   * before anything can be dispatched under them.
   */
  setOwnershipPrincipalRevokedListener(listener: ((principal: string) => void) | null): void {
    this.ownershipPrincipalRevokedListener = listener;
  }

  private notifyOwnershipPrincipalRevoked(principal: string): void {
    try {
      this.ownershipPrincipalRevokedListener?.(principal);
    } catch (err) {
      // Revocation carries on regardless: the config file still has to go.
      console.error("[MCP] Failed to revoke pane resource ownership:", err);
    }
  }

  /**
   * Bind an ordinary agent pane's token to the workspace it was launched in
   * (#12486), so its MCP session routes there for its whole life instead of
   * following window focus. Called synchronously after `preparePaneConfig`,
   * before the PTY starts, so the CLI's first handshake cannot race ahead of
   * it. No-ops for a token already revoked.
   */
  registerPaneWorkspaceBinding(token: string, binding: PaneWorkspaceBinding): void {
    const record = this.tokens.get(token);
    if (!record) return;
    record.workspaceBinding = {
      workspaceId: binding.workspaceId,
      ...(binding.launchWebContentsId !== undefined
        ? { launchWebContentsId: binding.launchWebContentsId }
        : {}),
      ...(binding.actionContext !== undefined ? { actionContext: binding.actionContext } : {}),
      ...(binding.skipConfirmations === true ? { skipConfirmations: true } : {}),
    };
  }

  /**
   * Resolver consulted at MCP handshake for an ordinary pane's launch
   * workspace. Null for tokens that never registered one — panes launched
   * before a binding could be derived.
   */
  getPaneWorkspaceBindingForToken(token: string): PaneWorkspaceBinding | null {
    if (!token) return null;
    return this.tokens.get(token)?.workspaceBinding ?? null;
  }
}

export const mcpPaneConfigService = new McpPaneConfigService();
