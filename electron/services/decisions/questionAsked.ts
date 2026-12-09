/**
 * A question an agent pane put to the person that the Decisions route
 * committed (#18343): who asked and when, never what. Only a pane's own route
 * reports one, never a setup check's, and a retry the library matched to an
 * earlier question is not a new one.
 */
export interface QuestionAsked {
  questionId: string;
  terminalId: string;
  projectId: string;
  /** The PTY launch that asked. */
  launchGeneration: number;
  /** The agent run inside it that asked, as Decisions recorded it. */
  agentIncarnation: string;
  askedAt: number;
  /**
   * Whether Decisions still lists it open for its pane, read when asked;
   * undefined while Decisions can't say. A question just committed may not
   * be listed yet.
   */
  stillOpen?: () => boolean | undefined;
}

export type QuestionAskedListener = (asked: QuestionAsked) => void;

const listeners = new Set<QuestionAskedListener>();

/** Hears every question committed from now on; nothing asked before. */
export function onQuestionAsked(listener: QuestionAskedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A listener's failure is its own: the question is already committed and goes on. */
export function noteQuestionAsked(asked: QuestionAsked): void {
  for (const listener of [...listeners]) {
    try {
      listener(asked);
    } catch (error) {
      console.warn("[Decisions] A question-asked listener failed:", error);
    }
  }
}
