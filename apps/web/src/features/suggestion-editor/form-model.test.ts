import { parseMfaOwesHeaders, type Operation, type TabMeta, type VenmoPaymentEvent } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { SYNC_STATUS, TABS } from '../../test/server';
import {
  addedRowDraft,
  canRemoveRow,
  centsToInput,
  changeTab,
  checkForm,
  choicesFor,
  countsTowardTotal,
  emailAmountCents,
  fromOperation,
  GROCERIES_PERIOD_ERROR,
  isDirty,
  newAppendDraft,
  NO_CHOICES,
  periodIsStorePick,
  pickOptions,
  priceBefore,
  rowsTotalCents,
  splitFields,
  tabOf,
  toOperation,
  type MfaFields,
  type OpDraft,
} from './form-model';

const tabs = TABS.tabs as TabMeta[];
const spendingChoices = { categories: ['Groceries', 'Dining'], methods: ['Card A', 'Venmo'], periods: [] };

const append: Operation = {
  type: 'append',
  tabKey: 'spending',
  row: { date: '2026-11-20', description: 'Corner Grocer', category: 'Groceries', method: 'Card A', priceCents: 4217 },
};

function spendingDraft(over: Partial<Extract<OpDraft, { type: 'append-spending' }>['fields']> = {}): OpDraft {
  const d = fromOperation(append);
  if (d.type !== 'append-spending') throw new Error('expected a spending draft');
  return { ...d, fields: { ...d.fields, ...over } };
}

describe('amounts', () => {
  it('shows cents as plain editable text', () => {
    expect(centsToInput(4217)).toBe('42.17');
    expect(centsToInput(-3000)).toBe('-30.00');
    expect(centsToInput(123456)).toBe('1234.56');
  });

  it.each([
    ['12.3', 1230],
    ['$1,234.56', 123456],
    [' 7 ', 700],
    ['-5', -500],
  ])('accepts %s as %i cents', (text, cents) => {
    const r = toOperation(spendingDraft({ price: text }), spendingChoices);
    expect(r.ok && r.op.type === 'append' && r.op.row.priceCents).toBe(cents);
  });

  it.each(['1.234', '12,34', 'abc', ''])('refuses %j', (text) => {
    const r = toOperation(spendingDraft({ price: text }), spendingChoices);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors['price']).toBeTruthy();
  });
});

describe('spending rows', () => {
  it('round-trips a stored append unchanged', () => {
    const r = toOperation(fromOperation(append), spendingChoices);
    expect(r).toEqual({ ok: true, op: append });
  });

  it('turns a blank period into no period, and keeps a typed one', () => {
    const blank = toOperation(spendingDraft({ period: '  ' }), spendingChoices);
    expect(blank.ok && blank.op.type === 'append' && 'period' in blank.op.row && blank.op.row.period).toBeFalsy();
    const typed = toOperation(spendingDraft({ period: '11/17' }), spendingChoices);
    expect(typed.ok && typed.op.type === 'append' && 'period' in typed.op.row && typed.op.row.period).toBe('11/17');
  });

  it('a groceries row needs a store before Approve, but stays savable (issue #43)', () => {
    const lists = [{ ...TABS.tabs[0], categories: ['Groceries'], methods: ['Card A'] }] as TabMeta[];
    const blank = checkForm([spendingDraft({ description: 'groceries', period: ' ' })], lists);
    expect(blank.errors).toEqual([{ period: GROCERIES_PERIOD_ERROR }]);
    expect(blank.blockers).toEqual(['Pick the store for each groceries row.']);
    expect(blank.operations).toHaveLength(1); // Save and "Done, submit review" still have the row
    // Any store will do, listed or typed (owner decision D2); only exactly "groceries" (D1).
    expect(checkForm([spendingDraft({ description: 'groceries', period: 'Elsewhere' })], lists).blockers).toEqual([]);
    expect(checkForm([spendingDraft({ description: 'Groceries', period: '' })], lists).blockers).toEqual([]);
  });

  it('Period is the store pick only for a groceries row with a store list', () => {
    const withStores = { ...spendingChoices, groceryStores: ['corner grocer'] };
    expect(periodIsStorePick('groceries', withStores)).toBe(true);
    expect(periodIsStorePick(' groceries ', withStores)).toBe(true);
    expect(periodIsStorePick('Groceries', withStores)).toBe(false);
    expect(periodIsStorePick('groceries', spendingChoices)).toBe(false);
    expect(periodIsStorePick('groceries', { ...spendingChoices, groceryStores: [] })).toBe(false);
    expect(choicesFor(tabs, 'spending').groceryStores).toEqual(['corner grocer', "market & co's"]);
    expect(choicesFor(tabs, 'partner_spending').periods).toEqual(['2026', 'Nov']);
    expect(choicesFor(tabs, 'calcio').groceryStores).toEqual([]);
  });

  it('accepts only a category and method from the lists', () => {
    const r = toOperation(spendingDraft({ category: 'Pet supplies', method: 'Some card' }), spendingChoices);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toMatchObject({
      category: "“Pet supplies” isn't in the list: pick a category",
      method: "“Some card” isn't in the list: pick a method",
    });
  });

  it('accepts any non-blank category when the list is empty (sheet unreadable)', () => {
    const r = toOperation(spendingDraft({ category: 'Pet supplies' }), {
      categories: [],
      methods: ['Card A'],
      periods: [],
    });
    expect(r.ok).toBe(true);
    const blank = toOperation(spendingDraft({ category: '' }), { categories: [], methods: ['Card A'], periods: [] });
    expect(!blank.ok && blank.errors['category']).toBe('Pick a category');
  });

  it('needs a description and a real date', () => {
    const r = toOperation(spendingDraft({ description: ' ', date: '2026-02-30' }), spendingChoices);
    expect(!r.ok && r.errors).toMatchObject({ description: 'Required', date: 'Invalid value' });
  });

  it('needs a tab', () => {
    const d = newAppendDraft();
    expect(d.type === 'append-spending' && d.tabKey).toBeNull();
    const r = toOperation(d, spendingChoices);
    expect(!r.ok && r.errors['tab']).toBe('Pick a tab');
  });
});

describe('calcio rows', () => {
  const calcio: Operation = {
    type: 'append',
    tabKey: 'calcio',
    row: { date: '2026-11-10', durationMinutes: 45, location: 'Field 1', priceCents: 0, notes: 'tied 1-1' },
  };

  it('round-trips', () => {
    expect(toOperation(fromOperation(calcio), { categories: [], methods: [], periods: [] })).toEqual({
      ok: true,
      op: calcio,
    });
  });

  it('needs whole minutes and a location', () => {
    const d = fromOperation(calcio);
    if (d.type !== 'append-calcio') throw new Error('expected calcio');
    const r = toOperation(
      { ...d, fields: { ...d.fields, duration: '45.5', location: '' } },
      { categories: [], methods: [], periods: [] },
    );
    expect(!r.ok && r.errors).toMatchObject({ duration: 'Whole minutes', location: 'Required' });
  });
});

describe('changing tabs', () => {
  it('keeps everything between the spending tabs', () => {
    const d = changeTab(spendingDraft(), 'partner_spending');
    expect(d).toMatchObject({ type: 'append-spending', tabKey: 'partner_spending', fields: { price: '42.17' } });
  });

  it('carries date, price and description↔notes to and from calcio', () => {
    const c = changeTab(spendingDraft(), 'calcio');
    expect(c).toMatchObject({
      type: 'append-calcio',
      fields: { date: '2026-11-20', price: '42.17', notes: 'Corner Grocer' },
    });
    const back = changeTab(c, 'spending');
    expect(back).toMatchObject({ type: 'append-spending', fields: { description: 'Corner Grocer', category: '' } });
  });
});

describe('a fallback draft', () => {
  it('prefills what the AI found and leaves the rest blank', () => {
    const d = newAppendDraft({ description: 'Bakery', priceCents: 1500 });
    expect(d).toEqual({
      type: 'append-spending',
      tabKey: null,
      fields: { date: '', description: 'Bakery', category: '', method: '', price: '15.00', period: '' },
    });
  });
});

describe('adjusts', () => {
  const rowRef = { rowNumber: 214, expected: { date: '2026-11-14', description: 'Dinner', priceCents: 6000 } };

  it('keeps the stored row and parses the change', () => {
    const d = fromOperation({ type: 'adjust', tabKey: 'spending', deltaCents: -3000, rowRef });
    expect(d).toEqual({ type: 'adjust', tabKey: 'spending', delta: '-30.00', rowRef });
    const r = toOperation({ ...(d as Extract<OpDraft, { type: 'adjust' }>), delta: '-25' }, spendingChoices);
    expect(r).toEqual({ ok: true, op: { type: 'adjust', tabKey: 'spending', deltaCents: -2500, rowRef } });
  });

  it('refuses a zero change', () => {
    const r = toOperation({ type: 'adjust', tabKey: 'spending', delta: '0' }, spendingChoices);
    expect(!r.ok && r.errors['delta']).toBe('Must not be zero');
  });
});

describe('checkForm', () => {
  it('is approvable when every row is valid', () => {
    const check = checkForm([spendingDraft()], tabs);
    expect(check.blockers).toEqual([]);
    expect(check.operations).toEqual([append]);
  });

  it('says why it is not approvable', () => {
    expect(checkForm([], tabs).blockers).toEqual(['Add a row first.']);
    const check = checkForm(
      [spendingDraft({ category: 'Pet supplies' }), { type: 'adjust', tabKey: 'spending', delta: '-30.00' }],
      tabs,
    );
    expect(check.operations).toBeUndefined();
    expect(check.blockers).toEqual(['Fix the highlighted fields.', 'Pick the original row for each reimbursement.']);
    expect(check.errors[0]).toMatchObject({ category: "“Pet supplies” isn't in the list: pick a category" });
  });

  it('checks each row against its own tab’s lists', () => {
    // "Card A" is a spending method, not a partner_spending one.
    const d = changeTab(spendingDraft(), 'partner_spending');
    expect(checkForm([d], tabs).errors[0]).toMatchObject({ method: "“Card A” isn't in the list: pick a method" });
  });
});

describe('helpers', () => {
  it('pickOptions shows the list, or only the current value when the list is empty', () => {
    expect(pickOptions(['A', 'B'], 'C')).toEqual(['A', 'B']);
    expect(pickOptions([], 'C')).toEqual(['C']);
    expect(pickOptions([], ' ')).toEqual([]);
  });

  it('isDirty compares drafts by content', () => {
    expect(isDirty([spendingDraft()], [spendingDraft()])).toBe(false);
    expect(isDirty([spendingDraft()], [spendingDraft({ price: '1' })])).toBe(true);
  });
});

describe('several rows (issue #39)', () => {
  const adjust: OpDraft = { type: 'adjust', tabKey: 'spending', delta: '-30.00' };
  const calcio: OpDraft = {
    type: 'append-calcio',
    fields: { date: '2026-11-19', duration: '60', location: 'Field A', price: '0.00', notes: 'match', period: 'Nov' },
  };

  it('a new row copies the last row to add, with the tab and price left blank', () => {
    expect(addedRowDraft([spendingDraft({ period: 'Nov' })])).toEqual({
      type: 'append-spending',
      tabKey: null,
      fields: {
        date: '2026-11-20',
        description: 'Corner Grocer',
        category: 'Groceries',
        method: 'Card A',
        price: '',
        period: 'Nov',
      },
    });
    // The last row to add, skipping a reimbursement after it.
    expect(addedRowDraft([spendingDraft({ description: 'Bakery' }), adjust])).toMatchObject({
      fields: { description: 'Bakery', price: '' },
    });
  });

  it('after a calcio row only the date and period carry over; with no row to add it starts blank', () => {
    expect(addedRowDraft([calcio])).toEqual({
      ...newAppendDraft(),
      fields: { ...(newAppendDraft() as { fields: object }).fields, date: '2026-11-19', period: 'Nov' },
    });
    expect(addedRowDraft([adjust])).toEqual(newAppendDraft());
    expect(addedRowDraft([])).toEqual(newAppendDraft());
  });

  it('can never be approved as added: the tab and price must be filled in', () => {
    const check = checkForm([spendingDraft(), addedRowDraft([spendingDraft()])], tabs);
    expect(check.operations).toBeUndefined();
    expect(check.errors[1]).toMatchObject({ tab: 'Pick a tab', price: 'Required' });
  });

  it('removes only rows to add, never the only row left nor one with a reimbursement after it', () => {
    const a = spendingDraft();
    expect(canRemoveRow([a], 0)).toBe(false);
    expect(canRemoveRow([a, a], 0)).toBe(true);
    expect(canRemoveRow([a, a], 1)).toBe(true);
    expect(canRemoveRow([adjust, a], 0)).toBe(false);
    expect(canRemoveRow([adjust, a], 1)).toBe(true);
    expect(canRemoveRow([a, adjust], 0)).toBe(false);
    expect(canRemoveRow([a, adjust, a], 2)).toBe(true);
    expect(canRemoveRow([a, a], 5)).toBe(false);
  });

  it('totals the rows to add, and knows the email amount only for card purchases and plain Venmo payments', () => {
    expect(rowsTotalCents([spendingDraft({ price: '30' }), adjust, spendingDraft({ price: '12.17' })])).toBe(4217);
    expect(rowsTotalCents([spendingDraft(), spendingDraft({ price: '' })])).toBeUndefined();
    const card = {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      amountCents: 4217,
      merchantRaw: 'CORNER GROCER',
      date: '2026-11-20',
    } as const;
    const venmo: VenmoPaymentEvent = {
      type: 'venmo_payment',
      direction: 'paid',
      counterpartyName: 'Friend Name',
      amountCents: 1500,
      note: 'pizza',
      date: '2026-11-20',
      envelope: { kind: 'direct', to: [] },
    };
    expect(emailAmountCents({ kind: 'purchase', parsedEvent: card })).toBe(4217);
    expect(emailAmountCents({ kind: 'venmo_payment', parsedEvent: venmo })).toBe(1500);
    expect(emailAmountCents({ kind: 'reimbursement', parsedEvent: venmo })).toBeUndefined();
    expect(emailAmountCents({ kind: 'manual' })).toBeUndefined();
  });
});

describe('MFA money rows (issue #40)', () => {
  const parsed = parseMfaOwesHeaders(SYNC_STATUS.mfaOwesHeaders);
  if (!parsed.ok) throw new Error('test headers must parse');
  const people = parsed.value;
  const mfa: Operation = {
    type: 'append',
    tabKey: 'mfa_money',
    row: {
      item: 'Dinner',
      date: '2026-11-20',
      priceCents: 9000,
      whoPaid: 'First Last',
      owesCents: [3000, 3000, null],
    },
  };
  const mfaDraft = (over: Partial<MfaFields> = {}): OpDraft => {
    const d = fromOperation(mfa);
    if (d.type !== 'append-mfa') throw new Error('expected an MFA draft');
    return { ...d, fields: { ...d.fields, ...over } };
  };
  const fieldsOf = (d: OpDraft): MfaFields => {
    if (d.type !== 'append-mfa') throw new Error('expected an MFA draft');
    return d.fields;
  };

  it('round-trips, with blank owes cells as blanks', () => {
    expect(fieldsOf(mfaDraft()).owes).toEqual(['30.00', '30.00', '']);
    expect(toOperation(mfaDraft(), NO_CHOICES)).toEqual({ ok: true, op: mfa });
    expect(tabOf(mfaDraft())).toBe('mfa_money');
  });

  it('accepts negative amounts, a Who Paid outside the three and notes', () => {
    const r = toOperation(
      mfaDraft({ price: '-12', whoPaid: 'Someone Else', owes: ['', '-4', ''], notes: 'refund' }),
      NO_CHOICES,
    );
    expect(r).toMatchObject({
      ok: true,
      op: { row: { priceCents: -1200, whoPaid: 'Someone Else', owesCents: [null, -400, null], notes: 'refund' } },
    });
  });

  it('needs an item, a date, a price and who paid; owes must be amounts', () => {
    const r = toOperation(
      mfaDraft({ item: ' ', date: '', price: '', whoPaid: '', owes: ['x', '', '1.234'] }),
      NO_CHOICES,
    );
    expect(!r.ok && r.errors).toMatchObject({
      item: 'Required',
      date: 'Invalid value',
      price: 'Required',
      whoPaid: 'Required',
      owes0: 'Not an amount (e.g. -12.34)',
      owes2: 'Not an amount (e.g. -12.34)',
    });
  });

  it('moving a row to MFA carries date, price and description; Who Paid defaults; owes blank (Q6)', () => {
    const moved = changeTab(spendingDraft(), 'mfa_money', { defaultPayer: 'First Last', price: '99' });
    expect(fieldsOf(moved)).toEqual({
      item: 'Corner Grocer',
      date: '2026-11-20',
      price: '42.17',
      whoPaid: 'First Last',
      owes: ['', '', ''],
      notes: '',
    });
    // A row with no price yet takes the price before it.
    expect(fieldsOf(changeTab(spendingDraft({ price: '' }), 'mfa_money', { price: '99' })).price).toBe('99');
    // And back: the item becomes the description.
    const back = changeTab(moved, 'spending');
    expect(back).toMatchObject({
      type: 'append-spending',
      tabKey: 'spending',
      fields: { description: 'Corner Grocer' },
    });
  });

  it('a row added after an MFA row copies its date and item', () => {
    expect(addedRowDraft([mfaDraft()])).toMatchObject({
      type: 'append-spending',
      tabKey: null,
      fields: { date: '2026-11-20', description: 'Dinner', price: '' },
    });
    expect(priceBefore([spendingDraft({ price: '12' }), mfaDraft()], 1)).toBe('12');
    expect(priceBefore([mfaDraft({ price: '' })], 0)).toBe('');
  });

  it('is left out of the rows total', () => {
    expect(countsTowardTotal(mfaDraft())).toBe(false);
    expect(rowsTotalCents([spendingDraft({ price: '30' }), mfaDraft({ price: 'not yet' })])).toBe(3000);
  });

  it('splits the price between the people ticked', () => {
    const all = splitFields(fieldsOf(mfaDraft({ price: '100', owes: ['', '', '9'] })), people, people.people);
    expect(all?.owes).toEqual(['33.33', '33.33', '']);
    const two = splitFields(fieldsOf(mfaDraft({ price: '100' })), people, ['First Last', 'Friend One']);
    expect(two?.owes).toEqual(['', '50.00', '']);
    // Not one of the three, too few people, or no price: no split.
    expect(splitFields(fieldsOf(mfaDraft({ whoPaid: 'Someone Else' })), people, people.people)).toBeUndefined();
    expect(splitFields(fieldsOf(mfaDraft()), people, ['First Last'])).toBeUndefined();
    expect(splitFields(fieldsOf(mfaDraft({ price: '' })), people, people.people)).toBeUndefined();
  });
});
