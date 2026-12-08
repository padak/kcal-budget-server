// POST /v1/advise (contract 3): the "what should I eat" request on the family server.
import { describe, expect, it, vi } from "vitest";
import { AnthropicEstimator, InvalidModelOutputError, UpstreamTimeoutError } from "../src/estimator";
import { handle } from "../src/index";
import { ADVICE_JSON_SCHEMA, type Advice } from "../src/schema";
import { env } from "./helpers";

vi.spyOn(console, "error").mockImplementation(() => {});
const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

const advice: Advice = {
  is_relevant: true,
  options: [{ id: 1, name: "Hovězí vývar", kcal: 150, kcal_low: 110, kcal_high: 200, protein_g: 9, carbs_g: 10, fat_g: 6, basis: "estimate", conflicts: [] }],
  picks: [{ option_id: 1, comment: "Malé a teplé." }],
  summary: "",
};

const adviseRequest = {
  images_base64: ["QUJD"],
  text: "mám hlad",
  logged_at: "2026-12-07T12:10:00+01:00",
  language: "cs",
  favorites: [],
  budget_kcal: 1800,
  eaten_kcal: 1160,
  remaining_kcal: 640,
  protein_goal_g: 150,
  remaining_protein_g: 38,
};

const postAdvise = (body: unknown, token: string | null = "secret-token") =>
  new Request("https://x.test/v1/advise", {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", "x-install-id": "K7Q2-M9XA" },
    body: JSON.stringify(body),
  });

const okAdviser = () => ({ advise: async () => advice });
const failingAdviser = (e: Error) => () => ({ advise: async () => { throw e; } });
const noEstimator = () => { throw new Error("estimate path must not run"); };

describe("POST /v1/advise", () => {
  it("returns the advice with usage", async () => {
    const res = await handle(postAdvise(adviseRequest), env, noEstimator, okAdviser);
    expect(res.status).toBe(200);
    const { usage, ...rest } = (await res.json()) as any;
    expect(rest).toEqual(advice);
    expect(usage).toMatchObject({ model: "claude-opus-5-5" });
  });

  it("needs the token", async () => {
    expect((await handle(postAdvise(adviseRequest, null), env, noEstimator, okAdviser)).status).toBe(401);
    expect((await handle(postAdvise(adviseRequest, "nope"), env, noEstimator, okAdviser)).status).toBe(401);
  });

  it("is POST only", async () => {
    const res = await handle(new Request("https://x.test/v1/advise", { headers: { authorization: "Bearer secret-token" } }), env, noEstimator, okAdviser);
    expect(res.status).toBe(405);
  });

  it("rejects an invalid request with 400", async () => {
    const res = await handle(postAdvise({ ...adviseRequest, images_base64: [], text: " " }), env, noEstimator, okAdviser);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toMatch(/^invalid_request: /);
  });

  it("maps invalid model output to 422 and a timeout to 504", async () => {
    expect((await handle(postAdvise(adviseRequest), env, noEstimator, failingAdviser(new InvalidModelOutputError("x")))).status).toBe(422);
    expect((await handle(postAdvise(adviseRequest), env, noEstimator, failingAdviser(new UpstreamTimeoutError("x")))).status).toBe(504);
  });

  it("logs one advise line with the install id and photo count, never content", async () => {
    logSpy.mockClear();
    await handle(postAdvise(adviseRequest), env, noEstimator, okAdviser);
    const line = JSON.parse(logSpy.mock.calls.at(-1)![0] as string);
    expect(line).toMatchObject({ event: "advise", install_id: "K7Q2-M9XA", image_count: 1, outcome: "ok", status: 200, option_count: 1 });
    expect(JSON.stringify(line)).not.toContain("hlad");
  });

  it("logs not_relevant for an answer without options", async () => {
    logSpy.mockClear();
    const empty = () => ({ advise: async () => ({ is_relevant: false, options: [], picks: [], summary: "" }) });
    await handle(postAdvise(adviseRequest), env, noEstimator, empty);
    expect(JSON.parse(logSpy.mock.calls.at(-1)![0] as string).outcome).toBe("not_relevant");
  });
});

describe("AnthropicEstimator.advise", () => {
  const msg = (text: string, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "text", text }] });
  const make = (create: (...a: any[]) => any) =>
    new AnthropicEstimator({ apiKey: "k", model: "claude-opus-5-5", effort: "low", client: { beta: { messages: { create } } } as any });

  it("sends the advice prompt, schema and a 6000 token cap", async () => {
    const create = vi.fn().mockResolvedValue(msg(JSON.stringify(advice)));
    const { AdviseRequestSchema } = await import("../src/schema");
    const { ADVICE_PROMPT } = await import("../src/prompt");
    expect(await make(create).advise(AdviseRequestSchema.parse(adviseRequest))).toEqual(advice);
    const [params] = create.mock.calls[0];
    expect(params.max_tokens).toBe(6000);
    expect(params.system[0].text).toBe(ADVICE_PROMPT);
    expect(params.output_config.format.schema).toBe(ADVICE_JSON_SCHEMA);
    expect(params.messages[0].content.map((b: any) => b.type)).toEqual(["image", "text"]);
  });

  it("retries invalid output once, then fails", async () => {
    const create = vi.fn().mockResolvedValue(msg("not json"));
    const { AdviseRequestSchema } = await import("../src/schema");
    await expect(make(create).advise(AdviseRequestSchema.parse(adviseRequest))).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("estimates keep the 4000 token cap", async () => {
    const create = vi.fn().mockResolvedValue(msg("not json"));
    const { baseRequest } = await import("./helpers");
    await expect(make(create).estimate(baseRequest)).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(create.mock.calls[0][0].max_tokens).toBe(4000);
  });
});

describe("advice deadline", () => {
  const msg = (text: string) => ({ stop_reason: "end_turn", content: [{ type: "text", text }] });

  it("a long menu answer that took 19 s still gets its one retry (28 s for advice, 25 s for estimates)", async () => {
    const { AdviseRequestSchema } = await import("../src/schema");
    const { baseRequest } = await import("./helpers");
    let clock = 0;
    const slowInvalid = vi.fn().mockImplementation(async () => {
      clock += 19_000;
      return msg("not json");
    });
    const make = () =>
      new AnthropicEstimator({ apiKey: "k", model: "m", effort: "low", now: () => clock, client: { beta: { messages: { create: slowInvalid } } } as any });

    await expect(make().advise(AdviseRequestSchema.parse(adviseRequest))).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(slowInvalid).toHaveBeenCalledTimes(2);

    slowInvalid.mockClear();
    clock = 0;
    await expect(make().estimate(baseRequest)).rejects.toBeInstanceOf(InvalidModelOutputError);
    expect(slowInvalid).toHaveBeenCalledTimes(1);
  });
});
