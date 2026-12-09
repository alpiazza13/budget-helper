/**
 * A fuller synthetic world for the README screenshots (`pnpm screenshots`, LOCAL_DEV "Screenshots"): the e2e API
 * started with `E2E_SEED=demo`. Not used by the e2e tests, which keep `seed.ts`. Times are relative to the clock, so
 * the inbox reads "today" whenever the screenshots are taken. Placeholder people only (First Last, Partner Name,
 * Friend One…; CLAUDE.md rule 1); businesses and places are generic.
 */
import { testing, type Clock } from '@budget-helper/app-services';
import type { CalcioRow, Operation, ParsedEvent, SpendingRow, Suggestion, TabKey } from '@budget-helper/contracts';
import { localDateOf } from '@budget-helper/domain';
import { MemoryUsers, makeStores } from '../test-helpers.js';
import { emailSeed, storeEmails, type EmailSeed, type World } from './seed.js';

/** The account the screenshots sign in as: every permission but `site_name`, so the public name shows (issue #46). */
export const DEMO_USER = 'you@example.com';

const CATEGORIES = ['Groceries', 'Dining', 'Transit', 'Home', 'Entertainment', 'Health', 'Shopping', 'Travel', 'Gifts'];
const METHODS = ['Everyday Card', 'Travel Card', 'Partner Card', 'Venmo', 'Cash'];

/** Suggestion IDs the screenshot script opens. */
export const DEMO_IDS = {
  grocer: testing.sid(101),
  noodles: testing.sid(102),
  concert: testing.sid(103),
  pizza: testing.sid(104),
  calcio: testing.sid(105),
  hardware: testing.sid(106),
  pharmacy: testing.sid(107),
  bookshop: testing.sid(108),
};

export async function seedDemo(clock: Clock): Promise<World> {
  const now = clock.now().getTime();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const daysAgo = (days: number) => localDateOf(now - days * 86_400_000);
  const today = daysAgo(0);

  const stores = makeStores(clock);
  const users = new MemoryUsers();
  users.add(DEMO_USER, ['read', 'write', 'admin']);

  const spending = (days: number, description: string, category: string, method: string, dollars: number) =>
    ({ date: daysAgo(days), description, category, method, priceCents: Math.round(dollars * 100) }) as SpendingRow;

  // The sheet before review: rows 2 on. Row 6 is the pizza night Friend Two pays back.
  const spendingRows: SpendingRow[] = [
    spending(16, 'Corner Grocer', 'Groceries', 'Everyday Card', 71.3),
    spending(14, 'Monthly transit pass', 'Transit', 'Everyday Card', 132),
    spending(12, 'Lamp for the living room', 'Home', 'Travel Card', 89.99),
    spending(9, 'Corner Grocer', 'Groceries', 'Everyday Card', 58.45),
    spending(6, 'Pizza night', 'Dining', 'Travel Card', 64),
    spending(5, 'Movie tickets', 'Entertainment', 'Venmo', 28),
    spending(3, 'Farmers market', 'Groceries', 'Cash', 22.5),
  ];
  spendingRows.forEach((r, i) => {
    stores.sheets.type('spending', i + 2, r);
  });
  [
    spending(10, 'Yoga class pack', 'Health', 'Partner Card', 120),
    spending(4, 'Shoes', 'Shopping', 'Partner Card', 95),
  ].forEach((r, i) => {
    stores.sheets.type('partner_spending', i + 2, r);
  });
  const calcioRow = (days: number, minutes: number, location: string, notes: string): CalcioRow => ({
    date: daysAgo(days),
    durationMinutes: minutes,
    location,
    priceCents: 0,
    notes,
  });
  [
    calcioRow(13, 90, 'North Field', 'Pickup game, won 4-2'),
    calcioRow(6, 60, 'Riverside Turf', 'Rainy, short game'),
  ].forEach((r, i) => {
    stores.sheets.type('calcio', i + 2, r);
  });
  for (const tab of ['spending', 'partner_spending'] as const) {
    stores.sheets.dropdowns.set(tab, { category: CATEGORIES, method: METHODS });
  }

  const suggestions: Suggestion[] = [];
  const seeds: EmailSeed[] = [];
  let n = 100;
  const add = (
    id: string,
    minutesAgo: number,
    s: Partial<Suggestion> & { operations: Operation[]; parsedEvent?: ParsedEvent },
    mail: { from: string; subject: string; html?: string; text: string },
  ) => {
    n += 1;
    const messageId = `m-demo-${String(n)}`;
    suggestions.push(
      testing.suggestion(n, {
        id,
        sourceMessageIds: [messageId],
        aiOperations: s.operations,
        opStatus: s.operations.map((_, index) => ({ index, state: 'todo' })),
        confidence: 0.9,
        rulesVersion: 1,
        modelId: 'demo',
        createdAt: ago(minutesAgo),
        updatedAt: ago(minutesAgo),
        ...s,
      }),
    );
    seeds.push(
      emailSeed(
        messageId,
        { from: mail.from, subject: mail.subject, internalDate: now - minutesAgo * 60_000, suggestionIds: [id] },
        mail.html === undefined ? { text: mail.text } : { html: mail.html, text: mail.text },
      ),
    );
  };

  const purchase = (
    id: string,
    minutesAgo: number,
    merchant: string,
    row: { description: string; category: string; method: string; dollars: number; tab?: TabKey },
    card: { issuer: 'wellsfargo' | 'bofa' | 'target'; last4: string },
  ) => {
    const priceCents = Math.round(row.dollars * 100);
    const amount = `$${row.dollars.toFixed(2)}`;
    add(
      id,
      minutesAgo,
      {
        kind: 'purchase',
        operations: [
          {
            type: 'append',
            tabKey: row.tab === 'partner_spending' ? 'partner_spending' : 'spending',
            row: {
              date: today,
              description: row.description,
              category: row.category,
              method: row.method,
              priceCents,
            },
          },
        ],
        parsedEvent: {
          type: 'card_purchase',
          issuer: card.issuer,
          last4: card.last4,
          amountCents: priceCents,
          merchantRaw: merchant.toUpperCase(),
          date: today,
        },
      },
      {
        from: 'Bank <alerts@bank.example.com>',
        subject: `You made a ${amount} purchase`,
        html: alertHtml(merchant, amount, card.last4),
        text: `You made a purchase of ${amount} at ${merchant.toUpperCase()} with your card ending in ${card.last4}.`,
      },
    );
  };

  purchase(
    DEMO_IDS.grocer,
    12,
    'Corner Grocer',
    { description: 'Corner Grocer', category: 'Groceries', method: 'Everyday Card', dollars: 64.12 },
    { issuer: 'wellsfargo', last4: '1111' },
  );
  purchase(
    DEMO_IDS.noodles,
    95,
    'Noodle Bar',
    { description: 'Noodle Bar', category: 'Dining', method: 'Travel Card', dollars: 38.4 },
    { issuer: 'bofa', last4: '2222' },
  );
  add(
    DEMO_IDS.concert,
    180,
    {
      kind: 'venmo_payment',
      operations: [
        {
          type: 'append',
          tabKey: 'spending',
          row: {
            date: today,
            description: 'Concert tickets',
            category: 'Entertainment',
            method: 'Venmo',
            priceCents: 4500,
          },
        },
      ],
      parsedEvent: {
        type: 'venmo_payment',
        direction: 'paid',
        counterpartyName: 'Friend One',
        amountCents: 4500,
        note: 'concert tickets',
        date: today,
        envelope: { kind: 'forwarded', by: DEMO_USER },
      },
    },
    {
      from: 'Venmo <venmo@venmo.com>',
      subject: 'You paid Friend One $45.00',
      text: 'You paid Friend One $45.00\n\nNote: concert tickets\n\nPayment from your Venmo balance.',
    },
  );
  add(
    DEMO_IDS.pizza,
    240,
    {
      kind: 'reimbursement',
      operations: [{ type: 'adjust', tabKey: 'spending', deltaCents: -3200 }],
      confidence: 0.8,
      parsedEvent: {
        type: 'venmo_payment',
        direction: 'received',
        counterpartyName: 'Friend Two',
        amountCents: 3200,
        note: 'pizza night, my half',
        date: today,
        envelope: { kind: 'forwarded', by: DEMO_USER },
      },
    },
    {
      from: 'Venmo <venmo@venmo.com>',
      subject: 'Friend Two paid you $32.00',
      text: 'Friend Two paid you $32.00\n\nNote: pizza night, my half\n\nThe money is in your Venmo balance.',
    },
  );
  const calcioLog = 'Played 75 min at North Field tonight, won 6-3. Great passing game.';
  add(
    DEMO_IDS.calcio,
    300,
    {
      kind: 'calcio',
      calcioTeam: 'pickup',
      operations: [
        {
          type: 'append',
          tabKey: 'calcio',
          row: calcioRow(0, 75, 'North Field', 'Won 6-3. Great passing game.'),
        },
      ],
      parsedEvent: { type: 'calcio_log', text: calcioLog, sentAt: ago(300), sentDate: today },
    },
    { from: 'First Last <you@example.com>', subject: 'calcio', text: calcioLog },
  );
  purchase(
    DEMO_IDS.hardware,
    420,
    'Hardware Shop',
    { description: 'Hardware Shop', category: 'Home', method: 'Everyday Card', dollars: 112.5 },
    { issuer: 'wellsfargo', last4: '1111' },
  );
  purchase(
    DEMO_IDS.pharmacy,
    600,
    'Neighborhood Pharmacy',
    {
      description: 'Pharmacy',
      category: 'Health',
      method: 'Partner Card',
      dollars: 18.75,
      tab: 'partner_spending',
    },
    { issuer: 'target', last4: '3333' },
  );
  purchase(
    DEMO_IDS.bookshop,
    780,
    'Paper Moon Books',
    { description: 'Paper Moon Books', category: 'Shopping', method: 'Travel Card', dollars: 26.99 },
    { issuer: 'bofa', last4: '2222' },
  );
  // Flagged for the partner: the owner doesn't remember what it was.
  const bookshop = suggestions.find((s) => s.id === DEMO_IDS.bookshop);
  if (bookshop !== undefined) {
    bookshop.askPartner = { at: ago(700), by: DEMO_USER, question: 'Was this the birthday present?' };
  }

  for (const s of suggestions) await stores.suggestions.create(s);

  // Needs attention: a receipt no parser knows, and a Venmo request (recognized, never a row).
  seeds.push(
    emailSeed(
      'm-demo-u1',
      {
        from: 'Online Shop <receipts@shop.example.com>',
        subject: 'Your order has shipped',
        disposition: 'unparsed',
        internalDate: now - 60 * 60_000,
      },
      {
        html:
          '<html><body style="font-family:sans-serif"><h2>Thanks for your order!</h2>' +
          '<p>Order #10042 has shipped.</p><table><tr><td>Desk organizer</td><td>$24.00</td></tr>' +
          '<tr><td>Shipping</td><td>$4.99</td></tr><tr><td><b>Total</b></td><td><b>$28.99</b></td></tr></table>' +
          '</body></html>',
        text: 'Thanks for your order! Order #10042 has shipped. Total $28.99',
      },
    ),
    emailSeed(
      'm-demo-i1',
      {
        from: 'Venmo <venmo@venmo.com>',
        subject: 'Friend Three requests $12.00',
        disposition: 'ignored',
        parserId: 'venmo',
        internalDate: now - 150 * 60_000,
      },
      { text: 'Friend Three requests $12.00\n\nNote: coffee run' },
    ),
  );
  await storeEmails(stores, seeds);

  await stores.rules.createVersion({
    text: [
      '# Parsing rules',
      '',
      '- Groceries: Description is "groceries" and Period is the store.',
      '- Restaurants and takeout are Dining; coffee is Dining too.',
      '- Venmo payments: use the note for the Description.',
      '- Anything bought for the apartment is Home.',
      '- Calcio: Location is the field; Notes keep the score.',
    ].join('\n'),
    createdBy: DEMO_USER,
    createdAt: ago(60 * 24 * 7),
  });
  stores.meta.cursor = { historyId: '1', lastRunAt: ago(4), lastSuccessAt: ago(4) };
  return { stores, users, newId: testing.testIds('01JDEM'), defaultLabels: true };
}

function alertHtml(merchant: string, amount: string, last4: string): string {
  return (
    '<html><body style="font-family:sans-serif;color:#222">' +
    '<div style="background:#b31b1b;color:#fff;padding:12px 16px;font-weight:bold">Purchase alert</div>' +
    '<div style="padding:16px"><p>A purchase was made with your card ending in ' +
    `<b>${last4}</b>.</p><table style="border-collapse:collapse">` +
    `<tr><td style="padding:4px 16px 4px 0;color:#666">Merchant</td><td>${merchant.toUpperCase()}</td></tr>` +
    `<tr><td style="padding:4px 16px 4px 0;color:#666">Amount</td><td><b>${amount}</b></td></tr></table>` +
    '<p style="color:#666;font-size:12px">You are receiving this alert because of your account settings.</p>' +
    '</div></body></html>'
  );
}
