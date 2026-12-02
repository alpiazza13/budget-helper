// The partner tab's name in the app (`PARTNER_TAB_LABEL`, from the sync status): card, editor, approve toast.
import type { Suggestion } from '@budget-helper/contracts';
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, purchaseOp, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { server, SYNC_STATUS } from '../../test/server';

const LABEL = 'Partner Name spending';
// `Card C`: a method the fake partner tab's Method list offers, so Approve isn't blocked.
const partnerRow = suggestion({
  id: ID1,
  operations: [{ ...purchaseOp, tabKey: 'partner_spending', row: { ...purchaseOp.row, method: 'Card C' } }],
});

function serve(s: Suggestion, partnerTabLabel: string) {
  server.use(
    http.get('*/api/sync/status', () => HttpResponse.json({ ...SYNC_STATUS, partnerTabLabel })),
    http.get('*/api/suggestions', ({ request }) =>
      HttpResponse.json({ items: new URL(request.url).searchParams.get('status') === 'pending' ? [s] : [] }),
    ),
    http.get('*/api/suggestions/:id', () => HttpResponse.json(detail(s))),
    http.post('*/api/suggestions/:id/approve', () =>
      HttpResponse.json({
        ...s,
        status: 'published',
        version: s.version + 2,
        opStatus: [{ index: 0, state: 'done', rowNumber: 12 }],
      }),
    ),
  );
}

describe('partner tab label', () => {
  it('names the partner tab with the configured label on the card, in the editor and in the approve toast', async () => {
    serve(partnerRow, LABEL);
    const { user } = renderApp(`/suggestions/${ID1}`);
    const list = await screen.findByRole('region', { name: 'Pending suggestions' });
    const [card] = await within(list).findAllByRole('link');
    expect(await within(card!).findByText(LABEL)).toBeInTheDocument();
    expect(await screen.findByText(`New row · ${LABEL}`)).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(`Published: ${LABEL} row 12.`)).toBeInTheDocument();
  });

  it('falls back to "Partner spending" while the sync status is unavailable', async () => {
    serve(partnerRow, LABEL);
    server.use(
      http.get('*/api/sync/status', () =>
        HttpResponse.json({ error: { code: 'internal', message: 'x' } }, { status: 500 }),
      ),
    );
    renderApp(`/suggestions/${ID1}`);
    const list = await screen.findByRole('region', { name: 'Pending suggestions' });
    const [card] = await within(list).findAllByRole('link');
    expect(await within(card!).findByText('Partner spending')).toBeInTheDocument();
    expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
  });
});
