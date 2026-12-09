import { describe, expect, it } from 'vitest';
import {
  addDays,
  compareLocalDates,
  daysBetween,
  formatTabDate,
  isLocalDate,
  localDateFrom,
  localDateOf,
  parseSheetDate,
  parseTabDate,
  startOfLocalDay,
} from './dates.js';

describe('startOfLocalDay', () => {
  it('is midnight in New York, standard and daylight time', () => {
    expect(startOfLocalDay('2026-11-20').toISOString()).toBe('2026-11-20T05:00:00.000Z');
    expect(startOfLocalDay('2026-07-04').toISOString()).toBe('2026-07-04T04:00:00.000Z');
  });
  it('handles the DST switch days', () => {
    expect(startOfLocalDay('2026-03-08').toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(startOfLocalDay('2026-11-01').toISOString()).toBe('2026-11-01T04:00:00.000Z');
  });
  it('round-trips with localDateOf, and rejects invalid dates', () => {
    expect(localDateOf(startOfLocalDay('2026-12-31'))).toBe('2026-12-31');
    expect(() => startOfLocalDay('2026-02-30')).toThrow(RangeError);
  });
});

describe('test environment', () => {
  // vitest.config.ts runs the domain tests in host time zones far ahead of New York (see HOST_TIME_ZONES),
  // so any accidental use of host-local time fails the tests below.
  it('runs in a host time zone where the local date differs from New York', () => {
    const instant = new Date('2026-11-21T03:30:00Z'); // 22:30 on 11/20 in New York
    expect(instant.getDate()).toBe(21); // host-local day of month
    expect(localDateOf(instant)).toBe('2026-11-20');
  });
});

describe('localDateOf: instants resolve to the New York calendar date', () => {
  it.each([
    // After midnight UTC but still the previous evening in New York (the calcio "sent after midnight UTC" case).
    ['2026-11-21T03:30:00Z', '2026-11-20', 'EST: 22:30 the day before'],
    ['2026-07-15T02:10:00Z', '2026-07-14', 'EDT: 22:10 the day before'],
    // Exact cut-overs: New York midnight is 05:00Z in winter (UTC-5) and 04:00Z in summer (UTC-4).
    ['2026-11-21T04:59:59.999Z', '2026-11-20', 'EST: last ms of the day'],
    ['2026-11-21T05:00:00Z', '2026-11-21', 'EST: midnight'],
    ['2026-07-15T03:59:59.999Z', '2026-07-14', 'EDT: last ms of the day'],
    ['2026-07-15T04:00:00Z', '2026-07-15', 'EDT: midnight'],
    // Daytime, same date in both.
    ['2026-11-20T17:00:00Z', '2026-11-20', 'noon EST'],
    // DST starts 2026-03-08 at 02:00 EST → 03:00 EDT (07:00Z).
    ['2026-03-08T04:59:59Z', '2026-03-07', 'night before DST starts'],
    ['2026-03-08T05:00:00Z', '2026-03-08', 'midnight EST on DST day'],
    ['2026-03-09T03:59:59Z', '2026-03-08', '23:59:59 EDT on DST day'],
    ['2026-03-09T04:00:00Z', '2026-03-09', 'first midnight in EDT'],
    // DST ends 2026-11-01 at 02:00 EDT → 01:00 EST (06:00Z); 01:xx happens twice.
    ['2026-11-01T03:59:59Z', '2026-10-31', 'last second before midnight EDT'],
    ['2026-11-01T04:00:00Z', '2026-11-01', 'midnight EDT'],
    ['2026-11-01T05:30:00Z', '2026-11-01', 'first 01:30 (EDT)'],
    ['2026-11-01T06:30:00Z', '2026-11-01', 'second 01:30 (EST)'],
    ['2026-11-02T04:59:59Z', '2026-11-01', '23:59:59 EST on fall-back day'],
    ['2026-11-02T05:00:00Z', '2026-11-02', 'first midnight in EST'],
    // Year and leap-day boundaries.
    ['2027-01-01T04:30:00Z', '2026-12-31', 'New Year in UTC, New Year’s Eve in New York'],
    ['2028-03-01T03:00:00Z', '2028-02-29', 'leap day evening'],
  ])('%s → %s (%s)', (iso, expected) => {
    expect(localDateOf(new Date(iso))).toBe(expected);
    expect(localDateOf(Date.parse(iso))).toBe(expected);
  });

  it('rejects invalid and out-of-range instants', () => {
    expect(() => localDateOf(new Date('nope'))).toThrow(RangeError);
    expect(() => localDateOf(Number.NaN)).toThrow(RangeError);
    expect(() => localDateOf(1e17)).toThrow(RangeError);
    expect(() => localDateOf(-1e15)).toThrow(RangeError);
  });
});

describe('localDateFrom', () => {
  it('pads year, month and day', () => {
    expect(localDateFrom(2026, 3, 5)).toBe('2026-03-05');
    expect(localDateFrom(999, 12, 31)).toBe('0999-12-31');
  });

  it('is undefined for dates that do not exist', () => {
    expect(localDateFrom(2026, 2, 29)).toBeUndefined();
    expect(localDateFrom(2028, 2, 29)).toBe('2028-02-29');
    expect(localDateFrom(2026, 4, 31)).toBeUndefined();
    expect(localDateFrom(2026, 13, 1)).toBeUndefined();
    expect(localDateFrom(2026, 0, 10)).toBeUndefined();
  });
});

describe('calendar arithmetic', () => {
  it('adds and subtracts days across month, year and leap boundaries', () => {
    expect(addDays('2026-11-20', -1)).toBe('2026-11-19');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-11-20', -21)).toBe('2026-10-30');
    expect(addDays('2026-11-20', 0)).toBe('2026-11-20');
  });
  it('is unaffected by DST transitions (days are calendar days, not 24h)', () => {
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08');
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02');
    expect(daysBetween('2026-03-01', '2026-04-01')).toBe(31);
    expect(daysBetween('2026-10-25', '2026-11-08')).toBe(14);
  });
  it('counts days between dates in either direction', () => {
    expect(daysBetween('2026-11-20', '2026-11-20')).toBe(0);
    expect(daysBetween('2026-11-20', '2026-12-11')).toBe(21);
    expect(daysBetween('2026-12-11', '2026-11-20')).toBe(-21);
    expect(daysBetween('2026-01-01', '2027-01-01')).toBe(365);
    expect(daysBetween('2028-01-01', '2029-01-01')).toBe(366);
  });
  it('compares dates', () => {
    expect(['2026-11-20', '2026-02-01', '2025-12-31'].sort(compareLocalDates)).toEqual([
      '2025-12-31',
      '2026-02-01',
      '2026-11-20',
    ]);
    expect(compareLocalDates('2026-11-20', '2026-11-20')).toBe(0);
  });
  it('rejects malformed inputs', () => {
    expect(() => addDays('2026-02-30', 1)).toThrow(RangeError);
    expect(() => addDays('2026-11-20', 1.5)).toThrow(RangeError);
    expect(() => daysBetween('11/20/2026', '2026-11-20')).toThrow(RangeError);
    expect(() => compareLocalDates('2026-11-20', '')).toThrow(RangeError);
    expect(() => addDays('2026-01-01', 1e12)).toThrow(RangeError);
    expect(() => addDays('0001-01-01', -1)).toThrow(RangeError);
  });
  it('isLocalDate', () => {
    expect(isLocalDate('2026-11-20')).toBe(true);
    expect(isLocalDate('2026-11-31')).toBe(false);
    expect(isLocalDate(20261120)).toBe(false);
  });
});

describe('tab date formats', () => {
  // [LocalDate, spending tabs (M/D/YYYY), calcio (M/D/YY)]
  const cases: [string, string, string][] = [
    ['2026-11-20', '11/20/2026', '11/20/26'],
    ['2026-01-05', '1/5/2026', '1/5/26'], // single-digit month and day: no zero padding
    ['2026-10-01', '10/1/2026', '10/1/26'],
    ['2026-03-31', '3/31/2026', '3/31/26'],
    ['2026-12-31', '12/31/2026', '12/31/26'],
    ['2028-02-29', '2/29/2028', '2/29/28'],
    ['2005-07-04', '7/4/2005', '7/4/05'], // two-digit year keeps its leading zero
    ['2000-01-01', '1/1/2000', '1/1/00'],
    ['2099-12-31', '12/31/2099', '12/31/99'],
  ];

  describe('spending tabs: M/D/YYYY', () => {
    it.each(cases)('%s ⇄ %s', (local, text) => {
      expect(formatTabDate(local, 'M/D/YYYY')).toBe(text);
      expect(parseTabDate(text, 'M/D/YYYY')).toBe(local);
    });
    it('formats years outside 2000–2099 too', () => {
      expect(formatTabDate('1999-12-31', 'M/D/YYYY')).toBe('12/31/1999');
    });
    it.each([
      '11/20/26',
      '2026-11-20',
      '11-20-2026',
      '20/11/2026',
      '2/30/2026',
      '0/5/2026',
      '11/20/02026',
      '1/1/0000',
      '1/1/1899',
      '1/1/2100',
      '',
    ])('rejects %j', (text) => {
      expect(parseTabDate(text, 'M/D/YYYY')).toBeUndefined();
    });
    it('tolerates whitespace and zero-padded month/day', () => {
      expect(parseTabDate(' 01/05/2026 ', 'M/D/YYYY')).toBe('2026-01-05');
    });
  });

  describe('calcio: M/D/YY', () => {
    it.each(cases)('%s ⇄ %s', (local, _spending, text) => {
      expect(formatTabDate(local, 'M/D/YY')).toBe(text);
      expect(parseTabDate(text, 'M/D/YY')).toBe(local);
    });
    it('refuses years it cannot represent unambiguously', () => {
      expect(() => formatTabDate('1999-12-31', 'M/D/YY')).toThrow(RangeError);
      expect(() => formatTabDate('2100-01-01', 'M/D/YY')).toThrow(RangeError);
    });
    it('reads two-digit years as 20YY', () => {
      expect(parseTabDate('11/10/99', 'M/D/YY')).toBe('2099-11-10');
      expect(parseTabDate('11/10/00', 'M/D/YY')).toBe('2000-11-10');
    });
    it.each(['11/20/2026', '2026-11-20', '11/20/6', '2/29/26', '13/1/26', ''])('rejects %j', (text) => {
      expect(parseTabDate(text, 'M/D/YY')).toBeUndefined();
    });
  });

  it('rejects malformed LocalDates when formatting', () => {
    expect(() => formatTabDate('2026-11-31', 'M/D/YYYY')).toThrow(RangeError);
  });

  it('formats the New York date of a late-evening email for each tab', () => {
    const sent = new Date('2026-11-11T02:15:00Z'); // 21:15 EST on 11/10
    expect(formatTabDate(localDateOf(sent), 'M/D/YYYY')).toBe('11/10/2026');
    expect(formatTabDate(localDateOf(sent), 'M/D/YY')).toBe('11/10/26');
  });
});

describe('parseSheetDate (lenient reader for existing cells)', () => {
  it.each([
    ['11/20/2026', '2026-11-20'],
    ['11/20/26', '2026-11-20'],
    ['1/5/2026', '2026-01-05'],
    ['2026-11-20', '2026-11-20'],
    ['  3/1/26 ', '2026-03-01'],
  ])('text %j → %s', (text, expected) => {
    expect(parseSheetDate(text)).toBe(expected);
  });

  it.each([
    [1, '1899-12-31'],
    [60, '1900-02-28'], // Sheets, unlike Excel, has no fake 1900-02-29
    [61, '1900-03-01'],
    [45658, '2025-01-01'],
    [46346, '2026-11-20'],
    [46346.75, '2026-11-20'], // a time-of-day fraction is ignored
  ])('serial %d → %s', (serial, expected) => {
    expect(parseSheetDate(serial)).toBe(expected);
  });

  it.each<[unknown, string]>([
    ['', 'empty'],
    ['Dinner', 'text'],
    ['2/30/2026', 'impossible'],
    [0, 'zero'],
    [-5, 'negative'],
    [Number.NaN, 'NaN'],
    [null, 'null'],
    [undefined, 'undefined'],
    [true, 'boolean'],
  ])('rejects %j (%s)', (value) => {
    expect(parseSheetDate(value)).toBeUndefined();
  });
});
