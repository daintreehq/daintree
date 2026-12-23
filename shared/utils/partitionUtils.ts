/**
 * Shared helpers for the dev-preview Chromium session partition.
 *
 * The `<webview>` in `DevPreviewPane` and any `WebContentsView` that wants to
 * share its session (cookies, localStorage, IndexedDB) must derive the exact
 * same `persist:dev-preview-*` partition string. Keeping the formula here is the
 * single source of truth.
 */

/** Normalize a single partition token to the `[a-z0-9_-]` charset. */
export function sanitizePartitionToken(value: string | undefined): string {
  const token = (value ?? "default").trim().toLowerCase();
  const sanitized = token.replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-");
  return sanitized || "default";
}

/**
 * `value` in the partition charset, one way only: lowercase letters and
 * digits stay, every other UTF-16 unit becomes `_` and four hex digits. No
 * two inputs share an output, and the output never holds `-` or `__`.
 */
function escapePartitionPart(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    out += /[a-z0-9]/.test(char) ? char : `_${value.charCodeAt(i).toString(16).padStart(4, "0")}`;
  }
  return out;
}

/** A 53-bit string hash (cyrb53), as hex. Not a secret: it only shortens names. */
function shortHash(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/**
 * Partition names are directory names, so a part is its escape while that is
 * short, and otherwise `-` and a hash of it: an escape never holds `-`, so
 * the two forms can't meet. Only a long part's hash can collide, and that
 * needs two long ids from the same source: host ids are this machine's own
 * and a host's project ids only meet that host's other projects.
 */
const MAX_ESCAPED_PART = 64;

function partitionPart(value: string): string {
  const escaped = escapePartitionPart(value);
  return escaped.length <= MAX_ESCAPED_PART ? escaped : `-${shortHash(value)}`;
}

/** The start every remote host's partition key shares; no local id begins with it. */
const REMOTE_PARTITION_KEY_START = "remote__";

/** The start every partition key for `hostId`'s projects shares. */
export function remotePartitionKeyPrefix(hostId: string): string {
  return `${REMOTE_PARTITION_KEY_START}${partitionPart(hostId)}__`;
}

/**
 * The project part of a browser or dev-preview partition: the project id, and
 * in a window attached to another machine that machine's id with it. A
 * host's project ids are its own, so without the host a host project could
 * share a local project's cookies and storage by claiming its id. The host
 * part holds no `__`, so the key reads back one way only and no two hosts
 * share one (a local id is hex and never starts `remote__`).
 */
export function partitionProjectKey(
  projectId: string | undefined,
  hostId: string | null | undefined
): string | undefined {
  if (!hostId || projectId === undefined) return projectId;
  return `${remotePartitionKeyPrefix(hostId)}${partitionPart(projectId)}`;
}

/**
 * Build the stable `persist:dev-preview-*` partition for a dev-preview panel.
 * `worktreeId` defaults to `"main"` to match the renderer's webview formula.
 */
export function buildDevPreviewPartition(
  projectId: string | undefined,
  worktreeId: string | undefined,
  panelId: string | undefined
): string {
  const projectToken = sanitizePartitionToken(projectId);
  const worktreeToken = sanitizePartitionToken(worktreeId ?? "main");
  const panelToken = sanitizePartitionToken(panelId);
  return `persist:dev-preview-${projectToken}-${worktreeToken}-${panelToken}`;
}

/**
 * True when `dirName` is the directory of a dev-preview partition whose panel
 * this machine's own saved layouts can account for. A remote host's panels are
 * saved on that host, and a `default` project part names no workspace, so
 * neither can be called orphaned from here.
 */
export function isLocalDevPreviewPartitionDirName(dirName: string): boolean {
  const prefix = "dev-preview-";
  if (!dirName.startsWith(prefix)) return false;
  const key = dirName.slice(prefix.length);
  return (
    !key.startsWith(REMOTE_PARTITION_KEY_START) &&
    !key.startsWith(`${sanitizePartitionToken(undefined)}-`)
  );
}

/** The start of every partition directory name a project's dev-preview panels use. */
export function devPreviewPartitionDirPrefix(projectId: string): string {
  return `dev-preview-${sanitizePartitionToken(projectId)}-`;
}

/**
 * The end of every partition directory name the dev-preview panel `panelId`
 * uses, whichever project or worktree it was made under: a panel keeps its id
 * when its worktree moves, so the panel part alone says who owns the storage.
 */
export function devPreviewPartitionDirSuffix(panelId: string): string {
  return `-${sanitizePartitionToken(panelId)}`;
}

/**
 * Build the per-project `persist:browser-*` partition for a Browser panel.
 *
 * Browser sessions are scoped by project (cookies/localStorage/IndexedDB for a
 * site like `localhost:3000` or `github.com` belong to the project context, not
 * a single worktree or panel instance), so this needs only `projectId`. A
 * missing id sanitizes to `persist:browser-default`.
 */
export function buildBrowserPartition(projectId: string | undefined): string {
  return `persist:browser-${sanitizePartitionToken(projectId)}`;
}

/**
 * Matches a Browser panel partition. Accepts both the scoped
 * `persist:browser-{token}` form produced by `buildBrowserPartition` and the
 * legacy bare `persist:browser` string so sessions created by older builds (or
 * still cached by Electron) keep being classified and locked down correctly.
 */
export const BROWSER_PARTITION_PATTERN = /^persist:browser(-[a-z0-9_-]+)?$/;

/**
 * True when `value` is a syntactically valid Browser panel partition.
 *
 * Returns a plain `boolean` rather than a `value is string` predicate: callers
 * pass an already-typed `string` and chain this in `||` with other partition
 * checks, where a negative type-guard branch would wrongly narrow `string` to
 * `never` (a non-browser partition is still a string).
 */
export function isBrowserPartition(value: unknown): boolean {
  return typeof value === "string" && BROWSER_PARTITION_PATTERN.test(value);
}

/**
 * The in-memory session every rendered HTML preview (`daintree-html://`) loads
 * in, as its own `<webview>` guest. Chromium has no per-frame WebRTC control,
 * so the preview can't share a WebContents or session with the app shell: main
 * gives this session a proxy that refuses every connection and gives each guest
 * the `disable_non_proxied_udp` WebRTC policy, which together leave a preview
 * no UDP and no direct TCP. No `persist:` prefix, so nothing reaches disk.
 */
export const HTML_PREVIEW_PARTITION = "daintree-html-preview";
