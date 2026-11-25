import type { AppliedResolveAction, ResolveAction, SourceEmail, Suggestion } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { resolveSourceEmails } from './email-resolve.js';
import { email, sid, suggestion, T0 } from './testing/builders.js';
import { CapturingLogger, FakeClock, FakeEmails, FakeMail, FakeSuggestions } from './testing/fakes.js';

const MODES: ResolveAction[] = ['none', 'label', 'trash'];

interface Situation {
  name: string;
  /** Stored before `resolved` is resolved. */
  emails: SourceEmail[];
  others: Suggestion[];
  /** The suggestion just published or rejected. */
  resolved: Suggestion;
}

const LABELED = { at: '2026-11-19T10:00:00.000Z', action: 'label' as const };

/** Every case `resolveSourceEmails` meets after a publish or a reject (Dismiss and sync have their own tests). */
const situations: Situation[] = [
  {
    name: 'published, its only email',
    emails: [email('m1', { suggestionIds: [sid(1)] })],
    others: [],
    resolved: suggestion(1, { status: 'published' }),
  },
  {
    name: 'rejected, its only email',
    emails: [email('m1', { suggestionIds: [sid(1)] })],
    others: [],
    resolved: suggestion(1, { status: 'rejected' }),
  },
  {
    name: 'a linked Venmo copy: both emails',
    emails: [email('m1', { suggestionIds: [sid(1)] }), email('m2', { suggestionIds: [sid(1)] })],
    others: [],
    resolved: suggestion(1, { status: 'published', sourceMessageIds: ['m1', 'm2'] }),
  },
  {
    name: 'a sibling still pending (two events, one email): nothing',
    emails: [email('m1', { suggestionIds: [sid(1), sid(2)] })],
    others: [suggestion(2, { sourceMessageIds: ['m1'] })],
    resolved: suggestion(1, { status: 'published' }),
  },
  {
    name: 'a sibling that failed to publish: nothing',
    emails: [email('m1', { suggestionIds: [sid(1), sid(2)] })],
    others: [suggestion(2, { status: 'publish_failed', sourceMessageIds: ['m1'] })],
    resolved: suggestion(1, { status: 'rejected' }),
  },
  {
    name: 'the last sibling resolved: the shared email',
    emails: [email('m1', { suggestionIds: [sid(1), sid(2)] })],
    others: [suggestion(2, { status: 'rejected', sourceMessageIds: ['m1'] })],
    resolved: suggestion(1, { status: 'published' }),
  },
  {
    name: 'already resolved earlier (labeled): never again, whatever the mode',
    emails: [email('m1', { suggestionIds: [sid(1)], resolved: LABELED })],
    others: [],
    resolved: suggestion(1, { status: 'published' }),
  },
  {
    name: 'an email that is not suggested (unparsed): never, only Dismiss resolves it',
    emails: [email('m1', { disposition: 'unparsed', suggestionIds: [sid(1)] })],
    others: [],
    resolved: suggestion(1, { status: 'rejected' }),
  },
  {
    name: 'an email never stored: skipped',
    emails: [],
    others: [],
    resolved: suggestion(1, { status: 'published' }),
  },
];

async function run(mode: ResolveAction, s: Situation) {
  const emails = new FakeEmails();
  const suggestions = new FakeSuggestions();
  const mail = new FakeMail();
  mail.resolveAction = mode;
  for (const e of s.emails) await emails.create(e);
  for (const o of [...s.others, s.resolved]) await suggestions.create(o);
  const logger = new CapturingLogger();
  await resolveSourceEmails({ emails, suggestions, mail, clock: new FakeClock(Date.parse(T0)), logger }, s.resolved);
  const stored = new Map<string, SourceEmail['resolved']>();
  for (const e of s.emails) stored.set(e.messageId, (await emails.get(e.messageId))?.resolved);
  return { calls: [...mail.resolveCalls], acted: mail.resolved.map((r) => r.id), stored, logger };
}

describe('resolveSourceEmails: the same emails are resolved in every mode (one decision point)', () => {
  it.each(situations)('$name', async (s) => {
    const results = new Map<ResolveAction, Awaited<ReturnType<typeof run>>>();
    for (const mode of MODES) results.set(mode, await run(mode, s));
    const none = results.get('none');
    const label = results.get('label');
    const trash = results.get('trash');
    if (!none || !label || !trash) throw new Error('missing run');

    // The decision (which messages reach `resolve`) is identical in all three modes.
    expect(label.calls).toEqual(none.calls);
    expect(trash.calls).toEqual(none.calls);
    // `label` acts on exactly the messages `trash` acts on (trash iff the label would have been applied).
    expect(label.acted).toEqual(trash.acted);
    expect(label.acted).toEqual(none.calls);
    expect(none.acted).toEqual([]);

    for (const e of s.emails) {
      const before = e.resolved;
      // `none` stores nothing; the others store what ran, unless the email was already resolved.
      expect(none.stored.get(e.messageId)).toEqual(before);
      const expected = (action: AppliedResolveAction) =>
        before ?? (none.calls.includes(e.messageId) ? { at: T0, action } : undefined);
      expect(label.stored.get(e.messageId)).toEqual(expected('label'));
      expect(trash.stored.get(e.messageId)).toEqual(expected('trash'));
    }
    for (const id of none.calls) {
      expect(none.logger.lines).toContainEqual({
        level: 'info',
        event: 'email.would_resolve',
        fields: { messageId: id },
      });
      expect(label.logger.lines).toContainEqual({
        level: 'info',
        event: 'email.resolved',
        fields: { messageId: id, action: 'label' },
      });
    }
  });

  it('the expected messages are acted on (so the table above is not vacuous)', async () => {
    const acted = await Promise.all(situations.map(async (s) => (await run('trash', s)).acted));
    expect(acted).toEqual([['m1'], ['m1'], ['m1', 'm2'], [], [], ['m1'], [], [], []]);
  });

  it('an email labeled under `label` is never trashed after the switch to `trash` (decision B)', async () => {
    const emails = new FakeEmails();
    const suggestions = new FakeSuggestions();
    const mail = new FakeMail();
    const deps = { emails, suggestions, mail, clock: new FakeClock(Date.parse(T0)), logger: new CapturingLogger() };
    await emails.create(email('m1', { suggestionIds: [sid(1), sid(2)] }));
    await suggestions.create(suggestion(2, { status: 'rejected', sourceMessageIds: ['m1'] }));
    const s1 = suggestion(1, { status: 'published', sourceMessageIds: ['m1'] });
    await suggestions.create(s1);

    mail.resolveAction = 'label';
    await resolveSourceEmails(deps, s1);
    mail.resolveAction = 'trash';
    // A later publish/reject re-run touching the same email (e.g. a retry of a sibling) acts on nothing.
    await resolveSourceEmails(deps, s1);
    expect(mail.resolved).toEqual([{ id: 'm1', action: 'label' }]);
    expect(mail.resolveCalls).toEqual(['m1']);
    expect((await emails.get('m1'))?.resolved).toEqual({ at: T0, action: 'label' });
  });
});
