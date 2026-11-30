import { describe, expect, it } from "vitest";
import { readReportedCounts, reportedCounts } from "./usagePresence";

/**
 * The review of the usage ledger's request marks: which counts a provider
 * measured follows the usage Pi's adapter kept, snapshot by snapshot, so a
 * count an earlier snapshot named and the kept one left out is unmeasured.
 */
describe("the counts a provider's raw events reported", () => {
  function read(api: string, events: object[]) {
    const counts = reportedCounts();
    for (const event of events) readReportedCounts(api, event, counts);
    return { present: [...counts.present].sort(), promptTotal: counts.promptTotal };
  }

  it("keeps only Anthropic's start counts and what its delta names, thinking included", () => {
    expect(
      read("anthropic-messages", [
        {
          type: "message_start",
          message: {
            usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 148_000 },
          },
        },
        {
          type: "message_delta",
          usage: { output_tokens: 640, output_tokens_details: { thinking_tokens: 210 } },
        },
      ]),
    ).toEqual({ present: ["cacheRead", "input", "output", "reasoning"], promptTotal: undefined });
  });

  it("replaces Google's counts with each snapshot, its output measured by thinking alone", () => {
    expect(
      read("google-generative-ai", [
        { usageMetadata: { promptTokenCount: 150_000, cachedContentTokenCount: 140_000 } },
        { usageMetadata: { promptTokenCount: 150_000, thoughtsTokenCount: 320 } },
      ]),
    ).toEqual({ present: ["input", "output", "reasoning"], promptTotal: 150_000 });
  });

  it("reads OpenAI Responses usage only from the terminal events Pi reads, Codex's done among them", () => {
    const usage = {
      input_tokens: 150_000,
      output_tokens: 600,
      input_tokens_details: { cached_tokens: 0 },
    };
    expect(read("openai-responses", [{ type: "response.created", response: { usage } }])).toEqual({
      present: [],
      promptTotal: undefined,
    });
    expect(
      read("openai-codex-responses", [{ type: "response.done", response: { usage } }]),
    ).toEqual({
      present: ["cacheRead", "input", "output"],
      promptTotal: 150_000,
    }); // Only Codex's adapter normalizes response.done; the standard and Azure adapters ignore it.
    for (const api of ["openai-responses", "azure-openai-responses"])
      expect(read(api, [{ type: "response.done", response: { usage } }])).toEqual({
        present: [],
        promptTotal: undefined,
      });
    expect(
      read("azure-openai-responses", [{ type: "response.incomplete", response: { usage } }]),
    ).toEqual({ present: ["cacheRead", "input", "output"], promptTotal: 150_000 });
  });

  it("replaces Bedrock's and Mistral's counts with each snapshot", () => {
    expect(
      read("bedrock-converse-stream", [
        { metadata: { usage: { inputTokens: 9, outputTokens: 0, cacheReadInputTokens: 148_000 } } },
        { metadata: { usage: { inputTokens: 9, outputTokens: 640 } } },
      ]).present,
    ).toEqual(["input", "output"]);
    expect(
      read("mistral-conversations", [
        { usage: { prompt_tokens: 150_000, num_cached_tokens: 140_000 } },
        { usage: { prompt_tokens: 150_000, completion_tokens: 600 } },
      ]).present,
    ).toEqual(["input", "output"]);
  });
});
