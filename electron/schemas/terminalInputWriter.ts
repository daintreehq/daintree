import { z } from "zod";

/**
 * Who sent input another machine carries here (#18528). A malformed one is
 * dropped with nothing else refused: the input still goes, and names nobody.
 */
export const TerminalInputWriterFieldSchema = z
  .object({
    source: z.enum(["person", "assistant", "plugin", "daintree"]),
    principal: z.string().min(1).max(256).optional(),
    broadcast: z.literal(true).optional(),
  })
  .optional()
  .catch(undefined);
