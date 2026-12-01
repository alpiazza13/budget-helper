/**
 * Sync status chip + "Sync now" (ARCHITECTURE §7, §9). Polls `/api/sync/status` every minute, every 5 s for two
 * minutes after "Sync now". When a run finishes (`lastRunAt` changes), the suggestion lists are re-read.
 * Amber when the last run failed, the last success is over 2 h old, or the last AI problem isn't cleared yet
 * (`lastAiIssue`, item 7 before Stage 8: "· AI unavailable", "· AI errors" or "· AI limit reached").
 */
import { aiCodeNeedsAction, aiIssueSentence, type AiIssue } from '@budget-helper/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCwIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { isApiError } from '../../api/client';
import { describeError } from '../../api/messages';
import { keys, useSyncNow, useSyncStatus } from '../../api/queries';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { timeAgo } from '../../format';
import { useNow } from '../../lib/use-now';
import { useCanWrite } from '../auth/me-context';

const STALE_MS = 2 * 60 * 60_000;

/** The chip's short AI note (item 7 before Stage 8); the full sentence is in the chip's tooltip. */
function aiChipSuffix(issue: AiIssue | undefined): string | undefined {
  if (issue === undefined) return undefined;
  if (issue.kind === 'limit') return 'AI limit reached';
  return aiCodeNeedsAction(issue.code) ? 'AI unavailable' : 'AI errors';
}
const FAST_POLL_MS = 5_000;
const FAST_POLL_FOR_MS = 2 * 60_000;

export function SyncChip() {
  const [fast, setFast] = useState(false);
  const status = useSyncStatus(fast ? FAST_POLL_MS : 60_000);
  const syncNow = useSyncNow();
  const canWrite = useCanWrite();
  const qc = useQueryClient();
  const now = useNow();

  useEffect(() => {
    if (!fast) return;
    const t = setTimeout(() => {
      setFast(false);
    }, FAST_POLL_FOR_MS);
    return () => {
      clearTimeout(t);
    };
  }, [fast]);

  // Re-read the lists only when a run finishes after the page loaded, not for the first status (they just loaded).
  // `undefined`: no status yet; `null`: loaded, no run has finished yet (a fresh install).
  const lastRunAt = status.isSuccess ? (status.data.lastRunAt ?? null) : undefined;
  const seenRunAt = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (lastRunAt === undefined) return;
    if (seenRunAt.current !== undefined && seenRunAt.current !== lastRunAt) {
      void qc.invalidateQueries({ queryKey: keys.lists });
    }
    seenRunAt.current = lastRunAt;
  }, [lastRunAt, qc]);

  const s = status.data;
  let label = 'Sync status unavailable';
  let warn = status.isError;
  let title: string | undefined;
  if (s && !s.initialized) {
    label = 'Sync not set up';
    title = 'Run pnpm sync:init first (LOCAL_DEV "Sync").';
    warn = true;
  } else if (s) {
    label = s.lastSuccessAt ? `Synced ${timeAgo(s.lastSuccessAt, now)}` : 'Never synced';
    warn =
      s.lastError !== undefined ||
      s.lastAiIssue !== undefined ||
      !s.lastSuccessAt ||
      now - Date.parse(s.lastSuccessAt) > STALE_MS;
    // With when it happened: the issue stays until a run makes AI calls, which may be a while after it (review nit).
    const ai =
      s.lastAiIssue === undefined ? undefined : `${aiIssueSentence(s.lastAiIssue)} (${timeAgo(s.lastAiIssue.at, now)})`;
    title = [s.lastError, ai].filter((t) => t !== undefined).join('\n') || undefined;
  }
  const aiSuffix = aiChipSuffix(s?.initialized === true ? s.lastAiIssue : undefined);

  return (
    <div className="flex items-center gap-2">
      <Badge variant={warn ? 'warning' : 'secondary'} title={title} data-testid="sync-chip">
        {label}
        {s ? ` · ${s.pendingCount} pending` : ''}
        {aiSuffix === undefined ? '' : ` · ${aiSuffix}`}
      </Badge>
      <Button
        variant="outline"
        size="sm"
        disabled={!canWrite || syncNow.isPending}
        onClick={() => {
          syncNow.mutate(undefined, {
            onSuccess: () => {
              setFast(true);
              toast.success('Sync started. New suggestions show up when it finishes.');
            },
            onError: (e) => {
              toast.error(
                isApiError(e, 'invalid_state') ? 'Sync is not set up yet (pnpm sync:init).' : describeError(e),
              );
            },
          });
        }}
      >
        <RefreshCwIcon className={syncNow.isPending ? 'animate-spin' : undefined} />
        Sync now
      </Button>
    </div>
  );
}
