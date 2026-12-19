import { useEffect, useId, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import type { RestoreFocusTarget } from "@/components/ui/AppDialog";
import { PresetColorPicker } from "../PresetColorPicker";
import { SETTINGS_CONTROL_WIDTH, SettingsRow } from "../SettingsGroup";
import { armTooltipFocusSuppression } from "@/lib/tooltipFocusSuppression";
import { inlineRenameFieldInputProps } from "@/components/Panel/inlineRenameField";
import type { AgentPreset } from "@/config/agents";

interface CustomPresetChromeProps {
  selectedPreset: AgentPreset;
  agentColor: string;
  isEditing: boolean;
  editName: string;
  onEditNameChange: (value: string) => void;
  /** Returns false when the name was refused and editing continues. */
  onCommitEdit: () => boolean;
  onCancelEdit: () => void;
  renameError: string | null;
  onStartEdit: (preset: AgentPreset) => void;
  onColorChange: (color: string | undefined) => void;
  onDisplayTitleChange: (value: string) => void;
  onDuplicate: (preset: AgentPreset) => void;
}

/** Name, colour and display title of a custom preset — the rows that identify it. */
export function CustomPresetChrome({
  selectedPreset,
  agentColor,
  isEditing,
  editName,
  onEditNameChange,
  onCommitEdit,
  onCancelEdit,
  renameError,
  onStartEdit,
  onColorChange,
  onDisplayTitleChange,
  onDuplicate,
}: CustomPresetChromeProps) {
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  // Enter and Escape unmount the input that has focus. Hand focus back to the
  // rename button then — but not after an ordinary blur, where the user already
  // put focus somewhere else on purpose. Set, it also marks the edit settled, so
  // the blur the unmount brings can't commit a cancel or commit twice.
  const restoreFocusRef = useRef(false);
  const errorId = useId();
  // Select-all on entry, like every inline rename: a new name usually replaces
  // the old one rather than extending it.
  useEffect(() => {
    if (!isEditing) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [isEditing]);
  useEffect(() => {
    if (!isEditing && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      // Returning focus is not asking for the button's tooltip.
      armTooltipFocusSuppression();
      renameButtonRef.current?.focus();
    }
  }, [isEditing]);

  return (
    <>
      <SettingsRow
        id="agents-preset-detail"
        label={
          <span className="inline-flex items-center gap-2">
            <PresetColorPicker
              color={selectedPreset.color}
              agentColor={agentColor}
              onChange={onColorChange}
              ariaLabel="Preset color"
            />
            {isEditing ? (
              <Input
                ref={renameInputRef}
                {...inlineRenameFieldInputProps}
                density="compact"
                // The title's own weight and size, so the row reads as the same
                // name in edit mode; compact keeps the label row from jumping.
                className="w-auto min-w-0 flex-1 text-sm font-medium"
                value={editName}
                onChange={(e) => onEditNameChange(e.target.value)}
                onBlur={() => {
                  if (!restoreFocusRef.current) void onCommitEdit();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    // An Enter that confirms an IME composition is text entry.
                    if (e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    restoreFocusRef.current = true;
                    if (!onCommitEdit()) restoreFocusRef.current = false;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    restoreFocusRef.current = true;
                    onCancelEdit();
                  }
                }}
                aria-label="Preset name"
                aria-invalid={renameError ? true : undefined}
                aria-describedby={renameError ? errorId : undefined}
                data-testid="preset-edit-input"
                placeholder="Preset name"
              />
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    ref={renameButtonRef}
                    variant="ghost"
                    size="sm"
                    className="-mx-2 h-auto px-2 py-0.5 text-sm text-text-primary justify-start"
                    onClick={() => onStartEdit(selectedPreset)}
                    aria-label={`Edit ${selectedPreset.name}`}
                  >
                    <span>{selectedPreset.name}</span>
                    <Pencil className="text-text-secondary" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Rename</TooltipContent>
              </Tooltip>
            )}
          </span>
        }
        labelText={selectedPreset.name}
        description="The colour marks this preset on its launch button and panel tab"
        note={
          selectedPreset.inferenceEndpoint
            ? "Linked to an inference endpoint, which sets its URL, model and key at every launch, over this preset's own variables. Change them under Inference endpoints on the General page"
            : undefined
        }
        error={
          isEditing && renameError ? (
            // The row supplies the glyph and the neutral words; this id is what the
            // rename field's described-by points at.
            <span id={errorId} role="alert">
              {renameError}
            </span>
          ) : undefined
        }
        control={
          <Button
            size="sm"
            variant="outline"
            onClick={() => onDuplicate(selectedPreset)}
            aria-label={`Duplicate ${selectedPreset.name}`}
          >
            Duplicate
          </Button>
        }
      />
      <SettingsRow
        label="Display title"
        description="Shown on the panel tab and launch button instead of the preset name"
        control={({ labelId, descriptionId }) => (
          <Input
            id="preset-display-title-input"
            className={SETTINGS_CONTROL_WIDTH.wide}
            value={selectedPreset.displayTitle ?? ""}
            onChange={(e) => onDisplayTitleChange(e.target.value)}
            maxLength={100}
            placeholder={selectedPreset.name}
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            data-testid="preset-display-title-input"
          />
        )}
      />
    </>
  );
}

/**
 * Deleting a custom preset is local and irreversible, so it confirms (D1) and sits as
 * the last row of the preset's group, never beside its routine actions.
 */
export function PresetDeleteRow({
  preset,
  onDelete,
  restoreFocusTo,
}: {
  preset: AgentPreset;
  onDelete: (presetId: string) => void;
  /** Where focus goes once the preset is deleted: this row goes with it. */
  restoreFocusTo?: RestoreFocusTarget;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The row can outlive the confirm by however long the save takes, so a
  // confirmed delete goes straight to the successor; a cancel returns here.
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  return (
    <>
      <SettingsRow
        label={`Delete ${preset.name}`}
        labelText={preset.name}
        description="Sessions that launch with it switch back to the agent's own settings"
        control={
          <Button
            size="sm"
            variant="ghost-danger"
            onClick={() => {
              setDeleteConfirmed(false);
              setConfirmOpen(true);
            }}
            aria-label={`Delete ${preset.name}`}
          >
            Delete preset
          </Button>
        }
      />
      <ConfirmDialog
        isOpen={confirmOpen}
        variant="destructive"
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          setDeleteConfirmed(true);
          setConfirmOpen(false);
          onDelete(preset.id);
        }}
        restoreFocusTo={restoreFocusTo}
        preferRestoreFocusTo={deleteConfirmed}
        title={`Delete '${preset.name}'?`}
        description="Its environment variables, arguments and fallbacks are deleted, and new sessions launch with the agent's own settings instead."
        confirmLabel="Delete preset"
      />
    </>
  );
}
