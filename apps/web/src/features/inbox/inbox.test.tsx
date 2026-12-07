// The review loop end to end in the browser simulation: sign-in gate, inbox, approve / edit / reject, rollback.
import type { Suggestion } from '@budget-helper/contracts';
import { focusManager } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { keys } from '../../api/queries';
import { detail, ID1, ID2, purchaseOp, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { server, SYNC_STATUS } from '../../test/server';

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

  it('a window refocus during a slow approve neither reloads the open suggestion nor loses the result', async () => {
    serve([suggestion(), suggestion({ id: ID2 })]);
    let detailFetches = 0;
    server.use(
      // Mid-approve the server already has the suggestion `publishing` at a newer version: refetching it would
      // remount the editor (its key is id:version) and drop the move to the next suggestion.
      http.get('*/api/suggestions/:id', ({ params }) => {
        if (params['id'] === ID1) detailFetches += 1;
        const s =
          params['id'] === ID1 && detailFetches > 1
            ? suggestion({ status: 'publishing', version: 1 })
            : suggestion({ id: String(params['id']) });
        return HttpResponse.json(detail(s));
      }),
    );
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    server.use(
      http.post('*/api/suggestions/:id/approve', async () => {
        await gate;
        return HttpResponse.json(published(suggestion()));
      }),
    );
    const { user, client } = renderApp(`/suggestions/${ID1}`);
    const list = await screen.findByRole('region', { name: 'Pending suggestions' });
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Publishing…' })).toBeDisabled();
    });

    try {
      // The detail goes stale, then the window regains focus (e.g. back from the sheet's tab).
      await client.invalidateQueries({ queryKey: keys.detail(ID1), refetchType: 'none' });
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      // A focus refetch would start synchronously: no waiting needed to see that none did.
      expect(client.getQueryState(keys.detail(ID1))?.fetchStatus).toBe('idle');
      await new Promise((r) => setTimeout(r, 50));
      expect(detailFetches).toBe(1);
    } finally {
      focusManager.setFocused(undefined);
    }

    release();
    expect(await screen.findByText('Published: Spending row 12.')).toBeInTheDocument();
    await waitFor(() => {
      expect(within(list).getByRole('link', { current: true })).toHaveAttribute('href', `/suggestions/${ID2}`);
    });
  });

  it('disables the strip’s Retry while the editor is publishing the same suggestion', async () => {
    const failed = suggestion({ status: 'publish_failed', version: 3, publishError: 'sheets_error' });
    server.use(
      http.get('*/api/suggestions', ({ request }) =>
        HttpResponse.json({
          items: new URL(request.url).searchParams.get('status') === 'publish_failed' ? [failed] : [],
        }),
      ),
      http.get('*/api/suggestions/:id', () => HttpResponse.json(detail(failed))),
      http.post('*/api/suggestions/:id/retry', () => new Promise<never>(() => undefined)),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const strip = await screen.findByRole('region', { name: 'Publish problems' });
    const pane = await screen.findByRole('article', { name: 'Open suggestion' });
    const editorRetry = await within(pane).findByRole('button', { name: 'Retry' });
    // Enabled before: it's the editor's write that disables it, nothing else.
    expect(within(strip).getByRole('button', { name: 'Retry' })).toBeEnabled();
    await user.click(editorRetry);
    await waitFor(() => {
      expect(within(strip).getByRole('button', { name: 'Retry' })).toBeDisabled();
    });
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

  it('says plainly when a save failed', async () => {
    serve([suggestion()]);
    server.use(
      http.patch('*/api/suggestions/:id', () =>
        HttpResponse.json({ error: { code: 'version_conflict', message: 'x' } }, { status: 409 }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const description = await screen.findByLabelText('Description');
    await user.type(description, ' Market');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/^Your edits weren't saved\. This suggestion changed/)).toBeInTheDocument();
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

describe('unsaved changes', () => {
  async function editPrice(user: ReturnType<typeof renderApp>['user']) {
    const price = await screen.findByLabelText('Price');
    await user.clear(price);
    await user.type(price, '50');
  }

  it('asks before another card throws away unsaved edits: Keep editing stays, Discard changes goes', async () => {
    serve([suggestion(), suggestion({ id: ID2 })]);
    const { user, router } = renderApp(`/suggestions/${ID1}`);
    await editPrice(user);
    const list = screen.getByRole('region', { name: 'Pending suggestions' });
    const other = within(list).getAllByRole('link')[1]!;

    await user.click(other);
    const dialog = await screen.findByRole('dialog', { name: 'Discard your changes?' });
    expect(router.state.location.pathname).toBe(`/suggestions/${ID1}`);
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Price')).toHaveValue('50');

    await user.click(other);
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Discard your changes?' })).getByRole('button', {
        name: 'Discard changes',
      }),
    );
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/suggestions/${ID2}`);
    });
  });

  it('doesn’t ask when nothing was edited', async () => {
    serve([suggestion(), suggestion({ id: ID2 })]);
    const { user, router } = renderApp(`/suggestions/${ID1}`);
    await screen.findByLabelText('Price');
    const list = screen.getByRole('region', { name: 'Pending suggestions' });
    await user.click(within(list).getAllByRole('link')[1]!);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/suggestions/${ID2}`);
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('doesn’t ask when Approve with changes moves on (the edits went with it)', async () => {
    serve([suggestion(), suggestion({ id: ID2 })]);
    server.use(http.post('*/api/suggestions/:id/approve', () => HttpResponse.json(published(suggestion()))));
    const { user, router } = renderApp(`/suggestions/${ID1}`);
    await editPrice(user);
    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/suggestions/${ID2}`);
    });
    expect(screen.queryByRole('dialog', { name: 'Discard your changes?' })).not.toBeInTheDocument();
  });

  it('doesn’t ask while Approve with changes is in flight (the edits are already on their way)', async () => {
    serve([suggestion(), suggestion({ id: ID2 })]);
    server.use(http.post('*/api/suggestions/:id/approve', () => new Promise<never>(() => undefined)));
    const { user, router } = renderApp(`/suggestions/${ID1}`);
    await editPrice(user);
    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Publishing…' })).toBeDisabled();
    });
    const list = screen.getByRole('region', { name: 'Pending suggestions' });
    await user.click(within(list).getByRole('link', { name: /Corner Grocer/ }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/suggestions/${ID2}`);
    });
    expect(screen.queryByRole('dialog', { name: 'Discard your changes?' })).not.toBeInTheDocument();
  });

  it('doesn’t ask when Reject moves on', async () => {
    serve([suggestion(), suggestion({ id: ID2 })]);
    server.use(
      http.post('*/api/suggestions/:id/reject', () =>
        HttpResponse.json({ ...suggestion(), status: 'rejected', version: 1 }),
      ),
    );
    const { user, router } = renderApp(`/suggestions/${ID1}`);
    await editPrice(user);
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reject this suggestion?' });
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/suggestions/${ID2}`);
    });
    expect(screen.queryByRole('dialog', { name: 'Discard your changes?' })).not.toBeInTheDocument();
  });

  it('asks before Sign out throws away unsaved edits', async () => {
    serve([suggestion()]);
    let logouts = 0;
    server.use(
      http.post('*/api/auth/logout', () => {
        logouts += 1;
        // Like the real API: the session cookie is cleared, so /api/me answers 401 from now on.
        server.use(
          http.get('*/api/me', () =>
            HttpResponse.json({ error: { code: 'unauthorized', message: 'x' } }, { status: 401 }),
          ),
        );
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await editPrice(user);

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sign out and discard your changes?' });
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(logouts).toBe(0);
    expect(screen.getByLabelText('Price')).toHaveValue('50');

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    const again = await screen.findByRole('dialog', { name: 'Sign out and discard your changes?' });
    await user.click(within(again).getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('link', { name: 'Sign in with Google' })).toBeInTheDocument();
    expect(logouts).toBe(1);
  });

  it('signs out straight away when nothing was edited', async () => {
    serve([suggestion()]);
    server.use(
      http.post('*/api/auth/logout', () => {
        server.use(
          http.get('*/api/me', () =>
            HttpResponse.json({ error: { code: 'unauthorized', message: 'x' } }, { status: 401 }),
          ),
        );
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await screen.findByLabelText('Price');
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('link', { name: 'Sign in with Google' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('has the browser ask before a reload or close, only while there are unsaved edits', async () => {
    serve([suggestion()]);
    const { user } = renderApp(`/suggestions/${ID1}`);
    await screen.findByLabelText('Price');
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    await editPrice(user);
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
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

  it('says what resolving its email will do in Gmail (label: no mention of Trash)', async () => {
    serve([suggestion()]);
    server.use(
      http.get('*/api/sync/status', () =>
        HttpResponse.json({
          initialized: true,
          pendingCount: 1,
          resolveAction: 'label',
          gmailAccount: 'inbox@example.com',
          partnerReviewLabel: 'Ask partner',
          partnerTabLabel: 'Partner spending',
          mfaOwesHeaders: SYNC_STATUS.mfaOwesHeaders,
        }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => {
      expect(dialog).toHaveTextContent(/it gets the “processed” label in Gmail and is marked read/);
    });
    expect(dialog).not.toHaveTextContent(/Trash/);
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
