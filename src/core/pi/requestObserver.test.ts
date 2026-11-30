import {
  type AssistantMessage,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { describe, expect, it } from "vitest";
import { openInMemoryDatabase } from "../storage/db";
import { UsageStore } from "../storage/usageStore";
import { piSessionEvents } from "./piEvents";
import { observeRequests } from "./requestObserver";
import type { ModelRuntime } from "./types";

/**
 * The captain's ask: long crewmate sessions pay again to re-read their
 * conversation. The ledger judges a turn after a pause from the counts the
 * provider reported and the cache retention the request sent, and records
 * each model request a summary made.
 */
describe("the requests a session's runtime sent", () => {
  const MINUTE = 60_000;
  const model: Model<"openai-completions"> = {
    id: "scratch-model",
    name: "Scratch model",
    api: "openai-completions",
    provider: "scratch",
    baseUrl: "http://127.0.0.1:9/v1",
    reasoning: false,
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 4_000,
    cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
    promptCache: { short: 300, long: 3_600 },
  };
  const context: Context = { messages: [{ role: "user", content: "go on", timestamp: 0 }] };

  /** A local stand-in for an OpenAI-compatible server: one streamed reply with these usage fields. */
  function server(usage: object): ModelRuntime {
    const body = [
      { choices: [{ index: 0, delta: { role: "assistant", content: "Done." } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
    ]
      .map((chunk) => `data: ${JSON.stringify({ id: "r", model: model.id, ...chunk })}\n\n`)
      .join("");
    const fetch = async () =>
      new Response(`${body}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    return {
      streamSimple: (served, sent, options) =>
        streamCompletions(served as Model<"openai-completions">, normalizeContext(sent), {
          ...options,
          apiKey: "scratch",
          fetch,
        }),
    } as ModelRuntime;
  }

  /**
   * A turn that went through 12 minutes before the reply `runtime` sends,
   * on a session whose clock lists the short five-minute tier; the reply's mark.
   */
  async function afterTwelveMinutes(runtime: ModelRuntime, env?: Record<string, string>) {
    const observed = observeRequests(runtime);
    const message = await observed.runtime
      .streamSimple(model, context, env ? { env } : {})
      .result();
    const translate = piSessionEvents("task", () => model.provider, {
      cacheLifetimeMs: () => 5 * MINUTE,
      entries: () => [],
      now: () => message.timestamp,
      requests: () => observed.requests,
    });
    const earlier = {
      role: "assistant",
      timestamp: message.timestamp - 12 * MINUTE - 2_000,
      durationMs: 2_000,
      stopReason: "stop",
      usage: message.usage,
    };
    translate({ type: "message_start", message: earlier });
    translate({ type: "message_end", message: earlier });
    translate({ type: "turn_end", message: earlier, toolResults: [] });
    translate({ type: "message_start", message });
    translate({ type: "message_end", message });
    const ended = translate({ type: "turn_end", message, toolResults: [] });
    return ended.find((event) => event.type === "turn_end")?.usage?.request;
  }

  it("leaves a re-read open when the provider omitted its cache count, and calls it one when it reported zero", async () => {
    // Pi writes zero for both; only the raw reply says which one the provider measured.
    expect(
      await afterTwelveMinutes(server({ prompt_tokens: 150_000, completion_tokens: 600 })),
    ).toEqual({ kind: "turn", pauseMs: 12 * MINUTE });
    expect(
      await afterTwelveMinutes(
        server({
          prompt_tokens: 150_000,
          completion_tokens: 600,
          prompt_tokens_details: { cached_tokens: 0 },
        }),
      ),
    ).toEqual({ kind: "turn", pauseMs: 12 * MINUTE, reread: true });
  });

  it("measures the pause against the tier the request sent when PI_CACHE_RETENTION asks for the long one", async () => {
    const measuredMiss = server({
      prompt_tokens: 150_000,
      completion_tokens: 600,
      prompt_tokens_details: { cached_tokens: 0 },
    });
    // The model lists a one-hour long tier, so a 12-minute pause leaves the cache standing.
    expect(await afterTwelveMinutes(measuredMiss, { PI_CACHE_RETENTION: "long" })).toEqual({
      kind: "turn",
      pauseMs: 12 * MINUTE,
      reread: false,
    });
  });

  describe("a summary Pi made in two calls", () => {
    const usage = (input: number, output: number) => ({
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: {
        input: input / 1e6,
        output: (output * 4) / 1e6,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    });
    const reply = (counts: AssistantMessage["usage"], stopReason: "stop" | "error") =>
      ({
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          ...counts,
          cost: { ...counts.cost, total: counts.cost.input + counts.cost.output },
        },
        stopReason,
        timestamp: Date.now(),
      }) as AssistantMessage;

    /** A stand-in runtime that answers each call with the next reply, as Pi's compaction awaits them. */
    async function summarize(replies: AssistantMessage[], failed: boolean) {
      const queue = [...replies];
      const observed = observeRequests({
        streamSimple: () => {
          const stream = createAssistantMessageEventStream();
          const message = queue.shift() as AssistantMessage;
          queueMicrotask(() => stream.end(message));
          return stream;
        },
      } as unknown as ModelRuntime);
      const translate = piSessionEvents("task", () => model.provider, {
        cacheLifetimeMs: () => 5 * MINUTE,
        entries: () => [],
        now: Date.now,
        requests: () => observed.requests,
      });
      translate({ type: "compaction_start", reason: "threshold" });
      const results = [];
      for (let call = 0; call < replies.length; call++)
        results.push(await observed.runtime.streamSimple(model, context, {}).result());
      const ended = translate(
        failed
          ? { type: "compaction_end", reason: "threshold", aborted: false, errorMessage: "failed" }
          : {
              type: "compaction_end",
              reason: "threshold",
              aborted: false,
              // Pi's combined result for both calls.
              result: { usage: usage(102_000, 3_800) },
            },
      );
      const toolEnd = ended.find((event) => event.type === "tool_end");
      const store = new UsageStore(openInMemoryDatabase());
      if (toolEnd?.type === "tool_end" && toolEnd.usage)
        store.record({ taskId: "long-task", model, at: Date.now(), usage: toolEnd.usage });
      return store.requestsOf("long-task", store.byTask("long-task")[0]?.records)?.kinds;
    }

    it("records each call once, never the combined total as well", async () => {
      const kinds = await summarize(
        [reply(usage(90_000, 3_000), "stop"), reply(usage(12_000, 800), "stop")],
        false,
      );
      expect(kinds).toMatchObject([{ kind: "summary", records: 2, input: 102_000, output: 3_800 }]);
    });

    it("keeps the first call when the second fails", async () => {
      const kinds = await summarize(
        [reply(usage(90_000, 3_000), "stop"), reply(usage(0, 0), "error")],
        true,
      );
      expect(kinds).toMatchObject([{ kind: "summary", records: 1, input: 90_000, output: 3_000 }]);
    });
  });
});
