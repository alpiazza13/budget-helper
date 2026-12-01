/**
 * AI health banner (item 7 before Stage 8, owner decision D3): above the Inbox and Needs attention, only for an AI
 * problem the owner has to fix (the key rejected, credit or the spend limit, the model ID). Temporary failures and a
 * reached limit show only on the Sync chip.
 */
import { aiCodeNeedsAction, aiIssueSentence } from '@budget-helper/contracts';
import { useLastAiIssue } from '../../api/queries';
import { timeAgo } from '../../format';
import { useNow } from '../../lib/use-now';

export function AiIssueBanner() {
  const issue = useLastAiIssue();
  const now = useNow();
  if (issue?.kind !== 'failed' || !aiCodeNeedsAction(issue.code)) return null;
  // `at` is the last run that failed: the banner stays until a run's AI calls work, which may be long after it.
  return (
    <div
      role="alert"
      aria-label="AI unavailable"
      className="border-warning/40 bg-warning/10 mb-3 rounded-md border p-3 text-sm"
    >
      {aiIssueSentence(issue)} Last seen {timeAgo(issue.at, now)}. Until an AI call works again, card and Venmo
      suggestions get placeholders and other emails wait in Needs attention without one.
    </div>
  );
}
