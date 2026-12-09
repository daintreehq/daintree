import { create } from "zustand";

/**
 * The project whose kept assistant conversations the person asked to look over
 * (#18358), from the capacity warning, or null while the dialog is closed.
 */
interface KeptConversationsDialogState {
  projectId: string | null;
  /** Bumped with each open, so the dialog is mounted only once it has been asked for. */
  requestSeq: number;
}

export const useKeptConversationsDialogStore = create<KeptConversationsDialogState>(() => ({
  projectId: null,
  requestSeq: 0,
}));

export function openKeptConversations(projectId: string): void {
  useKeptConversationsDialogStore.setState((state) => ({
    projectId,
    requestSeq: state.requestSeq + 1,
  }));
}

export function closeKeptConversations(): void {
  useKeptConversationsDialogStore.setState({ projectId: null });
}
