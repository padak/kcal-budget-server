import type { Estimate } from "../src/schema";

export const goodEstimate: Estimate = {
  is_food: true,
  title: "Vejce s chlebem",
  items: [
    { name: "vejce", grams: 120, kcal: 180, protein_g: 15, carbs_g: 1, fat_g: 12 },
    { name: "chleba s máslem", grams: 60, kcal: 200, protein_g: 5, carbs_g: 28, fat_g: 8 },
  ],
  total: { kcal: 380, protein_g: 20, carbs_g: 29, fat_g: 20 },
  kcal_range: { low: 330, high: 450 },
  confidence: "medium",
  matched_favorite_id: null,
  assumptions: ["10 g másla"],
  question: null,
};

export const baseRequest = {
  mode: "new" as const,
  text: "Dvě vejce",
  logged_at: "2026-12-03T08:00:00+01:00",
  favorites: [],
  recent: [],
  language: "cs" as const,
};

export const env = { PROXY_TOKEN: "secret-token", ANTHROPIC_API_KEY: "sk-test", MODEL: "claude-opus-5-5", EFFORT: "low",
  PRICE_INPUT_PER_MTOK: "4", PRICE_OUTPUT_PER_MTOK: "20", PRICE_CACHE_READ_PER_MTOK: "0.2", PRICE_CACHE_WRITE_PER_MTOK: "5",
};

export const post = (body: unknown, token: string | null = "secret-token", raw?: string) =>
  new Request("https://x.test/v1/estimate", {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: raw ?? JSON.stringify(body),
  });

/** Contract 2: the one clause added to the system prompt for photos attached to a sentence correction. */
export const CORRECTION_PHOTOS_CLAUSE =
  " Photos added with a correction are evidence for it: read nutrition label values as printed (no margin) and apply the amount stated in the correction.";

/** Contract 3 logs water, tea and black coffee at 0 kcal instead of rejecting them (same pin in Tests/AIContractTests.swift). */
export const DRINKS_RULE_V1 =
  "Water, tea and black coffee are 0 kcal; if the input contains only such drinks, return is_food false.";
export const DRINKS_RULE_V3 =
  "Water, tea and black coffee are 0 kcal and still count as food: if the input contains only such drinks, return is_food true with each drink as an item (a few kcal when milk or sugar is mentioned) and confidence high.";
