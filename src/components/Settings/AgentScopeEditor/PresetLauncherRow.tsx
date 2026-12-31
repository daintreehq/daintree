import { useState } from "react";
import type { AgentPreset } from "@/config/agents";
import { Input } from "@/components/ui/input";
import {
  launcherCommandProblem,
  launcherWords,
  readPresetLauncher,
} from "@shared/utils/agentPresetLauncher";
import { formatShellArgs, hasUnclosedQuote, parseShellArgs } from "@shared/utils/shellArgs";
import { SettingsRow } from "../SettingsGroup";

type Launcher = NonNullable<AgentPreset["launcher"]>;

function parseLauncher(text: string): {
  launcher?: Launcher;
  problem?: string;
} {
  if (!text.trim()) return {};
  if (hasUnclosedQuote(text)) return { problem: "Close the quote" };
  const [command = "", ...args] = parseShellArgs(text);
  const problem = launcherCommandProblem(command);
  if (problem) return { problem };
  const launcher = readPresetLauncher({ command, args });
  return launcher ? { launcher } : { problem: "Those arguments can't be used" };
}

interface PresetLauncherRowProps {
  agentName: string;
  agentCommand: string;
  presetName: string;
  /** As settings hold it, so one no launch can use still shows and can be cleared. */
  stored: unknown;
  /** `undefined` launches the agent directly again. */
  onChange: (launcher: Launcher | undefined) => void;
}

/**
 * The command a user preset runs its agent through (#18595). Saved when the
 * field is left rather than per keystroke: half a path is another executable.
 */
export function PresetLauncherRow({
  agentName,
  agentCommand,
  presetName,
  stored,
  onChange,
}: PresetLauncherRowProps) {
  const isSet = stored !== undefined && stored !== null;
  const saved = readPresetLauncher(stored);
  const savedText = saved ? formatShellArgs(launcherWords(saved)) : "";
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const commit = () => {
    if (draft === null) return;
    const parsed = parseLauncher(draft);
    if (parsed.problem) {
      setProblem(parsed.problem);
      return;
    }
    setProblem(null);
    setDraft(null);
    const nextText = parsed.launcher ? formatShellArgs(launcherWords(parsed.launcher)) : "";
    if (nextText !== savedText || (isSet && !saved)) onChange(parsed.launcher);
  };

  const error =
    problem ??
    (isSet && !saved && draft === null
      ? "The saved launcher can't be used, so launches with this preset are refused until it's changed or reset"
      : undefined);

  return (
    <SettingsRow
      id="agents-preset-launcher"
      label="Launcher"
      description={
        saved
          ? `Runs ${savedText} ${agentCommand}, then ${agentName}'s arguments. A launch is refused if the launcher can't be found.`
          : `A command that starts ${agentName} for this preset, such as a wrapper that picks the backend. Its own arguments can follow; quote words that contain spaces.`
      }
      layout="stacked"
      error={error}
      isModified={isSet}
      onReset={() => {
        setDraft(null);
        setProblem(null);
        onChange(undefined);
      }}
      resetAriaLabel={`Remove the launcher from ${presetName}`}
      control={({ labelId, descriptionId }) => (
        <Input
          className="font-mono"
          value={draft ?? savedText}
          onChange={(e) => {
            setDraft(e.target.value);
            setProblem(null);
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
          placeholder="No launcher"
          invalid={error !== undefined}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
          data-testid="preset-launcher-input"
        />
      )}
    />
  );
}
