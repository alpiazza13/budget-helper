// The Stage 7b screens end to end: the email viewer in a real browser (sandbox, CSP, inert links), Needs attention
// with Dismiss, dismissed emails in History, and the rules editor for an admin and a reader.
import { expect, test } from '@playwright/test';
import { READER, reset, signIn } from './helpers.js';

test.beforeEach(async ({ request }) => {
  await reset(request);
});

test('the email viewer renders the HTML sandboxed, loads nothing remote, and links do nothing', async ({ page }) => {
  // Chrome reports a request it then blocks with the CSP ("csp"); what matters is that none ever completes.
  const remote: string[] = [];
  const blocked: string[] = [];
  page.on('requestfinished', (r) => {
    if (r.url().includes('.example.com')) remote.push(r.url());
  });
  page.on('requestfailed', (r) => {
    if (r.url().includes('.example.com')) blocked.push(r.failure()?.errorText ?? '');
  });
  await signIn(page, undefined, '/attention');
  await page.getByRole('region', { name: 'Not recognized' }).getByText('Your receipt from Shop').click();

  const frame = page.frameLocator('iframe[title="Email (HTML)"]');
  await expect(frame.getByText('Thanks for shopping with us.')).toBeVisible();
  await expect(page.locator('iframe[title="Email (HTML)"]')).toHaveAttribute('sandbox', '');
  const link = frame.getByText('View order');
  await expect(link).not.toHaveAttribute('href', /.*/);
  await expect(link).toHaveAttribute('title', 'https://shop.example.com/order/1');
  await link.click();
  await expect(frame.getByText('Thanks for shopping with us.')).toBeVisible(); // still the email
  expect(page.context().pages()).toHaveLength(1); // no popup
  expect(remote).toEqual([]); // the tracking pixel never loaded…
  expect(blocked).toEqual(['csp']); // …because the email's CSP blocked it

  await page.getByRole('tab', { name: 'Headers' }).click();
  await expect(page.getByRole('tabpanel').getByText('Shop <receipts@shop.example.com>')).toBeVisible();
});

test('Needs attention lists unrecognized and ignored emails; Dismiss moves one to History', async ({ page }) => {
  await signIn(page, undefined, '/attention');
  await expect(page.getByLabel('2 waiting')).toBeVisible();
  const ignored = page.getByRole('region', { name: 'Ignored by the app' });
  await ignored.getByText('Pal Person requests $5.00').click();
  await expect(page.getByText(/Venmo request or monthly statement/)).toBeVisible();

  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.getByRole('dialog', { name: 'Dismiss this email?' }).getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByText('Dismissed.')).toBeVisible();
  await expect(ignored.getByText('No ignored emails.')).toBeVisible();
  await expect(page.getByLabel('1 waiting')).toBeVisible();

  await page.goto('/history?show=dismissed');
  await page.getByRole('region', { name: 'Ignored by the app' }).getByText('Pal Person requests $5.00').click();
  await expect(page.getByRole('article', { name: 'Open email' }).getByText(/by owner@example.com/)).toBeVisible();
});

test('an admin saves a new rules version; a reader sees the rules read-only', async ({ page, browser }) => {
  await signIn(page, undefined, '/rules');
  const text = page.getByLabel('Rules text');
  await expect(text).toHaveValue('Groceries: put the store name in Period.');
  await text.fill('Groceries: put the store name in Period. Subway: the weekly range.');
  await page.getByRole('button', { name: 'Save as new version' }).click();
  await expect(page.getByText('Saved as version 2.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Rules versions' }).getByRole('button')).toHaveCount(2);

  const reader = await browser.newPage();
  await signIn(reader, READER, '/rules');
  await expect(reader.getByLabel('Rules text')).toHaveValue(/Subway: the weekly range\./);
  await expect(reader.getByLabel('Rules text')).not.toBeEditable();
  await expect(reader.getByRole('button', { name: 'Save as new version' })).toHaveCount(0);
  await reader.close();
});
