// Photos attached to a sentence correction ("Oprava větou s fotkou"): a nutrition label or a
// closer look at part of the meal, sent as correction_images_base64 (contract 2).
import { describe, expect, it, vi } from "vitest";
import { AnthropicEstimator } from "../src/estimator";
import { handle } from "../src/index";
import { buildUserContent, SYSTEM_PROMPT } from "../src/prompt";
import { correctionImages, EstimateRequestSchema, isLeftoversRequest } from "../src/schema";
import { baseRequest, env, goodEstimate, post } from "./helpers";

vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});

const okFactory = () => ({ estimate: async () => goodEstimate });
const parse = (body: unknown) => EstimateRequestSchema.parse(body);
const status = async (body: unknown) => (await handle(post(body), env, okFactory)).status;

/** "je to hummus" with a photo of the hummus label, on a meal with one original photo. */
const fix = {
  ...baseRequest,
  mode: "correction" as const,
  previous_estimate: goodEstimate,
  correction: "je to hummus, dal jsem polévkovou lžíci",
  images_base64: ["o1"],
  correction_images_base64: ["c1"],
};

const texts = (blocks: ReturnType<typeof buildUserContent>) =>
  blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");

describe("correction photos: request validation (R16)", () => {
  it("accepts 1-2 correction photos in correction mode, with or without original photos", async () => {
    expect(await status(fix)).toBe(200);
    expect(await status({ ...fix, correction_images_base64: ["c1", "c2"] })).toBe(200);
    const { images_base64: _i, ...noOriginal } = fix;
    expect(await status(noOriginal)).toBe(200);
  });

  it("rejects an empty list, an empty photo and more than 2", async () => {
    expect(await status({ ...fix, correction_images_base64: [] })).toBe(400);
    expect(await status({ ...fix, correction_images_base64: [""] })).toBe(400);
    expect(await status({ ...fix, correction_images_base64: ["c1", "c2", "c3"] })).toBe(400);
  });

  it("needs mode correction and a correction sentence", async () => {
    const { previous_estimate: _p, correction: _c, ...rest } = fix;
    expect(await status({ ...rest, mode: "new" })).toBe(400);
    expect(await status({ ...fix, correction: "   " })).toBe(400);
  });

  it("is mutually exclusive with leftover photos", async () => {
    expect(await status({ ...fix, leftover_images_base64: ["l1"] })).toBe(400);
  });

  it("allows at most 6 images in total, counting both original fields", async () => {
    expect(await status({ ...fix, images_base64: ["a", "b", "c", "d"], correction_images_base64: ["c1", "c2"] })).toBe(200);
    expect(await status({ ...fix, image_base64: "x", images_base64: ["a", "b", "c"], correction_images_base64: ["c1", "c2"] })).toBe(200);
  });

  it("is not a leftovers request", () => {
    expect(isLeftoversRequest(parse(fix))).toBe(false);
    expect(correctionImages(parse(fix))).toEqual(["c1"]);
    const { correction_images_base64: _c, ...plain } = fix;
    expect(correctionImages(parse(plain))).toEqual([]);
  });
});

describe("correction photos: prompt (R12)", () => {
  it("labels the original photos and the correction photos, in order", () => {
    const blocks = buildUserContent(parse({ ...fix, images_base64: ["o1", "o2"], correction_images_base64: ["c1", "c2"] }));
    const shape = blocks.map((b) => (b.type === "image" ? (b as { source: { data: string } }).source.data : "text"));
    expect(shape).toEqual(["text", "o1", "o2", "text", "c1", "c2", "text"]);
    expect((blocks[0] as { text: string }).text).toBe("Photos 1-2: the meal as served (described by the previous estimate).");
    expect((blocks[3] as { text: string }).text).toMatch(/^Photos 3-4: added by the user with this correction/);
  });

  it("without an original photo says so once and never 'No photo is attached'", () => {
    const { images_base64: _i, ...noOriginal } = fix;
    const blocks = buildUserContent(parse(noOriginal));
    const t = texts(blocks);
    expect(t).toContain("No photo of the meal as served; the previous estimate describes it.");
    expect(t).toContain("Photo 1: added by the user with this correction");
    expect(t).not.toContain("No photo is attached");
    expect(t).not.toContain("original photo is attached");
  });

  it("keeps the sentence as the user's correction and drops the ONE-meal rule", () => {
    const t = texts(buildUserContent(parse({ ...fix, images_base64: ["o1", "o2"] })));
    expect(t).toContain("User's correction or answer:\nje to hummus, dal jsem polévkovou lžíci");
    expect(t).not.toContain("ONE meal");
    expect(t).not.toContain("Leftovers correction");
  });

  it("the system prompt treats correction photos as evidence and labels as printed", () => {
    expect(SYSTEM_PROMPT).toContain("Photos added with a correction are evidence for it");
  });
});

describe("correction photos: response envelope (decision 9, R5)", () => {
  it("confirms how many correction photos the server used", async () => {
    const res = await handle(post({ ...fix, correction_images_base64: ["c1", "c2"] }), env, okFactory);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.correction_images_used).toBe(2);
    expect(body.title).toBe(goodEstimate.title);
  });

  it("says nothing about correction photos when none were sent", async () => {
    const { correction_images_base64: _c, ...plain } = fix;
    const body = (await (await handle(post(plain), env, okFactory)).json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("correction_images_used");
  });

  it("the field is not part of the model output schema", async () => {
    const schema = JSON.stringify((await import("../src/schema")).ESTIMATE_JSON_SCHEMA);
    expect(schema).not.toContain("correction_images_used");
  });
});

describe("correction photos: result (R11)", () => {
  it("accepts a result above the previous total (no leftovers cap) and a question", async () => {
    const higher = {
      ...goodEstimate,
      items: [...goodEstimate.items, { name: "hummus", grams: 15, kcal: 900, protein_g: 1, carbs_g: 2, fat_g: 3 }],
      total: { kcal: 1280, protein_g: 21, carbs_g: 31, fat_g: 23 },
      kcal_range: { low: 1200, high: 1400 },
      question: "Kolik lžic?",
      quality: null,
    };
    const create = vi.fn(async () => ({
      stop_reason: "end_turn",
      model: "claude-opus-5-5",
      usage: { input_tokens: 10, output_tokens: 10 },
      content: [{ type: "text", text: JSON.stringify(higher) }],
    }));
    const est = new AnthropicEstimator({
      apiKey: "k", model: "m", effort: "low", client: { beta: { messages: { create } } } as never,
    });
    const r = await est.estimate(parse(fix));
    expect(create).toHaveBeenCalledTimes(1);
    expect(r.total.kcal).toBe(1280);
    expect(r.question).toBe("Kolik lžic?");
  });
});
