// The review loop end to end (Stage 7b "Done when"): sign-in, approve, edit, a split into two rows (issue #39),
// reject, reimbursement, Ask partner.
// The seed's sheet has rows 2–4 in Spending; a new row lands in row 5.
import { expect, test, type Page } from '@playwright/test';
import { READER, reset, sheet, signIn, spendingRow } from './helpers.js';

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

test('site name: public before sign-in and for a user without `site_name`, private for the owner (issue #46)', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toBeVisible();
  await expect(page).toHaveTitle('Budget Helper');
  expect(await page.content()).not.toContain('Private Site Name');

  await signIn(page);
  await expect(page.getByRole('banner').getByRole('heading', { name: 'Private Site Name' })).toBeVisible();
  await expect(page).toHaveTitle('Private Site Name');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toBeVisible();
  await expect(page).toHaveTitle('Budget Helper');

  await signIn(page, READER);
  await expect(page.getByRole('banner').getByRole('heading', { name: 'Budget Helper' })).toBeVisible();
  await expect(page).toHaveTitle('Budget Helper');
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

test('split: a purchase approved as two rows on the two spending tabs (issue #39)', async ({ page, request }) => {
  await signIn(page);
  await card(page, 'Corner Grocer').click();
  await page.getByRole('group', { name: 'Operation 1' }).getByLabel('Price', { exact: true }).fill('22.17');
  await page.getByRole('button', { name: '+ Add row' }).click();
  const added = page.getByRole('group', { name: 'Operation 2' });
  await added.getByRole('combobox', { name: 'Tab' }).click();
  // The e2e API's PARTNER_TAB_LABEL.
  await page.getByRole('option', { name: 'Partner Name spending', exact: true }).click();
  await added.getByRole('combobox', { name: 'Category' }).click();
  await page.getByRole('option', { name: 'Health' }).click();
  await added.getByRole('combobox', { name: 'Method' }).click();
  await page.getByRole('option', { name: 'Venmo' }).click();
  await added.getByLabel('Price', { exact: true }).fill('20');
  await expect(page.getByLabel('Rows total')).toHaveText('Rows total $42.17 · email amount $42.17');
  await page.getByRole('button', { name: 'Approve with changes' }).click();
  await expect(page.getByText(/^Published: /)).toBeVisible();
  expect(await spendingRow(request, 5)).toMatchObject({ description: 'Corner Grocer', priceCents: 2217 });
  const partner = (await sheet(request))['partner_spending']?.find((r) => r.rowNumber === 3)?.row;
  expect(partner).toMatchObject({
    description: 'Corner Grocer',
    category: 'Health',
    method: 'Venmo',
    priceCents: 2000,
  });
});

test('MFA money: a purchase kept on Spending plus a split MFA row (issue #40)', async ({ page, request }) => {
  await signIn(page);
  await card(page, 'Corner Grocer').click();
  await page.getByRole('button', { name: '+ Add row' }).click();
  const added = page.getByRole('group', { name: 'Operation 2' });
  await added.getByRole('combobox', { name: 'Tab' }).click();
  await page.getByRole('option', { name: 'MFA money', exact: true }).click();
  // The price comes from the row before; Who Paid is the default payer (placeholder names, from the e2e config).
  await expect(added.getByLabel('Price', { exact: true })).toHaveValue('42.17');
  await expect(added.getByRole('combobox', { name: 'Who Paid' })).toHaveText('First Last');
  await added.getByRole('button', { name: 'Split price' }).click();
  await expect(added.getByLabel('Partner Name owes First Last')).toHaveValue('14.05');
  await expect(added.getByLabel('Friend One owes First Last')).toHaveValue('14.05');
  await expect(page.getByLabel('Rows total')).toHaveCount(0);
  await page.getByRole('button', { name: 'Approve with changes' }).click();
  await expect(page.getByText(/^Published: /)).toBeVisible();
  expect(await spendingRow(request, 5)).toMatchObject({ description: 'Corner Grocer', priceCents: 4217 });
  const mfa = (await sheet(request))['mfa_money']?.find((r) => r.rowNumber === 2)?.row;
  expect(mfa).toEqual({
    item: 'Corner Grocer',
    date: '2026-11-20',
    priceCents: 4217,
    whoPaid: 'First Last',
    owesCents: [1405, 1405, null],
  });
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

test('Ask partner: flag with a question, the filtered list, hand back with an edit, then approve', async ({
  page,
  request,
}) => {
  // The e2e API sets PARTNER_REVIEW_LABEL to "Ask Partner Name", so the configured label must reach the screen.
  await signIn(page);
  await card(page, 'Coffee Spot').click();
  await page.getByRole('button', { name: 'Ask Partner Name', exact: true }).click();
  const ask = page.getByRole('dialog', { name: 'Ask Partner Name?' });
  await ask.getByLabel('Question (optional)').fill('What was this?');
  await ask.getByRole('button', { name: 'Flag' }).click();
  await expect(page.getByRole('note', { name: 'Ask Partner Name' })).toContainText('What was this?');

  const list = page.getByRole('region', { name: 'Pending suggestions' });
  await list.getByRole('button', { name: 'Ask Partner Name (1)' }).click();
  await expect(page).toHaveURL(/\?ask=partner$/);
  await expect(list.getByRole('listitem')).toHaveCount(1);

  await page.getByLabel('Description').fill('Coffee with a friend');
  await page.getByRole('button', { name: 'Done, submit review' }).click();
  const back = page.getByRole('dialog', { name: 'Submit review?' });
  await back.getByLabel('Reply (optional)').fill('It was coffee');
  await back.getByRole('button', { name: 'Submit review' }).click();
  await expect(page.getByText('Review submitted.')).toBeVisible();
  await expect(list.getByRole('button', { name: 'Ask Partner Name (0)' })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(0);

  await page.goto('/');
  await card(page, 'Coffee with a friend').click();
  await expect(page.getByText('Question: What was this?')).toBeVisible();
  await expect(page.getByText('Reply: It was coffee')).toBeVisible();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText(/^Published: /)).toBeVisible();
  expect(await spendingRow(request, 5)).toMatchObject({ description: 'Coffee with a friend', priceCents: 650 });
});
