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
  VERSION: "4355a46b19d348dc2f57c046f8ef63d4538ebb936000f3c9ee954a27460dd865",
  "system-prompt.txt": "57d64c0250a095fdc51614d95435cc283f35ab0ecb5cee9e4bf30f2d3919f5ab",
  "texts.json": "a0d9c0844662eebfbf2f11a8bfd8ff2b3d7182bae8fd93a211d9b90b3fa61768",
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
  it("system prompt", () => {
    expect(Buffer.byteLength(SYSTEM_PROMPT)).toBe(6291);
    expect(sha256(SYSTEM_PROMPT)).toBe("db9e135d22961164909e8e0c772c1481bf2243e5197e6c7efe0ef09ce06625c1");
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
