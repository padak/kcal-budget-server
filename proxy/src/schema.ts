import { z } from "zod";
import ADVICE_SCHEMA_FILE from "../../ai-contract/advice.schema.json";
import ESTIMATE_SCHEMA_FILE from "../../ai-contract/estimate.schema.json";

/**
 * Version of the shared AI contract (ai-contract/VERSION) this code implements.
 * test/contract.test.ts fails when the file moves on without this code.
 */
export const CONTRACT_VERSION = 4;

// ---- Estimate (spec 5.2, mirrors Shared/Estimate.swift) ----

const num = z.number().finite().nonnegative();

const macros = {
  kcal: num,
  protein_g: num,
  carbs_g: num,
  fat_g: num,
};

// Core estimate: validated strictly; an invalid core fails the attempt (retry once).
export const EstimateSchema = z.object({
  is_food: z.boolean(),
  title: z.string(),
  items: z.array(z.object({ name: z.string(), grams: num.nullable(), ...macros })),
  total: z.object(macros),
  kcal_range: z.object({ low: num, high: num }),
  confidence: z.enum(["high", "medium", "low"]),
  matched_favorite_id: z.string().nullable(),
  assumptions: z.array(z.string()),
  question: z.string().nullable(),
});
type CoreEstimate = z.infer<typeof EstimateSchema>;

// ---- Quality facts (meal stars) ----
// Optional nutrition-quality facts for the whole meal. Every field is nullable:
// unknown is null, never 0, so the app's scoring can tell "none" from "not known".
// Validated separately from the core estimate: an invalid or inconsistent quality
// is replaced by null and never fails the estimate.

const qnum = num.nullish().transform((v) => v ?? null); // missing (Swift drops nil) = null

/** About 1 l of 40 % spirits; more is a model error. Mirrors MealQuality.maxAlcoholG in the app. */
export const MAX_ALCOHOL_G = 320;
/** Energy of pure alcohol. */
const ALCOHOL_KCAL_PER_G = 7;
/** Slack for model rounding when alcohol energy is compared with the meal's kcal. */
const ALCOHOL_KCAL_TOLERANCE = 5;

// Alcohol is lenient on its own: a missing, malformed or absurd value becomes null
// (unknown) without dropping the other facts. The app counts unknown as 0.
const alcohol = z
  .unknown()
  .optional()
  .transform((v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_ALCOHOL_G ? v : null));

export const QualitySchema = z.object({
  nova_group: z.number().int().min(1).max(4).nullish().transform((v) => v ?? null),
  fiber_g: qnum,
  free_sugar_g: qnum,
  sat_fat_g: qnum,
  salt_g: qnum,
  veg_fruit_legume_g: qnum,
  alcohol_g: alcohol,
});
export type Quality = z.infer<typeof QualitySchema>;

export type Estimate = CoreEstimate & { quality?: Quality | null };

/** Absolute slack for model rounding when comparing parts to totals. */
const ROUNDING_TOLERANCE_G = 0.5;
/** Veg/fruit/legume grams may exceed the item grams sum by this share (estimation noise). */
const VEG_GRAMS_TOLERANCE = 0.1;

/**
 * Validates quality against its own schema and against the (normalized) core
 * estimate. Returns null when quality is absent, invalid or inconsistent.
 */
export function sanitizeQuality(raw: unknown, core: CoreEstimate): Quality | null {
  if (raw === undefined || raw === null) return null;
  const parsed = QualitySchema.safeParse(raw);
  if (!parsed.success) return null;
  const q = { ...parsed.data };
  if (q.alcohol_g !== null && q.alcohol_g * ALCOHOL_KCAL_PER_G > core.total.kcal + ALCOHOL_KCAL_TOLERANCE) {
    q.alcohol_g = null;
  }
  if (q.free_sugar_g !== null && q.free_sugar_g > core.total.carbs_g + ROUNDING_TOLERANCE_G) return null;
  if (q.sat_fat_g !== null && q.sat_fat_g > core.total.fat_g + ROUNDING_TOLERANCE_G) return null;
  if (q.veg_fruit_legume_g !== null && core.items.length > 0 && core.items.every((i) => i.grams !== null)) {
    const grams = core.items.reduce((a, i) => a + (i.grams ?? 0), 0);
    if (q.veg_fruit_legume_g > grams * (1 + VEG_GRAMS_TOLERANCE)) return null;
  }
  return q;
}

// The app's JSONEncoder leaves out nil fields instead of writing null, so the
// previous estimate sent back in correction mode may lack question,
// matched_favorite_id or grams. Accept missing as null on input only; model
// output stays validated by the strict schema above.
export const PreviousEstimateSchema = EstimateSchema.extend({
  items: z.array(z.object({ name: z.string(), grams: num.nullish().transform((v) => v ?? null), ...macros })),
  matched_favorite_id: z.string().nullish().transform((v) => v ?? null),
  question: z.string().nullish().transform((v) => v ?? null),
  // Old apps send no quality; new ones may send a stale or broken one. Never reject for it.
  quality: z.unknown().optional(),
}).transform((e): Estimate => ({ ...e, quality: sanitizeQuality(e.quality, e) }));

// ---- Request (mirrors EstimateRequest in Shared/Estimate.swift) ----

/** Photos per request (one meal composed of up to 4 photos); keeps the body well under 8 MB. */
export const MAX_IMAGES = 4;
/** Photos of what was left uneaten, sent with a leftovers correction. */
export const MAX_LEFTOVER_IMAGES = 2;
/** Photos the user adds to a sentence correction (a nutrition label, a closer look). Contract 2. */
export const MAX_CORRECTION_IMAGES = 2;
/** Originals (both legacy fields) plus leftover or correction photos. The app keeps the body under the 8 MB limit. */
export const MAX_TOTAL_IMAGES = 6;

const Favorite = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  kcal: z.number(),
  protein_g: z.number(),
  carbs_g: z.number(),
  fat_g: z.number(),
});

const Recent = z.object({
  title: z.string(),
  kcal: z.number(),
  protein_g: z.number(),
  logged_at: z.string(),
});

export const EstimateRequestSchema = z
  .object({
    mode: z.enum(["new", "correction"]),
    // Legacy single photo (older app builds). Newer builds send images_base64.
    image_base64: z.string().min(1).optional(),
    // Several photos that together make ONE meal. Each is already resized on the phone (~1568 px).
    images_base64: z.array(z.string().min(1)).max(MAX_IMAGES).optional(),
    text: z.string().optional(),
    logged_at: z.string().min(1),
    favorites: z.array(Favorite).max(200),
    recent: z.array(Recent).max(20),
    previous_estimate: PreviousEstimateSchema.optional(),
    correction: z.string().min(1).optional(),
    // Leftovers correction: photos of what stayed uneaten. The model returns what was
    // eaten of the whole served meal; the app applies the user's share itself (the
    // proxy never receives it). Correction mode only.
    leftover_images_base64: z.array(z.string().min(1)).min(1).max(MAX_LEFTOVER_IMAGES).optional(),
    // Sentence correction with photos (contract 2): evidence for the correction such as a
    // nutrition label. Correction mode only, never together with leftover photos. A server
    // that answers it says so in the response envelope (correction_images_used).
    correction_images_base64: z.array(z.string().min(1)).min(1).max(MAX_CORRECTION_IMAGES).optional(),
    // Output language. Optional so older app builds keep working; a missing or
    // unknown value falls back to Czech instead of rejecting the request.
    language: z.enum(["cs", "en"]).catch("cs"),
  })
  .superRefine((r, ctx) => {
    const hasText = !!r.text?.trim();
    const imageCount = (r.image_base64 ? 1 : 0) + (r.images_base64?.length ?? 0);
    if (imageCount > MAX_IMAGES) {
      ctx.addIssue({ code: "custom", message: `at most ${MAX_IMAGES} images` });
    }
    if (r.mode === "new" && imageCount === 0 && !hasText) {
      ctx.addIssue({ code: "custom", message: "mode new needs image_base64 or text" });
    }
    if (r.mode === "correction" && (!r.previous_estimate || !r.correction?.trim())) {
      ctx.addIssue({ code: "custom", message: "mode correction needs previous_estimate and correction" });
    }
    if (r.leftover_images_base64) {
      if (r.mode !== "correction") {
        ctx.addIssue({ code: "custom", message: "leftover_images_base64 needs mode correction" });
      }
      if (imageCount + r.leftover_images_base64.length > MAX_TOTAL_IMAGES) {
        ctx.addIssue({ code: "custom", message: `at most ${MAX_TOTAL_IMAGES} images with leftovers` });
      }
    }
    if (r.correction_images_base64) {
      if (r.mode !== "correction") {
        ctx.addIssue({ code: "custom", message: "correction_images_base64 needs mode correction" });
      }
      if (r.leftover_images_base64) {
        ctx.addIssue({ code: "custom", message: "correction_images_base64 and leftover_images_base64 are exclusive" });
      }
      if (imageCount + r.correction_images_base64.length > MAX_TOTAL_IMAGES) {
        ctx.addIssue({ code: "custom", message: `at most ${MAX_TOTAL_IMAGES} images with correction photos` });
      }
    }
  });
export type EstimateRequest = z.infer<typeof EstimateRequestSchema>;

/** All photos of the meal as served, in order: the legacy single image first, then the list. */
export function requestImages(r: EstimateRequest): string[] {
  return [...(r.image_base64 ? [r.image_base64] : []), ...(r.images_base64 ?? [])];
}

/** Photos of what was left uneaten (leftovers correction), empty otherwise. */
export function leftoverImages(r: EstimateRequest): string[] {
  return r.leftover_images_base64 ?? [];
}

/** Photos added to a sentence correction, empty otherwise. */
export function correctionImages(r: EstimateRequest): string[] {
  return r.mode === "correction" ? (r.correction_images_base64 ?? []) : [];
}

export function isLeftoversRequest(r: EstimateRequest): boolean {
  return r.mode === "correction" && leftoverImages(r).length > 0;
}

/**
 * A leftovers result is what was eaten of the served meal, so it cannot be more than
 * the meal: at most the previous total plus rounding slack of max(30 kcal, 5 %).
 * Nothing eaten is valid (zero total) but must stay food.
 */
export function leftoversResultPlausible(result: Estimate, previous: Estimate): boolean {
  const prev = previous.total.kcal;
  return result.is_food && result.total.kcal <= prev + Math.max(30, prev * 0.05);
}

// ---- JSON schema sent to the model (structured outputs) ----
// ai-contract/estimate.schema.json. Kept constraint-free (no min/max): structured
// outputs support only a subset of JSON Schema; zod above does the strict validation.
// Structured outputs need a closed schema, so quality and all its fields are
// required-but-nullable there; the zod side above tolerates their absence.
export const ESTIMATE_JSON_SCHEMA: object = ESTIMATE_SCHEMA_FILE;

/**
 * The model's arithmetic is not reliable, so totals are derived from items
 * instead of failing validation (spec: recompute rather than fail).
 * Keeps kcal_range consistent with the total.
 */
export function normalizeEstimate(e: Estimate): Estimate {
  const out: Estimate = { ...e, total: { ...e.total }, kcal_range: { ...e.kcal_range } };
  if (e.items.length > 0) {
    const sum = (k: "kcal" | "protein_g" | "carbs_g" | "fat_g") => e.items.reduce((a, i) => a + i[k], 0);
    const round = (n: number) => Math.round(n * 10) / 10;
    const s = { kcal: sum("kcal"), protein_g: sum("protein_g"), carbs_g: sum("carbs_g"), fat_g: sum("fat_g") };
    // Tolerate rounding noise (kcal 2, macros 1); beyond that the items win.
    if (
      Math.abs(s.kcal - e.total.kcal) > 2 ||
      Math.abs(s.protein_g - e.total.protein_g) > 1 ||
      Math.abs(s.carbs_g - e.total.carbs_g) > 1 ||
      Math.abs(s.fat_g - e.total.fat_g) > 1
    ) {
      out.total = { kcal: round(s.kcal), protein_g: round(s.protein_g), carbs_g: round(s.carbs_g), fat_g: round(s.fat_g) };
    }
  }
  if (out.kcal_range.low > out.kcal_range.high) {
    out.kcal_range = { low: out.kcal_range.high, high: out.kcal_range.low };
  }
  out.kcal_range.low = Math.min(out.kcal_range.low, out.total.kcal);
  out.kcal_range.high = Math.max(out.kcal_range.high, out.total.kcal);
  return out;
}

/**
 * The model's answer text -> the accepted estimate, or null when the attempt is
 * invalid (not JSON, invalid core, or an implausible leftovers result). Totals are
 * normalized first; quality is then checked against the normalized totals and never
 * fails the estimate. `leftoversOf` is the served meal's previous estimate for a
 * leftovers correction, undefined otherwise.
 */
export function acceptModelOutput(text: string, leftoversOf?: Estimate): Estimate | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  // The core schema strips unknown keys, so quality is carried aside unvalidated.
  const parsed = EstimateSchema.safeParse(json);
  if (!parsed.success) return null;
  const estimate = normalizeEstimate(parsed.data);
  if (leftoversOf && !leftoversResultPlausible(estimate, leftoversOf)) return null;
  return { ...estimate, quality: sanitizeQuality((json as { quality?: unknown }).quality, estimate) };
}

// ---- Advice (contract 3): "what should I eat" from a menu, fridge or shelf ----
// Mirrors Shared/Advice.swift and the advice part of App/iOS/Services/AI/AIContract.swift.

/** Options per answer (a long menu); keeps the answer inside the token and time budget. */
export const MAX_ADVICE_OPTIONS = 30;
/** Recommended options per answer. */
export const MAX_ADVICE_PICKS = 3;

const wholeKcal = z.number().int();

export const AdviseRequestSchema = z
  .object({
    images_base64: z.array(z.string().min(1)).max(MAX_IMAGES).optional(),
    text: z.string().optional(),
    logged_at: z.string().min(1),
    language: z.enum(["cs", "en"]).catch("cs"),
    favorites: z.array(Favorite).max(200),
    budget_kcal: wholeKcal.nonnegative(),
    eaten_kcal: wholeKcal.nonnegative(),
    // Negative when the day is over budget.
    remaining_kcal: wholeKcal,
    // Absent (Swift drops nil) or null without a protein goal.
    protein_goal_g: wholeKcal.positive().nullish().transform((v) => v ?? null),
    remaining_protein_g: wholeKcal.nonnegative().nullish().transform((v) => v ?? null),
    week_avg_kcal: wholeKcal.nonnegative().nullish().transform((v) => v ?? null),
    week_avg_budget_kcal: wholeKcal.nonnegative().nullish().transform((v) => v ?? null),
    // Contract 4, "Strava a alergie". Plain strings, not enums: values a newer app adds must not
    // make this server answer 422. Absent or empty means the user set nothing.
    allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
    diet: z.string().min(1).max(40).nullish().transform((v) => v ?? null),
    avoid: z.string().max(300).nullish().transform((v) => v ?? null),
    meal_goals: z.array(z.string().min(1).max(40)).max(10).optional(),
  })
  .superRefine((r, ctx) => {
    if ((r.images_base64?.length ?? 0) === 0 && !r.text?.trim()) {
      ctx.addIssue({ code: "custom", message: "advice needs images_base64 or text" });
    }
    if (r.protein_goal_g !== null && r.remaining_protein_g === null) {
      ctx.addIssue({ code: "custom", message: "protein_goal_g needs remaining_protein_g" });
    }
  });
export type AdviseRequest = z.infer<typeof AdviseRequestSchema>;

const AdviceOptionSchema = z.object({
  id: z.number().int(),
  name: z.string().refine((s) => s.trim().length > 0),
  kcal: num,
  kcal_low: num,
  kcal_high: num,
  protein_g: num,
  carbs_g: num,
  fat_g: num,
  basis: z.enum(["menu_printed", "estimate"]),
  // What clashes with the user's allergies, diet or avoided foods; required so a missing list is
  // a schema violation (retry), never read as "no conflicts".
  conflicts: z.array(z.string()),
});

export const AdviceSchema = z.object({
  is_relevant: z.boolean(),
  // Longer lists are cut off in acceptAdviceOutput, not rejected: a big menu must not cost a retry.
  options: z.array(AdviceOptionSchema),
  picks: z.array(z.object({ option_id: z.number().int(), comment: z.string() })),
  summary: z.string(),
});
export type Advice = z.infer<typeof AdviceSchema>;

// ai-contract/advice.schema.json, constraint-free like the estimate schema; zod above is strict.
export const ADVICE_JSON_SCHEMA: object = ADVICE_SCHEMA_FILE;

/**
 * The model's advice text -> the accepted advice, or null when the attempt is invalid
 * (not JSON, schema violation, duplicate option ids). Options beyond 30 and picks beyond 3
 * are cut off, ranges are widened to contain the estimate, conflicts are trimmed, picks that name
 * a missing, conflicting or already picked option are dropped, comments are trimmed, and an answer that is not
 * relevant keeps nothing.
 */
export function acceptAdviceOutput(text: string): Advice | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = AdviceSchema.safeParse(json);
  if (!parsed.success) return null;
  const a = { ...parsed.data, options: parsed.data.options.slice(0, MAX_ADVICE_OPTIONS), picks: parsed.data.picks.slice(0, MAX_ADVICE_PICKS) };
  if (!a.is_relevant) return { is_relevant: false, options: [], picks: [], summary: "" };
  const ids = new Set<number>();
  for (const o of a.options) {
    if (ids.has(o.id)) return null;
    ids.add(o.id);
  }
  const options = a.options.map((o) => {
    const low = Math.min(o.kcal_low, o.kcal_high, o.kcal);
    const high = Math.max(o.kcal_low, o.kcal_high, o.kcal);
    const conflicts = o.conflicts.map((c) => c.trim()).filter((c) => c.length > 0);
    return { ...o, kcal_low: low, kcal_high: high, conflicts };
  });
  // A conflicting option is never recommended, whatever the model picked (owner's rule: listed
  // with its tag, never among the picks).
  const conflicting = new Set(options.filter((o) => o.conflicts.length > 0).map((o) => o.id));
  // The summary may praise a dish the model picked against the rule: drop it with that pick.
  const pickedConflict = a.picks.some((p) => conflicting.has(p.option_id));
  const picked = new Set<number>();
  const picks = a.picks
    .filter((p) => ids.has(p.option_id) && !conflicting.has(p.option_id) && !picked.has(p.option_id) && picked.add(p.option_id))
    .map((p) => ({ option_id: p.option_id, comment: p.comment.trim() }));
  return { is_relevant: true, options, picks, summary: pickedConflict ? "" : a.summary.trim() };
}
