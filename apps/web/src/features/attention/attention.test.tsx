// Needs attention: unparsed and ignored emails still waiting, the nav count, and Dismiss with rollback.
import type { SourceEmail } from '@budget-helper/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, sourceEmail, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { ME, server, SYNC_STATUS } from '../../test/server';

const receipt = sourceEmail();
const request = sourceEmail({
  messageId: 'msg-i1',
  subject: 'Pal Person requests $5.00',
  from: 'Venmo <venmo@venmo.com>',
  disposition: 'ignored',
  parserId: 'venmo',
});

/** Serve the waiting lists (`dismissed=false`) and the details; record list queries and dismiss bodies. */
function serve(emails: SourceEmail[]) {
  const queries: string[] = [];
  const dismissed: unknown[] = [];
  server.use(
    http.get('*/api/emails', ({ request: r }) => {
      const q = new URL(r.url).searchParams;
      queries.push(`${q.get('disposition') ?? ''}:${q.get('dismissed') ?? ''}`);
      const items = q.get('dismissed') === 'false' ? emails.filter((e) => e.disposition === q.get('disposition')) : [];
      return HttpResponse.json({ items });
    }),
    http.get('*/api/emails/:messageId', ({ params }) => {
      const email = emails.find((e) => e.messageId === params['messageId']);
      return email
        ? HttpResponse.json({ email, suggestions: [] })
        : HttpResponse.json({ error: { code: 'not_found', message: 'x' } }, { status: 404 });
    }),
    // A text-only email.
    http.get('*/api/emails/:messageId/raw', ({ request: r }) =>
      new URL(r.url).searchParams.get('format') === 'text'
        ? HttpResponse.json({ format: 'text', content: 'Thanks for shopping' })
        : HttpResponse.json({ error: { code: 'not_found', message: 'x' } }, { status: 404 }),
    ),
    http.post('*/api/emails/:messageId/dismiss', async ({ request: r, params }) => {
      dismissed.push(await r.json());
      const email = emails.find((e) => e.messageId === params['messageId']);
      return HttpResponse.json({
        ...email,
        version: 1,
        dismissedAt: '2026-11-21T10:00:00.000Z',
        dismissedBy: ME.email,
      });
    }),
  );
  return { queries, dismissed };
}

describe('Needs attention', () => {
  it('lists unrecognized and ignored emails still waiting, and counts them in the nav', async () => {
    const { queries } = serve([receipt, request]);
    renderApp('/attention');
    const unrecognized = await screen.findByRole('region', { name: 'Not recognized' });
    expect(await within(unrecognized).findByText('Your receipt')).toBeInTheDocument();
    const ignored = screen.getByRole('region', { name: 'Ignored by the app' });
    expect(within(ignored).getByText('Pal Person requests $5.00')).toBeInTheDocument();
    expect(await screen.findByLabelText('2 waiting')).toBeInTheDocument();
    expect(queries).toContain('unparsed:false');
    expect(queries).toContain('ignored:false');
  });

  it('draws email cards and the open email on the same card surface as suggestions (issue #24)', async () => {
    serve([receipt, request]);
    renderApp(`/attention/emails/${receipt.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    expect(pane).toHaveClass('bg-card', 'shadow-sm', 'rounded-xl', 'border');
    const other = (await screen.findByText('Pal Person requests $5.00')).closest('a');
    expect(other).toHaveClass('bg-card', 'shadow-sm', 'hover:bg-accent');
    // The open one swaps the card colour for the selected one, as a suggestion card does.
    expect(screen.getByRole('link', { current: true })).toHaveClass('shadow-sm', 'border-primary', 'bg-accent');
  });

  it('opens an email with the reason and the viewer, and dismisses it after asking', async () => {
    const { dismissed } = serve([receipt, request]);
    const { user, router } = renderApp(`/attention/emails/${request.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    expect(within(pane).getByText(/Venmo request or monthly statement/)).toBeInTheDocument();
    expect(await within(pane).findByText('Thanks for shopping')).toBeInTheDocument(); // no HTML → Text tab

    await user.click(within(pane).getByRole('button', { name: 'Dismiss' }));
    const dialog = await screen.findByRole('dialog', { name: 'Dismiss this email?' });
    await user.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByText('Dismissed.')).toBeInTheDocument();
    expect(dismissed).toEqual([{ version: 0 }]);
    // On to the next waiting email (the one above, since it was last).
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/attention/emails/${receipt.messageId}`);
    });
  });

  it.each([
    ['trash', /It moves to Gmail’s Trash, and it leaves Needs attention/],
    ['label', /It gets the “processed” label in Gmail and is marked read \(it stays in the inbox\)/],
    ['none', /Nothing happens to it in Gmail \(resolving is off here: only logged\)/],
  ] as const)('the Dismiss dialog says what will happen in Gmail (%s)', async (action, text) => {
    serve([receipt]);
    server.use(
      http.get('*/api/sync/status', () =>
        HttpResponse.json({
          initialized: true,
          pendingCount: 0,
          resolveAction: action,
          gmailAccount: 'inbox@example.com',
          partnerReviewLabel: 'Ask partner',
          partnerTabLabel: 'Partner spending',
          mfaOwesHeaders: SYNC_STATUS.mfaOwesHeaders,
        }),
      ),
    );
    const { user } = renderApp(`/attention/emails/${receipt.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    await user.click(within(pane).getByRole('button', { name: 'Dismiss' }));
    const dialog = await screen.findByRole('dialog', { name: 'Dismiss this email?' });
    await waitFor(() => {
      expect(dialog).toHaveTextContent(text);
    });
    if (action !== 'trash') expect(dialog).not.toHaveTextContent(/Trash/);
  });

  it.each([
    [{ at: '2026-11-21T10:00:00.000Z', action: 'trash' }, 'moved to Trash'],
    [{ at: '2026-11-21T10:00:00.000Z', action: 'label' }, 'labeled processed'],
  ] as const)('a dismissed email says how it was resolved (%o)', async (resolved, text) => {
    const done = sourceEmail({ dismissedAt: '2026-11-21T10:00:00.000Z', dismissedBy: ME.email, version: 1, resolved });
    serve([done]);
    renderApp(`/attention/emails/${done.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    expect(await within(pane).findByText(new RegExp(text))).toBeInTheDocument();
  });

  it.each([
    [
      { reason: 'ai_failed', aiCode: 'http_401' },
      'Not recognized. The AI couldn’t read it: the API key was rejected (expired or revoked).',
    ],
    [
      { reason: 'ai_failed', aiCode: 'timeout' },
      'The AI couldn’t read it: an error that usually clears by itself (timeout).',
    ],
    [{ reason: 'ai_limit' }, 'The AI call limit was reached, so it wasn’t read.'],
    [{ reason: 'not_budget' }, 'The AI read it and found nothing for the budget.'],
    [{ reason: 'account_security' }, 'never sent to the AI'],
    [{ reason: 'ai_off' }, 'The AI is off'],
    [{ reason: 'processing_error' }, 'Something went wrong while processing it.'],
  ] as const)(
    'says why an unrecognized email has no suggestion (%o; item 7 before Stage 8)',
    async (noSuggestion, text) => {
      const e = sourceEmail({ noSuggestion });
      serve([e]);
      renderApp(`/attention/emails/${e.messageId}`);
      const pane = await screen.findByRole('article', { name: 'Open email' });
      expect(within(pane).getByText(text, { exact: false })).toBeInTheDocument();
    },
  );

  it('a known sender whose fallback failed says both', async () => {
    const e = sourceEmail({ parserId: 'venmo', noSuggestion: { reason: 'ai_failed', aiCode: 'http_400' } });
    serve([e]);
    renderApp(`/attention/emails/${e.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    expect(
      within(pane).getByText(
        /^From a known sender \(Venmo\), but its format wasn’t recognized\. The AI couldn’t read it: check the Anthropic credit/,
      ),
    ).toBeInTheDocument();
  });

  it('an email stored before the reason was recorded keeps the general sentence', async () => {
    serve([receipt]);
    renderApp(`/attention/emails/${receipt.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    expect(within(pane).getByText(/or wasn’t asked \(account-security mail/)).toBeInTheDocument();
  });

  it('puts the email back and says why when the API refuses (version_conflict)', async () => {
    serve([receipt]);
    server.use(
      http.post('*/api/emails/:messageId/dismiss', () =>
        HttpResponse.json({ error: { code: 'version_conflict', message: 'x' } }, { status: 409 }),
      ),
    );
    const { user } = renderApp(`/attention/emails/${receipt.messageId}`);
    await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByText(/This email changed since the list was loaded/)).toBeInTheDocument();
    const list = screen.getByRole('region', { name: 'Not recognized' });
    expect(await within(list).findByText('Your receipt')).toBeInTheDocument();
  });

  it('has no Dismiss for a user without write', async () => {
    serve([receipt]);
    server.use(http.get('*/api/me', () => HttpResponse.json({ ...ME, permissions: ['read'] })));
    renderApp(`/attention/emails/${receipt.messageId}`);
    expect(await screen.findByRole('article', { name: 'Open email' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('counts a publishing suggestion only once it is stuck (2 minutes)', async () => {
    serve([]);
    const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    let publishing = [suggestion({ status: 'publishing', updatedAt: at(10_000) })];
    server.use(
      http.get('*/api/suggestions', ({ request: r }) =>
        HttpResponse.json({ items: new URL(r.url).searchParams.get('status') === 'publishing' ? publishing : [] }),
      ),
    );
    const { client } = renderApp('/attention');
    expect(await screen.findByText('No ignored emails.')).toBeInTheDocument();
    expect(screen.queryByLabelText(/waiting/)).not.toBeInTheDocument();
    publishing = [suggestion({ status: 'publishing', updatedAt: at(3 * 60_000) })];
    await client.invalidateQueries();
    expect(await screen.findByLabelText('1 waiting')).toBeInTheDocument();
  });

  it('says so when nothing is waiting (and has no Couldn’t be read section then)', async () => {
    const { queries } = serve([]);
    renderApp('/attention');
    expect(await screen.findByText('No unrecognized emails.')).toBeInTheDocument();
    expect(screen.getByText('No ignored emails.')).toBeInTheDocument();
    expect(screen.queryByLabelText(/waiting/)).not.toBeInTheDocument();
    expect(queries).toContain('unreadable:false');
    expect(screen.queryByRole('region', { name: 'Couldn’t be read' })).not.toBeInTheDocument();
  });

  it('an older waiting email behind many dismissed ones is listed and counted at once (exact list)', async () => {
    // The API's waiting list is exact (byWaiting, item 3): one item and no cursor, however many were dismissed.
    serve([sourceEmail({ messageId: 'msg-old', internalDate: Date.parse('2025-05-01T12:00:00.000Z') })]);
    renderApp('/attention');
    const list = await screen.findByRole('region', { name: 'Not recognized' });
    expect(await within(list).findByText('Your receipt')).toBeInTheDocument();
    expect(screen.queryByText(/Load more/)).not.toBeInTheDocument();
    expect(await screen.findByLabelText('1 waiting')).toBeInTheDocument();
  });
});

describe('Needs attention: Couldn’t be read (messages sync gave up on)', () => {
  const gaveUp = {
    at: '2026-11-21T10:00:00.000Z',
    firstFailedAt: '2026-11-20T09:00:00.000Z',
    runs: 3,
    step: 'fetch',
    code: 'GoogleApiError: gmail getMessage failed: HTTP 500 INCOMPLETE_MESSAGE',
  } as const;
  const placeholder: SourceEmail = (() => {
    const e = sourceEmail({
      messageId: 'msg-x1',
      disposition: 'unreadable',
      from: '',
      subject: '',
      internalDate: Date.parse(gaveUp.firstFailedAt),
      gaveUp,
    });
    Reflect.deleteProperty(e, 'threadId'); // never fetched
    return e;
  })();

  it('is listed first, says when and why sync gave up, and counts in the nav', async () => {
    serve([placeholder, receipt]);
    renderApp('/attention');
    const section = await screen.findByRole('region', { name: 'Couldn’t be read' });
    expect(await within(section).findByText('Message msg-x1')).toBeInTheDocument();
    expect(within(section).getByText(/Sync gave up .*: it couldn’t be fetched from Gmail/)).toBeInTheDocument();
    const regions = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(regions.indexOf('Couldn’t be read')).toBeLessThan(regions.indexOf('Not recognized'));
    expect(await screen.findByLabelText('2 waiting')).toBeInTheDocument();
  });

  it('opens with the reason, the code and an Open in Gmail link for the budget inbox, no viewer, and dismisses', async () => {
    const raw: string[] = [];
    const { dismissed } = serve([placeholder]);
    server.use(
      http.get('*/api/emails/:messageId/raw', ({ params }) => {
        raw.push(String(params['messageId']));
        return HttpResponse.json({ error: { code: 'not_found', message: 'x' } }, { status: 404 });
      }),
    );
    const { user } = renderApp(`/attention/emails/${placeholder.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    expect(
      within(pane).getByText(/it couldn’t be fetched from Gmail \(3 tries\), so it gave up on it/),
    ).toBeInTheDocument();
    expect(within(pane).getByText(gaveUp.code)).toBeInTheDocument();
    const link = await within(pane).findByRole('link', { name: 'Open in Gmail' });
    // Google's account chooser picks the budget inbox by address (not by sign-in order), then opens the message.
    expect(link).toHaveAttribute(
      'href',
      'https://accounts.google.com/AccountChooser?Email=inbox%40example.com' +
        '&continue=https://mail.google.com/mail/%23all/msg-x1',
    );
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(pane).queryByRole('tab')).not.toBeInTheDocument();
    expect(within(pane).getByText(/Open it in Gmail\. Something for the budget\?/)).toBeInTheDocument();

    await user.click(within(pane).getByRole('button', { name: 'Dismiss' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByText('Dismissed.')).toBeInTheDocument();
    expect(dismissed).toEqual([{ version: 0 }]);
    expect(raw).toEqual([]);
  });

  it.each([
    ['trash', /It moves to Gmail’s Trash.*only Gmail has its content, and Gmail deletes it for good 30 days/],
    ['label', /It gets the “processed” label.*only Gmail has its content\./],
    ['none', /Nothing happens to it in Gmail.*only Gmail has its content\./],
  ] as const)('its Dismiss dialog says the app has no copy (%s), not that it stays viewable', async (action, text) => {
    serve([placeholder]);
    server.use(
      http.get('*/api/sync/status', () =>
        HttpResponse.json({
          initialized: true,
          pendingCount: 0,
          resolveAction: action,
          gmailAccount: 'inbox@example.com',
          partnerReviewLabel: 'Ask partner',
          partnerTabLabel: 'Partner spending',
          mfaOwesHeaders: SYNC_STATUS.mfaOwesHeaders,
        }),
      ),
    );
    const { user } = renderApp(`/attention/emails/${placeholder.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    await user.click(within(pane).getByRole('button', { name: 'Dismiss' }));
    const dialog = await screen.findByRole('dialog', { name: 'Dismiss this email?' });
    await waitFor(() => {
      expect(dialog).toHaveTextContent(text);
    });
    expect(dialog).not.toHaveTextContent(/stays viewable/);
    // The 30-day warning belongs to trash only.
    if (action !== 'trash') expect(dialog).not.toHaveTextContent(/30 days/);
  });
});

describe('Needs attention: Add to budget (item 5 before Stage 8)', () => {
  const zelle = sourceEmail({ messageId: 'msg-z1', subject: 'Fwd: You received $45.00' });
  const manual = suggestion({
    kind: 'manual',
    operations: [],
    aiOperations: [],
    opStatus: [],
    confidence: 1,
    modelId: 'manual',
    sourceMessageIds: [zelle.messageId],
    draft: { date: '2026-11-19', priceCents: 4500 },
  });

  /** The add endpoint, the new suggestion's detail and its approve; records request bodies. */
  function serveAdd() {
    const added: unknown[] = [];
    const approvals: unknown[] = [];
    server.use(
      http.post('*/api/emails/:messageId/suggestion', async ({ request: r }) => {
        added.push(await r.json());
        return HttpResponse.json(manual);
      }),
      http.get('*/api/suggestions/:id', () => HttpResponse.json(detail(manual))),
      http.post('*/api/suggestions/:id/approve', async ({ request: r }) => {
        approvals.push(await r.json());
        return HttpResponse.json({ ...manual, status: 'published', version: 2 });
      }),
    );
    return { added, approvals };
  }

  it('makes a suggestion, fills it in right there next to the email, approves it and comes back', async () => {
    serve([zelle]);
    const { added, approvals } = serveAdd();
    const { user, router } = renderApp(`/attention/emails/${zelle.messageId}`);
    const pane = await screen.findByRole('article', { name: 'Open email' });
    await user.click(within(pane).getByRole('button', { name: 'Add to budget' }));
    expect(added).toEqual([{ version: 0 }]);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/attention/suggestions/${ID1}`);
    });
    const open = await screen.findByRole('article', { name: 'Open suggestion' });
    expect(within(open).getByRole('heading', { name: 'Added from email' })).toBeInTheDocument();
    // The Needs attention nav stays current, and the email is shown open below the form.
    const nav = screen.getByRole('navigation');
    expect(within(nav).getByRole('link', { name: /Needs attention/ })).toHaveAttribute('aria-current', 'page');
    expect(await within(open).findByText('Thanks for shopping')).toBeInTheDocument();
    // The row is already there, prefilled with the date and the one amount; nothing else.
    expect(within(open).getByLabelText('Date')).toHaveValue('2026-11-19');
    expect(within(open).getByLabelText('Price')).toHaveValue('45.00');
    expect(within(open).getByLabelText('Description')).toHaveValue('');
    expect(within(open).queryByRole('button', { name: 'Add row' })).not.toBeInTheDocument();

    await user.click(within(open).getByRole('combobox', { name: 'Tab' }));
    await user.click(await screen.findByRole('option', { name: 'Spending' }));
    await user.type(within(open).getByLabelText('Description'), 'Pal Person, dinner');
    await user.click(within(open).getByRole('combobox', { name: 'Category' }));
    await user.click(await screen.findByRole('option', { name: 'Dining' }));
    await user.click(within(open).getByRole('combobox', { name: 'Method' }));
    await user.click(await screen.findByRole('option', { name: 'Venmo' }));
    await user.click(within(open).getByRole('button', { name: 'Approve with changes' }));

    await waitFor(() => {
      expect(approvals).toEqual([
        {
          version: 0,
          operations: [
            {
              type: 'append',
              tabKey: 'spending',
              row: {
                date: '2026-11-19',
                description: 'Pal Person, dinner',
                category: 'Dining',
                method: 'Venmo',
                priceCents: 4500,
              },
            },
          ],
        },
      ]);
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/attention');
    });
  });

  it('leaving the untouched form does not ask (the suggestion waits in the inbox)', async () => {
    serve([zelle]);
    serveAdd();
    const { user, router } = renderApp(`/attention/suggestions/${ID1}`);
    expect(await screen.findByLabelText('Price')).toHaveValue('45.00');
    await user.click(within(screen.getByRole('navigation')).getByRole('link', { name: /Inbox/ }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/');
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('says why when the API refuses (dismissed in another tab) and stays on the email', async () => {
    serve([zelle]);
    server.use(
      http.post('*/api/emails/:messageId/suggestion', () =>
        HttpResponse.json({ error: { code: 'invalid_state', message: 'x' } }, { status: 409 }),
      ),
    );
    const { user, router } = renderApp(`/attention/emails/${zelle.messageId}`);
    await user.click(await screen.findByRole('button', { name: 'Add to budget' }));
    expect(await screen.findByText(/This email can't be added: it was dismissed/)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/attention/emails/${zelle.messageId}`);
  });

  it('is offered for ignored emails but not for unreadable ones, nor to a user without write', async () => {
    const placeholder = sourceEmail({ messageId: 'msg-x1', disposition: 'unreadable', from: '', subject: '' });
    serve([request, placeholder]);
    const first = renderApp(`/attention/emails/${request.messageId}`);
    expect(await screen.findByRole('button', { name: 'Add to budget' })).toBeInTheDocument();
    first.unmount();
    const second = renderApp(`/attention/emails/${placeholder.messageId}`);
    expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add to budget' })).not.toBeInTheDocument();
    second.unmount();
    server.use(http.get('*/api/me', () => HttpResponse.json({ ...ME, permissions: ['read'] })));
    renderApp(`/attention/emails/${request.messageId}`);
    expect(await screen.findByRole('article', { name: 'Open email' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add to budget' })).not.toBeInTheDocument();
  });
});
