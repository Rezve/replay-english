import { safeStorage } from 'electron';
import { eq } from 'drizzle-orm';
import { getDb } from '../db/connection';
import * as schema from '../db/schema';
import type { ApiKeyStatus } from '../../shared/types';

/**
 * The OpenRouter key, encrypted by the OS keychain. It shares the settings
 * table but is deliberately not an AppSettings field: the renderer reads and
 * writes that whole object, and the key must never reach the renderer.
 */
const KEY_ROW = 'secret:openrouterApiKey';

export async function getOpenRouterKey(): Promise<string | null> {
  const row = await getDb().select().from(schema.settings).where(eq(schema.settings.key, KEY_ROW)).get();
  if (!row) return null;
  try {
    return safeStorage.decryptString(Buffer.from(row.value, 'base64'));
  } catch {
    // Encrypted under another OS account or a reset keychain: ask for it again.
    console.warn('The stored OpenRouter key could not be decrypted.');
    return null;
  }
}

export async function setOpenRouterKey(raw: string): Promise<void> {
  const key = raw.trim();
  // It is sent as an HTTP header, which only takes printable ASCII.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error('That does not look like an API key.');
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('This computer has no secure storage available, so the key was not saved. On Linux, install and unlock a keyring such as gnome-keyring.');
  }
  const value = safeStorage.encryptString(key).toString('base64');
  await getDb().insert(schema.settings)
    .values({ key: KEY_ROW, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

export async function clearOpenRouterKey(): Promise<void> {
  await getDb().delete(schema.settings).where(eq(schema.settings.key, KEY_ROW));
}

/** All the renderer may know about the key. */
export async function getOpenRouterKeyStatus(): Promise<ApiKeyStatus> {
  const key = await getOpenRouterKey();
  return { configured: key !== null, last4: key && key.length > 8 ? key.slice(-4) : null };
}
