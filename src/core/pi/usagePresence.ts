/**
 * Which token counts a provider's raw stream actually named. Pi's adapters
 * write zero for a count the provider left out (`cached_tokens || 0`), so the
 * normalized usage cannot tell an omitted cache read from a measured miss;
 * the raw events can.
 */
export type UsageCount =
  | "input"
  | "output"
  | "cacheRead"
  | "cacheWrite"
  | "reasoning"
  | "totalTokens";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Presence only. Pi owns normalization, cache subtraction and pricing. */
export function observeUsagePresence(event: unknown, present: Set<UsageCount>): void {
  const raw = record(event);
  // Anthropic's start event nests the counts under `message`; its delta carries them on the event.
  // Bedrock's sit under `metadata`, Google's under `usageMetadata`; Ollama's on the final chunk.
  const usage = record(
    raw.usage ??
      record(raw.response).usage ??
      record(raw.message).usage ??
      record(raw.metadata).usage,
  );
  const google = record(raw.usageMetadata);
  const prompt = record(
    usage.prompt_tokens_details ??
      usage.input_tokens_details ??
      usage.promptTokensDetails ??
      usage.prompt_token_details ??
      usage.promptTokenDetails,
  );
  const output = record(usage.completion_tokens_details ?? usage.output_tokens_details);
  const values: Record<UsageCount, unknown[]> = {
    input: [
      usage.prompt_tokens,
      usage.input_tokens,
      usage.inputTokens,
      google.promptTokenCount,
      raw.prompt_eval_count,
      // Pi's own message protocol sends its normalized counts.
      usage.input,
    ],
    output: [
      usage.completion_tokens,
      usage.output_tokens,
      usage.outputTokens,
      google.candidatesTokenCount,
      raw.eval_count,
      usage.output,
    ],
    cacheRead: [
      prompt.cached_tokens,
      prompt.cachedTokens,
      usage.prompt_cache_hit_tokens,
      usage.cached_tokens,
      usage.cache_read_input_tokens,
      usage.cacheReadInputTokens,
      usage.num_cached_tokens,
      usage.numCachedTokens,
      google.cachedContentTokenCount,
      usage.cacheRead,
    ],
    cacheWrite: [
      prompt.cache_write_tokens,
      usage.cache_creation_input_tokens,
      usage.cacheWriteInputTokens,
      usage.cacheWrite,
    ],
    reasoning: [output.reasoning_tokens],
    totalTokens: [usage.total_tokens],
  };
  for (const [key, candidates] of Object.entries(values))
    if (
      candidates.some(
        (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
      )
    )
      present.add(key as UsageCount);
}
