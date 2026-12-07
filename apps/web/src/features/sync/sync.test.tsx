import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../../test/render';
import { server, SYNC_STATUS } from '../../test/server';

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
          partnerTabLabel: 'Partner spending',
          mfaOwesHeaders: SYNC_STATUS.mfaOwesHeaders,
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

  describe('AI health (item 7 before Stage 8)', () => {
    const at = new Date(Date.now() - 12 * 60_000).toISOString();
    const withIssue = (lastAiIssue: object) => {
      server.use(
        http.get('*/api/sync/status', () =>
          HttpResponse.json({ ...SYNC_STATUS, lastRunAt: at, lastSuccessAt: at, lastAiIssue }),
        ),
      );
    };

    it.each([
      [{ kind: 'failed', code: 'http_401', failures: 2, skipped: 0 }, 'AI unavailable', /API key was rejected/, true],
      [{ kind: 'failed', code: 'http_400', failures: 1, skipped: 0 }, 'AI unavailable', /credit balance/, true],
      [
        { kind: 'failed', code: 'http_429', failures: 1, skipped: 0 },
        'AI errors',
        /clears by itself \(http_429\)/,
        false,
      ],
      [{ kind: 'limit', failures: 0, skipped: 3, limit: 'day' }, 'AI limit reached', /daily AI call limit/, false],
    ] as const)('%o → amber chip "%s", banner only when it needs fixing', async (issue, suffix, sentence, banner) => {
      withIssue({ at, ...issue });
      renderApp();
      const chip = await screen.findByTestId('sync-chip');
      await waitFor(() => {
        expect(chip).toHaveTextContent(`Synced 12 min ago · 0 pending · ${suffix}`);
      });
      expect(chip.getAttribute('title')).toMatch(sentence);
      expect(chip.getAttribute('title')).toMatch(/\(12 min ago\)$/);
      expect(chip.className).toMatch(/warning/);
      if (banner) {
        const alert = await screen.findByRole('alert', { name: 'AI unavailable' });
        expect(alert).toHaveTextContent(sentence);
        expect(alert).toHaveTextContent('Last seen 12 min ago.');
      } else {
        expect(screen.queryByRole('alert', { name: 'AI unavailable' })).toBeNull();
      }
    });

    it('no issue: the chip is not amber and there is no banner', async () => {
      server.use(
        http.get('*/api/sync/status', () => HttpResponse.json({ ...SYNC_STATUS, lastRunAt: at, lastSuccessAt: at })),
      );
      renderApp();
      const chip = await screen.findByTestId('sync-chip');
      await waitFor(() => {
        expect(chip).toHaveTextContent('Synced 12 min ago · 0 pending');
      });
      expect(chip).not.toHaveTextContent('AI');
      expect(chip.className).not.toMatch(/warning/);
      expect(screen.queryByRole('alert', { name: 'AI unavailable' })).toBeNull();
    });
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
          partnerTabLabel: 'Partner spending',
          mfaOwesHeaders: SYNC_STATUS.mfaOwesHeaders,
        }),
      ),
    );
    renderApp();
    await waitFor(() => {
      expect(screen.getByTestId('sync-chip')).toHaveTextContent('Sync not set up');
    });
  });
});
