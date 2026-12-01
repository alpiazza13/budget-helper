import type { MemoryEntry, SheetCalcioRow } from '@budget-helper/contracts';
import { MAX_CALCIO_NOTES } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import {
  calcioNotes,
  calcioVenue,
  capNotes,
  checkCalcioDate,
  durationInText,
  normalizeTeam,
  placeholderCalcio,
  recentLocations,
} from './calcio.js';

// Synthetic logs in the owner's style (the two committed fixtures are covered end to end in sync-service.test.ts).
const log2 =
  'Yesterday 11/10, 45 minutes, rangers match, tied 1-1 against the pdogs, I\nplayed decent not great, they scored';

describe('calcioNotes', () => {
  it('cuts the quoted lead-in and joins line breaks', () => {
    expect(calcioNotes(log2, 'Yesterday 11/10, 45 minutes,')).toEqual({
      notes: 'rangers match, tied 1-1 against the pdogs, I played decent not great, they scored',
      cut: 'lead_in',
    });
  });

  it('ignores case, accents and spacing in the quote, and keeps the original spelling', () => {
    const text = 'Hier  11/10,\n90 MINUTES — café league, fun';
    expect(calcioNotes(text, 'hier 11/10, 90 minutes —')).toEqual({ notes: 'café league, fun', cut: 'lead_in' });
    expect(calcioNotes('Café 11/10, 60 min, fun', 'Cafe 11/10, 60 min,').notes).toBe('fun');
  });

  it('an empty quote cuts nothing', () => {
    expect(calcioNotes('elders match tonight, 45 minutes', '')).toEqual({
      notes: 'elders match tonight, 45 minutes',
      cut: 'none',
    });
  });

  it('a quote that is not the start, is rewritten, or has a redaction mask fails with the whole text', () => {
    const whole = log2.replace(/\s+/g, ' ');
    expect(calcioNotes(log2, '11/10, 45 minutes,')).toEqual({ notes: whole, cut: 'failed' });
    expect(calcioNotes(log2, 'Yesterday 11/10, 45 min,')).toEqual({ notes: whole, cut: 'failed' });
    expect(calcioNotes('Yesterday with Partner Name, 60 min, elders', 'Yesterday with [partner], 60 min,').cut).toBe(
      'failed',
    );
    expect(calcioNotes('short', 'short and longer than the text').cut).toBe('failed');
  });

  it('a quote that is the whole text fails (nothing would be left)', () => {
    expect(calcioNotes('11/10, 45 minutes', '11/10, 45 minutes')).toEqual({
      notes: '11/10, 45 minutes',
      cut: 'failed',
    });
  });
});

describe('checkCalcioDate', () => {
  const sentDate = '2026-11-11';
  it('accepts the AI date when it agrees with the written M/D', () => {
    expect(checkCalcioDate('2026-11-10', { text: log2, leadIn: 'Yesterday 11/10, 45 minutes,', sentDate })).toEqual({
      date: '2026-11-10',
    });
  });

  it('the written M/D wins over a different AI date, flagged', () => {
    const r = checkCalcioDate('2026-11-09', { text: log2, leadIn: 'Yesterday 11/10, 45 minutes,', sentDate });
    expect(r.date).toBe('2026-11-10');
    expect(r.warning?.code).toBe('needs_review');
  });

  it('looks at the first 30 characters when there is no lead-in', () => {
    expect(checkCalcioDate('2026-11-01', { text: '11/8 elders, 45 minutes', leadIn: '', sentDate }).date).toBe(
      '2026-11-08',
    );
  });

  it('a written M/D in December, sent in January, is last year', () => {
    expect(
      checkCalcioDate('2026-12-30', {
        text: '12/30, 45 minutes, x',
        leadIn: '12/30, 45 minutes,',
        sentDate: '2027-01-02',
      }),
    ).toEqual({ date: '2026-12-30' });
  });

  it('a date outside the 14 days up to the send date becomes the send date, flagged', () => {
    for (const ai of ['2026-11-12', '2026-10-27', '2025-11-10']) {
      const r = checkCalcioDate(ai, { text: 'yesterday, 45 minutes, x', leadIn: 'yesterday, 45 minutes,', sentDate });
      expect(r.date).toBe(sentDate);
      expect(r.warning?.code).toBe('needs_review');
    }
    expect(
      checkCalcioDate('2026-10-28', { text: 'x', leadIn: '', sentDate }).warning,
      'exactly 14 days before is in',
    ).toBeUndefined();
  });

  it('ignores an impossible or far-away written date', () => {
    expect(checkCalcioDate('2026-11-10', { text: '2/30, 45 minutes', leadIn: '2/30, 45 minutes,', sentDate })).toEqual({
      date: '2026-11-10',
    });
    expect(checkCalcioDate('2026-11-10', { text: '6/1, 45 minutes', leadIn: '6/1, 45 minutes,', sentDate })).toEqual({
      date: '2026-11-10',
    });
  });
});

describe('durationInText', () => {
  it('minutes, hours, and spelled-out hours', () => {
    expect(durationInText('45 minutes, elders', 45)).toBe(true);
    expect(durationInText('1.5 hours of pickup', 90)).toBe(true);
    expect(durationInText('1,5 hours', 90)).toBe(true);
    expect(durationInText('2 hrs', 120)).toBe(true);
    expect(durationInText('played an hour', 60)).toBe(true);
    expect(durationInText('an hour and a half', 90)).toBe(true);
  });
  it('a number the text never says', () => {
    expect(durationInText('45 minutes', 50)).toBe(false);
    expect(durationInText('played for a while', 60)).toBe(false);
  });
});

const row = (date: string, location: string, notes: string): SheetCalcioRow => ({
  date,
  durationMinutes: 45,
  location,
  priceCents: 0,
  notes,
});
const memory = (date: string, location: string): MemoryEntry => ({
  key: 'calcio-team#elders',
  at: `${date}T20:00:00.000Z`,
  suggestionId: '01JF0000000000000000000000',
  tabKey: 'calcio',
  row: row(date, location, 'elders match'),
});

describe('calcioVenue', () => {
  const rows = [
    row('2026-10-01', 'Field A', 'elders match, lost'),
    row('2026-10-20', 'Field B', 'Elders! won 2-0'),
    row('2026-10-25', 'Field C', 'rangers match'),
    row('2026-10-26', '', 'elders, no location typed'),
    row('2026-10-27', 'unknown', 'elders again'),
    row('2026-10-28', 'Field D', 'the eldersons'),
  ];

  it('the newest row naming the team (whole words), ignoring blank and unknown venues', () => {
    expect(calcioVenue('elders', [], rows)).toEqual({ location: 'Field B', date: '2026-10-20', source: 'sheet' });
  });

  it('multi-word teams match in order', () => {
    const r = [row('2026-10-01', 'Pier', 'nyc footy pickup'), row('2026-10-02', 'Park', 'footy in nyc')];
    expect(calcioVenue('NYC Footy', [], r)?.location).toBe('Pier');
  });

  it('memory vs sheet: the later date wins, a tie goes to memory', () => {
    expect(calcioVenue('elders', [memory('2026-10-21', 'Field M')], rows)?.location).toBe('Field M');
    expect(calcioVenue('elders', [memory('2026-10-19', 'Field M')], rows)?.location).toBe('Field B');
    expect(calcioVenue('elders', [memory('2026-10-20', 'Field M')], rows)?.source).toBe('memory');
  });

  it('nothing for an unnamed team or no match', () => {
    expect(calcioVenue('', [memory('2026-10-21', 'Field M')], rows)).toBeUndefined();
    expect(calcioVenue('strikers', [], rows)).toBeUndefined();
  });
});

describe('recentLocations', () => {
  it("the past year's venues, most recently used first, one spelling each", () => {
    const rows = [
      row('2025-11-10', 'Old Field', 'x'),
      row('2025-11-11', 'Field A', 'x'),
      row('2026-10-01', 'Field B', 'x'),
      row('2026-10-05', 'field a', 'x'),
      row('2026-10-05', 'Field C', 'x'),
      row('2026-10-06', '', 'x'),
      row('2026-10-07', 'unknown', 'x'),
    ];
    expect(recentLocations(rows, '2026-11-11')).toEqual(['Field C', 'field a', 'Field B']);
  });
});

describe('helpers', () => {
  it('normalizeTeam', () => {
    expect(normalizeTeam(' NYC Footy! ')).toBe('nyc footy');
    expect(normalizeTeam('')).toBeUndefined();
  });
  it('capNotes', () => {
    expect(capNotes('short')).toEqual({ notes: 'short', cut: false });
    expect(capNotes('x'.repeat(MAX_CALCIO_NOTES + 5)).notes).toHaveLength(MAX_CALCIO_NOTES);
  });
  it('placeholderCalcio', () => {
    expect(placeholderCalcio({ sentDate: '2026-11-08' })).toEqual({
      date: '2026-11-08',
      durationMinutes: 0,
      teamOrEvent: '',
      leadIn: '',
      confidence: 0,
    });
  });
});
