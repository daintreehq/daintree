import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "../SettingsGroup";
import { stripCcrPrefix } from "./scopeUtils";
import type { AgentPreset } from "@/config/agents";
import { resolveDangerousMode, type PermissionLevel } from "@shared/types";
import { PERMISSION_LEVEL_LABELS } from "@/lib/permissionLabels";
import { formatPresetArgs } from "@/utils/presetArgs";
import { isSecretEnvEntry, maskSecretValue } from "@/utils/secretDetection";

interface ReadOnlyDetailProps {
  scopeKind: "ccr" | "project" | "shipped";
  /** The plugin a shipped preset came with; absent for one Daintree ships. */
  pluginName?: string;
  selectedPreset: AgentPreset;
  agentName: string;
  /** The agent's own arguments, used when the preset sets none. */
  agentCustomFlags: string;
  /** Resolved the way a launch resolves them, preset over agent over global. */
  effectiveLevel: PermissionLevel;
  onDuplicate: (preset: AgentPreset) => void;
}

/**
 * A project, CCR or shipped preset, as read-only rows under the preset picker. Each launch
 * setting shows the value a launch would actually get and where it comes from, so a
 * preset that sets nothing still answers "what will this do". The way to change one is
 * to duplicate it, so that is the first row's action.
 */
export function ReadOnlyDetail({
  scopeKind,
  pluginName,
  selectedPreset,
  agentName,
  agentCustomFlags,
  effectiveLevel,
  onDuplicate,
}: ReadOnlyDetailProps) {
  const displayName =
    scopeKind === "ccr" ? stripCcrPrefix(selectedPreset.name) : selectedPreset.name;
  const env = Object.entries(selectedPreset.env ?? {});
  const source =
    scopeKind === "project"
      ? "It lives in this project's .daintree/presets folder, so edits belong in the repository"
      : scopeKind === "ccr"
        ? "It comes from your Claude Code Router config"
        : pluginName === undefined
          ? "It comes with Daintree, so an update can change it"
          : `It comes with the ${pluginName} plugin, so an update to the plugin can change it`;
  const fromPreset = "Set by this preset";
  const fromAgent = `Follows ${agentName}'s own setting`;

  const presetSetsArgs = selectedPreset.customFlags !== undefined;
  const args = presetSetsArgs ? selectedPreset.customFlags : agentCustomFlags;
  const presetSetsSkip = resolveDangerousMode(selectedPreset) !== "inherit";

  const value = (text: string) => <span className="text-sm text-text-primary">{text}</span>;

  // Keyed by preset as well as name, so switching presets never carries a
  // revealed value across.
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const revealKey = (k: string) => `${selectedPreset.id}\u0000${k}`;
  const toggleReveal = (k: string) =>
    setRevealed((prev) => {
      const next = new Set(prev);
      const id = revealKey(k);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      <SettingsRow
        label="Make an editable copy"
        description={source}
        control={
          <Button
            size="sm"
            variant="outline"
            onClick={() => onDuplicate(selectedPreset)}
            aria-label={`Duplicate ${displayName}`}
          >
            Duplicate as custom
          </Button>
        }
      />
      {scopeKind !== "ccr" && selectedPreset.description && (
        <SettingsRow label="Description" description={selectedPreset.description} />
      )}
      {env.length > 0 && (
        <SettingsRow
          label="Environment variables"
          description={`Added to ${agentName}'s own variables, replacing any with the same name`}
          layout="stacked"
          control={
            <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 font-mono text-xs select-text">
              {env.map(([k, v]) => {
                const secret = isSecretEnvEntry(k, v);
                const masked = secret && !revealed.has(revealKey(k));
                return (
                  <div key={k} className="contents">
                    <dt className="text-text-primary">{k}</dt>
                    {/* Wrapped, never truncated: an endpoint or model id is exactly
                        what someone opens this to read. A token is not — router
                        presets carry auth tokens, and this panel is read on shared
                        screens — so it is masked until asked for. */}
                    <dd className="flex min-w-0 items-start gap-2">
                      <span className="min-w-0 flex-1 break-all text-text-secondary">
                        {masked ? (
                          <>
                            <span aria-hidden="true">{maskSecretValue(v)}</span>
                            <span className="sr-only">Hidden</span>
                          </>
                        ) : (
                          v
                        )}
                      </span>
                      {secret && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="-my-1 shrink-0"
                          onClick={() => toggleReveal(k)}
                          aria-pressed={!masked}
                          aria-label={`Show value of ${k}`}
                          data-testid="preset-env-reveal"
                        >
                          {masked ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
                        </Button>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          }
        />
      )}
      {scopeKind === "shipped" && !!selectedPreset.args?.length && (
        <SettingsRow
          label="Preset arguments"
          description={`Added to every ${agentName} launch on this preset`}
          layout="stacked"
          control={
            <code className="block whitespace-pre-wrap break-all font-mono text-xs text-text-primary select-text">
              {formatPresetArgs(selectedPreset.args)}
            </code>
          }
        />
      )}
      {args ? (
        <SettingsRow
          label="Custom arguments"
          description={presetSetsArgs ? fromPreset : fromAgent}
          layout="stacked"
          control={
            <code className="block whitespace-pre-wrap break-all font-mono text-xs text-text-primary select-text">
              {args}
            </code>
          }
        />
      ) : (
        <SettingsRow
          label="Custom arguments"
          description={presetSetsArgs ? fromPreset : fromAgent}
          control={value("None")}
        />
      )}
      <SettingsRow
        label="Permission prompts"
        description={presetSetsSkip ? fromPreset : fromAgent}
        control={value(PERMISSION_LEVEL_LABELS[effectiveLevel])}
      />
    </>
  );
}
