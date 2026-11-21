import type { CalcioRow, SpendingRow } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { headersMatch, rowToSheetValues, sheetValuesToRow, TABS } from './tabs.js';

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

describe('TABS registry', () => {
  it('has the documented layout (DESIGN §4.1)', () => {
    expect(TABS.spending.headers).toEqual(['Date', 'Description', 'Category', 'Method', 'Price', 'Period']);
    expect(TABS.partner_spending.headers).toEqual(TABS.spending.headers);
    expect(TABS.calcio.headers).toEqual(['Date', 'Duration (minutes)', 'Location', 'Price', 'Notes', 'period']);
    for (const tab of Object.values(TABS)) expect(tab.columns).toBe('A:F');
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
    expect(rowToSheetValues('spending', spending)).toEqual([
      '11/5/2026',
      "'Dinner",
      "'Restaurants",
      "'Credit Card",
      42.5,
      '',
    ]);
    expect(rowToSheetValues('partner_spending', { ...spending, period: 'Week of 11/2' })).toEqual([
      '11/5/2026',
      "'Dinner",
      "'Restaurants",
      "'Credit Card",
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
    expect(sheetValuesToRow('spending', rowToSheetValues('spending', s).map(unquote))).toEqual({ ok: true, row: s });
    expect(sheetValuesToRow('calcio', rowToSheetValues('calcio', calcio).map(unquote))).toEqual({
      ok: true,
      row: calcio,
    });
  });

  it('reads UNFORMATTED_VALUE cells (date serials, plain numbers)', () => {
    expect(sheetValuesToRow('spending', [46331, 'Dinner', 'Restaurants', 'Credit Card', 42.5])).toEqual({
      ok: true,
      row: spending,
    });
  });

  it('reads FORMATTED_VALUE cells ($ prices, both date formats)', () => {
    expect(sheetValuesToRow('spending', ['11/5/2026', 'Dinner', 'Restaurants', 'Credit Card', '$42.50'])).toEqual({
      ok: true,
      row: spending,
    });
    expect(sheetValuesToRow('calcio', ['11/5/26', '45', 'Pier 40', '$0.00', 'rangers match, tied 1-1'])).toEqual({
      ok: true,
      row: calcio,
    });
  });

  it('accepts hand-typed rows with blank category and method (lenient read)', () => {
    expect(sheetValuesToRow('spending', ['11/3/2026', 'Dinner', '', '', 80])).toEqual({
      ok: true,
      row: { date: '2026-11-03', description: 'Dinner', category: '', method: '', priceCents: 8000 },
    });
    expect(sheetValuesToRow('calcio', ['11/5/26', 45, '', 0])).toEqual({
      ok: true,
      row: { date: '2026-11-05', durationMinutes: 45, location: '', priceCents: 0, notes: '' },
    });
  });

  it('trims text and omits a blank period', () => {
    const result = sheetValuesToRow('spending', ['11/5/2026', ' Dinner ', 'Restaurants ', 'Credit Card', 42.5, '  ']);
    expect(result).toEqual({ ok: true, row: spending });
  });

  it('rounds fractional cents from formulas', () => {
    const result = sheetValuesToRow('spending', ['11/5/2026', 'Dinner', 'Restaurants', 'Credit Card', 80 / 3]);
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
    expect(sheetValuesToRow('spending', values)).toEqual({ ok: false, reason });
  });

  it.each<[string, readonly unknown[], string]>([
    ['missing duration', ['11/5/26', '', 'Pier 40', 0], 'invalid_duration'],
    ['fractional duration', ['11/5/26', 45.5, 'Pier 40', 0], 'invalid_duration'],
    ['text duration', ['11/5/26', '45 min', 'Pier 40', 0], 'invalid_duration'],
  ])('rejects a calcio row with %s', (_name, values, reason) => {
    expect(sheetValuesToRow('calcio', values)).toEqual({ ok: false, reason });
  });

  it('never puts cell contents in the reason', () => {
    const result = sheetValuesToRow('spending', ['11/5/2026', 'x'.repeat(600), 'X', 'Y', 10]);
    expect(result).toEqual({ ok: false, reason: 'invalid_field:description' });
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
});
