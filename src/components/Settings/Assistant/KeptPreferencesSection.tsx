import { useCallback, useEffect, useRef, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Textarea } from "@/components/ui/textarea";
import { useProjectStore } from "@/store/projectStore";
import { useScratchStore } from "@/store/scratchStore";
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
  const currentProjectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const scratchId = useScratchStore((s) => s.currentScratch?.id ?? null);
  // A scratch workspace's Assistant keeps under its scratch id, as its identity does.
  const projectId = currentProjectId ?? scratchId;
  const [listing, setListing] = useState<KeptPreferencesListing | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ entry: KeptPreference; text: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Every read and change takes a number; an answer older than the newest one
  // shown is dropped, so a slow read never brings back a row just removed.
  const sequence = useRef(0);
  const shown = useRef(0);

  const show = (ticket: number, next: KeptPreferencesListing): boolean => {
    if (ticket < shown.current) return false;
    shown.current = ticket;
    setListing(next);
    return true;
  };

  const load = useCallback(async () => {
    const help = window.electron?.help;
    if (!help?.listKeptPreferences) return;
    const ticket = ++sequence.current;
    try {
      show(ticket, await help.listKeptPreferences(projectId));
      setLoadError(null);
    } catch (err) {
      if (ticket >= shown.current) {
        setLoadError(formatErrorMessage(err, "Couldn't read the kept preferences"));
      }
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    // A preference an Assistant keeps while Settings is open shows on return.
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  /** Null when the change was made; otherwise why it wasn't. */
  const apply = async (
    scope: KeptPreferenceScope,
    edit: KeptPreferenceEdit
  ): Promise<string | null> => {
    setBusy(true);
    const ticket = ++sequence.current;
    try {
      // Every project's preferences name no project, so a project's lease
      // never holds back their change.
      const result = await window.electron.help.editKeptPreference(
        scope,
        scope === "global" ? null : projectId,
        edit
      );
      if (result.status === "ok") {
        // A global change answers without this project's list; a read begun
        // before the change may have shown first. Either way, read again.
        if (scope === "global" || !result.listing || !show(ticket, result.listing)) {
          void load();
        }
        return null;
      }
      if (result.reason === "missing" || result.reason === "changed") void load();
      return result.message;
    } catch (err) {
      return formatErrorMessage(err, "Couldn't save the change");
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (scope: KeptPreferenceScope) => {
    if (!editing) return;
    const { entry, text } = editing;
    const failure = await apply(scope, {
      kind: "update",
      id: entry.id,
      keptAt: entry.keptAt,
      text,
    });
    setEditError(failure);
    if (failure === null) setEditing(null);
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const { scope, entry } = pendingDelete;
    const failure = await apply(scope, { kind: "delete", id: entry.id, keptAt: entry.keptAt });
    setDeleteError(failure);
    if (failure === null) setPendingDelete(null);
  };

  const closeDelete = () => {
    setPendingDelete(null);
    setDeleteError(null);
  };

  const renderGroup = (scope: KeptPreferenceScope, label: string, entries: KeptPreference[]) => (
    <SettingsGroup label={label}>
      {entries.length === 0 ? (
        <SettingsEmptyRow>
          {scope === "global"
            ? "Ask the global Assistant to remember something for every project"
            : "Ask this project's Assistant to remember something"}
        </SettingsEmptyRow>
      ) : (
        entries.map((entry) =>
          editing?.entry.id === entry.id ? (
            <div key={entry.id} className={cn("space-y-2", settingsRowFrameClass(0))}>
              <Textarea
                aria-label="Preference"
                value={editing.text}
                maxLength={KEPT_PREFERENCE_MAX_CHARS}
                rows={2}
                onChange={(event) => {
                  const text = event.target.value;
                  // Keep the stamp the editor opened on, so a newer row is never overwritten unseen.
                  setEditing((current) => current && { ...current, text });
                }}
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
            <div key={entry.id} className={cn("flex items-start gap-2", settingsRowFrameClass(0))}>
              <p className="min-w-0 flex-1 text-sm whitespace-pre-wrap text-text-primary">
                {entry.text}
              </p>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Edit preference"
                disabled={busy}
                onClick={() => setEditing({ entry, text: entry.text })}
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
        onClose={closeDelete}
        title={
          pendingDelete ? `Remove “${shorten(pendingDelete.entry.text)}”?` : "Remove preference?"
        }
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
      >
        {deleteError && <TabError>{deleteError}</TabError>}
      </ConfirmDialog>
    </SettingsSection>
  );
}
