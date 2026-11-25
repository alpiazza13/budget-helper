// The review loop end to end in the browser simulation: sign-in gate, inbox, approve / edit / reject, rollback.
import type { Suggestion } from '@budget-helper/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, ID2, purchaseOp, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { server } from '../../test/server';

/** Serve these suggestions as the pending list and as details; record request bodies by route. */
function serve(items: Suggestion[]) {
  const bodies: Record<string, unknown[]> = {};
  const record = async (name: string, request: Request) => {
    (bodies[name] ??= []).push(await request.json());
  };
  server.use(
    http.get('*/api/suggestions', ({ request }) =>
      HttpResponse.json({
        items: new URL(request.url).searchParams.get('status') === 'pending' ? items : [],
      }),
    ),
    http.get('*/api/suggestions/:id', ({ params }) => {
      const s = items.find((x) => x.id === params['id']);
      return s
        ? HttpResponse.json(detail(s))
        : HttpResponse.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 });
    }),
  );
  return { bodies, record };
}

const published = (s: Suggestion): Suggestion => ({
  ...s,
  status: 'published',
  version: s.version + 2,
  opStatus: [{ index: 0, state: 'done', rowNumber: 12 }],
});

describe('sign-in gate', () => {
  it('shows the sign-in page without a session, linking to Google sign-in', async () => {
    server.use(
      http.get('*/api/me', () => HttpResponse.json({ error: { code: 'unauthorized', message: 'x' } }, { status: 401 })),
    );
    renderApp();
    const link = await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(link).toHaveAttribute('href', '/api/auth/google/start');
  });

  it('goes back to the sign-in page when a request answers 401 mid-session', async () => {
    serve([suggestion()]);
    server.use(
      http.post('*/api/suggestions/:id/approve', () =>
        HttpResponse.json({ error: { code: 'unauthorized', message: 'x' } }, { status: 401 }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('link', { name: 'Sign in with Google' })).toBeInTheDocument();
  });
});

describe('inbox', () => {
  it('lists pending suggestions with tab, amount, method and warnings', async () => {
    serve([
      suggestion({ warnings: [{ code: 'possible_duplicate' }, { code: 'needs_review' }] }),
      suggestion({ id: ID2, operations: [{ ...purchaseOp, tabKey: 'partner_spending' }] }),
    ]);
    renderApp();
    const list = await screen.findByRole('region', { name: 'Pending suggestions' });
    const cards = await within(list).findAllByRole('link');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent('Spending');
    expect(cards[0]).toHaveTextContent('11/20/2026');
    expect(cards[0]).toHaveTextContent('$42.17');
    expect(cards[0]).toHaveTextContent('Card A');
    expect(cards[0]).toHaveTextContent('Possible duplicate');
    expect(cards[0]).toHaveTextContent('Needs review');
    expect(cards[1]).toHaveTextContent('Partner spending');
  });

  it('says when there is nothing to review', async () => {
    renderApp();
    expect(await screen.findByText(/Nothing to review/)).toBeInTheDocument();
  });
});

describe('approve', () => {
  it('approves without operations when nothing was edited, removes the card at once and moves to the next', async () => {
    const { bodies, record } = serve([suggestion(), suggestion({ id: ID2 })]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    server.use(
      http.post('*/api/suggestions/:id/approve', async ({ request }) => {
        await record('approve', request);
        await gate;
        return HttpResponse.json(published(suggestion()));
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const list = await screen.findByRole('region', { name: 'Pending suggestions' });
    await within(list).findAllByRole('link');
    await user.click(await screen.findByRole('button', { name: 'Approve' }));

    // Optimistic: gone from the list before the API answered.
    await waitFor(() => {
      expect(within(list).getAllByRole('link')).toHaveLength(1);
    });
    release();
    expect(await screen.findByText('Published: Spending row 12.')).toBeInTheDocument();
    expect(bodies['approve']).toEqual([{ version: 0 }]);
    // On to the next suggestion.
    await waitFor(() => {
      expect(within(list).getByRole('link', { current: true })).toHaveAttribute('href', `/suggestions/${ID2}`);
    });
  });

  it('puts the card back and explains on version_conflict', async () => {
    serve([suggestion()]);
    server.use(
      http.post('*/api/suggestions/:id/approve', () =>
        HttpResponse.json({ error: { code: 'version_conflict', message: 'x' } }, { status: 409 }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const list = await screen.findByRole('region', { name: 'Pending suggestions' });
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/changed since you opened it/)).toBeInTheDocument();
    expect(within(list).getAllByRole('link')).toHaveLength(1);
  });

  it('says the sheet is busy on sheet_busy, and nothing changed', async () => {
    serve([suggestion()]);
    server.use(
      http.post('*/api/suggestions/:id/approve', () =>
        HttpResponse.json({ error: { code: 'sheet_busy', message: 'x' } }, { status: 409 }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/The sheet is busy/)).toBeInTheDocument();
  });

  it('shows why a publish failed (a 200 with publish_failed)', async () => {
    const failed = { ...suggestion(), status: 'publish_failed' as const, version: 2, publishError: 'schema_mismatch' };
    serve([suggestion()]);
    server.use(http.post('*/api/suggestions/:id/approve', () => HttpResponse.json(failed)));
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/Not published\. The tab's header row/)).toBeInTheDocument();
  });
});

describe('edit then approve', () => {
  it('sends the edited operations with the approval', async () => {
    const { bodies, record } = serve([suggestion()]);
    server.use(
      http.post('*/api/suggestions/:id/approve', async ({ request }) => {
        await record('approve', request);
        return HttpResponse.json(published(suggestion()));
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const price = await screen.findByLabelText('Price');
    await user.clear(price);
    await user.type(price, '50');
    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));
    await screen.findByText('Published: Spending row 12.');
    expect(bodies['approve']).toEqual([
      {
        version: 0,
        operations: [
          {
            type: 'append',
            tabKey: 'spending',
            row: {
              date: '2026-11-20',
              description: 'Corner Grocer',
              category: 'Groceries',
              method: 'Card A',
              priceCents: 5000,
            },
          },
        ],
      },
    ]);
  });

  it('saves edits without approving', async () => {
    const { bodies, record } = serve([suggestion()]);
    server.use(
      http.patch('*/api/suggestions/:id', async ({ request }) => {
        await record('patch', request);
        return HttpResponse.json({ ...suggestion(), version: 1 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const description = await screen.findByLabelText('Description');
    await user.clear(description);
    await user.type(description, 'Corner Grocer Market');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(bodies['patch']).toMatchObject([
      { version: 0, operations: [{ row: { description: 'Corner Grocer Market' } }] },
    ]);
  });

  it('blocks approval until a category from the list is picked', async () => {
    serve([
      suggestion({
        operations: [{ ...purchaseOp, row: { ...purchaseOp.row, category: 'Pet supplies' } }],
        warnings: [{ code: 'new_category' }],
      }),
    ]);
    const { user } = renderApp(`/suggestions/${ID1}`);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => {
      expect(approve).toBeDisabled();
    });
    // The AI's value is named, since the select can't show a value that isn't one of its options.
    expect(screen.getByText("“Pet supplies” isn't in the list: pick a category")).toBeInTheDocument();

    await user.click(screen.getByRole('combobox', { name: 'Category' }));
    await user.click(await screen.findByRole('option', { name: 'Dining' }));
    expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeEnabled();
  });
});

describe('reject', () => {
  it('rejects with the note and moves on', async () => {
    const { bodies, record } = serve([suggestion(), suggestion({ id: ID2 })]);
    server.use(
      http.post('*/api/suggestions/:id/reject', async ({ request }) => {
        await record('reject', request);
        return HttpResponse.json({ ...suggestion(), status: 'rejected', version: 1 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Note (optional)'), 'entered by hand');
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await screen.findByText('Rejected.')).toBeInTheDocument();
    expect(bodies['reject']).toEqual([{ version: 0, note: 'entered by hand' }]);
  });
});

describe('read-only users', () => {
  it('see suggestions but get no approve or reject buttons', async () => {
    serve([suggestion()]);
    server.use(http.get('*/api/me', () => HttpResponse.json({ email: 'you@example.com', permissions: ['read'] })));
    renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByLabelText('Description')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument();
  });
});
