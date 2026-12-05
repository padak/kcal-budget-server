/** Per-MTok prices in USD, read from wrangler.toml [vars] (never hard-coded). */
export interface Prices {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const PRICE_VARS = {
  input: "PRICE_INPUT_PER_MTOK",
  output: "PRICE_OUTPUT_PER_MTOK",
  cacheRead: "PRICE_CACHE_READ_PER_MTOK",
  cacheWrite: "PRICE_CACHE_WRITE_PER_MTOK",
} as const;

/** Prices from env, or the name of the first missing / non-numeric variable. */
export function readPrices(env: Record<string, unknown>): { prices: Prices } | { missing: string } {
  const out: Partial<Prices> = {};
  for (const [key, name] of Object.entries(PRICE_VARS) as [keyof Prices, string][]) {
    const raw = env[name];
    const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : typeof raw === "number" ? raw : NaN;
    if (!Number.isFinite(value) || value < 0) return { missing: name };
    out[key] = value;
  }
  return { prices: out as Prices };
}

/** Anthropic `usage` fields we bill on; any may be missing or null. */
export interface AnthropicUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/**
 * Collects the usage of every model call made for one request, retries
 * included: every attempt that returned a response was billed.
 */
export class UsageMeter {
  attempts = 0;
  inputTokens = 0;
  outputTokens = 0;
  cacheReadTokens = 0;
  cacheWriteTokens = 0;
  /** Model that actually answered (a server-side fallback may differ from the configured one). */
  model: string | null = null;
  /** Every model that answered an attempt. */
  models = new Set<string>();

  /** Called once per model call, before it is sent. */
  startAttempt(): void {
    this.attempts++;
  }

  add(usage: AnthropicUsage | undefined | null, model?: string | null): void {
    const n = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    this.inputTokens += n(usage?.input_tokens);
    this.outputTokens += n(usage?.output_tokens);
    this.cacheReadTokens += n(usage?.cache_read_input_tokens);
    this.cacheWriteTokens += n(usage?.cache_creation_input_tokens);
    if (model) {
      this.model = model;
      this.models.add(model);
    }
  }

  get totalTokens(): number {
    return this.inputTokens + this.outputTokens + this.cacheReadTokens + this.cacheWriteTokens;
  }

  costUSD(p: Prices): number {
    const usd =
      (this.inputTokens * p.input +
        this.outputTokens * p.output +
        this.cacheReadTokens * p.cacheRead +
        this.cacheWriteTokens * p.cacheWrite) /
      1e6;
    // Rounded to 1e-8 USD: removes float noise, far below any visible digit.
    return Math.round(usd * 1e8) / 1e8;
  }
}

/** The `usage` object returned to the app. */
export interface UsageReport {
  model: string;
  attempts: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  duration_ms: number;
  /**
   * true when some attempt was answered by another model than the configured one:
   * one price table (the configured model's) is used, so the cost is approximate.
   */
  cost_estimated: boolean;
}

export function usageReport(meter: UsageMeter, prices: Prices, configuredModel: string, durationMs: number): UsageReport {
  return {
    model: meter.model ?? configuredModel,
    attempts: meter.attempts,
    input_tokens: meter.inputTokens,
    output_tokens: meter.outputTokens,
    cache_read_tokens: meter.cacheReadTokens,
    cache_write_tokens: meter.cacheWriteTokens,
    cost_usd: meter.costUSD(prices),
    duration_ms: Math.max(0, Math.round(durationMs)),
    cost_estimated: [...meter.models].some((m) => m !== configuredModel),
  };
}
