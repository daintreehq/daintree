import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useEffectiveCombo, useKeybindingDisplay } from "@/hooks/useKeybinding";
import { useTabLoad } from "@/hooks";
import { getAgentIds, getAgentConfig, getMergedPresets, type AgentPreset } from "@/config/agents";
import {
  useAgentSettingsStore,
  useAgentToolbarPinsStore,
  useCliAvailabilityStore,
  useAgentPreferencesStore,
} from "@/store";
import { useSettingsRowOwnerNote } from "@/hooks/useSettingsOwner";
import { agentToolbarPin } from "@shared/types/ipc/agentToolbarPins";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { useProjectStore } from "@/store/projectStore";
import { useScratchStore } from "@/store/scratchStore";
import { presetInventoryState } from "@/utils/presetInventory";
import { useStaleAgentPresetCleanup } from "./useStaleAgentPresetCleanup";
import { logError } from "@/utils/logger";

import { Button } from "@/components/ui/button";
import { DEFAULT_AGENT_SETTINGS, getAgentSettingsEntry } from "@shared/types";
import { isAgentToolbarVisible } from "../../../shared/utils/agentPinned";
import { isBuiltInAgentId, type BuiltInAgentId } from "@shared/config/agentIds";
import { ExternalLink } from "lucide-react";
import { AgentSelectorDropdown } from "./AgentSelectorDropdown";
import { SettingsSwitchCard } from "./SettingsSwitchCard";
import { SettingsSection } from "./SettingsSection";
import { AgentUsageTrackingSection } from "./AgentUsageTrackingSection";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";
import { SettingsSelect } from "./SettingsSelect";
import { AddPresetDialog } from "./AddPresetDialog";
import { InferenceEndpointsSection } from "./InferenceEndpointsSection";
import { AgentScopeEditor, resolveSkipPermissions, type EditPick } from "./AgentScopeEditor";
import { SettingsLoadErrorBanner } from "./SettingsLoadErrorBanner";
import { actionService } from "@/services/ActionService";
import { AgentHelpOutput } from "./AgentHelpOutput";
import { AgentInstallSection } from "@/components/agents/AgentCard";
import { InstallCommandHandoffContext } from "@/hooks/terminal/installCommandHandoffContext";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { AgentInputSettings } from "./AgentInputSettings";
import { UserPromptTemplatesSection } from "./UserPromptTemplatesSection";
import { AgentUpdatesSection } from "./AgentUpdatesSection";
import { AgentInventorySection } from "./AgentInventorySection";
import { AgentQuotaSection } from "./AgentQuotaSection";
import { AgentAccountsSection } from "./AgentAccountsSection";
import { AgentCliCopiesSection } from "./AgentCliCopiesSection";
import type { SettingsTabClose } from "./settingsTabClose";
import { isAgentLaunchable, isAgentReady } from "../../../shared/utils/agentAvailability";
import { AgentShortcutCapture } from "@/components/KeyboardShortcuts";
import { KbdChord } from "@/components/ui/Kbd";
import { keybindingService } from "@/services/KeybindingService";
import { notify } from "@/lib/notify";
import type { DefaultAgentId } from "@/store/agentPreferencesStore";

const GENERAL_SUBTAB_ID = "general";
/** Radix Select reserves the empty string, so "no default" needs a sentinel value. */
const NO_DEFAULT_AGENT = "__none__";

function AgentShortcutRow({ agentId, agentName }: { agentId: BuiltInAgentId; agentName: string }) {
  const actionId = `agent.${agentId}`;
  const currentCombo = useEffectiveCombo(actionId) ?? "";
  const [isEditing, setIsEditing] = useState(false);
  const [isOverridden, setIsOverridden] = useState(() => keybindingService.hasOverride(actionId));
  const editRef = useRef<HTMLButtonElement>(null);
  // The Change button unmounted with the row's rest state; closing the recorder
  // hands focus back to it rather than letting it fall to the dialog.
  const restoreFocusRef = useRef(false);

  const closeEditor = useCallback(() => {
    restoreFocusRef.current = true;
    setIsEditing(false);
  }, []);

  useEffect(() => {
    if (isEditing || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    editRef.current?.focus();
  }, [isEditing]);

  useEffect(() => {
    const update = () => setIsOverridden(keybindingService.hasOverride(actionId));
    update();
    return keybindingService.subscribe(update);
  }, [actionId]);

  const handleSave = useCallback(
    async (combo: string) => {
      const result = await actionService.dispatch(
        "keybinding.setOverride",
        { actionId, combo: combo === "" ? [] : [combo] },
        { source: "user" }
      );
      if (!result.ok) {
        logError("[AgentSettings] Failed to save agent shortcut", undefined, {
          error: result.error,
        });
        // Stay in capture mode so the user can retry — closing silently after
        // a failed IPC would discard the captured combo with no recovery path.
        // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
        notify({
          type: "error",
          message: "Couldn't save shortcut",
          duration: 3000,
          priority: "high",
        });
        return;
      }
      closeEditor();
    },
    [actionId, closeEditor]
  );

  const handleReset = useCallback(async () => {
    const result = await actionService.dispatch(
      "keybinding.removeOverride",
      { actionId },
      { source: "user" }
    );
    if (!result.ok) {
      logError("[AgentSettings] Failed to reset agent shortcut", undefined, {
        error: result.error,
      });
      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
      notify({
        type: "error",
        message: "Couldn't reset shortcut",
        duration: 3000,
        priority: "high",
      });
    }
  }, [actionId]);

  return (
    <SettingsRow
      id={`agents-shortcut-${agentId}`}
      label="Keyboard shortcut"
      description={`Launch ${agentName} from anywhere with a key combination`}
      layout={isEditing ? "stacked" : "inline"}
      isModified={isOverridden && !isEditing}
      onReset={() => void handleReset()}
      resetAriaLabel={`Reset ${agentName} shortcut to default`}
      control={
        isEditing ? (
          <AgentShortcutCapture
            agentId={agentId}
            currentCombo={currentCombo}
            onCapture={(combo) => void handleSave(combo)}
            onCancel={closeEditor}
          />
        ) : (
          <div className="flex items-center gap-3" data-testid={`agent-shortcut-row-${agentId}`}>
            {currentCombo ? (
              <span data-testid={`agent-shortcut-pill-${agentId}`}>
                <KbdChord shortcut={currentCombo} density="bare" foreground="primary" />
              </span>
            ) : (
              <span className="text-xs text-text-secondary">Not set</span>
            )}
            <Button
              ref={editRef}
              size="sm"
              variant="outline"
              onClick={() => setIsEditing(true)}
              data-testid={`agent-shortcut-edit-${agentId}`}
            >
              {currentCombo ? "Change" : "Assign"}
            </Button>
          </div>
        )
      }
    />
  );
}

interface AgentSettingsProps {
  activeSubtab: string | null;
  onSubtabChange: (id: string) => void;
  onSettingsChange?: () => void;
  /** Closes Settings, so a sign-in terminal opened from here can be used. */
  onClose?: SettingsTabClose;
  /** False while this tab is mounted but hidden, as a prefetched tab is. */
  isActive?: boolean;
}

export function AgentSettings({
  activeSubtab,
  onSubtabChange,
  onSettingsChange,
  onClose,
  isActive = true,
}: AgentSettingsProps) {
  const {
    settings,
    error: storeError,
    initialize,
    refresh,
    updateAgent,
    setGlobalSkipPermissions,
    reset,
  } = useAgentSettingsStore();
  // The toolbar is this screen's, so its pins are this machine's even on a
  // host's agent page (#14702).
  const agentPins = useAgentToolbarPinsStore((state) => state.pins);
  const setAgentPinned = useAgentToolbarPinsStore((state) => state.setAgentPinned);
  const rowOwnerNote = useSettingsRowOwnerNote();

  const cliAvailability = useCliAvailabilityStore((state) => state.availability);
  const isCliLoading = useCliAvailabilityStore((state) => state.isLoading);
  const isRefreshingCli = useCliAvailabilityStore((state) => state.isRefreshing);
  const cliError = useCliAvailabilityStore((state) => state.error);
  // What launches read, so the page shows the copy they start, and a copy chosen
  // in another window shows here too.
  const cliDetails = useCliAvailabilityStore((state) => state.details);
  const initializeCliAvailability = useCliAvailabilityStore((state) => state.initialize);
  const refreshCliAvailability = useCliAvailabilityStore((state) => state.refresh);
  const syncCliFromHost = useCliAvailabilityStore((state) => state.syncFromHost);

  // initialize() is singleflight via the store's `initPromise` — retries must
  // route through refresh() to issue a fresh IPC. The store catches load
  // failures internally and surfaces them via its `error` field; the hook
  // only watches for the timeout case.
  const { loadError: timeoutError, retryAction } = useTabLoad({
    initialize,
    retry: refresh,
    timeoutMessage: "Agent settings took too long to load.",
  });
  const loadError = timeoutError ?? storeError;

  useEffect(() => {
    void initializeCliAvailability();
  }, [initializeCliAvailability]);

  const [recheckStatus, setRecheckStatus] = useState("");
  const pickerRowRef = useRef<HTMLDivElement>(null);

  const handleRefreshCliAvailability = async () => {
    if (isRefreshingCli) return;
    setRecheckStatus("");
    try {
      // Explicit user gesture — bypass the 30s throttle that exists for
      // passive triggers (tray-open, window focus, visibility change).
      await refreshCliAvailability(true);
      const agentId = activeAgentId;
      if (agentId) {
        const state = useCliAvailabilityStore.getState().availability[agentId];
        const name = getAgentConfig(agentId)?.name ?? agentId;
        setRecheckStatus(
          isAgentReady(state) ? `${name} is ready` : `${name} still needs attention`
        );
      } else {
        setRecheckStatus("Agent check finished");
      }
      // A re-check that fixes the agent unmounts the section holding the Re-check
      // button, which would drop keyboard focus onto the page. Hand it to the picker.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body || !document.activeElement) {
          pickerRowRef.current
            ?.querySelector<HTMLElement>('[data-testid="agent-selector-trigger"]')
            ?.focus({ preventScroll: true });
        }
      });
    } catch (error) {
      logError("[AgentSettings] Failed to refresh CLI availability", error);
      setRecheckStatus("Agent check failed");
    }
  };

  const defaultAgent = useAgentPreferencesStore((state) => state.defaultAgent);
  const setDefaultAgent = useAgentPreferencesStore((state) => state.setDefaultAgent);

  const ccrPresetsByAgent = useCcrPresetsStore((s) => s.ccrPresetsByAgent);
  const projectPresetsByAgent = useProjectPresetsStore((s) => s.presetsByAgent);
  const ccrPresetsInitialized = useCcrPresetsStore((s) => s.isInitialized);
  const hydratedProjectId = useProjectPresetsStore((s) => s.hydratedProjectId);
  const currentProjectId = useProjectStore((s) => s.currentProject?.id);
  const currentScratchId = useScratchStore((s) => s.currentScratch?.id);
  const presetInventory = presetInventoryState(ccrPresetsInitialized, hydratedProjectId, {
    projectId: currentProjectId,
    scratchId: currentScratchId,
  });

  // Rate limiting refs
  const lastAddTimeRef = useRef(0);
  const lastEditTimeRef = useRef(0);

  const helpShortcut = useKeybindingDisplay("help.launchAgent");

  // Preset editing state
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  // Which preset Settings is editing when it isn't the launch preset. Never saved.
  const [editPick, setEditPick] = useState<EditPick>(null);
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [addDialogAgentId, setAddDialogAgentId] = useState<string | null>(null);
  const [isResetConfirmOpen, setIsResetConfirmOpen] = useState(false);

  const handleCreatePreset = async (presetData: Omit<AgentPreset, "id">) => {
    if (!addDialogAgentId) return;
    const freshSettings = useAgentSettingsStore.getState().settings ?? DEFAULT_AGENT_SETTINGS;
    const entry = getAgentSettingsEntry(freshSettings, addDialogAgentId);
    const existing = entry.customPresets ?? [];
    const id = `user-${crypto.randomUUID()}`;
    const updated = [...existing, { ...presetData, id }];
    try {
      // A new preset opens for editing but never becomes the launch preset (#18278).
      await updateAgent(addDialogAgentId, { customPresets: updated });
      setEditPick({ agentId: addDialogAgentId, id });
      onSettingsChange?.();
      lastAddTimeRef.current = Date.now();
      setIsAddDialogOpen(false);
      setAddDialogAgentId(null);
    } catch (error) {
      logError("[AgentSettings] Failed to create preset", error);
      // The dialog stays open and says so; swallowing this left it open with no
      // explanation.
      throw error;
    }
  };

  const agentIds = useMemo(() => getAgentIds(), []);
  const effectiveSettings = settings ?? DEFAULT_AGENT_SETTINGS;

  const isGeneralActive =
    activeSubtab === GENERAL_SUBTAB_ID || activeSubtab === null || !agentIds.includes(activeSubtab);
  const activeAgentId = isGeneralActive ? null : activeSubtab;

  // Reset preset-editing state when switching agent subtabs OR scopes. Without
  // activeSubtab we leak an in-progress rename from one agent into another on
  // tab switch; without presetId the unified scope editor's keyed remount
  // unmounts the input (editingPresetId stays set, so returning to that preset
  // reopens it in edit mode with stale buffer text). Cancel rather than
  // commit — matches handleCancelEdit's existing gesture semantics for blur.
  const activeEntryPresetId = activeAgentId
    ? (settings?.agents?.[activeAgentId]?.presetId ?? null)
    : null;
  useEffect(() => {
    setEditingPresetId(null);
    setEditName("");
  }, [activeSubtab, activeEntryPresetId, editPick]);

  useEffect(() => {
    setEditPick(null);
  }, [activeSubtab]);

  useStaleAgentPresetCleanup({
    agentId: activeAgentId,
    settings,
    ccrPresetsByAgent,
    projectPresetsByAgent,
    presetInventory,
    updateAgent,
    onSettingsChange,
  });

  const agentOptions = useMemo(
    () =>
      agentIds
        .map((id) => {
          const config = getAgentConfig(id);
          if (!config) return null;
          const entry = getAgentSettingsEntry(effectiveSettings, id);
          const launchPreset = entry.presetId
            ? getMergedPresets(
                id,
                entry.customPresets,
                ccrPresetsByAgent[id],
                projectPresetsByAgent[id]
              ).find((p) => p.id === entry.presetId)
            : undefined;
          return {
            id,
            name: config.name,
            color: config.color,
            Icon: config.icon,
            usageUrl: config.usageUrl,
            selected: isAgentToolbarVisible(agentToolbarPin(agentPins, id), cliAvailability?.[id]),
            availability: cliAvailability?.[id],
            // What a launch would actually do — the launch preset and the global
            // switch included — not the legacy per-agent boolean.
            dangerousEnabled: resolveSkipPermissions(
              id,
              entry,
              launchPreset,
              effectiveSettings.globalSkipPermissions ?? false
            ),
            hasCustomFlags: Boolean(entry.customFlags?.trim()),
          };
        })
        .filter((a): a is NonNullable<typeof a> => a !== null),
    [
      agentIds,
      agentPins,
      effectiveSettings,
      cliAvailability,
      ccrPresetsByAgent,
      projectPresetsByAgent,
    ]
  );

  const activeAgent = activeAgentId ? agentOptions.find((a) => a.id === activeAgentId) : null;
  const activeEntry = activeAgent
    ? getAgentSettingsEntry(effectiveSettings, activeAgent.id)
    : { customFlags: "", dangerousArgs: "", dangerousEnabled: false };

  const activeDecorations = activeAgent
    ? getAgentConfig(activeAgent.id)?.capabilities?.decorations
    : undefined;

  const defaultAgentOptions = useMemo(
    () => [
      { value: NO_DEFAULT_AGENT, label: "None (first available)" },
      ...agentOptions.map((agent) => ({ value: agent.id, label: agent.name })),
    ],
    [agentOptions]
  );

  if (agentOptions.length === 0) {
    return (
      <div className="text-sm text-text-secondary">
        No agents registered. Add agents to the registry to configure them here.
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {loadError && <SettingsLoadErrorBanner message={loadError} onRetry={retryAction} />}

      {/* The picker names the agent, so an agent's page opens straight on its sections
          rather than repeating the name as a second heading. */}
      <p role="status" className="sr-only">
        {recheckStatus}
      </p>
      <div ref={pickerRowRef}>
        <AgentSelectorDropdown
          agentOptions={agentOptions}
          activeSubtab={isGeneralActive ? GENERAL_SUBTAB_ID : (activeAgentId ?? GENERAL_SUBTAB_ID)}
          onSubtabChange={onSubtabChange}
          actions={
            activeAgent?.usageUrl && (
              <Button
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={async () => {
                  const url = activeAgent.usageUrl?.trim();
                  if (!url) return;
                  try {
                    const result = await actionService.dispatch(
                      "system.openExternal",
                      { url },
                      { source: "user" }
                    );
                    if (!result.ok) throw new Error(result.error.message);
                  } catch (error) {
                    logError("Failed to open usage URL", error);
                  }
                }}
              >
                <ExternalLink aria-hidden="true" />
                View usage
              </Button>
            )
          }
        />
      </div>

      {activeAgentId && <AgentQuotaSection agentId={activeAgentId} isActive={isActive} />}

      {isGeneralActive && (
        <AgentInventorySection
          agents={agentOptions}
          availability={cliAvailability}
          isLoading={isCliLoading}
          error={cliError}
          isRefreshing={isRefreshingCli}
          onRefresh={() => void handleRefreshCliAvailability()}
          onOpenAgent={onSubtabChange}
          onRunSetupWizard={() => {
            const open = () =>
              window.dispatchEvent(new CustomEvent("daintree:open-agent-setup-wizard"));
            if (onClose) void onClose((closed) => closed && open());
            else open();
          }}
        />
      )}

      {isGeneralActive && <AgentUpdatesSection agents={agentOptions} />}

      {isGeneralActive && <InferenceEndpointsSection />}

      {isGeneralActive && (
        <SettingsSection
          id="agents-general"
          title="All agents"
          description="Each agent's page can override these"
        >
          <SettingsGroup>
            <SettingsSelect
              id="agents-default-agent"
              label="Default agent"
              description={
                <>
                  Used by the Daintree Assistant{helpShortcut && ` (${helpShortcut})`} and automated
                  workflows such as "What's next?", onboarding and project explanations
                </>
              }
              value={defaultAgent ?? NO_DEFAULT_AGENT}
              onValueChange={(value) =>
                void setDefaultAgent(
                  value === NO_DEFAULT_AGENT ? undefined : (value as DefaultAgentId)
                )
              }
              options={defaultAgentOptions}
              isModified={defaultAgent !== undefined}
              onReset={() => void setDefaultAgent(undefined)}
            />
            <SettingsSwitchCard
              id="agents-skip-permissions"
              title="Skip permission prompts"
              subtitle="Agents run commands and edit files without asking — faster, but you won't get a chance to review first. Applies to every agent that supports it unless its own setting overrides it. Codex's default bypass flag turns off its sandbox too; Codex's Auto setting keeps it. The assistant follows it for Daintree's own confirmations unless they're set to always ask or never ask."
              isEnabled={settings?.globalSkipPermissions ?? false}
              onChange={() => {
                void (async () => {
                  await setGlobalSkipPermissions(!(settings?.globalSkipPermissions ?? false));
                  onSettingsChange?.();
                })();
              }}
              isModified={
                (settings?.globalSkipPermissions ?? false) !==
                DEFAULT_AGENT_SETTINGS.globalSkipPermissions
              }
              onReset={() => {
                void (async () => {
                  await setGlobalSkipPermissions(
                    DEFAULT_AGENT_SETTINGS.globalSkipPermissions ?? false
                  );
                  onSettingsChange?.();
                })();
              }}
            />
          </SettingsGroup>
        </SettingsSection>
      )}

      {isGeneralActive && <AgentUsageTrackingSection />}

      {isGeneralActive && <AgentInputSettings />}

      {isGeneralActive && <UserPromptTemplatesSection />}

      {!isGeneralActive && activeAgent && (
        <>
          {/* First on the page when it renders at all: an agent that is missing,
              blocked or has no credentials is usually why this page was opened. */}
          {/* Settings closes before an install command opens in a terminal, so
              the terminal can be typed into; without a way to close, the
              commands stay copy-only. */}
          <InstallCommandHandoffContext.Provider
            value={
              onClose
                ? (open) =>
                    void onClose((closed) => {
                      if (closed) open();
                    })
                : null
            }
          >
            <AgentInstallSection
              agentId={activeAgent.id}
              agentName={activeAgent.name}
              availability={cliAvailability[activeAgent.id]}
              detail={cliDetails[activeAgent.id]}
              isCliLoading={isCliLoading}
              isRefreshingCli={isRefreshingCli}
              cliError={cliError}
              onRefresh={() => void handleRefreshCliAvailability()}
            />
          </InstallCommandHandoffContext.Provider>

          {/* Also while detection loads: the duplicate-install toast opens this section
              by id, and only gets one chance to land on it. A chosen copy that can't
              launch keeps it too, since the way back is choosing here, and so does a
              copy that is a different program under the same command. */}
          {(isCliLoading ||
            isAgentLaunchable(cliAvailability[activeAgent.id]) ||
            cliDetails[activeAgent.id]?.chosenPath !== undefined ||
            cliDetails[activeAgent.id]?.incompatibleVersion !== undefined) && (
            // Keyed so one agent's copies never show under another while it loads.
            <AgentCliCopiesSection
              key={activeAgent.id}
              agentId={activeAgent.id}
              launchPath={
                isCliLoading
                  ? undefined
                  : isAgentLaunchable(cliAvailability[activeAgent.id])
                    ? (cliDetails[activeAgent.id]?.resolvedPath ?? null)
                    : null
              }
              chosenPath={isCliLoading ? undefined : cliDetails[activeAgent.id]?.chosenPath}
              isActive={isActive}
              isRefreshing={isRefreshingCli}
              onRefresh={handleRefreshCliAvailability}
              onChosen={syncCliFromHost}
            />
          )}

          <SettingsSection title="Launching">
            <SettingsGroup>
              <SettingsSwitchCard
                id="agents-enable"
                title="Pin to toolbar"
                subtitle={rowOwnerNote(
                  `Show ${activeAgent.name} in the toolbar for quick access`,
                  "agentToolbarPins"
                )}
                isEnabled={isAgentToolbarVisible(
                  agentToolbarPin(agentPins, activeAgent.id),
                  cliAvailability?.[activeAgent.id]
                )}
                onChange={() => {
                  // Tri-state toggle (#7673): flip the *currently visible* state so
                  // an unset pin on an installed agent becomes `false` (hide) and
                  // an unset pin on a missing agent becomes `true` (show).
                  const current = isAgentToolbarVisible(
                    agentToolbarPin(agentPins, activeAgent.id),
                    cliAvailability?.[activeAgent.id]
                  );
                  void (async () => {
                    await setAgentPinned(activeAgent.id, !current);
                    onSettingsChange?.();
                  })();
                }}
                // No modified bar: pinning has no stable default to differ from. First
                // run pins only the first few installed agents and explicitly unpins the
                // rest (seedAgentToolbarPinsIfUnset), so any "default" comparison lights
                // the bar on agents the user never touched.
              />

              {/* Built-in agents only; user-defined agents don't participate in the keybinding registry. */}
              {isBuiltInAgentId(activeAgent.id) && (
                <AgentShortcutRow agentId={activeAgent.id} agentName={activeAgent.name} />
              )}

              {activeDecorations && (
                <SettingsSwitchCard
                  id="agents-decorations"
                  title={activeDecorations.label}
                  subtitle={activeDecorations.description}
                  isEnabled={activeEntry.decorativeEffects === true}
                  onChange={() => {
                    const next = activeEntry.decorativeEffects !== true;
                    void (async () => {
                      await updateAgent(activeAgent.id, { decorativeEffects: next });
                      onSettingsChange?.();
                    })();
                  }}
                  ariaLabel={`${activeDecorations.label} for ${activeAgent.name}`}
                  isModified={activeEntry.decorativeEffects === true}
                  onReset={() => {
                    void (async () => {
                      await updateAgent(activeAgent.id, { decorativeEffects: false });
                      onSettingsChange?.();
                    })();
                  }}
                />
              )}

              {activeAgent.id === "gemini" && (
                <SettingsSwitchCard
                  id="agents-clipboard"
                  title="Share clipboard directory"
                  subtitle="Allow Gemini to read pasted clipboard images via --include-directories"
                  isEnabled={activeEntry.shareClipboardDirectory !== false}
                  onChange={() => {
                    const current = activeEntry.shareClipboardDirectory !== false;
                    void (async () => {
                      await updateAgent(activeAgent.id, { shareClipboardDirectory: !current });
                      onSettingsChange?.();
                    })();
                  }}
                  ariaLabel="Share clipboard directory with Gemini"
                  isModified={activeEntry.shareClipboardDirectory === false}
                  onReset={() => {
                    void (async () => {
                      await updateAgent(activeAgent.id, { shareClipboardDirectory: undefined });
                      onSettingsChange?.();
                    })();
                  }}
                />
              )}
            </SettingsGroup>
          </SettingsSection>

          {/* Keyed so an offer raised for one agent never shows under another. */}
          <AgentAccountsSection
            key={activeAgent.id}
            agentId={activeAgent.id}
            agentName={activeAgent.name}
            entry={activeEntry}
            onClose={onClose}
            onSettingsChange={onSettingsChange}
          />

          {/* Unified scope editor — one set of controls for Default or any preset.
              The editor body is keyed on the scope id so rename/edit state resets
              naturally on scope switch (see #4958). */}
          <AgentScopeEditor
            agentId={activeAgent.id}
            activeEntry={activeEntry}
            ccrPresets={ccrPresetsByAgent[activeAgent.id]}
            projectPresets={projectPresetsByAgent[activeAgent.id]}
            presetInventory={presetInventory}
            editingPresetId={editingPresetId}
            setEditingPresetId={setEditingPresetId}
            editPick={editPick}
            setEditPick={setEditPick}
            editName={editName}
            setEditName={setEditName}
            lastEditTimeRef={lastEditTimeRef}
            setIsAddDialogOpen={setIsAddDialogOpen}
            setAddDialogAgentId={setAddDialogAgentId}
            updateAgent={updateAgent}
            onSettingsChange={onSettingsChange}
          />

          {/* Loading help runs the CLI, so it is offered only for one that can run —
              not a missing or blocked binary, which the section above explains. */}
          {isAgentLaunchable(cliAvailability[activeAgent.id]) && (
            <AgentHelpOutput
              agentId={activeAgent.id}
              agentName={activeAgent.name}
              availability={cliAvailability[activeAgent.id] ?? "missing"}
            />
          )}

          {/* Last on the page and in a group of its own: it deletes custom presets. */}
          <SettingsGroup id="agents-reset">
            <SettingsRow
              label={`Reset ${activeAgent.name} settings`}
              description={`Returns launch and runtime settings to their defaults, deletes ${activeAgent.name}'s custom presets and forgets its accounts`}
              control={
                <Button
                  size="sm"
                  variant="ghost-danger"
                  onClick={() => setIsResetConfirmOpen(true)}
                >
                  Reset settings
                </Button>
              }
            />
          </SettingsGroup>

          <ConfirmDialog
            isOpen={isResetConfirmOpen}
            variant="destructive"
            onClose={() => setIsResetConfirmOpen(false)}
            onConfirm={() => {
              setIsResetConfirmOpen(false);
              void (async () => {
                await reset(activeAgent.id);
                onSettingsChange?.();
              })();
            }}
            title={`Reset ${activeAgent.name} settings?`}
            description={`Launch and runtime settings go back to their defaults, ${activeAgent.name}'s custom presets are deleted and its accounts are forgotten. Project and CCR presets aren't affected, and account folders stay where they are.`}
            confirmLabel="Reset settings"
          />
        </>
      )}

      {addDialogAgentId && (
        <AddPresetDialog
          isOpen={isAddDialogOpen}
          onClose={() => {
            setIsAddDialogOpen(false);
            setAddDialogAgentId(null);
          }}
          agentId={addDialogAgentId}
          currentPreset={(() => {
            if (!addDialogAgentId) return null;
            const entry = getAgentSettingsEntry(effectiveSettings, addDialogAgentId);
            const ccr = ccrPresetsByAgent[addDialogAgentId];
            const project = projectPresetsByAgent[addDialogAgentId];
            const merged = getMergedPresets(addDialogAgentId, entry.customPresets, ccr, project);
            // The preset being edited, which is the launch preset unless another was picked.
            const picked =
              editPick && editPick.agentId === addDialogAgentId && editPick.id !== undefined
                ? merged.find((f) => f.id === editPick.id)
                : undefined;
            if (picked) return picked;
            if (editPick && editPick.agentId === addDialogAgentId && editPick.id === undefined) {
              return null;
            }
            if (!entry.presetId) return null;
            return merged.find((f) => f.id === entry.presetId) ?? null;
          })()}
          onCreate={handleCreatePreset}
        />
      )}
    </div>
  );
}
