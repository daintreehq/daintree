import { createHash } from "node:crypto";

/**
 * Tool names for a client that refuses the dotted ones (#18461). Antigravity
 * (agy 1.5.30+) holds `mcp_<server>_<tool>` to `^[a-zA-Z0-9_-]{1,64}$` and drops
 * every tool that fails it, so its sessions are listed under aliases and their
 * calls resolved back to the canonical id. Every other client keeps the dotted
 * ids, which stay the public contract.
 */
export type McpToolNameStyle = "underscore";

/**
 * agy prefixes `mcp_daintree_` (13 characters) and caps the whole at 64. A
 * plugin action listed to a project Assistant names its 64-character project
 * id, so it can run far past this.
 */
export const UNDERSCORE_TOOL_NAME_MAX_LENGTH = 51;

const HASH_LENGTH = 16;
// The tail, not the head: a project plugin action starts with its project id
// and ends with the part a model can recognise.
const TAIL_LENGTH = UNDERSCORE_TOOL_NAME_MAX_LENGTH - HASH_LENGTH - 1;

function sanitize(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function shortened(id: string, base: string, attempt: number): string {
  const hash = createHash("sha256").update(`${id}\0${attempt}`).digest("hex");
  return `${base.slice(-TAIL_LENGTH)}_${hash.slice(0, HASH_LENGTH)}`;
}

/**
 * One session's names. A name, once given, is never given to another id for
 * the rest of the session, even after its own id leaves the surface: a client
 * holding a listing from before can then only ever reach the tool it was shown.
 */
export class ToolNameAliases {
  private readonly aliasById = new Map<string, string>();
  private readonly idByAlias = new Map<string, string>();

  /** Names every id not named yet. Ids already in the alphabet claim their own spelling first. */
  assign(ids: Iterable<string>): void {
    const fresh = [...new Set(ids)].filter((id) => !this.aliasById.has(id)).sort();
    const fitsAsIs = (id: string) =>
      sanitize(id) === id && id.length <= UNDERSCORE_TOOL_NAME_MAX_LENGTH;
    const ordered = [...fresh.filter(fitsAsIs), ...fresh.filter((id) => !fitsAsIs(id))];
    for (const id of ordered) {
      const base = sanitize(id);
      let attempt = 0;
      let alias =
        base.length <= UNDERSCORE_TOOL_NAME_MAX_LENGTH ? base : shortened(id, base, attempt++);
      while (this.idByAlias.has(alias)) alias = shortened(id, base, attempt++);
      this.aliasById.set(id, alias);
      this.idByAlias.set(alias, id);
    }
  }

  /** The name an id was given; the id itself when it was never named. */
  aliasOf(id: string): string {
    return this.aliasById.get(id) ?? id;
  }

  /** The canonical id behind a name this session handed out. */
  idOf(alias: string): string | undefined {
    return this.idByAlias.get(alias);
  }
}
