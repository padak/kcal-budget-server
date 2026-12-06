import { AnthropicEstimator, InvalidModelOutputError, UpstreamRejectedError, UpstreamTimeoutError, type Effort, type Estimator } from "./estimator";
import { readPrices, UsageMeter, usageReport } from "./cost";
import { CONTRACT_VERSION, correctionImages, EstimateRequestSchema, leftoverImages, requestImages } from "./schema";

export interface Env {
  ANTHROPIC_API_KEY?: string;
  PROXY_TOKEN?: string;
  MODEL?: string;
  EFFORT?: string;
  PRICE_INPUT_PER_MTOK?: string;
  PRICE_OUTPUT_PER_MTOK?: string;
  PRICE_CACHE_READ_PER_MTOK?: string;
  PRICE_CACHE_WRITE_PER_MTOK?: string;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const err = (status: number, message: string) => json({ error: message }, status);

/** Constant-time comparison: hash both sides so length differences leak nothing either. */
export async function tokenMatches(given: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

type EstimatorFactory = (env: Required<Env>) => Estimator;

const defaultFactory: EstimatorFactory = (env) =>
  new AnthropicEstimator({ apiKey: env.ANTHROPIC_API_KEY, model: env.MODEL, effort: env.EFFORT as Effort });

export async function handle(
  request: Request,
  env: Env,
  makeEstimator: EstimatorFactory = defaultFactory,
): Promise<Response> {
  const url = new URL(request.url);

  // Open and cheap: no model call. `contract` lets the app tell an outdated server apart.
  if (url.pathname === "/health") {
    return request.method === "GET" ? json({ ok: true, contract: CONTRACT_VERSION }) : err(405, "method_not_allowed");
  }
  if (url.pathname !== "/v1/estimate") return err(404, "not_found");
  if (request.method !== "POST") return err(405, "method_not_allowed");

  // Authenticate first: unauthenticated callers never learn which settings are missing.
  // Without PROXY_TOKEN nobody can authenticate, so only a generic 500 (name in the log).
  if (!env.PROXY_TOKEN) {
    console.error("server_misconfigured: PROXY_TOKEN");
    return err(500, "server_misconfigured");
  }
  const auth = request.headers.get("authorization") ?? "";
  const m = /^Bearer (.+)$/.exec(auth);
  if (!m || !(await tokenMatches(m[1], env.PROXY_TOKEN))) return err(401, "unauthorized");

  // No invented defaults: a missing setting is a deployment bug, say which one.
  for (const name of ["ANTHROPIC_API_KEY", "MODEL", "EFFORT"] as const) {
    if (!env[name]) return err(500, `server_misconfigured: ${name}`);
  }
  if (!EFFORTS.includes(env.EFFORT!)) return err(500, "server_misconfigured: EFFORT");
  // Prices are configuration: without them no call is made (it could not be costed).
  const priced = readPrices(env as Record<string, unknown>);
  if ("missing" in priced) {
    console.error(`server_misconfigured: ${priced.missing}`);
    return err(500, "server_misconfigured");
  }

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return err(413, "payload_too_large");
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > MAX_BODY_BYTES) return err(413, "payload_too_large");

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return err(400, "invalid_json");
  }
  const parsed = EstimateRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return err(400, `invalid_request: ${issue.path.join(".") || "body"}: ${issue.message}`);
  }

  const req = parsed.data;
  const meter = new UsageMeter();
  const started = Date.now();
  let status = 200;
  let outcome: string;
  let payload: Record<string, unknown>;
  try {
    const estimate = await makeEstimator(env as Required<Env>).estimate(req, meter);
    outcome = estimate.is_food ? "ok" : "not_food";
    payload = { ...estimate };
    // Envelope, not model output: tells the app this server read the correction photos.
    // An older server strips the unknown request field and never sends this.
    const used = correctionImages(req).length;
    if (used > 0) payload.correction_images_used = used;
  } catch (e) {
    [status, outcome] =
      e instanceof InvalidModelOutputError ? [422, "invalid_model_output"]
      : e instanceof UpstreamRejectedError ? [422, "upstream_rejected"]
      : e instanceof UpstreamTimeoutError ? [504, "upstream_timeout"]
      : [502, "upstream_error"];
    payload = { error: outcome };
  }
  const usage = usageReport(meter, priced.prices, env.MODEL!, Date.now() - started);
  // Errors carry usage only when tokens were actually billed.
  if (status === 200 || meter.totalTokens > 0) payload.usage = usage;
  // One line per request, for Workers observability. Never user content, images, tokens or keys.
  console.log(JSON.stringify({
    event: "estimate",
    mode: req.mode,
    model: usage.model,
    attempts: usage.attempts,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_tokens: usage.cache_read_tokens,
    cache_write_tokens: usage.cache_write_tokens,
    cost_usd: usage.cost_usd,
    cost_estimated: usage.cost_estimated,
    duration_ms: usage.duration_ms,
    outcome,
    status,
    image_count: requestImages(req).length,
    leftover_image_count: leftoverImages(req).length,
    correction_image_count: correctionImages(req).length,
  }));
  return json(payload, status);
}

export default {
  fetch: (request: Request, env: Env) => handle(request, env),
};
