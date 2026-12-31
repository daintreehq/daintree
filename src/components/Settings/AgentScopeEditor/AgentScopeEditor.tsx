import { Fragment, useRef, type Dispatch, type SetStateAction } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PresetSelector } from "../PresetSelector";
import { SettingsSection } from "../SettingsSection";
import { SETTINGS_CONTROL_WIDTH, SettingsGroup, SettingsRow } from "../SettingsGroup";
import { useAgentScope, type EditPick } from "./useAgentScope";
import { ScopeBadge, describeScope } from "./ScopeBanner";
import { CustomPresetChrome, PresetDeleteRow } from "./CustomPresetChrome";
import { BehavioralControls } from "./BehavioralControls";
import { EnvBlock } from "./EnvBlock";
import { FallbackChainEditor } from "./FallbackChainEditor";
import { PresetAccountRow } from "./PresetAccountRow";
import { PresetLauncherRow } from "./PresetLauncherRow";
import { ReadOnlyDetail } from "./ReadOnlyDetail";
import { savedPresetStatus, storedFallbacksFor } from "./scopeUtils";
import { getAgentConfig, type AgentPreset } from "@/config/agents";
import type { AgentSettingsEntry } from "@shared/types";
import type { PresetInventoryState } from "@shared/utils/agentPresets";

interface AgentScopeEditorProps {
  agentId: string;
  activeEntry: AgentSettingsEntry;
  ccrPresets: AgentPreset[] | undefined;
  projectPresets: AgentPreset[] | undefined;
  presetInventory: PresetInventoryState;
  editingPresetId: string | null;
  setEditingPresetId: (id: string | null) => void;
  editPick: EditPick;
  setEditPick: Dispatch<SetStateAction<EditPick>>;
  editName: string;
  setEditName: (name: string) => void;
  lastEditTimeRef: React.MutableRefObject<number>;
  setIsAddDialogOpen: (open: boolean) => void;
  setAddDialogAgentId: (id: string | null) => void;
  updateAgent: (id: string, patch: Partial<AgentSettingsEntry>) => Promise<void>;
  onSettingsChange?: () => void;
}

/**
 * The preset an agent launches with, and that preset's settings.
 *
 * Two pickers with two jobs. "Launch preset" is the only control that saves which preset
 * new sessions use. "Edit preset" only chooses which preset the rows under it edit (or,
 * for a read-only source, show); it saves nothing, and marks the launch preset in its
 * list. One group: the edit picker is the parent the rest depends on.
 */
export function AgentScopeEditor(props: AgentScopeEditorProps) {
  const scope = useAgentScope(props);
  const addPresetButtonRef = useRef<HTMLButtonElement>(null);
  const agentName = scope.agentCfg?.name ?? props.agentId;
  const agentColor = scope.agentCfg?.color ?? "var(--theme-text-secondary)";
  // The rows below would edit the agent's own settings, which isn't what a
  // launch with the saved preset uses, so they wait for it to load.
  const selectionLoading =
    savedPresetStatus(scope.editedPresetId, scope.allPresets, props.presetInventory) === "loading";
  const launchLoading =
    savedPresetStatus(scope.launchPresetId, scope.allPresets, props.presetInventory) === "loading";
  const isLaunchPreset = scope.editedPresetId === scope.launchPresetId;

  return (
    <SettingsSection
      id="agents-presets"
      title="Launch preset"
      description="A preset bundles environment variables, arguments and permissions under one name"
      action={
        <Button
          ref={addPresetButtonRef}
          size="sm"
          variant="outline"
          data-testid="preset-add-button"
          onClick={scope.openAddDialog}
        >
          <Plus aria-hidden="true" />
          Add preset
        </Button>
      }
    >
      <SettingsGroup>
        <SettingsRow
          label="Launch preset"
          description={
            launchLoading
              ? `New ${agentName} sessions launch with the saved preset once it loads`
              : `New ${agentName} sessions launch with this preset. A worktree can still pick a preset of its own.`
          }
          control={({ labelId, descriptionId }) => (
            <div className={SETTINGS_CONTROL_WIDTH.wide}>
              <PresetSelector
                selectedPresetId={scope.launchPresetId ?? undefined}
                allPresets={scope.allPresets}
                ccrPresets={scope.ccrPresets ?? []}
                projectPresets={scope.projectPresets ?? []}
                shippedPresets={scope.shippedPresets}
                customPresets={scope.customPresets ?? []}
                selectionLoading={launchLoading}
                onChange={scope.handleLaunchPresetChange}
                agentColor={agentColor}
                triggerTestId="launch-preset-selector-trigger"
                aria-labelledby={labelId}
                aria-describedby={descriptionId}
              />
            </div>
          )}
        />

        <SettingsRow
          label="Edit preset"
          accessory={
            <ScopeBadge scopeKind={scope.scopeKind} pluginName={scope.shippedPresets?.pluginName} />
          }
          description={
            selectionLoading
              ? "The preset's settings appear once it loads"
              : describeScope(
                  scope.scopeKind,
                  agentName,
                  isLaunchPreset,
                  scope.shippedPresets?.pluginName
                )
          }
          control={({ labelId, descriptionId }) => (
            <div className={SETTINGS_CONTROL_WIDTH.wide}>
              <PresetSelector
                selectedPresetId={scope.editedPresetId ?? undefined}
                allPresets={scope.allPresets}
                ccrPresets={scope.ccrPresets ?? []}
                projectPresets={scope.projectPresets ?? []}
                shippedPresets={scope.shippedPresets}
                customPresets={scope.customPresets ?? []}
                selectionLoading={selectionLoading}
                launchPresetId={scope.launchPresetId ?? null}
                onChange={scope.setEditedPresetId}
                agentColor={agentColor}
                aria-labelledby={labelId}
                aria-describedby={descriptionId}
              />
            </div>
          )}
        />

        {/* Keyed on scope so rename/edit state resets naturally on switch (#4958). A
            fragment rather than a wrapper, so the group's hairlines still fall between
            rows. */}
        {!selectionLoading && (
          <Fragment key={scope.editedPresetId ?? "default"}>
            {scope.scopeKind === "custom" && scope.selectedPreset && (
              <CustomPresetChrome
                selectedPreset={scope.selectedPreset}
                agentColor={agentColor}
                isEditing={props.editingPresetId === scope.selectedPreset.id}
                editName={props.editName}
                onEditNameChange={props.setEditName}
                onCommitEdit={scope.handleCommitEdit}
                onCancelEdit={scope.handleCancelEdit}
                renameError={scope.renameError}
                onStartEdit={scope.handleStartEdit}
                onColorChange={(color) =>
                  scope.handleUpdatePreset(scope.selectedPreset!.id, { color })
                }
                onDisplayTitleChange={scope.handleDisplayTitleChange}
                onDuplicate={scope.handleDuplicatePreset}
              />
            )}

            {(scope.scopeKind === "default" || scope.scopeKind === "custom") && (
              <EnvBlock
                scopeKind={scope.scopeKind}
                agentId={props.agentId}
                agentName={agentName}
                globalEnv={props.activeEntry.globalEnv as Record<string, string> | undefined}
                selectedPreset={scope.scopeKind === "custom" ? scope.selectedPreset : undefined}
                suggestions={scope.agentEnvSuggestions}
                onGlobalEnvChange={(env) => {
                  void (async () => {
                    await props.updateAgent(props.agentId, {
                      globalEnv: Object.keys(env).length > 0 ? env : undefined,
                    } as Partial<AgentSettingsEntry>);
                    props.onSettingsChange?.();
                  })();
                }}
                onPresetEnvChange={(env) =>
                  scope.handleUpdatePreset(scope.selectedPreset!.id, { env })
                }
              />
            )}

            {scope.scopeKind === "custom" && scope.selectedPreset && (
              <PresetAccountRow
                agentId={props.agentId}
                agentName={agentName}
                selectedPreset={scope.selectedPreset}
                accounts={props.activeEntry.accounts}
                onChange={(accountId) =>
                  scope.handleUpdatePreset(scope.selectedPreset!.id, { accountId })
                }
              />
            )}

            {scope.scopeKind === "custom" && scope.selectedPreset && (
              <PresetLauncherRow
                key={`launcher-${scope.selectedPreset.id}`}
                agentName={agentName}
                agentCommand={getAgentConfig(props.agentId)?.command ?? props.agentId}
                presetName={scope.selectedPreset.name}
                stored={
                  scope.customPresets?.find((preset) => preset.id === scope.selectedPreset!.id)
                    ?.launcher
                }
                onChange={(launcher) =>
                  scope.handleUpdatePreset(scope.selectedPreset!.id, {
                    launcher,
                  })
                }
              />
            )}

            {scope.isEditableScope && (
              <BehavioralControls
                scopeKind={scope.scopeKind}
                scopeLabel={scope.scopeLabel}
                dangerousMode={scope.dangerousMode}
                effectiveLevel={scope.effectiveLevel}
                effectivePermissionArgs={scope.effectivePermissionArgs}
                autoSupported={scope.autoSupported}
                inheritLevel={scope.inheritLevel}
                inheritHint={scope.inheritHint}
                customArgsValue={scope.customArgsValue}
                customArgsPlaceholder={scope.customArgsPlaceholder}
                customArgsDescription={scope.customArgsDescription}
                customFlagsOverride={scope.customFlagsOverride}
                onDangerousModeChange={scope.handleDangerousModeChange}
                onCustomFlagsChange={scope.handleCustomFlagsChange}
                onCustomFlagsOverrideReset={scope.handleCustomFlagsOverrideReset}
              />
            )}

            {scope.scopeKind === "custom" && scope.selectedPreset && (
              <FallbackChainEditor
                agentId={props.agentId}
                selectedPreset={scope.selectedPreset}
                storedFallbacks={storedFallbacksFor(scope.customPresets, scope.selectedPreset.id)}
                allPresets={scope.allPresets}
                onUpdatePreset={scope.handleUpdatePreset}
              />
            )}

            {(scope.scopeKind === "ccr" ||
              scope.scopeKind === "project" ||
              scope.scopeKind === "shipped") &&
              scope.selectedPreset && (
                <ReadOnlyDetail
                  scopeKind={scope.scopeKind}
                  pluginName={scope.shippedPresets?.pluginName}
                  selectedPreset={scope.selectedPreset}
                  agentName={agentName}
                  agentCustomFlags={scope.agentDefaultCustomFlags}
                  effectiveLevel={scope.effectiveLevel}
                  onDuplicate={scope.handleDuplicatePreset}
                />
              )}
          </Fragment>
        )}
      </SettingsGroup>

      {/* A group of its own after the preset's settings: destructive actions are
          never mixed into a group of ordinary ones. */}
      {scope.scopeKind === "custom" && scope.selectedPreset && (
        <SettingsGroup key={`delete-${scope.selectedPreset.id}`}>
          <PresetDeleteRow
            preset={scope.selectedPreset}
            onDelete={scope.handleDeletePreset}
            restoreFocusTo={addPresetButtonRef}
          />
        </SettingsGroup>
      )}
    </SettingsSection>
  );
}
