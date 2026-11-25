// Needs attention: unparsed and ignored emails still waiting, the nav count, and Dismiss with rollback.
import type { SourceEmail } from '@budget-helper/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { sourceEmail, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { ME, server } from '../../test/server';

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
        HttpResponse.json({ initialized: true, pendingCount: 0, resolveAction: action }),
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

  it('says so when nothing is waiting', async () => {
    serve([]);
    renderApp('/attention');
    expect(await screen.findByText('No unrecognized emails.')).toBeInTheDocument();
    expect(screen.getByText('No ignored emails.')).toBeInTheDocument();
    expect(screen.queryByLabelText(/waiting/)).not.toBeInTheDocument();
  });
});
