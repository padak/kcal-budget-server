import { describe, expect, it, vi } from "vitest";
import { readPrices, UsageMeter } from "../src/cost";
import { AnthropicEstimator, InvalidModelOutputError } from "../src/estimator";
import { handle } from "../src/index";
import type { Estimate, EstimateRequest } from "../src/schema";
import { baseRequest, env, goodEstimate, post } from "./helpers";

const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

const prices = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const usage = (i: number, o: number, r = 0, w = 0) => ({
  input_tokens: i, output_tokens: o, cache_read_input_tokens: r, cache_creation_input_tokens: w,
});
const msg = (text: string, u: object, model = "claude-opus-5-5") => ({ stop_reason: "end_turn", model, usage: u, content: [{ type: "text", text }] });

/** A real AnthropicEstimator behind a fake client, so the handler sees real usage. */
const factoryWith = (create: (...a: any[]) => any) => () =>
  new AnthropicEstimator({ apiKey: "k", model: "claude-opus-5-5", effort: "low", client: { beta: { messages: { create } } } as any });

describe("cost math", () => {
  it("sums every token kind at its own price", () => {
    const m = new UsageMeter();
    m.startAttempt();
    m.add(usage(1000, 500, 2000, 3000));
    // 1000*4 + 500*20 + 2000*0.2 + 3000*5 = 4000 + 10000 + 400 + 15000 = 29400 / 1e6
    expect(m.costUSD(prices)).toBeCloseTo(0.0294, 10);
  });

  it("adds up the usage of every attempt, retries included", () => {
    const m = new UsageMeter();
    m.startAttempt();
    m.add(usage(1000, 100, 0, 3000));
    m.startAttempt();
    m.add(usage(1000, 200, 3000, 0));
    expect([m.attempts, m.inputTokens, m.outputTokens, m.cacheReadTokens, m.cacheWriteTokens]).toEqual([2, 2000, 300, 3000, 3000]);
    // 2000*4 + 300*20 + 3000*0.2 + 3000*5 = 8000 + 6000 + 600 + 15000 = 29600
    expect(m.costUSD(prices)).toBeCloseTo(0.0296, 10);
  });

  it("treats missing or null usage fields as zero", () => {
    const m = new UsageMeter();
    m.add(undefined);
    m.add({ input_tokens: 10, cache_read_input_tokens: null });
    expect(m.costUSD(prices)).toBeCloseTo(0.00004, 10);
  });

  it("readPrices names a missing or non-numeric variable", () => {
    expect(readPrices(env)).toEqual({ prices });
    expect(readPrices({ ...env, PRICE_OUTPUT_PER_MTOK: undefined })).toEqual({ missing: "PRICE_OUTPUT_PER_MTOK" });
    expect(readPrices({ ...env, PRICE_CACHE_READ_PER_MTOK: "cheap" })).toEqual({ missing: "PRICE_CACHE_READ_PER_MTOK" });
    expect(readPrices({ ...env, PRICE_INPUT_PER_MTOK: "" })).toEqual({ missing: "PRICE_INPUT_PER_MTOK" });
  });
});

describe("handler usage and pricing", () => {
  it("a missing price answers a generic 500 and logs the variable name", async () => {
    for (const name of ["PRICE_INPUT_PER_MTOK", "PRICE_OUTPUT_PER_MTOK", "PRICE_CACHE_READ_PER_MTOK", "PRICE_CACHE_WRITE_PER_MTOK"]) {
      errorSpy.mockClear();
      const create = vi.fn();
      const res = await handle(post(baseRequest), { ...env, [name]: undefined }, factoryWith(create));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "server_misconfigured" });
      expect(errorSpy).toHaveBeenCalledWith(`server_misconfigured: ${name}`);
      expect(create).not.toHaveBeenCalled();
    }
    const bad = await handle(post(baseRequest), { ...env, PRICE_INPUT_PER_MTOK: "four" }, factoryWith(vi.fn()));
    expect(bad.status).toBe(500);
  });

  it("returns usage with the cost of both attempts after a retry", async () => {
    const create = vi.fn()
      .mockResolvedValueOnce(msg("not json", usage(1000, 100, 0, 3000)))
      .mockResolvedValueOnce(msg(JSON.stringify(goodEstimate), usage(1000, 200, 3000, 0)));
    const res = await handle(post(baseRequest), env, factoryWith(create));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.title).toBe(goodEstimate.title);
    expect(body.usage).toMatchObject({
      model: "claude-opus-5-5", attempts: 2, input_tokens: 2000, output_tokens: 300,
      cache_read_tokens: 3000, cache_write_tokens: 3000, cost_usd: 0.0296,
    });
    expect(typeof body.usage.duration_ms).toBe("number");
  });

  it("not-food results carry usage too", async () => {
    const notFood: Estimate = { ...goodEstimate, is_food: false };
    const create = vi.fn().mockResolvedValue(msg(JSON.stringify(notFood), usage(500, 50)));
    const body: any = await (await handle(post(baseRequest), env, factoryWith(create))).json();
    expect(body.is_food).toBe(false);
    expect(body.usage).toMatchObject({ attempts: 1, cost_usd: 0.003 });
  });

  it("a failed but billed request returns usage with the error", async () => {
    const create = vi.fn().mockResolvedValue(msg("not json", usage(1000, 0)));
    const res = await handle(post(baseRequest), env, factoryWith(create));
    expect(res.status).toBe(422);
    const body: any = await res.json();
    expect(body.error).toBe("invalid_model_output");
    expect(body.usage).toMatchObject({ attempts: 2, input_tokens: 2000, cost_usd: 0.008 });
  });

  it("reports the model that actually answered and marks a fallback's cost as estimated", async () => {
    logSpy.mockClear();
    const create = vi.fn()
      .mockResolvedValueOnce(msg("not json", usage(10, 10)))
      .mockResolvedValueOnce(msg(JSON.stringify(goodEstimate), usage(10, 10), "claude-fallback-x"));
    const body: any = await (await handle(post(baseRequest), env, factoryWith(create))).json();
    expect(body.usage.model).toBe("claude-fallback-x");
    expect(body.usage.cost_estimated).toBe(true);
    expect(JSON.parse(logSpy.mock.calls[0][0] as string).cost_estimated).toBe(true);
  });

  it("the configured model's cost is exact", async () => {
    const create = vi.fn().mockResolvedValue(msg(JSON.stringify(goodEstimate), usage(10, 10)));
    const body: any = await (await handle(post(baseRequest), env, factoryWith(create))).json();
    expect(body.usage.cost_estimated).toBe(false);
  });

  it("logs one JSON line per request with numbers only, never content, images or secrets", async () => {
    logSpy.mockClear();
    const create = vi.fn().mockResolvedValue(msg(JSON.stringify(goodEstimate), usage(1000, 100)));
    const request: EstimateRequest = {
      ...baseRequest, text: "tajna-vecere-text", images_base64: ["SU1BR0VEQVRBMQ==", "SU1BR0VEQVRBMg=="],
    } as EstimateRequest;
    await handle(post(request), env, factoryWith(create));
    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = logSpy.mock.calls[0][0] as string;
    const entry = JSON.parse(line);
    expect(entry).toMatchObject({
      event: "estimate", mode: "new", model: "claude-opus-5-5", attempts: 1,
      input_tokens: 1000, output_tokens: 100, cost_usd: 0.006, outcome: "ok", status: 200, image_count: 2,
    });
    for (const secret of ["tajna-vecere-text", "SU1BR0VEQVRB", goodEstimate.title, "secret-token", "sk-test", "vejce"]) {
      expect(line).not.toContain(secret);
    }
  });

  it("logs the error outcome", async () => {
    logSpy.mockClear();
    const failing = () => ({ estimate: async () => { throw new InvalidModelOutputError("x"); } });
    await handle(post(baseRequest), env, failing);
    expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toMatchObject({ outcome: "invalid_model_output", status: 422, attempts: 0 });
  });
});
