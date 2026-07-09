// Models gateway methods expose model catalog browse results without triggering
// auth probes or fresh provider discovery on each request.
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateModelsListParams,
  validateModelsProbeCustomParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { probeOpenAiCompatibleCustomApi } from "../../commands/custom-api-probe.js";
import { readConfigFileSnapshot } from "../../config/io.js";
import { REDACTED_SENTINEL } from "../../config/redact-snapshot.js";
import { buildModelsListResult } from "./models-list-result.js";
import type { GatewayRequestHandlers } from "./types.js";

export { buildModelsListResult };

function normalizeProbeProviderId(value: string): string {
  return value.trim().toLowerCase();
}

async function resolveProbeApiKey(params: {
  apiKey?: string;
  providerId?: string;
  getRuntimeConfig: () => { models?: { providers?: Record<string, { apiKey?: unknown }> } };
}): Promise<string | null> {
  const submitted = params.apiKey?.trim();
  if (submitted) {
    return submitted;
  }
  const providerId = params.providerId?.trim();
  if (!providerId) {
    return null;
  }
  const normalizedId = normalizeProbeProviderId(providerId);
  const runtimeKey = params.getRuntimeConfig().models?.providers?.[normalizedId]?.apiKey;
  if (typeof runtimeKey === "string" && runtimeKey && runtimeKey !== REDACTED_SENTINEL) {
    return runtimeKey;
  }
  const snapshot = await readConfigFileSnapshot();
  const diskKey = snapshot.config.models?.providers?.[normalizedId]?.apiKey;
  if (typeof diskKey === "string" && diskKey && diskKey !== REDACTED_SENTINEL) {
    return diskKey;
  }
  return null;
}

// The gateway model list is a browse API, not an auth probe. It reuses the
// current runtime catalog snapshot and applies visibility rules without doing
// extra runtime discovery on each request.
export const modelsHandlers: GatewayRequestHandlers = {
  "models.list": async ({ params, respond, context }) => {
    if (!validateModelsListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid models.list params: ${formatValidationErrors(validateModelsListParams.errors)}`,
        ),
      );
      return;
    }
    try {
      respond(true, await buildModelsListResult({ context, params }), undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
  "models.probeCustom": async ({ params, respond, context }) => {
    if (!validateModelsProbeCustomParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid models.probeCustom params: ${formatValidationErrors(validateModelsProbeCustomParams.errors)}`,
        ),
      );
      return;
    }
    const apiKey = await resolveProbeApiKey({
      apiKey: params.apiKey,
      providerId: params.providerId,
      getRuntimeConfig: context.getRuntimeConfig,
    });
    if (!apiKey) {
      respond(true, { ok: false, error: "API key is required." }, undefined);
      return;
    }
    try {
      const result = await probeOpenAiCompatibleCustomApi({
        baseUrl: params.baseUrl,
        apiKey,
        modelId: params.modelId,
      });
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
