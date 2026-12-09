// README screenshots (`pnpm screenshots`, screenshots.config.ts): walks the main screens over the demo seed
// (apps/api/src/e2e/demo-seed.ts) and saves a PNG of each to docs/screenshots/. One test, in order: later shots show
// what earlier steps approved (History). Not run by `pnpm e2e` or CI (its testMatch is `*.e2e.ts`).
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { reset, signIn } from './helpers.js';

/** demo-seed.ts's DEMO_USER: no `site_name`, so the header shows the public name. */
const DEMO_USER = 'you@example.com';
const OUT = resolve(import.meta.dirname, '..', '..', '..', 'docs', 'screenshots');

const card = (page: Page, text: string) =>
  page.getByRole('region', { name: 'Pending suggestions' }).getByRole('link').filter({ hasText: text });

async function shot(page: Page, name: string): Promise<void> {
  await page.mouse.move(0, 0); // no hover highlight
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: resolve(OUT, `${name}.png`),
    animations: 'disabled',
    caret: 'hide',
    // Notices from earlier steps ("Published: …") would linger into later shots.
    style: '[data-sonner-toaster] { display: none !important; }',
  });
}

async function approve(page: Page, name: string | RegExp): Promise<void> {
  await page.getByRole('button', { name, exact: typeof name === 'string' }).click();
  await expect(page.getByText(/^Published: /).last()).toBeVisible();
}

test('README screenshots', async ({ page, request }) => {
  await reset(request);

  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in with Google' })).toBeVisible();
  await shot(page, '01-sign-in');

  // The inbox: a card purchase open next to the alert it came from.
  await signIn(page, DEMO_USER);
  await card(page, 'Corner Grocer').click();
  await page.getByRole('button', { name: 'Show email' }).click();
  await expect(page.getByRole('button', { name: 'Hide email' })).toBeVisible();
  await page.waitForLoadState('networkidle'); // the email's HTML in its sandboxed frame
  await shot(page, '02-inbox');
  await page.getByRole('button', { name: 'Hide email' }).click();

  // Editing: what changed turns Approve into "Approve with changes".
  await card(page, 'Noodle Bar').click();
  await expect(page.getByLabel('Description')).toHaveValue('Noodle Bar');
  await page.getByLabel('Description').fill('Noodle Bar, takeout');
  await page.getByLabel('Price', { exact: true }).fill('42.40');
  await expect(page.getByRole('button', { name: 'Approve with changes' })).toBeVisible();
  await shot(page, '03-edit');
  await approve(page, 'Approve with changes');

  // One purchase split across Spending and Partner spending.
  await card(page, 'Hardware Shop').click();
  await expect(page.getByLabel('Price', { exact: true })).toHaveValue('112.50');
  await page.getByRole('group', { name: 'Operation 1' }).getByLabel('Price', { exact: true }).fill('80.00');
  await page.getByRole('button', { name: '+ Add row' }).click();
  const added = page.getByRole('group', { name: 'Operation 2' });
  await added.getByRole('combobox', { name: 'Tab' }).click();
  await page.getByRole('option', { name: 'Partner spending', exact: true }).click();
  await added.getByLabel('Description').fill('Hardware Shop, shelf brackets');
  await added.getByRole('combobox', { name: 'Category' }).click();
  await page.getByRole('option', { name: 'Home', exact: true }).click();
  await added.getByRole('combobox', { name: 'Method' }).click();
  await page.getByRole('option', { name: 'Partner Card', exact: true }).click();
  await added.getByLabel('Price', { exact: true }).fill('32.50');
  await expect(page.getByLabel('Rows total')).toHaveText('Rows total $112.50 · email amount $112.50');
  await shot(page, '04-split');
  await approve(page, 'Approve with changes');

  // A Venmo reimbursement: pick the row it pays back.
  await card(page, 'Reimbursement').click();
  const picker = page.getByLabel('Pick the original row for operation 1');
  await expect(picker.getByRole('listitem').filter({ hasText: 'Pizza night' })).toBeVisible();
  await shot(page, '05-reimbursement');
  await picker
    .getByRole('listitem')
    .filter({ hasText: 'Pizza night' })
    .getByRole('button', { name: 'Use this row' })
    .click();
  await approve(page, 'Approve');

  // Needs attention: an email no parser knows, open in the sandboxed viewer.
  await page.goto('/attention');
  await page.getByText('Your order has shipped').click();
  await expect(page.getByRole('article', { name: 'Open email' })).toBeVisible();
  await shot(page, '06-needs-attention');

  // History: the edited suggestion's log says what changed.
  await page.goto('/history?show=published');
  await page.getByRole('region', { name: 'History' }).getByText('Noodle Bar, takeout').click();
  await expect(page.getByText(/Price: \$38\.40 → \$42\.40/)).toBeVisible();
  await shot(page, '07-history');
});
