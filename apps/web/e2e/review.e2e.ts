// The review loop end to end (Stage 7b "Done when"): sign-in, approve, edit, reject, reimbursement.
// The seed's sheet has rows 2–4 in Spending; a new row lands in row 5.
import { expect, test, type Page } from '@playwright/test';
import { reset, signIn, spendingRow } from './helpers.js';

test.beforeEach(async ({ request }) => {
  await reset(request);
});

const card = (page: Page, text: string) =>
  page.getByRole('region', { name: 'Pending suggestions' }).getByRole('link').filter({ hasText: text });

test('sign-in: no session shows the sign-in page; test-login opens the inbox', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute(
    'href',
    '/api/auth/google/start',
  );
  await signIn(page);
  await expect(card(page, 'Corner Grocer')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Pending suggestions' }).getByRole('listitem')).toHaveCount(4);
});

test('approve writes the row to the sheet and moves the suggestion to History', async ({ page, request }) => {
  await signIn(page);
  await card(page, 'Corner Grocer').click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText(/^Published: /)).toBeVisible();
  await expect(card(page, 'Corner Grocer')).toHaveCount(0);
  expect(await spendingRow(request, 5)).toMatchObject({ description: 'Corner Grocer', priceCents: 4217 });

  await page.getByRole('navigation', { name: 'Screens' }).getByRole('link', { name: 'History' }).click();
  await expect(page.getByRole('region', { name: 'History' }).getByText('Corner Grocer')).toBeVisible();
});

test('edit then approve publishes what is on screen', async ({ page, request }) => {
  await signIn(page);
  await card(page, 'Coffee Spot').click();
  const price = page.getByLabel('Price', { exact: true });
  await price.fill('7.25');
  await page.getByLabel('Description').fill('Coffee Spot, oat latte');
  await page.getByRole('button', { name: 'Approve with changes' }).click();
  await expect(page.getByText(/^Published: /)).toBeVisible();
  expect(await spendingRow(request, 5)).toMatchObject({ description: 'Coffee Spot, oat latte', priceCents: 725 });
});

test('reject with a note writes nothing and shows the note in History', async ({ page, request }) => {
  await signIn(page);
  await card(page, 'Gadget Store').click();
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Reject this suggestion?' });
  await dialog.getByLabel('Note (optional)').fill('Returned it');
  await dialog.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByText('Rejected.')).toBeVisible();
  expect(await spendingRow(request, 5)).toBeNull();

  await page.goto('/history?show=rejected');
  await page.getByRole('region', { name: 'History' }).getByText('Gadget Store').click();
  await expect(page.getByText('Note: Returned it')).toBeVisible();
});

test('reimbursement: pick the original row, approve, and its price goes down', async ({ page, request }) => {
  await signIn(page);
  await card(page, 'Reimbursement').click();
  const picker = page.getByLabel('Pick the original row for operation 1');
  const dinner = picker.getByRole('listitem').filter({ hasText: 'Dinner at Trattoria' });
  await dinner.getByRole('button', { name: 'Use this row' }).click();
  await expect(page.getByText('Row 3 picked.')).toBeVisible();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText(/^Published: /)).toBeVisible();
  expect(await spendingRow(request, 3)).toMatchObject({ description: 'Dinner at Trattoria', priceCents: 3000 });
});
