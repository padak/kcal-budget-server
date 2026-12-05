import { isLeftoversRequest, leftoverImages, requestImages, type EstimateRequest } from "./schema";

// The prompt and every per-request text live in ai-contract/, shared with the iOS app
// (direct provider mode). system-prompt.txt is a Text module (wrangler's default rule
// for *.txt; vitest.config.ts mirrors it); texts.json is a JSON import.
import systemPromptFile from "../../ai-contract/system-prompt.txt";
import TEXTS from "../../ai-contract/texts.json";

// Long, stable instructions: sent as the cached system prompt. The file ends with a newline; the prompt does not.
export const SYSTEM_PROMPT = systemPromptFile.replace(/\n$/, "");

type TextKey = Exclude<keyof typeof TEXTS, "comment" | "language_names">;

/** A texts.json template with its {name} placeholders filled in one pass (values are never re-scanned). */
export function fill(key: TextKey, vars: Record<string, string | number> = {}): string {
  return TEXTS[key].replace(/\{(\w+)\}/g, (_, name: string) => {
    if (!(name in vars)) throw new Error(`texts.json ${key}: no value for {${name}}`);
    return String(vars[name]);
  });
}

type Block =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: "image/jpeg"; data: string } };

const range = (from: number, count: number) =>
  count === 1 ? fill("photo_one", { from }) : fill("photo_range", { from, to: from + count - 1 });

/** User message content: images first (if any), then the text block with all context. */
export function buildUserContent(req: EstimateRequest): Block[] {
  const images = requestImages(req);
  const leftovers = isLeftoversRequest(req) ? leftoverImages(req) : [];
  const parts: string[] = [];
  parts.push(fill("mode", { mode: req.mode }));
  // Per request, not in the system prompt, so the cached prompt stays identical.
  parts.push(fill("output_language", { language: TEXTS.language_names[req.language === "en" ? "en" : "cs"] }));
  parts.push(fill("logged_at", { logged_at: req.logged_at }));
  parts.push(fill("favorites", { json: JSON.stringify(req.favorites) }));
  parts.push(fill("recent", { json: JSON.stringify(req.recent) }));
  if (leftovers.length > 0) {
    parts.push(fill("previous_estimate", { json: JSON.stringify(req.previous_estimate) }));
    parts.push(fill("leftovers_instruction"));
    parts.push(fill("leftovers_note", { correction: `${req.correction}` }));
  } else if (req.mode === "correction") {
    parts.push(fill("previous_estimate", { json: JSON.stringify(req.previous_estimate) }));
    parts.push(fill("correction", { correction: `${req.correction}` }));
    parts.push(
      images.length > 1
        ? fill("correction_photos_many", { count: images.length })
        : images.length === 1
          ? fill("correction_photo_one")
          : fill("correction_photo_none"),
    );
  }
  if (images.length > 1 && leftovers.length === 0) {
    // Per request, not in the system prompt, so the cached prompt stays identical.
    parts.push(fill("multi_photo", { count: images.length }));
  }
  if (req.text?.trim()) parts.push(fill("description", { text: req.text.trim() }));
  if (req.mode === "new" && images.length === 0) parts.push(fill("no_photo_new"));
  parts.push(fill("final"));

  const blocks: Block[] = [];
  const image = (data: string): Block => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
  if (leftovers.length > 0) {
    // Labelled groups, so the model knows which photos show the served meal and which the leftovers.
    blocks.push({
      type: "text",
      text: images.length > 0
        ? fill("served_label", { photos: range(1, images.length) })
        : fill("served_none"),
    });
    images.forEach((d) => blocks.push(image(d)));
    blocks.push({ type: "text", text: fill("leftovers_label", { photos: range(images.length + 1, leftovers.length) }) });
    leftovers.forEach((d) => blocks.push(image(d)));
  } else {
    images.forEach((d) => blocks.push(image(d)));
  }
  blocks.push({ type: "text", text: parts.join("\n\n") });
  return blocks;
}
