import { LlmError, type LlmFailureReason } from './llm';
import type { OpenRouterModel } from './types';

/** Longest wait we honour before giving up and reporting the rate limit. */
export const MAX_RETRY_WAIT_MS = 30_000;

/** Room for the thinking of models that cannot turn it off, on top of the answer. */
const REASONING_HEADROOM_TOKENS = 8192;

// --- model list ---

/** The parts of an entry in OpenRouter's /models response that we read. */
export interface RawOpenRouterModel {
  id: string;
  name?: string;
  context_length?: number | null;
  architecture?: { output_modalities?: string[] };
  pricing?: { prompt?: string; completion?: string };
  top_provider?: { max_completion_tokens?: number | null };
  supported_parameters?: string[];
  reasoning?: {
    mandatory?: boolean;
    default_enabled?: boolean;
    supported_efforts?: string[] | null;
  } | null;
}

/** USD per token as a string → USD per million; null when the price varies. */
function perMillion(raw: string | undefined): number | null {
  const value = parseFloat(raw ?? '');
  return Number.isFinite(value) && value >= 0 ? value * 1_000_000 : null;
}

/** Keeps only models that can do this job: text output, with a JSON mode. */
export function toOpenRouterModels(raw: RawOpenRouterModel[]): OpenRouterModel[] {
  return raw
    .filter(m =>
      m.supported_parameters?.includes('response_format') &&
      (m.architecture?.output_modalities ?? ['text']).includes('text'))
    .map(m => {
      const params = m.supported_parameters ?? [];
      return {
        id: m.id,
        name: m.name ?? m.id,
        contextLength: m.context_length ?? null,
        promptPrice: perMillion(m.pricing?.prompt),
        completionPrice: perMillion(m.pricing?.completion),
        maxCompletionTokens: m.top_provider?.max_completion_tokens ?? null,
        supportsTemperature: params.includes('temperature'),
        maxTokensParam: params.includes('max_tokens') || !params.includes('max_completion_tokens')
          ? 'max_tokens' as const
          : 'max_completion_tokens' as const,
        reasoning: m.reasoning
          ? {
              mandatory: m.reasoning.mandatory ?? false,
              efforts: m.reasoning.supported_efforts ?? null,
            }
          : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function isFreeModel(model: OpenRouterModel): boolean {
  return model.promptPrice === 0 && model.completionPrice === 0;
}

export function filterModels(models: OpenRouterModel[], query: string, freeOnly: boolean): OpenRouterModel[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter(m => {
    if (freeOnly && !isFreeModel(m)) return false;
    const haystack = `${m.name} ${m.id}`.toLowerCase();
    return words.every(w => haystack.includes(w));
  });
}

function formatUsd(value: number): string {
  // Cheap models cost fractions of a cent per million; don't round them to $0.00.
  return `$${value !== 0 && value < 0.1 ? value.toPrecision(2) : value.toFixed(2)}`;
}

/** "$0.30 in / $1.20 out per 1M tokens" */
export function formatPrice(model: OpenRouterModel): string {
  if (isFreeModel(model)) return 'Free';
  if (model.promptPrice === null || model.completionPrice === null) return 'Price varies';
  return `${formatUsd(model.promptPrice)} in / ${formatUsd(model.completionPrice)} out per 1M tokens`;
}

export function formatContext(tokens: number | null): string | null {
  if (!tokens) return null;
  return tokens >= 1_000_000
    ? `${Math.round(tokens / 100_000) / 10}M context`
    : `${Math.round(tokens / 1000)}K context`;
}

// --- request ---

export interface ChatRequest {
  model: OpenRouterModel;
  systemPrompt: string;
  userPrompt: string;
  /** Tokens the answer itself may use. */
  maxTokens: number;
  privateOnly: boolean;
}

/**
 * Thinking counts against the token limit, so a small limit can be used up
 * before any answer appears. Turn it off where the model allows; otherwise ask
 * for as little as possible and leave it room.
 */
function reasoningOptions(model: OpenRouterModel): { reasoning?: object; headroom: number } {
  if (!model.reasoning) return { headroom: 0 };
  const { mandatory, efforts } = model.reasoning;
  if (!mandatory) {
    return { reasoning: efforts?.includes('none') ? { effort: 'none' } : { enabled: false }, headroom: 0 };
  }
  // Listed from most to least effort.
  const lowest = efforts?.filter(e => e !== 'none').at(-1);
  return {
    reasoning: lowest ? { effort: lowest, exclude: true } : undefined,
    headroom: REASONING_HEADROOM_TOKENS,
  };
}

export function buildChatBody(request: ChatRequest): Record<string, unknown> {
  const { model } = request;
  const { reasoning, headroom } = reasoningOptions(model);
  const limit = Math.min(request.maxTokens + headroom, model.maxCompletionTokens ?? Infinity);

  return {
    model: model.id,
    messages: [
      { role: 'system', content: request.systemPrompt },
      { role: 'user', content: request.userPrompt },
    ],
    response_format: { type: 'json_object' },
    [model.maxTokensParam]: limit,
    ...(model.supportsTemperature ? { temperature: 0.3 } : {}),
    ...(reasoning ? { reasoning } : {}),
    provider: {
      // Otherwise a provider without JSON mode may take the request and ignore it.
      require_parameters: true,
      ...(request.privateOnly ? { data_collection: 'deny' } : {}),
    },
  };
}

// --- response ---

interface ErrorBody {
  code?: number | string;
  message?: string;
}

function reasonForStatus(status: number, message: string, hasRetryAfter: boolean): LlmFailureReason {
  switch (status) {
    case 401:
      return 'auth';
    case 402:
      // With Retry-After this is a temporary cap on requests in flight.
      return hasRetryAfter ? 'rate_limit' : 'credits';
    case 403:
      // A key's own spending cap is also reported as 403.
      return /limit|budget|credit/i.test(message) ? 'credits' : 'blocked';
    case 429:
      return 'rate_limit';
    case 400:
    case 404:
    case 413:
    case 422:
      return 'model';
    default:
      return 'network';
  }
}

/**
 * How long to wait before retrying: undefined when the server did not say, null
 * when it said not to, or asked for longer than is worth holding a run open.
 */
export function retryWait(headers: Headers, now = Date.now()): number | null | undefined {
  if (headers.get('x-should-retry') === 'false') return null;
  const cap = (ms: number) => (ms > MAX_RETRY_WAIT_MS ? null : Math.max(0, ms));

  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now;
    if (Number.isFinite(ms)) return cap(ms);
  }
  const reset = Number(headers.get('x-ratelimit-reset') ?? NaN);
  return Number.isFinite(reset) ? cap(reset - now) : undefined;
}

export function errorFrom(status: number, error: ErrorBody | undefined, headers?: Headers): LlmError {
  const message = error?.message || `OpenRouter returned status ${status}`;
  const reason = reasonForStatus(status, message, headers?.has('retry-after') ?? false);
  return new LlmError(reason, message, headers ? retryWait(headers) : undefined);
}

interface ChatResponse {
  error?: ErrorBody;
  choices?: {
    finish_reason?: string | null;
    error?: ErrorBody;
    message?: { content?: string | null };
  }[];
}

/** The reply text. Errors also arrive inside a 200, sometimes with partial text. */
export function readChatContent(body: ChatResponse): string {
  const choice = body.choices?.[0];
  const error = body.error ?? choice?.error;
  if (error) throw errorFrom(Number(error.code) || 502, error);
  if (choice?.finish_reason === 'error') throw new LlmError('network', 'The provider failed partway through');
  if (choice?.finish_reason === 'content_filter') throw new LlmError('blocked', 'Stopped by a content filter');
  if (choice?.finish_reason === 'length') throw new LlmError('parse', 'The reply was cut off at the token limit');
  const content = choice?.message?.content;
  if (!content) throw new LlmError('parse', 'The model returned an empty reply');
  return content;
}
