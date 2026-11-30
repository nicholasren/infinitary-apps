import type { CacheRetention, Model } from "@earendil-works/pi-ai";
import { getProviderEnvValue } from "@earendil-works/pi-ai/utils/provider-env";
import { isCustomApiProvider } from "@shared/customApi";
import { customCacheRetention } from "./customCompaction";
import type { ObservedRequest } from "./piEvents";
import type { ModelRuntime } from "./types";
import { observeUsagePresence, type UsageCount } from "./usagePresence";

/**
 * The retention a request sends, resolved as Pi's adapters resolve it: the
 * request's own tier, else `PI_CACHE_RETENTION=long`, else short. A custom
 * connection sends the retention its file states, whatever Pi asked for.
 */
export function sentRetention(
  model: Pick<Model<string>, "provider" | "id">,
  options:
    | { cacheRetention?: CacheRetention; env?: Parameters<typeof getProviderEnvValue>[1] }
    | undefined,
): CacheRetention {
  if (isCustomApiProvider(model.provider))
    return customCacheRetention(model.provider, model.id) ?? "short";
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
    const present = new Set<UsageCount>();
    let forwarded = false;
    const request: ObservedRequest = {
      seq: sent++,
      lifetimeMs: retentionLifetimeMs(model, sentRetention(model, options)),
    };
    requests.push(request);
    // Only the newest requests are read: the turn that just ended, or the calls of the summary running.
    if (requests.length > KEPT_REQUESTS) requests.shift();
    const source = runtime.streamSimple(model, context, {
      ...options,
      onProviderStreamEvent: async (data, served) => {
        forwarded = true;
        observeUsagePresence(data, present);
        await options?.onProviderStreamEvent?.(data, served);
      },
    });
    // Registered before Pi awaits the result, so the request is complete when
    // Pi's own continuation (a turn's end, a summary's next call) runs.
    void source.result().then(
      (message) => {
        // Only what the ledger reads, never the reply's content.
        request.message = {
          role: message.role,
          provider: message.provider,
          timestamp: message.timestamp,
          stopReason: message.stopReason,
          usage: message.usage,
          ...(message.diagnostics ? { diagnostics: message.diagnostics } : {}),
        };
        // A provider that forwards no raw events leaves its counts as reported.
        if (forwarded) request.present = present;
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
