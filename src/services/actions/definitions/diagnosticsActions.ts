import { z } from "zod";
import type { ActionCallbacks, ActionRegistry } from "../actionTypes";
import { useDiagnosticsReviewStore } from "@/store/diagnosticsReviewStore";
import { useDiagnosticsStore } from "@/store/diagnosticsStore";
import { useProcessesDialogStore } from "@/store/processesDialogStore";

const scopeSchema = z.object({
  timeWindowMs: z.number().int().positive().optional(),
  source: z.string().optional(),
  sections: z
    .array(z.string())
    .optional()
    .describe("Section keys to pre-select; every other section starts unchecked. Omit for all."),
});

const argsSchema = z.object({ scope: scopeSchema.optional() }).optional();

export function registerDiagnosticsActions(
  actions: ActionRegistry,
  _callbacks: ActionCallbacks
): void {
  actions.set("diagnostics.openReview", () => ({
    id: "diagnostics.openReview",
    title: "Send diagnostics",
    description:
      "Collect a diagnostics snapshot and open the review dialog, where the user picks sections and adds redaction rules before saving the export themselves. The way to hand logs to someone else: nothing leaves the machine from this call.",
    paletteDescription: "Collect diagnostics and choose what to include and redact before saving",
    category: "diagnostics",
    kind: "command",
    danger: "safe",
    scope: "renderer",
    keywords: ["logs", "redact"],
    argsSchema,
    run: async (args: unknown) => {
      // Parse rather than cast so the lint ratchet doesn't grow the
      // `no-unsafe-type-assertion` baseline; the dispatcher already validates
      // via argsSchema, so this is effectively a typed re-derive.
      const parsed = argsSchema.parse(args);
      await useDiagnosticsReviewStore.getState().openReview(parsed?.scope);
      // The store keeps a collection failure for the Settings row and resolves;
      // without this a caller would report a dialog that never opened.
      const { downloadError } = useDiagnosticsReviewStore.getState();
      if (downloadError) throw new Error(downloadError);
    },
  }));

  actions.set("diagnostics.openWhySlow", () => ({
    id: "diagnostics.openWhySlow",
    title: "Why am I slow?",
    description:
      "Open the diagnostics dock to the performance snapshot: current resource profile and why it triggered, event-loop lag latch, focus throttle, terminal WebGL mode, PTY backpressure, and worktree monitor load.",
    paletteDescription:
      "See the performance snapshot: resource profile, event-loop lag and terminal load",
    category: "diagnostics",
    kind: "command",
    danger: "safe",
    scope: "renderer",
    keywords: ["performance", "lag", "pty", "webgl"],
    run: async () => {
      useDiagnosticsStore.getState().openDock("whySlow");
    },
  }));

  actions.set("diagnostics.openProcesses", () => ({
    id: "diagnostics.openProcesses",
    title: "Running processes",
    description:
      "Open the Running processes dialog for the machine this view shows: CPU and memory of every terminal across projects, plugin processes, and processes still running after their terminal closed. Only opens the view; ending a process is the user's own, confirmed step.",
    paletteDescription: "See CPU and memory per process, and end the ones left running",
    category: "diagnostics",
    kind: "command",
    danger: "safe",
    scope: "renderer",
    nonRepeatable: true,
    keywords: ["memory", "kill", "cpu", "end process", "task manager"],
    run: async () => {
      if (!useProcessesDialogStore.getState().open()) {
        throw new Error(
          "Running processes can't open while this view is loading or in the background"
        );
      }
    },
  }));
}
