// The Stage 7b screens end to end: the email viewer in a real browser (sandbox, CSP, inert links), Needs attention
// with Dismiss, dismissed emails in History, and the rules editor for an admin and a reader.
import { expect, test } from '@playwright/test';
import { READER, reset, signIn, spendingRow } from './helpers.js';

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
  // No element anywhere in the frame (open shadow roots included: CSS locators pierce them) has a link.
  await expect(frame.getByText('Svg link')).toBeAttached(); // the payloads were rendered…
  await expect(frame.locator('a[title="https://shop.example.com/order/1"]')).toHaveCount(1); // …the frame is reached…
  await expect(frame.locator('template')).toHaveCount(0); // …the <template> was removed…
  await expect(frame.getByText('Shadow')).toHaveCount(0); // …so no shadow root was built from it…
  await expect(frame.locator('[href], a[target], [*|href]')).toHaveCount(0); // …and no link anywhere
  await expect(frame.locator('set, animate')).toHaveCount(0);
  await expect.poll(() => blocked).toEqual(['csp']); // the tracking pixel was blocked by the email's CSP…
  expect(remote).toEqual([]); // …and nothing reached the network

  await page.getByRole('tab', { name: 'Headers' }).click();
  await expect(page.getByRole('tabpanel').getByText('Shop <receipts@shop.example.com>')).toBeVisible();
});

test('Needs attention lists unrecognized and ignored emails; Dismiss moves one to History', async ({ page }) => {
  await signIn(page, undefined, '/attention');
  await expect(page.getByLabel('3 waiting')).toBeVisible();
  // A message sync gave up on (seed `m-x1`): no content, an Open in Gmail link (item 3 before Stage 8).
  await page.getByRole('region', { name: 'Couldn’t be read' }).getByText('Message m-x1').click();
  const pane = page.getByRole('article', { name: 'Open email' });
  await expect(pane.getByText(/it couldn’t be fetched from Gmail \(3 tries\)/)).toBeVisible();
  await expect(pane.getByRole('link', { name: 'Open in Gmail' })).toHaveAttribute(
    'href',
    'https://accounts.google.com/AccountChooser?Email=inbox%40example.com&continue=https://mail.google.com/mail/%23all/m-x1',
  );
  await expect(pane.getByRole('tab')).toHaveCount(0);

  const ignored = page.getByRole('region', { name: 'Ignored by the app' });
  await ignored.getByText('Pal Person requests $5.00').click();
  await expect(page.getByText(/Venmo request or monthly statement/)).toBeVisible();

  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.getByRole('dialog', { name: 'Dismiss this email?' }).getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByText('Dismissed.')).toBeVisible();
  await expect(ignored.getByText('No ignored emails.')).toBeVisible();
  await expect(page.getByLabel('2 waiting')).toBeVisible();

  await page.goto('/history?show=dismissed');
  await page.getByRole('region', { name: 'Ignored by the app' }).getByText('Pal Person requests $5.00').click();
  await expect(page.getByRole('article', { name: 'Open email' }).getByText(/by owner@example.com/)).toBeVisible();
});

test('Add to budget: an ignored email is filled in next to itself, approved into the sheet, and leaves the list', async ({
  page,
  request,
}) => {
  await signIn(page, undefined, '/attention');
  await expect(page.getByLabel('3 waiting')).toBeVisible();
  await page.getByRole('region', { name: 'Ignored by the app' }).getByText('Pal Person requests $5.00').click();
  await page.getByRole('button', { name: 'Add to budget' }).click();

  const open = page.getByRole('article', { name: 'Open suggestion' });
  await expect(open.getByRole('heading', { name: 'Added from email' })).toBeVisible();
  await expect(page).toHaveURL(/\/attention\/suggestions\//);
  await expect(page.getByLabel('2 waiting')).toBeVisible(); // the email left Needs attention at once
  await expect(open.getByText('Pal Person requests $5.00 for snacks.')).toBeVisible(); // the email, shown open
  // Prefilled by code: the one amount in the email.
  await expect(open.getByLabel('Price', { exact: true })).toHaveValue('5.00');
  await open.getByRole('combobox', { name: 'Tab' }).click();
  // The e2e API sets PARTNER_TAB_LABEL to "Partner Name spending", so the configured name must reach the picker.
  await expect(page.getByRole('option', { name: 'Partner Name spending', exact: true })).toBeVisible();
  await page.getByRole('option', { name: 'Spending', exact: true }).click();
  await open.getByLabel('Description').fill('Snacks for Pal Person');
  await open.getByRole('combobox', { name: 'Category' }).click();
  await page.getByRole('option', { name: 'Groceries', exact: true }).click();
  await open.getByRole('combobox', { name: 'Method' }).click();
  await page.getByRole('option', { name: 'Venmo', exact: true }).click();
  await open.getByRole('button', { name: 'Approve with changes' }).click();
  await expect(page.getByText(/^Published: /)).toBeVisible();
  await expect(page).toHaveURL(/\/attention$/);
  expect(await spendingRow(request, 5)).toMatchObject({
    description: 'Snacks for Pal Person',
    category: 'Groceries',
    method: 'Venmo',
    priceCents: 500,
  });

  // History shows who added it.
  await page.goto('/history?show=published');
  await page.getByRole('region', { name: 'History' }).getByText('Snacks for Pal Person').click();
  await expect(page.getByText(/Added from email/).first()).toBeVisible();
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
