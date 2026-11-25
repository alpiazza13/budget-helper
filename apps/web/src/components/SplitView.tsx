/**
 * The list-and-detail layout every screen uses (owner decision D1, Stage 7a): side by side from 768 px (`md`);
 * below that, the list or the open item fills the screen, with a back link.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { cn } from '../lib/utils';

export function SplitView({
  listLabel,
  list,
  detailLabel,
  detail,
  back,
}: {
  listLabel: string;
  list: ReactNode;
  detailLabel: string;
  /** The open item, or `undefined` when nothing is open. */
  detail: ReactNode | undefined;
  back: { to: string; label: string };
}) {
  const open = detail !== undefined;
  return (
    <div className="grid h-full md:grid-cols-[minmax(20rem,26rem)_1fr]">
      <section aria-label={listLabel} className={cn('min-h-0 overflow-y-auto border-r p-3', open && 'hidden md:block')}>
        {list}
      </section>
      <section aria-label={detailLabel} className={cn('min-h-0 overflow-y-auto', !open && 'hidden md:block')}>
        {open ? (
          <>
            <Link to={back.to} className="text-muted-foreground block px-4 pt-3 text-sm hover:underline md:hidden">
              ← {back.label}
            </Link>
            {detail}
          </>
        ) : (
          <p className="text-muted-foreground p-6 text-sm">Pick one on the left.</p>
        )}
      </section>
    </div>
  );
}
