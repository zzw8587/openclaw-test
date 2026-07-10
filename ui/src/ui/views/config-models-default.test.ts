import { describe, expect, it } from "vitest";
import {
  buildPrimaryModelSelectionPatch,
  collectConfiguredModelOptions,
  parseModelRef,
  resolveConfiguredPrimaryModelRef,
} from "./config-models-default.ts";

describe("config-models-default", () => {
  const sampleConfig = {
    agents: {
      defaults: {
        model: { primary: "mimo-multi/mimo-v2.5" },
      },
    },
    models: {
      providers: {
        deepseek: {
          baseUrl: "https://api.deepseek.com",
          models: [{ id: "deepseek-chat", name: "deepseek-chat" }],
        },
        "mimo-multi": {
          baseUrl: "https://example.com/v1",
          models: [{ id: "mimo-v2.5", name: "mimo-v2.5" }],
        },
      },
    },
  } as Record<string, unknown>;

  it("collects provider/model refs for the default-model dropdown", () => {
    expect(collectConfiguredModelOptions(sampleConfig).map((entry) => entry.ref)).toEqual([
      "deepseek/deepseek-chat",
      "mimo-multi/mimo-v2.5",
    ]);
  });

  it("reads the configured primary model ref", () => {
    expect(resolveConfiguredPrimaryModelRef(sampleConfig)).toBe("mimo-multi/mimo-v2.5");
  });

  it("patches agents.defaults when selecting a default model", () => {
    const next = buildPrimaryModelSelectionPatch(sampleConfig, "deepseek/deepseek-chat");
    expect(
      (next.agents as { defaults: { model: { primary: string } } }).defaults.model.primary,
    ).toBe("deepseek/deepseek-chat");
    expect(
      (next.agents as { defaults: { models: Record<string, unknown> } }).defaults.models[
        "deepseek/deepseek-chat"
      ],
    ).toEqual({});
  });

  it("parses provider/model refs", () => {
    expect(parseModelRef("xiaomi/mimo-v2.5-pro")).toEqual({
      providerId: "xiaomi",
      modelId: "mimo-v2.5-pro",
    });
    expect(parseModelRef("invalid")).toBeNull();
  });
});
