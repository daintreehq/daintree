import type { VoiceReasoningEffort } from "../../shared/config/voiceCorrection.js";

export const CLAUDE_ORIGIN = "https://api.anthropic.com/";
export const CLAUDE_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const CLAUDE_API_VERSION = "2026-10-21";
// Thinking counts toward max_tokens, as reasoning does toward OpenAI's
// max_output_tokens, so a request that may think gets room for it on top of
// the whole passage coming back.
export const THINKING_HEADROOM_TOKENS = 4096;

const CACHE_BREAKPOINT = { type: "ephemeral" } as const;

export function claudeHeaders(apiKey: string): Record<string, string> {
  return { "x-api-key": apiKey, "anthropic-version": CLAUDE_API_VERSION };
}

/** An inference endpoint takes its key as a bearer token, as Claude Code sends it one. */
export function claudeEndpointHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "anthropic-version": CLAUDE_API_VERSION,
  };
}

interface ClaudeTextBlock {
  type: "text";
  text: string;
  cache_control?: typeof CACHE_BREAKPOINT;
}

/**
 * The thinking and effort a cleanup asks for. "none" turns thinking off, as
 * the OpenAI requests do: Haiku takes "disabled", while Sonnet 5.5 refuses it
 * and stops thinking only between tool calls, of which a cleanup makes none.
 */
function thinkingFor(model: string, effort: VoiceReasoningEffort) {
  if (effort !== "none") return { thinking: { type: "adaptive" }, effort };
  const thinking = model.startsWith("claude-sonnet-")
    ? { type: "between_tools" }
    : { type: "disabled" };
  return { thinking, effort: "low" as const };
}

/**
 * A Messages request with the developer prompt as the system prompt and the
 * user turn as given, its schema enforced. The system prompt is the first
 * cache breakpoint. With several user blocks (the recent prompts, then the
 * passage), the last prompt block is the second: a cleanup after one more send
 * finds the earlier write within the API's lookback and reads it, until the
 * window of prompts moves on.
 *
 * With `effort` null, for an inference endpoint, it asks for the schema alone:
 * no thinking, effort or caching, which a compatible server may refuse. Its
 * model may still think, so the room for that stays.
 */
export function claudeRequestBody(options: {
  model: string;
  effort: VoiceReasoningEffort | null;
  system: string;
  user: string | readonly string[];
  schema: object;
  maxTokens: number;
}) {
  const { model, effort, system, user, schema, maxTokens } = options;
  const caching = effort !== null;
  const content: string | ClaudeTextBlock[] =
    typeof user === "string"
      ? user
      : user.map((text, index) => ({
          type: "text",
          text,
          ...(caching && index === user.length - 2 ? { cache_control: CACHE_BREAKPOINT } : {}),
        }));
  return {
    model,
    max_tokens: maxTokens + (effort === "none" ? 0 : THINKING_HEADROOM_TOKENS),
    ...(effort === null ? {} : { thinking: thinkingFor(model, effort).thinking }),
    output_config: {
      ...(effort === null ? {} : { effort: thinkingFor(model, effort).effort }),
      format: { type: "json_schema", schema },
    },
    system: caching ? [{ type: "text", text: system, cache_control: CACHE_BREAKPOINT }] : system,
    messages: [{ role: "user", content }],
  };
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens_details?: { thinking_tokens?: number };
}

export interface ClaudeMessage {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string | null;
  usage?: ClaudeUsage;
}

/** A reply's token count, or undefined for anything else: these are logged, and a server can put text in one. */
export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Usage as the OpenAI requests count it: cached and cache-written tokens inside the input. */
export function readClaudeUsage(usage: ClaudeUsage | undefined) {
  const inputTokens = tokenCount(usage?.input_tokens);
  const outputTokens = tokenCount(usage?.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cachedTokens = tokenCount(usage?.cache_read_input_tokens) ?? 0;
  const cacheWriteTokens = tokenCount(usage?.cache_creation_input_tokens) ?? 0;
  return {
    inputTokens: inputTokens + cachedTokens + cacheWriteTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens: tokenCount(usage?.output_tokens_details?.thinking_tokens) ?? 0,
  };
}

/** The first text block, which is where structured output writes the JSON. */
export function claudeMessageText(message: ClaudeMessage): string | undefined {
  return message.content?.find((block) => block.type === "text" && block.text)?.text;
}

/** The error type of a failed request's body; its message can echo request content. */
export function claudeErrorCode(body: unknown): string | undefined {
  const type = (body as { error?: { type?: unknown } } | null)?.error?.type;
  return typeof type === "string" ? type : undefined;
}

// An account out of credit or at a spend limit it set is answered as a bad
// request, told apart from the others only by the API's own sentence: read for
// that, never kept or logged. The tier's monthly cap comes as a rate limit with
// a code of its own.
const BILLING_REFUSED_RE =
  /^(?:Your credit balance is too low|You have reached your specified API usage limits)\b/;

/** Whether a failed request's body says the account can't be billed for more. */
export function claudeBillingRefused(body: unknown): boolean {
  const error = (
    body as {
      error?: { type?: unknown; message?: unknown; details?: { error_code?: unknown } };
    } | null
  )?.error;
  if (error?.type === "rate_limit_error") {
    return error.details?.error_code === "enforced_spend_limit_reached";
  }
  return (
    error?.type === "invalid_request_error" &&
    typeof error.message === "string" &&
    BILLING_REFUSED_RE.test(error.message)
  );
}

export interface ClaudeStreamEvent {
  type?: string;
  index?: number;
  content_block?: { type?: string };
  delta?: { type?: string; text?: string; stop_reason?: string | null };
  message?: ClaudeMessage;
  usage?: ClaudeUsage;
  error?: { type?: unknown };
}

/**
 * Rebuilds a streamed reply as the whole message would have read: the first
 * text block's text, the stop reason, and the usage the start and the final
 * delta report between them. `take` returns the text an event adds, and
 * `settled` the message once the stream has said it is done.
 */
export class ClaudeStreamReader {
  private textIndex: number | null = null;
  private usage: ClaudeUsage = {};
  private stopReason: string | null = null;
  private done = false;

  take(event: ClaudeStreamEvent): string | null {
    switch (event.type) {
      case "message_start":
        this.usage = { ...event.message?.usage };
        return null;
      case "content_block_start":
        if (this.textIndex === null && event.content_block?.type === "text") {
          this.textIndex = event.index ?? 0;
        }
        return null;
      case "content_block_delta":
        if (event.delta?.type === "text_delta" && event.index === this.textIndex) {
          return event.delta.text ?? null;
        }
        return null;
      case "message_delta":
        if (event.delta?.stop_reason) this.stopReason = event.delta.stop_reason;
        this.usage = { ...this.usage, ...event.usage };
        return null;
      case "message_stop":
        this.done = true;
        return null;
      default:
        return null;
    }
  }

  settled(text: string): ClaudeMessage | null {
    if (!this.done) return null;
    return {
      content: text ? [{ type: "text", text }] : [],
      stop_reason: this.stopReason,
      usage: this.usage,
    };
  }
}
