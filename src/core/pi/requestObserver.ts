import type { CacheRetention, Model } from "@earendil-works/pi-ai";
import { getProviderEnvValue } from "@earendil-works/pi-ai/utils/provider-env";
import {
  customDefaultCacheRetention,
  customProtocolSchema,
  isCustomApiProvider,
} from "@shared/customApi";
import { customCacheRetention } from "./customCompaction";
import type { ObservedRequest } from "./piEvents";
import type { ModelRuntime } from "./types";
import {
  readReportedCounts,
  readsCounts,
  rememberReportedCounts,
  reportedCounts,
  reportedCountsOf,
} from "./usagePresence";

/**
 * The retention a request sends, resolved as Pi's adapters resolve it: the
 * request's own tier, else `PI_CACHE_RETENTION=long`, else short. A custom
 * connection sends the retention its file states, else its protocol's
 * default, whatever Pi asked for.
 */
export function sentRetention(
  model: Pick<Model<string>, "provider" | "id" | "api">,
  options:
    | { cacheRetention?: CacheRetention; env?: Parameters<typeof getProviderEnvValue>[1] }
    | undefined,
): CacheRetention {
  if (isCustomApiProvider(model.provider)) {
    // A connection with no stated retention sends its protocol's default, as customApiPi does.
    const protocol = customProtocolSchema.safeParse(model.api);
    return (
      customCacheRetention(model.provider, model.id) ??
      (protocol.success ? customDefaultCacheRetention(protocol.data) : "short")
    );
  }
  if (options?.cacheRetention) return options.cacheRetention;
  return getProviderEnvValue("PI_CACHE_RETENTION", options?.env) === "long" ? "long" : "short";
}

/** The model's listed cache lifetime for a retention; `off` when the request asks for none. */
export function retentionLifetimeMs(
  model: Pick<Model<string>, "promptCache">,
  retention: CacheRetention,
): number | "off" | undefined {
  if (retention === "none") return "off";
  const seconds = model.promptCache?.[retention];
  return seconds === undefined ? undefined : seconds * 1000;
}

const KEPT_REQUESTS = 32;

/**
 * Every model request a session's runtime sends - its turns, the calls a
 * summary makes and its cache warms - with the retention it sent, the counts
 * the provider's raw stream named, and its final message once it ends
 * (docs/usage.md, "What a request was").
 */
export function observeRequests(runtime: ModelRuntime): {
  runtime: ModelRuntime;
  requests: readonly ObservedRequest[];
} {
  const requests: ObservedRequest[] = [];
  let sent = 0;
  const stream: ModelRuntime["streamSimple"] = (model, context, options) => {
    const counts = readsCounts(model.api) ? reportedCounts() : undefined;
    let forwarded = false;
    const request: ObservedRequest = {
      seq: sent++,
      lifetimeMs: retentionLifetimeMs(model, sentRetention(model, options)),
      // Pi's completeSummarization, the one path every summary call takes, is
      // the only sender of retention "none"; a turn or a cache warm (a copy
      // of a turn's options) never names it.
      ...(options?.cacheRetention === "none" ? { summary: true } : {}),
    };
    requests.push(request);
    // Only the newest requests are read: the turn that just ended, or the calls of the summary running.
    if (requests.length > KEPT_REQUESTS) requests.shift();
    const source = runtime.streamSimple(model, context, {
      ...options,
      onProviderStreamEvent: async (data, served) => {
        forwarded = true;
        if (counts) readReportedCounts(model.api, data, counts);
        await options?.onProviderStreamEvent?.(data, served);
      },
    });
    // Registered before Pi awaits the result, so the request is complete when
    // Pi's own continuation (a turn's end, a summary's next call) runs.
    void source.result().then(
      (message) => {
        request.endedAt = Date.now();
        // A stream the app owns (a custom connection, a local model) states its
        // own counts; a provider that forwards no raw events leaves Pi's usage as reported.
        const reported = reportedCountsOf(message) ?? (forwarded ? counts : undefined);
        if (reported) rememberReportedCounts(message, reported);
        // Only what the ledger reads, never the reply's content.
        const kept = {
          role: message.role,
          provider: message.provider,
          timestamp: message.timestamp,
          stopReason: message.stopReason,
          usage: message.usage,
          ...(message.diagnostics ? { diagnostics: message.diagnostics } : {}),
        };
        if (reported) rememberReportedCounts(kept, reported);
        request.message = kept;
      },
      () => {},
    );
    return source;
  };
  const wrapped = new Proxy(runtime, {
    get(target, property) {
      if (property === "streamSimple") return stream;
      if (property === "completeSimple")
        return (...args: Parameters<typeof stream>) => stream(...args).result();
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { runtime: wrapped, requests };
}
