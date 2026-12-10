import { useCallback, useEffect, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Textarea } from "@/components/ui/textarea";
import { useProjectStore } from "@/store/projectStore";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import {
  KEPT_PREFERENCE_MAX_CHARS,
  type KeptPreference,
  type KeptPreferenceEdit,
  type KeptPreferenceScope,
  type KeptPreferencesListing,
} from "@shared/types/assistantKeptPreferences";
import { SettingsSection } from "../SettingsSection";
import { SettingsEmptyRow, SettingsGroup, settingsRowFrameClass } from "../SettingsGroup";
import { cn } from "@/lib/utils";
import { TabError } from "./AssistantStatus";

const TITLE_CHARS = 60;

function shorten(text: string): string {
  const line = text.replace(/\s+/g, " ");
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
}

interface PendingDelete {
  scope: KeptPreferenceScope;
  entry: KeptPreference;
}

/**
 * Every preference the person's Assistants keep (#18415), as plain text, with
 * an edit and a delete for each. The store is the one source every session is
 * provisioned from, so what is removed here no later session brings back.
 */
export function KeptPreferencesSection() {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const [listing, setListing] = useState<KeptPreferencesListing | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const help = window.electron?.help;
    if (!help?.listKeptPreferences) return;
    try {
      setListing(await help.listKeptPreferences(projectId));
      setLoadError(null);
    } catch (err) {
      setLoadError(formatErrorMessage(err, "Couldn't read the kept preferences"));
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    // A preference an Assistant keeps while Settings is open shows on return.
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const apply = async (scope: KeptPreferenceScope, edit: KeptPreferenceEdit): Promise<boolean> => {
    setBusy(true);
    try {
      const result = await window.electron.help.editKeptPreference(scope, projectId, edit);
      if (result.status === "ok") {
        setListing(result.listing);
        setEditError(null);
        return true;
      }
      setEditError(result.message);
      if (result.reason === "missing") void load();
      return false;
    } catch (err) {
      setEditError(formatErrorMessage(err, "Couldn't save the change"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (scope: KeptPreferenceScope) => {
    if (!editing) return;
    if (await apply(scope, { kind: "update", id: editing.id, text: editing.text })) {
      setEditing(null);
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    if (await apply(pendingDelete.scope, { kind: "delete", id: pendingDelete.entry.id })) {
      setPendingDelete(null);
    }
  };

  const renderGroup = (scope: KeptPreferenceScope, label: string, entries: KeptPreference[]) => (
    <SettingsGroup label={label}>
      {entries.length === 0 ? (
        <SettingsEmptyRow>
          {scope === "global"
            ? "Ask any Assistant to remember something for every project"
            : "Ask this project's Assistant to remember something"}
        </SettingsEmptyRow>
      ) : (
        entries.map((entry) =>
          editing?.id === entry.id ? (
            <div key={entry.id} className={cn("space-y-2", settingsRowFrameClass(0))}>
              <Textarea
                aria-label="Preference"
                value={editing.text}
                maxLength={KEPT_PREFERENCE_MAX_CHARS}
                rows={2}
                onChange={(event) => setEditing({ id: entry.id, text: event.target.value })}
              />
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
                <Button
                  variant="contrast"
                  size="sm"
                  disabled={busy || editing.text.trim() === "" || editing.text === entry.text}
                  onClick={() => void saveEdit(scope)}
                >
                  Save
                </Button>
              </div>
            </div>
          ) : (
            <div
              key={entry.id}
              className={cn("flex items-start gap-2", settingsRowFrameClass(0))}
            >
              <p className="min-w-0 flex-1 text-sm whitespace-pre-wrap text-text-primary">
                {entry.text}
              </p>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Edit preference"
                disabled={busy}
                onClick={() => setEditing({ id: entry.id, text: entry.text })}
              >
                <Pencil />
              </Button>
              <Button
                variant="ghost-danger"
                size="icon-sm"
                aria-label="Remove preference"
                disabled={busy}
                onClick={() => setPendingDelete({ scope, entry })}
              >
                <Trash2 />
              </Button>
            </div>
          )
        )
      )}
    </SettingsGroup>
  );

  return (
    <SettingsSection
      id="assistant-kept-preferences"
      title="Kept preferences"
      description="What you asked an Assistant to remember. Every new session gets these, on any agent, below Daintree's rules and your instructions.md, and they never change what an Assistant may do"
    >
      {loadError && <TabError onRetry={() => void load()}>{loadError}</TabError>}
      {editError && <TabError>{editError}</TabError>}
      {listing && (
        <div className="space-y-4">
          {renderGroup("global", "Every project", listing.global)}
          {listing.project !== null && renderGroup("project", "This project", listing.project)}
        </div>
      )}
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        title={pendingDelete ? `Remove “${shorten(pendingDelete.entry.text)}”?` : "Remove preference?"}
        description={
          pendingDelete
            ? "No new Assistant session will have it. A session already running keeps what it started with."
            : ""
        }
        confirmLabel="Remove preference"
        cancelLabel="Cancel"
        onConfirm={() => void confirmDelete()}
        isConfirmLoading={busy}
        variant="destructive"
        zIndex="nested"
      />
    </SettingsSection>
  );
}
