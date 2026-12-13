import fs from "fs/promises";
import path from "path";
import { randomUUID } from "node:crypto";
import * as semver from "semver";
import { createRequire as nodeCreateRequire } from "node:module";

import {
  getPluginManifestSchema,
  isPrivateOrLoopbackHostname,
  SCOPED_PLUGIN_NAME_PATTERN,
} from "../../schemas/plugin.js";
import {
  extractPluginArchive,
  computeArchiveHash,
  readArchiveManifest,
  PluginArchiveDeadlineError,
} from "../PluginArchive.js";
import { pluginInstallJobs, isInstallCancellation } from "./PluginInstallJobRegistry.js";
import { MAX_DNTR_BYTES } from "../../utils/pluginArchiveConstants.js";
import { stripUtf8Bom } from "../../utils/stripUtf8Bom.js";
import {
  PLUGIN_DOWNLOAD_TIMEOUT_MS,
  acceptedMime,
  dntrSuffixOk,
  fetchWithPrivateHostGuard,
} from "../../utils/pluginDownloadPolicy.js";
import { createManualRedirectFetch } from "../../utils/netManualRedirectFetch.js";
import { resilientRename } from "../../utils/fs.js";
import { getPluginMcpSupervisor } from "../PluginMcpSupervisor.js";
import { getPluginMcpConsentService, getPluginMcpRateLimiter } from "../plugin-mcp/instances.js";
import { getPluginCapabilityConsentService } from "../plugin-capability/instances.js";
import { clearProjectPluginVisibilityForPlugin } from "./projectPluginVisibility.js";
import { forgetPluginCloudProviderConsent } from "./pluginCloudProviders.js";
import { findUnusablePluginAssets } from "./pluginManifestAssetFiles.js";
import { grantDeclaredLauncherExecute } from "./pluginLauncherModes.js";
import { parseInstallExpectation } from "./installExpectation.js";
import { installedCatalogOf, replacedCatalogOf } from "./pluginCatalogSourceUrl.js";
import {
  isCommunityPluginId,
  isRequestablePluginVersion,
} from "../../schemas/pluginIdentifiers.js";
import type {
  PluginManifest,
  PluginInstallError,
  PluginInstallErrorCode,
  PluginInstallResult,
  PluginInstallOptions,
  PluginCheckUpdateResult,
  InstalledPluginRecord,
} from "../../../shared/types/plugin.js";
import {
  EXTERNAL_LINK_CONSENT,
  PLUGIN_PANEL_ATTENTION_GRANT,
  type PluginCapabilityIdentity,
  type PluginGrantKey,
} from "../../../shared/types/pluginCapabilityConsent.js";
import type { PluginInstalledRecordsStore } from "./PluginInstalledRecordsStore.js";
import type { PluginCatalogUpdateSource } from "./PluginCatalogService.js";
import { AGENT_LAUNCH_PRESET_CAPABILITY } from "../../../shared/utils/agentPresetLaunchConsent.js";
import { displaySafeText } from "../../../shared/utils/displaySafeText.js";

// proper-lockfile is CJS-only and ships no bundled types. Require it via the
// same createRequire interop as ajv and declare the narrow surface we use.
interface LockOptions {
  stale?: number;
  update?: number;
  realpath?: boolean;
  retries?: number | { retries: number; minTimeout?: number; maxTimeout?: number };
  onCompromised?: (err: Error) => void;
}
interface ProperLockfile {
  lock(file: string, opts?: LockOptions): Promise<() => Promise<void>>;
}
const req = nodeCreateRequire(import.meta.url);
const properLockfile: ProperLockfile = req("proper-lockfile");

/**
 * Matches the `<pluginId>.old-<uuid>` parked-old dir {@link PluginInstaller._swapPluginDir}
 * stages aside during an upgrade. The trailing `.old-<uuidv4>` suffix is the
 * discriminator: a real plugin dir is exactly `publisher.name`
 * (`SCOPED_PLUGIN_NAME_PATTERN`), which can never end with `.old-` + a hyphenated
 * UUID, so this can't reap a legitimate install. The leading dot is optional so
 * the same regex also covers crash-leftover `.old-<uuid>` names.
 */
const STALE_PARKED_OLD_RE = /\.old-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Minimal view of a loaded plugin the installer needs: `isBuiltin` (whether the
 * on-disk dir is the installer's to delete), `devMode` (whether the code on
 * disk is still the archive the record names) and the manifest a rolled-back
 * upgrade offers grants back against. The full {@link LoadedPlugin} stays
 * core-owned in PluginService.
 */
interface InstallerPluginInfo {
  isBuiltin: boolean;
  devMode?: boolean;
  manifest: Readonly<PluginManifest>;
}

interface PluginInstallerDeps {
  /** User plugins root — the only directory the installer mutates. */
  getPluginsRoot: () => string;
  /** Persisted provenance record CRUD + disabled-list reads. */
  records: PluginInstalledRecordsStore;
  /** Core lifecycle callbacks — reached purely through injection so no PluginService back-reference. */
  loadPlugin: (
    root: string,
    pluginId: string,
    opts: { isBuiltin: boolean; disabled: Set<string> }
  ) => Promise<unknown>;
  unloadPlugin: (pluginId: string, options?: { reload: true }) => void;
  /** Ends a reload `unloadPlugin(id, { reload: true })` began, judged against whatever is loaded now. */
  settlePluginReload: (pluginId: string) => void;
  activatePlugin: (pluginId: string) => Promise<void>;
  setPluginArchiveHash: (pluginId: string, archiveHash: string) => void;
  setEnabled: (pluginId: string, enabled: boolean) => Promise<void>;
  broadcastProvenanceChanged: () => void;
  /**
   * Drop a plugin's recipe sidecar metadata (#11860). Wired to the SUCCESSFUL
   * uninstall tail only — never to unload, which also fires on disable and
   * reload, where the recipes are expected back with their frecency intact.
   */
  purgeRecipeMetadata: (pluginId: string) => Promise<void>;
  /**
   * Delete the settings, secrets, local settings, account tokens and user-scope
   * storage this machine keeps for a plugin id and for every per-project
   * instance of it. Wired to the settings-wiping uninstall only.
   */
  wipePluginData: (pluginId: string) => Promise<void>;
  /** Lookup for the running or skipped-at-launch plugin (only `isBuiltin` is consumed). */
  getPlugin: (pluginId: string) => InstallerPluginInfo | undefined;
  /** Shared launch-time name reservation set — stays PluginService-owned (read by a test cast). */
  reservedNames: Set<string>;
  /** Shared skipped-at-launch manifest map — stays PluginService-owned. */
  disabledPlugins: Map<string, unknown>;
  /** Shared blocklisted-at-launch manifest map (#10891) — stays PluginService-owned. */
  blockedPlugins: Map<string, unknown>;
  /** Version of the installed plugin under this id, loaded, disabled or blocklisted; null when none. */
  getInstalledVersion: (pluginId: string) => string | null;
  /** How the installed plugin under this id runs, loaded, disabled, blocklisted or catalogued; null when none. */
  getInstalledInstanceMode: (pluginId: string) => InstalledInstanceMode | null;
}

/** Whether a package runs as one shared singleton or as one instance per project. */
export type InstalledInstanceMode = "singleton" | "project";

type InstalledManifestFields = { name?: unknown; version?: unknown; instanceMode?: unknown };

function instanceModeOf(manifest: { instanceMode?: unknown }): InstalledInstanceMode {
  return manifest.instanceMode === "project" ? "project" : "singleton";
}

/** The mode a manifest read off disk declares, or null when its field isn't one the schema allows. */
function declaredInstanceMode(manifest: { instanceMode?: unknown }): InstalledInstanceMode | null {
  if (manifest.instanceMode === undefined) return "singleton";
  return manifest.instanceMode === "project" ? "project" : null;
}

/** The manifest in an installed plugin's folder, or null when it can't be read. */
async function readInstalledManifest(dir: string): Promise<InstalledManifestFields | null> {
  try {
    const raw: unknown = JSON.parse(
      stripUtf8Bom(await fs.readFile(path.join(dir, "plugin.json"), "utf-8"))
    );
    return raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as InstalledManifestFields)
      : null;
  } catch {
    // Unreadable: the caller falls back to the service's record of it.
    return null;
  }
}

/**
 * Whether a package may replace what is installed, given the version installed
 * under its id right now (null when none is). Returns the refusal, or null.
 */
export type ReplacementCheck = (installedVersion: string | null) => string | null;

/** A background pass hands each catalog install a catalog read once for the pass (#17805). */
export interface PluginUpdateCheckOptions {
  /** Daintree's own catalog for the pass. */
  catalog?: PluginCatalogUpdateSource;
  /** An added catalog's for the pass, by its canonical URL (#17434). */
  catalogFor?: (sourceUrl: string) => PluginCatalogUpdateSource;
}

/**
 * Owns the atomic install/upgrade orchestration (lockfile, temp-dir staging,
 * manifest re-validation, archive hashing, atomic dir swap +
 * parked-old rollback, post-swap load-failure rollback), the manual
 * update-check download/hash/compare flow, the uninstall flow (unload + on-disk
 * delete + consent purge + MCP shutdown + record removal), and the stale
 * temp-dir sweep at init. Reaches core lifecycle purely through the injected
 * callback bag, so it never imports PluginService — breaking the cycle.
 */
export class PluginInstaller {
  private readonly deps: PluginInstallerDeps;

  constructor(deps: PluginInstallerDeps) {
    this.deps = deps;
  }

  private get pluginsRoot(): string {
    return this.deps.getPluginsRoot();
  }

  private get records(): PluginInstalledRecordsStore {
    return this.deps.records;
  }

  /**
   * Best-effort removal of `.install-tmp-*`, `.update-check-*`, leading-dot
   * `.old-*`, and `<pluginId>.old-<uuid>` parked dirs left under the user
   * {@link PluginInstallerDeps.getPluginsRoot} by a crash mid-install,
   * mid-update-check, or mid-swap. The parked-old copy {@link _swapPluginDir}
   * stages is named `<finalDir>.old-<uuid>`, so its basename ends with
   * `.old-<uuid>` rather than starting with `.old-` — the {@link STALE_PARKED_OLD_RE}
   * suffix match reaps those too, while the leading-dot match keeps reaping any
   * older `.old-*` leftovers. Safe because initialize() runs before any install
   * can begin this session, so these are always stale leftovers — and never
   * touches the built-in or sideload roots. Failures are non-fatal.
   */
  async sweepStalePluginTempDirs(): Promise<void> {
    let entries: import("fs").Dirent[];
    try {
      entries = await fs.readdir(this.pluginsRoot, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[PluginService] Failed to scan for stale plugin temp dirs:", err);
      }
      return;
    }

    const stale = entries.filter(
      (e) =>
        e.isDirectory() &&
        (e.name.startsWith(".install-tmp-") ||
          e.name.startsWith(".update-check-") ||
          e.name.startsWith(".old-") ||
          STALE_PARKED_OLD_RE.test(e.name))
    );

    await Promise.all(
      stale.map(async (e) => {
        const dir = path.join(this.pluginsRoot, e.name);
        try {
          await fs.rm(dir, { recursive: true, force: true });
        } catch (err) {
          console.warn(`[PluginService] Failed to reap stale plugin temp dir ${dir}:`, err);
        }
      })
    );
  }

  /**
   * Revoke a plugin's consent — BOTH the MCP TOFU pins (keyed by
   * `(pluginId, serverId, toolName)`) and the JIT host-capability grants
   * (shell:exec / fs:*-write / git:write) — durably. Shared by the uninstall
   * flow and the upgrade path: both survive a same-id reinstall/upgrade, so any
   * code change must reset them or the new code silently inherits the prior
   * version's approvals (a consent bypass; #10518 for MCP, #10524 for caps).
   *
   * Durable + best-effort. MCP: `revokeAllForPlugin` returns whether the snapshot
   * persisted; the `|| ` retry covers a transient first-call failure (the second
   * call no-ops once the in-memory map is already cleared, so it only re-attempts
   * the flush). Capability: the store retries the flush internally, so a single
   * call suffices. A failed purge must NEVER strand the caller (uninstall still
   * deletes the dir; upgrade still installs) — worst case is a skipped re-prompt
   * the user can revoke manually. `context` names the caller in the logs. Each
   * service is purged in its own try/catch so one throwing can't skip the other.
   */
  private _purgeConsentPins(pluginId: string, context: "uninstall" | "upgrade"): void {
    try {
      const consent = getPluginMcpConsentService();
      const purged = consent.revokeAllForPlugin(pluginId) || consent.revokeAllForPlugin(pluginId);
      if (!purged) {
        console.error(
          `[PluginService] consent purge for "${pluginId}" (${context}) failed to persist after a retry; stale TOFU pins may rehydrate on restart — revoke them manually from plugin-MCP consent settings`
        );
      }
    } catch (err) {
      console.error(`[PluginService] consent purge during ${context} of "${pluginId}" threw:`, err);
    }
    try {
      const capConsent = getPluginCapabilityConsentService();
      if (!capConsent.revokeAllForPlugin(pluginId)) {
        console.error(
          `[PluginService] capability consent purge for "${pluginId}" (${context}) failed to persist after a retry; stale grants may rehydrate on restart — revoke them manually from plugin capability settings`
        );
      }
    } catch (err) {
      console.error(
        `[PluginService] capability consent purge during ${context} of "${pluginId}" threw:`,
        err
      );
    }
  }

  /**
   * The capability grants a replacing install is about to purge (#14019), read
   * first so they can be offered back, whether the new version loads or the
   * upgrade rolls back.
   * Best-effort like the purge itself: a failed read offers nothing back and
   * never strands the install.
   */
  private _readCapabilityGrants(pluginId: string): PluginCapabilityIdentity[] {
    try {
      return getPluginCapabilityConsentService().listGrantsForPlugin(pluginId);
    } catch (err) {
      console.error(
        `[PluginService] reading the capability grants of "${pluginId}" before its upgrade threw:`,
        err
      );
      return [];
    }
  }

  /**
   * Offer back the purged grants the new version still asks for, in one
   * approval (#14019). Not awaited by the install: the answer can take minutes
   * and must not hold `install.lock`. The offer only counts while this archive
   * is still what is installed and, when a version was loaded, while that
   * exact instance is the one running — a reload of any kind voids it. The
   * service checks both again on the answer.
   */
  private _offerCapabilityGrantsBack(
    pluginId: string,
    manifest: Readonly<PluginManifest>,
    archiveHash: string | null,
    purged: readonly PluginCapabilityIdentity[],
    instance?: unknown
  ): void {
    const grants = purged.filter((grant) => stillAsksFor(manifest, grant.capability));
    if (grants.length === 0) return;
    try {
      void getPluginCapabilityConsentService()
        .offerRestore({
          pluginId,
          pluginDisplayName: manifest.displayName ?? manifest.name,
          grants,
          declaredCapabilities: manifest.capabilities ?? [],
          isCurrent: () => {
            const record = this.records.getInstalledRecord(pluginId);
            if (record === undefined || record.archiveHash !== archiveHash) return false;
            return instance === undefined || this.deps.getPlugin(pluginId) === instance;
          },
        })
        // The Plugin Manager's switches read these grants; tell it they are back.
        .then((restored) => {
          if (restored) this.deps.broadcastProvenanceChanged();
        })
        .catch((err: unknown) => {
          console.error(
            `[PluginService] offering back the permissions of "${pluginId}" threw:`,
            err
          );
        });
    } catch (err) {
      console.error(`[PluginService] offering back the permissions of "${pluginId}" threw:`, err);
    }
  }

  /**
   * Atomically install a plugin from a `.dntr` archive path or a pre-extracted
   * directory. This is the ONLY path that mutates {@link PluginInstallerDeps.getPluginsRoot}
   * — direct IPC writes to the plugins directory are a review blocker (#9292).
   *
   * The flow, with rollback on every failure branch:
   * 1. Acquire the cross-process `install.lock` (sub-30s stale TTL so a crashed
   *    prior install can't hold it forever). A second instance blocks, not races.
   * 2. Compute the `.dntr` SHA-256 for the `archiveHash` provenance field. A
   *    bound install (`opts.expected`: a reviewed update, #12612, or a fresh
   *    install pinned to a reviewed digest, #16342) is refused here if the
   *    digest differs, before anything is unpacked.
   * 3. Extract / copy the source into a sibling `.install-tmp-*` dir — same
   *    filesystem as the final location so the eventual rename is atomic.
   * 4. Validate `plugin.json` with the strict Zod schema (unknown keys, reserved
   *    `daintree.*` namespace, publisher/name agreement). An unmet engine range
   *    doesn't fail the install — the load that follows warns about it (#12589).
   *    A bound install must also still name the plugin it was approved for, and
   *    find it installed (an update) or not installed (a fresh install).
   * 5. If the id already exists: `unloadPlugin` as a reload (disposer cascade, agent
   *    credentials held until the version left loaded is known), then swap via
   *    rename — park old aside → move new in → restore old on failure. Per-plugin
   *    settings/secrets live under a separate `plugin-settings/` root, so the
   *    directory swap never touches them; no preserve/restore step is needed.
   * 6. On any failure the temp dir is removed, the lock released, and a structured
   *    error returned. The on-disk plugin directory is never left half-written.
   *
   * Structured validation errors are RETURNED as `{ status: "failed", errors }`
   * data, never thrown, so they survive the IPC structured-clone boundary
   * intact (#3769) for the F22/F23/F24 install dialogs.
   */
  installPlugin(
    archivePath: string,
    opts?: PluginInstallOptions,
    replacement?: ReplacementCheck
  ): Promise<PluginInstallResult> {
    // One install at a time in this process. `install.lock` serializes
    // processes, but its bounded retries would turn a second in-process install
    // queued behind a slow one into `lock_failed` instead of letting it run next.
    const run = this.installQueue.then(() =>
      this.installPluginSerialized(archivePath, opts, replacement)
    );
    this.installQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private installQueue: Promise<void> = Promise.resolve();

  private async installPluginSerialized(
    archivePath: string,
    opts: PluginInstallOptions | undefined,
    replacement: ReplacementCheck | undefined
  ): Promise<PluginInstallResult> {
    // Progress + cancellation ride an optional caller-minted job (#11302). With
    // no `jobId` every registry call below is a no-op and the install behaves
    // exactly as it did before, minus the extraction deadline, which applies
    // unconditionally.
    const jobId = opts?.jobId;
    const jobSignal = pluginInstallJobs.signal(jobId);
    const cancelled: PluginInstallResult = { status: "cancelled" };

    // A cancel the user already asked for outranks whatever error the
    // now-doomed operation happens to surface. Without this, cancelling during
    // (say) `computeArchiveHash` and having the underlying read then fail with
    // EIO would report `hash_failed` — blaming the archive for something the
    // user deliberately stopped. Safe past the commit point too: `commit()`
    // refuses once aborted, so reaching the post-swap failure paths proves no
    // cancel was ever accepted.
    const fail = (code: PluginInstallErrorCode, message: string): PluginInstallResult =>
      jobSignal?.aborted === true ? cancelled : { status: "failed", errors: [{ code, message }] };

    // Re-read rather than trusted: `expected` crosses IPC from the renderer on
    // more than one route, and a malformed binding must refuse, not install
    // unbound. Checked before the lock, since nothing has been staged yet.
    const expected =
      opts?.expected === undefined ? undefined : parseInstallExpectation(opts.expected);
    if (expected === null) {
      return fail(
        "archive_mismatch",
        "The install's digest binding was malformed, so nothing was installed."
      );
    }

    await fs.mkdir(this.pluginsRoot, { recursive: true });

    const lockPath = path.join(this.pluginsRoot, "install.lock");
    // Set if proper-lockfile reports the lock was compromised mid-hold (mtime
    // drift, external deletion). When that happens a second instance could
    // reclaim the lock, so we abort before the irreversible swap step rather
    // than risk two installs racing on the same directory. Re-throwing inside
    // `onCompromised` is unsafe — it fires from a timer and would surface as an
    // uncaught exception — so we flag and check at the commit point instead.
    let lockCompromised = false;
    // Definitely assigned below or the catch returns, so the `finally` can
    // release unconditionally without a null guard.
    let release: () => Promise<void>;
    try {
      release = await properLockfile.lock(lockPath, {
        // Sub-30s stale TTL with mid-hold refresh every 10s. A crashed prior
        // install's lock is reclaimed after 20s instead of being held forever.
        stale: 20_000,
        update: 10_000,
        // The lock target need not pre-exist — proper-lockfile creates
        // `install.lock.lock` adjacent. `realpath: false` skips the existence
        // probe that would otherwise reject before the lock dir is made.
        realpath: false,
        retries: { retries: 5, minTimeout: 100, maxTimeout: 1_000 },
        onCompromised: (err) => {
          lockCompromised = true;
          console.error("[PluginService] install.lock compromised during install:", err);
        },
      });
    } catch (err) {
      return fail(
        "lock_failed",
        `Couldn't acquire the plugin install lock: ${(err as Error).message}`
      );
    }

    let tmpDir: string | null = null;
    // Set once an upgrade has unloaded the running version, so every exit below
    // settles the reload against whichever version ends up loaded.
    let reloading: string | null = null;
    try {
      // `proper-lockfile` has no signal support, so a cancel issued while we
      // were queued behind another install can only be honoured here — the
      // first point after acquisition. Nothing is staged yet, so returning
      // straight out just releases the lock in the `finally`.
      if (jobSignal?.aborted) return cancelled;

      tmpDir = await fs.mkdtemp(path.join(this.pluginsRoot, ".install-tmp-"));

      // 1. Materialize the plugin into the temp dir.
      let sourceIsDir: boolean;
      try {
        sourceIsDir = (await fs.stat(archivePath)).isDirectory();
      } catch (err) {
        return fail("archive_invalid", `Install source not found: ${(err as Error).message}`);
      }

      pluginInstallJobs.setPhase(jobId, "extracting");

      let hash: string | null = null;
      if (sourceIsDir) {
        // A directory has no archive digest, so an approval bound to one can't
        // be honoured — refuse rather than install bytes nobody reviewed.
        if (expected) {
          return fail(
            "archive_mismatch",
            expected.kind === "install"
              ? "A digest-bound install needs a .dntr archive; a directory has no digest to check"
              : "A reviewed update can only be installed from the archive it was reviewed from"
          );
        }
        try {
          // Verbatim, so a relative link between two files inside the plugin
          // still resolves inside the staged copy instead of being rewritten to
          // point back into the source directory.
          await fs.cp(archivePath, tmpDir, { recursive: true, verbatimSymlinks: true });
        } catch (err) {
          return fail(
            "archive_invalid",
            `Failed to copy plugin directory: ${(err as Error).message}`
          );
        }
      } else {
        // Hashed before extraction so a confirmed update whose bytes changed
        // since its preview is refused before any entry reaches the disk.
        try {
          hash = await computeArchiveHash(archivePath);
        } catch (err) {
          return fail("hash_failed", `Failed to compute archive hash: ${(err as Error).message}`);
        }
        if (expected && hash !== expected.archiveHash) {
          return fail(
            "archive_mismatch",
            expected.kind === "install"
              ? "The archive's SHA-256 doesn't match the digest this install was bound to"
              : "The downloaded archive isn't the one reviewed for this update"
          );
        }
        try {
          await extractPluginArchive(archivePath, tmpDir, {
            signal: jobSignal,
            onEntry: (entry) => pluginInstallJobs.reportEntry(jobId, entry),
          });
        } catch (err) {
          // Three abort sources reach here with distinct reasons. A user cancel
          // isn't a failure at all — it returns the same `cancelled` status the
          // dismissed file picker does, so no error surface is raised for
          // something the user asked for. The absolute deadline gets its own
          // code: the archive may be perfectly valid and merely arriving too
          // slowly, so "check the file" would be the wrong advice.
          if (isInstallCancellation(err)) return cancelled;
          if (err instanceof PluginArchiveDeadlineError) {
            return fail("extraction_timeout", `Extraction timed out: ${err.message}`);
          }
          return fail("archive_invalid", `Failed to extract archive: ${(err as Error).message}`);
        }
      }

      if (jobSignal?.aborted) return cancelled;
      pluginInstallJobs.setPhase(jobId, "validating");

      // 2. Read + strictly validate the manifest.
      let rawManifest: string;
      try {
        rawManifest = await fs.readFile(path.join(tmpDir, "plugin.json"), "utf-8");
      } catch {
        return fail("manifest_invalid", "plugin.json not found at the archive root");
      }
      let json: unknown;
      try {
        json = JSON.parse(stripUtf8Bom(rawManifest));
      } catch {
        return fail("manifest_invalid", "plugin.json is not valid JSON");
      }
      const parsed = getPluginManifestSchema(false).safeParse(json);
      if (!parsed.success) {
        const errors: PluginInstallError[] = parsed.error.issues.map((issue) => {
          const isNamespace =
            issue.code === "custom" &&
            (issue as unknown as { params?: { errorCode?: string } }).params?.errorCode ===
              "namespace_reserved";
          return {
            code: isNamespace ? "namespace_unauthorized" : "manifest_invalid",
            path: issue.path.map(String),
            message: issue.message,
          };
        });
        return { status: "failed", errors };
      }
      const manifest = parsed.data;

      // Every file the manifest declares has to be there before anything is
      // swapped (#14091): a tour scene, view or knowledge file that never
      // shipped otherwise installs clean and only fails once it is opened.
      const unusable = await findUnusablePluginAssets(tmpDir, manifest);
      if (unusable.length > 0) {
        return {
          status: "failed",
          errors: unusable.map((message) => ({ code: "archive_invalid", message })),
        };
      }

      // Extraction writes every entry at 0644, so a bundled agent or MCP server
      // launcher would otherwise install unrunnable (#18474).
      try {
        await grantDeclaredLauncherExecute(tmpDir, manifest);
      } catch (err) {
        return fail(
          "archive_invalid",
          `Couldn't make a declared launcher executable: ${(err as Error).message}`
        );
      }

      // A matching digest already proves these are the reviewed bytes; this
      // keeps the destination below from ever being a different installed
      // plugin than the one the user approved updating or installing.
      if (expected?.pluginId !== undefined && manifest.name !== expected.pluginId) {
        return fail(
          "archive_mismatch",
          `The archive is for "${manifest.name}", not "${expected.pluginId}"`
        );
      }

      // 3. Atomic swap into the final location.
      const pluginId = manifest.name;
      const finalDir = path.join(this.pluginsRoot, pluginId);
      let existing = false;
      try {
        await fs.access(finalDir);
        existing = true;
      } catch {
        existing = false;
      }

      // A reviewed update replaces an installed plugin; one uninstalled since
      // its preview (say, from another window) isn't this approval's to restore.
      if (expected?.kind === "update" && !existing) {
        return fail(
          "archive_mismatch",
          `"${pluginId}" is no longer installed, so its update wasn't applied`
        );
      }
      // A fresh install never replaces: new bytes for an installed plugin are an
      // update, which has its own preview. Checked here, under the lock, so two
      // bound installs queued for the same plugin can't both land.
      if (expected?.kind === "install" && existing) {
        return fail(
          "archive_mismatch",
          `"${pluginId}" is already installed, so this install wasn't applied. Uninstall it first, or update it from the plugin manager.`
        );
      }

      // Reject a name collision BEFORE the swap (#10518). The `existing` probe
      // only sees the user plugins root, so without this a `.dntr` whose id
      // matches a built-in (never in the user root) or a launch-reserved name
      // whose dir was removed would be swapped in, then rejected at load — and
      // on a fresh install the rollback leaves a broken dir behind, a permanent
      // collision on every future scan. A built-in can never be replaced; a
      // reserved name with no on-disk dir (`!existing`) isn't ours to claim.
      // Returning here (before the swap) leaves nothing on disk — the temp dir
      // is reaped by the `finally`.
      if (this.deps.getPlugin(pluginId)?.isBuiltin) {
        return fail(
          "name_collision",
          `"${pluginId}" is a built-in plugin and can't be replaced by an installed one`
        );
      }
      if (!existing && this.deps.reservedNames.has(pluginId)) {
        return fail(
          "name_collision",
          `"${pluginId}" conflicts with a reserved plugin name and can't be installed`
        );
      }

      // A catalog install was reviewed knowing which other catalog's copy, if
      // any, it replaces (#17434). Another window can have installed this id
      // from a third catalog since; replacing that copy unseen would switch
      // its updates to a catalog nobody chose for it. An update was offered to
      // a copy from its own catalog, so it lands only on a copy still from
      // that catalog: never on one a URL or file install has replaced since.
      const installedCatalog = existing
        ? installedCatalogOf(this.records.getInstalledRecord(pluginId))
        : null;
      if (
        opts?.source === "catalog" &&
        opts.catalogUpdate === true &&
        (installedCatalog === null || installedCatalog.sourceUrl !== opts.catalog?.sourceUrl)
      ) {
        return fail(
          "archive_mismatch",
          `"${pluginId}" is no longer installed from the catalog this update comes from, so it wasn't applied`
        );
      }
      if (opts?.source === "catalog" && opts.catalogReplaces !== undefined) {
        const replaced = replacedCatalogOf(installedCatalog, opts.catalog?.sourceUrl);
        const reviewed = opts.catalogReplaces;
        if (
          (replaced === null) !== (reviewed === null) ||
          replaced?.sourceUrl !== reviewed?.sourceUrl
        ) {
          return fail(
            "archive_mismatch",
            `The installed copy of "${pluginId}" changed catalogs since this was reviewed, so it wasn't replaced`
          );
        }
      }

      // Checked here, under the lock and against what is installed right now,
      // so a check made before queueing can't be stale by the time this
      // replaces anything: an update queued behind a newer one must not
      // downgrade it, and an install queued behind another must not replace it.
      const installedManifest = existing ? await readInstalledManifest(finalDir) : null;
      if (replacement) {
        const refusal = replacement(this.installedVersion(pluginId, installedManifest));
        if (refusal) return fail("archive_mismatch", refusal);
      }
      // The same for a catalog update reviewed before another window installed
      // a newer release from that catalog (#17434): it never moves back.
      if (opts?.source === "catalog" && opts.catalogUpdate === true) {
        // The copy on disk first; an unreadable or invalid manifest falls back
        // to the release the record names, then to the loaded copy's.
        const installedVersion = [
          installedManifest?.version,
          this.records.getInstalledRecord(pluginId)?.catalog?.version,
          this.deps.getInstalledVersion(pluginId),
        ].find((v): v is string => typeof v === "string" && semver.valid(v) !== null);
        if (
          installedVersion !== undefined &&
          semver.valid(manifest.version) !== null &&
          !semver.gt(manifest.version, installedVersion)
        ) {
          return fail(
            "archive_mismatch",
            `v${installedVersion} of "${pluginId}" is installed now, so this update to v${manifest.version} wasn't applied`
          );
        }
      }

      // A mode change strands state either way (#14256): settings, grants and
      // enablements are keyed by the bare id for a singleton and per project
      // for instances, and nothing carries one across to the other.
      const incomingMode = instanceModeOf(manifest);
      const installedModes = this.installedInstanceModes(pluginId, installedManifest);
      if (installedModes.some((mode) => mode !== incomingMode)) {
        return fail(
          "instance_mode_changed",
          incomingMode === "project"
            ? `This update makes "${pluginId}" run separately in each project. Uninstall it first, then install the new version.`
            : `This update makes "${pluginId}" run once for every project instead of separately in each. Uninstall it first, then install the new version.`
        );
      }

      // Abort before the irreversible swap if the lock was compromised — a
      // second instance may now hold it and racing the rename would corrupt
      // the directory. Nothing has been written to the final location yet.
      if (lockCompromised) {
        return fail("lock_failed", "Install lock was compromised mid-install; aborted before swap");
      }

      // Commit point. Everything above is staged in `tmpDir` and throwing it
      // away costs nothing; everything below unloads the running plugin and
      // renames directories. `commit()` closes the cancellation window and
      // reports whether a cancel beat it — one guarded step, so a cancel can't
      // slip between "still cancellable" and the first irreversible operation.
      if (!pluginInstallJobs.commit(jobId)) return cancelled;
      pluginInstallJobs.setPhase(jobId, "activating");

      // Read before the unload below drops the running instance.
      const replacingDevInstance = existing && this.deps.getPlugin(pluginId)?.devMode === true;

      if (existing) {
        // A reload rather than a plain unload: agents running against this
        // plugin keep their credentials if the version left loaded declares
        // the same agent surface, since they cannot be handed new ones.
        reloading = pluginId;
        try {
          this.deps.unloadPlugin(pluginId, { reload: true });
        } catch (err) {
          return fail(
            "unload_failed",
            `Failed to unload the existing "${pluginId}" before upgrade: ${(err as Error).message}`
          );
        }
      }

      const { error: swapError, parked } = await this._swapPluginDir(tmpDir, finalDir, existing);
      if (swapError) {
        // On a recoverable upgrade failure the old directory was restored on
        // disk, but `unloadPlugin` already tore down its runtime state. Re-load
        // it so the previous version stays live this session (rollback must
        // restore runtime state too, not just disk). `swap_unrecoverable` means
        // the directory may be missing — don't attempt a reload there.
        if (existing && swapError.code === "swap_failed") {
          try {
            const restored = await this.deps.loadPlugin(this.pluginsRoot, pluginId, {
              isBuiltin: false,
              disabled: this.records.getDisabledIds(),
            });
            if (restored) await this.deps.activatePlugin(pluginId);
          } catch (reloadErr) {
            console.error(
              `[PluginService] Failed to restore "${pluginId}" runtime state after swap rollback:`,
              reloadErr
            );
          }
        }
        return { status: "failed", errors: [swapError] };
      }
      // The temp dir was renamed into place — drop the handle so the `finally`
      // cleanup doesn't delete the freshly installed plugin.
      tmpDir = null;

      // An upgrade replaces the plugin's code under the SAME id, but its TOFU
      // consent pins are keyed by `(pluginId, serverId, toolName)` — stable
      // across the swap. Without a purge a compromised "latest" archive inherits
      // the prior version's MCP approvals (a consent bypass; #10518). Treat any
      // code change as a trust reset: revoke unconditionally on every upgrade so
      // the new code must re-prompt, mirroring the uninstall purge. Done after
      // the swap (the new code is now on disk) and before it loads/activates, so
      // it can't use a stale pin. Best-effort + durable: a failed persist is
      // logged loudly but never strands the install (worst case is a skipped
      // re-prompt the user can revoke manually).
      //
      // The one exception is a byte-identical archive (#14019): no code
      // changed, so there is nothing for the approvals to be reset against.
      // Without a prior digest to compare — a directory install, or a record
      // from before provenance — it counts as new code, and so does a dev
      // instance, whose code on disk is no longer the archive its record names.
      //
      // Capture the prior record first: the new provenance is written before
      // `loadPlugin`, so a post-swap load failure on an upgrade must restore the
      // OLD record alongside the OLD directory — otherwise Settings and
      // `checkForUpdate` would baseline against the version that never loaded.
      const previousRecord = existing ? this.records.getInstalledRecord(pluginId) : undefined;
      const sameArchive =
        hash !== null &&
        previousRecord?.archiveHash === hash &&
        previousRecord.devMode !== true &&
        !replacingDevInstance;
      let purgedGrants: PluginCapabilityIdentity[] = [];
      if (existing && !sameArchive) {
        purgedGrants = this._readCapabilityGrants(pluginId);
        this._purgeConsentPins(pluginId, "upgrade");
      }

      // 4. Persist provenance and load the new plugin. On an upgrade over an
      // existing install (the swap path) preserve the original `installedAt`
      // and record `updatedAt` instead — `upsertInstalledRecord` spreads over
      // the prior record, so omitting `installedAt` from the patch keeps it.
      // Clear any prior update signal: the user just reinstalled, so whatever
      // `updateAvailable` flagged is now resolved (#9297).
      this.records.upsertInstalledRecord(pluginId, {
        source: opts?.source ?? "sideload",
        originalUrl: opts?.originalUrl ?? null,
        // Always written: the upsert spreads over the old record, so a URL or
        // file install over a catalog one would otherwise keep its listing.
        catalog: opts?.source === "catalog" ? (opts.catalog ?? null) : null,
        archiveHash: hash,
        loadError: null,
        ...(existing
          ? { updatedAt: Date.now(), updateAvailable: null }
          : { installedAt: Date.now() }),
      });

      // Installing this id authoritatively replaces whatever startup state it
      // had. If it was refused by the blocklist at launch (#10891) its name is
      // still reserved and a blocked row is tracked — clear both so a fixed,
      // no-longer-blocklisted version can load instead of tripping the
      // duplicate-name guard, and so no stale "Blocked" row lingers. Cleared
      // BEFORE the disabled early-return below so it also applies to a plugin
      // that was both disabled and blocklisted. Scoped to the block state (only
      // touch the reservation when we actually held a block) so disabled-plugin
      // reinstall behavior is otherwise unchanged. loadPlugin re-adds the block
      // if the new version still matches.
      if (this.deps.blockedPlugins.delete(pluginId)) {
        this.deps.reservedNames.delete(pluginId);
      }

      // A plugin disabled in Preferences installs to disk but is intentionally
      // not loaded this session (`loadPlugin` would return null for it). The
      // files and provenance are committed, so this is a successful install.
      // The new dir is already in place, so the parked old copy (if this was an
      // upgrade) must be reaped HERE before the early return — otherwise it
      // leaks, and its `<pluginId>.old-<uuid>` name is later scanned as a stray
      // plugin dir. Best-effort: a failure only leaks a parked dir the startup
      // sweep reaps.
      if (this.records.getDisabledIds().has(pluginId)) {
        if (parked) {
          await fs.rm(parked, { recursive: true, force: true }).catch((err) => {
            console.warn(`[PluginService] Failed to remove parked old plugin dir ${parked}:`, err);
          });
        }
        // What the next launch's scan would record for this folder. Without it
        // the list keeps the replaced version (or no row at all for a fresh
        // install) until a restart, and the archive confirm compares against
        // that, calling a downgrade over a same-session upgrade an update.
        this.deps.disabledPlugins.set(pluginId, { manifest, dir: finalDir, isBuiltin: false });
        this.deps.reservedNames.add(pluginId);
        this.deps.broadcastProvenanceChanged();
        this._offerCapabilityGrantsBack(pluginId, manifest, hash, purgedGrants);
        return { status: "installed", pluginId };
      }

      let loaded: unknown;
      try {
        loaded = await this.deps.loadPlugin(this.pluginsRoot, pluginId, {
          isBuiltin: false,
          disabled: this.records.getDisabledIds(),
        });
      } catch (err) {
        // A manifest field that passes the schema but throws downstream (e.g. a
        // malformed `when` expression rejected by the when-clause parser) must
        // surface as a structured result, not an unhandled rejection. The new
        // version never loaded; on an upgrade, roll back to the parked old one.
        // Awaited here, not returned bare: the `finally` releases the lock and
        // settles the reload, and both must wait for the restore to finish.
        return await this._rollbackPostSwapLoadFailure(
          pluginId,
          finalDir,
          existing ? parked : null,
          previousRecord,
          purgedGrants,
          `Plugin "${pluginId}" installed but failed to load: ${(err as Error).message}. Retry from Settings.`
        );
      }
      if (!loaded) {
        // The new version's manifest never loaded. On a fresh install the dir is
        // intact and the user can retry; on an upgrade, roll back to the parked
        // old version so the previous install isn't lost.
        return await this._rollbackPostSwapLoadFailure(
          pluginId,
          finalDir,
          existing ? parked : null,
          previousRecord,
          purgedGrants,
          `Plugin "${pluginId}" installed but failed to load. Retry from Settings.`
        );
      }

      // The new version loaded — the parked old copy is no longer needed.
      // Remove it best-effort; a failure here only leaks a `<pluginId>.old-<uuid>`
      // dir, which the startup sweep (STALE_PARKED_OLD_RE) reaps, never the
      // installed plugin.
      if (parked) {
        await fs.rm(parked, { recursive: true, force: true }).catch((err) => {
          console.warn(`[PluginService] Failed to remove parked old plugin dir ${parked}:`, err);
        });
      }

      // setPluginArchiveHash requires the plugin to be loaded; call it after.
      if (hash) this.deps.setPluginArchiveHash(pluginId, hash);
      // Offered before activation so the dialog queues ahead of any first-use
      // prompt the new version raises while it starts.
      this._offerCapabilityGrantsBack(pluginId, manifest, hash, purgedGrants, loaded);
      await this.deps.activatePlugin(pluginId);

      this.deps.broadcastProvenanceChanged();
      return { status: "installed", pluginId };
    } finally {
      if (reloading !== null) {
        try {
          this.deps.settlePluginReload(reloading);
        } catch (err) {
          console.error(`[PluginService] Settling the reload of "${reloading}" threw:`, err);
        }
      }
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch((err) => {
          console.warn(`[PluginService] Failed to clean up install temp dir ${tmpDir}:`, err);
        });
      }
      await release().catch((err) => {
        console.warn("[PluginService] Failed to release install lock:", err);
      });
    }
  }

  /**
   * The version installed under `pluginId` right now: the manifest in its
   * folder when it has one (a disabled plugin replaced this session keeps its
   * old manifest in memory), else what the plugin service holds for it, loaded,
   * disabled or blocklisted.
   */
  private installedVersion(
    pluginId: string,
    installedManifest: InstalledManifestFields | null
  ): string | null {
    const version = installedManifest?.version;
    if (typeof version === "string") return version;
    return this.deps.getInstalledVersion(pluginId);
  }

  /**
   * Every mode the plugin installed under `pluginId` is known to run in: the
   * manifest in its folder when that is this plugin's, and what the plugin
   * service holds for it. Both count, unlike {@link installedVersion}: a dev
   * link edited while disabled can say one thing on disk while the service
   * still runs it, and keeps its state, the other way.
   */
  private installedInstanceModes(
    pluginId: string,
    installedManifest: InstalledManifestFields | null
  ): InstalledInstanceMode[] {
    const declared =
      installedManifest?.name === pluginId ? declaredInstanceMode(installedManifest) : null;
    const recorded = this.deps.getInstalledInstanceMode(pluginId);
    return [declared, recorded].filter((mode): mode is InstalledInstanceMode => mode !== null);
  }

  /**
   * Roll back a post-swap `loadPlugin` failure during {@link installPlugin}. The
   * new version's directory is already on disk but never loaded its runtime
   * state, so there's nothing to unload. On a fresh install (`parked === null`)
   * the broken directory is left in place for retry. On an upgrade the broken
   * `finalDir` is removed and the parked old version restored, then re-loaded +
   * re-activated so the previous version stays live this session (disk AND
   * runtime, mirroring the swap_failed rollback). If the restore rename itself
   * fails we leave the new (broken) dir in place rather than escalate to data
   * loss, and return the load_failed error either way.
   *
   * The new provenance record was already written before the failed load, so on
   * an upgrade the captured `previousRecord` is restored alongside the directory
   * — otherwise Settings and `checkForUpdate` would baseline against the version
   * that never loaded. Restored only when the directory restore succeeds: if the
   * new (broken) dir is left in place, its record must stay too so they agree.
   */
  private async _rollbackPostSwapLoadFailure(
    pluginId: string,
    finalDir: string,
    parked: string | null,
    previousRecord: InstalledPluginRecord | undefined,
    purgedGrants: readonly PluginCapabilityIdentity[],
    message: string
  ): Promise<PluginInstallResult> {
    const failed: PluginInstallResult = {
      status: "failed",
      errors: [{ code: "load_failed", message }],
    };

    if (!parked) return failed;

    // Move the broken new dir ASIDE before restoring the old one, so `finalDir`
    // is never left missing if the restore rename fails. Deleting `finalDir`
    // first (then renaming `parked` back) would lose BOTH versions on a rename
    // failure. The aside reuses the parked `.old-<uuid>` naming so the startup
    // sweep reaps it if we crash in the micro-window between the two renames.
    const brokenAside = `${finalDir}.old-${randomUUID()}`;
    try {
      await resilientRename(finalDir, brokenAside);
    } catch (asideErr) {
      // Couldn't even move the broken dir aside — nothing was destroyed (broken
      // new + parked old both remain on disk); report and let the user retry.
      console.error(
        `[PluginService] Failed to move aside broken "${pluginId}" during rollback:`,
        asideErr
      );
      return failed;
    }
    try {
      await resilientRename(parked, finalDir);
    } catch (restoreErr) {
      // Restore failed — put the broken dir back so `finalDir` isn't missing,
      // then report. (The parked old copy stays on disk under its `.old-<uuid>`
      // name; the next startup sweep reaps it.)
      await resilientRename(brokenAside, finalDir).catch(() => {});
      console.error(
        `[PluginService] Failed to restore previous "${pluginId}" after a post-swap load failure:`,
        restoreErr
      );
      return failed;
    }
    // Old version is back in place — drop the broken copy best-effort.
    await fs.rm(brokenAside, { recursive: true, force: true }).catch(() => {});

    // The old directory is back — restore its provenance record so it matches
    // what's on disk. `previousRecord` is always defined on the upgrade path
    // (a parked dir implies a prior install), but guard defensively.
    if (previousRecord) {
      const records = this.records.getInstalledRecords();
      records[pluginId] = previousRecord;
      this.records.writeInstalledRecords(records);
    }

    // The failed new version may have been refused by the blocklist, which
    // reserved its name and recorded a blocked row (#10891). Clear that
    // transient state before reloading the old version — otherwise the restored
    // (good) version is rejected by the duplicate-name guard and a stale
    // "Blocked" row lingers for the rolled-back plugin. If the old version is
    // itself blocklisted, loadPlugin re-establishes the block below.
    if (this.deps.blockedPlugins.delete(pluginId)) {
      this.deps.reservedNames.delete(pluginId);
    }

    try {
      const restored = await this.deps.loadPlugin(this.pluginsRoot, pluginId, {
        isBuiltin: false,
        disabled: this.records.getDisabledIds(),
      });
      if (restored) {
        // The old version is running again, but the upgrade already purged its
        // grants. They are offered back rather than restored: the directory
        // coming back doesn't prove which code holds the id now (#14019). Only
        // when the instance registered is the one just reloaded, and bound to it.
        const current = this.deps.getPlugin(pluginId);
        if (current !== undefined && current === restored && previousRecord) {
          this._offerCapabilityGrantsBack(
            pluginId,
            current.manifest,
            previousRecord.archiveHash,
            purgedGrants,
            current
          );
        }
        await this.deps.activatePlugin(pluginId);
      }
    } catch (reloadErr) {
      console.error(
        `[PluginService] Failed to restore "${pluginId}" runtime state after a post-swap load failure:`,
        reloadErr
      );
    }
    return failed;
  }

  /**
   * Atomic directory swap for {@link installPlugin}. On success returns
   * `{ error: null, parked }` where `parked` is the path the previous version
   * was moved aside to (or `null` on a fresh install); the caller deletes it
   * only after the new version loads, so a post-swap load failure can restore
   * the old version. On failure returns `{ error, parked: null }`. When
   * `existing` is true the current `finalDir` is parked aside first and
   * restored if the new directory can't be moved in.
   *
   * `swap_unrecoverable` is reserved for the case where BOTH the move-in AND
   * the restore fail — the plugin directory may be missing and the message
   * says so explicitly rather than swallowing the inconsistency.
   */
  private async _swapPluginDir(
    tmpDir: string,
    finalDir: string,
    existing: boolean
  ): Promise<{ error: PluginInstallError | null; parked: string | null }> {
    const parked = existing ? `${finalDir}.old-${randomUUID()}` : null;

    if (parked) {
      try {
        await resilientRename(finalDir, parked);
      } catch (err) {
        return {
          error: {
            code: "swap_failed",
            message: `Couldn't move the existing plugin aside: ${(err as Error).message}`,
          },
          parked: null,
        };
      }
    }

    try {
      await resilientRename(tmpDir, finalDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const detail =
        code === "EXDEV"
          ? `cross-device rename not supported — the staging dir is on a different filesystem than ${finalDir}`
          : (err as Error).message;
      if (parked) {
        try {
          await resilientRename(parked, finalDir);
        } catch (restoreErr) {
          return {
            error: {
              code: "swap_unrecoverable",
              message: `Install failed (${detail}) and the previous plugin couldn't be restored (${(restoreErr as Error).message}). The directory at ${finalDir} may be missing — reinstall to recover.`,
            },
            parked: null,
          };
        }
      }
      return {
        error: {
          code: "swap_failed",
          message: `Couldn't move the new plugin into place: ${detail}`,
        },
        parked: null,
      };
    }

    // New dir is in place. The parked old copy is NOT deleted here — the caller
    // keeps it until the new version loads so a post-swap load failure can roll
    // back to the previous version.
    return { error: null, parked };
  }

  /**
   * Manual update check (#9297). A URL install re-fetches its `originalUrl`,
   * hashes the archive, and compares it against the installed `archiveHash`. A
   * catalog install reads the catalog instead (#16781): its URL pins one
   * reviewed release, so re-fetching it could never find the next one.
   * Purely informational — it never installs. The user's follow-up is a
   * reinstall held to the previewed digest, which preserves settings and
   * `installedAt`.
   *
   * Domain failures (no record, no URL, network/content-type/size faults, a
   * malformed archive, no fresh catalog) are returned as data — never thrown —
   * so the structured result survives the structured-clone IPC boundary
   * (#3769). The download is lock-free: it writes to a private temp dir and
   * reads the hash/manifest, so it doesn't contend with the install lock.
   */
  async checkForUpdate(
    pluginId: string,
    options: PluginUpdateCheckOptions = {}
  ): Promise<PluginCheckUpdateResult> {
    if (typeof pluginId !== "string" || pluginId.trim().length === 0) {
      return { status: "invalid-id" };
    }
    const record = this.records.getInstalledRecord(pluginId);
    if (!record) return { status: "invalid-id" };
    // Before the URL guards: a catalog install is never checked against the
    // URL it came from, even when its provenance is unusable.
    if (record.source === "catalog") {
      return this._checkCatalogForUpdate(pluginId, record, options);
    }
    // A sideload/builtin with no original URL — the UI gates the button on
    // `originalUrl !== null`, so this is unreachable in practice; treat it as
    // `invalid-id` defensively.
    if (!record.originalUrl) {
      return { status: "invalid-id" };
    }
    // Without a baseline hash (corrupt record, or a dir-load that never hashed)
    // there's nothing to compare against — a string never equals `null`, so the
    // diff would always read as "available". Fail loudly instead of misleading.
    if (!record.archiveHash) {
      return { status: "fetch-failed", message: "No baseline archive hash to compare against" };
    }
    const baselineHash = record.archiveHash;
    return this._downloadForUpdateCheck(record.originalUrl, async (archivePath, downloadedHash) => {
      if (downloadedHash === baselineHash) {
        return { status: "up-to-date" };
      }

      // Hashes differ — surface the new manifest's preview so the confirm dialog
      // can show what the reinstall would bring in.
      let manifest: PluginManifest;
      try {
        manifest = await readArchiveManifest(archivePath);
      } catch (err) {
        return {
          status: "fetch-failed",
          message: `Downloaded archive isn't a valid plugin: ${(err as Error).message}`,
        };
      }
      // The URL must still serve the SAME plugin — a redirected or swapped URL
      // could serve a different archive, and a later reinstall would replace
      // this plugin's directory with a stranger's. Reject the mismatch rather
      // than presenting a foreign plugin as an "update".
      if (manifest.name !== pluginId) {
        return {
          status: "fetch-failed",
          message: `Downloaded archive is for a different plugin ("${manifest.name}")`,
        };
      }
      return updatePreview(manifest, downloadedHash);
    });
  }

  /**
   * The catalog half of {@link checkForUpdate} (#16781). Reads a catalog fetched
   * for this call, or for the background pass that handed one in, never a
   * cached copy, and offers the newest reviewed release above the installed
   * one. Its archive must hash to the entry's digest before its manifest is
   * read, and must name the entry's plugin and version.
   */
  private async _checkCatalogForUpdate(
    pluginId: string,
    record: InstalledPluginRecord,
    options: PluginUpdateCheckOptions
  ): Promise<PluginCheckUpdateResult> {
    const installed = record.catalog;
    const unusable: PluginCheckUpdateResult = {
      status: "fetch-failed",
      message: "The install record doesn't name the catalog release this plugin came from",
    };
    // Records are read back with a cast, so the provenance is checked before
    // it decides what is fetched or compared.
    if (
      !installed ||
      installed.id !== pluginId ||
      !isCommunityPluginId(installed.id) ||
      typeof installed.version !== "string" ||
      !isRequestablePluginVersion(installed.version) ||
      typeof installed.repo !== "string"
    ) {
      return unusable;
    }
    // Lazy: the catalog client costs nothing until a catalog install is checked.
    const [{ getPluginCatalogService, isComparableVersion }, { catalogSourceOf }] =
      await Promise.all([
        import("./PluginCatalogService.js"),
        import("./pluginCatalogSourceUrl.js"),
      ]);
    // The pattern admits numbers semver can't hold, and its comparisons throw.
    if (!isComparableVersion(installed.version)) return unusable;
    // The catalog the record names, whether or not this machine's person still
    // lists it (#17434): an update never moves a plugin to another catalog. A
    // name that isn't a catalog URL is refused, never read as Daintree's own.
    // A background pass's batch is per catalog, so it never answers for another.
    const sourceUrl = catalogSourceOf(installed.sourceUrl);
    if (sourceUrl === null) return unusable;
    const source =
      sourceUrl === undefined
        ? (options.catalog ?? getPluginCatalogService())
        : (options.catalogFor?.(sourceUrl) ?? getPluginCatalogService(sourceUrl));
    const lookup = await source.lookupUpdate(pluginId, installed.version);
    switch (lookup.status) {
      case "stale":
      case "unavailable":
        return { status: "catalog-unavailable", catalog: lookup.status, failure: lookup.failure };
      case "current":
        return { status: "up-to-date" };
      case "delisted":
        return { status: "delisted", scope: lookup.scope, version: installed.version };
      case "update":
        break;
    }
    const { entry } = lookup;
    return this._downloadForUpdateCheck(entry.url, async (archivePath, downloadedHash) => {
      // Checked before the manifest is parsed, so bytes nobody reviewed are
      // never read.
      if (downloadedHash !== entry.sha256) {
        return {
          status: "fetch-failed",
          message: "The downloaded archive isn't the one the plugin catalog reviewed",
        };
      }
      let manifest: PluginManifest;
      try {
        manifest = await readArchiveManifest(archivePath);
      } catch (err) {
        return {
          status: "fetch-failed",
          message: `Downloaded archive isn't a valid plugin: ${(err as Error).message}`,
        };
      }
      if (manifest.name !== pluginId || manifest.version !== entry.version) {
        return {
          status: "fetch-failed",
          message: "The archive the catalog lists isn't the release it names",
        };
      }
      return {
        ...updatePreview(manifest, downloadedHash),
        catalog: {
          id: entry.id,
          version: entry.version,
          repo: entry.repo,
          ...(sourceUrl === undefined ? {} : { sourceUrl }),
        },
        ...(entry.repo === installed.repo ? {} : { previousRepo: installed.repo }),
      };
    });
  }

  /**
   * Download an update candidate into a private temp dir, hash it, and hand the
   * archive to `inspect` while it still exists. Every network, size and type
   * fault comes back as `fetch-failed`; the temp dir is removed either way.
   */
  private async _downloadForUpdateCheck(
    url: string,
    inspect: (archivePath: string, archiveHash: string) => Promise<PluginCheckUpdateResult>
  ): Promise<PluginCheckUpdateResult> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch (err) {
      return { status: "fetch-failed", message: `Invalid update URL: ${(err as Error).message}` };
    }
    if (isPrivateOrLoopbackHostname(parsedUrl.hostname)) {
      return {
        status: "fetch-failed",
        message: "Refusing to fetch a private or loopback address",
      };
    }

    // `net` requires a full Electron runtime; lazy-import it so the service
    // module stays importable in unit tests that don't fetch.
    const { net } = await import("electron");

    let tmpRoot: string | null = null;
    try {
      try {
        await fs.mkdir(this.pluginsRoot, { recursive: true });
        tmpRoot = await fs.mkdtemp(path.join(this.pluginsRoot, ".update-check-"));
      } catch (err) {
        return {
          status: "fetch-failed",
          message: `Failed to prepare update-check directory: ${(err as Error).message}`,
        };
      }
      const tmpArchive = path.join(tmpRoot, "plugin.dntr");

      // Follow redirects manually so every hop's host is revalidated through the
      // private/loopback guard — the original-host check above is bypassable by
      // a public URL that 30x-redirects to loopback/link-local/RFC1918 (SSRF).
      // The guard also re-resolves each hop's DNS and rejects a private resolved
      // IP, closing the DNS-rebinding TOCTOU (#10518); a sub-ms residual remains
      // because the request re-resolves independently (see pluginDownloadPolicy).
      let response: Response;
      try {
        const guarded = await fetchWithPrivateHostGuard(
          createManualRedirectFetch((options) => net.request(options)),
          url,
          { signal: AbortSignal.timeout(PLUGIN_DOWNLOAD_TIMEOUT_MS) }
        );
        if (!guarded.ok) {
          return {
            status: "fetch-failed",
            message:
              guarded.reason === "private-redirect" || guarded.reason === "private-host"
                ? "Refusing to fetch an update from a private or loopback address"
                : guarded.reason === "insecure-protocol"
                  ? "Refusing to fetch an update over an insecure (non-https) URL"
                  : "The update URL followed too many redirects",
          };
        }
        response = guarded.response;
      } catch (err) {
        return {
          status: "fetch-failed",
          message: `Couldn't reach ${url}: ${(err as Error).message}`,
        };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { status: "fetch-failed", message: `Server responded with HTTP ${response.status}` };
      }

      // Content-type guard — shared with the install flow so a server that
      // passes this check also passes a follow-up reinstall. Accept any of the
      // shared archive MIME types, or fall back to a URL path ending in `.dntr`
      // (checked on the original URL, since response.url is unreliable here).
      const contentType = response.headers.get("content-type") ?? "";
      if (!acceptedMime(contentType) && !dntrSuffixOk(parsedUrl.pathname)) {
        await response.body?.cancel().catch(() => {});
        return {
          status: "fetch-failed",
          message: `Unexpected content type "${contentType.split(";")[0].trim().toLowerCase()}"`,
        };
      }

      // Stream to disk with a running byte counter so an oversized body is
      // aborted before the whole 30 MB is written (defense in depth ahead of
      // `computeArchiveHash`'s stat-based cap).
      const body = response.body;
      if (!body) {
        return { status: "fetch-failed", message: "Response had no body" };
      }
      // A read/write fault mid-stream must come back as a structured
      // `fetch-failed`, not a thrown rejection — the "never throws for domain
      // outcomes" contract (#3769). A `null` sentinel signals the oversize abort
      // so the early-return stays out of the catch.
      let oversized = false;
      try {
        const handle = await fs.open(tmpArchive, "w");
        try {
          const reader = body.getReader();
          let bytes = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            bytes += value.byteLength;
            if (bytes > MAX_DNTR_BYTES) {
              await reader.cancel().catch(() => {});
              oversized = true;
              break;
            }
            await handle.write(value);
          }
        } finally {
          await handle.close();
        }
      } catch (err) {
        return {
          status: "fetch-failed",
          message: `Couldn't download the archive: ${(err as Error).message}`,
        };
      }
      if (oversized) {
        return {
          status: "fetch-failed",
          message: `Archive exceeds the ${MAX_DNTR_BYTES}-byte size limit`,
        };
      }

      let downloadedHash: string;
      try {
        downloadedHash = await computeArchiveHash(tmpArchive);
      } catch (err) {
        return {
          status: "fetch-failed",
          message: `Couldn't hash the archive: ${(err as Error).message}`,
        };
      }
      return await inspect(tmpArchive, downloadedHash);
    } finally {
      if (tmpRoot) {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch((err) => {
          console.warn(`[PluginService] Failed to clean up update-check temp dir ${tmpRoot}:`, err);
        });
      }
    }
  }

  /**
   * Remove a non-builtin plugin from the running session, delete its on-disk
   * install, and drop its provenance record. Composes the existing
   * `unloadPlugin` (which tears down all of the plugin's contributions and
   * broadcasts the registry changes) with deletion of the plugin directory,
   * optional deletion of its settings, secrets, accounts and stored data, and removal of the
   * persisted `plugins.installed` record, then fires a
   * `plugin:provenance-changed` broadcast so every project view's Settings tab
   * re-pulls the list.
   *
   * Holds the same `install.lock` {@link installPlugin} uses, so an install and
   * an uninstall of the same plugin can't race on the directory. A throwing
   * disposer never blocks the on-disk deletion — a broken plugin must still be
   * uninstallable. `deleteSettings` defaults to `false` so stored secrets,
   * sign-ins and data survive a reinstall; project-scope settings (per-repo `.daintree/`, tracked
   * git artifacts) are never touched. Built-ins are app-bundled with no
   * installed record — their directory is never deleted.
   */
  async uninstallPlugin(pluginId: string, deleteSettings = false): Promise<void> {
    if (typeof pluginId !== "string" || pluginId.trim().length === 0) {
      throw new Error("uninstallPlugin: pluginId must be a non-empty string");
    }
    // Defense-in-depth (the IPC handler validates too): pluginId is joined onto
    // pluginsRoot for `fs.rm`, so reject anything that isn't a scoped plugin
    // name before touching the filesystem — blocks `..` traversal and separators.
    if (!SCOPED_PLUGIN_NAME_PATTERN.test(pluginId)) {
      throw new Error("uninstallPlugin: pluginId must be a scoped plugin name (publisher.name)");
    }
    // Coerce so a non-TypeScript caller can't pass a truthy non-boolean and
    // silently wipe secrets the user meant to keep.
    const wipeSettings = deleteSettings === true;

    // Capture the record (running or skipped-at-launch) before unload clears it
    // so we know whether the on-disk dir is ours to delete — built-ins live in
    // the app bundle and must survive.
    const record = this.deps.getPlugin(pluginId);
    const isBuiltin = record?.isBuiltin ?? false;

    await fs.mkdir(this.pluginsRoot, { recursive: true });

    const lockPath = path.join(this.pluginsRoot, "install.lock");
    // Definitely assigned below or the catch throws, so `finally` can release
    // unconditionally without a null guard.
    let release: () => Promise<void>;
    try {
      release = await properLockfile.lock(lockPath, {
        stale: 20_000,
        update: 10_000,
        realpath: false,
        retries: { retries: 5, minTimeout: 100, maxTimeout: 1_000 },
        onCompromised: (err) => {
          console.error("[PluginService] install.lock compromised during uninstall:", err);
        },
      });
    } catch (err) {
      throw new Error(`Couldn't acquire the plugin install lock: ${(err as Error).message}`, {
        cause: err,
      });
    }

    try {
      // A plugin is either running (`this.plugins`) or skipped-at-launch because
      // it was disabled (`this.disabledPlugins`). `unloadPlugin` only touches the
      // running set, so a disabled plugin must also be dropped from the skipped
      // map below. The disposer cascade already swallows per-step errors, but
      // guard the whole call too: a broken plugin must still be uninstallable.
      try {
        this.deps.unloadPlugin(pluginId);
      } catch (err) {
        console.error(`[PluginService] unloadPlugin during uninstall of "${pluginId}" threw:`, err);
      }

      // `unloadPlugin` fires the MCP shutdown fire-and-forget; await it
      // explicitly here so subprocess handles are released before `fs.rm`
      // (idempotent — re-shutting-down an already-stopped server is a no-op).
      // The await covers the signal path only; the Windows tree-kill grace
      // window is ridden out by the `fs.rm` retry options below.
      try {
        const supervisor = getPluginMcpSupervisor();
        await supervisor.shutdown({ pluginId });
        // Uninstall (not a reload) — drop the supervisor state entries too so
        // the per-server stderr ring / contribution don't leak after the
        // plugin's code is gone. `shutdown` alone keeps the entry for the log
        // viewer; only a full uninstall removes it.
        supervisor.removeState(pluginId);
      } catch (err) {
        console.error(`[PluginService] MCP shutdown during uninstall of "${pluginId}" threw:`, err);
      }

      // Purge all consent — MCP TOFU pins AND JIT host-capability grants —
      // unconditionally: pluginIds are author-controlled, so a reinstall (or
      // rebuild) must re-prompt rather than inherit prior approvals. Decoupled
      // from `wipeSettings`: stale consent is a bypass risk even when secrets are
      // kept. Shared with the upgrade path so both close the same gap (#10518 MCP,
      // #10524 capabilities).
      this._purgeConsentPins(pluginId, "uninstall");
      // Unlike the grants above, kept across an update that leaves the declarations as
      // they were (#17352), and so purged here, on uninstall only.
      try {
        forgetPluginCloudProviderConsent(pluginId);
      } catch (err) {
        console.error(
          `[PluginService] forgetting the cloud provider consent of "${pluginId}" threw:`,
          err
        );
      }

      // Drop every per-project visibility decision recorded about this id. A
      // pluginId is author-controlled, so an overlay left behind would silently
      // reapply one project's "hidden" to whatever reclaims the id later —
      // the same reason consent is purged rather than kept above.
      try {
        clearProjectPluginVisibilityForPlugin(pluginId);
      } catch (err) {
        console.error(
          `[PluginService] visibility purge during uninstall of "${pluginId}" threw:`,
          err
        );
      }

      // Drop the plugin's rate-limit buckets so a same-name reinstall starts
      // with a full burst budget instead of inheriting throttle debt.
      try {
        getPluginMcpRateLimiter().dropPlugin(pluginId);
      } catch (err) {
        console.error(
          `[PluginService] rate-limiter drop during uninstall of "${pluginId}" threw:`,
          err
        );
      }

      // Delete the on-disk install. The dir is deterministic — `installPlugin`
      // always materializes to `<pluginsRoot>/<pluginId>` — so this also reaps
      // an orphaned record whose plugin failed to load. `force` makes a missing
      // dir a no-op; the retry options ride out Windows EBUSY/EPERM from handles
      // still closing during the shutdown grace window. Skip built-ins.
      if (!isBuiltin) {
        const pluginDir = path.join(this.pluginsRoot, pluginId);
        await fs.rm(pluginDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }

      // Optionally delete what the plugin kept on this machine: settings and
      // secrets, account tokens and storage, the same for a singleton as for a
      // per-project package's instances. The in-memory stores were already
      // dropped by unload, but a write one queued can still be waiting on a
      // keychain prompt, so the files go through the stores' own write queue,
      // which also keeps any such write from putting them back.
      if (wipeSettings) {
        await this.deps.wipePluginData(pluginId);
      }

      // Bookkeeping runs only after the filesystem deletion succeeds — if `fs.rm`
      // throws, the record stays so the row remains and the user can retry,
      // rather than seeing a "gone" plugin whose files are still on disk.
      this.deps.disabledPlugins.delete(pluginId);
      // Clear any blocklist-skipped row (#10891) so uninstalling a blocked
      // plugin removes its "Blocked" entry from the manager rather than
      // stranding a row whose files are already gone.
      this.deps.blockedPlugins.delete(pluginId);
      // Release the launch-time name reservation (set when a disabled plugin is
      // skipped at startup) so a same-session reinstall isn't rejected as a
      // duplicate name.
      this.deps.reservedNames.delete(pluginId);
      // Clear it from the persisted `plugins.disabled` intent list so a disabled
      // plugin can't resurrect itself on the next launch's disabled-dir re-scan.
      await this.deps.setEnabled(pluginId, true);
      const records = this.records.getInstalledRecords();
      if (pluginId in records) {
        delete records[pluginId];
        this.records.writeInstalledRecords(records);
      }
      // Last, and best-effort: the files and records are already gone, so a
      // failed sidecar write must not fail the uninstall. The next startup's
      // reconciliation pass removes the orphan (#11860).
      await this.deps
        .purgeRecipeMetadata(pluginId)
        .catch((err: unknown) =>
          console.error(
            `[PluginService] recipe metadata purge during uninstall of "${pluginId}" threw:`,
            err
          )
        );
      this.deps.broadcastProvenanceChanged();
    } finally {
      await release().catch((err) =>
        console.warn("[PluginService] Failed to release install.lock after uninstall:", err)
      );
    }
  }
}

/**
 * Whether a new version still asks for what a grant was for (#14019). A
 * capability is asked for by declaring it; "Show in attention views" by a
 * panel kind that reports activity. No manifest declares the sites it opens
 * links to, so a site is never offered back and asks again on first use.
 */
function stillAsksFor(manifest: Readonly<PluginManifest>, capability: PluginGrantKey): boolean {
  if (capability === EXTERNAL_LINK_CONSENT) return false;
  // Declaring the capability says nothing about which presets the new code may
  // use, so each preset asks again (#16324).
  if (capability === AGENT_LAUNCH_PRESET_CAPABILITY) return false;
  if (capability === PLUGIN_PANEL_ATTENTION_GRANT) {
    return manifest.contributes.panels.some((panel) => panel.reportsActivity === true);
  }
  return manifest.capabilities?.includes(capability) ?? false;
}

/**
 * The `available` preview an update check shows: the new manifest's identity
 * and capabilities, and the digest a confirm is held to.
 */
function updatePreview(
  manifest: PluginManifest,
  archiveHash: string
): Extract<PluginCheckUpdateResult, { status: "available" }> {
  return {
    status: "available",
    name: manifest.name,
    version: manifest.version,
    displayName: manifest.displayName,
    capabilities: manifest.capabilities ?? [],
    // An update can add a bypass declaration, so its review names the
    // agents that carry one (#16374). Author-controlled, so made safe to show.
    permissionBypassAgents: (manifest.contributes?.agents ?? [])
      .filter((agent) => (agent.permissionBypassArgs?.length ?? 0) > 0)
      .map((agent) => displaySafeText(agent.name)),
    archiveHash,
  };
}
