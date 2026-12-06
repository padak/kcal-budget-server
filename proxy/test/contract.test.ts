// The shared AI contract (ai-contract/): the proxy must use it unchanged, and the
// same vectors run in XCTest (Tests/AIContractTests.swift) against the Swift port.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildUserContent, SYSTEM_PROMPT } from "../src/prompt";
import {
  acceptModelOutput,
  CONTRACT_VERSION,
  ESTIMATE_JSON_SCHEMA,
  EstimateRequestSchema,
  PreviousEstimateSchema,
  type Estimate,
} from "../src/schema";
import { CORRECTION_PHOTOS_CLAUSE } from "./helpers";

const contract = new URL("../../ai-contract/", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, contract));
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const vectors = (file: string) => JSON.parse(read(`vectors/${file}`).toString("utf8")).cases as Record<string, unknown>[];

/**
 * Pinned digests of the contract files. A change to any of them fails this test
 * and the same pin in Tests/AIContractTests.swift: review both implementations,
 * bump ai-contract/VERSION when the semantics change, then update both pins.
 */
const PINNED: Record<string, string> = {
  VERSION: "53c234e5e8472b6ac51c1ae1cab3fe06fad053beb8ebfd8977b010655bfdd3c3",
  "system-prompt.txt": "8a86ed0fc062c46cebea177d4014583684cbfcf880f372ca396f13e58c043b1c",
  "texts.json": "1655e69bffc4f7f8e1483ce166340dcc8d053bb4399f13d22f2a4608a05eb88b",
  "estimate.schema.json": "56f25edb3afc578ced3ba5b20272c692b6370f699d96c8a4cae7c4e802eb258d",
};

describe("ai-contract: the proxy's copy is current", () => {
  it("contract files match the pinned digests", () => {
    const actual = Object.fromEntries(Object.keys(PINNED).map((f) => [f, sha256(read(f))]));
    expect(actual).toEqual(PINNED);
  });

  it("CONTRACT_VERSION is ai-contract/VERSION", () => {
    expect(String(CONTRACT_VERSION)).toBe(read("VERSION").toString("utf8").trim());
  });

  it("the system prompt is the file without its trailing newline", () => {
    expect(SYSTEM_PROMPT).toBe(read("system-prompt.txt").toString("utf8").replace(/\n$/, ""));
  });

  it("the JSON schema sent to the model is estimate.schema.json", () => {
    expect(ESTIMATE_JSON_SCHEMA).toEqual(JSON.parse(read("estimate.schema.json").toString("utf8")));
  });
});

describe("ai-contract: byte-identical to the prompt deployed before the contract existed", () => {
  it("system prompt, apart from the correction photos clause (contract 2)", () => {
    expect(SYSTEM_PROMPT.split(CORRECTION_PHOTOS_CLAUSE)).toHaveLength(2);
    const before = SYSTEM_PROMPT.replace(CORRECTION_PHOTOS_CLAUSE, "");
    expect(Buffer.byteLength(before)).toBe(6291);
    expect(sha256(before)).toBe("db9e135d22961164909e8e0c772c1481bf2243e5197e6c7efe0ef09ce06625c1");
  });

  it("JSON schema, serialized as the SDK sends it", () => {
    expect(sha256(JSON.stringify(ESTIMATE_JSON_SCHEMA))).toBe("94153882c7244fb4265612d520e8628021f88b52e334b77abc6804b8b5b2bd59");
  });
});

describe("ai-contract vectors: requests -> user content blocks", () => {
  for (const v of vectors("requests.json")) {
    it(v.name as string, () => {
      const r = EstimateRequestSchema.safeParse(v.request);
      expect(r.success ? buildUserContent(r.data) : "invalid").toStrictEqual(v.expected_blocks);
    });
  }
});

describe("ai-contract vectors: previous_estimate on input", () => {
  for (const v of vectors("previous-estimates.json")) {
    it(v.name as string, () => {
      const r = PreviousEstimateSchema.safeParse(v.input);
      expect(r.success ? r.data : "invalid").toStrictEqual(v.expected);
    });
  }
});

describe("ai-contract vectors: model output -> accepted estimate", () => {
  for (const v of vectors("model-outputs.json")) {
    it(v.name as string, () => {
      const text = (v.text as string | undefined) ?? JSON.stringify(v.output);
      const result = acceptModelOutput(text, v.leftovers_previous as Estimate | undefined);
      expect(result ?? "invalid").toStrictEqual(v.expected);
    });
  }
});
