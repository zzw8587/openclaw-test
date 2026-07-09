// Control UI view renders custom OpenAI-compatible model provider setup.
import { html, nothing } from "lit";
import { t } from "../../i18n/index.ts";
import type { CustomProviderForm, CustomProviderSummary } from "../controllers/model-config.ts";

export type ModelConfigViewProps = {
  connected: boolean;
  configLoading: boolean;
  configDirty: boolean;
  configSaving: boolean;
  configApplying: boolean;
  form: CustomProviderForm;
  providers: CustomProviderSummary[];
  selectedProviderId: string | null;
  error: string | null;
  successMessage: string | null;
  testing: boolean;
  testMessage: string | null;
  testTone: "success" | "danger" | "info" | null;
  onFormChange: (patch: Partial<CustomProviderForm>) => void;
  onSelectProvider: (providerId: string) => void;
  onNewProvider: () => void;
  onSetDefault: (providerId: string, modelId: string) => void;
  onDeleteProvider: (providerId: string) => void;
  onTest: () => void;
  onSave: () => void;
};

function renderProviderRow(props: ModelConfigViewProps, provider: CustomProviderSummary) {
  const selected = props.selectedProviderId === provider.providerId;
  const actionDisabled =
    !props.connected || props.configLoading || props.configSaving || props.configApplying;

  return html`
    <article class="model-config-provider ${selected ? "model-config-provider--active" : ""}">
      <button
        type="button"
        class="model-config-provider__body"
        @click=${() => props.onSelectProvider(provider.providerId)}
      >
        <div class="model-config-provider__title">
          <span>${provider.providerId}</span>
          ${provider.isDefault
            ? html`<span class="pill pill--sm pill--ok">${t("modelConfig.defaultBadge")}</span>`
            : nothing}
        </div>
        <div class="model-config-provider__meta">
          <span>${provider.modelId}</span>
          <span>${provider.baseUrl}</span>
        </div>
        <div class="model-config-provider__status">
          ${provider.hasApiKey
            ? html`<span class="pill pill--sm pill--ok">${t("modelConfig.apiKeyConfigured")}</span>`
            : html`<span class="pill pill--sm">${t("modelConfig.apiKeyMissing")}</span>`}
        </div>
      </button>
      <div class="model-config-provider__actions">
        ${provider.isDefault
          ? nothing
          : html`
              <button
                class="btn btn--sm"
                type="button"
                ?disabled=${actionDisabled}
                @click=${(event: Event) => {
                  event.stopPropagation();
                  props.onSetDefault(provider.providerId, provider.modelId);
                }}
              >
                ${t("modelConfig.setDefault")}
              </button>
            `}
        <button
          class="btn btn--sm danger"
          type="button"
          ?disabled=${actionDisabled}
          @click=${(event: Event) => {
            event.stopPropagation();
            props.onDeleteProvider(provider.providerId);
          }}
        >
          ${t("modelConfig.deleteProvider")}
        </button>
      </div>
    </article>
  `;
}

export function renderModelConfig(props: ModelConfigViewProps) {
  const saveDisabled =
    !props.connected ||
    props.configLoading ||
    props.configSaving ||
    props.configApplying ||
    !props.form.providerId.trim() ||
    !props.form.modelName.trim() ||
    !props.form.baseUrl.trim();

  const testDisabled =
    !props.connected ||
    props.configLoading ||
    props.testing ||
    !props.form.modelName.trim() ||
    !props.form.baseUrl.trim() ||
    (!props.form.apiKey.trim() && !props.form.hasStoredApiKey);

  const apiKeyPlaceholder =
    props.form.hasStoredApiKey && !props.form.apiKey.trim()
      ? t("modelConfig.apiKeyStoredPlaceholder")
      : t("modelConfig.apiKeyPlaceholder");

  const selectedProvider = props.providers.find(
    (provider) => provider.providerId === props.selectedProviderId,
  );
  const canSetDefaultFromForm =
    selectedProvider &&
    !selectedProvider.isDefault &&
    props.form.providerId.trim() === selectedProvider.providerId;

  const formActionDisabled =
    !props.connected || props.configLoading || props.configSaving || props.configApplying;

  return html`
    <section class="model-config-page">
      <section class="card model-config-intro">
        <div>
          <div class="card-title">${t("modelConfig.introTitle")}</div>
          <div class="card-sub">${t("modelConfig.introSubtitle")}</div>
        </div>
        <div class="model-config-intro__hint">${t("modelConfig.persistenceHint")}</div>
      </section>

      ${props.error ? html`<div class="callout danger">${props.error}</div>` : nothing}
      ${props.successMessage
        ? html`<div class="callout success">${props.successMessage}</div>`
        : nothing}
      ${props.testMessage
        ? html`<div
            class="callout ${props.testTone === "success"
              ? "success"
              : props.testTone === "danger"
                ? "danger"
                : "info"}"
          >
            ${props.testMessage}
          </div>`
        : nothing}

      <div class="model-config-layout">
        <section class="card model-config-list">
          <div class="model-config-list__header">
            <div>
              <div class="card-title">${t("modelConfig.savedProvidersTitle")}</div>
              <div class="card-sub">${t("modelConfig.savedProvidersSubtitle")}</div>
            </div>
            <button class="btn btn--sm" type="button" @click=${props.onNewProvider}>
              ${t("modelConfig.newProvider")}
            </button>
          </div>
          ${props.providers.length
            ? html`<div class="model-config-list__rows">
                ${props.providers.map((provider) => renderProviderRow(props, provider))}
              </div>`
            : html`<div class="data-table-empty-state">${t("modelConfig.emptyProviders")}</div>`}
        </section>

        <section class="card model-config-form-card">
          <div class="model-config-form-card__header">
            <div>
              <div class="card-title">${t("modelConfig.formTitle")}</div>
              <div class="card-sub">${t("modelConfig.formSubtitle")}</div>
            </div>
          </div>

          <div class="form-grid model-config-form">
            <label class="field">
              <span>${t("modelConfig.providerIdLabel")}</span>
              <input
                type="text"
                .value=${props.form.providerId}
                placeholder=${t("modelConfig.providerIdPlaceholder")}
                @input=${(event: Event) =>
                  props.onFormChange({
                    providerId: (event.target as HTMLInputElement).value,
                  })}
              />
              <small>${t("modelConfig.providerIdHelp")}</small>
            </label>

            <label class="field">
              <span>${t("modelConfig.modelNameLabel")}</span>
              <input
                type="text"
                .value=${props.form.modelName}
                placeholder=${t("modelConfig.modelNamePlaceholder")}
                @input=${(event: Event) =>
                  props.onFormChange({
                    modelName: (event.target as HTMLInputElement).value,
                  })}
              />
              <small>${t("modelConfig.modelNameHelp")}</small>
            </label>

            <label class="field full">
              <span>${t("modelConfig.baseUrlLabel")}</span>
              <input
                type="url"
                .value=${props.form.baseUrl}
                placeholder=${t("modelConfig.baseUrlPlaceholder")}
                @input=${(event: Event) =>
                  props.onFormChange({
                    baseUrl: (event.target as HTMLInputElement).value,
                  })}
              />
              <small>${t("modelConfig.baseUrlHelp")}</small>
            </label>

            <label class="field full">
              <span>${t("modelConfig.apiKeyLabel")}</span>
              <input
                type="password"
                autocomplete="off"
                .value=${props.form.apiKey}
                placeholder=${apiKeyPlaceholder}
                @input=${(event: Event) => {
                  const apiKey = (event.target as HTMLInputElement).value;
                  props.onFormChange({
                    apiKey,
                    hasStoredApiKey: apiKey.length > 0 ? false : props.form.hasStoredApiKey,
                  });
                }}
              />
              <small>
                ${props.form.hasStoredApiKey && !props.form.apiKey.trim()
                  ? t("modelConfig.apiKeyStoredHelp")
                  : t("modelConfig.apiKeyHelp")}
              </small>
            </label>
          </div>

          <div class="model-config-form-card__actions">
            ${canSetDefaultFromForm
              ? html`
                  <button
                    class="btn btn--sm"
                    type="button"
                    ?disabled=${formActionDisabled}
                    @click=${() =>
                      props.onSetDefault(selectedProvider.providerId, props.form.modelName.trim())}
                  >
                    ${t("modelConfig.setDefault")}
                  </button>
                `
              : nothing}
            <button
              class="btn btn--sm"
              type="button"
              ?disabled=${testDisabled}
              @click=${props.onTest}
            >
              ${props.testing ? t("modelConfig.testing") : t("modelConfig.testConnection")}
            </button>
            <button
              class="btn btn--sm primary"
              type="button"
              ?disabled=${saveDisabled}
              @click=${props.onSave}
            >
              ${props.configSaving || props.configApplying
                ? t("modelConfig.saving")
                : t("modelConfig.saveAndApply")}
            </button>
            ${props.configDirty
              ? html`<span class="pill pill--sm">${t("modelConfig.unsavedChanges")}</span>`
              : nothing}
          </div>
        </section>
      </div>
    </section>
  `;
}
