import type { CalcioRow, MfaMoneyRow, SpendingRow, TabKey } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { headersMatch, rowToSheetValues, sheetValuesToRow, TABS, tabHeaders, textCell } from './tabs.js';

/** Placeholder `MFA_MONEY_OWES_HEADERS` (the real ones name people). */
const OWES = ['Partner Name owes First Last', 'Friend One owes First Last', 'Partner Name owes Friend One'];
const mfa: MfaMoneyRow = {
  item: 'Paint, 3/4 gallon',
  date: '2026-11-05',
  priceCents: 1001,
  whoPaid: 'First Last',
  owesCents: [333, -333, null],
};

const spending: SpendingRow = {
  date: '2026-11-05',
  description: 'Dinner',
  category: 'Restaurants',
  method: 'Credit Card',
  priceCents: 4250,
};
const calcio: CalcioRow = {
  date: '2026-11-05',
  durationMinutes: 45,
  location: 'Pier 40',
  priceCents: 0,
  notes: 'rangers match, tied 1-1',
};

/** Reads where the formatted (text-column) render is the same as the values, unless given. */
const read = <K extends TabKey>(tabKey: K, values: readonly unknown[], formatted: readonly unknown[] = values) =>
  sheetValuesToRow(tabKey, values, formatted);

describe('TABS registry', () => {
  it('has the documented layout (DESIGN §4.1)', () => {
    expect(TABS.spending.headers).toEqual(['Date', 'Description', 'Category', 'Method', 'Price', 'Period']);
    expect(TABS.partner_spending.headers).toEqual(TABS.spending.headers);
    expect(TABS.calcio.headers).toEqual(['Date', 'Duration (minutes)', 'Location', 'Price', 'Notes', 'period']);
    for (const tab of [TABS.spending, TABS.partner_spending, TABS.calcio]) {
      expect([tab.columns, tab.lastColumn, tab.width]).toEqual(['A:F', 'F', 6]);
    }
    // The MFA tab (ADR-0032): A–H, its owes headers from config.
    expect([TABS.mfa_money.columns, TABS.mfa_money.lastColumn, TABS.mfa_money.width]).toEqual(['A:H', 'H', 8]);
    expect(TABS.mfa_money.headers).toBeUndefined();
    expect(tabHeaders('mfa_money', OWES)).toEqual(['Item', 'Date', 'Price', 'Who Paid', ...OWES, 'notes']);
    expect(tabHeaders('mfa_money', undefined)).toBeUndefined();
    expect(tabHeaders('spending', OWES)).toEqual(TABS.spending.headers);
  });
  it('uses M/D/YYYY for the spending tabs and M/D/YY for calcio', () => {
    expect(TABS.spending.dateFormat).toBe('M/D/YYYY');
    expect(TABS.partner_spending.dateFormat).toBe('M/D/YYYY');
    expect(TABS.calcio.dateFormat).toBe('M/D/YY');
  });
  it('reads tab titles from config keys, not literals', () => {
    expect(TABS.spending.titleEnv).toBe('TAB_SPENDING_TITLE');
    expect(TABS.partner_spending.titleEnv).toBe('TAB_PARTNER_SPENDING_TITLE');
    expect(TABS.calcio.titleEnv).toBe('TAB_CALCIO_TITLE');
  });
});

describe('rowToSheetValues', () => {
  it('writes a spending row in tab format, with price as a real number', () => {
    // Plain words are written as is; text with a digit keeps the apostrophe.
    expect(rowToSheetValues('spending', spending)).toEqual([
      '11/5/2026',
      'Dinner',
      'Restaurants',
      'Credit Card',
      42.5,
      '',
    ]);
    expect(rowToSheetValues('partner_spending', { ...spending, period: 'Week of 11/2' })).toEqual([
      '11/5/2026',
      'Dinner',
      'Restaurants',
      'Credit Card',
      42.5,
      "'Week of 11/2",
    ]);
  });

  it('writes a calcio row with M/D/YY dates and real numbers for duration and price', () => {
    expect(rowToSheetValues('calcio', calcio)).toEqual(['11/5/26', 45, "'Pier 40", 0, "'rangers match, tied 1-1", '']);
  });

  it('keeps an empty calcio note as a blank cell', () => {
    expect(rowToSheetValues('calcio', { ...calcio, notes: '' })[4]).toBe('');
  });

  it('forces text cells to plain text so Sheets never runs or reinterprets them', () => {
    const values = rowToSheetValues('spending', {
      ...spending,
      description: '=IMPORTXML("http://example.com","//a")',
      category: '3/4',
      period: '+1',
    });
    expect(values[1]).toBe('\'=IMPORTXML("http://example.com","//a")');
    expect(values[2]).toBe("'3/4");
    expect(values[5]).toBe("'+1");
  });

  it('always returns exactly six values (columns A–F)', () => {
    expect(rowToSheetValues('spending', spending)).toHaveLength(6);
    expect(rowToSheetValues('calcio', calcio)).toHaveLength(6);
  });

  it('refuses invalid rows', () => {
    expect(() => rowToSheetValues('spending', { ...spending, category: '' })).toThrow();
    expect(() => rowToSheetValues('spending', { ...spending, priceCents: 1.5 })).toThrow();
    expect(() => rowToSheetValues('calcio', { ...calcio, date: '1999-01-01' })).toThrow(RangeError); // not M/D/YY-safe
  });
});

describe('sheetValuesToRow', () => {
  it('reads values written by rowToSheetValues back (apostrophes are not part of the stored value)', () => {
    const unquote = (v: string | number) => (typeof v === 'string' ? v.replace(/^'/, '') : v);
    const s = { ...spending, period: 'Week of 11/2' };
    expect(read('spending', rowToSheetValues('spending', s).map(unquote))).toEqual({ ok: true, row: s });
    expect(read('calcio', rowToSheetValues('calcio', calcio).map(unquote))).toEqual({
      ok: true,
      row: calcio,
    });
  });

  it('reads UNFORMATTED_VALUE cells (date serials, plain numbers)', () => {
    expect(read('spending', [46331, 'Dinner', 'Restaurants', 'Credit Card', 42.5])).toEqual({
      ok: true,
      row: spending,
    });
  });

  it('reads FORMATTED_VALUE cells ($ prices, both date formats)', () => {
    expect(read('spending', ['11/5/2026', 'Dinner', 'Restaurants', 'Credit Card', '$42.50'])).toEqual({
      ok: true,
      row: spending,
    });
    expect(read('calcio', ['11/5/26', '45', 'Pier 40', '$0.00', 'rangers match, tied 1-1'])).toEqual({
      ok: true,
      row: calcio,
    });
  });

  it('accepts hand-typed rows with blank category and method (lenient read)', () => {
    expect(read('spending', ['11/3/2026', 'Dinner', '', '', 80])).toEqual({
      ok: true,
      row: { date: '2026-11-03', description: 'Dinner', category: '', method: '', priceCents: 8000 },
    });
    expect(read('calcio', ['11/5/26', 45, '', 0])).toEqual({
      ok: true,
      row: { date: '2026-11-05', durationMinutes: 45, location: '', priceCents: 0, notes: '' },
    });
  });

  it('trims text and omits a blank period', () => {
    const result = read('spending', ['11/5/2026', ' Dinner ', 'Restaurants ', 'Credit Card', 42.5, '  ']);
    expect(result).toEqual({ ok: true, row: spending });
  });

  it('rounds fractional cents from formulas', () => {
    const result = read('spending', ['11/5/2026', 'Dinner', 'Restaurants', 'Credit Card', 80 / 3]);
    expect(result.ok && result.row.priceCents).toBe(2667);
  });

  it.each<[string, readonly unknown[], string]>([
    ['empty row', [], 'empty'],
    ['blank cells', ['', ' ', ''], 'empty'],
    ['bad date', ['Nov 5', 'Dinner', 'X', 'Y', 10], 'invalid_date'],
    ['impossible date', ['2/30/2026', 'Dinner', 'X', 'Y', 10], 'invalid_date'],
    ['missing price', ['11/5/2026', 'Dinner', 'X', 'Y'], 'invalid_price'],
    ['text price', ['11/5/2026', 'Dinner', 'X', 'Y', 'about $10'], 'invalid_price'],
    ['missing description', ['11/5/2026', '', 'X', 'Y', 10], 'invalid_field:description'],
  ])('rejects a spending row with %s', (_name, values, reason) => {
    expect(read('spending', values)).toEqual({ ok: false, reason });
  });

  it.each<[string, readonly unknown[], string]>([
    ['missing duration', ['11/5/26', '', 'Pier 40', 0], 'invalid_duration'],
    ['fractional duration', ['11/5/26', 45.5, 'Pier 40', 0], 'invalid_duration'],
    ['text duration', ['11/5/26', '45 min', 'Pier 40', 0], 'invalid_duration'],
  ])('rejects a calcio row with %s', (_name, values, reason) => {
    expect(read('calcio', values)).toEqual({ ok: false, reason });
  });

  it('never puts cell contents in the reason', () => {
    const result = read('spending', ['11/5/2026', '', 'secret-category', 'Y', 10]);
    expect(result).toEqual({ ok: false, reason: 'invalid_field:description' });
  });

  it('accepts long hand-typed descriptions (the 500-char cap applies to writes only)', () => {
    expect(read('spending', ['11/5/2026', 'x'.repeat(600), 'X', 'Y', 10]).ok).toBe(true);
  });

  it('takes text columns from the formatted render (a hand-typed 11/17 period becomes a date serial)', () => {
    // Unformatted: Sheets parsed the period "11/17" into a date (serial 46343) and the price is a number.
    const values = [46346, 'Groceries', 'Food', 'Credit Card', 12.5, 46343];
    const formatted = ['11/20/2026', 'Groceries', 'Food', 'Credit Card', '$12.50', '11/17'];
    expect(read('spending', values, formatted)).toEqual({
      ok: true,
      row: {
        date: '2026-11-20',
        description: 'Groceries',
        category: 'Food',
        method: 'Credit Card',
        priceCents: 1250,
        period: '11/17',
      },
    });
  });

  it('takes the price from the unformatted values (a format that hides cents cannot lose them)', () => {
    const values = [46346, 'Dinner', 'Food', 'Card', 26.67];
    const formatted = ['11/20/2026', 'Dinner', 'Food', 'Card', '$27'];
    const result = read('spending', values, formatted);
    expect(result.ok && result.row.priceCents).toBe(2667);
  });
});

describe('headersMatch', () => {
  it('accepts the exact headers, ignoring columns after F', () => {
    expect(headersMatch('spending', ['Date', 'Description', 'Category', 'Method', 'Price', 'Period'])).toBe(true);
    expect(
      headersMatch('spending', ['Date', 'Description', 'Category', 'Method', 'Price', 'Period', 'Parent Category']),
    ).toBe(true);
    expect(headersMatch('calcio', ['Date', 'Duration (minutes)', 'Location', 'Price', 'Notes', 'period'])).toBe(true);
  });
  it('rejects anything else', () => {
    expect(headersMatch('spending', ['Date', 'Description', 'Category', 'Method', 'Price'])).toBe(false);
    expect(headersMatch('spending', ['Date', 'Description', 'Method', 'Category', 'Price', 'Period'])).toBe(false);
    expect(headersMatch('spending', ['Date', 'Description', 'Category', 'Method', 'Price', 'period'])).toBe(false);
    expect(headersMatch('calcio', ['Date', 'Description', 'Category', 'Method', 'Price', 'Period'])).toBe(false);
    expect(headersMatch('spending', [])).toBe(false);
  });
  it('checks the MFA tab against the configured owes headers, through H', () => {
    const header = ['Item', 'Date', 'Price', 'Who Paid', ...OWES, 'notes'];
    expect(headersMatch('mfa_money', header, OWES)).toBe(true);
    expect(headersMatch('mfa_money', [...header, 'Total'], OWES)).toBe(true);
    expect(headersMatch('mfa_money', header.slice(0, 7), OWES)).toBe(false);
    expect(headersMatch('mfa_money', header, [OWES[1]!, OWES[0]!, OWES[2]!])).toBe(false);
    // Without the config, no header is right: a write there is refused.
    expect(headersMatch('mfa_money', header)).toBe(false);
  });
});

describe('the MFA money tab (ADR-0032)', () => {
  it('writes eight values: text, the date, real numbers, and an empty cell for a blank owes amount', () => {
    expect(rowToSheetValues('mfa_money', mfa)).toEqual([
      "'Paint, 3/4 gallon",
      '11/5/2026',
      10.01,
      'First Last',
      3.33,
      -3.33,
      '',
      '',
    ]);
    expect(rowToSheetValues('mfa_money', { ...mfa, notes: '=1+1' })[7]).toBe("'=1+1");
  });

  it('refuses a row without an item or a payer', () => {
    expect(() => rowToSheetValues('mfa_money', { ...mfa, item: '' })).toThrow();
    expect(() => rowToSheetValues('mfa_money', { ...mfa, whoPaid: ' ' })).toThrow();
  });

  it('reads written values back; owes cells may hold formulas (their values) or be blank', () => {
    const unquote = (v: unknown) => (typeof v === 'string' ? v.replace(/^'/, '') : v);
    expect(read('mfa_money', rowToSheetValues('mfa_money', mfa).map(unquote))).toEqual({ ok: true, row: mfa });
    const r = read(
      'mfa_money',
      ['Lunch', 46331, 30, 'Friend One', 10, 10, undefined, 'split'],
      ['Lunch', '11/5/2026', '$30.00', 'Friend One', '$10.00', '$10.00', undefined, 'split'],
    );
    expect(r).toEqual({
      ok: true,
      row: {
        item: 'Lunch',
        date: '2026-11-05',
        priceCents: 3000,
        whoPaid: 'Friend One',
        owesCents: [1000, 1000, null],
        notes: 'split',
      },
    });
  });

  it('reads a hand-typed row with a blank Who Paid, and names a bad owes cell without its value', () => {
    expect(read('mfa_money', ['x', 46331, 5, '', '', '', ''])).toMatchObject({ ok: true, row: { whoPaid: '' } });
    expect(read('mfa_money', ['x', 46331, 5, 'a', 'lots'])).toEqual({ ok: false, reason: 'invalid_owes' });
    expect(read('mfa_money', ['', 46331, 5, 'a'])).toEqual({ ok: false, reason: 'invalid_field:item' });
  });
});

describe('textCell', () => {
  it('writes plain words as is, so a dropdown column takes them as a choice (no forced-text marker)', () => {
    for (const v of ['Venmo', 'Restaurants', 'Credit Card', '$x', '%', 'Jan', 'noon', 'yes', 'Café, Brooklyn']) {
      expect(textCell(v)).toBe(v);
    }
  });

  it('prefixes an apostrophe where USER_ENTERED would turn the text into a formula', () => {
    expect(textCell('=1+1')).toBe("'=1+1");
    expect(textCell('+x')).toBe("'+x");
    expect(textCell('-x')).toBe("'-x");
    expect(textCell('@x')).toBe("'@x");
  });

  it('keeps a leading apostrophe and error-looking text', () => {
    expect(textCell("'Tis")).toBe("''Tis");
    expect(textCell('#N/A')).toBe("'#N/A");
    expect(textCell('#REF!')).toBe("'#REF!");
  });

  it('prefixes anything with a number character (numbers, dates, times, percent, currency)', () => {
    for (const v of ['1e5', '5%', '$5', '3/4', 'Mar 5', '1-1', '3pm', 'Pier 40', '１２', '٣', '½']) {
      expect(textCell(v)).toBe(`'${v}`);
    }
  });

  it('prefixes TRUE and FALSE in any case', () => {
    expect(textCell('TRUE')).toBe("'TRUE");
    expect(textCell('false')).toBe("'false");
    expect(textCell('True ')).toBe("'True ");
  });

  it('checks the triggers after leading whitespace', () => {
    expect(textCell(' true')).toBe("' true");
    expect(textCell(' =1')).toBe("' =1");
    expect(textCell('  #N/A')).toBe("'  #N/A");
  });

  it('keeps empty empty, so the cell is blank', () => {
    expect(textCell('')).toBe('');
  });
});
