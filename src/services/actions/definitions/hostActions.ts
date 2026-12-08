import { z } from "zod";
import type { ActionCallbacks, ActionRegistry } from "../actionTypes";
import type { ActionContext } from "@shared/types/actions";
import { isHostSwitchBusy, requestHostSwitch } from "@/components/HostSwitch/hostSwitchRequests";
import { LOCAL_HOST_ID } from "@shared/types/remoteHosts";
import { isSettingsTab } from "@/components/Settings/settingsTabIds";
import { usePaletteStore } from "@/store/paletteStore";
import { HOSTS_OVERVIEW_ACTION_ID, HOSTS_SETTINGS_TAB } from "@/components/Hosts/hostModel";
import { requestHostsOverview } from "@/components/Hosts/Overview/hostsOverviewRequests";
import { ClientAppError } from "@/utils/clientAppError";
import { getHostListSnapshot, hasRemoteHosts } from "@/components/Hosts/hostList";
import {
  followSwitchResult,
  notifyHostSwitchFailure,
  switchToHost,
} from "@/components/Hosts/hostSwitching";
import { requestHostSettings } from "@/components/Settings/Hosts/hostSettingsRequests";

const hostIdSchema = z
  .string()
  .min(1)
  .max(64)
  .describe('A host id from the host list, or "local" for this machine.');

const switchArgsSchema = z
  .object({
    hostId: hostIdSchema.optional(),
    newWindow: z
      .boolean()
      .optional()
      .describe("Open the host in a new window instead of switching this one."),
    projectId: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Project to open, by the host's own id. Needs hostId."),
    terminalId: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Terminal to focus once shown. Needs projectId."),
  })
  // Refused before any confirmation, never dropped: a caller naming a project
  // or a terminal means to land on it.
  .superRefine((args, ctx) => {
    if (args.projectId !== undefined && !args.hostId) {
      ctx.addIssue({ code: "custom", path: ["projectId"], message: "projectId needs hostId" });
    }
    if (args.terminalId !== undefined && args.projectId === undefined) {
      ctx.addIssue({ code: "custom", path: ["terminalId"], message: "terminalId needs projectId" });
    }
  })
  .optional();

const branchSchema = z.string().min(1).max(512);

const openOnHostArgsSchema = z.object({
  hostId: hostIdSchema,
  projectId: z.string().min(1).max(512).describe("The project to open, as this window knows it."),
  newWindow: z
    .boolean()
    .optional()
    .describe("Open the project on the host in a new window instead of this one."),
  worktree: z
    .object({
      newBranch: branchSchema,
      baseBranch: branchSchema,
      fromRemote: z.boolean(),
      useExistingBranch: z.boolean(),
      relativePath: z
        .string()
        .min(1)
        .max(1024)
        .nullable()
        .describe(
          "Where the worktree goes, relative to the project folder; null for the host's pattern."
        ),
      recipeId: z.string().min(1).max(256).nullable(),
    })
    .optional()
    .describe(
      "Create this worktree on the host once the project is there, instead of handing over the current branch."
    ),
  navigateOnly: z.boolean().optional().describe("Open the host's copy as is, branch untouched."),
});

/** Listed (palette, MCP) only once a host other than this machine exists; dispatch still works. */
function anyRemoteHost(): boolean {
  return hasRemoteHosts(getHostListSnapshot());
}

function openHostsSettings(callbacks: ActionCallbacks): void {
  // The Hosts tab registers only where Remote Hosts exists; until it does,
  // Settings opens on its first page rather than failing.
  const tab: string = HOSTS_SETTINGS_TAB;
  if (isSettingsTab(tab)) callbacks.onOpenSettingsTab({ tab });
  else callbacks.onOpenSettings();
}

async function assertKnownHost(hostId: string): Promise<void> {
  if (hostId === LOCAL_HOST_ID) return;
  const hosts = await window.electron.remoteHosts.list();
  if (!hosts.some((entry) => entry.descriptor.id === hostId)) {
    throw new ClientAppError(
      "NOT_FOUND",
      `No host with id "${hostId}"`,
      "That host isn't in the host list."
    );
  }
}

/**
 * Remote Hosts actions. Registered only where Remote Hosts is supported, so
 * they never reach the palette or the MCP manifest on Windows.
 */
export function registerHostActions(actions: ActionRegistry, callbacks: ActionCallbacks): void {
  actions.set("host.switch", () => ({
    id: "host.switch",
    title: "Switch host…",
    description:
      'Move this window to another Daintree host. No args opens the host palette; hostId ("local" or listed) opens this project there, else its last project, else its project list.',
    paletteDescription: "Choose another Daintree host for this window",
    category: "workspace",
    kind: "command",
    // Moves the window the person is looking at to another machine: an agent
    // (a local MCP client, or a host's through reverse dispatch) asks first.
    danger: "confirm",
    dangerRationale:
      "Moves this window to another machine: the projects, terminals and agents it shows are that host's from then on.",
    scope: "renderer",
    keywords: ["host", "machine", "remote", "ssh", "server", "switch"],
    nonRepeatable: true,
    isVisible: anyRemoteHost,
    argsSchema: switchArgsSchema,
    // Every failure past argument parsing is presented by the shared host-switch presenter.
    selfNotifiesOnExecutionError: true,
    run: async (args: unknown) => {
      const parsed = switchArgsSchema.parse(args);
      if (!parsed?.hostId) {
        // With only this machine there is nowhere to switch to; adding a host is the next step.
        if (anyRemoteHost()) usePaletteStore.getState().openPalette("host-switcher");
        else openHostsSettings(callbacks);
        return;
      }
      const { hostId, projectId, terminalId } = parsed;
      const newWindow = parsed.newWindow ?? false;
      const focusIntent =
        terminalId === undefined
          ? undefined
          : { intent: "focus-panel" as const, panelId: terminalId };
      try {
        await assertKnownHost(hostId);
        const result = await window.electron.remoteHosts.switchWindowHost({
          hostId,
          newWindow,
          ...(projectId === undefined ? {} : { projectId }),
          ...(focusIntent === undefined ? {} : { focusIntent }),
        });
        // With nothing to return to on that host, its project list opens for
        // the person at this screen to pick from.
        followSwitchResult(result);
        return result;
      } catch (error) {
        // Read the way every other way of switching reads it, then still
        // failed, so whoever dispatched the action hears that it didn't happen.
        notifyHostSwitchFailure(
          hostId,
          error,
          () => void switchToHost(hostId, newWindow, projectId, { focusIntent }),
          {
            reconnect: () =>
              void switchToHost(hostId, newWindow, projectId, { focusIntent, reconnect: true }),
          }
        );
        throw error;
      }
    },
  }));

  actions.set("host.add", () => ({
    id: "host.add",
    title: "Add host…",
    description:
      "Open Settings → Hosts to add another machine this one can run projects on over SSH.",
    category: "workspace",
    kind: "command",
    danger: "safe",
    scope: "renderer",
    keywords: ["host", "machine", "remote", "ssh", "server", "add"],
    nonRepeatable: true,
    run: async () => {
      // Opens the add flow itself, not just the list it lives on.
      requestHostSettings({ kind: "add" });
      openHostsSettings(callbacks);
    },
  }));

  actions.set(HOSTS_OVERVIEW_ACTION_ID, () => ({
    id: HOSTS_OVERVIEW_ACTION_ID,
    title: "Hosts overview…",
    description:
      "Open the hosts overview: one card per machine with its recent CPU and memory pressure, observed agent counts, open projects, version, link latency, who drives it, and active port forwards. Clicking a card switches this window to that host.",
    paletteDescription: "See every host's load, agents, projects and port forwards",
    category: "workspace",
    kind: "command",
    danger: "safe",
    scope: "renderer",
    keywords: ["host", "hosts", "machine", "remote", "overview", "metrics", "fleet", "ports"],
    nonRepeatable: true,
    isVisible: anyRemoteHost,
    run: async () => {
      if (!requestHostsOverview()) {
        throw new ClientAppError(
          "UNSUPPORTED",
          "No view can show the hosts overview",
          "Couldn't open the hosts overview in this window."
        );
      }
    },
  }));

  // The confirmations live in the dialog: an agent dispatching this gets
  // exactly what a click does — nothing is pushed or cloned until the user
  // picks a step there.
  actions.set("project.openOnHost", () => ({
    id: "project.openOnHost",
    title: "Open project on host…",
    description:
      "Open this project on another host via git: finds the host's copy by remote URL or clones it, then offers a worktree. Opens a dialog that confirms every step.",
    category: "project",
    kind: "command",
    danger: "safe",
    scope: "renderer",
    nonRepeatable: true,
    isVisible: anyRemoteHost,
    argsSchema: openOnHostArgsSchema,
    run: async (args: unknown, ctx: ActionContext) => {
      const parsed = openOnHostArgsSchema.parse(args);
      await assertKnownHost(parsed.hostId);
      const windowHost = window.__DAINTREE_HOST_ID__?.id ?? LOCAL_HOST_ID;
      if (parsed.hostId === windowHost) {
        throw new ClientAppError(
          "VALIDATION",
          "The project is already on that host",
          "This window is already on that host."
        );
      }
      // A dialog part way through a push or a clone keeps going; a new request would orphan it.
      if (isHostSwitchBusy()) {
        throw new ClientAppError(
          "VALIDATION",
          "A host switch is already running",
          "A host switch is already running. Finish or cancel it first."
        );
      }
      const navigateOnly = parsed.navigateOnly === true && !parsed.worktree;
      const worktreePath =
        !navigateOnly && ctx.projectId === parsed.projectId
          ? (ctx.activeWorktreePath ?? null)
          : null;
      const requestId = requestHostSwitch({
        toHostId: parsed.hostId,
        projectId: parsed.projectId,
        worktreePath,
        newWindow: parsed.newWindow ?? false,
        worktree: parsed.worktree ?? null,
        navigateOnly,
        // An agent (a host's MCP included) or a plugin opens the dialog; only a person's click moves the window.
        askFirst: ctx.dispatchSource === "agent" || ctx.dispatchSource === "plugin",
      });
      if (requestId === null) {
        throw new ClientAppError(
          "UNSUPPORTED",
          "No view can show the host switch dialog",
          "Couldn't open the host switch dialog in this window."
        );
      }
      return { requestId };
    },
  }));
}
