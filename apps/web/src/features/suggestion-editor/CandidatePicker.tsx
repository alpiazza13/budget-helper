/**
 * Pick the original row a reimbursement adjusts (DESIGN §8): the top 5 ranked rows from the sheet, or a typed row
 * number. The server reads the row and stores the snapshot (`pick-row`); the browser never sends one.
 */
import type { Suggestion } from '@budget-helper/contracts';
import { useState } from 'react';
import { toast } from 'sonner';
import { describeError } from '../../api/messages';
import { useCandidates, usePickRow } from '../../api/queries';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { formatCents, formatDate, TAB_LABEL } from '../../format';

interface Props {
  suggestion: Suggestion;
  opIndex: number;
  /** Why picking isn't possible right now (unsaved edits, already written, read-only user). */
  disabledReason?: string | undefined;
}

export function CandidatePicker({ suggestion: s, opIndex, disabledReason }: Props) {
  const candidates = useCandidates(s.id, true);
  const pick = usePickRow();
  const [typed, setTyped] = useState('');
  const op = s.operations[opIndex];
  if (op?.type !== 'adjust') return null;
  const entry = candidates.data?.adjusts.find((a) => a.opIndex === opIndex);
  const disabled = disabledReason !== undefined || pick.isPending;

  const choose = (rowNumber: number) => {
    pick.mutate(
      { id: s.id, version: s.version, opIndex, rowNumber },
      {
        onSuccess: () => toast.success(`Row ${rowNumber} picked.`),
        onError: (e) => toast.error(describeError(e)),
      },
    );
  };
  const typedRow = /^\d+$/.test(typed.trim()) ? Number(typed.trim()) : undefined;

  return (
    <div className="mt-3 flex flex-col gap-2 text-sm" aria-label={`Pick the original row for operation ${opIndex + 1}`}>
      <div className="font-medium">Pick the original row</div>
      {disabledReason ? <p className="text-muted-foreground text-xs">{disabledReason}</p> : null}
      {candidates.isPending ? <p className="text-muted-foreground">Looking for matching rows…</p> : null}
      {candidates.isError ? <p className="text-destructive">{describeError(candidates.error)}</p> : null}
      {entry && entry.candidates.length === 0 ? (
        <p className="text-muted-foreground">
          No matching rows in the recent rows of {TAB_LABEL[op.tabKey]}. If the original purchase is still waiting in
          the inbox, approve it first, then refresh. Or type the row number.
        </p>
      ) : null}
      {entry && entry.candidates.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {entry.candidates.map((c) => {
            const current = op.rowRef?.rowNumber === c.rowNumber;
            return (
              <li key={c.rowNumber} className="flex items-center gap-2 rounded-md border px-2 py-1">
                <span className="text-muted-foreground w-16 tabular-nums">Row {c.rowNumber}</span>
                <span className="tabular-nums">{formatDate(c.row.date)}</span>
                <span className="min-w-0 flex-1 truncate">{c.row.description}</span>
                <span className="tabular-nums">{formatCents(c.row.priceCents)}</span>
                <Button
                  size="sm"
                  variant={current ? 'secondary' : 'outline'}
                  disabled={disabled || current}
                  onClick={() => {
                    choose(c.rowNumber);
                  }}
                >
                  {current ? 'Picked' : 'Use this row'}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex items-center gap-2">
        <Input
          aria-label="Row number"
          inputMode="numeric"
          placeholder="Row number"
          className="w-32"
          value={typed}
          disabled={disabled}
          onChange={(e) => {
            setTyped(e.target.value);
          }}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || typedRow === undefined || typedRow < 2}
          onClick={() => {
            if (typedRow !== undefined) choose(typedRow);
          }}
        >
          Use row
        </Button>
        <Button size="sm" variant="ghost" disabled={candidates.isFetching} onClick={() => void candidates.refetch()}>
          Refresh
        </Button>
      </div>
    </div>
  );
}
