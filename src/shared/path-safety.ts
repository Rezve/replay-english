/**
 * Ids and file names that arrive over IPC end up in filesystem paths, including
 * a recursive delete. Only a plain name is ever legitimate: an empty string or
 * `..` would resolve to the parent folder and take every recording with it.
 */
export function isSafePathSegment(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(value) && !value.endsWith('.');
}

export function assertSafePathSegment(value: unknown, label: string): string {
  if (!isSafePathSegment(value)) throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  return value;
}
