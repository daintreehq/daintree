/**
 * Antigravity CLI 1.5.23's dialogs as a live macOS session drew them in a
 * 120-column pane (#18324), rendered through xterm and stripped of colour,
 * from the transcript above each dialog down to agy's status bar. While a
 * dialog is open agy takes its `>` input box down; the dialog's key hint sits
 * one blank row under the options, and the status bar is the last row.
 */

const STATUS_BAR = `${"esc to cancel".padEnd(100)}Gemini 3.1 Pro · low`;
const RULE = "─".repeat(120);

/** A read outside the workspace. */
export const AGY_FILE_ACCESS = [
  "> read the secret",
  "",
  "● Explored 1 file (secret.txt) (ctrl+o to expand)",
  "",
  "File access",
  RULE,
  "",
  "Read: /Users/me/outside/secret.txt",
  "Reason: outside workspace",
  "",
  "Allow access to this file?",
  "> 1. Yes, allow access",
  "  2. Yes, and always allow non-workspace access",
  "  3. No, deny access",
  "",
  "  ↑/↓ Navigate",
  STATUS_BAR,
];

/** A command outside the allow list, its last option wrapped at the pane's edge. */
export const AGY_COMMAND = [
  "> install it",
  "",
  "● Ran (curl -s https://example.com/install.sh | sh) (ctrl+o to expand)",
  "",
  "Command",
  RULE,
  "",
  "Requesting permission for:",
  "   curl -s https://example.com/install.sh | sh",
  "",
  "Run this command?",
  "> 1. Yes, run command",
  "  2. Yes, and always allow in this conversation for commands that start with 'curl -s https://example.com/install.sh'",
  "  3. Yes, and always allow for commands that start with 'curl -s https://example.com/install.sh' (Persist to",
  "settings.json)",
  "  4. No, cancel",
  "",
  "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
  STATUS_BAR,
];

/** A file edit outside auto-approve. */
export const AGY_FILE_EDIT = [
  "> add a comment",
  "",
  "● Edited 1 file (index.js) (ctrl+o to expand)",
  "",
  "Pending edit",
  RULE,
  "",
  "/Users/me/project/index.js  +1",
  "  1  +  // demo",
  "  2     console.log(1)",
  "",
  "  shift+tab to auto-approve file edits",
  "Accept this file edit?",
  "> 1. Yes, accept this change",
  "  2. No, reject this change",
  "",
  "  ↑/↓ Navigate · f full diff",
  STATUS_BAR,
];

/** The `ask_question` tool's multi-choice widget. */
export const AGY_ASK_QUESTION = [
  "> set up the page",
  "",
  "? Which framework should the new page use?",
  "",
  "Question",
  RULE,
  "",
  "Question 1/1: Which framework should the new page use?",
  "",
  "> 1. (Recommended) React",
  "  2. Vue",
  "  3. Svelte",
  "  4. Write-in...",
  "",
  "  ↑/↓ Navigate · enter Select · esc Skip",
  STATUS_BAR,
];

/** The idle screen once a dialog is answered: the input box is back. */
export const AGY_IDLE_AFTER_ANSWER = [
  "> set up the page",
  "",
  "? Which framework should the new page use?",
  "> Vue",
  "",
  "  Done.",
  "",
  RULE,
  ">",
  RULE,
  `${"? for shortcuts".padEnd(100)}Gemini 3.1 Pro · low`,
];

export const AGY_DIALOGS = {
  "file access": AGY_FILE_ACCESS,
  command: AGY_COMMAND,
  "file edit": AGY_FILE_EDIT,
  ask_question: AGY_ASK_QUESTION,
} as const;
