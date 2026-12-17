import { OctagonAlert, AlertTriangle } from "lucide-react";
import type { BuiltInPluginCapability } from "@shared/types/plugin";
import { displaySafeText } from "@shared/utils/displaySafeText";

/**
 * Per-capability display tier — a renderer-only visual grouping. `danger` is
 * reserved for `shell:exec` (categorically irreversible arbitrary execution);
 * `warning` covers the remaining write/mutation/network capabilities;
 * `neutral` covers read-only and clipboard capabilities. Not the authoritative
 * risk model: the install-time confirm set is `CONFIRM_TRIGGERING_CAPABILITIES`
 * in `shared/config/pluginCapabilities.ts` (e.g. `network:fetch` is warning
 * here but not confirm-triggering there). Colours follow the status tokens,
 * never the accent — risk is not a focus signal (see CLAUDE.md
 * accent-restraint).
 */
export type CapabilitySeverity = "danger" | "warning" | "neutral";

interface CapabilityMeta {
  label: string;
  description: string;
  severity: CapabilitySeverity;
}

/**
 * Human-readable copy and risk tier for every built-in capability. Lives in the
 * renderer (presentation only) — the authoritative danger verdict for the whole
 * plugin is `plugin.pluginDanger`, computed on main. Shared between the detail
 * pane's Permissions tab and the archive-install confirmation dialog so a
 * capability reads identically at install time and after.
 */
export const CAPABILITY_META = {
  "fs:project-read": {
    label: "Read project files",
    description: "View files in the open project",
    severity: "neutral",
  },
  "fs:project-write": {
    label: "Write project files",
    description: "Create, edit, or delete files in the open project",
    severity: "warning",
  },
  "fs:user-data-read": {
    label: "Read app data",
    description: "View Daintree's stored data",
    severity: "neutral",
  },
  "fs:user-data-write": {
    label: "Write app data",
    description: "Modify Daintree's stored data",
    severity: "warning",
  },
  "network:fetch": {
    label: "Make network requests",
    description: "Send and receive data over the network",
    severity: "warning",
  },
  "agent:invoke": {
    label: "Launch agents",
    description: "Start agent sessions on your behalf",
    severity: "warning",
  },
  "agent:read": {
    label: "Read agent activity",
    description: "Observe agent sessions and when terminals start and exit",
    severity: "neutral",
  },
  "agent:register": {
    label: "Register agent CLIs",
    description: "Add launchable agent commands",
    severity: "warning",
  },
  "agent:input": {
    label: "Send input to agents",
    description: "Type, press keys and submit text in running agent sessions",
    severity: "warning",
  },
  "agent:launch-preset": {
    label: "Launch agents on your presets",
    description: "Start agents on presets you approve one at a time, with their flags and env",
    severity: "warning",
  },
  "terminal:read": {
    label: "Read your terminals",
    description:
      "Read what your terminals show, which can include passwords, tokens, and other secrets",
    severity: "warning",
  },
  "terminal:input-provenance": {
    label: "See who sends terminal input",
    description:
      "See when input reaches your terminals and whether you, an assistant, or a plugin sent it, never what it says",
    severity: "neutral",
  },
  "git:read": {
    label: "Read git status",
    description: "View branch and change information",
    severity: "neutral",
  },
  "git:write": {
    label: "Run git commands",
    description: "Commit, branch, and modify git state",
    severity: "warning",
  },
  "clipboard:read": {
    label: "Read clipboard",
    description: "Access clipboard contents",
    severity: "neutral",
  },
  "clipboard:write": {
    label: "Write clipboard",
    description: "Replace clipboard contents",
    severity: "neutral",
  },
  "shell:exec": {
    label: "Run shell commands",
    description: "Execute arbitrary commands on your machine",
    severity: "danger",
  },
  // Warning, not danger: connecting to a local socket is a real escalation
  // (the Docker socket is root-equivalent), but the tier here is about how
  // loudly to render a declaration, and `danger` is reserved for the one
  // capability that is unambiguously arbitrary execution. The honest caveat —
  // that this is disclosure the host cannot enforce — belongs in the copy
  // rather than in a colour.
  "socket:connect": {
    label: "Connect to local sockets",
    description: "Talk to local services like the Docker socket",
    severity: "warning",
  },
  "mcp:expose": {
    label: "Serve tools to agents",
    description: "Offer tools to agents in projects where you turn it on",
    severity: "warning",
  },
  "project:dispatch": {
    label: "Run actions in other projects",
    description: "Send actions to a project you're not looking at, once you turn it on",
    severity: "warning",
  },
  "host:dispatch": {
    label: "Run actions on your Remote Hosts",
    description: "Send actions to projects on the hosts this computer drives, once you turn it on",
    severity: "warning",
  },
  "panel:focus-read": {
    label: "See which panel you're using",
    description:
      "Know whether you're in a terminal, browser, diff or other panel, never what it shows",
    severity: "neutral",
  },
  "notification:os": {
    label: "Send system notifications",
    description: "Show notifications outside Daintree, once you turn it on",
    severity: "neutral",
  },
  "artifact:store": {
    label: "Keep files in Daintree's cache",
    description: "Copy files you choose or it downloads into a cache it can play and upload from",
    severity: "neutral",
  },
  "preview:inspect": {
    label: "Inspect previewed pages",
    description: "Read the page and DOM in a preview to recognise a framework",
    severity: "warning",
  },
} satisfies Record<BuiltInPluginCapability, CapabilityMeta>;

export const SEVERITY_TEXT_CLASS: Record<CapabilitySeverity, string> = {
  danger: "text-status-danger",
  warning: "text-status-warning",
  neutral: "text-text-secondary",
};

/**
 * The agents in `agents` that declare their CLI's flag for skipping permission
 * prompts (#16374). Names are the plugin author's, so a bidi override can't
 * reorder the sentence they sit in.
 */
export function permissionBypassAgentNames(
  agents: readonly { name: string; permissionBypassArgs?: readonly string[] }[] | undefined
): string[] {
  return (agents ?? [])
    .filter((agent) => (agent.permissionBypassArgs?.length ?? 0) > 0)
    .map((agent) => displaySafeText(agent.name));
}

/** "Hermes", "Hermes and Acme", "Hermes, Acme and Zed". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function CapabilityRow({
  capability,
  allowedUrls,
  allowedSocketPaths,
  permissionBypassAgents,
}: {
  capability: BuiltInPluginCapability;
  allowedUrls?: string[];
  allowedSocketPaths?: string[];
  /** Contributed agents that can skip permission prompts, named under `agent:register`. */
  permissionBypassAgents?: readonly string[];
}) {
  const meta = CAPABILITY_META[capability];
  const bypassAgents =
    capability === "agent:register" && permissionBypassAgents !== undefined
      ? permissionBypassAgents
      : [];
  // A capability with a declared scope renders the concrete endpoints beneath
  // it: "connects to local sockets" is close to meaningless next to
  // "/var/run/docker.sock". Each capability reads only its own scope bucket,
  // so a network scope never decorates the socket row or vice versa.
  const scopeEntries =
    capability === "network:fetch"
      ? allowedUrls
      : capability === "socket:connect"
        ? allowedSocketPaths
        : undefined;
  const scoped = scopeEntries !== undefined && scopeEntries.length > 0;
  return (
    <li className="flex items-start gap-2">
      {meta.severity === "danger" ? (
        <OctagonAlert className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${SEVERITY_TEXT_CLASS.danger}`} />
      ) : meta.severity === "warning" ? (
        <AlertTriangle className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${SEVERITY_TEXT_CLASS.warning}`} />
      ) : (
        <span
          className="w-1.5 h-1.5 rounded-full bg-text-primary/30 shrink-0 mt-[7px]"
          aria-hidden
        />
      )}
      <div className="min-w-0">
        <div
          className={`text-xs ${meta.severity === "neutral" ? "text-text-primary" : SEVERITY_TEXT_CLASS[meta.severity]}`}
        >
          {meta.label}
        </div>
        <div className="text-2xs text-text-secondary">{meta.description}</div>
        {scoped && (
          <ul className="mt-0.5 space-y-0.5">
            {scopeEntries.map((entry) => (
              <li key={entry} className="text-2xs font-mono text-text-secondary break-all">
                {entry}
              </li>
            ))}
          </ul>
        )}
        {bypassAgents.length > 0 && (
          <div className="mt-0.5 text-2xs text-text-secondary break-words">
            {joinNames(bypassAgents)} can run without permission prompts when you turn on Skip
            permission prompts
          </div>
        )}
      </div>
    </li>
  );
}
