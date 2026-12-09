/**
 * The synthetic world the e2e tests run against (ADR-0022): users, the sheet, pending suggestions with their
 * source emails, one unrecognized and one ignored email, and the rules. Placeholder names, addresses and card
 * digits only (CLAUDE.md rule 1).
 */
import { PublishService, ReviewService, emailBlobKeys, testing, type Clock } from '@budget-helper/app-services';
import {
  DEFAULT_PARTNER_REVIEW_LABEL,
  DEFAULT_PARTNER_TAB_LABEL,
  type Operation,
  type SourceEmail,
  type SpendingRow,
  type Suggestion,
} from '@budget-helper/contracts';
import type { Services } from '../env.js';
import { MemoryUsers, makeStores, type Stores } from '../test-helpers.js';

export const OWNER = 'owner@example.com';
export const READER = 'reader@example.com';

/** Suggestion IDs the specs refer to (ULID-shaped). */
export const IDS = {
  approve: testing.sid(1),
  edit: testing.sid(2),
  reject: testing.sid(3),
  reimburse: testing.sid(4),
};

export const CARD_ROUTES = { 'wellsfargo:1111': { tab: 'spending', method: 'Card A' } } as const;

const row = (over: Partial<SpendingRow>): SpendingRow => ({
  date: '2026-11-20',
  description: 'x',
  category: 'Groceries',
  method: 'Card A',
  priceCents: 100,
  ...over,
});

/** Rows already in the sheet (row 2 on). Row 3 is the dinner the reimbursement reduces. */
export const SHEET_ROWS: SpendingRow[] = [
  row({ date: '2026-11-10', description: 'Weekly groceries', category: 'Groceries', priceCents: 8540 }),
  row({ date: '2026-11-14', description: 'Dinner at Trattoria', category: 'Dining', priceCents: 6000 }),
  row({ date: '2026-11-15', description: 'Bus pass', category: 'Transit', priceCents: 3000 }),
];

const T = (minutesAgo: number) => new Date(Date.parse('2026-11-20T20:00:00.000Z') - minutesAgo * 60_000).toISOString();

function purchase(n: number, id: string, description: string, priceCents: number, createdAt: string): Suggestion {
  const operations: Operation[] = [
    { type: 'append', tabKey: 'spending', row: row({ description, priceCents, category: 'Groceries' }) },
  ];
  return testing.suggestion(n, {
    id,
    sourceMessageIds: [`m-s${n}`],
    operations,
    aiOperations: operations,
    opStatus: operations.map((_, index) => ({ index, state: 'todo' })),
    confidence: 0.9,
    rulesVersion: 1,
    parsedEvent: {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      last4: '1111',
      amountCents: priceCents,
      merchantRaw: description.toUpperCase(),
      date: '2026-11-20',
    },
    createdAt,
    updatedAt: createdAt,
  });
}

function reimbursement(): Suggestion {
  const operations: Operation[] = [{ type: 'adjust', tabKey: 'spending', deltaCents: -3000 }];
  return testing.suggestion(4, {
    id: IDS.reimburse,
    kind: 'reimbursement',
    sourceMessageIds: ['m-s4'],
    operations,
    aiOperations: operations,
    opStatus: [{ index: 0, state: 'todo' }],
    confidence: 0.8,
    rulesVersion: 1,
    parsedEvent: {
      type: 'venmo_payment',
      direction: 'received',
      counterpartyName: 'Pal Person',
      amountCents: 3000,
      note: 'trattoria dinner',
      date: '2026-11-19',
      envelope: { kind: 'forwarded', by: OWNER },
    },
    createdAt: T(40),
    updatedAt: T(40),
  });
}

export interface EmailSeed {
  email: SourceEmail;
  html?: string;
  text?: string;
}

/** A source email with its stored bodies (HTML optional). Shared with the screenshot seed (`demo-seed.ts`). */
export function emailSeed(
  messageId: string,
  over: Partial<SourceEmail>,
  body: { html?: string; text: string },
): EmailSeed {
  const keys = emailBlobKeys(messageId);
  return {
    email: testing.email(messageId, {
      ...over,
      ...(body.html === undefined ? {} : { blobKeyHtml: keys.html }),
      blobKeyText: keys.text,
      blobKeyHeaders: keys.headers,
    }),
    ...(body.html === undefined ? {} : { html: body.html }),
    text: body.text,
  };
}

const alert = (n: number, merchant: string, amount: string) =>
  emailSeed(
    `m-s${n}`,
    { from: 'Bank <alerts@bank.example.com>', subject: 'You made a purchase', suggestionIds: [testing.sid(n)] },
    {
      html: `<html><body><h1>Purchase alert</h1><p>You spent <b>${amount}</b> at ${merchant} with card ending in 1111.</p><a href="https://bank.example.com/login">Sign in</a></body></html>`,
      text: `You spent ${amount} at ${merchant} with card ending in 1111.`,
    },
  );

function emails(): EmailSeed[] {
  return [
    alert(1, 'Corner Grocer', '$42.17'),
    alert(2, 'Coffee Spot', '$6.50'),
    alert(3, 'Gadget Store', '$120.00'),
    emailSeed(
      'm-s4',
      { from: 'Venmo <venmo@venmo.com>', subject: 'Pal Person paid you $30.00', suggestionIds: [IDS.reimburse] },
      { text: 'Pal Person paid you $30.00. Note: trattoria dinner' },
    ),
    emailSeed(
      'm-u1',
      {
        from: 'Shop <receipts@shop.example.com>',
        subject: 'Your receipt from Shop',
        disposition: 'unparsed',
        internalDate: Date.parse(T(10)),
      },
      {
        html:
          '<html><body><p>Thanks for shopping with us.</p><img src="https://tracker.example.com/pixel.gif" alt="">' +
          // Payloads that escape a naive rewrite, checked against Chrome's parser by screens.e2e.ts.
          '<div><template shadowrootmode="open"><a href="https://evil.example.com/a" target="_self">Shadow</a>' +
          '</template></div><svg><a><set attributeName="href" to="https://evil.example.com/b"></set>' +
          '<text y="10">Svg link</text></a><use xlink:href="https://evil.example.com/c.svg#x"></use></svg>' +
          '<math><mtext><table><mglyph><style><img src=x title="</style><a href=https://evil.example.com/d>m</a>">' +
          '</style></mglyph></table></mtext></math>' +
          '<a href="https://shop.example.com/order/1">View order</a></body></html>',
        text: 'Thanks for shopping with us.',
      },
    ),
    emailSeed(
      'm-i1',
      {
        from: 'Venmo <venmo@venmo.com>',
        subject: 'Pal Person requests $5.00',
        disposition: 'ignored',
        parserId: 'venmo',
        internalDate: Date.parse(T(20)),
      },
      { text: 'Pal Person requests $5.00 for snacks.' },
    ),
  ];
}

/** Stores each email with its bodies and the headers blob the email viewer reads. */
export async function storeEmails(stores: Stores, seeds: EmailSeed[]): Promise<void> {
  for (const e of seeds) {
    const keys = emailBlobKeys(e.email.messageId);
    if (e.html !== undefined) await stores.blobs.put(keys.html, e.html);
    if (e.text !== undefined) await stores.blobs.put(keys.text, e.text);
    await stores.blobs.put(
      keys.headers,
      JSON.stringify({
        id: e.email.messageId,
        threadId: e.email.threadId,
        internalDate: e.email.internalDate,
        from: e.email.from,
        subject: e.email.subject,
        labelIds: ['INBOX'],
      }),
    );
    await stores.emails.create(e.email);
  }
}

export interface World {
  stores: Stores;
  users: MemoryUsers;
  /** One ID sequence per world: services are built per request and must not restart it. */
  newId: () => string;
  /** The app's default labels instead of the e2e ones (the screenshot seed, `demo-seed.ts`). */
  defaultLabels?: boolean;
}

export async function seedWorld(clock: Clock): Promise<World> {
  const stores = makeStores(clock);
  const users = new MemoryUsers();
  const newId = testing.testIds('01JE2E');
  // `site_name`: the owner sees the e2e API's APP_NAME; the reader doesn't (issue #46).
  users.add(OWNER, ['read', 'write', 'admin', 'site_name']);
  users.add(READER, ['read']);

  SHEET_ROWS.forEach((r, i) => {
    stores.sheets.type('spending', i + 2, r);
  });
  stores.sheets.type('partner_spending', 2, row({ description: 'Pharmacy', category: 'Health', priceCents: 1200 }));

  for (const s of [
    purchase(1, IDS.approve, 'Corner Grocer', 4217, T(10)),
    purchase(2, IDS.edit, 'Coffee Spot', 650, T(20)),
    purchase(3, IDS.reject, 'Gadget Store', 12000, T(30)),
    reimbursement(),
  ]) {
    await stores.suggestions.create(s);
  }

  await storeEmails(stores, emails());
  // A message sync gave up on (item 3 before Stage 8): a placeholder with no content, no blobs, no thread.
  await stores.emails.create({
    messageId: 'm-x1',
    from: '',
    subject: '',
    internalDate: Date.parse(T(5)),
    disposition: 'unreadable',
    suggestionIds: [],
    version: 0,
    gaveUp: {
      at: T(1),
      firstFailedAt: T(5),
      runs: 3,
      step: 'fetch',
      code: 'GoogleApiError: gmail getMessage failed: HTTP 500 INCOMPLETE_MESSAGE',
    },
    ingestedAt: T(1),
  });

  await stores.rules.createVersion({
    text: 'Groceries: put the store name in Period.',
    createdBy: OWNER,
    createdAt: T(60 * 24),
  });
  stores.meta.cursor = { historyId: '1', lastRunAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString() };
  return { stores, users, newId };
}

/** The review and publish services over a world, as `wiring.ts` builds them over the real adapters. */
export function servicesFor(world: World, clock: Clock): Services {
  const { stores, newId } = world;
  return {
    publish: new PublishService({ ...stores, clock, logger: quietLogger, newId }),
    review: new ReviewService(
      { ...stores, syncTrigger: stores.trigger, clock, logger: quietLogger, newId },
      {
        partnerNames: ['Partner Name'],
        cardRoutes: CARD_ROUTES,
        gmailAccount: 'inbox@example.com',
        // Not the default, so the e2e test sees the configured label reach the screen.
        partnerReviewLabel: world.defaultLabels === true ? DEFAULT_PARTNER_REVIEW_LABEL : 'Ask Partner Name',
        partnerTabLabel: world.defaultLabels === true ? DEFAULT_PARTNER_TAB_LABEL : 'Partner Name spending',
      },
    ),
  };
}

const quietLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
