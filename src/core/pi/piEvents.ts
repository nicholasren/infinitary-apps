import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";
import { classifyBedrockCode, isOutOfCreditsRefusal } from "@shared/authFailure";
import {
  type FmEvent,
  type FmUsage,
  PROGRESS_TOOL_NAMES,
  UNSTATED_TURN_ERROR,
  type UsageRequest,
} from "@shared/events";
import { BEDROCK_PROVIDER_ID } from "@shared/providers";
import type { SessionEvent } from "../session/session";
import { bedrockCode } from "./bedrock";
import { reportedCountsOf, type UsageCount } from "./usagePresence";

const [COMPACTION_TOOL, RETRY_TOOL] = PROGRESS_TOOL_NAMES;

/**
 * Normalizes raw Pi session events into the FmEvent union. Defensive by
 * design: the input is
 * `unknown`, anything unrecognized maps to no events, and only FmEvent ever
 * crosses IPC. Compaction and retries surface as pseudo-tools so the shell
 * can show progress without knowing Pi's internals.
 */
export function fmEventsFromPiEvent(event: unknown, taskId: string, provider?: string): FmEvent[] {
  if (
    !event ||
    typeof event !== "object" ||
    typeof (event as { type?: unknown }).type !== "string"
  ) {
    return [];
  }
  const typed = event as Record<string, unknown>;
  switch (typed.type) {
    case "message_update": {
      const assistantEvent = typed.assistantMessageEvent as Record<string, unknown> | undefined;
      if (assistantEvent?.type === "text_delta" && typeof assistantEvent.delta === "string") {
        return [{ type: "assistant_delta", taskId, text: assistantEvent.delta }];
      }
      if (assistantEvent?.type === "thinking_delta" && typeof assistantEvent.delta === "string") {
        return [{ type: "thinking_delta", taskId, text: assistantEvent.delta }];
      }
      // A tool call's arguments streaming in is the model at work, which a
      // quiet check must see: an empty thinking step, so the arguments,
      // which may be long or private, never cross the feed.
      if (assistantEvent?.type === "toolcall_delta") {
        return [{ type: "thinking_delta", taskId, text: "" }];
      }
      return [];
    }
    case "tool_execution_start": {
      return [
        {
          type: "tool_start",
          taskId,
          callId: String(typed.toolCallId),
          toolName: String(typed.toolName),
        },
      ];
    }
    case "tool_execution_end": {
      return [
        {
          type: "tool_end",
          taskId,
          callId: String(typed.toolCallId),
          toolName: String(typed.toolName),
          isError: Boolean(typed.isError),
        },
      ];
    }
    case "turn_end": {
      const usage = usageFromMessage(typed.message);
      const events: FmEvent[] = [];
      // Pi's agent loop resolves a provider-failed turn instead of throwing
      // (the message carries stopReason "error"); surface it as its own
      // event or the failure never becomes visible anywhere.
      const error = errorFromMessage(typed.message);
      if (error !== undefined) {
        // xAI's 402 is the typed fact "the allowance is spent"; the reset is
        // the host's to fill from the sign-in's own reading.
        events.push({
          type: "turn_failed",
          taskId,
          ...(provider === BEDROCK_PROVIDER_ID
            ? classifyBedrockCode(bedrockCode(typed.message as AssistantMessage))
            : { error }),
          ...(isOutOfCreditsRefusal(provider, error)
            ? { cutOff: { class: "no_headroom" as const } }
            : {}),
          ...(isContextOverflow(typed.message as AssistantMessage)
            ? { contextOverflow: true as const }
            : {}),
        });
      }
      events.push({ type: "turn_end", taskId, ...(usage ? { usage } : {}) });
      return events;
    }
    case "compaction_start": {
      return [
        { type: "tool_start", taskId, callId: `${taskId}:compaction`, toolName: COMPACTION_TOOL },
      ];
    }
    case "compaction_end": {
      const usage =
        !typed.aborted && !typed.errorMessage ? usageFromMessage(typed.result) : undefined;
      return [
        {
          type: "tool_end",
          taskId,
          callId: `${taskId}:compaction`,
          toolName: COMPACTION_TOOL,
          isError: Boolean(typed.errorMessage),
          ...(usage ? { usage } : {}),
        },
      ];
    }
    case "auto_retry_start": {
      const attempt = Number(typed.attempt);
      return [
        { type: "tool_start", taskId, callId: `${taskId}:retry:${attempt}`, toolName: RETRY_TOOL },
      ];
    }
    case "auto_retry_end": {
      const attempt = Number(typed.attempt);
      return [
        {
          type: "tool_end",
          taskId,
          callId: `${taskId}:retry:${attempt}`,
          toolName: RETRY_TOOL,
          isError: typed.success === false,
        },
      ];
    }
    default:
      return [];
  }
}

/**
 * A session's view of one raw Pi event (the session contract,
 * `src/core/session/`): its FmEvents, a `request_started` as a model
 * request begins (the model's reply starting, or a compaction's summary
 * being asked for), and after a turn_end the `turn_closed` that carries the
 * turn's closing assistant text. The owner reads only these; no Pi event
 * shape crosses the contract.
 */
export function seatEventsFromPiEvent(
  event: unknown,
  taskId: string,
  provider?: string,
): SessionEvent[] {
  const type = (event as { type?: unknown } | null)?.type;
  // A retried attempt is not a failed turn, but its measured usage still is.
  // The holder already normalized it, provider included. Reading the message
  // again would drop a custom request whose counts are unknown.
  if (type === "turn_end" && (event as { usageOnly?: unknown }).usageOnly === true) {
    const usage = (event as { usage?: FmUsage }).usage;
    return usage ? [{ type: "turn_end", taskId, usage }] : [];
  }
  if (type === "compaction_start" || isAssistantStart(event)) {
    return [{ type: "request_started" }, ...fmEventsFromPiEvent(event, taskId)];
  }
  const events: SessionEvent[] = fmEventsFromPiEvent(event, taskId, provider);
  const compact = event as { aborted?: boolean; errorMessage?: string; willRetry?: boolean };
  if (type === "compaction_end" && !compact.aborted && !compact.errorMessage) {
    events.push({
      type: "context_compacted",
      ...(compact.willRetry === true ? { turn: "goes-on" as const } : {}),
    });
  }
  if (type !== "turn_end") return events;
  const text = closingText((event as { message?: unknown }).message);
  events.push({ type: "turn_closed", ...(text ? { text } : {}) });
  return events;
}

/** The model's reply began: Pi's first word of a model request. */
function isAssistantStart(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const typed = event as { type?: unknown; message?: { role?: unknown } };
  return typed.type === "message_start" && typed.message?.role === "assistant";
}

function closingText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((part) => {
      if (!part || typeof part !== "object") return [];
      const typed = part as { type?: unknown; text?: unknown };
      return typed.type === "text" && typeof typed.text === "string" ? [typed.text] : [];
    })
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || undefined;
}

function errorFromMessage(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const typed = message as { stopReason?: unknown; errorMessage?: unknown };
  if (typed.stopReason !== "error") return undefined;
  return typeof typed.errorMessage === "string" && typed.errorMessage
    ? typed.errorMessage
    : UNSTATED_TURN_ERROR;
}

/**
 * Pulls the per-message usage (tokens and cost) for burn tracking (D-18).
 * Pi prices a message from the model's listed per-category rates; a model
 * with no rates prices it at zero, which says nothing about what it cost,
 * so a zero estimate is left out rather than recorded as free. A custom
 * connection's zero is the exception: it comes only from stated free prices.
 */
export function usageFromMessage(message: unknown): FmUsage | undefined {
  if (!message || typeof message !== "object") return undefined;
  const usage = (message as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const cost =
    u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : undefined;
  const result: FmUsage = {};
  const input = num(u.input);
  const output = num(u.output);
  const cacheRead = num(u.cacheRead);
  const cacheWrite = num(u.cacheWrite);
  const reasoning = num(u.reasoning);
  const total = cost ? num(cost.total) : undefined;
  // A missing custom count is stored as zero so Pi estimates the chat, and the
  // price stays unknown. Zero with an unknown price is that stand-in, not a measurement.
  // A reported price of zero still counts: those tokens were measured.
  const assistant = message as AssistantMessage;
  if (
    assistant.provider === BEDROCK_PROVIDER_ID &&
    assistant.stopReason === "error" &&
    (total ?? 0) === 0 &&
    [input, output, cacheRead, cacheWrite, reasoning].every((count) => !count)
  ) {
    const diag = assistant.diagnostics?.find((entry) => entry.type === "bedrock_response_failure");
    const { status, stage } = diag?.details ?? {};
    // An HTTP rejection before the stream, or a local sign-in refusal, is not an unpriced inference.
    if (status === 401 || status === 403 || status === 429 || stage === "credential_resolution")
      return undefined;
  }
  const priced = total !== undefined;
  // What the provider reported, where its counts were read, settles which
  // counts are measured; otherwise a zero without a price is Pi's stand-in.
  const present = reportedCountsOf(message)?.present;
  const reported = (key: UsageCount, value: number | undefined) =>
    value !== undefined && (present ? present.has(key) : value !== 0 || priced);
  if (reported("reasoning", reasoning)) result.reasoning = reasoning;
  if (reported("input", input)) result.input = input;
  if (reported("output", output)) result.output = output;
  if (reported("cacheRead", cacheRead)) result.cacheRead = cacheRead;
  if (reported("cacheWrite", cacheWrite)) result.cacheWrite = cacheWrite;
  const provider = (message as { provider?: unknown }).provider;
  const custom = typeof provider === "string" && /^fm-custom-[a-f0-9]{16}$/.test(provider);
  // A custom connection's unknown price is NaN, never zero (`restoreUnknownUsage`),
  // so its zero over measured tokens is the free price a person stated. A
  // failed request's empty usage is zero too, and stays unpriced.
  const free = custom && total === 0 && Boolean(input || output);
  if (cost && total !== undefined && (total > 0 || free)) {
    result.cost = total;
    result.costSource = "listed-prices";
    const parts = {
      input: num(cost.input),
      output: num(cost.output),
      cacheRead: num(cost.cacheRead),
      cacheWrite: num(cost.cacheWrite),
    };
    const known = Object.entries(parts).filter(([, value]) => value !== undefined);
    if (known.length > 0) result.costParts = Object.fromEntries(known);
  }
  // A custom reply with no volunteered counts still represents a request.
  // Keep the empty usage object so every ledger consumer records its unknowns.
  return Object.keys(result).length > 0 || custom ? result : undefined;
}

/**
 * The cache lifetime a request is measured against when the model's catalog
 * lists none (the ChatGPT sign-in's models list none): five minutes, the
 * shortest default lifetime the providers document. A re-read judged against
 * it is only possible (`assumedLifetime`) until the real lifetime is known.
 */
export const UNLISTED_CACHE_LIFETIME_MS = 5 * 60_000;

/** What a Pi session knows of its conversation's cache, for marking its requests. */
export type PiRequestClock = {
  /**
   * The cache lifetime for the retention the session's requests send: the
   * model's listed tier, undefined when it lists none, or `off` when the
   * requests ask for no caching, so no pause can outlive a cache.
   */
  cacheLifetimeMs(): number | "off" | undefined;
  /** The conversation's saved entries, for the request before this subscription's first. */
  entries(): readonly unknown[];
  now(): number;
  /** The session's newest model requests, oldest first; absent when nothing observes them. */
  requests?(): readonly ObservedRequest[];
};

/** One model request the session's runtime sent (`observeRequests`). */
export type ObservedRequest = {
  /** Its place among the session's requests, from 0. */
  seq: number;
  /** The cache lifetime for the retention it sent, as `cacheLifetimeMs` reads it. */
  lifetimeMs: number | "off" | undefined;
  /** Set on a call a summary made, as opposed to a turn or a cache warm. */
  summary?: true;
  /** When it ended (epoch ms), once it did. */
  endedAt?: number;
  /** Its final message, once it ended; what its provider reported is `reportedCountsOf` it. */
  message?: unknown;
};

type TimedAssistant = {
  role?: unknown;
  timestamp?: unknown;
  durationMs?: unknown;
  stopReason?: unknown;
};

/**
 * A request the provider failed or the app cut is not the previous request a
 * pause is measured from: the retry after it reads what the pause left.
 */
function failedRequest(message: unknown): boolean {
  const stop = (message as TimedAssistant | undefined)?.stopReason;
  return stop === "error" || stop === "aborted";
}

/**
 * When a saved entry's model request finished, or undefined for an entry that
 * is no finished request. A summary and a cache warm are requests too; the
 * entry's own stamp is when it was saved, as the request finished.
 */
function requestEnd(entry: unknown): number | undefined {
  const saved = entry as { type?: unknown; timestamp?: unknown; message?: TimedAssistant } | null;
  const stamp = typeof saved?.timestamp === "string" ? Date.parse(saved.timestamp) : Number.NaN;
  if (saved?.type === "compaction" || saved?.type === "usage")
    return Number.isNaN(stamp) ? undefined : stamp;
  const message = saved?.type === "message" ? saved.message : undefined;
  if (message?.role !== "assistant" || failedRequest(message)) return undefined;
  if (typeof message.timestamp === "number" && typeof message.durationMs === "number")
    return message.timestamp + message.durationMs;
  return Number.isNaN(stamp) ? undefined : stamp;
}

/** When the newest saved request that finished before `start` ended. */
function previousRequestEnd(entries: readonly unknown[], start: number): number | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const end = requestEnd(entries[index]);
    if (end !== undefined && end <= start) return end;
  }
  return undefined;
}

/**
 * Whether a turn's cache read covered under half its prompt (input, cache
 * read and cache write), from the counts the provider reported; undefined
 * when a missing count could still change the answer. A protocol whose
 * prompt total holds its cache reads and writes (`promptTotal`) settles it
 * without a separate write count.
 */
function readUnderHalf(usage: FmUsage, promptTotal: number | undefined): boolean | undefined {
  if (usage.cacheRead === undefined) return undefined;
  if (promptTotal !== undefined) return usage.cacheRead * 2 < promptTotal;
  // Under half: the read is smaller than the rest of the prompt, whose known part is a floor.
  if (usage.cacheRead < (usage.input ?? 0) + (usage.cacheWrite ?? 0)) return true;
  return usage.input !== undefined && usage.cacheWrite !== undefined ? false : undefined;
}

/**
 * A turn request's facts (docs/usage.md, "What a request was"): how long the
 * conversation sat since its previous request ended, and whether the request
 * read the conversation again because the cache had lapsed.
 */
function turnRequest(
  message: unknown,
  usage: FmUsage,
  previousEnd: number | undefined,
  lifetimeMs: number | "off" | undefined,
): UsageRequest {
  const start = (message as { timestamp?: unknown } | null)?.timestamp;
  if (typeof start !== "number" || previousEnd === undefined || start < previousEnd)
    return { kind: "turn" };
  const pauseMs = start - previousEnd;
  if (lifetimeMs === "off") return { kind: "turn", pauseMs };
  const assumed = lifetimeMs === undefined ? { assumedLifetime: true as const } : {};
  // A pause the cache outlives is no re-read, whatever the counts.
  if (pauseMs <= (lifetimeMs ?? UNLISTED_CACHE_LIFETIME_MS))
    return { kind: "turn", pauseMs, reread: false, ...assumed };
  const underHalf = readUnderHalf(usage, reportedCountsOf(message)?.promptTotal);
  if (underHalf === undefined) return { kind: "turn", pauseMs };
  return { kind: "turn", pauseMs, reread: underHalf, ...assumed };
}

/** Counts summed over requests: a count any request reported, and a price any request carried. */
function summedUsage(each: readonly FmUsage[]): FmUsage {
  const sum: FmUsage = {};
  for (const usage of each)
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "cost"] as const)
      if (usage[key] !== undefined) sum[key] = (sum[key] ?? 0) + usage[key];
  const source = each.find((usage) => usage.costSource)?.costSource;
  if (sum.cost !== undefined && source) sum.costSource = source;
  return sum;
}

/**
 * One subscription's completed housekeeping calls, never a replay of saved
 * history. With a clock, each request's usage says what the request was.
 */
export function piSessionEvents(
  taskId: string,
  provider?: () => string | undefined,
  clock?: PiRequestClock,
): (event: unknown) => SessionEvent[] {
  let compactionEnded = false;
  let running = false;
  // When the newest finished request ended, and that end as the current request began.
  let lastEnd: number | undefined;
  let endBeforeCurrent: number | undefined;
  // The first request the running summary made, by its place among the session's requests.
  let summaryFrom: number | undefined;
  const marked = (event: unknown, events: SessionEvent[]): SessionEvent[] => {
    if (!clock) return events;
    const type = (event as { type?: unknown } | null)?.type;
    const assistant = (event as { message?: TimedAssistant } | null)?.message;
    if (assistant?.role === "assistant" && type === "message_start") {
      // Read before Pi saves this response, which would otherwise be its own predecessor.
      const start = typeof assistant.timestamp === "number" ? assistant.timestamp : Infinity;
      endBeforeCurrent = lastEnd ?? previousRequestEnd(clock.entries(), start);
    }
    if (type === "compaction_start") summaryFrom = (clock.requests?.().at(-1)?.seq ?? -1) + 1;
    if (assistant?.role === "assistant" && type === "message_end" && !failedRequest(assistant)) {
      lastEnd =
        typeof assistant.timestamp === "number" && typeof assistant.durationMs === "number"
          ? assistant.timestamp + assistant.durationMs
          : clock.now();
    }
    let summaryCalls: ObservedRequest[] | undefined;
    if (type === "compaction_end") {
      summaryCalls = takeSummaryCalls();
      // The newest summary call that went through is the conversation's newest
      // request, even when a later call of the same summary failed.
      const end = summaryCalls?.filter((call) => !failedRequest(call.message)).at(-1)?.endedAt;
      const compact = event as { aborted?: unknown; errorMessage?: unknown; result?: unknown };
      if (end !== undefined) lastEnd = end;
      else if (compact.result && !compact.aborted && !compact.errorMessage) lastEnd = clock.now();
    }
    // A summary or a cache warm the session saved is the conversation's newest request.
    if (type === "entry_appended") {
      const end = requestEnd((event as { entry?: unknown }).entry);
      if (end !== undefined) lastEnd = end;
    }
    return events.map((seat) => {
      if (seat.type === "turn_end" && seat.usage) {
        // A retried attempt's usage arrives without its message: a turn with no pause known.
        const usageOnly = (event as { usageOnly?: unknown }).usageOnly === true;
        if (usageOnly)
          return { ...seat, usage: { ...seat.usage, request: { kind: "turn", dropped: true } } };
        const message = (event as { message?: unknown }).message;
        const start = (message as { timestamp?: unknown } | null)?.timestamp;
        const sent = clock
          .requests?.()
          .findLast(
            (request) =>
              (request.message as { timestamp?: unknown } | undefined)?.timestamp === start,
          );
        const request = turnRequest(
          message,
          seat.usage,
          endBeforeCurrent,
          sent ? sent.lifetimeMs : clock.cacheLifetimeMs(),
        );
        return { ...seat, usage: { ...seat.usage, request } };
      }
      if (type === "compaction_end" && seat.type === "tool_end") {
        const usage = summaryUsage(seat.usage, summaryCalls);
        return usage ? { ...seat, usage: { ...usage, request: { kind: "summary" } } } : seat;
      }
      return seat;
    });
  };
  /**
   * The calls the running summary made, by request identity: a cache warm Pi
   * sends while the summary runs shares the runtime but is no summary call.
   * Undefined when nothing observes the session's requests.
   */
  function takeSummaryCalls(): ObservedRequest[] | undefined {
    const from = summaryFrom;
    summaryFrom = undefined;
    const requests = clock?.requests?.();
    if (!requests || from === undefined) return undefined;
    return requests.filter((request) => request.seq >= from && request.summary && request.message);
  }
  /**
   * A summary's usage: each request it made, once, when Pi made several (a
   * split summary, or a retried call); a call that went through before a
   * later one failed still counts. Pi's combined result is their sum.
   */
  function summaryUsage(
    combined: FmUsage | undefined,
    calls: readonly ObservedRequest[] | undefined,
  ): FmUsage | undefined {
    if (!calls?.length) return combined;
    const each = calls.flatMap((request) => {
      const usage = usageFromMessage(request.message);
      // A failed call that measured nothing sent nothing the provider counted.
      const empty =
        failedRequest(request.message) &&
        !usage?.input &&
        !usage?.output &&
        !usage?.cacheRead &&
        !usage?.cacheWrite;
      return usage && !empty ? [usage] : [];
    });
    if (each.length <= 1) return each[0] ?? combined;
    return { ...summedUsage(each), requests: each };
  }
  return (event) => marked(event, translated(event));
  function translated(event: unknown): SessionEvent[] {
    const type = (event as { type?: unknown } | null)?.type;
    if (type === "agent_start") running = true;
    if (type === "agent_end") running = false;
    if (type === "compaction_start") compactionEnded = false;
    if (type === "compaction_end") {
      if (compactionEnded) return [];
      compactionEnded = true;
    }
    const events = seatEventsFromPiEvent(event, taskId, provider?.());
    if (!running) return events;
    // A fold inside the agent's run comes before its next model request
    // (Pi's threshold fold before the next response), so the turn goes on.
    // A fold after the run's last request comes after agent_end.
    return events.map((seat) =>
      seat.type === "context_compacted" ? { ...seat, turn: "goes-on" as const } : seat,
    );
  }
}
