// Control UI view renders a simplified, localized Models config section.
import { html, nothing } from "lit";
import { t } from "../../i18n/index.ts";
import type { ConfigUiHints } from "../types.ts";
import { renderNode } from "./config-form.node.ts";
import type { ConfigFormProps } from "./config-form.render.ts";
import { defaultValue, hintForPath, type JsonSchema } from "./config-form.shared.ts";
import {
  buildPrimaryModelSelectionPatch,
  collectConfiguredModelOptions,
  getModelsDefaultTestState,
  resolveConfiguredPrimaryModelRef,
  resolveProviderProbeParams,
  setModelsDefaultTestState,
} from "./config-models-default.ts";

const MODELS_LABEL_PATHS: Array<[string, `configModels.fields.${string}`]> = [
  ["models.mode", "configModels.fields.mode"],
  ["models.pricing", "configModels.fields.pricing"],
  ["models.pricing.enabled", "configModels.fields.pricingEnabled"],
  ["models.providers.*.apiKey", "configModels.fields.apiKey"],
  ["models.providers.*.baseUrl", "configModels.fields.baseUrl"],
  ["models.providers.*.api", "configModels.fields.api"],
  ["models.providers.*.auth", "configModels.fields.auth"],
  ["models.providers.*.headers", "configModels.fields.headers"],
  ["models.providers.*.request", "configModels.fields.request"],
  ["models.providers.*.agentRuntime", "configModels.fields.agentRuntime"],
  ["models.providers.*.localService", "configModels.fields.localService"],
  ["models.providers.*.params", "configModels.fields.params"],
  ["models.providers.*.timeoutSeconds", "configModels.fields.timeoutSeconds"],
  ["models.providers.*.region", "configModels.fields.region"],
  ["models.providers.*.models[].id", "configModels.fields.id"],
  ["models.providers.*.models[].name", "configModels.fields.name"],
  ["models.providers.*.models[].maxTokens", "configModels.fields.maxTokens"],
  ["models.providers.*.models[].contextWindow", "configModels.fields.contextWindow"],
  ["models.providers.*.models[].contextTokens", "configModels.fields.contextTokens"],
  ["models.providers.*.models[].reasoning", "configModels.fields.reasoning"],
  ["models.providers.*.models[].input", "configModels.fields.input"],
  ["models.providers.*.models[].cost", "configModels.fields.cost"],
];

function localizeModelsHints(hints: ConfigUiHints): ConfigUiHints {
  const localized: ConfigUiHints = { ...hints };
  for (const [path, key] of MODELS_LABEL_PATHS) {
    const existing = hintForPath(path.split("."), hints);
    localized[path] = {
      ...existing,
      ...localized[path],
      label: t(key),
    };
  }
  return localized;
}

const PROVIDER_ESSENTIAL_KEYS = ["apiKey", "baseUrl", "api"] as const;
const MODEL_ESSENTIAL_KEYS = ["id", "name", "maxTokens", "contextWindow"] as const;

type RenderCtx = Pick<
  ConfigFormProps,
  | "uiHints"
  | "rawAvailable"
  | "disabled"
  | "unsupportedPaths"
  | "revealSensitive"
  | "isSensitivePathRevealed"
  | "onToggleSensitivePath"
  | "onPatch"
>;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function providerSchema(modelsSchema: JsonSchema | undefined): JsonSchema | null {
  const providersNode = modelsSchema?.properties?.providers;
  if (!providersNode) {
    return null;
  }
  const additional = providersNode.additionalProperties;
  if (additional && typeof additional === "object") {
    return additional;
  }
  return providersNode;
}

function modelItemSchema(providerNode: JsonSchema | null): JsonSchema | null {
  const modelsNode = providerNode?.properties?.models;
  if (!modelsNode) {
    return null;
  }
  const items = Array.isArray(modelsNode.items) ? modelsNode.items[0] : modelsNode.items;
  return items ?? null;
}

function renderField(
  ctx: RenderCtx,
  params: {
    schema: JsonSchema;
    value: unknown;
    path: Array<string | number>;
    showLabel?: boolean;
  },
) {
  const unsupported = new Set(ctx.unsupportedPaths ?? []);
  return renderNode({
    schema: params.schema,
    value: params.value,
    path: params.path,
    hints: ctx.uiHints,
    rawAvailable: ctx.rawAvailable ?? true,
    unsupported,
    disabled: ctx.disabled ?? false,
    showLabel: params.showLabel ?? true,
    revealSensitive: ctx.revealSensitive ?? false,
    isSensitivePathRevealed: ctx.isSensitivePathRevealed,
    onToggleSensitivePath: ctx.onToggleSensitivePath,
    onPatch: ctx.onPatch,
  });
}

function summarizeProvider(providerId: string, provider: Record<string, unknown>): string {
  const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl : "";
  const api = typeof provider.api === "string" ? provider.api : "";
  const models = Array.isArray(provider.models) ? provider.models : [];
  const parts = [
    baseUrl || t("configModels.summaryNoBaseUrl"),
    api ? `API: ${api}` : "",
    t("configModels.summaryModelCount", { count: String(models.length) }),
  ].filter(Boolean);
  return parts.join(" · ");
}

function summarizeModel(model: Record<string, unknown>): string {
  const id = typeof model.id === "string" ? model.id : t("configModels.unnamedModel");
  const maxTokens = typeof model.maxTokens === "number" ? model.maxTokens : null;
  const contextWindow = typeof model.contextWindow === "number" ? model.contextWindow : null;
  const parts = [id];
  if (maxTokens != null) {
    parts.push(`maxTokens: ${maxTokens}`);
  }
  if (contextWindow != null) {
    parts.push(`${t("configModels.contextWindowShort")}: ${contextWindow}`);
  }
  return parts.join(" · ");
}

function renderProviderCard(
  ctx: RenderCtx,
  params: {
    providerId: string;
    provider: Record<string, unknown>;
    providerSchema: JsonSchema;
    modelSchema: JsonSchema | null;
    providersValue: Record<string, unknown>;
    path: Array<string | number>;
  },
) {
  const { providerId, provider, providerSchema, modelSchema, path, providersValue } = params;
  const props = providerSchema.properties ?? {};
  const models = Array.isArray(provider.models) ? provider.models : [];
  const advancedKeys = Object.keys(props).filter(
    (key) =>
      key !== "models" &&
      !PROVIDER_ESSENTIAL_KEYS.includes(key as (typeof PROVIDER_ESSENTIAL_KEYS)[number]),
  );

  return html`
    <details class="cfg-models-provider">
      <summary class="cfg-models-provider__header">
        <span class="cfg-models-provider__name">${providerId}</span>
        <span class="cfg-models-provider__summary">${summarizeProvider(providerId, provider)}</span>
        <button
          type="button"
          class="cfg-models-provider__remove"
          title=${t("configModels.removeProvider")}
          ?disabled=${ctx.disabled}
          @click=${(event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            const nextProviders = { ...providersValue };
            delete nextProviders[providerId];
            ctx.onPatch(["models", "providers"], nextProviders);
          }}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
        <span class="cfg-models-provider__chevron">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </span>
      </summary>
      <div class="cfg-models-provider__body">
        <div class="cfg-models-provider__essentials">
          <div class="cfg-models-provider__essentials-title">
            ${t("configModels.essentialTitle")}
          </div>
          ${PROVIDER_ESSENTIAL_KEYS.map((key) => {
            const node = props[key];
            if (!node) {
              return nothing;
            }
            return renderField(ctx, {
              schema: node,
              value: provider[key],
              path: [...path, key],
            });
          })}
        </div>

        <div class="cfg-models-provider__models">
          <div class="cfg-models-provider__models-header">
            <span class="cfg-models-provider__models-title">${t("configModels.modelsTitle")}</span>
            <button
              type="button"
              class="cfg-models-provider__add-model"
              ?disabled=${ctx.disabled}
              @click=${() => {
                if (!modelSchema) {
                  return;
                }
                const nextModels = [...models, defaultValue(modelSchema)];
                ctx.onPatch([...path, "models"], nextModels);
              }}
            >
              ${t("configModels.addModel")}
            </button>
          </div>
          ${models.length === 0
            ? html`<div class="cfg-models-provider__models-empty">
                ${t("configModels.emptyModels")}
              </div>`
            : models.map((entry, index) => {
                const model = asRecord(entry) ?? {};
                const modelProps = modelSchema?.properties ?? {};
                const advancedModelKeys = Object.keys(modelProps).filter(
                  (key) =>
                    !MODEL_ESSENTIAL_KEYS.includes(key as (typeof MODEL_ESSENTIAL_KEYS)[number]),
                );
                return html`
                  <details class="cfg-models-model">
                    <summary class="cfg-models-model__header">
                      <span class="cfg-models-model__title">${summarizeModel(model)}</span>
                      <button
                        type="button"
                        class="cfg-models-model__remove"
                        title=${t("configModels.removeModel")}
                        ?disabled=${ctx.disabled}
                        @click=${(event: Event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          const nextModels = models.filter((_, idx) => idx !== index);
                          ctx.onPatch([...path, "models"], nextModels);
                        }}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <line x1="18" y1="6" x2="6" y2="18"></line>
                          <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                      </button>
                      <span class="cfg-models-model__chevron">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                      </span>
                    </summary>
                    <div class="cfg-models-model__body">
                      <div class="cfg-models-provider__essentials">
                        ${MODEL_ESSENTIAL_KEYS.map((key) => {
                          const node = modelProps[key];
                          if (!node) {
                            return nothing;
                          }
                          return renderField(ctx, {
                            schema: node,
                            value: model[key],
                            path: [...path, "models", index, key],
                          });
                        })}
                      </div>
                      ${advancedModelKeys.length > 0 && modelSchema
                        ? html`
                            <details class="cfg-models-advanced">
                              <summary class="cfg-models-advanced__header">
                                ${t("configModels.advancedTitle")}
                              </summary>
                              <div class="cfg-models-advanced__body">
                                ${advancedModelKeys.map((key) =>
                                  renderField(ctx, {
                                    schema: modelProps[key]!,
                                    value: model[key],
                                    path: [...path, "models", index, key],
                                  }),
                                )}
                              </div>
                            </details>
                          `
                        : nothing}
                    </div>
                  </details>
                `;
              })}
        </div>

        ${advancedKeys.length > 0
          ? html`
              <details class="cfg-models-advanced">
                <summary class="cfg-models-advanced__header">
                  ${t("configModels.advancedTitle")}
                </summary>
                <div class="cfg-models-advanced__body">
                  ${advancedKeys.map((key) =>
                    renderField(ctx, {
                      schema: props[key]!,
                      value: provider[key],
                      path: [...path, key],
                    }),
                  )}
                </div>
              </details>
            `
          : nothing}
      </div>
    </details>
  `;
}

function renderDefaultModelPicker(props: ConfigFormProps) {
  const config = props.value ?? {};
  const options = collectConfiguredModelOptions(config);
  const primaryRef = resolveConfiguredPrimaryModelRef(config) ?? "";
  const optionRefs = new Set(options.map((option) => option.ref));
  const selectValue = primaryRef && (optionRefs.has(primaryRef) || primaryRef) ? primaryRef : "";
  const testState = getModelsDefaultTestState();
  const disabled = props.disabled ?? false;
  const requestUpdate = props.onRequestUpdate ?? (() => {});

  const handleSelect = (modelRef: string) => {
    if (!modelRef) {
      return;
    }
    const next = buildPrimaryModelSelectionPatch(config, modelRef);
    const nextDefaults = asRecord(asRecord(next.agents)?.defaults);
    if (nextDefaults) {
      props.onPatch(["agents", "defaults"], nextDefaults);
    }
    setModelsDefaultTestState(
      {
        message: t("configModels.currentModelInfo", { model: modelRef }),
        tone: "info",
      },
      requestUpdate,
    );
  };

  const handleTest = async () => {
    const modelRef = selectValue || primaryRef;
    if (!modelRef) {
      setModelsDefaultTestState(
        { message: t("configModels.testNoModelSelected"), tone: "danger" },
        requestUpdate,
      );
      return;
    }
    if (!props.connected) {
      setModelsDefaultTestState(
        { message: t("modelConfig.disconnected"), tone: "danger" },
        requestUpdate,
      );
      return;
    }
    const probeParams = resolveProviderProbeParams(config, modelRef);
    if (!probeParams) {
      setModelsDefaultTestState(
        { message: t("configModels.testMissingProviderConfig"), tone: "danger" },
        requestUpdate,
      );
      return;
    }
    if (!props.onProbeDefaultModel) {
      setModelsDefaultTestState(
        {
          message: t("configModels.currentModelInfo", { model: modelRef }),
          tone: "info",
        },
        requestUpdate,
      );
      return;
    }

    setModelsDefaultTestState({ testing: true, message: null, tone: "info" }, requestUpdate);
    const result = await props.onProbeDefaultModel(probeParams);
    if (result.ok) {
      setModelsDefaultTestState(
        {
          testing: false,
          tone: "success",
          message: t("configModels.testDefaultModelSuccess", {
            model: modelRef,
            endpoint: result.endpoint,
          }),
        },
        requestUpdate,
      );
      return;
    }
    setModelsDefaultTestState(
      {
        testing: false,
        tone: "danger",
        message: t("configModels.testDefaultModelFailed", {
          model: modelRef,
          error: result.error,
        }),
      },
      requestUpdate,
    );
  };

  return html`
    <section class="cfg-models-default card">
      <div class="cfg-models-default__header">
        <div>
          <div class="cfg-models-default__title">${t("configModels.defaultModelTitle")}</div>
          <div class="cfg-models-default__subtitle">${t("configModels.defaultModelSubtitle")}</div>
        </div>
      </div>

      <div class="cfg-models-default__row">
        <label class="field cfg-models-default__field">
          <span class="cfg-field__label cfg-field__label--important"
            >${t("configModels.defaultModelLabel")}</span
          >
          <select
            class="cfg-select cfg-models-default__select"
            ?disabled=${disabled || options.length === 0}
            @change=${(event: Event) => handleSelect((event.target as HTMLSelectElement).value)}
          >
            <option value="" ?selected=${!selectValue}>
              ${options.length
                ? t("configModels.defaultModelPlaceholder")
                : t("configModels.noModelsConfigured")}
            </option>
            ${primaryRef && !optionRefs.has(primaryRef)
              ? html`
                  <option value=${primaryRef} ?selected=${selectValue === primaryRef}>
                    ${primaryRef} (${t("configModels.unlistedModel")})
                  </option>
                `
              : nothing}
            ${options.map(
              (option) => html`
                <option value=${option.ref} ?selected=${selectValue === option.ref}>
                  ${option.label}
                </option>
              `,
            )}
          </select>
        </label>

        <button
          type="button"
          class="btn btn--sm"
          ?disabled=${disabled || testState.testing || !props.connected}
          @click=${() => void handleTest()}
        >
          ${testState.testing
            ? t("configModels.testingDefaultModel")
            : t("configModels.testDefaultModel")}
        </button>
      </div>

      ${primaryRef
        ? html`<div class="cfg-models-default__current">
            ${t("configModels.currentModelInfo", { model: primaryRef })}
          </div>`
        : html`<div class="cfg-models-default__current cfg-models-default__current--muted">
            ${t("configModels.noDefaultModel")}
          </div>`}
      ${testState.message
        ? html`<div
            class="callout ${testState.tone === "success"
              ? "success"
              : testState.tone === "danger"
                ? "danger"
                : "info"}"
          >
            ${testState.message}
          </div>`
        : nothing}
    </section>
  `;
}

export function renderModelsConfigSection(props: ConfigFormProps): ReturnType<typeof html> {
  const rootSchema = props.schema;
  if (!rootSchema?.properties?.models) {
    return html`<div class="muted">${t("configModels.schemaUnavailable")}</div>`;
  }

  const modelsSchema = rootSchema.properties.models;
  const modelsValue = asRecord(props.value?.models) ?? {};
  const providersValue = asRecord(modelsValue.providers) ?? {};
  const providerNode = providerSchema(modelsSchema);
  const modelNode = modelItemSchema(providerNode);
  const ctx: RenderCtx = { ...props, uiHints: localizeModelsHints(props.uiHints) };
  const topLevelProps = modelsSchema.properties ?? {};
  const generalKeys = Object.keys(topLevelProps).filter((key) => key !== "providers");

  const providerEntries = Object.entries(providersValue).toSorted(([a], [b]) => a.localeCompare(b));

  return html`
    <div class="config-form config-form--modern cfg-models-section">
      ${renderDefaultModelPicker(props)}
      ${generalKeys.length > 0
        ? html`
            <section class="cfg-models-general card">
              <div class="cfg-models-general__title">${t("configModels.generalTitle")}</div>
              <div class="cfg-fields">
                ${generalKeys.map((key) =>
                  renderField(ctx, {
                    schema: topLevelProps[key]!,
                    value: modelsValue[key],
                    path: ["models", key],
                  }),
                )}
              </div>
            </section>
          `
        : nothing}

      <section class="cfg-models-providers card">
        <div class="cfg-models-providers__header">
          <div>
            <div class="cfg-models-providers__title">${t("configModels.providersTitle")}</div>
            <div class="cfg-models-providers__subtitle">${t("configModels.providersSubtitle")}</div>
          </div>
          <button
            type="button"
            class="btn btn--sm"
            ?disabled=${props.disabled || !providerNode}
            @click=${() => {
              if (!providerNode) {
                return;
              }
              const nextProviders = { ...providersValue };
              let index = 1;
              let providerId = `provider-${index}`;
              while (providerId in nextProviders) {
                index += 1;
                providerId = `provider-${index}`;
              }
              nextProviders[providerId] = defaultValue(providerNode);
              props.onPatch(["models", "providers"], nextProviders);
            }}
          >
            ${t("configModels.addProvider")}
          </button>
        </div>

        ${providerEntries.length === 0
          ? html`<div class="cfg-models-providers__empty">${t("configModels.emptyProviders")}</div>`
          : html`
              <div class="cfg-models-providers__list">
                ${providerEntries.map(([providerId, providerRaw]) => {
                  const provider = asRecord(providerRaw) ?? {};
                  if (!providerNode) {
                    return nothing;
                  }
                  return renderProviderCard(ctx, {
                    providerId,
                    provider,
                    providerSchema: providerNode,
                    modelSchema: modelNode,
                    providersValue,
                    path: ["models", "providers", providerId],
                  });
                })}
              </div>
            `}
      </section>
    </div>
  `;
}

export function getModelsSectionMeta(): { label: string; description: string } {
  return {
    label: t("configModels.sectionTitle"),
    description: t("configModels.sectionDescription"),
  };
}
