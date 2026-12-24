import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../utils/logger.js", () => {
  const log = (...args: unknown[]) => void logged.push(args);
  return { logDebug: log, logWarn: log, logInfo: log, logError: log };
});

import { VoiceCorrectionService, type VoiceCorrectionSettings } from "../VoiceCorrectionService.js";
import { correctionInstructionsFor } from "../../../shared/config/voiceCorrection.js";

const KEY = "sk-gw+secret/1";
// Each model is named for the other API's vendor, so nothing can be read from the name.
const RESPONSES: VoiceCorrectionSettings = {
  model: "claude-haiku-5-5",
  apiKey: KEY,
  customDictionary: [],
  organizationId: "org-1",
  projectId: "proj-1",
  endpoint: {
    name: "Gateway",
    api: "openai-responses",
    url: "https://gw.example.com/v1/responses",
    revision: 1,
  },
};
const MESSAGES: VoiceCorrectionSettings = {
  ...RESPONSES,
  model: "gpt-6-luna",
  endpoint: {
    name: "Gateway",
    api: "anthropic-messages",
    url: "https://gw.example.com/v1/messages",
    revision: 1,
  },
};
const BOTH = [
  ["Responses", RESPONSES],
  ["Messages", MESSAGES],
] as const;

const RESULT_SCHEMA = {
  type: "object",
  properties: { action: expect.any(Object), corrected_text: expect.any(Object) },
  required: expect.arrayContaining(["action", "corrected_text"]),
  additionalProperties: false,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function replyOf(settings: VoiceCorrectionSettings, text: string) {
  return settings.endpoint!.api === "openai-responses"
    ? json({ status: "completed", output: [{ content: [{ text }] }] })
    : json({ content: [{ type: "text", text }], stop_reason: "end_turn" });
}

const cleaned = (text: string) =>
  JSON.stringify({ action: "replace", corrected_text: text, confidence: "high" });

function stream(events: object[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
  });
}

function stubFetch(...replies: Array<Response | Error>) {
  const fetchMock = vi.fn();
  for (const reply of replies) {
    if (reply instanceof Error) fetchMock.mockRejectedValueOnce(reply);
    else fetchMock.mockResolvedValueOnce(reply);
  }
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const sent = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
  const [url, init] = fetchMock.mock.calls[call]!;
  return { url, init, body: JSON.parse(init.body as string) };
};

const correct = (settings: VoiceCorrectionSettings, onText?: (text: string) => void) =>
  new VoiceCorrectionService().correct(
    { rawText: "run the tess", recentPrompts: ["earlier", "later"] },
    settings,
    undefined,
    onText
  );

beforeEach(() => {
  logged.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("VoiceCorrectionService on an inference endpoint", () => {
  it("sends a Responses request whatever the model is called, without the optional fields", async () => {
    const fetchMock = stubFetch(replyOf(RESPONSES, cleaned("Run the tests.")));

    expect(await correct(RESPONSES)).toMatchObject({
      action: "replace",
      correctedText: "Run the tests.",
    });

    const { url, init, body } = sent(fetchMock);
    expect(url).toBe("https://gw.example.com/v1/responses");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: `Bearer ${KEY}`,
    });
    expect(Object.keys(body).sort()).toEqual([
      "input",
      "max_output_tokens",
      "model",
      "store",
      "text",
    ]);
    expect(body).toMatchObject({
      model: "claude-haiku-5-5",
      store: false,
      text: { format: { type: "json_schema", strict: true } },
    });
    expect(JSON.stringify(body)).not.toContain("prompt_cache_breakpoint");
    expect(body.text.format.schema).toMatchObject(RESULT_SCHEMA);
    expect(body.input[0].content).toContain(correctionInstructionsFor("gpt-6.1-terra").core);
  });

  it("sends a Messages request whatever the model is called, without the optional fields", async () => {
    const fetchMock = stubFetch(replyOf(MESSAGES, cleaned("Run the tests.")));

    expect(await correct(MESSAGES)).toMatchObject({ correctedText: "Run the tests." });

    const { url, init, body } = sent(fetchMock);
    expect(url).toBe("https://gw.example.com/v1/messages");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: `Bearer ${KEY}`,
      "anthropic-version": expect.any(String),
    });
    expect(Object.keys(body).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "system",
    ]);
    expect(body.output_config).toEqual({
      format: { type: "json_schema", schema: expect.any(Object) },
    });
    expect(JSON.stringify(body)).not.toContain("cache_control");
    expect(body.model).toBe("gpt-6-luna");
    expect(body.output_config.format.schema).toMatchObject(RESULT_SCHEMA);
    expect(body.system).toContain(correctionInstructionsFor("claude-haiku-5-5").core);
  });

  it.each(BOTH)(
    "rewrites a selection over %s with the same fields left out",
    async (_, settings) => {
      const fetchMock = stubFetch(
        replyOf(settings, JSON.stringify({ action: "replace", rewritten_text: "Shorter." }))
      );

      expect(
        await new VoiceCorrectionService().rewrite(
          { selectedText: "make me shorter", instruction: "shorter" },
          settings
        )
      ).toEqual({ status: "replace", text: "Shorter." });

      const { url, body } = sent(fetchMock);
      expect(url).toBe(settings.endpoint!.url);
      for (const field of ["reasoning", "service_tier", "prompt_cache_key", "thinking"]) {
        expect(body).not.toHaveProperty(field);
      }
      expect(body.output_config ?? {}).not.toHaveProperty("effort");
    }
  );

  it.each(BOTH)("never follows a redirect with the passage over %s", async (_, settings) => {
    const fetchMock = stubFetch(
      new Response(null, { status: 307, headers: { location: "https://elsewhere.example" } })
    );

    expect(await correct(settings)).toMatchObject({
      correctedText: "run the tess",
      failed: true,
      cleanupFailure: { reason: "endpoint_error", status: 307 },
    });
    expect(sent(fetchMock).init.redirect).toBe("manual");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["refused the key", [json({ error: { code: "nope" } }, 401)], "key_rejected"],
    ["refused a field", [json({ error: { message: "unknown field" } }, 400)], "endpoint_error"],
    ["kept failing", [json({}, 503), json({}, 503)], "endpoint_error"],
    [
      "couldn't be reached",
      [new TypeError("fetch failed"), new TypeError("fetch failed")],
      "endpoint_unreachable",
    ],
    ["ran out of time", [new DOMException("late", "TimeoutError")], "endpoint_timed_out"],
    ["answered in prose", [replyOf(RESPONSES, "Sure! Here's the text")], "endpoint_unusable_reply"],
  ])("leaves the words as dictated and says why when it %s", async (_label, replies, reason) => {
    const fetchMock = stubFetch(...replies);
    const result = await correct(RESPONSES);
    expect(result).toMatchObject({
      action: "no_change",
      confirmedText: "run the tess",
      failed: true,
      cleanupFailure: { reason, provider: "endpoint", endpointName: "Gateway" },
    });
    // Never anywhere but the endpoint.
    for (const [url] of fetchMock.mock.calls) expect(url).toBe(RESPONSES.endpoint!.url);
  });

  it.each([
    ["is as it was", true, 2],
    ["was edited or removed", false, 1],
  ])("retries a busy endpoint only while it %s", async (_label, current, calls) => {
    const fetchMock = stubFetch(json({}, 503), replyOf(RESPONSES, cleaned("Run the tests.")));
    await correct({ ...RESPONSES, stillCurrent: () => current });
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("logs no text a server puts where its token counts go", async () => {
    stubFetch(
      json({
        status: "completed",
        output: [{ content: [{ text: cleaned("Run the tests.") }] }],
        usage: {
          input_tokens: 5,
          output_tokens: 5,
          input_tokens_details: { cached_tokens: "ECHO" },
        },
      }),
      json({
        content: [{ type: "text", text: cleaned("Run the tests.") }],
        stop_reason: "end_turn",
        usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: "ECHO" },
      })
    );
    for (const [, settings] of BOTH) {
      expect(await correct(settings)).toMatchObject({ correctedText: "Run the tests." });
    }
    expect(JSON.stringify(logged)).toContain("inputTokens");
    expect(JSON.stringify(logged)).not.toContain("ECHO");
  });

  it("says why a rewrite failed, which a built-in provider's leaves out", async () => {
    stubFetch(json({}, 404), json({}, 404));
    const request = { selectedText: "make me shorter", instruction: "shorter" };
    const service = new VoiceCorrectionService();
    expect(await service.rewrite(request, RESPONSES)).toEqual({
      status: "failed",
      cleanupFailure: {
        reason: "endpoint_error",
        provider: "endpoint",
        endpointName: "Gateway",
        status: 404,
      },
    });
    expect(
      await service.rewrite(request, { model: "gpt-6-luna", apiKey: "sk", customDictionary: [] })
    ).toEqual({ status: "failed" });
  });

  it("waits out a slow first token rather than start the model over", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
            setTimeout(
              () =>
                resolve(
                  stream([
                    { type: "response.output_text.delta", delta: cleaned("Run the tests.") },
                    { type: "response.completed", response: { status: "completed" } },
                  ])
                ),
              6000
            );
          })
      );
      vi.stubGlobal("fetch", fetchMock);
      const pending = correct(RESPONSES, () => undefined);
      await vi.advanceTimersByTimeAsync(6000);
      expect(await pending).toMatchObject({ correctedText: "Run the tests." });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      "a refused request",
      () => json({ error: { code: "ECHO run the tess", message: "ECHO run the tess" } }, 400),
    ],
    [
      "an error mid-stream",
      () => stream([{ type: "error", code: "ECHO run the tess", message: "ECHO run the tess" }]),
    ],
    [
      "a reply cut off for a reason of its own",
      () =>
        stream([
          {
            type: "response.incomplete",
            response: {
              status: "incomplete",
              incomplete_details: { reason: "ECHO run the tess" },
            },
          },
        ]),
    ],
  ])("keeps what the server echoes in %s out of the logs and the reply", async (_label, reply) => {
    stubFetch(reply());
    const result = await correct(RESPONSES, () => undefined);
    expect(result.failed).toBe(true);
    expect(JSON.stringify([logged, result.cleanupFailure])).not.toContain("ECHO");
  });
});

describe("testEndpoint", () => {
  it.each(BOTH)("cleans a fixed sentence over %s, sending nothing of the user's", async (_, s) => {
    const fetchMock = stubFetch(
      s.endpoint!.api === "openai-responses"
        ? stream([
            { type: "response.output_text.delta", delta: cleaned("Run the tests again.") },
            { type: "response.completed", response: { status: "completed" } },
          ])
        : stream([
            { type: "content_block_start", index: 0, content_block: { type: "text" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: cleaned("Run the tests again.") },
            },
            { type: "message_delta", delta: { stop_reason: "end_turn" } },
            { type: "message_stop" },
          ])
    );

    const result = await new VoiceCorrectionService().testEndpoint({
      ...s,
      customDictionary: ["PrivateTerm"],
      customInstructions: "PrivateRule",
    } as VoiceCorrectionSettings);

    expect(result).toEqual({ status: "passed", ms: expect.any(Number) });
    const { init, body } = sent(fetchMock);
    expect(body.stream).toBe(true);
    expect(init.body).toContain("um run the the tests again please");
    expect(init.body).not.toContain("Private");
  });

  it("resends nothing to an endpoint edited or removed since it was read", async () => {
    const fetchMock = stubFetch(json({}, 503), json({}, 503));
    await new VoiceCorrectionService().testEndpoint({ ...RESPONSES, stillCurrent: () => false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["OpenAI's shape", { error: { message: "Unknown field: text.format" } }],
    ["a bare string", { error: "Unknown field: text.format" }],
    ["FastAPI's detail", { detail: [{ msg: "Unknown field: text.format" }] }],
  ])("shows the server's own words, from %s", async (_label, body) => {
    stubFetch(json(body, 422));
    const result = await new VoiceCorrectionService().testEndpoint(RESPONSES);
    expect(result).toMatchObject({
      status: "failed",
      failure: { reason: "endpoint_error", status: 422 },
      serverMessage: expect.stringContaining("Unknown field: text.format"),
    });
    expect(JSON.stringify(logged)).not.toContain("Unknown field");
  });

  it("takes the key out of those words however it is written, and keeps them short", async () => {
    const forms = [
      KEY,
      encodeURIComponent(KEY),
      encodeURIComponent(KEY).toLowerCase(),
      "sk%2Dgw+secret%2f1",
      Buffer.from(KEY).toString("base64"),
    ];
    stubFetch(json({ error: { message: `Bad token ${forms.join(" ")} ${"x".repeat(900)}` } }, 401));
    const result = await new VoiceCorrectionService().testEndpoint(RESPONSES);
    if (result.status !== "failed") throw new Error("expected a failure");
    expect(result.serverMessage).toMatch(/^Bad token \[key\]/);
    for (const form of forms) {
      expect(result.serverMessage).not.toContain(form);
      expect(JSON.stringify(logged)).not.toContain(form);
    }
    expect(result.serverMessage!.length).toBeLessThanOrEqual(301);
  });
});
