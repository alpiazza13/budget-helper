// History: published / rejected suggestions (read-only, with their log) and dismissed emails.
import type { Interaction, Suggestion } from '@budget-helper/contracts';
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, ID2, purchaseOp, purchaseRow, sourceEmail, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { ME, server } from '../../test/server';

const published: Suggestion = suggestion({
  status: 'published',
  version: 3,
  publishedAt: '2026-11-20T16:00:00.000Z',
  opStatus: [{ index: 0, state: 'done', rowNumber: 12 }],
  operations: [{ ...purchaseOp, row: { ...purchaseRow, priceCents: 3850 } }],
});
const rejected: Suggestion = suggestion({ id: ID2, status: 'rejected', version: 1 });

const log: Interaction[] = [
  {
    suggestionId: ID1,
    id: '01JD00000000000000000000A1',
    at: '2026-11-20T15:30:00.000Z',
    action: 'approve',
    userEmail: ME.email,
    before: suggestion(),
    after: published,
  },
];

function serve() {
  const statuses: string[] = [];
  server.use(
    http.get('*/api/suggestions', ({ request }) => {
      const status = new URL(request.url).searchParams.get('status') ?? '';
      statuses.push(status);
      return HttpResponse.json({ items: [published, rejected].filter((s) => s.status === status) });
    }),
    http.get('*/api/suggestions/:id', ({ params }) => {
      const s = [published, rejected].find((x) => x.id === params['id']) ?? published;
      return HttpResponse.json({
        ...detail(s),
        interactions:
          s.id === ID1
            ? log
            : [{ ...log[0], suggestionId: ID2, action: 'reject', note: 'Not ours', before: s, after: s }],
      });
    }),
  );
  return statuses;
}

describe('History', () => {
  it('lists published suggestions and opens one read-only, with what changed on approve', async () => {
    const statuses = serve();
    const { user } = renderApp('/history');
    const list = await screen.findByRole('region', { name: 'History' });
    await user.click(await within(list).findByText('Corner Grocer'));
    const pane = await screen.findByRole('article', { name: 'Open suggestion' });
    expect(within(pane).queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument();
    const history = within(pane).getByRole('region', { name: 'History of this suggestion' });
    expect(within(history).getByText('Approved')).toBeInTheDocument();
    expect(within(history).getByText('Price: $42.17 → $38.50')).toBeInTheDocument();
    expect(statuses).toContain('published');
  });

  it('shows rejected ones with the note', async () => {
    serve();
    const { user } = renderApp('/history?show=rejected');
    const list = await screen.findByRole('region', { name: 'History' });
    expect(within(list).getByRole('link', { name: 'Rejected' })).toHaveAttribute('aria-current', 'page');
    await user.click(await within(list).findByText('Corner Grocer'));
    expect(await screen.findByText('Note: Not ours')).toBeInTheDocument();
  });

  it('lists dismissed emails (dismissed=true) and opens one without Dismiss', async () => {
    const done = sourceEmail({ dismissedAt: '2026-11-21T10:00:00.000Z', dismissedBy: ME.email, version: 1 });
    const queries: string[] = [];
    server.use(
      http.get('*/api/emails', ({ request }) => {
        const q = new URL(request.url).searchParams;
        queries.push(`${q.get('disposition') ?? ''}:${q.get('dismissed') ?? ''}`);
        return HttpResponse.json({
          items: q.get('dismissed') === 'true' && q.get('disposition') === 'unparsed' ? [done] : [],
        });
      }),
      http.get('*/api/emails/:messageId', () => HttpResponse.json({ email: done, suggestions: [] })),
      http.get('*/api/emails/:messageId/raw', () =>
        HttpResponse.json({ error: { code: 'not_found', message: 'x' } }, { status: 404 }),
      ),
    );
    const { user } = renderApp('/history?show=dismissed');
    await user.click(await screen.findByText('Your receipt'));
    const pane = await screen.findByRole('article', { name: 'Open email' });
    expect(within(pane).getByText(/Dismissed/)).toBeInTheDocument();
    expect(within(pane).getByText(new RegExp(`by ${ME.email}`))).toBeInTheDocument();
    expect(within(pane).queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    expect(queries).toContain('unparsed:true');
    expect(queries).toContain('ignored:true');
    // Dismissed placeholders of messages sync gave up on (item 3 before Stage 8) are listed too.
    expect(queries).toContain('unreadable:true');
    expect(screen.getByRole('region', { name: 'Couldn’t be read' })).toBeInTheDocument();
  });
});
