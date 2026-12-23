import { z } from "zod";
import { GLOBAL_PEER_SEND_TOOL, GLOBAL_PEER_STATUS_TOOL } from "@shared/config/globalAssistant";
import {
  QueueTtlSecondsArgSchema,
  QueuedSendRecordSchema,
  QueuedSendTokenArgSchema,
  WHEN_BUSY_VALUES,
} from "@shared/types/queuedSend";
import type { AnyActionDefinition } from "./actionTypes";
import { TerminalSendCommandOwnedResultSchema } from "./definitions/schemas";

type Variant = (definition: AnyActionDefinition) => AnyActionDefinition;

/**
 * How the global assistant's root tools that a project's sessions also list
 * read on its own surface (#18509). Its peer send holds a message for a peer
 * mid-turn, which the project tool of the same name never does, and its
 * status read takes a held send's token and nothing else. Applied only where
 * `mcpGlobalAssistantBaseManifest.ts` is generated, so a project's surface
 * is untouched.
 */
export const GLOBAL_ASSISTANT_TOOL_VARIANTS: Readonly<Record<string, Variant>> = {
  [GLOBAL_PEER_SEND_TOOL]: (definition) => {
    const args = definition.argsSchema;
    if (!(args instanceof z.ZodObject)) {
      throw new Error(`${definition.id} no longer takes an object of arguments`);
    }
    return {
      ...definition,
      description:
        "Send a message to another global session in `assistant.list`'s `assistants`. Returns once accepted, not delivered. Mid-turn it is refused, or `whenBusy` holds it for its next prompt: read what became of it with `terminal.getStatus` and its `queuedSendToken`, or withdraw it with `terminal.cancelQueuedSend`.",
      // Only what the send between sessions takes: no notice, reply wait or
      // handback, and always the run it names.
      argsSchema: z.object({
        terminalId: args.shape.terminalId,
        command: args.shape.command,
        generation: z
          .number()
          .int()
          .min(0)
          .describe("The session's `generation` from `assistant.list`'s `assistants`."),
        whenBusy: z
          .enum(WHEN_BUSY_VALUES)
          .optional()
          .describe(
            "Session mid-turn: `refuse` (default) sends nothing; `queue` holds it until it waits at its prompt with nothing typed, replacing your held one; `queue-append` adds to it, as one prompt."
          ),
        queueTtlSeconds: QueueTtlSecondsArgSchema,
      }),
      // No `reply`: a reply wait would quote the peer's screen, and is refused.
      resultSchema: TerminalSendCommandOwnedResultSchema.omit({ reply: true }).extend({
        submissionToken: z
          .string()
          .optional()
          .describe(
            "The line's own token, which a global session can't read back. Absent when held."
          ),
      }),
    };
  },
  [GLOBAL_PEER_STATUS_TOOL]: (definition) => ({
    ...definition,
    description:
      "What became of a message you held for another global session: queued, delivered (written, not acted on), superseded, dropped and why, cancelled. Takes its `queuedSendToken` alone; nothing of that session's screen.",
    keywords: ["queued", "held", "send", "delivered"],
    argsSchema: z.object({ queuedSendToken: QueuedSendTokenArgSchema }),
    resultSchema: z.object({
      queuedSend: QueuedSendRecordSchema.nullable().describe(
        "Null for a token you didn't hold, or one this host forgot on restart."
      ),
    }),
  }),
};
