/**
 * Live probes for OpenAI-compatible custom provider endpoints.
 *
 * Shared by onboarding and Control UI so verification behavior stays aligned.
 */
import { fetchWithTimeout } from "../utils/fetch-timeout.js";
import { buildOpenAiVerificationProbeRequest } from "./onboard-custom-config.js";

const VERIFY_TIMEOUT_MS = 30_000;

type VerificationResult = {
  ok: boolean;
  status?: number;
  error?: unknown;
};

export type OpenAiCompatibleProbeResult =
  | { ok: true; baseUrl: string; endpoint: string }
  | { ok: false; error: string; status?: number };

/** Trims trailing slashes while preserving an optional /v1 suffix. */
export function normalizeCustomProviderBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/** Returns base URL variants to try for OpenAI-compatible chat/completions probes. */
export function listOpenAiCompatibleBaseUrlCandidates(baseUrl: string): string[] {
  const normalized = normalizeCustomProviderBaseUrl(baseUrl);
  if (!normalized) {
    return [];
  }
  const candidates = [normalized];
  if (/\/v1$/i.test(normalized)) {
    const withoutV1 = normalized.replace(/\/v1$/i, "");
    if (withoutV1) {
      candidates.push(withoutV1);
    }
  } else {
    candidates.push(`${normalized}/v1`);
  }
  return [...new Set(candidates)];
}

function formatVerificationError(error: unknown): string {
  if (!error) {
    return "unknown error";
  }
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return "unknown error";
  }
}

function isJsonVerificationResponse(res: Response): boolean {
  const contentType =
    typeof res.headers?.get === "function" ? (res.headers.get("content-type") ?? "") : "";
  if (!contentType.trim()) {
    return true;
  }
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return (
    mediaType === "application/json" || (mediaType !== undefined && mediaType.endsWith("+json"))
  );
}

async function requestVerification(params: {
  endpoint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}): Promise<VerificationResult> {
  let res: Response | undefined;
  try {
    res = await fetchWithTimeout(
      params.endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...params.headers,
        },
        body: JSON.stringify(params.body),
      },
      VERIFY_TIMEOUT_MS,
    );
    if (res.ok && !isJsonVerificationResponse(res)) {
      const contentType = res.headers.get("content-type") || "missing content-type";
      return {
        ok: false,
        error: `Verification returned ${contentType} instead of JSON. Check the provider base URL; OpenAI-compatible endpoints usually need a /v1 path prefix.`,
      };
    }
    return { ok: res.ok, status: res.status, ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    await res?.body?.cancel().catch(() => undefined);
  }
}

/** Probes an OpenAI-compatible endpoint, trying both /v1 and non-/v1 base URLs. */
export async function probeOpenAiCompatibleCustomApi(params: {
  baseUrl: string;
  apiKey: string;
  modelId: string;
}): Promise<OpenAiCompatibleProbeResult> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    return { ok: false, error: "API key is required for connectivity test." };
  }
  const modelId = params.modelId.trim();
  if (!modelId) {
    return { ok: false, error: "Model ID is required for connectivity test." };
  }
  if (!URL.canParse(params.baseUrl.trim())) {
    return { ok: false, error: "Base URL must be a valid URL." };
  }

  let lastError = "Connectivity test failed.";
  let lastStatus: number | undefined;

  for (const candidateBaseUrl of listOpenAiCompatibleBaseUrlCandidates(params.baseUrl)) {
    const request = buildOpenAiVerificationProbeRequest({
      baseUrl: candidateBaseUrl,
      apiKey,
      modelId,
    });
    const result = await requestVerification(request);
    if (result.ok) {
      return { ok: true, baseUrl: candidateBaseUrl, endpoint: request.endpoint };
    }
    lastStatus = result.status;
    lastError =
      result.error !== undefined
        ? formatVerificationError(result.error)
        : `HTTP ${result.status ?? "error"}`;
  }

  return { ok: false, error: lastError, status: lastStatus };
}
