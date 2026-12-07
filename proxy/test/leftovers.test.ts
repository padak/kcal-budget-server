import { describe, expect, it, vi } from "vitest";
import { AnthropicEstimator, InvalidModelOutputError } from "../src/estimator";
import { handle } from "../src/index";
import { buildUserContent } from "../src/prompt";
import { EstimateRequestSchema, isLeftoversRequest, leftoverImages, leftoversResultPlausible } from "../src/schema";
import { baseRequest, CORRECTION_PHOTOS_CLAUSE, DRINKS_RULE_V1, DRINKS_RULE_V3, env, goodEstimate, post } from "./helpers";

vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});

const okFactory = () => ({ estimate: async () => goodEstimate });
const parse = (body: unknown) => EstimateRequestSchema.parse(body);
const status = async (body: unknown) => (await handle(post(body), env, okFactory)).status;

/** A leftovers correction: the served meal (goodEstimate, 380 kcal) plus a photo of what was left. */
const leftovers = {
  ...baseRequest,
  mode: "correction" as const,
  previous_estimate: goodEstimate,
  correction: "Na fotce jsou zbytky, které se nesnědly.",
  images_base64: ["o1", "o2"],
  leftover_images_base64: ["l1"],
};

const text = (blocks: ReturnType<typeof buildUserContent>) =>
  blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");

describe("leftover photos: request validation", () => {
  it("accepts 1-2 leftover photos in correction mode", async () => {
    expect(await status(leftovers)).toBe(200);
    expect(await status({ ...leftovers, leftover_images_base64: ["l1", "l2"] })).toBe(200);
  });

  it("rejects more than 2 leftover photos and an empty list", async () => {
    expect(await status({ ...leftovers, leftover_images_base64: ["l1", "l2", "l3"] })).toBe(400);
    expect(await status({ ...leftovers, leftover_images_base64: [] })).toBe(400);
    expect(await status({ ...leftovers, leftover_images_base64: [""] })).toBe(400);
  });

  it("rejects leftover photos in mode new", async () => {
    const { previous_estimate: _p, correction: _c, ...rest } = leftovers;
    expect(await status({ ...rest, mode: "new" })).toBe(400);
  });

  it("rejects a leftovers request without previous_estimate", async () => {
    const { previous_estimate: _p, ...rest } = leftovers;
    expect(await status(rest)).toBe(400);
  });

  it("allows at most 6 images in total, counting both legacy original fields", async () => {
    expect(await status({ ...leftovers, images_base64: ["a", "b", "c", "d"], leftover_images_base64: ["l1", "l2"] })).toBe(200);
    expect(await status({ ...leftovers, image_base64: "x", images_base64: ["a", "b", "c", "d"], leftover_images_base64: ["l1"] })).toBe(400);
    expect(await status({ ...leftovers, image_base64: "x", images_base64: ["a", "b", "c"], leftover_images_base64: ["l1", "l2"] })).toBe(200);
  });

  it("never receives the share: an unknown share field is stripped", () => {
    expect(parse({ ...leftovers, share: 0.5 })).not.toHaveProperty("share");
  });

  it("helpers tell leftover photos apart from the originals", () => {
    expect(isLeftoversRequest(parse(leftovers))).toBe(true);
    expect(leftoverImages(parse(leftovers))).toEqual(["l1"]);
    const { leftover_images_base64: _l, ...plain } = leftovers;
    expect(isLeftoversRequest(parse(plain))).toBe(false);
    expect(leftoverImages(parse(plain))).toEqual([]);
  });
});

describe("leftover photos: prompt", () => {
  it("labels the served photos and the leftover photos, in order", () => {
    const blocks = buildUserContent(parse({ ...leftovers, leftover_images_base64: ["l1", "l2"] }));
    const shape = blocks.map((b) => (b.type === "image" ? (b as { source: { data: string } }).source.data : "text"));
    expect(shape).toEqual(["text", "o1", "o2", "text", "l1", "l2", "text"]);
    expect((blocks[0] as { text: string }).text).toContain("Photos 1-2: the meal as served (described by the previous estimate).");
    expect((blocks[3] as { text: string }).text).toContain("Photos 3-4: what was LEFT UNEATEN after the meal.");
  });

  it("explains the subtraction and drops the ONE-meal sentence", () => {
    const t = text(buildUserContent(parse(leftovers)));
    expect(t).not.toContain("ONE meal");
    expect(t).toContain("served minus the visible leftovers");
    expect(t).toContain("is_food true");
    expect(t).toContain("empty plate");
    expect(t).toContain("previous_estimate");
  });

  it("a text-only meal (no original photo) labels the leftover photos from 1", () => {
    const { images_base64: _i, ...noOriginals } = leftovers;
    const blocks = buildUserContent(parse(noOriginals));
    const shape = blocks.map((b) => b.type);
    expect(shape).toEqual(["text", "text", "image", "text"]);
    expect(text(blocks)).toContain("Photo 1: what was LEFT UNEATEN after the meal.");
    expect(text(blocks)).toContain("No photo of the meal as served");
  });

  it("an ordinary correction is unchanged (no labels)", () => {
    const { leftover_images_base64: _l, ...plain } = leftovers;
    const blocks = buildUserContent(parse(plain));
    expect(blocks.map((b) => b.type)).toEqual(["image", "image", "text"]);
    expect(text(blocks)).not.toContain("LEFT UNEATEN");
  });
});

describe("leftover photos: sanity check", () => {
  const prev = { ...goodEstimate }; // 380 kcal
  const withKcal = (kcal: number) => ({
    ...goodEstimate,
    items: [{ name: "vejce", grams: 100, kcal, protein_g: 0, carbs_g: 0, fat_g: 0 }],
    total: { kcal, protein_g: 0, carbs_g: 0, fat_g: 0 },
    kcal_range: { low: kcal, high: kcal },
  });

  it("allows up to the previous total plus max(30, 5 %)", () => {
    expect(leftoversResultPlausible(withKcal(410), prev)).toBe(true);
    expect(leftoversResultPlausible(withKcal(411), prev)).toBe(false);
    const big = { ...prev, total: { ...prev.total, kcal: 2000 } };
    expect(leftoversResultPlausible(withKcal(2100), big)).toBe(true);
    expect(leftoversResultPlausible(withKcal(2101), big)).toBe(false);
  });

  it("nothing eaten (zero total) is plausible; not food is not", () => {
    expect(leftoversResultPlausible(withKcal(0), prev)).toBe(true);
    expect(leftoversResultPlausible({ ...withKcal(0), is_food: false }, prev)).toBe(false);
  });

  const msg = (e: unknown) => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(e) }] });
  const make = (create: (...a: any[]) => any) =>
    new AnthropicEstimator({ apiKey: "k", model: "m", effort: "low", client: { beta: { messages: { create } } } as any });

  it("a result over the previous total is retried inside the attempt loop", async () => {
    const create = vi.fn().mockResolvedValueOnce(msg(withKcal(900))).mockResolvedValueOnce(msg(withKcal(200)));
    const out = await make(create).estimate(parse(leftovers));
    expect(out.total.kcal).toBe(200);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("gives up after two implausible results", async () => {
    const create = vi.fn().mockResolvedValue(msg(withKcal(900)));
    await expect(make(create).estimate(parse(leftovers))).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("checks the normalized total (items win over a wrong model total)", async () => {
    const lying = { ...withKcal(900), total: { kcal: 100, protein_g: 0, carbs_g: 0, fat_g: 0 } };
    const create = vi.fn().mockResolvedValueOnce(msg(lying)).mockResolvedValueOnce(msg(withKcal(0)));
    const out = await make(create).estimate(parse(leftovers));
    expect(out.total.kcal).toBe(0);
    expect(out.is_food).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("an ordinary correction may go above the previous total", async () => {
    const { leftover_images_base64: _l, ...plain } = leftovers;
    const create = vi.fn().mockResolvedValue(msg(withKcal(900)));
    expect((await make(create).estimate(parse(plain))).total.kcal).toBe(900);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("leftover photos: cached system prompt", () => {
  const clause = " (unless the request labels some photos as leftovers)";

  it("the one-meal rule names the leftovers exception", async () => {
    const { SYSTEM_PROMPT } = await import("../src/prompt");
    expect(SYSTEM_PROMPT).toContain(`Several photos are parts of one meal eaten together${clause}:`);
  });

  it("is otherwise byte-identical to the prompt before leftovers", async () => {
    const { SYSTEM_PROMPT } = await import("../src/prompt");
    const { createHash } = await import("node:crypto");
    const before = SYSTEM_PROMPT.replace(clause, "").replace(CORRECTION_PHOTOS_CLAUSE, "").replace(DRINKS_RULE_V3, DRINKS_RULE_V1);
    expect(before.length).toBe(6220);
    expect(createHash("sha256").update(before).digest("hex")).toBe("e7236ed8d1b0bae5c3131bd1afa64963f52c69a91c08a2abe650ea5d05e209d2");
  });
});
