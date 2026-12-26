import React, { useMemo } from 'react';
import { markCorrections } from '../../../shared/highlight';
import type { GrammarFullResult } from '../../../shared/types';

interface CorrectedConversationProps {
  text: string;
  issues: GrammarFullResult['issues'];
}

/**
 * The whole transcript with each mistake struck through and its correction
 * right after it, so a fix can be read where it was needed.
 */
export function CorrectedConversation({ text, issues }: CorrectedConversationProps) {
  const { runs, unplaced } = useMemo(() => markCorrections(text, issues), [text, issues]);

  if (!text) return null;

  return (
    <section className="pt-4">
      <h3 className="text-white font-medium">Full conversation</h3>
      <p className="text-slate-400 text-xs mt-0.5 mb-3">
        What you said is crossed out, with the correction right after it. Hover over either to see why.
      </p>

      {/* One block, not a <p> per paragraph: a mistake can span a paragraph break. */}
      <div className="bg-navy-800 rounded-lg p-5 text-slate-200 text-sm leading-relaxed whitespace-pre-wrap break-words">
        {runs.map((run, i) =>
          run.issue ? (
            <span key={i} title={run.issue.explanation}>
              <del className="text-red-300 line-through">{run.text}</del>{' '}
              <ins className="text-green-300 font-medium no-underline">{run.corrected}</ins>
            </span>
          ) : (
            <React.Fragment key={i}>{run.text}</React.Fragment>
          )
        )}
      </div>

      {unplaced.length > 0 && (
        <div className="mt-3 text-xs text-slate-400">
          <p className="mb-1">
            {unplaced.length} correction{unplaced.length === 1 ? '' : 's'} couldn't be shown in the conversation,
            because the wording didn't match exactly or overlapped another correction:
          </p>
          <ul className="space-y-1">
            {unplaced.map((issue, i) => (
              <li key={i}>
                <del className="text-red-300 line-through">{issue.original}</del>{' '}
                <ins className="text-green-300 no-underline">{issue.corrected}</ins>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
