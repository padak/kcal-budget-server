import Anthropic from "@anthropic-ai/sdk";
import { ADVICE_PROMPT, buildAdviseContent, buildUserContent, SYSTEM_PROMPT } from "./prompt";
import type { UsageMeter } from "./cost";
import {
  acceptAdviceOutput,
  acceptModelOutput,
  ADVICE_JSON_SCHEMA,
  ESTIMATE_JSON_SCHEMA,
  isLeftoversRequest,
  type Advice,
  type AdviseRequest,
  type Estimate,
  type EstimateRequest,
} from "./schema";

/** Swappable provider layer (spec 5.3). */
export interface Estimator {
  /** `meter` collects the token usage of every model call, also when the estimate fails. */
  estimate(req: EstimateRequest, meter?: UsageMeter): Promise<Estimate>;
}

/** Advice requests (contract 3), same provider layer and error classes. */
export interface Adviser {
  advise(req: AdviseRequest, meter?: UsageMeter): Promise<Advice>;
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
/** A long menu answer is bigger than one plate. */
const ADVICE_MAX_TOKENS = 6000;
/**
 * A 30-dish menu takes 16-21 s on the first attempt (measured 2026-12-07); 28 s leaves room
 * for the one retry within the app's 30 s timeout. Estimates keep 25 s.
 */
const ADVICE_TIMEOUT_MS = 28_000;
const MAX_ATTEMPTS = 2; // validate, retry once, then give up
/** A retry that cannot finish before the deadline only turns a 422 into a 504. */
const MIN_RETRY_BUDGET_MS = 8_000;

interface ModelCall {
  system: string;
  schema: object;
  maxTokens: number;
  content: ReturnType<typeof buildUserContent>;
  /** Overall deadline for all attempts of this call. */
  timeoutMs: number;
}

export class AnthropicEstimator implements Estimator, Adviser {
  private client: Pick<Anthropic, "beta">;

  constructor(private cfg: AnthropicEstimatorConfig) {
    // maxRetries 0: our own retry-once rule and the 25 s deadline must stay in charge.
    this.client = cfg.client ?? new Anthropic({ apiKey: cfg.apiKey, maxRetries: 0 });
  }

  estimate(req: EstimateRequest, meter?: UsageMeter): Promise<Estimate> {
    // Leftovers plausibility is checked inside accept, so an implausible answer gets
    // the same one retry as invalid output.
    const leftoversOf = isLeftoversRequest(req) ? req.previous_estimate : undefined;
    return this.run(
      { system: SYSTEM_PROMPT, schema: ESTIMATE_JSON_SCHEMA, maxTokens: MAX_TOKENS, content: buildUserContent(req), timeoutMs: this.cfg.timeoutMs ?? 25_000 },
      (text) => acceptModelOutput(text, leftoversOf),
      meter,
    );
  }

  advise(req: AdviseRequest, meter?: UsageMeter): Promise<Advice> {
    return this.run(
      { system: ADVICE_PROMPT, schema: ADVICE_JSON_SCHEMA, maxTokens: ADVICE_MAX_TOKENS, content: buildAdviseContent(req),
        timeoutMs: this.cfg.timeoutMs ?? ADVICE_TIMEOUT_MS },
      acceptAdviceOutput,
      meter,
    );
  }

  /** One request type: at most two attempts within the deadline; `accept` turns the text into the result or null (retry). */
  private async run<T>(call: ModelCall, accept: (text: string) => T | null, meter?: UsageMeter): Promise<T> {
    const now = this.cfg.now ?? Date.now;
    const timeoutMs = call.timeoutMs;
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
        const result = await this.callModel(call, controller.signal, meter);
        if (result.kind === "refusal") throw new InvalidModelOutputError("refusal");
        if (result.kind === "text") {
          const accepted = accept(result.text);
          if (accepted) return accepted;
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
    call: ModelCall,
    signal: AbortSignal,
    meter?: UsageMeter,
  ): Promise<{ kind: "text"; text: string } | { kind: "refusal" } | { kind: "invalid" }> {
    // No `thinking`, temperature or prefill: the model runs adaptive thinking on its own.
    const params = {
      model: this.cfg.model,
      max_tokens: call.maxTokens,
      system: [{ type: "text", text: call.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: call.content }],
      output_config: {
        effort: this.cfg.effort,
        format: { type: "json_schema", schema: call.schema },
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
