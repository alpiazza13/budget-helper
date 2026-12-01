/**
 * AI health banner (item 7 before Stage 8, owner decision D3): above the Inbox and Needs attention, only for an AI
 * problem the owner has to fix (the key rejected, credit or the spend limit, the model ID). Temporary failures and a
 * reached limit show only on the Sync chip.
 */
import { aiCodeNeedsAction, aiIssueSentence } from '@budget-helper/contracts';
import { useLastAiIssue } from '../../api/queries';

export function AiIssueBanner() {
  const issue = useLastAiIssue();
  if (issue?.kind !== 'failed' || !aiCodeNeedsAction(issue.code)) return null;
  return (
    <div
      role="alert"
      aria-label="AI unavailable"
      className="border-warning/40 bg-warning/10 mb-3 rounded-md border p-3 text-sm"
    >
      {aiIssueSentence(issue)} Until then, card and Venmo suggestions get placeholders and other emails wait in Needs
      attention without one.
    </div>
  );
}
