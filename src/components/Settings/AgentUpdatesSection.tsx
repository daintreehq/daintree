import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { AgentUpdateMethod, AgentUpdateRow } from "@shared/types/ipc/agentUpdates";
import type { AgentUpdateSettings } from "@shared/types/ipc/system";
import { getAgentConfig } from "@/config/agents";
import { agentUpdatesClient, systemClient } from "@/clients";
import { BrandMark } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/CopyButton";
import { useRemoteHostName } from "@/hooks/useSettingsOwner";
import { sanitizeForClipboard } from "@/lib/clipboardSanitize";
import { formatRelativeTime } from "@/lib/formatRelativeTime";
import { pluralize } from "@/lib/pluralize";
import { cn } from "@/lib/utils";
import {
  canUpdateNow,
  useAgentUpdatesStore,
  type AgentUpdateResult,
} from "@/store/agentUpdatesStore";
import { logError } from "@/utils/logger";
import type { InventoryAgent } from "./AgentInventorySection";
import { SettingsEmptyRow, SettingsGroup, SettingsRow } from "./SettingsGroup";
import { SettingsLoadErrorBanner } from "./SettingsLoadErrorBanner";
import { SettingsSection } from "./SettingsSection";
import { SECTION_SETTINGS } from "./settingsSectionOwners";
import { SettingsSwitchCard } from "./SettingsSwitchCard";

const METHOD_LABEL: Record<AgentUpdateMethod, string> = {
  npm: "npm",
  homebrew: "Homebrew",
  uv: "uv",
  pipx: "pipx",
  winget: "WinGet",
  installer: "the vendor's installer",
};

function versionsText(row: AgentUpdateRow): string {
  const installed = row.installedVersion ?? "Version unknown";
  if (row.updateAvailable) return `${installed} → ${row.latestVersion}`;
  return row.latestVersion === null ? `${installed} · Latest version unknown` : installed;
}

/** Why the row has no Update button, or why it's off. */
function blockedText(row: AgentUpdateRow): string | null {
  if (row.updating) return null;
  if (row.method === null) {
    return "Daintree can't tell how this copy was installed. Update it the way you installed it.";
  }
  if (row.needsAdmin) return "Needs administrator rights, so run the command in a terminal.";
  if (!row.runnable) return "Run the command in a terminal to update it.";
  if (row.runningPanes === null) {
    return "Daintree can't tell whether a panel is running it, so it won't update it yet.";
  }
  if (row.runningPanes > 0) {
    return `Running in ${pluralize(row.runningPanes, "panel")}. You can update it once it's closed there.`;
  }
  return null;
}

function resultText(
  result: AgentUpdateResult,
  row: AgentUpdateRow
): { text: string; bad: boolean } {
  switch (result.status) {
    case "updated":
      return { text: `Updated to ${result.installedVersion}`, bad: false };
    case "unchanged":
      return {
        text: `The update ran, but the version is still ${result.installedVersion}. ${
          row.method ? `The latest may not have reached ${METHOD_LABEL[row.method]} yet.` : ""
        }`.trim(),
        bad: false,
      };
    case "unverified":
      return {
        text: "The update ran, but the CLI didn't report a version afterwards.",
        bad: true,
      };
    case "failed":
      return {
        text: "The update failed. You can run the command in a terminal instead.",
        bad: true,
      };
    case "in-use":
      return { text: "Not updated: a panel is running it.", bad: false };
    case "in-use-unknown":
      return {
        text: "Not updated: Daintree couldn't tell whether a panel is running it.",
        bad: true,
      };
    case "changed":
      return {
        text: "Not updated: the copy that launches changed. Check again first.",
        bad: true,
      };
    case "manual":
      return {
        text: "Not updated: it has to be updated in a terminal.",
        bad: false,
      };
    case "busy":
      return {
        text: "Not updated: an install or update of it is already running.",
        bad: false,
      };
    case "lost":
      return {
        text: `Couldn't confirm the update. ${result.message}`,
        bad: true,
      };
  }
}

/**
 * Every installed agent CLI as `installed → latest` on the machine the agents
 * run on, and updating the ones behind (#18599). Current ones sit behind a
 * disclosure, since the summary already counts them.
 */
export function AgentUpdatesSection({ agents }: { agents: InventoryAgent[] }) {
  const snapshot = useAgentUpdatesStore((state) => state.snapshot);
  const unavailable = useAgentUpdatesStore((state) => state.unavailable);
  const checkFailed = useAgentUpdatesStore((state) => state.checkFailed);
  const isUpdatingAll = useAgentUpdatesStore((state) => state.isUpdatingAll);
  const results = useAgentUpdatesStore((state) => state.results);
  const check = useAgentUpdatesStore((state) => state.check);
  const update = useAgentUpdatesStore((state) => state.update);
  const updateAll = useAgentUpdatesStore((state) => state.updateAll);
  const [showRest, setShowRest] = useState(false);
  const remoteHostName = useRemoteHostName();

  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const rows = (snapshot?.rows ?? []).filter((row) => byId.has(row.agentId));
  // One just updated stays in place with its outcome rather than vanishing.
  const listed = rows.filter((row) => row.updateAvailable || results[row.agentId] !== undefined);
  const rest = rows.filter((row) => !listed.includes(row));
  const outdated = rows.filter((row) => row.updateAvailable).length;
  const ready = rows.filter(canUpdateNow).length;
  const checkedAt = snapshot?.checkedAt ?? null;
  const isChecking = snapshot?.checking ?? false;
  const where = remoteHostName === null ? "" : ` on ${remoteHostName}`;

  const summary = unavailable
    ? `Agent CLI updates aren't available${where}`
    : checkedAt === null
      ? isChecking
        ? `Checking for updates${where}`
        : `Not checked yet${where}`
      : `${outdated === 0 ? "No updates found" : `${pluralize(outdated, "update")} available`}${where} · Checked ${formatRelativeTime(checkedAt)}`;

  const renderRow = (row: AgentUpdateRow) => {
    const agent = byId.get(row.agentId)!;
    const result = results[row.agentId];
    const outcome = result && !row.updating ? resultText(result, row) : null;
    const blocked = row.updateAvailable ? blockedText(row) : null;
    const docsUrl = getAgentConfig(row.agentId)?.install?.docsUrl;
    const offersCopy =
      row.command !== null &&
      (row.updateAvailable || result?.status === "failed") &&
      (!row.runnable || result?.status === "failed");
    return (
      <div key={row.agentId} data-agent-update={row.agentId}>
        <SettingsRow
          label={
            <span className="flex min-w-0 items-center gap-2">
              <BrandMark brandColor={agent.color} className="shrink-0">
                <agent.Icon size={16} />
              </BrandMark>
              <span className="truncate">{agent.name}</span>
            </span>
          }
          labelText={agent.name}
          description={
            <>
              <span className="tabular-nums">{versionsText(row)}</span>
              {row.updateAvailable && row.method && ` · Installed with ${METHOD_LABEL[row.method]}`}
              {!row.updateAvailable && row.problem && ` · ${row.problem}`}
            </>
          }
          note={outcome && !outcome.bad ? outcome.text : (blocked ?? undefined)}
          error={outcome?.bad ? outcome.text : undefined}
          control={
            <div className="flex shrink-0 items-center gap-2">
              {offersCopy && (
                <CopyButton
                  text={sanitizeForClipboard(row.command!)}
                  label="Copy command"
                  aria-label={`Copy command to update ${agent.name}`}
                  variant="outline"
                  size="sm"
                />
              )}
              {row.updateAvailable && row.method === null && docsUrl && (
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Open install docs for ${agent.name}`}
                  onClick={() => void systemClient.openExternal(docsUrl)}
                >
                  Open docs
                </Button>
              )}
              {(row.updating || (row.updateAvailable && row.runnable)) && (
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Update ${agent.name}`}
                  loading={row.updating}
                  disabled={!canUpdateNow(row) || isUpdatingAll}
                  onClick={() => void update(row)}
                >
                  Update
                </Button>
              )}
            </div>
          }
        />
        {result?.status === "failed" && result.output && !row.updating && (
          <pre className="mx-4 mb-3 max-h-40 overflow-auto rounded-[var(--radius-sm)] bg-overlay-subtle p-2 font-mono text-xs whitespace-pre-wrap text-text-secondary select-text">
            {result.output}
          </pre>
        )}
      </div>
    );
  };

  return (
    <SettingsSection
      id="agents-updates"
      title="CLI updates"
      description={<span role="status">{summary}</span>}
      settings={SECTION_SETTINGS.agentUpdates}
      action={
        unavailable ? undefined : (
          <>
            {(ready > 1 || isUpdatingAll) && (
              <Button
                size="sm"
                variant="outline"
                loading={isUpdatingAll}
                onClick={() => void updateAll()}
              >
                {isUpdatingAll ? "Update all" : `Update all (${ready})`}
              </Button>
            )}
            <Button size="sm" variant="outline" loading={isChecking} onClick={() => void check()}>
              Check now
            </Button>
          </>
        )
      }
    >
      <SettingsGroup>
        {checkFailed && (
          <SettingsEmptyRow
            action={
              <Button size="sm" variant="outline" onClick={() => void check()}>
                Retry
              </Button>
            }
          >
            Couldn&apos;t check for updates
          </SettingsEmptyRow>
        )}
        {listed.map(renderRow)}
        {rest.length > 0 && (
          <div>
            <button
              type="button"
              aria-expanded={showRest}
              aria-controls="agents-updates-rest"
              onClick={() => setShowRest((open) => !open)}
              className="settings-list-item group flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[var(--settings-nav-hover-bg,var(--theme-overlay-hover))] focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2"
            >
              <ChevronRight
                data-animated-chevron
                className={cn(
                  "h-3.5 w-3.5 shrink-0 text-text-secondary transition-transform duration-150 ease-out group-hover:text-text-primary",
                  showRest ? "rotate-90" : "rotate-0"
                )}
                aria-hidden="true"
              />
              <span className="flex-1 text-sm text-text-secondary transition-colors group-hover:text-text-primary">
                {showRest
                  ? "Hide agents with no update"
                  : `Show ${pluralize(rest.length, "agent")} with no update`}
              </span>
            </button>
            <div id="agents-updates-rest">
              {showRest && (
                <div className="divide-y divide-border-subtle border-t border-border-subtle">
                  {rest.map(renderRow)}
                </div>
              )}
            </div>
          </div>
        )}
        <AutoCheckRow />
      </SettingsGroup>
    </SettingsSection>
  );
}

function AutoCheckRow() {
  const [settings, setSettings] = useState<AgentUpdateSettings | null>(null);
  const [unsaved, setUnsaved] = useState<boolean | null>(null);

  useEffect(() => {
    let current = true;
    agentUpdatesClient.getSettings().then(
      (loaded) => current && setSettings(loaded),
      (error: unknown) => logError("Failed to read agent update settings", error)
    );
    return () => {
      current = false;
    };
  }, []);

  // Drawn from the default until main answers.
  const isOn = settings?.autoCheck ?? true;
  const hours = settings?.checkFrequencyHours ?? 24;

  const save = async (autoCheck: boolean) => {
    setUnsaved(null);
    try {
      // Read again: a check since may have moved `lastAutoCheck`.
      const next = { ...(await agentUpdatesClient.getSettings()), autoCheck };
      await agentUpdatesClient.setSettings(next);
      setSettings(next);
    } catch (error) {
      logError("Failed to save agent update settings", error);
      setUnsaved(autoCheck);
    }
  };

  return (
    <>
      {unsaved !== null && (
        <SettingsLoadErrorBanner
          title="Couldn't save that change"
          message="Your change wasn't saved."
          onRetry={() => void save(unsaved)}
        />
      )}
      <SettingsSwitchCard
        id="agents-updates-auto-check"
        title="Check for updates automatically"
        subtitle={`Looks for newer versions when Daintree starts and every ${pluralize(hours, "hour")}. Nothing is updated until you choose to.`}
        isEnabled={isOn}
        onChange={() => void save(!isOn)}
        isModified={!isOn}
        onReset={() => void save(true)}
      />
    </>
  );
}
