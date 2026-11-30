import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../../test/render';
import { server } from '../../test/server';

describe('sync chip', () => {
  it('shows when the last sync succeeded and how many are pending', async () => {
    const at = new Date(Date.now() - 12 * 60_000).toISOString();
    server.use(
      http.get('*/api/sync/status', () =>
        HttpResponse.json({
          initialized: true,
          lastRunAt: at,
          lastSuccessAt: at,
          pendingCount: 3,
          resolveAction: 'none',
          gmailAccount: 'inbox@example.com',
          partnerReviewLabel: 'Ask partner',
        }),
      ),
    );
    renderApp();
    await waitFor(() => {
      expect(screen.getByTestId('sync-chip')).toHaveTextContent('Synced 12 min ago · 3 pending');
    });
  });

  it('starts a sync', async () => {
    server.use(
      http.post('*/api/sync', () => HttpResponse.json({ runId: '01JD0000000000000000000009' }, { status: 202 })),
    );
    const { user } = renderApp();
    await user.click(await screen.findByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText(/Sync started/)).toBeInTheDocument();
  });

  it('says how long to wait when a sync ran recently (429 with Retry-After)', async () => {
    server.use(
      http.post('*/api/sync', () =>
        HttpResponse.json(
          { error: { code: 'rate_limited', message: 'x', details: { retryAfterSeconds: 200 } } },
          { status: 429, headers: { 'Retry-After': '200' } },
        ),
      ),
    );
    const { user } = renderApp();
    await user.click(await screen.findByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText('A sync ran recently. Try again in 4 minutes.')).toBeInTheDocument();
  });

  it('flags a sync that was never set up', async () => {
    server.use(
      http.get('*/api/sync/status', () =>
        HttpResponse.json({
          initialized: false,
          pendingCount: 0,
          resolveAction: 'none',
          gmailAccount: 'inbox@example.com',
          partnerReviewLabel: 'Ask partner',
        }),
      ),
    );
    renderApp();
    await waitFor(() => {
      expect(screen.getByTestId('sync-chip')).toHaveTextContent('Sync not set up');
    });
  });
});
