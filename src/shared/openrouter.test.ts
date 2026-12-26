import { describe, expect, it } from 'vitest';
import { LlmError, failureMessage, isRetryable, parseJsonReply, stopsRun } from './llm';
import {
  buildChatBody,
  errorFrom,
  filterModels,
  formatContext,
  formatPrice,
  readChatContent,
  retryWait,
  toOpenRouterModels,
  type RawOpenRouterModel,
} from './openrouter';

const raw = (over: Partial<RawOpenRouterModel> = {}): RawOpenRouterModel => ({
  id: 'acme/one',
  name: 'Acme: One',
  context_length: 128000,
  architecture: { output_modalities: ['text'] },
  pricing: { prompt: '0.0000003', completion: '0.0000012' },
  supported_parameters: ['max_tokens', 'response_format', 'temperature'],
  ...over,
});
const model = (over?: Partial<RawOpenRouterModel>) => toOpenRouterModels([raw(over)])[0];
const body = (over?: Partial<RawOpenRouterModel>, privateOnly = true) =>
  buildChatBody({ model: model(over), systemPrompt: 's', userPrompt: 'u', maxTokens: 2048, privateOnly });

function reasonOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof LlmError ? error.reason : 'not an LlmError';
  }
  return 'did not throw';
}

describe('model list', () => {
  it('drops models without a JSON mode or text output', () => {
    expect(toOpenRouterModels([
      raw(),
      raw({ id: 'no-json', supported_parameters: ['max_tokens'] }),
      raw({ id: 'image', architecture: { output_modalities: ['image'] } }),
    ]).map(m => m.id)).toEqual(['acme/one']);
  });

  it('formats prices without rounding cheap models to zero', () => {
    expect(formatPrice(model())).toBe('$0.30 in / $1.20 out per 1M tokens');
    expect(formatPrice(model({ pricing: { prompt: '0.000000035', completion: '0.00001' } })))
      .toBe('$0.035 in / $10.00 out per 1M tokens');
    expect(formatPrice(model({ pricing: { prompt: '0', completion: '0' } }))).toBe('Free');
    expect(formatPrice(model({ pricing: { prompt: '-1', completion: '-1' } }))).toBe('Price varies');
  });

  it('formats context lengths', () => {
    expect(formatContext(128000)).toBe('128K context');
    expect(formatContext(1048576)).toBe('1M context');
    expect(formatContext(null)).toBeNull();
  });

  it('searches every word across name and id, optionally free only', () => {
    const models = toOpenRouterModels([
      raw(),
      raw({ id: 'beta/two:free', name: 'Beta: Two', pricing: { prompt: '0', completion: '0' } }),
    ]);
    expect(filterModels(models, 'one ACME', false).map(m => m.id)).toEqual(['acme/one']);
    expect(filterModels(models, '', true).map(m => m.id)).toEqual(['beta/two:free']);
  });
});

describe('request body', () => {
  it('asks for JSON and keeps data collection off by default', () => {
    expect(body()).toMatchObject({
      model: 'acme/one',
      max_tokens: 2048,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      provider: { require_parameters: true, data_collection: 'deny' },
    });
    expect(body({}, false).provider).toEqual({ require_parameters: true });
  });

  it('only sends parameters the model lists, since the rest would rule out every provider', () => {
    const sent = body({ supported_parameters: ['max_completion_tokens', 'response_format'] });
    expect(sent).toMatchObject({ max_completion_tokens: 2048 });
    expect(sent).not.toHaveProperty('max_tokens');
    expect(sent).not.toHaveProperty('temperature');
    expect(sent).not.toHaveProperty('reasoning');
  });

  it('turns thinking off where the model allows it', () => {
    expect(body({ reasoning: { supported_efforts: ['high', 'none'] } }))
      .toMatchObject({ reasoning: { effort: 'none' }, max_tokens: 2048 });
    expect(body({ reasoning: { mandatory: false } })).toMatchObject({ reasoning: { enabled: false } });
  });

  it('gives mandatory thinking its least effort and extra room, within the model limit', () => {
    const reasoning = { mandatory: true, supported_efforts: ['high', 'medium', 'low'] };
    expect(body({ reasoning })).toMatchObject({ reasoning: { effort: 'low' }, max_tokens: 10240 });
    expect(body({ reasoning, top_provider: { max_completion_tokens: 4096 } })).toMatchObject({ max_tokens: 4096 });
    expect(body({ reasoning: { mandatory: true } })).not.toHaveProperty('reasoning');
  });
});

describe('failures', () => {
  it('maps statuses to reasons', () => {
    const reason = (status: number, message = '') => errorFrom(status, { message }).reason;
    expect(reason(401)).toBe('auth');
    expect(reason(402)).toBe('credits');
    expect(reason(403, 'Flagged by moderation')).toBe('blocked');
    expect(reason(403, 'Key limit exceeded')).toBe('credits');
    expect(reason(404)).toBe('model');
    expect(reason(429)).toBe('rate_limit');
    expect(reason(503)).toBe('network');
    expect(errorFrom(402, {}, new Headers({ 'retry-after': '2' })).reason).toBe('rate_limit');
  });

  it('retries only what can fix itself, and stops the run for what cannot', () => {
    expect((['network', 'parse', 'rate_limit'] as const).every(isRetryable)).toBe(true);
    expect((['auth', 'credits', 'model', 'blocked'] as const).some(isRetryable)).toBe(false);
    expect((['auth', 'credits', 'model', 'rate_limit'] as const).every(stopsRun)).toBe(true);
    // These may be about one batch only.
    expect((['network', 'parse', 'blocked'] as const).some(stopsRun)).toBe(false);
  });

  it('honours the wait the server asks for, up to a cap', () => {
    expect(retryWait(new Headers())).toBeUndefined();
    expect(retryWait(new Headers({ 'retry-after': '3' }))).toBe(3000);
    expect(retryWait(new Headers({ 'retry-after': '3600' }))).toBeNull();
    expect(retryWait(new Headers({ 'x-should-retry': 'false', 'retry-after': '1' }))).toBeNull();
    expect(retryWait(new Headers({ 'x-ratelimit-reset': '5000' }), 1000)).toBe(4000);
  });

  it('names the engine in use', () => {
    expect(failureMessage('network', 'ollama')).toContain('Ollama');
    expect(failureMessage('network', 'openrouter')).toContain('OpenRouter');
  });
});

describe('reading a reply', () => {
  it('returns the content of a finished reply', () => {
    expect(readChatContent({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] })).toBe('{}');
  });

  it('treats errors inside a 200, cut-off and empty replies as failures', () => {
    const content = '{"mistakes": []}';
    expect(reasonOf(() => readChatContent({ error: { code: 429 } }))).toBe('rate_limit');
    expect(reasonOf(() => readChatContent({ choices: [{ error: { code: 502 }, message: { content } }] }))).toBe('network');
    expect(reasonOf(() => readChatContent({ choices: [{ finish_reason: 'error', message: { content } }] }))).toBe('network');
    expect(reasonOf(() => readChatContent({ choices: [{ finish_reason: 'length', message: { content } }] }))).toBe('parse');
    expect(reasonOf(() => readChatContent({ choices: [{ finish_reason: 'stop', message: { content: null } }] }))).toBe('parse');
    expect(reasonOf(() => readChatContent({}))).toBe('parse');
  });

  it('accepts fenced JSON but never anything other than an object', () => {
    expect(parseJsonReply('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(parseJsonReply('{"a": "```"}')).toEqual({ a: '```' });
    for (const bad of ['null', '[]', '"ok"', '{"a":']) {
      expect(() => parseJsonReply(bad)).toThrow(SyntaxError);
    }
  });
});
