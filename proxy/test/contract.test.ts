// The shared AI contract (ai-contract/): the proxy must use it unchanged, and the
// same vectors run in XCTest (Tests/AIContractTests.swift) against the Swift port.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ADVICE_PROMPT, buildAdviseContent, buildUserContent, SYSTEM_PROMPT } from "../src/prompt";
import {
  acceptAdviceOutput,
  acceptModelOutput,
  ADVICE_JSON_SCHEMA,
  AdviseRequestSchema,
  CONTRACT_VERSION,
  ESTIMATE_JSON_SCHEMA,
  EstimateRequestSchema,
  PreviousEstimateSchema,
  type Estimate,
} from "../src/schema";
import { CORRECTION_PHOTOS_CLAUSE, DRINKS_RULE_V1, DRINKS_RULE_V3 } from "./helpers";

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
  VERSION: "7de1555df0c2700329e815b93b32c571c3ea54dc967b89e81ab73b9972b72d1d",
  "system-prompt.txt": "7aac8d13cbe6c75905bd5d140d75a36e0abea07f044b7e773f968adb315540ac",
  "texts.json": "8d24c53ea8aeea6380a8b0a11369a18f42249edfe64b242343dd441498f31c05",
  "estimate.schema.json": "56f25edb3afc578ced3ba5b20272c692b6370f699d96c8a4cae7c4e802eb258d",
  "advice-prompt.txt": "34a0245eee697bba103f6dc5ff5dc549a295a23b1ee7071b80e30bf2fb3161be",
  "advice.schema.json": "c120c7456d2a01e4a05f7cec33407127fc5659375ff886b0a89a865e63cf43a6",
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

  it("the advice prompt is the file without its trailing newline", () => {
    expect(ADVICE_PROMPT).toBe(read("advice-prompt.txt").toString("utf8").replace(/\n$/, ""));
  });

  it("the advice JSON schema sent to the model is advice.schema.json", () => {
    expect(ADVICE_JSON_SCHEMA).toEqual(JSON.parse(read("advice.schema.json").toString("utf8")));
  });

  it("the JSON schema sent to the model is estimate.schema.json", () => {
    expect(ESTIMATE_JSON_SCHEMA).toEqual(JSON.parse(read("estimate.schema.json").toString("utf8")));
  });
});

describe("ai-contract: byte-identical to the prompt deployed before the contract existed", () => {
  it("system prompt, apart from the correction photos clause (contract 2) and the drinks rule (contract 3)", () => {
    expect(SYSTEM_PROMPT.split(CORRECTION_PHOTOS_CLAUSE)).toHaveLength(2);
    expect(SYSTEM_PROMPT.split(DRINKS_RULE_V3)).toHaveLength(2);
    const before = SYSTEM_PROMPT.replace(CORRECTION_PHOTOS_CLAUSE, "").replace(DRINKS_RULE_V3, DRINKS_RULE_V1);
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

describe("ai-contract vectors: advice requests -> user content blocks", () => {
  for (const v of vectors("advise-requests.json")) {
    it(v.name as string, () => {
      const r = AdviseRequestSchema.safeParse(v.request);
      expect(r.success ? buildAdviseContent(r.data) : "invalid").toStrictEqual(v.expected_blocks);
    });
  }
});

describe("ai-contract vectors: advice model output -> accepted advice", () => {
  for (const v of vectors("advice-outputs.json")) {
    it(v.name as string, () => {
      const text = (v.text as string | undefined) ?? JSON.stringify(v.output);
      expect(acceptAdviceOutput(text) ?? "invalid").toStrictEqual(v.expected);
    });
  }
});
