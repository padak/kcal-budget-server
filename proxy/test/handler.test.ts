import { describe, expect, it, vi } from "vitest";
import { InvalidModelOutputError, UpstreamError, UpstreamRejectedError, UpstreamTimeoutError } from "../src/estimator";
import { handle, tokenMatches } from "../src/index";
import { CONTRACT_VERSION } from "../src/schema";
import { baseRequest, env, goodEstimate, post } from "./helpers";

const okFactory = () => ({ estimate: async () => goodEstimate });
const failing = (e: Error) => () => ({ estimate: async () => { throw e; } });

describe("routing and auth", () => {
  it("GET /health is open and reports the ai-contract version", async () => {
    const res = await handle(new Request("https://x.test/health"), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, contract: CONTRACT_VERSION });
    expect(typeof CONTRACT_VERSION).toBe("number");
  });

  it("rejects missing and wrong tokens with 401", async () => {
    expect((await handle(post(baseRequest, null), env, okFactory)).status).toBe(401);
    expect((await handle(post(baseRequest, "nope"), env, okFactory)).status).toBe(401);
    expect((await handle(post(baseRequest, "secret-token-longer"), env, okFactory)).status).toBe(401);
  });

  it("tokenMatches is exact", async () => {
    expect(await tokenMatches("a", "a")).toBe(true);
    expect(await tokenMatches("a", "b")).toBe(false);
    expect(await tokenMatches("", "a")).toBe(false);
  });

  it("names the missing config in a 500 to an authenticated caller", async () => {
    for (const name of ["ANTHROPIC_API_KEY", "MODEL", "EFFORT"] as const) {
      const res = await handle(post(baseRequest), { ...env, [name]: undefined }, okFactory);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: `server_misconfigured: ${name}` });
    }
  });

  it("never reveals config names to unauthenticated callers", async () => {
    for (const name of ["ANTHROPIC_API_KEY", "MODEL", "EFFORT"] as const) {
      const res = await handle(post(baseRequest, "nope"), { ...env, [name]: undefined }, okFactory);
      expect(res.status).toBe(401);
      expect(JSON.stringify(await res.json())).not.toContain(name);
    }
    const bad = await handle(post(baseRequest, "nope"), { ...env, EFFORT: "turbo" }, okFactory);
    expect(bad.status).toBe(401);
    // Without PROXY_TOKEN nobody can authenticate: a generic 500, no setting names.
    const noToken = await handle(post(baseRequest), { ...env, PROXY_TOKEN: undefined }, okFactory);
    expect(noToken.status).toBe(500);
    expect(await noToken.json()).toEqual({ error: "server_misconfigured" });
  });

  it("rejects an unknown EFFORT value", async () => {
    const res = await handle(post(baseRequest), { ...env, EFFORT: "turbo" }, okFactory);
    expect(res.status).toBe(500);
  });
});

describe("request validation", () => {
  it("returns the estimate for a valid request", async () => {
    const res = await handle(post(baseRequest), env, okFactory);
    expect(res.status).toBe(200);
    const { usage, ...rest } = (await res.json()) as any;
    expect(rest).toEqual(goodEstimate);
    expect(usage).toMatchObject({ model: "claude-opus-5-5", attempts: 0, cost_usd: 0 });
  });

  it("400 on invalid JSON and bad shapes", async () => {
    expect((await handle(post(null, "secret-token", "{nope"), env, okFactory)).status).toBe(400);
    expect((await handle(post({ ...baseRequest, mode: "x" }), env, okFactory)).status).toBe(400);
    expect((await handle(post({ ...baseRequest, favorites: undefined }), env, okFactory)).status).toBe(400);
  });

  it("mode new needs image or text", async () => {
    const res = await handle(post({ ...baseRequest, text: "  " }), env, okFactory);
    expect(res.status).toBe(400);
  });

  it("accepts a previous_estimate whose null fields are omitted (Swift JSONEncoder drops nil)", async () => {
    // Regression: the iOS app encodes Optional nil by leaving the key out, so
    // question / matched_favorite_id / grams arrive missing, not null.
    const { question, matched_favorite_id, ...rest } = goodEstimate;
    const prev = { ...rest, items: goodEstimate.items.map(({ grams, ...i }) => i) };
    const body = { ...baseRequest, mode: "correction", previous_estimate: prev, correction: "bylo toho půlka" };
    expect((await handle(post(body), env, okFactory)).status).toBe(200);
  });

  it("mode correction needs previous_estimate and correction", async () => {
    const base = { ...baseRequest, mode: "correction" };
    expect((await handle(post(base), env, okFactory)).status).toBe(400);
    expect((await handle(post({ ...base, previous_estimate: goodEstimate }), env, okFactory)).status).toBe(400);
    expect((await handle(post({ ...base, previous_estimate: goodEstimate, correction: "půlka" }), env, okFactory)).status).toBe(200);
  });

  it("413 above 8 MB, by header and by actual size", async () => {
    const big = "a".repeat(8 * 1024 * 1024 + 1);
    expect((await handle(post({ ...baseRequest, text: big }), env, okFactory)).status).toBe(413);
    const lying = new Request("https://x.test/v1/estimate", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-length": String(9 * 1024 * 1024) },
      body: "{}",
    });
    expect((await handle(lying, env, okFactory)).status).toBe(413);
  });
});

describe("error mapping", () => {
  it("maps estimator errors to 422 / 504 / 502 without leaking details", async () => {
    const r422 = await handle(post(baseRequest), env, failing(new InvalidModelOutputError("x")));
    // No tokens were billed: no usage on the error.
    expect([r422.status, await r422.json()]).toEqual([422, { error: "invalid_model_output" }]);
    expect((await handle(post(baseRequest), env, failing(new UpstreamTimeoutError("t")))).status).toBe(504);
    const r502 = await handle(post(baseRequest), env, failing(new UpstreamError("api-key-secret body")));
    expect(r502.status).toBe(502);
    expect(JSON.stringify(await r502.json())).not.toContain("secret");
    expect((await handle(post(baseRequest), env, failing(new Error("boom")))).status).toBe(502);
  });

  it("maps a permanent upstream rejection to 422, not 502", async () => {
    const res = await handle(post(baseRequest), env, failing(new UpstreamRejectedError("400")));
    expect([res.status, await res.json()]).toEqual([422, { error: "upstream_rejected" }]);
  });
});

describe("install id logging", () => {
  const loggedLine = (spy: { mock: { calls: unknown[][] } }) => {
    const line = spy.mock.calls.map((c) => String(c[0])).find((l: string) => l.includes('"event":"estimate"'));
    return JSON.parse(line!);
  };
  const withId = (id: string | null) => {
    const req = post(baseRequest);
    if (id !== null) req.headers.set("x-install-id", id);
    return req;
  };
  const run = async (id: string | null) => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    spy.mockClear();
    const res = await handle(withId(id), env, okFactory);
    const logged = loggedLine(spy);
    return { res, logged };
  };

  it("logs a valid install id and does not echo it", async () => {
    const { res, logged } = await run("K7Q2-M9XA");
    expect(res.status).toBe(200);
    expect(logged.install_id).toBe("K7Q2-M9XA");
    expect(JSON.stringify(await res.json())).not.toContain("K7Q2");
  });

  it("logs null when the header is missing", async () => {
    const { res, logged } = await run(null);
    expect(res.status).toBe(200);
    expect(logged.install_id).toBeNull();
  });

  it("logs null for garbage or oversized values and still succeeds", async () => {
    for (const bad of ["hello", "k7q2-m9xa", "K7Q2M9XA", "K7Q0-M9XA", "K7QO-M9XA", "K7Q1-M9XI", "K7Q2-M9XA-EXTRA", "K7Q2-M9XA\u00e9", "A".repeat(5000)]) {
      const { res, logged } = await run(bad);
      expect(res.status, bad).toBe(200);
      expect(logged.install_id, bad).toBeNull();
    }
  });

  it("is not logged on /health", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    spy.mockClear();
    await handle(new Request("https://x.test/health", { headers: { "x-install-id": "K7Q2-M9XA" } }), {});
    expect(spy).not.toHaveBeenCalled();
  });
});

vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});
