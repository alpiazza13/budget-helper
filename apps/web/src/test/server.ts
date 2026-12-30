/**
 * The fake API for the web tests (MSW): intercepts the app's fetches in Node. Every test starts with a signed-in
 * writer and empty lists; tests override single routes with `server.use(...)`. All data is synthetic.
 */
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';

export const ME = { email: 'you@example.com', permissions: ['read', 'write'] };

export const SYNC_STATUS = {
  initialized: true,
  lastRunAt: '2026-11-20T15:00:00.000Z',
  lastSuccessAt: '2026-11-20T15:00:00.000Z',
  pendingCount: 0,
  resolveAction: 'none',
  gmailAccount: 'inbox@example.com',
  partnerReviewLabel: 'Ask partner',
  partnerTabLabel: 'Partner spending',
  // Placeholder names (issue #40): the real headers name people and come only from config.
  mfaOwesHeaders: ['Partner Name owes First Last', 'Friend One owes First Last', 'Partner Name owes Friend One'],
};

export const TABS = {
  tabs: [
    {
      tabKey: 'spending',
      headers: ['Date', 'Description', 'Category', 'Method', 'Price', 'Period'],
      dateFormat: 'M/D/YYYY',
      categories: ['Groceries', 'Dining', 'Transit'],
      methods: ['Card A', 'Card B', 'Venmo'],
      locations: [],
      groceryStores: ['corner grocer', "market & co's"],
      periods: ['2026', 'Jan'],
    },
    {
      tabKey: 'partner_spending',
      headers: ['Date', 'Description', 'Category', 'Method', 'Price', 'Period'],
      dateFormat: 'M/D/YYYY',
      categories: ['Groceries', 'Dining'],
      methods: ['Card C', 'Venmo'],
      locations: [],
      groceryStores: ['corner grocer', "market & co's"],
      periods: ['2026', 'Nov'],
    },
    {
      tabKey: 'calcio',
      headers: ['Date', 'Duration (minutes)', 'Location', 'Price', 'Notes', 'period'],
      dateFormat: 'M/D/YY',
      categories: [],
      methods: [],
      locations: ['Field B', 'Field A'],
      groceryStores: [],
      periods: [],
    },
    {
      tabKey: 'mfa_money',
      headers: [
        'Item',
        'Date',
        'Price',
        'Who Paid',
        'Partner Name owes First Last',
        'Friend One owes First Last',
        'Partner Name owes Friend One',
        'notes',
      ],
      dateFormat: 'M/D/YYYY',
      categories: [],
      methods: [],
      locations: [],
      groceryStores: [],
      periods: [],
    },
  ],
};

export const emptyPage = { items: [] };

export const defaultHandlers = [
  http.get('*/api/me', () => HttpResponse.json(ME)),
  http.get('*/api/suggestions', () => HttpResponse.json(emptyPage)),
  http.get('*/api/meta/tabs', () => HttpResponse.json(TABS)),
  http.get('*/api/sync/status', () => HttpResponse.json(SYNC_STATUS)),
  // Needs attention's count in the nav lists waiting emails on every screen.
  http.get('*/api/emails', () => HttpResponse.json(emptyPage)),
  http.get('*/api/rules', () => HttpResponse.json({ rules: null })),
  http.get('*/api/rules/versions', () => HttpResponse.json({ versions: [] })),
];

export const server = setupServer(...defaultHandlers);
