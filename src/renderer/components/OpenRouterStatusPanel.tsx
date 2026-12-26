import React from 'react';
import { CheckCircle, XCircle } from 'lucide-react';
import type { OpenRouterKeyCheck, OpenRouterStatus } from '../../shared/types';

export const OPENROUTER_KEY_MESSAGES: Record<OpenRouterKeyCheck, string> = {
  ok: 'Key works.',
  missing: 'No API key saved. Add one in Settings.',
  invalid: 'OpenRouter did not accept this key.',
  unreachable: 'Could not check the key with OpenRouter. Check your internet connection.',
};

export const OPENROUTER_MODEL_MESSAGES: Record<OpenRouterStatus['modelCheck'], string> = {
  ok: 'Available',
  missing: 'No model chosen. Choose one in Settings.',
  invalid: 'This model is not available. Choose another in Settings.',
  unreachable: 'Could not check the model with OpenRouter. Check your internet connection.',
};

export const isOpenRouterReady = (status: OpenRouterStatus) =>
  status.key === 'ok' && status.modelCheck === 'ok';

/** The OpenRouter card in the model status popup. */
export function OpenRouterStatusPanel({ status }: { status: OpenRouterStatus }) {
  const ready = isOpenRouterReady(status);
  return (
    <div className={`rounded-lg p-4 ${ready ? 'bg-navy-700/50' : 'bg-red-500/5 border border-red-500/20'}`}>
      <div className="flex items-center gap-2 mb-1">
        {ready
          ? <CheckCircle size={18} className="text-green-500" />
          : <XCircle size={18} className="text-red-500" />
        }
        <span className="text-white font-medium text-sm">OpenRouter</span>
      </div>
      <div className="ml-[26px] text-xs space-y-1">
        {status.model && <p className="text-slate-400 break-all">{status.model}</p>}
        {ready && <p className="text-green-400">Ready to use</p>}
        {status.key !== 'ok' && <p className="text-orange-400">{OPENROUTER_KEY_MESSAGES[status.key]}</p>}
        {/* Offline fails both checks for one reason; say it once. */}
        {status.modelCheck !== 'ok' && !(status.key === 'unreachable' && status.modelCheck === 'unreachable') && (
          <p className="text-orange-400">{OPENROUTER_MODEL_MESSAGES[status.modelCheck]}</p>
        )}
      </div>
    </div>
  );
}
