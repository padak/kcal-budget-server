import Anthropic from "@anthropic-ai/sdk";
import { buildUserContent, SYSTEM_PROMPT } from "./prompt";
import type { UsageMeter } from "./cost";
import {
  acceptModelOutput,
  ESTIMATE_JSON_SCHEMA,
  isLeftoversRequest,
  type Estimate,
  type EstimateRequest,
} from "./schema";

/** Swappable provider layer (spec 5.3). */
export interface Estimator {
  /** `meter` collects the token usage of every model call, also when the estimate fails. */
  estimate(req: EstimateRequest, meter?: UsageMeter): Promise<Estimate>;
}

/** Model refused or produced invalid output twice -> HTTP 422. */
export class InvalidModelOutputError extends Error {}
/** Upstream call exceeded the deadline -> HTTP 504. */
export class UpstreamTimeoutError extends Error {}
/** Any other upstream failure -> HTTP 502. Message never carries upstream bodies. */
export class UpstreamError extends Error {}
/**
 * Upstream rejected the request permanently (4xx other than 408/429) -> HTTP 422,
 * so the app stops retrying this entry instead of blocking its queue.
 */
export class UpstreamRejectedError extends Error {}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AnthropicEstimatorConfig {
  apiKey: string;
  model: string;
  effort: Effort;
  /** Overall deadline for all attempts; the app's own timeout is 30 s. */
  timeoutMs?: number;
  /** Test seam: clock in milliseconds. */
  now?: () => number;
  /** Test seam: a pre-built client. */
  client?: Pick<Anthropic, "beta">;
}

const MAX_TOKENS = 4000;
const MAX_ATTEMPTS = 2; // validate, retry once, then give up
/** A retry that cannot finish before the deadline only turns a 422 into a 504. */
const MIN_RETRY_BUDGET_MS = 8_000;

export class AnthropicEstimator implements Estimator {
  private client: Pick<Anthropic, "beta">;

  constructor(private cfg: AnthropicEstimatorConfig) {
    // maxRetries 0: our own retry-once rule and the 25 s deadline must stay in charge.
    this.client = cfg.client ?? new Anthropic({ apiKey: cfg.apiKey, maxRetries: 0 });
  }

  async estimate(req: EstimateRequest, meter?: UsageMeter): Promise<Estimate> {
    const now = this.cfg.now ?? Date.now;
    const timeoutMs = this.cfg.timeoutMs ?? 25_000;
    const deadline = now() + timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (attempt > 1 && deadline - now() < MIN_RETRY_BUDGET_MS) {
          throw new InvalidModelOutputError("invalid output, no time left to retry");
        }
        const result = await this.callModel(req, controller.signal, meter);
        if (result.kind === "refusal") throw new InvalidModelOutputError("refusal");
        if (result.kind === "text") {
          // Leftovers plausibility is checked inside, so an implausible answer gets
          // the same one retry as invalid output.
          const leftoversOf = isLeftoversRequest(req) ? req.previous_estimate : undefined;
          const estimate = acceptModelOutput(result.text, leftoversOf);
          if (estimate) return estimate;
        }
        // invalid: loop retries once
      }
      throw new InvalidModelOutputError("invalid output twice");
    } catch (err) {
      if (err instanceof InvalidModelOutputError) throw err;
      if (timedOut || controller.signal.aborted) throw new UpstreamTimeoutError("upstream timeout");
      const status = (err as { status?: number })?.status;
      if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        console.error("upstream rejected", (err as Error)?.name, status);
        throw new UpstreamRejectedError("upstream rejected");
      }
      // Log only the class and status: never the message, which may echo request data.
      console.error("upstream failure", (err as Error)?.name, status ?? "");
      throw new UpstreamError("upstream failure");
    } finally {
      clearTimeout(timer);
    }
  }

  private async callModel(
    req: EstimateRequest,
    signal: AbortSignal,
    meter?: UsageMeter,
  ): Promise<{ kind: "text"; text: string } | { kind: "refusal" } | { kind: "invalid" }> {
    // No `thinking`, temperature or prefill: Opus 5.5 runs adaptive thinking on its own.
    const params = {
      model: this.cfg.model,
      max_tokens: MAX_TOKENS,
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: buildUserContent(req) }],
      output_config: {
        effort: this.cfg.effort,
        format: { type: "json_schema", schema: ESTIMATE_JSON_SCHEMA },
      },
      // Server-side refusal fallback.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    };
    // Cast: the request params are built as a plain object to keep literal types simple.
    meter?.startAttempt();
    const msg = await this.client.beta.messages.create(params as never, { signal });
    // Billed whatever the answer turns out to be: record before any validation.
    meter?.add(msg.usage, msg.model);

    // Check stop_reason before touching content.
    if (msg.stop_reason === "refusal") return { kind: "refusal" };
    if (msg.stop_reason === "max_tokens") return { kind: "invalid" };

    const textBlock = msg.content.find((b) => b.type === "text") as { text: string } | undefined;
    if (!textBlock) return { kind: "invalid" };
    return { kind: "text", text: textBlock.text };
  }
}
