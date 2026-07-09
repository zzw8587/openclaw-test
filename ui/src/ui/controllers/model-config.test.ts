// Control UI tests cover custom model provider config helpers.
import { describe, expect, it } from "vitest";
import type { ConfigState } from "./config.ts";
import {
  applyCustomProviderForm,
  buildDeleteCustomProviderPatch,
  buildSetDefaultCustomProviderPatch,
  DEFAULT_CUSTOM_PROVIDER_FORM,
  listCustomProvidersFromConfig,
  loadCustomProviderForm,
} from "./model-config.ts";

function createConfigState(config: Record<string, unknown>): ConfigState {
  return {
    client: null,
    connected: true,
    applySessionKey: "main",
    configLoading: false,
    configRaw: "",
    configRawOriginal: "",
    configValid: true,
    configIssues: [],
    configSaving: false,
    configApplying: false,
    updateRunning: false,
    configSnapshot: {
      hash: "hash",
      config,
      sourceConfig: config,
    },
    configSchema: null,
    configSchemaVersion: null,
    configSchemaLoading: false,
    configUiHints: {},
    configForm: config,
    configFormOriginal: config,
    configFormDirty: false,
    configFormMode: "form",
    configSearchQuery: "",
    configActiveSection: null,
    configActiveSubsection: null,
    pendingUpdateExpectedVersion: null,
    pendingUpdateHandoff: false,
    updateStatusBanner: null,
    lastError: null,
  };
}

describe("model-config controller", () => {
  it("lists custom providers with baseUrl and models", () => {
    const rows = listCustomProvidersFromConfig({
      agents: { defaults: { model: { primary: "deepseek/deepseek-chat" } } },
      models: {
        providers: {
          deepseek: {
            baseUrl: "https://api.deepseek.com",
            apiKey: "sk-test",
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
          },
          openai: {
            models: [{ id: "gpt-5.5" }],
          },
        },
      },
    });

    expect(rows).toEqual([
      {
        providerId: "deepseek",
        modelId: "deepseek-chat",
        modelName: "DeepSeek Chat",
        baseUrl: "https://api.deepseek.com",
        hasApiKey: true,
        isDefault: true,
      },
    ]);
  });

  it("treats redacted api keys as configured", () => {
    const rows = listCustomProvidersFromConfig({
      models: {
        providers: {
          xiaomi: {
            baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
            apiKey: "__OPENCLAW_REDACTED__",
            models: [{ id: "mimo-v2.5-pro" }],
          },
        },
      },
    });

    expect(rows[0]?.hasApiKey).toBe(true);
  });

  it("loads form defaults when no provider exists", () => {
    expect(loadCustomProviderForm({}, null)).toEqual(DEFAULT_CUSTOM_PROVIDER_FORM);
  });

  it("loads stored-key state for redacted api keys", () => {
    expect(
      loadCustomProviderForm(
        {
          models: {
            providers: {
              xiaomi: {
                baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
                apiKey: "__OPENCLAW_REDACTED__",
                models: [{ id: "mimo-v2.5-pro" }],
              },
            },
          },
        },
        "xiaomi",
      ),
    ).toMatchObject({
      providerId: "xiaomi",
      modelName: "mimo-v2.5-pro",
      apiKey: "",
      hasStoredApiKey: true,
    });
  });

  it("applies a custom OpenAI-compatible provider into config form", () => {
    const state = createConfigState({});
    const result = applyCustomProviderForm(state, {
      providerId: "deepseek",
      modelName: "deepseek-chat",
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-test",
      hasStoredApiKey: false,
    });

    expect(result).toEqual({ ok: true });
    const providers = (state.configForm?.models as { providers: Record<string, unknown> })
      .providers;
    expect(providers.deepseek).toMatchObject({
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-test",
      api: "openai-completions",
    });
    expect(state.configFormDirty).toBe(true);
  });

  it("deletes a provider and reassigns default when needed", () => {
    const next = buildDeleteCustomProviderPatch(
      {
        agents: { defaults: { model: { primary: "deepseek/deepseek-chat" } } },
        models: {
          providers: {
            deepseek: {
              baseUrl: "https://api.deepseek.com",
              models: [{ id: "deepseek-chat" }],
            },
            xiaomi: {
              baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
              models: [{ id: "mimo-v2.5-pro" }],
            },
          },
        },
      },
      "deepseek",
    );

    expect(next.models).toEqual({
      providers: {
        xiaomi: {
          baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
          models: [{ id: "mimo-v2.5-pro" }],
        },
      },
    });
    expect(
      (next.agents as { defaults: { model: { primary: string } } }).defaults.model.primary,
    ).toBe("xiaomi/mimo-v2.5-pro");
  });

  it("sets default model without changing provider config", () => {
    const next = buildSetDefaultCustomProviderPatch(
      {
        agents: { defaults: { model: { primary: "deepseek/deepseek-chat" } } },
        models: {
          providers: {
            deepseek: {
              baseUrl: "https://api.deepseek.com",
              models: [{ id: "deepseek-chat" }],
            },
            xiaomi: {
              baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
              models: [{ id: "mimo-v2.5-pro" }],
            },
          },
        },
      },
      "xiaomi",
      "mimo-v2.5-pro",
    );

    expect(
      (next.agents as { defaults: { model: { primary: string } } }).defaults.model.primary,
    ).toBe("xiaomi/mimo-v2.5-pro");
    expect((next.models as { providers: Record<string, unknown> }).providers.xiaomi).toBeDefined();
  });
});
