import { existsSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { readdir } from "node:fs/promises";
import { matchesGlob, normalize, relative, resolve } from "node:path";
import { probeInotifyInstance, type InotifyInstanceFailure } from "./inotifyCapacity.js";
import parcelWatcher, {
  type AsyncSubscription,
  type BackendType,
  type Event as ParcelWatcherEvent,
  type Options,
  type SubscribeCallback,
} from "@parcel/watcher";

/**
 * @parcel/watcher 2.6.0 mutates its process-global backend registry from the
 * JavaScript thread during subscribe/unsubscribe construction and from a
 * libuv worker while the last unsubscribe completes. The registry has no
 * global lock, so overlapping lifecycle operations can corrupt it and crash
 * the process (parcel-bundler/watcher#259).
 *
 * Keep the native transitions serial on macOS/Linux while leaving every
 * established watcher fully concurrent. Windows bypasses this native backend
 * entirely below. This queue is deliberately failure-tolerant: one rejected
 * arm/teardown must not poison every watcher created afterwards.
 */
let lifecycleBusy = false;
const lifecycleQueue: Array<() => void> = [];
const lifecycleIdleWaiters = new Set<() => void>();
const liveSubscriptions = new Set<AsyncSubscription>();

function enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const finish = (): void => {
      const next = lifecycleQueue.shift();
      if (next) {
        next();
        return;
      }
      lifecycleBusy = false;
      for (const waiter of lifecycleIdleWaiters) waiter();
      lifecycleIdleWaiters.clear();
    };

    const run = (): void => {
      lifecycleBusy = true;
      let result: Promise<T>;
      try {
        result = operation();
      } catch (error) {
        reject(error);
        finish();
        return;
      }
      void Promise.resolve(result).then(
        (value) => {
          resolve(value);
          finish();
        },
        (error: unknown) => {
          reject(error);
          finish();
        }
      );
    };

    if (lifecycleBusy) lifecycleQueue.push(run);
    else run();
  });
}

/**
 * Teardown is fire-and-forget at most call sites, so a rejection left unobserved
 * surfaces as an unhandled rejection and takes the whole host process down.
 * Removing an inotify watch whose directory is already gone fails with EINVAL,
 * which is routine, so observe it here and still hand the rejection to callers
 * that await the teardown.
 */
function observeTeardown(dir: string, teardown: Promise<void>): Promise<void> {
  teardown.catch((error: unknown) => {
    console.warn(
      `[parcelWatcher] unsubscribe failed for ${dir}: ${error instanceof Error ? error.message : String(error)}`
    );
  });
  return teardown;
}

function waitForLifecycleIdle(): Promise<void> {
  if (!lifecycleBusy && lifecycleQueue.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => lifecycleIdleWaiters.add(resolve));
}

/**
 * Backend pin for every remaining `@parcel/watcher` subscription.
 *
 * `getBackend("default")` probes `WatchmanBackend::checkAvailable()` before the
 * native platform backend, and that probe is a `popen("watchman ...")`. The
 * shared-backend cache is dropped once subscriptions hit zero, so every
 * teardown-to-re-arm cycle pays the probe again. macOS short-circuits on
 * FSEvents before watchman is tested; Linux does not.
 *
 * The trade: users who happen to have watchman installed lose automatic
 * selection of it — a capability Daintree neither advertises nor tests — in
 * exchange for deterministic process behaviour. Windows subscriptions use the
 * fs.watch implementation below instead of Parcel's unsafe Windows backend.
 *
 * Platforms outside this map (BSD, where parcel compiles kqueue) are left
 * unpinned: `BackendType` has no `kqueue` member, so parcel must choose.
 */
const BACKEND_BY_PLATFORM: Partial<Record<NodeJS.Platform, BackendType>> = {
  darwin: "fs-events",
  linux: "inotify",
};

/**
 * Subscribe options carrying the pinned backend, spreadable into a call site's
 * own options. Reads `process.platform` per call rather than at module load so
 * the pin follows the running platform under test.
 */
export function parcelWatcherBackendOption(): { backend?: BackendType } {
  const backend = BACKEND_BY_PLATFORM[process.platform];
  return backend ? { backend } : {};
}

/**
 * `FSEventStreamSetExclusionPaths` accepts at most eight paths. Past that the
 * call fails and applies none of them, and @parcel/watcher discards its result,
 * so overshooting silently loses every exclusion rather than the surplus.
 */
export const MAX_PARCEL_EXCLUSION_PATHS = 8;

/**
 * Most literal exclusions handed to the inotify backend. Each is a prefix
 * compare on every event and on every directory the initial walk visits, so
 * the list stays short even though inotify has no OS-level cap.
 */
export const MAX_INOTIFY_EXCLUSION_PATHS = 64;

/** How many literal exclusions this platform's backend applies natively. */
export function parcelExclusionSlots(platform: NodeJS.Platform = process.platform): number {
  if (platform === "darwin") return MAX_PARCEL_EXCLUSION_PATHS;
  if (platform === "linux") return MAX_INOTIFY_EXCLUSION_PATHS;
  return 0;
}

/**
 * Pick which of `candidates` (paths relative to `root` with `/` separators,
 * highest priority first) to pass as literal `ignore` entries so they become
 * exclusions below the JavaScript filter.
 *
 * @parcel/watcher compiles globs into a filter that runs after delivery; only
 * non-glob strings reach `FSEventStreamSetExclusionPaths` on macOS, and on
 * Linux the same literals stop the inotify walk from adding a watch per
 * directory beneath them. The paths stay relative so Parcel resolves them
 * against the subscription root; an absolute path under an ancestor containing
 * `[` or `(` would read as a glob, and so would a candidate containing one,
 * which is why those are skipped and simply stay delivered.
 *
 * Only real directories qualify: a symlink's contents are not under the
 * watched tree, and a linked worktree's `.git` is a file. Candidates must be
 * spelled as the directory entries are: on case-insensitive APFS a lookup of
 * `build` finds `Build/`, which FSEvents would then silence. Existence is
 * sampled once, so a directory created after subscribe is only excluded from
 * the next re-arm on.
 *
 * Not on Windows: its fs.watch adapter matches literals case-insensitively
 * after delivery, so there they would hide more than git does and save nothing.
 */
export async function resolveParcelWatcherExclusions(
  root: string,
  candidates: readonly string[]
): Promise<string[]> {
  const cap = parcelExclusionSlots();
  const chosen: string[] = [];
  // Entries per parent directory, read once each: a directory entry carries the
  // exact on-disk spelling and says whether it is a link, which `lstat` on a
  // case-insensitive volume would not.
  const listings = new Map<string, Promise<Map<string, boolean> | null>>();
  const listDirectories = (parent: string): Promise<Map<string, boolean> | null> => {
    let listing = listings.get(parent);
    if (!listing) {
      listing = readdir(resolve(root, parent), { withFileTypes: true }).then(
        (entries) => new Map(entries.map((entry) => [entry.name, entry.isDirectory()])),
        () => null
      );
      listings.set(parent, listing);
    }
    return listing;
  };
  for (const candidate of candidates) {
    if (chosen.length >= cap) break;
    if (
      !candidate ||
      isGlobPattern(candidate) ||
      candidate.startsWith("/") ||
      candidate.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      continue;
    }
    // A candidate beneath one already chosen is covered by it.
    if (chosen.some((dir) => candidate.startsWith(`${dir}/`))) continue;
    // Every segment, not just the leaf: a parent spelled in the wrong case
    // still opens on a case-insensitive volume.
    const segments = candidate.split("/");
    let parent = ".";
    let isRealDirectory = true;
    for (const segment of segments) {
      const listing = await listDirectories(parent);
      if (listing?.get(segment) !== true) {
        isRealDirectory = false;
        break;
      }
      parent = parent === "." ? segment : `${parent}/${segment}`;
    }
    if (isRealDirectory) chosen.push(candidate);
  }
  return chosen;
}

function slashPath(value: string): string {
  return normalize(value).replaceAll("\\", "/");
}

function isGlobPattern(value: string): boolean {
  return /[*?[\]{}()!+@]/.test(value);
}

/**
 * Compile the subset of Parcel's ignore contract used by Daintree's watcher
 * call sites. Matching stays relative for globs/RegExp values and absolute for
 * literal paths, just like @parcel/watcher's wrapper.
 */
function createWindowsIgnorePredicate(dir: string, options: Options): (path: string) => boolean {
  const root = resolve(dir);
  const matchers = (options.ignore ?? []).map<(path: string, relativePath: string) => boolean>(
    (pattern) => {
      if (pattern instanceof RegExp) {
        if (pattern.flags !== "") {
          throw new Error(
            `RegExp ignore patterns must not have flags (got /${pattern.source}/${pattern.flags}). Flags are not supported by the watcher matcher.`
          );
        }
        return (_path, relativePath) => pattern.test(relativePath);
      }

      if (isGlobPattern(pattern)) {
        const glob = pattern.replaceAll("\\", "/");
        return (_path, relativePath) => matchesGlob(relativePath, glob);
      }

      const ignoredPath = slashPath(resolve(root, pattern)).toLowerCase();
      return (path) => {
        const candidate = slashPath(path).toLowerCase();
        return candidate === ignoredPath || candidate.startsWith(`${ignoredPath}/`);
      };
    }
  );

  return (path) => {
    const relativePath = slashPath(relative(root, path));
    return matchers.some((matches) => matches(path, relativePath));
  };
}

/**
 * Windows-only replacement for @parcel/watcher subscriptions.
 *
 * @parcel/watcher 2.6.0 destroys the OVERLAPPED storage for an outstanding
 * ReadDirectoryChangesW request from a libuv worker during unsubscribe. The
 * kernel can then deliver a completion APC carrying that freed pointer
 * (parcel-bundler/watcher#262), which is the 0xC0000005 crash seen when
 * worktree monitors rotate or stop. JavaScript lifecycle serialization cannot
 * repair that native use-after-free.
 *
 * Node's recursive fs.watch uses the same Windows facility behind a lifecycle
 * implementation owned by libuv, so close() drains safely. Daintree only needs
 * a recursive dirty signal; each consumer already debounces and re-scans its
 * authoritative state. The five-minute worktree heartbeat and 90-second
 * topology poll remain the overflow/missed-event safety nets.
 */
async function subscribeWindowsWatcher(
  dir: string,
  callback: SubscribeCallback,
  options: Options
): Promise<AsyncSubscription> {
  const root = resolve(dir);
  const isIgnored = createWindowsIgnorePredicate(root, options);
  let active = true;
  const watcher: FSWatcher = fsWatch(
    root,
    { recursive: true, encoding: "utf8" },
    (eventType, filename: string | null) => {
      if (!active) return;
      const eventPath = filename === null ? root : resolve(root, filename);
      if (isIgnored(eventPath)) return;
      const type: ParcelWatcherEvent["type"] =
        eventType === "change" ? "update" : existsSync(eventPath) ? "create" : "delete";
      callback(null, [{ path: eventPath, type }]);
    }
  );

  let unsubscribePromise: Promise<void> | null = null;
  const subscription: AsyncSubscription = {
    unsubscribe(): Promise<void> {
      if (!unsubscribePromise) {
        active = false;
        liveSubscriptions.delete(subscription);
        try {
          watcher.close();
          unsubscribePromise = Promise.resolve();
        } catch (error) {
          unsubscribePromise = observeTeardown(dir, Promise.reject(error));
        }
      }
      return unsubscribePromise;
    },
  };

  watcher.on("error", (error) => {
    if (active) callback(error, []);
  });
  liveSubscriptions.add(subscription);
  return subscription;
}

const INOTIFY_INSTANCE_FAILURE_REASONS: Record<InotifyInstanceFailure, string> = {
  EMFILE: "no inotify instance is available (fs.inotify.max_user_instances is used up)",
  ENFILE: "the system's open file table is full",
  ENOMEM: "the kernel is out of memory for inotify",
};

/**
 * Subscribe through the process-wide lifecycle queue.
 *
 * The returned teardown is idempotent as well as serialized. Callers may keep
 * their existing fire-and-forget disposal style; process owners that need a
 * hard shutdown boundary can use the helpers below to await the queue.
 */
export function subscribeParcelWatcher(
  dir: string,
  callback: SubscribeCallback,
  options: Options = {}
): Promise<AsyncSubscription> {
  if (process.platform === "win32") {
    return subscribeWindowsWatcher(dir, callback, options);
  }

  return enqueueLifecycle(async () => {
    // A subscribe may start Parcel's shared inotify backend (the first one in
    // the process, or after Parcel dropped it on an error), and 2.6.0 signals
    // that start only once inotify_init1 has succeeded: with the user's
    // fs.inotify.max_user_instances used up, subscribe() blocks the JavaScript
    // thread forever. Whether a backend is live can't be read from here, so
    // every Linux subscribe checks first and is refused instead; callers fall
    // back as they do for any watcher failure.
    const failure = process.platform === "linux" ? await probeInotifyInstance(dir) : null;
    if (failure) {
      throw Object.assign(
        new Error(`Unable to initialize inotify: ${INOTIFY_INSTANCE_FAILURE_REASONS[failure]}`),
        { code: failure }
      );
    }
    return parcelWatcher.subscribe(dir, callback, {
      ...options,
      ...parcelWatcherBackendOption(),
    });
  }).then((nativeSubscription) => {
    let unsubscribePromise: Promise<void> | null = null;
    const subscription: AsyncSubscription = {
      unsubscribe(): Promise<void> {
        if (!unsubscribePromise) {
          liveSubscriptions.delete(subscription);
          unsubscribePromise = observeTeardown(
            dir,
            enqueueLifecycle(() => nativeSubscription.unsubscribe())
          );
        }
        return unsubscribePromise;
      },
    };
    liveSubscriptions.add(subscription);
    return subscription;
  });
}

/**
 * Read-only snapshot for teardown diagnostics. `subscriptions` drops as soon as
 * an unsubscribe is requested, before the native teardown finishes, so a zero
 * there only means release was asked for; `lifecycleOps` is what is still
 * running or queued behind the serialization lock.
 */
export function getParcelWatcherLifecycleStats(): {
  subscriptions: number;
  lifecycleOps: number;
} {
  return {
    subscriptions: liveSubscriptions.size,
    lifecycleOps: lifecycleQueue.length + (lifecycleBusy ? 1 : 0),
  };
}

/** Wait until every lifecycle operation already queued by callers has settled. */
export async function settleParcelWatcherLifecycle(): Promise<void> {
  for (;;) {
    await waitForLifecycleIdle();
    // Let promise continuations enqueue disposal after a superseded arm.
    await Promise.resolve();
    if (!lifecycleBusy && lifecycleQueue.length === 0) return;
  }
}

/**
 * Process-teardown helper for short-lived perf children. Product services own
 * their subscriptions individually; a child that is about to exit owns all of
 * them and must release the native backend before deleting fixtures or calling
 * process.exit().
 */
export async function closeAllParcelWatcherSubscriptions(): Promise<void> {
  for (;;) {
    await settleParcelWatcherLifecycle();
    const subscriptions = [...liveSubscriptions];
    if (subscriptions.length === 0) return;
    await Promise.allSettled(subscriptions.map((subscription) => subscription.unsubscribe()));
  }
}
