// Custom API probe tests cover base URL candidate normalization.
import { describe, expect, it } from "vitest";
import {
  listOpenAiCompatibleBaseUrlCandidates,
  normalizeCustomProviderBaseUrl,
} from "./custom-api-probe.js";

describe("custom-api-probe", () => {
  it("normalizes trailing slashes without removing /v1", () => {
    expect(normalizeCustomProviderBaseUrl("https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1",
    );
  });

  it("adds /v1 candidate when base URL omits it", () => {
    expect(listOpenAiCompatibleBaseUrlCandidates("https://api.example.com")).toEqual([
      "https://api.example.com",
      "https://api.example.com/v1",
    ]);
  });

  it("adds non-/v1 candidate when base URL includes /v1", () => {
    expect(
      listOpenAiCompatibleBaseUrlCandidates("https://token-plan-cn.xiaomimimo.com/v1"),
    ).toEqual(["https://token-plan-cn.xiaomimimo.com/v1", "https://token-plan-cn.xiaomimimo.com"]);
  });
});
