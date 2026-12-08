// Shared steps for the e2e specs: reset the e2e API's world, sign in through test-login, read the fake sheet.
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { E2E_API_PORT } from './ports.js';

export const API_URL = `http://127.0.0.1:${String(E2E_API_PORT)}`;
export const OWNER = 'owner@example.com';
export const READER = 'reader@example.com';

/** Every spec starts from the same synthetic seed (`apps/api/src/e2e/seed.ts`). */
export async function reset(request: APIRequestContext): Promise<void> {
  const res = await request.post(`${API_URL}/__e2e/reset`);
  expect(res.status()).toBe(204);
}

/**
 * A real session cookie from `POST /api/auth/test-login` (NODE_ENV=test only), set through the page's own origin so
 * the browser stores it like the Google callback's. Then the app is opened.
 */
export async function signIn(page: Page, email = OWNER, path = '/'): Promise<void> {
  const res = await page.request.post('/api/auth/test-login', {
    data: { email },
    headers: { 'X-Requested-With': 'budget-helper' },
  });
  expect(res.status()).toBe(204);
  await page.goto(path);
}

export interface SheetRow {
  rowNumber: number;
  row: { date: string; description: string; category?: string; method?: string; priceCents: number } | null;
}

/** The fake sheet's rows per tab, as publishing left them. */
export async function sheet(request: APIRequestContext): Promise<Record<string, SheetRow[]>> {
  const res = await request.get(`${API_URL}/__e2e/sheet`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as Record<string, SheetRow[]>;
}

export async function spendingRow(request: APIRequestContext, rowNumber: number): Promise<SheetRow['row']> {
  return (await sheet(request))['spending']?.find((r) => r.rowNumber === rowNumber)?.row ?? null;
}
