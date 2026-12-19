import { createHash } from "node:crypto";
import type {
  TerminalInputWriter,
  TerminalInputWritten,
} from "../../../shared/types/terminalInputWriter.js";
import { PERSON_WRITER } from "../../../shared/utils/terminalInputWriter.js";
import { COMPOSER_PROMPT_OWNER } from "../../../shared/utils/terminalInputProvenance.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";

/** One write a terminal's pty took, with the project the terminal belongs to. */
export interface TerminalInputObservation {
  terminalId: string;
  projectId: string | null;
  input: TerminalInputWritten;
}

type Listener = (observation: TerminalInputObservation) => void;

const listeners = new Set<Listener>();
const demandListeners = new Set<() => void>();

function notifyDemand(): void {
  for (const listener of [...demandListeners]) listener();
}

/** Whether the pty hosts should report input at all: only while something listens (#18528). */
export function isTerminalInputObserved(): boolean {
  return listeners.size > 0;
}

/** Called when {@link isTerminalInputObserved} changes, so the hosts can be told. */
export function onTerminalInputDemand(listener: () => void): () => void {
  demandListeners.add(listener);
  return () => demandListeners.delete(listener);
}

/**
 * Hear who sends each terminal's input (#18528): live only, in the order each
 * pty took it, with nothing kept for a later listener.
 */
export function observeTerminalInput(listener: Listener): () => void {
  // A wrapper per call: the same function registered twice is two observers.
  const entry: Listener = (observation) => listener(observation);
  listeners.add(entry);
  if (listeners.size === 1) notifyDemand();
  return () => {
    if (listeners.delete(entry) && listeners.size === 0) notifyDemand();
  };
}

export function publishTerminalInput(observation: TerminalInputObservation): void {
  for (const listener of [...listeners]) {
    try {
      listener(observation);
    } catch (error) {
      console.error(
        "[TerminalInput] observer failed:",
        formatErrorMessage(error, "The observer threw")
      );
    }
  }
}

/**
 * An assistant's name outside main: stable for as long as its ownership key is,
 * and opaque, since that key carries session and sender ids.
 */
export function assistantInputPrincipal(owner: string): string {
  return createHash("sha256").update(`terminal-input\u0000${owner}`).digest("hex").slice(0, 24);
}

export function assistantInputWriter(owner: string): TerminalInputWriter {
  return { source: "assistant", principal: assistantInputPrincipal(owner) };
}

/**
 * Who sent a write that names only whose input it counts as (#16094, #16187):
 * the assistant it was written for, or the person whose held composer send it is.
 */
export function ownedInputWriter(owner: string | undefined): TerminalInputWriter | undefined {
  if (owner === undefined) return undefined;
  return owner === COMPOSER_PROMPT_OWNER ? PERSON_WRITER : assistantInputWriter(owner);
}
