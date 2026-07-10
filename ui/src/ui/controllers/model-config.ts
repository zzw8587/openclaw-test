import type { GatewayBrowserClient } from "../gateway.ts";
import { applyConfig, saveConfig, type ConfigState } from "./config.ts";
// Control UI controller manages custom OpenAI-compatible model provider setup.
import { cloneConfigObject } from "./config/form-utils.ts";

const REDACTED_SENTINEL = "__OPENCLAW_REDACTED__";
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 4096;

export class ModelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelConfigError";
  }
}

export type CustomProviderForm = {
  providerId: string;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  hasStoredApiKey: boolean;
};

export type CustomProviderSummary = {
  providerId: string;
  modelId: string;
  modelName: string;
  baseUrl: string;
  hasApiKey: boolean;
  isDefault: boolean;
};

export const DEFAULT_CUSTOM_PROVIDER_FORM: CustomProviderForm = {
  providerId: "deepseek",
  modelName: "deepseek-chat",
  baseUrl: "https://api.deepseek.com",
  apiKey: "",
  hasStoredApiKey: false,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveDefaultModelRef(config: Record<string, unknown>): string | null {
  const defaults = asRecord(asRecord(config.agents)?.defaults);
  const model = defaults?.model;
  if (typeof model === "string") {
    return normalizeString(model) || null;
  }
  const modelRecord = asRecord(model);
  return normalizeString(modelRecord?.primary) || null;
}

function normalizeCustomProviderBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function providerHasConfiguredApiKey(apiKey: unknown): boolean {
  return typeof apiKey === "string" && apiKey.length > 0;
}

function normalizeProviderId(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized;
}

function buildModelRef(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

export function applyPrimaryModelToConfig(
  config: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const agents = asRecord(config.agents) ?? {};
  const defaults = asRecord(agents.defaults) ?? {};
  const existingModel = defaults.model;
  const existingModelRecord = asRecord(existingModel);
  const fallbacks = Array.isArray(existingModelRecord?.fallbacks)
    ? existingModelRecord.fallbacks.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const existingModels = asRecord(defaults.models) ?? {};
  return {
    ...config,
    agents: {
      ...agents,
      defaults: {
        ...defaults,
        model: {
          ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}),
          primary: model,
        },
        models: {
          ...existingModels,
          [model]: existingModels[model] ?? {},
        },
      },
    },
  };
}

function buildOpenAiCompatibleProviderPatch(
  config: Record<string, unknown>,
  form: CustomProviderForm,
): Record<string, unknown> {
  const baseUrl = normalizeCustomProviderBaseUrl(form.baseUrl);
  if (!URL.canParse(baseUrl)) {
    throw new ModelConfigError("Custom provider base URL must be a valid URL.");
  }

  const modelId = form.modelName.trim();
  if (!modelId) {
    throw new ModelConfigError("Custom provider model ID is required.");
  }

  const providerId = normalizeProviderId(form.providerId);
  if (!providerId) {
    throw new ModelConfigError("Custom provider ID must include letters, numbers, or hyphens.");
  }

  const modelsRoot = asRecord(config.models) ?? {};
  const providers = asRecord(modelsRoot.providers) ?? {};
  const existingProvider = asRecord(providers[providerId]) ?? {};
  const existingModels = resolveProviderModels(existingProvider);
  const hasModel = existingModels.some((model) => normalizeString(model.id) === modelId);
  const nextModel = {
    id: modelId,
    name: `${modelId} (Custom Provider)`,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
  };
  const mergedModels = hasModel
    ? existingModels.map((model) =>
        normalizeString(model.id) === modelId
          ? {
              ...model,
              name: normalizeString(model.name) || nextModel.name,
              contextWindow: model.contextWindow ?? nextModel.contextWindow,
              maxTokens: model.maxTokens ?? nextModel.maxTokens,
            }
          : model,
      )
    : [...existingModels, nextModel];

  const existingApiKey = existingProvider.apiKey;
  const submittedApiKey = form.apiKey.trim();
  const nextApiKey =
    submittedApiKey ||
    (typeof existingApiKey === "string" && existingApiKey.length > 0 ? existingApiKey : undefined);

  const nextConfig = {
    ...config,
    models: {
      ...modelsRoot,
      mode: normalizeString(modelsRoot.mode) || "merge",
      providers: {
        ...providers,
        [providerId]: {
          ...existingProvider,
          baseUrl,
          api: "openai-completions",
          ...(nextApiKey ? { apiKey: nextApiKey } : {}),
          models: mergedModels,
        },
      },
    },
  };

  return applyPrimaryModelToConfig(nextConfig, buildModelRef(providerId, modelId));
}

export function buildDeleteCustomProviderPatch(
  config: Record<string, unknown>,
  providerId: string,
): Record<string, unknown> {
  const normalizedId = normalizeProviderId(providerId);
  if (!normalizedId) {
    throw new ModelConfigError("Custom provider ID must include letters, numbers, or hyphens.");
  }
  const modelsRoot = asRecord(config.models) ?? {};
  const providers = asRecord(modelsRoot.providers) ?? {};
  if (!providers[normalizedId]) {
    throw new ModelConfigError("Provider not found.");
  }
  const nextProviders = { ...providers };
  delete nextProviders[normalizedId];
  let nextConfig: Record<string, unknown> = {
    ...config,
    models: {
      ...modelsRoot,
      providers: nextProviders,
    },
  };
  const defaultRef = resolveDefaultModelRef(nextConfig);
  if (defaultRef?.startsWith(`${normalizedId}/`)) {
    const remaining = listCustomProvidersFromConfig(nextConfig);
    const nextDefault = remaining[0];
    if (nextDefault) {
      nextConfig = applyPrimaryModelToConfig(
        nextConfig,
        buildModelRef(nextDefault.providerId, nextDefault.modelId),
      );
    }
  }
  return nextConfig;
}

export function buildSetDefaultCustomProviderPatch(
  config: Record<string, unknown>,
  providerId: string,
  modelId: string,
): Record<string, unknown> {
  const normalizedProviderId = normalizeProviderId(providerId);
  const normalizedModelId = modelId.trim();
  if (!normalizedProviderId || !normalizedModelId) {
    throw new ModelConfigError("Provider ID and model name are required.");
  }
  return applyPrimaryModelToConfig(config, buildModelRef(normalizedProviderId, normalizedModelId));
}

function resolveProviderModels(provider: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(provider.models)
    ? provider.models.filter((entry): entry is Record<string, unknown> => asRecord(entry) != null)
    : [];
}

export function listCustomProvidersFromConfig(
  config: Record<string, unknown>,
): CustomProviderSummary[] {
  const providers = asRecord(asRecord(config.models)?.providers) ?? {};
  const defaultModelRef = resolveDefaultModelRef(config);
  const rows: CustomProviderSummary[] = [];

  for (const [providerId, rawProvider] of Object.entries(providers)) {
    const provider = asRecord(rawProvider);
    if (!provider) {
      continue;
    }
    const baseUrl = normalizeString(provider.baseUrl);
    if (!baseUrl) {
      continue;
    }
    const models = resolveProviderModels(provider);
    const primaryModel = models[0];
    const modelId = normalizeString(primaryModel?.id);
    if (!modelId) {
      continue;
    }
    const modelRef = `${providerId}/${modelId}`;
    const apiKey = provider.apiKey;
    rows.push({
      providerId,
      modelId,
      modelName: normalizeString(primaryModel?.name) || modelId,
      baseUrl,
      hasApiKey: providerHasConfiguredApiKey(apiKey),
      isDefault: defaultModelRef === modelRef,
    });
  }

  return rows.toSorted((a, b) => a.providerId.localeCompare(b.providerId));
}

export function loadCustomProviderForm(
  config: Record<string, unknown>,
  providerId: string | null,
): CustomProviderForm {
  const providers = listCustomProvidersFromConfig(config);
  const selected =
    (providerId ? providers.find((row) => row.providerId === providerId) : null) ?? providers[0];
  if (!selected) {
    return { ...DEFAULT_CUSTOM_PROVIDER_FORM };
  }

  const provider = asRecord(asRecord(asRecord(config.models)?.providers)?.[selected.providerId]);
  const apiKeyRaw = provider?.apiKey;
  const hasStoredApiKey = providerHasConfiguredApiKey(apiKeyRaw);
  return {
    providerId: selected.providerId,
    modelName: selected.modelId,
    baseUrl: selected.baseUrl,
    apiKey: typeof apiKeyRaw === "string" && apiKeyRaw !== REDACTED_SENTINEL ? apiKeyRaw : "",
    hasStoredApiKey,
  };
}

export function replaceConfigForm(state: ConfigState, nextForm: Record<string, unknown>) {
  const original = cloneConfigObject(state.configFormOriginal ?? state.configForm ?? {});
  const nextRaw = JSON.stringify(nextForm, null, 2).trimEnd() + "\n";
  const originalRaw = JSON.stringify(original, null, 2).trimEnd() + "\n";
  state.configForm = cloneConfigObject(nextForm);
  state.configRaw = nextRaw;
  state.configFormDirty = nextRaw !== originalRaw;
  if (state.configFormDirty) {
    state.configDraftBaseHash = state.configDraftBaseHash ?? state.configSnapshot?.hash ?? null;
  } else {
    state.configDraftBaseHash = state.configSnapshot?.hash ?? null;
  }
}

export function applyCustomProviderForm(
  state: ConfigState,
  form: CustomProviderForm,
): { ok: true } | { ok: false; error: string } {
  const current = (state.configForm ?? state.configSnapshot?.config ?? {}) as Record<
    string,
    unknown
  >;

  try {
    const nextConfig = buildOpenAiCompatibleProviderPatch(current, form);
    replaceConfigForm(state, cloneConfigObject(nextConfig));
    return { ok: true };
  } catch (err) {
    if (err instanceof ModelConfigError) {
      return { ok: false, error: err.message };
    }
    return { ok: false, error: String(err) };
  }
}

type ModelConfigUiState = ConfigState & {
  modelConfigForm: CustomProviderForm;
  modelConfigSelectedProviderId: string | null;
  modelConfigError: string | null;
  modelConfigSuccessMessage: string | null;
};

function resolveModelConfigObject(state: ModelConfigUiState): Record<string, unknown> {
  return (state.configForm ?? state.configSnapshot?.config ?? {}) as Record<string, unknown>;
}

export function hydrateModelConfigState(state: ModelConfigUiState) {
  const config = resolveModelConfigObject(state);
  const providers = listCustomProvidersFromConfig(config);
  const selectedId = state.modelConfigSelectedProviderId ?? providers[0]?.providerId ?? null;
  state.modelConfigSelectedProviderId = selectedId;
  state.modelConfigForm = loadCustomProviderForm(config, selectedId);
}

export async function probeModelConfig(
  client: GatewayBrowserClient | null,
  connected: boolean,
  form: CustomProviderForm,
  messages: { disconnected: string; missingApiKey: string },
): Promise<{ ok: true; baseUrl: string; endpoint: string } | { ok: false; error: string }> {
  if (!connected || !client) {
    return { ok: false, error: messages.disconnected };
  }
  const apiKey = form.apiKey.trim();
  const providerId = normalizeProviderId(form.providerId);
  if (!apiKey && !form.hasStoredApiKey) {
    return { ok: false, error: messages.missingApiKey };
  }
  try {
    const result = await client.request<
      | { ok: true; baseUrl: string; endpoint: string }
      | { ok: false; error: string; status?: number }
    >("models.probeCustom", {
      baseUrl: normalizeCustomProviderBaseUrl(form.baseUrl),
      modelId: form.modelName.trim(),
      ...(apiKey ? { apiKey } : {}),
      ...(apiKey || !providerId ? {} : { providerId }),
    });
    if (result.ok) {
      return { ok: true, baseUrl: result.baseUrl, endpoint: result.endpoint };
    }
    return { ok: false, error: result.error };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export async function saveModelConfig(
  state: ModelConfigUiState,
  messages: { disconnected: string; saveSuccess: string },
): Promise<boolean> {
  state.modelConfigError = null;
  state.modelConfigSuccessMessage = null;
  if (!state.connected) {
    state.modelConfigError = messages.disconnected;
    return false;
  }

  const applied = applyCustomProviderForm(state, state.modelConfigForm);
  if (!applied.ok) {
    state.modelConfigError = applied.error;
    return false;
  }

  const saved = await saveConfig(state);
  if (!saved) {
    return false;
  }

  const published = await applyConfig(state);
  if (!published) {
    return false;
  }

  state.modelConfigSuccessMessage = messages.saveSuccess;
  hydrateModelConfigState(state);
  return true;
}

async function publishModelConfigChange(
  state: ModelConfigUiState,
  mutate: (config: Record<string, unknown>) => Record<string, unknown>,
): Promise<boolean> {
  const current = resolveModelConfigObject(state);
  try {
    replaceConfigForm(state, cloneConfigObject(mutate(current)));
  } catch (err) {
    state.modelConfigError = err instanceof ModelConfigError ? err.message : String(err);
    return false;
  }
  const saved = await saveConfig(state);
  if (!saved) {
    return false;
  }
  const published = await applyConfig(state);
  if (!published) {
    return false;
  }
  hydrateModelConfigState(state);
  return true;
}

export async function setDefaultModelConfig(
  state: ModelConfigUiState,
  providerId: string,
  modelId: string,
  messages: { disconnected: string; saveSuccess: string },
): Promise<boolean> {
  state.modelConfigError = null;
  state.modelConfigSuccessMessage = null;
  if (!state.connected) {
    state.modelConfigError = messages.disconnected;
    return false;
  }
  const ok = await publishModelConfigChange(state, (config) =>
    buildSetDefaultCustomProviderPatch(config, providerId, modelId),
  );
  if (ok) {
    state.modelConfigSuccessMessage = messages.saveSuccess;
  }
  return ok;
}

export async function deleteModelConfig(
  state: ModelConfigUiState,
  providerId: string,
  messages: { disconnected: string; deleteSuccess: string },
): Promise<boolean> {
  state.modelConfigError = null;
  state.modelConfigSuccessMessage = null;
  if (!state.connected) {
    state.modelConfigError = messages.disconnected;
    return false;
  }
  const ok = await publishModelConfigChange(state, (config) =>
    buildDeleteCustomProviderPatch(config, providerId),
  );
  if (ok) {
    state.modelConfigSelectedProviderId = null;
    state.modelConfigSuccessMessage = messages.deleteSuccess;
    hydrateModelConfigState(state);
  }
  return ok;
}
