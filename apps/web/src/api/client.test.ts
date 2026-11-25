import { Suggestion } from '@budget-helper/contracts';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { suggestion } from '../test/factories';
import { server } from '../test/server';
import { ApiRequestError, api, CSRF_HEADER, unwrap, UnexpectedResponseError } from './client';
import { toWire } from './wire';

describe('api client', () => {
  it('sends the CSRF header on POST and PATCH, not on GET', async () => {
    const seen: Record<string, string | null> = {};
    server.use(
      http.get('*/api/sync/status', ({ request }) => {
        seen['GET'] = request.headers.get(CSRF_HEADER);
        return HttpResponse.json({ initialized: true, pendingCount: 0 });
      }),
      http.post('*/api/sync', ({ request }) => {
        seen['POST'] = request.headers.get(CSRF_HEADER);
        return HttpResponse.json({ runId: '01JD0000000000000000000009' }, { status: 202 });
      }),
      http.patch('*/api/suggestions/:id', ({ request }) => {
        seen['PATCH'] = request.headers.get(CSRF_HEADER);
        return HttpResponse.json(suggestion());
      }),
    );
    await api.GET('/api/sync/status');
    await api.POST('/api/sync');
    await api.PATCH('/api/suggestions/{id}', { params: { path: { id: 'x' } }, body: { version: 0, operations: [] } });
    expect(seen).toEqual({ GET: null, POST: 'budget-helper', PATCH: 'budget-helper' });
  });

  it('turns an error body into ApiRequestError with its code and Retry-After', async () => {
    server.use(
      http.post('*/api/sync', () =>
        HttpResponse.json(
          { error: { code: 'rate_limited', message: 'Too soon', details: { retryAfterSeconds: 240 } } },
          { status: 429, headers: { 'Retry-After': '240' } },
        ),
      ),
    );
    const e: unknown = await Promise.resolve()
      .then(async () => unwrap(await api.POST('/api/sync'), Suggestion))
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ApiRequestError);
    expect(e).toMatchObject({ status: 429, code: 'rate_limited', retryAfterSeconds: 240 });
  });

  it('names an error without a JSON body by its status', async () => {
    server.use(http.get('*/api/me', () => new HttpResponse('Bad gateway', { status: 502 })));
    const e: unknown = await Promise.resolve()
      .then(async () => unwrap(await api.GET('/api/me'), Suggestion))
      .catch((err: unknown) => err);
    expect(e).toMatchObject({ status: 502, code: 'http_502' });
  });

  it('refuses a 2xx body that does not match the contract', async () => {
    server.use(http.get('*/api/suggestions/:id', () => HttpResponse.json({ id: 'not a suggestion' })));
    const e: unknown = await Promise.resolve()
      .then(async () => unwrap(await api.GET('/api/suggestions/{id}', { params: { path: { id: 'x' } } }), Suggestion))
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(UnexpectedResponseError);
  });
});

describe('toWire', () => {
  it('drops an absent period and never sends an adjust’s row', () => {
    expect(
      toWire({
        type: 'append',
        tabKey: 'spending',
        row: { date: '2026-11-20', description: 'A', category: 'B', method: 'C', priceCents: 1, period: undefined },
      }),
    ).toEqual({
      type: 'append',
      tabKey: 'spending',
      row: { date: '2026-11-20', description: 'A', category: 'B', method: 'C', priceCents: 1 },
    });
    expect(
      toWire({
        type: 'adjust',
        tabKey: 'spending',
        deltaCents: -3000,
        rowRef: { rowNumber: 5, expected: { date: '2026-11-14', description: 'Dinner', priceCents: 6000 } },
      }),
    ).toEqual({ type: 'adjust', tabKey: 'spending', deltaCents: -3000 });
  });
});
