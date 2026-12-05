import { describe, expect, it, vi } from "vitest";
import { AnthropicEstimator, InvalidModelOutputError, UpstreamError, UpstreamRejectedError, UpstreamTimeoutError } from "../src/estimator";
import { buildUserContent } from "../src/prompt";
import { EstimateRequestSchema, normalizeEstimate } from "../src/schema";
import { baseRequest, goodEstimate } from "./helpers";

vi.spyOn(console, "error").mockImplementation(() => {});

const msg = (text: string, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "text", text }] });

function make(create: (...a: any[]) => any, timeoutMs?: number, now?: () => number) {
  return new AnthropicEstimator({
    apiKey: "k",
    model: "claude-opus-5-5",
    effort: "low",
    timeoutMs,
    now,
    client: { beta: { messages: { create } } } as any,
  });
}

describe("AnthropicEstimator", () => {
  it("sends the expected request shape", async () => {
    const create = vi.fn().mockResolvedValue(msg(JSON.stringify(goodEstimate)));
    const photo = { ...baseRequest, image_base64: "QUJD" };
    await make(create).estimate(photo);
    const [params, opts] = create.mock.calls[0];
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.output_config.effort).toBe("low");
    expect(params.output_config.format.type).toBe("json_schema");
    expect(params.betas).toContain("server-side-fallback-2026-07-01");
    expect(params.fallbacks).toBe("default");
    expect(params.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(params).not.toHaveProperty("thinking");
    expect(params).not.toHaveProperty("temperature");
    expect(params.messages).toHaveLength(1); // no assistant prefill
    expect(params.messages[0].role).toBe("user");
    expect(params.messages[0].content.map((b: any) => b.type)).toEqual(["image", "text"]);
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it("retries once on invalid output, then succeeds", async () => {
    const create = vi.fn().mockResolvedValueOnce(msg("not json")).mockResolvedValueOnce(msg(JSON.stringify(goodEstimate)));
    expect(await make(create).estimate(baseRequest)).toEqual({ ...goodEstimate, quality: null });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("retries on schema violations and gives up after two", async () => {
    const bad = JSON.stringify({ ...goodEstimate, confidence: "sure" });
    const create = vi.fn().mockResolvedValue(msg(bad));
    await expect(make(create).estimate(baseRequest)).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("a refusal is final, without retry", async () => {
    const create = vi.fn().mockResolvedValue({ stop_reason: "refusal", content: [] });
    await expect(make(create).estimate(baseRequest)).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("truncated output (max_tokens) counts as invalid and is retried", async () => {
    const create = vi.fn().mockResolvedValue(msg('{"is_food":', "max_tokens"));
    await expect(make(create).estimate(baseRequest)).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("does not retry upstream failures and hides their bodies", async () => {
    const create = vi.fn().mockRejectedValue(Object.assign(new Error("api-key-leak"), { status: 529 }));
    const p = make(create).estimate(baseRequest);
    await expect(p).rejects.toBeInstanceOf(UpstreamError);
    await expect(p).rejects.toThrow(/^upstream failure$/);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("a permanent upstream 4xx (e.g. 400) becomes UpstreamRejectedError", async () => {
    for (const status of [400, 401, 403, 404, 413]) {
      const create = vi.fn().mockRejectedValue(Object.assign(new Error("bad request"), { status }));
      await expect(make(create).estimate(baseRequest)).rejects.toBeInstanceOf(UpstreamRejectedError);
    }
  });

  it("408 and 429 from upstream stay transient UpstreamError", async () => {
    for (const status of [408, 429]) {
      const create = vi.fn().mockRejectedValue(Object.assign(new Error("slow down"), { status }));
      await expect(make(create).estimate(baseRequest)).rejects.toBeInstanceOf(UpstreamError);
    }
  });

  it("does not start a retry when less than 8 s of the deadline remain", async () => {
    let t = 0;
    const create = vi.fn(async () => {
      t += 18_000; // the first attempt took 18 s of the 25 s budget
      return msg("not json");
    });
    await expect(make(create, 25_000, () => t).estimate(baseRequest)).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("still retries when enough of the deadline remains", async () => {
    let t = 0;
    const create = vi.fn(async () => {
      t += 10_000;
      return create.mock.calls.length === 1 ? msg("not json") : msg(JSON.stringify(goodEstimate));
    });
    expect(await make(create, 25_000, () => t).estimate(baseRequest)).toEqual({ ...goodEstimate, quality: null });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("aborts and reports a timeout when the deadline passes", async () => {
    const create = vi.fn((_p: unknown, opts: { signal: AbortSignal }) =>
      new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    await expect(make(create, 20).estimate(baseRequest)).rejects.toBeInstanceOf(UpstreamTimeoutError);
  });

  it("recomputes totals from items when the model's sum is off", async () => {
    const off = { ...goodEstimate, total: { kcal: 900, protein_g: 20, carbs_g: 29, fat_g: 20 } };
    const create = vi.fn().mockResolvedValue(msg(JSON.stringify(off)));
    const res = await make(create).estimate(baseRequest);
    expect(res.total.kcal).toBe(380);
    expect(res.kcal_range).toEqual(goodEstimate.kcal_range);
  });
});

describe("normalizeEstimate", () => {
  it("keeps totals within rounding tolerance", () => {
    const e = { ...goodEstimate, total: { ...goodEstimate.total, kcal: 381 } };
    expect(normalizeEstimate(e).total.kcal).toBe(381);
  });

  it("keeps model totals when there are no items", () => {
    const e = { ...goodEstimate, items: [], total: { kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 }, kcal_range: { low: 0, high: 0 } };
    expect(normalizeEstimate(e).total.kcal).toBe(0);
  });

  it("widens the range to contain the total and fixes swapped bounds", () => {
    const e = { ...goodEstimate, kcal_range: { low: 500, high: 100 } };
    expect(normalizeEstimate(e).kcal_range).toEqual({ low: 100, high: 500 });
    const e2 = { ...goodEstimate, kcal_range: { low: 400, high: 450 } };
    expect(normalizeEstimate(e2).kcal_range).toEqual({ low: 380, high: 450 });
  });
});

describe("prompt building", () => {
  it("puts the image before the text and includes context", () => {
    const blocks = buildUserContent({
      ...baseRequest,
      image_base64: "QUJD",
      favorites: [{ id: "f1", name: "Ovesná kaše", description: "d", kcal: 300, protein_g: 10, carbs_g: 40, fat_g: 8 }],
      recent: [{ title: "Pizza", kcal: 800, protein_g: 30, logged_at: "2026-12-02T19:00:00+01:00" }],
    });
    expect(blocks[0].type).toBe("image");
    const text = (blocks[1] as { text: string }).text;
    expect(text).toContain("2026-12-03T08:00:00+01:00");
    expect(text).toContain("Ovesná kaše");
    expect(text).toContain("Pizza");
    expect(text).toContain("Dvě vejce");
  });

  it("correction mode carries previous estimate and correction", () => {
    const blocks = buildUserContent({ ...baseRequest, mode: "correction", previous_estimate: goodEstimate, correction: "bez rýže" });
    const text = (blocks[blocks.length - 1] as { text: string }).text;
    expect(blocks).toHaveLength(1);
    expect(text).toContain("Vejce s chlebem");
    expect(text).toContain("bez rýže");
    expect(text).toContain("No photo is attached");
  });
});

describe("output language", () => {
  const { language: _omit, ...withoutLanguage } = baseRequest;
  const parse = (body: unknown) => EstimateRequestSchema.parse(body);
  const promptText = (body: unknown) => {
    const blocks = buildUserContent(parse(body));
    return (blocks[blocks.length - 1] as { text: string }).text;
  };

  it("defaults to Czech when the request has no language (older app builds)", () => {
    expect(parse(withoutLanguage).language).toBe("cs");
    expect(promptText(withoutLanguage)).toContain("Output language: Czech");
  });

  it("honours English", () => {
    expect(parse({ ...withoutLanguage, language: "en" }).language).toBe("en");
    expect(promptText({ ...withoutLanguage, language: "en" })).toContain("Output language: English");
  });

  it("falls back to Czech for an unknown value instead of rejecting the request", () => {
    expect(parse({ ...withoutLanguage, language: "de" }).language).toBe("cs");
    expect(parse({ ...withoutLanguage, language: 42 }).language).toBe("cs");
  });

  it("keeps the system prompt independent of the language", async () => {
    const { SYSTEM_PROMPT } = await import("../src/prompt");
    expect(SYSTEM_PROMPT).not.toContain("English");
  });
});
