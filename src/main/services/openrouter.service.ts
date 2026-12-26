import {
  buildChatBody,
  errorFrom,
  readChatContent,
  toOpenRouterModels,
  type RawOpenRouterModel,
} from '../../shared/openrouter';
import { LlmError } from '../../shared/llm';
import { getSettings } from './settings.service';
import { getOpenRouterKey } from './secrets.service';
import type { OpenRouterKeyCheck, OpenRouterModel, OpenRouterStatus } from '../../shared/types';

const BASE_URL = 'https://openrouter.ai/api/v1';
const CHAT_TIMEOUT_MS = 180_000;
const LOOKUP_TIMEOUT_MS = 15_000;
const MODELS_TTL_MS = 60 * 60_000;

let modelCache: { models: OpenRouterModel[]; at: number } | null = null;

/** Fetches JSON, turning every kind of failure into an LlmError with a reason. */
async function request<T>(path: string, init: RequestInit, timeoutMs: number): Promise<T> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${BASE_URL}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  } catch (error) {
    throw new LlmError('network', error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    throw errorFrom(response.status, (body as { error?: { message?: string } } | null)?.error, response.headers);
  }
  if (body === null || typeof body !== 'object') {
    throw new LlmError('network', 'OpenRouter returned an unreadable response');
  }
  return body as T;
}

/** Models usable for analysis. The list is public, so this works without a key. */
export async function listModels(): Promise<OpenRouterModel[]> {
  if (modelCache && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache.models;
  const { data } = await request<{ data?: RawOpenRouterModel[] }>('/models', {}, LOOKUP_TIMEOUT_MS);
  if (!Array.isArray(data)) throw new LlmError('network', 'OpenRouter returned an unreadable model list');
  const models = toOpenRouterModels(data);
  modelCache = { models, at: Date.now() };
  return models;
}

export async function checkKey(): Promise<OpenRouterKeyCheck> {
  const key = await getOpenRouterKey();
  if (!key) return 'missing';
  try {
    await request('/key', { headers: { Authorization: `Bearer ${key}` } }, LOOKUP_TIMEOUT_MS);
    return 'ok';
  } catch (error) {
    return error instanceof LlmError && error.reason === 'auth' ? 'invalid' : 'unreachable';
  }
}

export async function getOpenRouterStatus(model: string): Promise<OpenRouterStatus> {
  const [key, models] = await Promise.all([checkKey(), listModels().catch((): null => null)]);
  return {
    key,
    model,
    modelCheck: !model ? 'missing' : !models ? 'unreachable' : models.some(m => m.id === model) ? 'ok' : 'invalid',
  };
}

/** One JSON-mode call, returning the raw reply. Throws LlmError on failure. */
export async function chat(
  systemPrompt: string,
  userPrompt: string,
  modelId: string,
  maxTokens: number
): Promise<string> {
  const key = await getOpenRouterKey();
  if (!key) throw new LlmError('auth', 'No OpenRouter API key is saved');

  const model = (await listModels()).find(m => m.id === modelId);
  if (!model) throw new LlmError('model', modelId ? `OpenRouter does not offer ${modelId}` : 'No OpenRouter model is chosen');

  const { openrouterPrivateOnly } = await getSettings();
  const body = buildChatBody({ model, systemPrompt, userPrompt, maxTokens, privateOnly: openrouterPrivateOnly });

  return readChatContent(await request('/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, CHAT_TIMEOUT_MS));
}
