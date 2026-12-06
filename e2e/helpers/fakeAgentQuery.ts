/**
 * What the fake agent's `query` command and a focus-in (`queryOnFocus`) print:
 * CPR, DA1 and OSC 11. On its own so the pty-host's reply parity test can
 * include it without the rest of the e2e helpers.
 */
export const FAKE_AGENT_QUERY = "\u001b[6n\u001b[c\u001b]11;?\u0007";
