/**
 * Parsing rules (ARCHITECTURE §7, Stage 7b): the plain-English guidance the AI gets (DESIGN §5, F11), with every
 * stored version. Everyone with `read` sees them; only `admin` saves a new version (owner decision D4). `PUT /rules`
 * has no "based on" version, so saving first checks nobody saved a newer one since this screen loaded.
 */
import { MAX_RULES_BYTES, utf8Length, type ParsingRules } from '@budget-helper/contracts';
import { useContext, useRef, useState } from 'react';
import { describeError } from '../../api/messages';
import { RulesChangedError, useRules, useRulesVersions, useSaveRules } from '../../api/queries';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { Label } from '../../components/ui/label';
import { Textarea } from '../../components/ui/textarea';
import { timeAgo } from '../../format';
import { LIST_CARD, LIST_CARD_SELECTED } from '../../lib/card-styles';
import { useNow } from '../../lib/use-now';
import { cn } from '../../lib/utils';
import { MeContext } from '../auth/me-context';
import { UnsavedChangesGuard } from '../suggestion-editor/UnsavedChangesGuard';
import { useReportUnsavedEdits } from '../suggestion-editor/unsaved-edits';

export function RulesPage() {
  const rules = useRules();
  if (rules.isPending) return <p className="text-muted-foreground p-6 text-sm">Loading…</p>;
  if (rules.isError) return <p className="text-destructive p-6 text-sm">{describeError(rules.error)}</p>;
  return <RulesEditor active={rules.data} />;
}

/** Edited text and the version it started from; `undefined` while not editing (the screen follows the server). */
type Draft = { text: string; baseVersion: number };

function RulesEditor({ active }: { active: ParsingRules | null }) {
  const isAdmin = useContext(MeContext)?.permissions.includes('admin') ?? false;
  const save = useSaveRules();
  const versions = useRulesVersions();
  const now = useNow();
  const [draft, setDraft] = useState<Draft | undefined>(undefined);
  const [viewing, setViewing] = useState<ParsingRules | undefined>(undefined);
  const [changedTo, setChangedTo] = useState<ParsingRules | undefined>(undefined);
  const allowLeaving = useRef(false);

  const activeText = active?.text ?? '';
  const text = draft?.text ?? activeText;
  // Back to the active text means not editing any more, so a version saved elsewhere later shows up.
  const edit = (next: string) => {
    setDraft((d) =>
      next === activeText ? undefined : { text: next, baseVersion: d?.baseVersion ?? active?.version ?? 0 },
    );
  };
  const dirty = draft !== undefined && draft.text !== activeText;
  const bytes = utf8Length(text);
  const tooLong = bytes > MAX_RULES_BYTES;
  useReportUnsavedEdits(dirty && !save.isPending);

  const doSave = (force: boolean) => {
    if (draft === undefined) return;
    save.mutate(
      { text: draft.text, baseVersion: draft.baseVersion, force },
      {
        onSuccess: () => {
          setDraft(undefined);
        },
        onError: (e) => {
          if (e instanceof RulesChangedError) setChangedTo(e.active);
        },
      },
    );
  };

  return (
    <div className="grid h-full gap-4 overflow-y-auto p-4 lg:grid-cols-[1fr_20rem]">
      <section aria-label="Parsing rules" className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-lg font-semibold">Parsing rules</h2>
          <span className="text-muted-foreground text-sm">
            {active === null
              ? 'None saved yet.'
              : `Version ${active.version} · by ${active.createdBy} · ${timeAgo(active.createdAt, now)}`}
          </span>
        </div>
        <p className="text-muted-foreground text-sm">
          Plain-English guidance for the AI: how to write descriptions, which category to pick, what goes in Period. New
          suggestions use the latest version.
        </p>
        <Label htmlFor="rules-text" className="sr-only">
          Rules text
        </Label>
        <Textarea
          id="rules-text"
          value={text}
          readOnly={!isAdmin}
          onChange={(e) => {
            edit(e.target.value);
          }}
          // On the page canvas, not in a card: give it the card colour so it reads as a white box (issue #24).
          className="bg-card min-h-[50vh] font-mono"
          aria-describedby="rules-size"
        />
        <p id="rules-size" className={cn('text-xs', tooLong ? 'text-destructive' : 'text-muted-foreground')}>
          {bytes.toLocaleString()} / {MAX_RULES_BYTES.toLocaleString()} bytes
          {tooLong ? ': too long to save.' : ''}
        </p>
        {isAdmin ? (
          <div className="flex gap-2">
            <Button
              disabled={!dirty || tooLong || save.isPending}
              onClick={() => {
                doSave(false);
              }}
            >
              {save.isPending ? 'Saving…' : 'Save as new version'}
            </Button>
            <Button
              variant="outline"
              disabled={!dirty || save.isPending}
              onClick={() => {
                setDraft(undefined);
              }}
            >
              Discard
            </Button>
          </div>
        ) : (
          <p className="text-muted-foreground text-sm">Only an admin can change the rules.</p>
        )}
      </section>

      <section aria-label="Rules versions" className="flex flex-col gap-2 text-sm">
        <h3 className="font-semibold">Versions</h3>
        {versions.isPending ? <p className="text-muted-foreground">Loading…</p> : null}
        {versions.isError ? <p className="text-destructive">{describeError(versions.error)}</p> : null}
        {versions.isSuccess && versions.data.length === 0 ? <p className="text-muted-foreground">None yet.</p> : null}
        <ul className="flex flex-col gap-1">
          {versions.data?.map((v) => (
            <li key={v.version}>
              <button
                type="button"
                className={cn(LIST_CARD, 'w-full text-left', viewing?.version === v.version && LIST_CARD_SELECTED)}
                onClick={() => {
                  setViewing(v);
                }}
              >
                <span className="font-medium">Version {v.version}</span>{' '}
                {v.active ? <Badge variant="secondary">Active</Badge> : null}
                <span className="text-muted-foreground block text-xs">
                  by {v.createdBy} · {timeAgo(v.createdAt, now)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <Dialog
        open={viewing !== undefined}
        onOpenChange={(open) => {
          if (!open) setViewing(undefined);
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Version {viewing?.version}</DialogTitle>
            <DialogDescription>
              {viewing === undefined ? '' : `Saved by ${viewing.createdBy}, ${timeAgo(viewing.createdAt, now)}.`}
            </DialogDescription>
          </DialogHeader>
          <pre className="bg-muted/40 max-h-[60vh] overflow-auto rounded-md border p-3 text-xs whitespace-pre-wrap">
            {viewing?.text}
          </pre>
          <DialogFooter>
            {isAdmin && viewing !== undefined && !viewing.active ? (
              <Button
                variant="outline"
                onClick={() => {
                  edit(viewing.text);
                  setViewing(undefined);
                }}
              >
                Copy into editor
              </Button>
            ) : null}
            <Button
              onClick={() => {
                setViewing(undefined);
              }}
            >
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={changedTo !== undefined}
        onOpenChange={(open) => {
          if (!open) setChangedTo(undefined);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>The rules changed since you opened them</DialogTitle>
            <DialogDescription>
              {changedTo === undefined
                ? ''
                : `${changedTo.createdBy} saved version ${changedTo.version} ${timeAgo(changedTo.createdAt, now)}. ` +
                  'Saving yours replaces it as the active version (it stays in the version list).'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setChangedTo(undefined);
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                setChangedTo(undefined);
                doSave(true);
              }}
            >
              Save mine anyway
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <UnsavedChangesGuard
        dirty={dirty}
        writing={save.isPending}
        allowLeaving={allowLeaving}
        description="The rules have edits that aren’t saved."
      />
    </div>
  );
}
