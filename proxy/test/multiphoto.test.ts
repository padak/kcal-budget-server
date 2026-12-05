import { describe, expect, it } from "vitest";
import { handle } from "../src/index";
import { buildUserContent } from "../src/prompt";
import { EstimateRequestSchema, requestImages } from "../src/schema";
import { baseRequest, env, goodEstimate, post } from "./helpers";

const okFactory = () => ({ estimate: async () => goodEstimate });
const parse = (body: unknown) => EstimateRequestSchema.parse(body);

describe("several photos for one meal (images_base64)", () => {
  it("accepts up to 4 images and rejects more", async () => {
    const four = { ...baseRequest, images_base64: ["a", "b", "c", "d"] };
    expect((await handle(post(four), env, okFactory)).status).toBe(200);
    const five = { ...baseRequest, images_base64: ["a", "b", "c", "d", "e"] };
    expect((await handle(post(five), env, okFactory)).status).toBe(400);
  });

  it("counts the legacy image_base64 toward the limit of 4", async () => {
    const mixed = { ...baseRequest, image_base64: "x", images_base64: ["a", "b", "c", "d"] };
    expect((await handle(post(mixed), env, okFactory)).status).toBe(400);
  });

  it("rejects empty image strings", async () => {
    expect((await handle(post({ ...baseRequest, images_base64: [""] }), env, okFactory)).status).toBe(400);
  });

  it("photos alone are enough for mode new", async () => {
    const { text: _t, ...noText } = baseRequest;
    expect((await handle(post({ ...noText, images_base64: ["a"] }), env, okFactory)).status).toBe(200);
  });

  it("requestImages merges the legacy image first, then the list", () => {
    expect(requestImages(parse({ ...baseRequest, image_base64: "x", images_base64: ["a"] }))).toEqual(["x", "a"]);
    expect(requestImages(parse(baseRequest))).toEqual([]);
  });

  it("puts every image before the text, in order, and says they are parts of one meal", () => {
    const blocks = buildUserContent(parse({ ...baseRequest, images_base64: ["a", "b", "c"] }));
    expect(blocks.map((b) => b.type)).toEqual(["image", "image", "image", "text"]);
    expect(blocks.slice(0, 3).map((b) => (b as { source: { data: string } }).source.data)).toEqual(["a", "b", "c"]);
    const text = (blocks[3] as { text: string }).text;
    expect(text).toContain("3 photos");
    expect(text).toContain("ONE meal");
  });

  it("a single photo keeps the old one-image prompt", () => {
    const blocks = buildUserContent(parse({ ...baseRequest, image_base64: "x" }));
    expect(blocks.map((b) => b.type)).toEqual(["image", "text"]);
    expect((blocks[1] as { text: string }).text).not.toContain("ONE meal");
  });

  it("correction mode with several photos says they are attached", () => {
    const blocks = buildUserContent(
      parse({ ...baseRequest, mode: "correction", previous_estimate: goodEstimate, correction: "půlka", images_base64: ["a", "b"] }),
    );
    expect(blocks.filter((b) => b.type === "image")).toHaveLength(2);
    expect((blocks.at(-1) as { text: string }).text).toContain("The original 2 photos are attached.");
  });
});
