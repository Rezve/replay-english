import React, { useEffect, useMemo, useState } from 'react';
import { Check, Loader2, Search } from 'lucide-react';
import { api } from '../lib/api';
import { filterModels, formatContext, formatPrice } from '../../shared/openrouter';
import type { OpenRouterModel } from '../../shared/types';

interface OpenRouterModelSelectProps {
  value: string;
  onChange: (model: string) => void;
}

/** Searchable picker: OpenRouter lists several hundred models, too many for a <select>. */
export function OpenRouterModelSelect({ value, onChange }: OpenRouterModelSelectProps) {
  const [models, setModels] = useState<OpenRouterModel[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(!value);
  const [query, setQuery] = useState('');
  const [freeOnly, setFreeOnly] = useState(false);

  const load = () => {
    setFailed(false);
    api.listOpenRouterModels().then(setModels).catch(() => setFailed(true));
  };
  useEffect(load, []);

  const matches = useMemo(
    () => filterModels(models ?? [], query, freeOnly),
    [models, query, freeOnly]
  );
  const current = models?.find(m => m.id === value);

  const details = (m: OpenRouterModel) =>
    [formatPrice(m), formatContext(m.contextLength)].filter(Boolean).join(' · ');

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
        className="w-full flex items-center justify-between gap-3 px-3 py-2 bg-navy-900 border border-navy-700 hover:border-navy-600 rounded-lg text-left transition-colors"
      >
        <span className="min-w-0">
          <span className={`block text-sm truncate ${value ? 'text-white' : 'text-slate-400'}`}>
            {current?.name ?? (value || 'No model chosen')}
          </span>
          {current && <span className="block text-xs text-slate-500">{details(current)}</span>}
        </span>
        <span className="text-xs text-blue-400 shrink-0">{open ? 'Close' : value ? 'Change' : 'Choose'}</span>
      </button>

      {value && models && !current && (
        <p className="mt-1.5 text-xs text-amber-400">
          OpenRouter no longer offers this model for analysis. Choose another one.
        </p>
      )}

      {open && (
        <div className="mt-2 border border-navy-700 rounded-lg overflow-hidden">
          <div className="flex items-center gap-3 px-3 py-2 bg-navy-900 border-b border-navy-700">
            <Search size={14} className="text-slate-500 shrink-0" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search models"
              aria-label="Search models"
              className="flex-1 min-w-0 bg-transparent text-white text-sm outline-none"
            />
            <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={freeOnly}
                onChange={e => setFreeOnly(e.target.checked)}
                className="accent-blue-500"
              />
              Free only
            </label>
          </div>

          <div className="max-h-64 overflow-y-auto bg-navy-900/50">
            {failed && (
              <p className="px-3 py-3 text-xs text-red-400">
                Could not load the model list. Check your internet connection.{' '}
                <button type="button" onClick={load} className="underline hover:text-red-300">Try again</button>
              </p>
            )}
            {!models && !failed && (
              <p className="px-3 py-3 text-xs text-slate-400 flex items-center gap-2">
                <Loader2 size={14} className="animate-spin" /> Loading models...
              </p>
            )}
            {models && matches.length === 0 && (
              <p className="px-3 py-3 text-xs text-slate-400">No models match.</p>
            )}
            {matches.map(m => (
              <button
                key={m.id}
                type="button"
                onClick={() => { onChange(m.id); setOpen(false); }}
                className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-navy-700 transition-colors"
              >
                <span className="min-w-0">
                  <span className="block text-sm text-white truncate">{m.name}</span>
                  <span className="block text-xs text-slate-500">{details(m)}</span>
                </span>
                {m.id === value && <Check size={14} className="text-blue-400 shrink-0" />}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
