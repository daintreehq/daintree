import { execFileWithTreeKill } from "../utils/execFileWithTreeKill.js";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { z } from "zod";

import {
  PROVIDER_TO_AGENT_ID,
  getEffectiveAgentConfig,
  type AgentModelConfig,
} from "../../shared/config/agentRegistry.js";
import type { ResolvedModelCatalog } from "../../shared/types/ipc/agentCapabilities.js";
import type { AgentCliDetail } from "../../shared/types/ipc/system.js";
import { isAgentLaunchable } from "../../shared/utils/agentAvailability.js";
import { buildNetworkProbeEnv, buildProbeEnv } from "../utils/spawnEnv.js";
import { cliSpawnTarget } from "../utils/windowsCliSpawn.js";
import { parseAgyModelsOutput } from "./antigravityModelList.js";

const execFileAsync = execFileWithTreeKill;

const ModelEntrySchema = z
  .object({
    name: z.string().optional(),
    // `limit.context`, `tool_call` and `modalities` are read lazily as
    // `unknown` at the catalog level so a single unexpected value (e.g.
    // `null`, `"unlimited"`, or any future type) never rejects the entire
    // catalog. `extractRemote` narrows each one before reading it.
    limit: z.object({ context: z.unknown() }).passthrough().optional(),
    tool_call: z.unknown().optional(),
    modalities: z.object({ output: z.unknown() }).passthrough().optional(),
  })
  .passthrough();

const ProviderSchema = z
  .object({
    models: z.record(z.string(), ModelEntrySchema).optional(),
  })
  .passthrough();

const CatalogSchema = z.record(z.string(), ProviderSchema);

type ParsedCatalog = z.infer<typeof CatalogSchema>;

/** Agents whose models never come from models.dev: each answers through its own CLI. */
const MODELS_DEV_SKIPPED_AGENTS: ReadonlySet<string> = new Set(["codex", "antigravity"]);

/**
 * Every mapped provider is persisted, including ones this build never reads:
 * the cache file is shared across app versions, and older builds still resolve
 * Codex from `openai`.
 */
const PERSISTED_PROVIDER_KEYS: readonly string[] = Object.keys(PROVIDER_TO_AGENT_ID);

/**
 * The providers this build resolves from, and so the only ones it validates or
 * keeps in memory. models.dev lists hundreds of providers, and holding all of
 * them cost Main megabytes of heap for the whole session.
 */
const ACTIVE_PROVIDER_KEYS: readonly string[] = PERSISTED_PROVIDER_KEYS.filter(
  (key) => !MODELS_DEV_SKIPPED_AGENTS.has(PROVIDER_TO_AGENT_ID[key]!)
);

interface AgentResolved {
  models: AgentModelConfig[];
  contextWindow: number | null;
}

interface CodexResolved extends AgentResolved {
  upgrades: Record<string, string>;
}

interface CodexCached extends CodexResolved {
  fetchedAt: number;
  /** The CLI copy and version this catalog came from, when both were known. */
  identity: CodexIdentity | null;
}

interface CodexIdentity {
  command: string;
  version: string;
}

/** Bumped when the filtering that shapes the persisted list changes. */
const CODEX_DISK_FORMAT = 1;

const CodexDiskSchema = z.object({
  format: z.literal(CODEX_DISK_FORMAT),
  command: z.string().min(1),
  version: z.string().min(1),
  models: z.array(z.object({ id: z.string().min(1), name: z.string() })),
  contextWindow: z.number().finite().positive().nullable(),
  // Pairs rather than a record, so a `__proto__` slug survives parsing as a key.
  upgrades: z.array(z.tuple([z.string().min(1), z.string().min(1)])),
});

interface AgyListed {
  models: AgentModelConfig[];
  fetchedAt: number;
}

const AgyDiskSchema = z.object({
  fetchedAt: z.number().finite(),
  models: z.array(z.object({ id: z.string().min(1), name: z.string() })).min(1),
});

interface DiskPayload {
  fetchedAt: number;
  raw: unknown;
  /**
   * The provider keys this file was cut down to, whether or not models.dev
   * listed them. Absent in files written before the cut, which hold the whole
   * catalog.
   */
  providers?: unknown;
}

interface CachedCatalog {
  data: ParsedCatalog;
  fetchedAt: number;
  /**
   * False when the source file was cut down without a provider this build
   * reads, so a newer build mapping a new provider isn't held to an older
   * build's cut for a day.
   */
  complete: boolean;
}

interface CatalogDeps {
  /** Override for disk-cache path. Defaults to `app.getPath('userData')/models-catalog.json`. */
  cachePath?: string;
  /** Override for `fetch` (used by tests). Defaults to Electron's `net.fetch`. */
  fetchImpl?: (
    url: string,
    init?: { signal?: AbortSignal; headers?: Record<string, string> }
  ) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }>;
  /** Override for `execFile` (used by tests). Defaults to `node:child_process` execFile. */
  execFileImpl?: typeof execFileAsync;
  /** Override for the codex command name (used by tests). Defaults to `"codex"`. */
  codexCommand?: string;
  /** Override for the Codex catalog disk-cache path. Defaults to `userData/codex-models.json`. */
  codexCachePath?: string;
  /**
   * The version the CLI at `command` reports now, or null when it can't be told.
   * Keys the Codex catalog on disk: `--bundled` is baked into the binary, so a
   * version already seen needs no probe.
   */
  getCliVersion?: (agentId: string, command: string) => Promise<string | null>;
  /** Override for the `agy models` disk-cache path. Defaults to `userData/antigravity-models.json`. */
  antigravityCachePath?: string;
  /**
   * The detected copy of an agent's CLI, so a probe runs the binary a launch
   * would: Electron's PATH often misses `~/.local/bin`, where agy installs.
   * Without it the registry command is run from PATH.
   */
  getCliDetail?: (agentId: string) => Promise<AgentCliDetail | null | undefined>;
}

const CATALOG_URL = "https://models.dev/api.json";
const TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const CODEX_TIMEOUT_MS = 5000;
// `codex debug models --bundled` carries each model's full base instructions;
// by Codex 0.15x it was ~600 KB and still growing, past the old 256 KB cap.
const MAX_CODEX_BUFFER = 4 * 1024 * 1024;
// `agy models` fetches the list over the network before printing it.
const AGY_TIMEOUT_MS = 15_000;
const MAX_AGY_BUFFER = 256 * 1024;
// An offline machine fails every probe; without a pause each catalog read
// would spawn agy and wait on the network again.
const AGY_RETRY_MS = 60_000;
/**
 * Sign-in settings `agy models` needs beside the declared key: ADC
 * (`AGY_ADC_AUTH` and where its credentials and project come from) and the
 * custom endpoint a `GEMINI_API_KEY` may point at, so the list is the one the
 * user's own account sees.
 */
const AGY_PROBE_ENV_KEYS = [
  "AGY_ADC_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_REGION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GEMINI_BASE_URL",
];
// A missing or too-old Codex fails the same way every time; without a pause
// each catalog read would fork it and parse its output again.
const CODEX_RETRY_MS = 5 * 60_000;
/** The exit status clap, Codex's argument parser, gives an unknown subcommand. */
const CLAP_USAGE_EXIT = 2;

/**
 * Resolves agent model lists and context windows at runtime against the
 * unauthenticated `models.dev/api.json` catalog, with a disk-backed
 * stale-while-revalidate cache (24h TTL) and singleflight dedup on the
 * in-flight fetch. Bundled `models[]`/`contextWindow` values from
 * `shared/config/agents/*.ts` remain the offline-safe fallback.
 *
 * Codex has no bundled list at all: its models come from the installed CLI's
 * `codex debug models --bundled`, along with the upgrade pointers that move a
 * retired model onto its successor. Antigravity's come from `agy models`,
 * which asks Google's service, so its last answer is kept on disk and its
 * bundled list only stands in when no answer was ever had.
 *
 * Sources contribute metadata freely, but membership is decided by whichever
 * source actually speaks for the CLI — see {@link authoritativeIds}. models.dev
 * groups by *provider*, so left unchecked it offers image, embedding and
 * legacy models that no coding CLI accepts; entries that reach the union at
 * all must first clear {@link canDriveAgentCli}.
 *
 * Unknown model IDs (and remote/CLI failures) degrade silently per the
 * issue constraint — `console.warn` only, never `notify()`.
 */
export class AgentModelCatalogService {
  private inFlight: Promise<ParsedCatalog | null> | null = null;
  private memCache: CachedCatalog | null = null;
  private codexCache: CodexCached | null = null;
  private codexInFlight: Promise<CodexResolved | null> | null = null;
  private codexRetryAt = 0;
  /** A copy and version whose CLI answered without a usable catalog. */
  private codexUnsupported: CodexIdentity | null = null;
  private agyCache: AgyListed | null = null;
  private agyInFlight: Promise<AgyListed | null> | null = null;
  private agyRetryAt = 0;

  constructor(private readonly deps: CatalogDeps = {}) {}

  /**
   * Resolve the model catalog for a single agent. Always returns a usable
   * shape — falls through to the bundled config when remote + CLI sources
   * are unavailable.
   */
  async getResolvedModels(agentId: string): Promise<ResolvedModelCatalog> {
    const bundled = this.getBundled(agentId);

    // Codex never reads models.dev: its CLI decides membership and names, so the
    // network could only delay a launch waiting on its upgrade pointers.
    const isCodex = agentId === "codex";
    let catalog: ParsedCatalog | null = null;
    if (!MODELS_DEV_SKIPPED_AGENTS.has(agentId)) {
      try {
        catalog = await this.getCatalog();
      } catch (err) {
        // Singleflight wrapper already catches and returns null; this is a
        // defensive guard so a bug in the resolver never throws into IPC.
        console.warn("[AgentModelCatalogService] catalog resolution failed", err);
      }
    }

    const remote = catalog ? this.extractRemote(agentId, catalog) : null;
    const codex = isCodex ? await this.getCodexCatalog() : null;
    const agy = agentId === "antigravity" ? await this.getAntigravityCatalog() : null;
    const cli: AgentResolved | null =
      codex ?? (agy ? { models: agy.models, contextWindow: null } : null);

    const merged = this.merge(bundled, remote, cli, this.authoritativeIds(agentId, bundled, cli));

    let source: ResolvedModelCatalog["source"];
    if (!remote && !cli) {
      source = "bundled";
    } else if (bundled.models.length === 0) {
      source = "remote";
    } else {
      source = "merged";
    }

    return {
      agentId,
      models: merged.models,
      ...(codex ? { modelUpgrades: { ...codex.upgrades } } : {}),
      contextWindow: merged.contextWindow,
      source,
    };
  }

  /**
   * Force a refresh of the remote catalog (bypasses TTL but not singleflight).
   * Used by tests; the IPC surface does not currently expose this.
   */
  clearCache(): void {
    this.memCache = null;
    this.codexCache = null;
    this.codexRetryAt = 0;
    this.codexUnsupported = null;
    this.agyCache = null;
    this.agyRetryAt = 0;
  }

  private getBundled(agentId: string): AgentResolved {
    const cfg = getEffectiveAgentConfig(agentId);
    if (!cfg) return { models: [], contextWindow: null };
    return {
      models: cfg.models ? [...cfg.models] : [],
      contextWindow: cfg.contextWindow ?? null,
    };
  }

  private extractRemote(agentId: string, catalog: ParsedCatalog): AgentResolved | null {
    const providerKey = Object.entries(PROVIDER_TO_AGENT_ID).find(
      ([, mappedAgentId]) => mappedAgentId === agentId
    )?.[0];
    if (!providerKey) return null;

    const provider = catalog[providerKey];
    if (!provider?.models) return null;

    const models: AgentModelConfig[] = [];
    let maxContext = 0;
    for (const [modelId, entry] of Object.entries(provider.models)) {
      const parsed = ModelEntrySchema.safeParse(entry);
      if (!parsed.success) continue;
      // Runs before the context aggregate so an excluded image or embedding
      // entry can't inflate the resolved window either.
      if (!canDriveAgentCli(parsed.data)) continue;
      const name = parsed.data.name ?? modelId;
      const ctx = parsed.data.limit?.context;
      if (typeof ctx === "number" && ctx > maxContext) {
        maxContext = ctx;
      }
      models.push({
        id: modelId,
        name,
        shortLabel: deriveShortLabel(name, modelId),
      });
    }

    if (models.length === 0) return null;
    return { models, contextWindow: maxContext > 0 ? maxContext : null };
  }

  /**
   * The IDs this agent's picker is allowed to offer, in display order, or
   * `null` to keep the plain union of every source.
   *
   * Codex answers only through its own CLI: the live catalog is the binary that
   * will receive `--model`. Without the CLI there is nothing to offer, and the
   * CLI default still launches. Antigravity's CLI decides too when it has
   * answered; until then its bundled list stands. An agent whose
   * bundled list is marked {@link AgentConfig.curatedModels} answers for itself
   * — its own aliases, which never go stale. Everyone else keeps discovering
   * new models from the remote catalog.
   */
  private authoritativeIds(
    agentId: string,
    bundled: AgentResolved,
    cli: AgentResolved | null
  ): string[] | null {
    if (agentId === "codex") return cli ? cli.models.map((m) => m.id) : [];
    if (agentId === "antigravity") return cli ? cli.models.map((m) => m.id) : null;
    const curated = getEffectiveAgentConfig(agentId)?.curatedModels === true;
    return curated && bundled.models.length > 0 ? bundled.models.map((m) => m.id) : null;
  }

  private merge(
    bundled: AgentResolved,
    remote: AgentResolved | null,
    cli: AgentResolved | null,
    authoritativeIds: string[] | null
  ): AgentResolved {
    if (!remote && !cli) return bundled;

    const byId = new Map<string, AgentModelConfig>();
    for (const m of bundled.models) byId.set(m.id, m);
    if (remote) {
      for (const m of remote.models) {
        const existing = byId.get(m.id);
        if (existing) {
          byId.set(m.id, {
            id: existing.id,
            name: m.name || existing.name,
            shortLabel: existing.shortLabel || m.shortLabel,
          });
        } else {
          byId.set(m.id, m);
        }
      }
    }
    if (cli) {
      for (const m of cli.models) {
        const existing = byId.get(m.id);
        if (existing) {
          byId.set(m.id, {
            id: existing.id,
            name: m.name || existing.name,
            shortLabel: existing.shortLabel || m.shortLabel,
          });
        } else {
          byId.set(m.id, m);
        }
      }
    }

    const contextWindow =
      cli?.contextWindow ?? remote?.contextWindow ?? bundled.contextWindow ?? null;

    // Every source contributed metadata; only the authoritative one decides
    // membership and order. Projecting last means a curated entry still picks
    // up a better display name from models.dev without letting models.dev
    // smuggle in IDs the CLI would reject.
    const models = authoritativeIds
      ? authoritativeIds.flatMap((id) => {
          const model = byId.get(id);
          return model ? [model] : [];
        })
      : Array.from(byId.values());

    return { models, contextWindow };
  }

  /**
   * Returns the providers this build resolves from, validated, or null when all
   * sources fail.
   */
  async getCatalog(): Promise<ParsedCatalog | null> {
    if (this.memCache && isFresh(this.memCache)) {
      return this.memCache.data;
    }

    if (this.inFlight) return this.inFlight;

    this.inFlight = this.refreshCatalog()
      .catch((err) => {
        console.warn("[AgentModelCatalogService] catalog refresh failed", err);
        return null;
      })
      .finally(() => {
        this.inFlight = null;
      });

    const fresh = await this.inFlight;
    if (fresh) return fresh;

    // Network failed — fall back to disk if we never warmed memCache yet.
    const disk = await this.readDisk();
    if (disk) {
      this.memCache = disk;
      return disk.data;
    }

    return null;
  }

  private async refreshCatalog(): Promise<ParsedCatalog | null> {
    const disk = await this.readDisk();
    if (disk && isFresh(disk)) {
      this.memCache = disk;
      return disk.data;
    }

    const fetched = await this.fetchRemote();
    if (fetched) {
      this.memCache = { data: fetched.parsed, fetchedAt: fetched.fetchedAt, complete: true };
      if (fetched.persisted) {
        // Best-effort persist; never block the resolver on a write failure.
        void this.writeDisk({
          fetchedAt: fetched.fetchedAt,
          raw: fetched.persisted,
          providers: PERSISTED_PROVIDER_KEYS,
        }).catch((err) => {
          console.warn("[AgentModelCatalogService] disk write failed", err);
        });
      }
      return fetched.parsed;
    }

    // Network failed but we have stale disk data — surface it so callers
    // get something usable; the next call will retry the network.
    if (disk) {
      this.memCache = disk;
      return disk.data;
    }

    return null;
  }

  private async fetchRemote(): Promise<{
    parsed: ParsedCatalog;
    /**
     * The mapped providers out of the response, for the disk cache, or null
     * when one this build doesn't read is malformed: older builds validate
     * every provider in the file, so writing it would cost them a usable
     * stale cache.
     */
    persisted: Record<string, unknown> | null;
    fetchedAt: number;
  } | null> {
    const fetchImpl = this.deps.fetchImpl ?? (await getElectronNetFetch());
    if (!fetchImpl) return null;

    try {
      const res = await fetchImpl(CATALOG_URL, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: "application/json",
          "User-Agent": "Daintree-Electron",
        },
      });
      if (!res.ok) {
        console.warn(`[AgentModelCatalogService] HTTP ${res.status} from ${CATALOG_URL}`);
        return null;
      }
      const raw = await res.json();
      const parsed = parseActiveProviders(raw);
      if (!parsed.success) {
        console.warn("[AgentModelCatalogService] catalog schema rejected", parsed.error);
        return null;
      }
      // Only the picked providers outlive this call; the full response is
      // garbage as soon as it returns.
      const persisted = pickProviders(raw, PERSISTED_PROVIDER_KEYS);
      return {
        parsed: parsed.data,
        persisted: persisted && CatalogSchema.safeParse(persisted).success ? persisted : null,
        fetchedAt: Date.now(),
      };
    } catch (err) {
      console.warn("[AgentModelCatalogService] catalog fetch failed", err);
      return null;
    }
  }

  private async readDisk(): Promise<CachedCatalog | null> {
    const cachePath = await this.resolveCachePath();
    if (!cachePath) return null;
    try {
      const text = await fs.readFile(cachePath, "utf-8");
      const payload = JSON.parse(text) as Partial<DiskPayload>;
      if (typeof payload.fetchedAt !== "number") return null;
      const parsed = parseActiveProviders(payload.raw);
      if (!parsed.success) return null;
      return {
        data: parsed.data,
        fetchedAt: payload.fetchedAt,
        complete: coversActiveProviders(payload.providers),
      };
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") return null;
      console.warn("[AgentModelCatalogService] disk read failed", err);
      return null;
    }
  }

  private async writeDisk(payload: DiskPayload): Promise<void> {
    const cachePath = await this.resolveCachePath();
    if (!cachePath) return;
    const dir = path.dirname(cachePath);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(payload), "utf-8");
  }

  private resolveCachePath(): Promise<string | null> {
    return resolveUserDataFile(this.deps.cachePath, "models-catalog.json");
  }

  /**
   * The last list `agy models` gave, or null when it never answered. Fresh for
   * a day, from memory or disk; past that the CLI is asked again, and its
   * failure keeps the stale list rather than dropping to the bundled one.
   */
  private async getAntigravityCatalog(): Promise<AgyListed | null> {
    if (this.agyCache && isWithinTtl(this.agyCache.fetchedAt)) return this.agyCache;
    // Bounded by the pause itself, so a clock set back can't stretch it.
    const pause = this.agyRetryAt - Date.now();
    if (pause > 0 && pause <= AGY_RETRY_MS) return this.agyCache;
    // Everything up to the fallback lives in the shared promise, so a caller
    // joining a refresh gets the same answer as the one that started it.
    const inFlight = (this.agyInFlight ??= this.refreshAntigravityCatalog()
      .catch((err: unknown) => {
        console.warn("[AgentModelCatalogService] antigravity catalog failed", err);
        return this.agyCache;
      })
      .finally(() => {
        this.agyInFlight = null;
      }));
    return inFlight;
  }

  private async refreshAntigravityCatalog(): Promise<AgyListed | null> {
    const disk = await this.readAgyDisk();
    // The newer of memory and disk (a write can fail after a good probe), held
    // in memory before the probe so nothing the probe does can lose it.
    if (disk && (!this.agyCache || disk.fetchedAt > this.agyCache.fetchedAt)) {
      this.agyCache = disk;
    }
    const known = this.agyCache;
    if (known && isWithinTtl(known.fetchedAt)) return known;

    let listed: AgentModelConfig[] | null = null;
    try {
      listed = await this.fetchAntigravityCatalog();
    } catch (err: unknown) {
      console.warn("[AgentModelCatalogService] antigravity catalog failed", err);
    }
    if (listed) {
      const fresh: AgyListed = { models: listed, fetchedAt: Date.now() };
      this.agyCache = fresh;
      this.agyRetryAt = 0;
      void this.writeAgyDisk(fresh).catch((err) => {
        console.warn("[AgentModelCatalogService] antigravity disk write failed", err);
      });
      return fresh;
    }

    this.agyRetryAt = Date.now() + AGY_RETRY_MS;
    this.agyCache = known;
    return known;
  }

  private async fetchAntigravityCatalog(): Promise<AgentModelConfig[] | null> {
    const config = getEffectiveAgentConfig("antigravity");
    const command = await this.resolveCliCommand("antigravity", config?.command ?? "agy");
    if (!command) return null;
    const exec = this.deps.execFileImpl ?? execFileAsync;
    let output: { stdout: string; stderr: string };
    try {
      const env = buildNetworkProbeEnv([
        ...(config?.account?.kind === "api-key" ? config.account.keyVars : []),
        ...AGY_PROBE_ENV_KEYS,
      ]);
      const target = await cliSpawnTarget(command, ["models"], process.platform, { env });
      output = await exec(target.command, target.args, {
        timeout: AGY_TIMEOUT_MS,
        maxBuffer: MAX_AGY_BUFFER,
        shell: target.shell,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
        windowsHide: true,
        env: { ...env, ...target.env },
      });
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") return null;
      // Offline, signed out, or a timeout: the stale or bundled list stands in.
      console.warn("[AgentModelCatalogService] agy models failed", err);
      return null;
    }

    const rows = parseAgyModelsOutput(output.stdout);
    const listed = rows.length > 0 ? rows : parseAgyModelsOutput(output.stderr);
    if (listed.length === 0) return null;
    return listed.map(({ id, name }) => ({ id, name, shortLabel: deriveShortLabel(name, id) }));
  }

  /**
   * The binary a launch of this agent would run, or null when none can: a
   * chosen copy that is missing runs nothing rather than another copy, and a
   * WSL-only install can't be run from here. Before the first availability
   * check, the registry command from PATH.
   */
  private async resolveCliCommand(agentId: string, command: string): Promise<string | null> {
    if (!this.deps.getCliDetail) return command;
    let detail: AgentCliDetail | null | undefined;
    try {
      detail = await this.deps.getCliDetail(agentId);
    } catch {
      return command;
    }
    if (!detail) return command;
    if (!isAgentLaunchable(detail.state) || detail.via === "wsl") return null;
    if (detail.resolvedPath) return detail.resolvedPath;
    return detail.chosenPath !== undefined ? null : command;
  }

  private async readAgyDisk(): Promise<AgyListed | null> {
    const cachePath = await this.resolveAgyCachePath();
    if (!cachePath) return null;
    try {
      const parsed = AgyDiskSchema.safeParse(JSON.parse(await fs.readFile(cachePath, "utf-8")));
      if (!parsed.success) return null;
      return {
        fetchedAt: parsed.data.fetchedAt,
        models: parsed.data.models.map(({ id, name }) => ({
          id,
          name,
          shortLabel: deriveShortLabel(name, id),
        })),
      };
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") return null;
      console.warn("[AgentModelCatalogService] antigravity disk read failed", err);
      return null;
    }
  }

  private async writeAgyDisk(listed: AgyListed): Promise<void> {
    const cachePath = await this.resolveAgyCachePath();
    if (!cachePath) return;
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    const payload = {
      fetchedAt: listed.fetchedAt,
      models: listed.models.map(({ id, name }) => ({ id, name })),
    };
    await fs.writeFile(cachePath, JSON.stringify(payload), "utf-8");
  }

  private resolveAgyCachePath(): Promise<string | null> {
    return resolveUserDataFile(this.deps.antigravityCachePath, "antigravity-models.json");
  }

  /**
   * The installed CLI's own catalog. Fresh for a day in memory; past that, a
   * catalog kept on disk for the same copy and version answers without a probe,
   * and a probe that fails pauses further probes for a while. Every failure
   * keeps the last catalog this CLI gave: with no bundled list behind it,
   * dropping it would empty the picker over one slow probe.
   */
  private async getCodexCatalog(): Promise<CodexResolved | null> {
    if (this.codexCache && isWithinTtl(this.codexCache.fetchedAt)) {
      return fromCodexCache(this.codexCache);
    }
    // Bounded by the pause itself, so a clock set back can't stretch it.
    const pause = this.codexRetryAt - Date.now();
    if (pause > 0 && pause <= CODEX_RETRY_MS) {
      return this.codexCache ? fromCodexCache(this.codexCache) : null;
    }
    // Everything up to the fallback lives in the shared promise, so every caller
    // joining a refresh gets the same answer as the one that started it.
    const inFlight = (this.codexInFlight ??= this.refreshCodexCatalog()
      .catch((err: unknown) => {
        console.warn("[AgentModelCatalogService] codex catalog failed", err);
        return this.codexCache ? fromCodexCache(this.codexCache) : null;
      })
      .finally(() => {
        this.codexInFlight = null;
      }));
    return inFlight;
  }

  private async refreshCodexCatalog(): Promise<CodexResolved | null> {
    const known = this.codexCache;
    const fallback = known ? fromCodexCache(known) : null;
    const command = await this.resolveCliCommand(
      "codex",
      this.deps.codexCommand ?? getEffectiveAgentConfig("codex")?.command ?? "codex"
    );
    // Nothing that could launch, so nothing to ask; reinstalling is picked up
    // on the next read.
    if (!command) return fallback;

    const identity = await this.readCodexIdentity(command);
    if (identity) {
      const disk = await this.readCodexDisk(identity);
      if (disk) {
        this.codexCache = { ...disk, fetchedAt: Date.now(), identity };
        this.codexRetryAt = 0;
        return fromCodexCache(this.codexCache);
      }
      if (sameCodexIdentity(this.codexUnsupported, identity)) {
        this.codexRetryAt = Date.now() + CODEX_RETRY_MS;
        return fallback;
      }
    }

    const probed = await this.fetchCodexCatalog(command);
    if (probed === "unsupported" || probed === null) {
      if (probed === "unsupported" && identity) this.codexUnsupported = identity;
      this.codexRetryAt = Date.now() + CODEX_RETRY_MS;
      return fallback;
    }

    this.codexCache = { ...probed, fetchedAt: Date.now(), identity };
    this.codexRetryAt = 0;
    this.codexUnsupported = null;
    if (identity) {
      void this.writeCodexDisk(identity, probed).catch((err) => {
        console.warn("[AgentModelCatalogService] codex disk write failed", err);
      });
    }
    return fromCodexCache(this.codexCache);
  }

  private async readCodexIdentity(command: string): Promise<CodexIdentity | null> {
    if (!this.deps.getCliVersion) return null;
    try {
      const version = (await this.deps.getCliVersion("codex", command))?.trim();
      return version ? { command, version } : null;
    } catch {
      return null;
    }
  }

  private async readCodexDisk(identity: CodexIdentity): Promise<CodexResolved | null> {
    const cachePath = await this.resolveCodexCachePath();
    if (!cachePath) return null;
    try {
      const parsed = CodexDiskSchema.safeParse(JSON.parse(await fs.readFile(cachePath, "utf-8")));
      if (!parsed.success || !sameCodexIdentity(parsed.data, identity)) return null;
      return {
        models: parsed.data.models.map(({ id, name }) => ({
          id,
          name,
          shortLabel: deriveShortLabel(name, id),
        })),
        contextWindow: parsed.data.contextWindow,
        upgrades: Object.fromEntries(parsed.data.upgrades),
      };
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") return null;
      console.warn("[AgentModelCatalogService] codex disk read failed", err);
      return null;
    }
  }

  private async writeCodexDisk(identity: CodexIdentity, catalog: CodexResolved): Promise<void> {
    const cachePath = await this.resolveCodexCachePath();
    if (!cachePath) return;
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    const payload = {
      format: CODEX_DISK_FORMAT,
      command: identity.command,
      version: identity.version,
      models: catalog.models.map(({ id, name }) => ({ id, name })),
      contextWindow: catalog.contextWindow,
      upgrades: Object.entries(catalog.upgrades),
    };
    await fs.writeFile(cachePath, JSON.stringify(payload), "utf-8");
  }

  private resolveCodexCachePath(): Promise<string | null> {
    return resolveUserDataFile(this.deps.codexCachePath, "codex-models.json");
  }

  /**
   * The CLI's catalog, null when the probe couldn't run or finish, or
   * `"unsupported"` when the CLI answered without one (an older Codex that has
   * no `debug models --bundled`).
   */
  private async fetchCodexCatalog(command: string): Promise<CodexResolved | "unsupported" | null> {
    const exec = this.deps.execFileImpl ?? execFileAsync;
    let stdout = "";
    try {
      // An npm-installed Codex is a `.cmd` shim on Windows (see windowsCliSpawn).
      const env = buildProbeEnv();
      const target = await cliSpawnTarget(
        command,
        ["debug", "models", "--bundled"],
        process.platform,
        { env }
      );
      const result = await exec(target.command, target.args, {
        timeout: CODEX_TIMEOUT_MS,
        maxBuffer: MAX_CODEX_BUFFER,
        shell: target.shell,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
        windowsHide: true,
        env: { ...env, ...target.env },
      });
      stdout = result.stdout || result.stderr || "";
    } catch (err: unknown) {
      const code = isNodeError(err) ? err.code : undefined;
      if (code === "ENOENT") return null;
      if (isNodeError(err) && (err as NodeJS.ErrnoException & { killed?: boolean }).killed)
        return null;
      // Older Codex CLIs may not support `debug models`; treat any failure
      // as a missing-source rather than escalating.
      console.warn("[AgentModelCatalogService] codex debug models --bundled failed", err);
      // Exit 2 is clap rejecting the subcommand. Anything else, such as the npm
      // launcher's exit 1 mid-reinstall, may pass and only earns the pause.
      return (err as { code?: unknown } | null)?.code === CLAP_USAGE_EXIT ? "unsupported" : null;
    }

    if (!stdout.trim()) return "unsupported";
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return "unsupported";
    }
    // Real Codex emits `{"models": [...]}`; older or hypothetical bare-array
    // shapes are still accepted so the catalog survives format changes.
    const entries = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { models?: unknown } | null)?.models)
        ? (parsed as { models: unknown[] }).models
        : null;
    if (!entries) return "unsupported";

    const CodexEntrySchema = z
      .object({
        slug: z.string().optional(),
        id: z.string().optional(),
        display_name: z.string().optional(),
        name: z.string().optional(),
        context_window: z.number().optional(),
        max_context_window: z.number().optional(),
        // The CLI's own answer to "should a picker offer this?". Read as
        // `unknown` for the same reason as the models.dev fields — an
        // unexpected type must not reject the whole catalog.
        visibility: z.unknown().optional(),
        priority: z.unknown().optional(),
        // `null`, or `{ model, migration_markdown }` naming the successor.
        upgrade: z.unknown().optional(),
      })
      .passthrough();

    const listed: { model: AgentModelConfig; priority: number }[] = [];
    const upgrades = new Map<string, string>();
    let maxContext = 0;
    for (const entry of entries) {
      const safe = CodexEntrySchema.safeParse(entry);
      if (!safe.success) continue;
      const id = safe.data.slug ?? safe.data.id;
      if (!id) continue;
      // Read before the visibility gate: a hidden retired slug can still be
      // the one a user saved, and its pointer is what moves it on.
      const upgrade = safe.data.upgrade;
      const successor = upgradeTarget(upgrade);
      if (successor && successor !== id) upgrades.set(id, successor);
      // Codex marks internal and retired slugs `"hide"` (`codex-auto-review`,
      // superseded releases). Only `"list"` entries belong in a picker, and an
      // absent or unrecognised value is treated as hidden so a format change
      // can't quietly reopen the gate.
      if (safe.data.visibility !== "list") continue;
      // The previous generation stays listed with an upgrade pointer to its
      // successor; any pointer at all, even one we can't read, retires it.
      if (upgrade !== undefined && upgrade !== null) continue;
      const name = safe.data.display_name ?? safe.data.name ?? id;
      const ctx = safe.data.max_context_window ?? safe.data.context_window;
      if (typeof ctx === "number" && ctx > maxContext) maxContext = ctx;
      listed.push({
        model: { id, name, shortLabel: deriveShortLabel(name, id) },
        priority:
          typeof safe.data.priority === "number" ? safe.data.priority : Number.MAX_SAFE_INTEGER,
      });
    }
    // Ascending `priority` is the CLI's own recommended order; entries without
    // one sort last, ties keeping input order (Array.prototype.sort is stable).
    listed.sort((a, b) => a.priority - b.priority);
    return {
      models: listed.map((l) => l.model),
      contextWindow: maxContext > 0 ? maxContext : null,
      // `fromEntries` defines own keys, so a `__proto__` slug stays a key.
      upgrades: Object.fromEntries(upgrades),
    };
  }
}

function fromCodexCache(cache: CodexResolved): CodexResolved {
  return { models: cache.models, contextWindow: cache.contextWindow, upgrades: cache.upgrades };
}

function sameCodexIdentity(a: CodexIdentity | null, b: CodexIdentity): boolean {
  return a !== null && a.command === b.command && a.version === b.version;
}

function isFresh(cache: CachedCatalog): boolean {
  return cache.complete && Date.now() - cache.fetchedAt < TTL_MS;
}

/** A timestamp from a clock that has since gone backwards counts as stale. */
function isWithinTtl(fetchedAt: number): boolean {
  const age = Date.now() - fetchedAt;
  return age >= 0 && age < TTL_MS;
}

async function resolveUserDataFile(
  override: string | undefined,
  fileName: string
): Promise<string | null> {
  if (override) return override;
  try {
    const { app } = await import("electron");
    return path.join(app.getPath("userData"), fileName);
  } catch {
    // Outside Electron (tests without override) — skip disk cache.
    return null;
  }
}

/**
 * Copies just `keys` out of a models.dev payload, or null when the payload
 * isn't an object at all. Providers models.dev doesn't list are left out.
 */
function pickProviders(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(raw, key)) picked[key] = (raw as Record<string, unknown>)[key];
  }
  return picked;
}

/**
 * Validates only the providers this build reads, so a malformed provider it
 * never reads can't reject the catalog, and the rest are never copied.
 */
function parseActiveProviders(
  raw: unknown
): { success: true; data: ParsedCatalog } | { success: false; error: string } {
  const picked = pickProviders(raw, ACTIVE_PROVIDER_KEYS);
  if (!picked) return { success: false, error: "catalog is not an object" };
  const parsed = CatalogSchema.safeParse(picked);
  return parsed.success
    ? { success: true, data: parsed.data }
    : { success: false, error: parsed.error.message };
}

/**
 * Whether a cache file still holds every provider this build reads. A file
 * with no marker predates the cut and holds the whole catalog; a malformed
 * marker proves nothing, so it counts as incomplete.
 */
function coversActiveProviders(providers: unknown): boolean {
  if (providers === undefined) return true;
  if (!Array.isArray(providers) || !providers.every((key) => typeof key === "string")) {
    return false;
  }
  return ACTIVE_PROVIDER_KEYS.every((key) => providers.includes(key));
}

function upgradeTarget(upgrade: unknown): string | null {
  const model =
    typeof upgrade === "string"
      ? upgrade
      : upgrade && typeof upgrade === "object"
        ? (upgrade as { model?: unknown }).model
        : undefined;
  return typeof model === "string" && model.trim() ? model.trim() : null;
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

/**
 * Whether a models.dev entry describes a model an agent CLI could actually be
 * pointed at. models.dev lists everything a provider publishes — image,
 * embedding and realtime-audio models included — and a coding CLI rejects all
 * of those. Tool calling plus text output is the minimum a CLI needs.
 *
 * Deliberately fail-closed: an entry whose capability fields are missing or
 * the wrong type is dropped rather than offered. Losing a model from the
 * picker is recoverable (the bundled list is still there); offering one the
 * CLI rejects is the bug this guards.
 */
function canDriveAgentCli(entry: z.infer<typeof ModelEntrySchema>): boolean {
  if (entry.tool_call !== true) return false;
  const output = entry.modalities?.output;
  return Array.isArray(output) && output.includes("text");
}

/**
 * Resolve Electron's `net.fetch` lazily so this module can be imported in
 * Node-only test runners. Returns a `fetch`-compatible function, or null
 * when neither `net.fetch` nor a fallback exists.
 */
async function getElectronNetFetch(): Promise<CatalogDeps["fetchImpl"] | null> {
  try {
    const { net } = await import("electron");
    if (typeof net?.fetch !== "function") return null;
    return (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) =>
      net.fetch(url, init).then((res) => ({
        ok: res.ok,
        status: res.status,
        json: () => res.json() as Promise<unknown>,
      }));
  } catch {
    return null;
  }
}

const TRAILING_PARENS = /\s*\([^)]*\)\s*$/;

function deriveShortLabel(name: string, id: string): string {
  const stripped = name.replace(TRAILING_PARENS, "").trim();
  if (stripped.length > 0 && stripped.length <= 24) return stripped;
  // Fall back to last segment of the model ID with separators normalised.
  const seg = id.split(/[/:]/).pop() ?? id;
  if (seg.length <= 24) return seg;
  return seg.slice(0, 24);
}
