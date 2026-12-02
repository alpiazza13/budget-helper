// "Ask partner" (item 4 before Stage 8): the flag, the filter chip, hand back, and the history lines.
import type { Suggestion } from '@budget-helper/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, ID2, purchaseOp, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { server, SYNC_STATUS } from '../../test/server';

const LABEL = 'Ask Partner Name';
const FLAG = { at: '2026-11-20T16:00:00.000Z', by: 'you@example.com', question: 'What was this?' };

const flagged = suggestion({ id: ID1, askPartner: FLAG });
const plain = suggestion({
  id: ID2,
  operations: [{ ...purchaseOp, row: { ...purchaseOp.row, description: 'Bakery' } }],
});

/** Serve the pending list, the flagged list and details; record request bodies by route. */
function serve(items: Suggestion[], d: (s: Suggestion) => ReturnType<typeof detail> = detail) {
  const bodies: Record<string, unknown[]> = {};
  const record = async (name: string, request: Request) => {
    (bodies[name] ??= []).push(await request.json());
  };
  server.use(
    http.get('*/api/sync/status', () => HttpResponse.json({ ...SYNC_STATUS, partnerReviewLabel: LABEL })),
    http.get('*/api/suggestions', ({ request }) => {
      const q = new URL(request.url).searchParams;
      if (q.get('status') !== 'pending') return HttpResponse.json({ items: [] });
      return HttpResponse.json({
        items: q.get('askPartner') === 'true' ? items.filter((s) => s.askPartner !== undefined) : items,
      });
    }),
    http.get('*/api/suggestions/:id', ({ params }) => {
      const s = items.find((x) => x.id === params['id']);
      return s
        ? HttpResponse.json(d(s))
        : HttpResponse.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 });
    }),
  );
  return { bodies, record };
}

describe('Ask partner', () => {
  it('shows the configured label on flagged cards and in the chip, which filters the list and stays in the URL', async () => {
    serve([flagged, plain]);
    const { user, router } = renderApp('/');
    const list = await screen.findByRole('region', { name: 'Pending suggestions' });
    const chip = await within(list).findByRole('button', { name: `${LABEL} (1)` });
    expect(chip).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => {
      expect(within(list).getAllByRole('link')).toHaveLength(2);
    });
    const cards = within(list).getAllByRole('link');
    expect(within(cards[0]!).getByText(LABEL)).toBeInTheDocument();
    expect(within(cards[1]!).queryByText(LABEL)).not.toBeInTheDocument();

    await user.click(chip);
    expect(router.state.location.search).toBe('?ask=partner');
    expect(within(list).getByRole('button', { name: `${LABEL} (1)` })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(within(list).getAllByRole('link')).toHaveLength(1);
    });
    expect(within(list).getByRole('link')).toHaveAttribute('href', `/suggestions/${ID1}?ask=partner`);
  });

  it('flags a suggestion with a question; a blank question is left out', async () => {
    const { bodies, record } = serve([plain]);
    server.use(
      http.post('*/api/suggestions/:id/ask-partner', async ({ request }) => {
        await record('ask', request);
        return HttpResponse.json({ ...plain, version: 1, askPartner: FLAG });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID2}`);
    await user.click(await screen.findByRole('button', { name: LABEL }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Question (optional)'), 'What was this?');
    await user.click(within(dialog).getByRole('button', { name: 'Flag' }));
    await waitFor(() => {
      expect(bodies['ask']).toEqual([{ version: 0, question: 'What was this?' }]);
    });

    await user.click(await screen.findByRole('button', { name: LABEL }));
    const again = await screen.findByRole('dialog');
    await user.type(within(again).getByLabelText('Question (optional)'), '   ');
    await user.click(within(again).getByRole('button', { name: 'Flag' }));
    await waitFor(() => {
      expect(bodies['ask']?.[1]).toEqual({ version: 0 });
    });
  });

  it('every open of the dialog starts empty: an earlier question is never sent again', async () => {
    serve([plain]);
    const { user } = renderApp(`/suggestions/${ID2}`);
    await user.click(await screen.findByRole('button', { name: LABEL }));
    const first = await screen.findByRole('dialog');
    await user.type(within(first).getByLabelText('Question (optional)'), 'What was this?');
    await user.click(within(first).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: LABEL }));
    const again = await screen.findByRole('dialog');
    expect(within(again).getByLabelText('Question (optional)')).toHaveValue('');
  });

  it('can’t flag while the form has unsaved edits', async () => {
    serve([plain]);
    const { user } = renderApp(`/suggestions/${ID2}`);
    const description = await screen.findByLabelText('Description');
    await user.clear(description);
    await user.type(description, 'Bakery on 5th');
    expect(screen.getByRole('button', { name: LABEL })).toBeDisabled();
  });

  it('shows the question; hand back saves the edits first, then clears the flag with the reply', async () => {
    const { bodies, record } = serve([flagged]);
    server.use(
      http.patch('*/api/suggestions/:id', async ({ request }) => {
        await record('edit', request);
        return HttpResponse.json({ ...flagged, version: 1 });
      }),
      http.post('*/api/suggestions/:id/answer-partner', async ({ request }) => {
        await record('answer', request);
        return HttpResponse.json({ ...flagged, askPartner: undefined, version: 2 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const banner = await screen.findByRole('note', { name: LABEL });
    expect(banner).toHaveTextContent('What was this?');
    expect(banner).toHaveTextContent('you@example.com');
    expect(screen.queryByRole('button', { name: LABEL })).not.toBeInTheDocument();

    const description = screen.getByLabelText('Description');
    await user.clear(description);
    await user.type(description, 'Coffee with a friend');
    await user.click(screen.getByRole('button', { name: 'Done, submit review' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Your changes are saved first.');
    await user.type(within(dialog).getByLabelText('Reply (optional)'), 'It was coffee');
    await user.click(within(dialog).getByRole('button', { name: 'Submit review' }));

    await waitFor(() => {
      expect(bodies['answer']).toEqual([{ version: 1, note: 'It was coffee' }]);
    });
    expect(bodies['edit']).toHaveLength(1);
    expect(bodies['edit']?.[0]).toMatchObject({
      version: 0,
      operations: [{ row: { description: 'Coffee with a friend' } }],
    });
  });

  it('a failed hand back keeps the dialog open with the reply, for a retry', async () => {
    serve([flagged]);
    server.use(
      http.post('*/api/suggestions/:id/answer-partner', () =>
        HttpResponse.json({ error: { code: 'internal', message: 'Internal error' } }, { status: 500 }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Done, submit review' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reply (optional)'), 'It was the bakery');
    await user.click(within(dialog).getByRole('button', { name: 'Submit review' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Submit review' })).toBeEnabled();
    });
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByLabelText('Reply (optional)')).toHaveValue('It was the bakery');
  });

  it('hand back without edits sends no PATCH', async () => {
    const { bodies, record } = serve([flagged]);
    server.use(
      http.post('*/api/suggestions/:id/answer-partner', async ({ request }) => {
        await record('answer', request);
        return HttpResponse.json({ ...flagged, askPartner: undefined, version: 1 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Done, submit review' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Submit review' }));
    await waitFor(() => {
      expect(bodies['answer']).toEqual([{ version: 0 }]);
    });
    expect(bodies['edit']).toBeUndefined();
  });

  it('a reader sees the flag and the question, but no buttons', async () => {
    serve([flagged]);
    server.use(http.get('*/api/me', () => HttpResponse.json({ email: 'you@example.com', permissions: ['read'] })));
    renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByRole('note', { name: LABEL })).toHaveTextContent('What was this?');
    expect(screen.queryByRole('button', { name: 'Done, submit review' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: LABEL })).not.toBeInTheDocument();
  });

  it('the history names the question and the reply', async () => {
    serve([plain], (s) => ({
      ...detail(s),
      interactions: [
        {
          suggestionId: s.id,
          id: '01JD00000000000000000000A1',
          at: '2026-11-20T16:00:00.000Z',
          action: 'ask_partner',
          userEmail: 'you@example.com',
          note: 'What was this?',
        },
        {
          suggestionId: s.id,
          id: '01JD00000000000000000000A2',
          at: '2026-11-20T17:00:00.000Z',
          action: 'answer_partner',
          userEmail: 'partner@example.com',
          note: 'It was coffee',
        },
      ],
    }));
    renderApp(`/suggestions/${ID2}`);
    const log = await screen.findByRole('region', { name: 'History of this suggestion' });
    expect(log).toHaveTextContent('Flagged for review');
    expect(log).toHaveTextContent('Question: What was this?');
    expect(log).toHaveTextContent('Review submitted');
    expect(log).toHaveTextContent('Reply: It was coffee');
  });
});
