import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api } from '../lib/api';
import { OpenRouterModelSelect } from './OpenRouterModelSelect';
import { OPENROUTER_KEY_MESSAGES } from './OpenRouterStatusPanel';
import type { ApiKeyStatus, AppSettings, OpenRouterKeyCheck } from '../../shared/types';

interface OpenRouterSettingsProps {
  settings: AppSettings;
  onChange: (updates: Partial<AppSettings>) => void;
}

const buttonClass =
  'px-3 py-2 bg-navy-700 hover:bg-navy-600 text-white rounded-lg text-sm transition-colors disabled:opacity-50 flex items-center gap-1.5';

export function OpenRouterSettings({ settings, onChange }: OpenRouterSettingsProps) {
  const [status, setStatus] = useState<ApiKeyStatus | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<OpenRouterKeyCheck | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getOpenRouterKeyStatus().then(setStatus).catch(() => setStatus({ configured: false, last4: null }));
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setTest(null);
    try {
      await action();
    } catch (err) {
      // Electron prefixes errors that cross IPC; the user only needs the last part.
      const message = err instanceof Error ? err.message : String(err);
      setError(message.replace(/^Error invoking remote method '[^']*': (Error: )?/, ''));
    } finally {
      setBusy(false);
    }
  };

  const save = () => run(async () => {
    setStatus(await api.setOpenRouterKey(draft));
    setDraft('');
    setTest(await api.testOpenRouterKey());
  });
  const testKey = () => run(async () => setTest(await api.testOpenRouterKey()));
  const remove = () => run(async () => setStatus(await api.clearOpenRouterKey()));

  return (
    <>
      <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg p-3">
        The text of your transcripts, including what you say in meetings, is sent to OpenRouter and to the
        company running the model you choose. Audio stays on this computer. OpenRouter bills usage to your account.
      </p>

      <div>
        <label htmlFor="openrouter-key" className="block text-slate-300 text-sm mb-1.5">OpenRouter API key</label>
        <div className="flex gap-2">
          <input
            id="openrouter-key"
            type="password"
            autoComplete="off"
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && draft.trim() && !busy) save(); }}
            placeholder={status?.configured ? `Saved${status.last4 ? ` (ends in ${status.last4})` : ''}` : 'sk-or-...'}
            className="flex-1 min-w-0 px-3 py-2 bg-navy-900 border border-navy-700 rounded-lg text-white text-sm"
          />
          {(draft.trim() || !status?.configured) ? (
            <button type="button" onClick={save} disabled={busy || !draft.trim()} className={buttonClass}>
              {busy && <Loader2 size={14} className="animate-spin" />}
              Save
            </button>
          ) : (
            <>
              <button type="button" onClick={testKey} disabled={busy} className={buttonClass}>
                {busy && <Loader2 size={14} className="animate-spin" />}
                Test
              </button>
              <button type="button" onClick={remove} disabled={busy} className={buttonClass}>Remove</button>
            </>
          )}
        </div>
        <p className="mt-1.5 text-xs">
          {error
            ? <span className="text-red-400">{error}</span>
            : test
              ? <span className={test === 'ok' ? 'text-emerald-400' : 'text-red-400'}>{OPENROUTER_KEY_MESSAGES[test]}</span>
              : <span className="text-slate-500">Create one at openrouter.ai/keys. It is stored encrypted on this computer.</span>}
        </p>
      </div>

      <div>
        <p className="text-slate-300 text-sm mb-1.5">OpenRouter model</p>
        <OpenRouterModelSelect
          value={settings.openrouterModel}
          onChange={openrouterModel => onChange({ openrouterModel })}
        />
      </div>

      <label className="flex items-start gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={settings.openrouterPrivateOnly}
          onChange={e => onChange({ openrouterPrivateOnly: e.target.checked })}
          className="mt-0.5 accent-blue-500"
        />
        <div>
          <p className="text-sm text-white">Only use providers that don't collect my data</p>
          <p className="text-xs text-slate-400">
            Some models, especially free ones, are unavailable with this on.
          </p>
        </div>
      </label>
    </>
  );
}
