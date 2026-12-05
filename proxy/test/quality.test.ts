import { describe, expect, it, vi } from "vitest";
import { AnthropicEstimator } from "../src/estimator";
import { handle } from "../src/index";
import { ESTIMATE_JSON_SCHEMA, EstimateRequestSchema, sanitizeQuality, type Estimate } from "../src/schema";
import { SYSTEM_PROMPT } from "../src/prompt";
import { baseRequest, env, goodEstimate, post } from "./helpers";

vi.spyOn(console, "error").mockImplementation(() => {});

// goodEstimate: carbs 29 g, fat 20 g, item grams 120 + 60 = 180 g.
const goodQuality = {
  nova_group: 3,
  fiber_g: 2.5,
  free_sugar_g: 1,
  sat_fat_g: 8,
  salt_g: 1.2,
  veg_fruit_legume_g: 0,
  alcohol_g: 0,
};

const msg = (body: unknown) => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(body) }] });

function estimateWith(modelOutput: unknown) {
  const create = vi.fn().mockResolvedValue(msg(modelOutput));
  const est = new AnthropicEstimator({
    apiKey: "k",
    model: "claude-opus-5-5",
    effort: "low",
    client: { beta: { messages: { create } } } as any,
  });
  return { create, run: () => est.estimate(baseRequest) };
}

describe("quality from the model", () => {
  it("a valid quality passes through unchanged", async () => {
    const res = await estimateWith({ ...goodEstimate, quality: goodQuality }).run();
    expect(res.quality).toEqual(goodQuality);
  });

  it("null fields stay null, never become 0", async () => {
    const q = { ...goodQuality, fiber_g: null, nova_group: null, salt_g: null };
    const res = await estimateWith({ ...goodEstimate, quality: q }).run();
    expect(res.quality).toEqual(q);
  });

  it("quality: null from the model is kept as null", async () => {
    const res = await estimateWith({ ...goodEstimate, quality: null }).run();
    expect(res.quality).toBeNull();
  });

  it("a response omitting quality entirely succeeds with quality null", async () => {
    const res = await estimateWith(goodEstimate).run();
    expect(res.quality).toBeNull();
    expect(res.total).toEqual(goodEstimate.total);
  });

  it("an invalid nested quality is dropped while the estimate succeeds, without retry", async () => {
    for (const bad of [
      { ...goodQuality, nova_group: 5 },
      { ...goodQuality, nova_group: 2.5 },
      { ...goodQuality, fiber_g: -1 },
      { ...goodQuality, salt_g: "lots" },
      "not an object",
    ]) {
      const { create, run } = estimateWith({ ...goodEstimate, quality: bad });
      const res = await run();
      expect(res.quality).toBeNull();
      expect(res.title).toBe(goodEstimate.title);
      expect(create).toHaveBeenCalledTimes(1);
    }
  });

  it("an invalid core estimate is still retried as before", async () => {
    const { create, run } = estimateWith({ ...goodEstimate, confidence: "sure", quality: goodQuality });
    await expect(run()).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("checks consistency against totals recomputed from items", async () => {
    // Model claims 100 g carbs total, items sum to 29 g: the recomputed 29 g wins,
    // so 40 g free sugar is inconsistent.
    const off = { ...goodEstimate, total: { ...goodEstimate.total, carbs_g: 100 }, quality: { ...goodQuality, free_sugar_g: 40 } };
    const res = await estimateWith(off).run();
    expect(res.total.carbs_g).toBe(29);
    expect(res.quality).toBeNull();
  });
});

describe("sanitizeQuality consistency rules", () => {
  const core = goodEstimate;

  it("free sugar must not exceed total carbs", () => {
    expect(sanitizeQuality({ ...goodQuality, free_sugar_g: 29 }, core)).not.toBeNull();
    expect(sanitizeQuality({ ...goodQuality, free_sugar_g: 31 }, core)).toBeNull();
  });

  it("saturated fat must not exceed total fat", () => {
    expect(sanitizeQuality({ ...goodQuality, sat_fat_g: 20 }, core)).not.toBeNull();
    expect(sanitizeQuality({ ...goodQuality, sat_fat_g: 22 }, core)).toBeNull();
  });

  it("veg/fruit/legume grams must not exceed item grams + 10 %", () => {
    expect(sanitizeQuality({ ...goodQuality, veg_fruit_legume_g: 198 }, core)).not.toBeNull();
    expect(sanitizeQuality({ ...goodQuality, veg_fruit_legume_g: 199 }, core)).toBeNull();
  });

  it("skips the grams check when any item's grams are unknown", () => {
    const noGrams: Estimate = { ...core, items: core.items.map((i, n) => (n === 0 ? { ...i, grams: null } : i)) };
    expect(sanitizeQuality({ ...goodQuality, veg_fruit_legume_g: 500 }, noGrams)).not.toBeNull();
  });

  it("all values must be >= 0", () => {
    // alcohol_g has its own rule (an invalid value drops only alcohol), tested below.
    for (const k of Object.keys(goodQuality).filter((k) => k !== "alcohol_g")) {
      expect(sanitizeQuality({ ...goodQuality, [k]: -0.1 }, core)).toBeNull();
    }
  });

  it("null fields skip their checks", () => {
    const allNull = { nova_group: null, fiber_g: null, free_sugar_g: null, sat_fat_g: null, salt_g: null, veg_fruit_legume_g: null, alcohol_g: null };
    expect(sanitizeQuality(allNull, core)).toEqual(allNull);
  });

  it("missing fields are read as null (Swift JSONEncoder drops nil)", () => {
    expect(sanitizeQuality({ fiber_g: 3 }, core)).toEqual({
      nova_group: null,
      fiber_g: 3,
      free_sugar_g: null,
      sat_fat_g: null,
      salt_g: null,
      veg_fruit_legume_g: null,
      alcohol_g: null,
    });
  });

  it("undefined and null quality give null", () => {
    expect(sanitizeQuality(undefined, core)).toBeNull();
    expect(sanitizeQuality(null, core)).toBeNull();
  });
});

describe("alcohol_g", () => {
  // A 0.5 l beer: about 20 g alcohol = 140 kcal of its 215 kcal.
  const beer: Estimate = {
    ...goodEstimate,
    title: "Pivo",
    items: [{ name: "pivo 12°", grams: 500, kcal: 215, protein_g: 2.5, carbs_g: 18, fat_g: 0 }],
    total: { kcal: 215, protein_g: 2.5, carbs_g: 18, fat_g: 0 },
    kcal_range: { low: 190, high: 240 },
  };
  const beerQuality = { ...goodQuality, free_sugar_g: 0, sat_fat_g: 0, alcohol_g: 19.7 };

  it("a plausible amount passes through", async () => {
    expect(sanitizeQuality(beerQuality, beer)).toEqual(beerQuality);
    const res = await estimateWith({ ...beer, quality: beerQuality }).run();
    expect(res.quality?.alcohol_g).toBe(19.7);
  });

  it("missing alcohol (older prompt or model omission) is null, the rest is kept", () => {
    const { alcohol_g: _, ...withoutAlcohol } = beerQuality;
    expect(sanitizeQuality(withoutAlcohol, beer)).toEqual({ ...beerQuality, alcohol_g: null });
  });

  it("an invalid amount drops only alcohol, never the other facts or the estimate", async () => {
    for (const bad of [-1, 5000, 321, "lots", Number.NaN, true]) {
      const q = sanitizeQuality({ ...beerQuality, alcohol_g: bad }, beer);
      expect(q).toEqual({ ...beerQuality, alcohol_g: null });
    }
    const { create, run } = estimateWith({ ...beer, quality: { ...beerQuality, alcohol_g: 9999 } });
    const res = await run();
    expect(res.quality).toEqual({ ...beerQuality, alcohol_g: null });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("alcohol energy (7 kcal/g) must fit in the meal's kcal", () => {
    // 215 kcal / 7 = 30.7 g; small rounding slack is allowed.
    expect(sanitizeQuality({ ...beerQuality, alcohol_g: 30.7 }, beer)?.alcohol_g).toBe(30.7);
    expect(sanitizeQuality({ ...beerQuality, alcohol_g: 35 }, beer)?.alcohol_g).toBeNull();
  });

  it("the upper cap is 320 g", () => {
    const huge: Estimate = { ...beer, total: { ...beer.total, kcal: 5000 } };
    expect(sanitizeQuality({ ...beerQuality, alcohol_g: 320 }, huge)?.alcohol_g).toBe(320);
    expect(sanitizeQuality({ ...beerQuality, alcohol_g: 320.5 }, huge)?.alcohol_g).toBeNull();
  });

  it("the prompt asks for alcohol grams of drinks and 0 otherwise", () => {
    expect(SYSTEM_PROMPT).toMatch(/"alcohol_g"/);
    expect(SYSTEM_PROMPT).toMatch(/0\.789/);
    expect(SYSTEM_PROMPT).toMatch(/alcohol_g[^\n]*0 for/);
  });
});

describe("correction mode previous_estimate", () => {
  const okFactory = () => ({ estimate: async () => ({ ...goodEstimate, quality: null }) });
  const correction = (prev: unknown) => ({ ...baseRequest, mode: "correction", previous_estimate: prev, correction: "půlka" });

  it("accepts a previous estimate without quality (old app)", async () => {
    expect((await handle(post(correction(goodEstimate)), env, okFactory)).status).toBe(200);
    const parsed = EstimateRequestSchema.parse(correction(goodEstimate));
    expect(parsed.previous_estimate?.quality).toBeNull();
  });

  it("accepts a previous estimate with a valid quality and keeps it", async () => {
    const prev = { ...goodEstimate, quality: goodQuality };
    expect((await handle(post(correction(prev)), env, okFactory)).status).toBe(200);
    expect(EstimateRequestSchema.parse(correction(prev)).previous_estimate?.quality).toEqual(goodQuality);
  });

  it("drops an invalid or inconsistent previous quality instead of rejecting the request", async () => {
    for (const q of [{ ...goodQuality, nova_group: 9 }, { ...goodQuality, sat_fat_g: 99 }, "x"]) {
      const body = correction({ ...goodEstimate, quality: q });
      expect((await handle(post(body), env, okFactory)).status).toBe(200);
      expect(EstimateRequestSchema.parse(body).previous_estimate?.quality).toBeNull();
    }
  });
});

describe("model-facing schema and prompt", () => {
  it("quality is required but nullable, with every field nullable (closed schema)", () => {
    const s = ESTIMATE_JSON_SCHEMA as any;
    expect(s.required).toContain("quality");
    const variants = s.properties.quality.anyOf;
    expect(variants).toContainEqual({ type: "null" });
    const obj = variants.find((v: any) => v.type === "object");
    expect(obj.additionalProperties).toBe(false);
    const fields = ["nova_group", "fiber_g", "free_sugar_g", "sat_fat_g", "salt_g", "veg_fruit_legume_g", "alcohol_g"];
    expect([...obj.required].sort()).toEqual([...fields].sort());
    for (const f of fields) expect(obj.properties[f].anyOf).toContainEqual({ type: "null" });
  });

  it("the system prompt explains quality, free sugar, NOVA and null-not-zero", () => {
    expect(SYSTEM_PROMPT).toContain("quality");
    expect(SYSTEM_PROMPT).toMatch(/free_sugar_g/);
    expect(SYSTEM_PROMPT).toMatch(/NOVA/);
    expect(SYSTEM_PROMPT).toMatch(/never.*0/i);
  });
});
