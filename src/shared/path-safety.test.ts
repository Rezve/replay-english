import { describe, expect, it } from 'vitest';
import { assertSafePathSegment, isSafePathSegment } from './path-safety';
import { DEFAULT_SETTINGS } from './constants';

describe('isSafePathSegment', () => {
  it.each(['0b9f1c1e-4b0e-4a57-9a53-2f8f1d3c7a10', 'mic', 'ggml-large-v3-turbo-q5_0.bin', DEFAULT_SETTINGS.whisperModel])(
    'accepts %s', (value) => expect(isSafePathSegment(value)).toBe(true),
  );

  it.each(['', '.', '..', '../x', '..\\x', 'a/b', 'a\\b', 'C:', 'C:\\x', '/etc', 'a\0b', 'a..', 'a\n', ' ', undefined, null, 3])(
    'rejects %j', (value) => expect(isSafePathSegment(value)).toBe(false),
  );

  it('names what was invalid', () => {
    expect(() => assertSafePathSegment('..', 'meeting id')).toThrow('Invalid meeting id');
  });
});
