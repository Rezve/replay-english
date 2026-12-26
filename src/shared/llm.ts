import type { LlmProvider, SentenceFailureReason } from './types';

/**
 * Why a call failed, so callers can tell "analysed, nothing wrong" apart from
 * "never actually analysed". Returning [] for both is what used to let a dead
 * Ollama produce a flawless-looking report.
 */
export type LlmFailureReason = SentenceFailureReason;

/**
 * The engine and model a run uses. Resolved once at the start of a run and
 * passed down, so changing the setting midway cannot send one engine's model
 * name to the other.
 */
export interface LlmTarget {
  provider: LlmProvider;
  model: string;
}

/** A failure whose reason is already known, rather than guessed from its message. */
export class LlmError extends Error {
  constructor(
    readonly reason: LlmFailureReason,
    message: string,
    /** How long the server asked us to wait; null when retrying is pointless. */
    readonly retryAfterMs?: number | null
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export function isRetryable(reason: LlmFailureReason): boolean {
  return reason === 'network' || reason === 'parse' || reason === 'rate_limit';
}

/**
 * Failures that will hit every later call in the run too, so the run should
 * stop asking. A rate limit only gets here once its retries have run out.
 */
export function stopsRun(reason: LlmFailureReason): boolean {
  return reason === 'auth' || reason === 'credits' || reason === 'model' || reason === 'rate_limit';
}

/** What to tell the user, naming the engine they are actually using. */
export function failureMessage(reason: LlmFailureReason, provider: LlmProvider): string {
  const cloud = provider === 'openrouter';
  switch (reason) {
    case 'model':
      return cloud
        ? 'The chosen OpenRouter model is not available, or no provider for it fits your privacy setting. Choose another model in Settings, then re-run.'
        : 'The selected Ollama model is not available. Pull it, then re-run.';
    case 'network':
      return cloud
        ? 'Could not get a response from OpenRouter. Check your internet connection, then re-run.'
        : 'Could not reach Ollama. Check that it is running, then re-run.';
    case 'parse':
      return 'The model returned a response that could not be read. Re-running usually fixes this.';
    case 'auth':
      return 'OpenRouter did not accept your API key. Check it in Settings, then re-run.';
    case 'credits':
      return 'Your OpenRouter account or key is out of credits. Add credits, then re-run.';
    case 'rate_limit':
      return 'OpenRouter is limiting your requests. Wait a while or choose another model, then re-run.';
    case 'blocked':
      return 'OpenRouter refused this request. Your account settings or the model\'s content filter may be blocking it.';
    case 'cancelled':
      return 'Analysis was stopped before this finished.';
  }
}

/** A few words explaining why one sentence was not checked. */
export const FAILURE_LABELS: Record<LlmFailureReason, string> = {
  model: 'model not available',
  network: 'no response from the analysis engine',
  parse: 'unreadable response',
  auth: 'API key not accepted',
  credits: 'out of OpenRouter credits',
  rate_limit: 'too many requests',
  blocked: 'request refused',
  cancelled: 'stopped',
};

/**
 * Parses a model's JSON reply, tolerating the Markdown fence some models add
 * even in JSON mode. Anything but an object is an error: treating it as an
 * empty result would read as "nothing wrong".
 */
export function parseJsonReply<T>(content: string): T {
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(content);
  const parsed: unknown = JSON.parse(fenced ? fenced[1] : content);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Model reply was not a JSON object');
  }
  return parsed as T;
}
