/**
 * Which token counts a provider actually reported for one request. Pi's
 * adapters write zero for a count the provider left out (`cached_tokens || 0`),
 * so the normalized usage cannot tell an omitted cache read from a measured
 * miss; the raw events can.
 */
export type UsageCount =
  | "input"
  | "output"
  | "cacheRead"
  | "cacheWrite"
  | "reasoning"
  | "totalTokens";

export type ReportedCounts = {
  present: Set<UsageCount>;
  /**
   * The prompt total the provider reported with cache reads and writes
   * inside it, where its protocol reports one (OpenAI's `prompt_tokens` and
   * `input_tokens`, Mistral's `prompt_tokens`, Google's `promptTokenCount`).
   */
  promptTotal?: number;
};

type Raw = Record<string, unknown>;
/**
 * One raw event's counts. Pi replaces a request's usage with each snapshot a
 * protocol sends, except Anthropic's `message_delta`, which updates only the
 * counts it names (`merge`).
 */
type Read = Partial<Record<UsageCount | "promptTotal", unknown>> & { merge?: true };

function record(value: unknown): Raw | undefined {
  return value && typeof value === "object" ? (value as Raw) : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Usage from the terminal Responses events Pi's adapter normalizes. */
function responsesUsage(raw: Raw, done: boolean): Read | undefined {
  const terminal =
    raw.type === "response.completed" ||
    raw.type === "response.incomplete" ||
    (done && raw.type === "response.done");
  const usage = terminal ? record(record(raw.response)?.usage) : undefined;
  if (!usage) return undefined;
  const details = record(usage.input_tokens_details);
  return {
    input: usage.input_tokens,
    promptTotal: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: details?.cached_tokens,
    cacheWrite: details?.cache_write_tokens,
    reasoning: record(usage.output_tokens_details)?.reasoning_tokens,
    totalTokens: usage.total_tokens,
  };
}

/**
 * Each protocol's reader names exactly the raw fields Pi's adapter for it
 * normalizes (pi-ai's api/*.js), so a field another protocol uses never
 * makes Pi's default zero look measured.
 */
const READERS: Record<string, (raw: Raw) => Read | undefined> = {
  "openai-completions": (raw) => {
    const choice = record(Array.isArray(raw.choices) ? raw.choices[0] : undefined);
    const usage = record(raw.usage) ?? record(choice?.usage);
    if (!usage) return undefined;
    const details = record(usage.prompt_tokens_details);
    return {
      input: usage.prompt_tokens,
      promptTotal: usage.prompt_tokens,
      output: usage.completion_tokens,
      // Pi reads the first of these that is not null or undefined.
      cacheRead: details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens,
      cacheWrite: details?.cache_write_tokens,
      reasoning: record(usage.completion_tokens_details)?.reasoning_tokens,
      totalTokens: usage.total_tokens,
    };
  },
  "openai-responses": (raw) => responsesUsage(raw, false),
  // Codex's adapter alone also normalizes its own `response.done`.
  "openai-codex-responses": (raw) => responsesUsage(raw, true),
  "anthropic-messages": (raw) => {
    const usage =
      raw.type === "message_start"
        ? record(record(raw.message)?.usage)
        : raw.type === "message_delta"
          ? record(raw.usage)
          : undefined;
    if (!usage) return undefined;
    return {
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens,
      cacheWrite: usage.cache_creation_input_tokens,
      ...(raw.type === "message_delta"
        ? { reasoning: record(usage.output_tokens_details)?.thinking_tokens, merge: true as const }
        : {}),
    };
  },
  "bedrock-converse-stream": (raw) => {
    const usage = record(record(raw.metadata)?.usage);
    if (!usage) return undefined;
    return {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadInputTokens,
      cacheWrite: usage.cacheWriteInputTokens,
      totalTokens: usage.totalTokens,
    };
  },
  "mistral-conversations": (raw) => {
    const usage = record(raw.usage);
    if (!usage) return undefined;
    return {
      input: usage.prompt_tokens,
      promptTotal: usage.prompt_tokens,
      output: usage.completion_tokens,
      cacheRead:
        record(usage.promptTokensDetails)?.cachedTokens ??
        record(usage.prompt_tokens_details)?.cached_tokens ??
        record(usage.promptTokenDetails)?.cachedTokens ??
        record(usage.prompt_token_details)?.cached_tokens ??
        usage.numCachedTokens ??
        usage.num_cached_tokens,
      totalTokens: usage.total_tokens,
    };
  },
  "google-generative-ai": (raw) => {
    const usage = record(raw.usageMetadata);
    if (!usage) return undefined;
    return {
      input: usage.promptTokenCount,
      promptTotal: usage.promptTokenCount,
      // Pi's output is the answer and the thinking together; either one measures it.
      output: usage.candidatesTokenCount ?? usage.thoughtsTokenCount,
      cacheRead: usage.cachedContentTokenCount,
      reasoning: usage.thoughtsTokenCount,
      totalTokens: usage.totalTokenCount,
    };
  },
  "pi-messages": (raw) => {
    const usage = raw.type === "done" || raw.type === "error" ? record(raw.usage) : undefined;
    if (!usage) return undefined;
    return {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      reasoning: usage.reasoning,
      totalTokens: usage.totalTokens,
    };
  },
};
for (const [alias, protocol] of [
  ["azure-openai-responses", "openai-responses"],
  ["google-vertex", "google-generative-ai"],
] as const) {
  const reader = READERS[protocol];
  if (reader) READERS[alias] = reader;
}

/** Whether the counts of a protocol's raw events can be read; otherwise Pi's usage stands as reported. */
export function readsCounts(api: string): boolean {
  return api in READERS;
}

/** Notes what one raw event of `api` reported. Presence only: Pi owns normalization and pricing. */
export function readReportedCounts(api: string, event: unknown, counts: ReportedCounts): void {
  const raw = record(event);
  const read = raw ? READERS[api]?.(raw) : undefined;
  if (!read) return;
  if (!read.merge) {
    counts.present.clear();
    delete counts.promptTotal;
  }
  for (const key of [
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "reasoning",
    "totalTokens",
  ] as const)
    if (count(read[key]) !== undefined) counts.present.add(key);
  const total = count(read.promptTotal);
  if (total !== undefined) counts.promptTotal = total;
}

/** A fresh, empty account of what a request reported. */
export function reportedCounts(): ReportedCounts {
  return { present: new Set() };
}

const reported = new WeakMap<object, ReportedCounts>();

/**
 * Ties a request's final message to what its provider reported, so every
 * reader of the message's usage (a turn, a dropped attempt, a summary call)
 * keeps a missing count missing and a reported zero measured.
 */
export function rememberReportedCounts(message: object, counts: ReportedCounts): void {
  reported.set(message, counts);
}

/** What the provider reported for this message's request; undefined when nothing read its counts. */
export function reportedCountsOf(message: unknown): ReportedCounts | undefined {
  return message && typeof message === "object" ? reported.get(message) : undefined;
}
