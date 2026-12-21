import net from "node:net";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { z } from "zod";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import { getProjectSurfaceRefusals } from "./plugin/PluginSurfaceRegistry.js";
import {
  getCliSocketPath,
  getCliControlFilePath,
  writeCliControlFile,
  removeCliControlFile,
} from "../../shared/utils/cliSocketPath.js";
import {
  AgentSettingsGetParamsSchema,
  AgentSettingsPatchParamsSchema,
  applyAgentSettingsPatch,
  assertKnownAgent,
  describeAgentEntry,
  type AgentSettingsGetParams,
  type AgentSettingsPatchParams,
} from "./plugin/cliAgentSettings.js";
import type { CliAgentSettings } from "../../shared/types/pluginCli.js";
import type { PluginInstallExpectation, PluginInstallOptions } from "../../shared/types/plugin.js";

/**
 * Local control socket that lets the `daintree-plugin` CLI drive a running
 * Daintree instance for `install` / `uninstall` (F32), the dev loop, and a
 * bounded slice of agent settings (#18547). The CLI connects over a
 * Unix domain socket (`~/.daintree/cli.sock`) or a Windows named pipe
 * (`\\.\pipe\daintree-cli-<random>`) and exchanges newline-delimited JSON frames:
 *
 *   request:  { "id": <string|number>, "method": <string>, "params"?: <object>, "token": <string> }
 *   response: { "id": <id>, "result": <value> }  |  { "id": <id>, "error": { "message": <string> } }
 *
 * Every frame must carry the per-launch `token` the host advertises in its
 * control-discovery file (#10518). The 0700 socket dir already limits the Unix
 * socket to the same user, but a same-user process is exactly the attacker the
 * token raises the bar against, and on Windows the named pipe's default ACL is
 * broad — the token (readable only from the user-owned control file) is what
 * authenticates the peer there. Validated with `timingSafeEqual` before any
 * method dispatches; an unauthenticated frame gets an error and the socket is
 * destroyed.
 *
 * Every CLI install/uninstall routes through the SAME handler functions the IPC
 * surface uses, so the path/magic-byte/`.dntr` guards and the scoped-name check
 * are never re-implemented or bypassed. The server only binds after the plugin
 * service has finished initializing — a `plugin.install` arriving mid-activation
 * would otherwise race the load path.
 */

const MAX_FRAME_BYTES = 64 * 1024;

/** Request envelope. `params` shape is validated per-method; `token` is the auth gate. */
const RequestSchema = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.string().min(1),
  params: z.unknown().optional(),
  token: z.string().optional(),
});

const InstallParamsSchema = z
  .object({
    path: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
  })
  // Exactly one source: both-present silently preferred 'url' before, which
  // hid a caller bug. Reject the ambiguous frame at the boundary instead.
  .refine((p) => Boolean(p.path) !== Boolean(p.url), {
    message: "install requires exactly one of 'path' or 'url'",
  });

// A separate method rather than an extra `install` param: Zod strips unknown
// keys, so an older Daintree would drop the digest and install unverified. An
// unknown method fails instead, and the CLI never falls back (#16342).
const VerifiedInstallParamsSchema = z
  .object({
    path: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, "sha256 must be 64 hex characters")
      .transform((hex) => hex.toLowerCase()),
  })
  .refine((p) => Boolean(p.path) !== Boolean(p.url), {
    message: "install requires exactly one of 'path' or 'url'",
  });

const UninstallParamsSchema = z.object({
  pluginId: z.string().min(1),
  deleteSettings: z.boolean().optional(),
});

const DevParamsSchema = z.object({
  pluginId: z.string().min(1),
});

// `sessionId` is optional: a CLI older than #15616 sends only the plugin id.
const DevSessionParamsSchema = DevParamsSchema.extend({
  sessionId: z.string().min(1).optional(),
});

export interface PluginCliServerHandlers {
  install: (params: { path?: string; url?: string }) => Promise<unknown>;
  /**
   * A fresh install held to `sha256`, a lowercase hex digest: refused unless the
   * archive matches it, and refused if the plugin is already installed.
   */
  installVerified: (params: { path?: string; url?: string; sha256: string }) => Promise<unknown>;
  uninstall: (params: { pluginId: string; deleteSettings?: boolean }) => Promise<void>;
  /** Load + activate a dev plugin the CLI symlinked into the plugins root. */
  devStart: (params: { pluginId: string; sessionId?: string }) => Promise<void>;
  /** Unload a dev plugin when the CLI's `dev` session stops. */
  devStop: (params: { pluginId: string; sessionId?: string }) => Promise<void>;
  /**
   * The dev plugin's perf snapshot (`PluginPerfSnapshot`), or `null` when it is
   * not loaded. Polled by `daintree-plugin dev` to show measurements against
   * budgets; each poll keeps worker memory sampling alive.
   */
  devMetrics: (params: { pluginId: string }) => Promise<unknown>;
  /**
   * Trust and per-directory state for one project's committed plugins (#12214).
   * Read-only, and the only way `daintree-plugin doctor` can report the state
   * Daintree actually computed rather than one it guessed: trust lives in
   * Daintree's own store, never in the repository, so there is nothing on disk
   * for an offline check to read.
   */
  projectStatus: (params: { projectRoot: string }) => Promise<unknown>;
  /** One agent's user presets and launch env vars, by name and never by value (#18547). */
  agentSettingsGet: (params: AgentSettingsGetParams) => Promise<CliAgentSettings>;
  /** Change only those, live in every view, and answer with what the agent has now. */
  agentSettingsPatch: (params: AgentSettingsPatchParams) => Promise<CliAgentSettings>;
}

/**
 * Route a verified CLI install with its digest binding attached. Kept apart from
 * the production wiring so a test can prove the binding reaches both routes: a
 * dropped `expected` here would install unchecked bytes with nothing to notice.
 */
export function verifiedInstall(
  { path: installPath, url, sha256 }: { path?: string; url?: string; sha256: string },
  routes: {
    fromUrl: (
      url: string,
      jobId: undefined,
      expected: PluginInstallExpectation
    ) => Promise<unknown>;
    fromPath: (path: string, opts: PluginInstallOptions) => Promise<unknown>;
  }
): Promise<unknown> {
  const expected: PluginInstallExpectation = { kind: "install", archiveHash: sha256 };
  if (url) return routes.fromUrl(url, undefined, expected);
  if (installPath) return routes.fromPath(installPath, { expected });
  return Promise.reject(new Error("install requires exactly one of 'path' or 'url'"));
}

export interface PluginCliServerConfig {
  socketPath: string;
  /** Resolves once the host is ready to accept install/uninstall calls. */
  waitForReady: () => Promise<void>;
  handlers: PluginCliServerHandlers;
  /**
   * Where to write the control-discovery file (socket path + auth token).
   * Defaults to {@link getCliControlFilePath}; tests point it at a temp file so
   * they never clobber the real `~/.daintree/cli-control.json`.
   */
  controlFilePath?: string;
  /**
   * Per-launch auth token clients must echo on every frame. Defaults to a fresh
   * 256-bit random hex string; injectable so tests can assert the auth gate.
   */
  authToken?: string;
}

export interface PluginCliServer {
  listen: () => Promise<void>;
  close: () => Promise<void>;
  readonly socketPath: string;
  /** The token a client must present on every frame (advertised via the control file). */
  readonly authToken: string;
}

// Re-exported from `shared/utils/cliSocketPath.ts` so the host and the
// `daintree-plugin` CLI client resolve the control socket from a single source
// of truth rather than two byte-for-byte copies that drift.
export { getCliSocketPath };

/** A refusal an author can read; Zod's message names fields and types, never values. */
function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params ?? {});
  if (!parsed.success) throw new Error(`Invalid parameters:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** True for filesystem-backed sockets (everything but Windows named pipes). */
function isFileSocket(socketPath: string): boolean {
  return process.platform !== "win32" && !socketPath.startsWith("\\\\");
}

function writeResponse(socket: net.Socket, payload: Record<string, unknown>): void {
  if (socket.destroyed) return;
  try {
    socket.write(JSON.stringify(payload) + "\n");
  } catch {
    // Client vanished mid-write — nothing to recover, the connection is dead.
  }
}

/**
 * Constant-time token comparison. Rejects a missing/empty token up front and
 * length-guards before `timingSafeEqual` (which throws on unequal-length
 * buffers) — the length check is not itself a timing leak since the token length
 * is fixed and public.
 */
function tokenIsValid(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Create (but do not yet bind) a CLI control server. `listen()` awaits
 * `waitForReady()` before binding so no request is serviced before the host
 * can honor it; `close()` tears the socket down and removes the on-disk file.
 */
export function createPluginCliServer(config: PluginCliServerConfig): PluginCliServer {
  const { socketPath, waitForReady, handlers } = config;
  const controlFilePath = config.controlFilePath ?? getCliControlFilePath();
  const authToken = config.authToken ?? crypto.randomBytes(32).toString("hex");

  const ProjectStatusParamsSchema = z.object({ projectRoot: z.string().min(1) });

  async function dispatchMethod(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "plugin.ping":
        return { status: "ok", pid: process.pid };
      case "plugin.install": {
        const p = InstallParamsSchema.parse(params ?? {});
        return handlers.install(p);
      }
      case "plugin.install.verified": {
        const p = VerifiedInstallParamsSchema.parse(params ?? {});
        return handlers.installVerified(p);
      }
      case "plugin.uninstall": {
        const p = UninstallParamsSchema.parse(params ?? {});
        await handlers.uninstall(p);
        return { status: "ok" };
      }
      case "plugin.dev.start": {
        const p = DevSessionParamsSchema.parse(params ?? {});
        await handlers.devStart(p);
        return { status: "ok" };
      }
      case "plugin.dev.stop": {
        const p = DevSessionParamsSchema.parse(params ?? {});
        await handlers.devStop(p);
        return { status: "ok" };
      }
      case "plugin.dev.metrics": {
        const p = DevParamsSchema.parse(params ?? {});
        return { snapshot: (await handlers.devMetrics(p)) ?? null };
      }
      case "plugin.project.status": {
        const p = ProjectStatusParamsSchema.parse(params ?? {});
        return handlers.projectStatus(p);
      }
      case "plugin.agentSettings.get":
        return handlers.agentSettingsGet(parseParams(AgentSettingsGetParamsSchema, params));
      case "plugin.agentSettings.patch":
        return handlers.agentSettingsPatch(parseParams(AgentSettingsPatchParamsSchema, params));
      default:
        throw new Error(`Unknown method: ${method}`);
    }
  }

  async function dispatchFrame(
    socket: net.Socket,
    line: string,
    conn: { terminated: boolean }
  ): Promise<void> {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(socket, { id: null, error: { message: "Malformed JSON request" } });
      return;
    }

    const req = RequestSchema.safeParse(parsed);
    if (!req.success) {
      writeResponse(socket, { id: null, error: { message: "Invalid request shape" } });
      return;
    }

    const { id, method, params, token } = req.data;

    // Authenticate before dispatching anything (#10518). An unauthenticated peer
    // gets a single error frame, then the connection is closed — no method (not
    // even plugin.ping) runs. `conn.terminated` makes the data loop drop every
    // subsequent frame on this connection so it genuinely can't be probed
    // frame-by-frame (the auth check above is synchronous, so the flag is set
    // before the data loop inspects it). `end()` (not `destroy()`) flushes the
    // error frame before the FIN so the client sees why it was rejected.
    if (!tokenIsValid(token, authToken)) {
      conn.terminated = true;
      writeResponse(socket, { id, error: { message: "Unauthorized: invalid or missing token" } });
      socket.end();
      return;
    }

    try {
      const result = await dispatchMethod(method, params);
      writeResponse(socket, { id, result });
    } catch (err) {
      writeResponse(socket, {
        id,
        error: { message: formatErrorMessage(err, "Plugin CLI request failed") },
      });
    }
  }

  function handleConnection(socket: net.Socket): void {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let overflowed = false;
    // Flipped synchronously by dispatchFrame on an auth failure so no further
    // frame on this connection is ever processed.
    const conn = { terminated: false };

    socket.on("data", (chunk: string) => {
      if (overflowed || conn.terminated) return;
      buffer += chunk;
      if (buffer.length > MAX_FRAME_BYTES) {
        overflowed = true;
        writeResponse(socket, { id: null, error: { message: "Request exceeds size limit" } });
        socket.destroy();
        return;
      }
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const frame = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        // Fire concurrently — each response carries its own id so the client
        // matches replies; install/uninstall serialize on the plugin lock.
        void dispatchFrame(socket, frame, conn);
        // The auth check inside dispatchFrame runs synchronously, so an auth
        // failure on this frame has already set `terminated` — stop draining.
        if (conn.terminated) return;
        newlineIndex = buffer.indexOf("\n");
      }
    });

    // A client that disconnects (or errors) mid-request is normal; swallow so
    // it can't crash the host.
    socket.on("error", () => {});
  }

  let server: net.Server | null = null;
  const openSockets = new Set<net.Socket>();

  async function listen(): Promise<void> {
    if (server) return;
    await waitForReady();

    const fileSocket = isFileSocket(socketPath);
    if (fileSocket) {
      // Lock the control channel to the owning user: it dispatches plugin
      // install/uninstall (arbitrary path/URL) straight to the trust-gated host
      // handlers with no peer-credential check, and plugins run in-process in
      // the host's trust model. 0700 dir / 0600 socket keep other local users
      // off the socket on shared Unix hosts.
      await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      // Remove any stale socket left by a crashed prior run; otherwise listen()
      // fails with EADDRINUSE on a file that no process is bound to.
      await fs.rm(socketPath, { force: true }).catch(() => {});
    }

    const srv = net.createServer(handleConnection);
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      srv.once("error", onError);
      srv.listen(socketPath, () => {
        srv.off("error", onError);
        resolve();
      });
    });
    if (fileSocket) {
      await fs.chmod(socketPath, 0o600);
    }
    // Advertise the bound path + auth token only after the socket is live, so a
    // racing CLI never reads a control file pointing at a not-yet-listening
    // endpoint. The file itself is written owner-only (0700 dir / 0600 file).
    await writeCliControlFile(controlFilePath, { socketPath, token: authToken });
    server = srv;
  }

  async function close(): Promise<void> {
    const srv = server;
    server = null;
    if (!srv) return;
    // Drop any half-open client connections so `server.close()` resolves
    // promptly instead of waiting on a client that never sent a full frame.
    for (const socket of openSockets) {
      socket.destroy();
    }
    openSockets.clear();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    // Remove the discovery file first so a CLI started during teardown sees
    // "not running" instead of dialing a dead socket — but only if it's still
    // ours (a concurrent instance may have taken over the file).
    await removeCliControlFile(controlFilePath, authToken);
    if (isFileSocket(socketPath)) {
      await fs.rm(socketPath, { force: true }).catch(() => {});
    }
  }

  return { listen, close, socketPath, authToken };
}

// ── Process-wide singleton wiring ──────────────────────────────────────────

let singleton: PluginCliServer | null = null;

/**
 * Start the CLI control server for this app instance. Idempotent. Wires the
 * real socket path, gates binding behind `pluginService.waitForCatalog()`, and
 * routes install/uninstall through the existing IPC handler trust gates.
 */
export async function startPluginCliServer(): Promise<void> {
  if (singleton) return;
  const { pluginService } = await import("./PluginService.js");
  const { handleInstall, handleInstallFromPath, handleInstallFromUrl, handleUninstall } =
    await import("../ipc/handlers/plugin.js");

  // On Windows the named pipe can't carry a restrictive DACL from pure node, so
  // its default ACL is broad. Randomize the pipe name per launch (#10518) so it
  // isn't a fixed, predictable target; the CLI discovers the real name from the
  // control file rather than hardcoding it. The token gate is still the actual
  // authentication. An explicit DAINTREE_CLI_SOCKET override is honored as-is.
  const socketPath =
    process.platform === "win32" && !process.env.DAINTREE_CLI_SOCKET
      ? `\\\\.\\pipe\\daintree-cli-${crypto.randomUUID()}`
      : getCliSocketPath();

  const server = createPluginCliServer({
    socketPath,
    waitForReady: () => pluginService.waitForCatalog(),
    handlers: {
      install: ({ path: installPath, url }) => {
        // Schema guarantees exactly one source; these branches are defensive.
        if (url) return handleInstallFromUrl(url);
        if (installPath) return handleInstallFromPath(installPath);
        return Promise.reject(new Error("install requires exactly one of 'path' or 'url'"));
      },
      installVerified: (params) =>
        verifiedInstall(params, { fromUrl: handleInstallFromUrl, fromPath: handleInstall }),
      uninstall: ({ pluginId, deleteSettings }) => handleUninstall(pluginId, deleteSettings),
      devStart: ({ pluginId, sessionId }) => pluginService.loadDevPlugin(pluginId, sessionId),
      devStop: ({ pluginId, sessionId }) => pluginService.stopDevSession(pluginId, sessionId),
      devMetrics: async ({ pluginId }) => {
        pluginService.metrics.leaseSampling();
        return pluginService.metrics.getSnapshot(pluginId);
      },
      projectStatus: async ({ projectRoot }) => {
        const { projectStore } = await import("./ProjectStore.js");
        const normalized = path.resolve(projectRoot);
        const project = projectStore
          .getAllProjects()
          .find((row) => path.resolve(row.path) === normalized);
        // A path Daintree has never opened is a legitimate answer, not an
        // error: the author may be checking a clone before adding it.
        if (!project) {
          return { known: false, projectId: null, trust: null, plugins: [], surfaceRefusals: [] };
        }
        return {
          known: true,
          projectId: project.id,
          trust: pluginService.getProjectPluginTrustState(project.id),
          plugins: pluginService.listProjectPlugins(project.id),
          // Slot claims the host refused, by plugin instance key, so `doctor`
          // can tell an author why a surface they declared isn't showing.
          surfaceRefusals: getProjectSurfaceRefusals(project.id),
        };
      },
      agentSettingsGet: async ({ agentId }) => {
        const { store } = await import("../store.js");
        assertKnownAgent(agentId);
        return describeAgentEntry(agentId, store.get("agentSettings")?.agents?.[agentId]);
      },
      agentSettingsPatch: async (patch) => {
        const { writeAgentEntry } = await import("../ipc/handlers/ai.js");
        const { agentId } = patch;
        assertKnownAgent(agentId);
        // The switch that arms panes is the person's alone (#17912), as it is
        // for a write that comes over MCP.
        const saved = writeAgentEntry(agentId, (entry) => applyAgentSettingsPatch(entry, patch), {
          lockContinueAtLimitReset: true,
        });
        return describeAgentEntry(agentId, saved.agents[agentId]);
      },
    },
  });
  // Only claim the singleton once the socket is actually bound — if listen()
  // throws (EADDRINUSE, permissions), a later retry must not be blocked by a
  // dead reference.
  await server.listen();
  singleton = server;
}

/** Stop the singleton CLI control server (best-effort). */
export async function stopPluginCliServer(): Promise<void> {
  const server = singleton;
  singleton = null;
  if (!server) return;
  await server.close();
}
