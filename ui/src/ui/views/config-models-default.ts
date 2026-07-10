// Helpers for default model selection on the Models settings section.
import { applyPrimaryModelToConfig, resolveDefaultModelRef } from "../controllers/model-config.ts";

export type ConfiguredModelOption = {
  ref: string;
  label: string;
  providerId: string;
  modelId: string;
};

export type ProbeDefaultModelParams = {
  providerId: string;
  modelId: string;
  baseUrl: string;
  hasStoredApiKey: boolean;
};

export type ProbeDefaultModelResult = { ok: true; endpoint: string } | { ok: false; error: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function parseModelRef(ref: string): { providerId: string; modelId: string } | null {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return null;
  }
  return {
    providerId: trimmed.slice(0, slash),
    modelId: trimmed.slice(slash + 1),
  };
}

export function collectConfiguredModelOptions(
  config: Record<string, unknown> | null,
): ConfiguredModelOption[] {
  const providers = asRecord(asRecord(config?.models)?.providers) ?? {};
  const options: ConfiguredModelOption[] = [];

  for (const [providerId, rawProvider] of Object.entries(providers).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const provider = asRecord(rawProvider);
    if (!provider) {
      continue;
    }
    const models = Array.isArray(provider.models) ? provider.models : [];
    for (const entry of models) {
      const model = asRecord(entry);
      const modelId = typeof model?.id === "string" ? model.id.trim() : "";
      if (!modelId) {
        continue;
      }
      const ref = `${providerId}/${modelId}`;
      const displayName = typeof model?.name === "string" ? model.name.trim() : "";
      const label = displayName && displayName !== modelId ? `${ref} — ${displayName}` : ref;
      options.push({ ref, label, providerId, modelId });
    }
  }

  return options;
}

export function resolveConfiguredPrimaryModelRef(
  config: Record<string, unknown> | null,
): string | null {
  if (!config) {
    return null;
  }
  return resolveDefaultModelRef(config);
}

export function buildPrimaryModelSelectionPatch(
  config: Record<string, unknown>,
  modelRef: string,
): Record<string, unknown> {
  return applyPrimaryModelToConfig(config, modelRef.trim());
}

export function resolveProviderProbeParams(
  config: Record<string, unknown> | null,
  modelRef: string,
): ProbeDefaultModelParams | null {
  const parsed = parseModelRef(modelRef);
  if (!parsed) {
    return null;
  }
  const provider = asRecord(asRecord(asRecord(config?.models)?.providers)?.[parsed.providerId]);
  const baseUrl = typeof provider?.baseUrl === "string" ? provider.baseUrl.trim() : "";
  if (!baseUrl) {
    return null;
  }
  const apiKey = provider?.apiKey;
  return {
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    baseUrl,
    hasStoredApiKey: typeof apiKey === "string" && apiKey.length > 0,
  };
}

export function resetModelsDefaultTestStateForTests() {
  modelsDefaultTestState = createModelsDefaultTestState();
}

type ModelsDefaultTestState = {
  testing: boolean;
  message: string | null;
  tone: "success" | "danger" | "info";
};

function createModelsDefaultTestState(): ModelsDefaultTestState {
  return {
    testing: false,
    message: null,
    tone: "info",
  };
}

let modelsDefaultTestState = createModelsDefaultTestState();

export function getModelsDefaultTestState(): ModelsDefaultTestState {
  return modelsDefaultTestState;
}

export function setModelsDefaultTestState(
  patch: Partial<ModelsDefaultTestState>,
  onUpdate?: () => void,
) {
  modelsDefaultTestState = { ...modelsDefaultTestState, ...patch };
  onUpdate?.();
}
