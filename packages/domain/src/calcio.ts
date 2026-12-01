/**
 * Calcio logs (DESIGN §9, Stage 5c). Pure. The AI reads the date, duration and team from the owner's free-text log
 * and quotes its lead-in; code then checks what it can and decides the rest:
 * - `calcioNotes`: the notes are the owner's own text with the quoted lead-in cut off (owner decision D1), never
 *   words written by the AI. A quote that isn't the start of the text leaves the whole text, flagged.
 * - `checkCalcioDate` / `durationInText`: the date must be within the 14 days up to the send date and agree with an
 *   `M/D` written at the start; the duration must be written in the text (as minutes or hours).
 * - `calcioVenue`: the team's venue from memory (approvals) or the tab's recent rows, the most recent wins (D2).
 * - `recentLocations`: the editor's Location list (the past year's venues, most recently used first).
 */
import type { CalcioExtraction, LocalDate, MemoryEntry, SheetCalcioRow, Warning } from '@budget-helper/contracts';
import { MAX_CALCIO_NOTES } from '@budget-helper/contracts';
import { addDays, isLocalDate } from './dates.js';
import { MASK } from './redact.js';

/** The AI's date must be within this many days before the email's New York send date (and not after it). */
export const CALCIO_DATE_WINDOW_DAYS = 14;
/** The editor's Location list covers rows dated within this many days. */
export const LOCATION_LIST_DAYS = 365;
/** Location written for a calcio row whose venue is unknown (always flagged for review). */
export const UNKNOWN_VENUE = 'unknown';

/** What the suggester is asked for a calcio log. `text` is redacted (names, links…), like the fallback's. */
export interface CalcioExtractionRequest {
  text: string;
  /** The email's send time (ISO). */
  sentAt: string;
  /** Its New York date. */
  sentDate: LocalDate;
}

/** Answer used when the AI isn't asked or failed: the send date, no duration, no team, nothing to cut. */
export function placeholderCalcio(request: Pick<CalcioExtractionRequest, 'sentDate'>): CalcioExtraction {
  return { date: request.sentDate, durationMinutes: 0, teamOrEvent: '', leadIn: '', confidence: 0 };
}

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();
const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();

/** Separators left between the lead-in and the notes: `Yesterday 11/10, 45 minutes, rangers…` → `rangers…`. */
const LEADING_SEPARATORS = /^[\s,;:.\-–—]+/u;

export type NotesCut = 'lead_in' | 'none' | 'failed';

/**
 * The notes: the log with line breaks joined and the quoted lead-in cut off. The quote must be the start of the
 * owner's text, compared ignoring case, accents and spacing; a quote with a redaction mask in it (`[partner]`) can't
 * be matched safely. An empty quote cuts nothing. If the quote doesn't match, or would leave nothing, the whole text
 * is the notes (`failed`, flagged by the caller).
 */
export function calcioNotes(text: string, leadIn: string): { notes: string; cut: NotesCut } {
  const whole = tidy(text);
  const quote = fold(leadIn).replace(/\s+/g, '');
  if (quote === '') return { notes: whole, cut: 'none' };
  if (Object.values(MASK).some((m) => leadIn.includes(m))) return { notes: whole, cut: 'failed' };
  let acc = '';
  let end = -1;
  let i = 0;
  for (const ch of whole) {
    i += ch.length;
    if (/\s/u.test(ch)) continue;
    acc += fold(ch);
    if (acc.length >= quote.length) {
      end = i;
      break;
    }
  }
  if (end < 0 || acc !== quote) return { notes: whole, cut: 'failed' };
  const rest = whole.slice(end).replace(LEADING_SEPARATORS, '').trim();
  return rest === '' ? { notes: whole, cut: 'failed' } : { notes: rest, cut: 'lead_in' };
}

/** `11/10` or `11/10/26` at the start of a log, as month and day. */
const MONTH_DAY_RE = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?(?![\d/])/;

/** The `M/D` written in `head`, resolved to the latest such date on or before `sentDate`. */
function writtenDate(head: string, sentDate: LocalDate): LocalDate | undefined {
  const m = MONTH_DAY_RE.exec(head);
  if (!m) return undefined;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const year = Number(sentDate.slice(0, 4));
  for (const y of [year, year - 1]) {
    const date = `${String(y)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!isLocalDate(date)) continue; // Feb 29 in a non-leap year, Apr 31…
    if (date <= sentDate) return date;
  }
  return undefined;
}

/**
 * The row's date. An `M/D` written at the start of the log (in the lead-in, or the first 30 characters when there is
 * none) wins over the AI's reading when it falls in the window; the AI's date is used otherwise. A date outside the
 * 14 days up to the send date becomes the send date. Each correction is flagged.
 */
export function checkCalcioDate(
  aiDate: LocalDate,
  o: { text: string; leadIn: string; sentDate: LocalDate },
): { date: LocalDate; warning?: Warning } {
  const earliest = addDays(o.sentDate, -CALCIO_DATE_WINDOW_DAYS);
  const inWindow = (d: LocalDate) => d >= earliest && d <= o.sentDate;
  const head = o.leadIn.trim() === '' ? tidy(o.text).slice(0, 30) : o.leadIn;
  const written = writtenDate(head, o.sentDate);
  if (written !== undefined && inWindow(written)) {
    if (written === aiDate) return { date: aiDate };
    return {
      date: written,
      warning: { code: 'needs_review', message: 'the AI read a different date than the one written: check the date' },
    };
  }
  if (inWindow(aiDate)) return { date: aiDate };
  return {
    date: o.sentDate,
    warning: {
      code: 'needs_review',
      message: `the date read was not within the ${String(CALCIO_DATE_WINDOW_DAYS)} days before the email: it is the email's date now, check it`,
    },
  };
}

/**
 * Whether `minutes` is written in the text: as a number of minutes (`45`), or of hours (`1.5`, `1,5`, `2`), or as
 * "an hour" / "hour and a half".
 */
export function durationInText(text: string, minutes: number): boolean {
  const lower = fold(text);
  for (const m of lower.matchAll(/\d+(?:[.,]\d+)?/g)) {
    const n = Number(m[0].replace(',', '.'));
    if (n === minutes || Math.round(n * 60) === minutes) return true;
  }
  if (minutes === 60 && /\b(an?|one) hour\b/.test(lower)) return true;
  if (minutes === 90 && /\b(an?|one) hour and a half\b/.test(lower)) return true;
  return false;
}

/** Lowercase words without accents or punctuation: `NYC Footy!` → `nyc footy`. */
function words(text: string): string[] {
  return fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '');
}

/** The memory key part for a team (`calcio-team#<team>`), or `undefined` when the log named none. */
export function normalizeTeam(team: string): string | undefined {
  const w = words(team).join(' ');
  return w === '' ? undefined : w.slice(0, 100);
}

const isVenue = (location: string | undefined): location is string =>
  location !== undefined && location.trim() !== '' && location.trim().toLowerCase() !== UNKNOWN_VENUE;

export interface VenueHit {
  location: string;
  /** The date of the row it came from. */
  date: LocalDate;
  source: 'memory' | 'sheet';
}

/** Whether `team`'s words appear together, in order, in `notes`. */
function mentions(notes: string, team: readonly string[]): boolean {
  const w = words(notes);
  for (let i = 0; i + team.length <= w.length; i++) if (team.every((t, j) => w[i + j] === t)) return true;
  return false;
}

/**
 * The team's most recent venue (DESIGN §9, owner decision D2): the newest approval remembered under
 * `calcio-team#<team>` (`memory`, newest first), or the newest of the tab's rows (`rows`, in sheet order) whose notes
 * name the team. The later date wins; a tie goes to the approval. Blank and `unknown` locations don't count.
 */
export function calcioVenue(
  team: string,
  memory: readonly MemoryEntry[],
  rows: readonly SheetCalcioRow[],
): VenueHit | undefined {
  const key = normalizeTeam(team);
  if (key === undefined) return undefined;
  const teamWords = key.split(' ');
  let sheet: VenueHit | undefined;
  for (const row of rows) {
    if (!isVenue(row.location) || !mentions(row.notes, teamWords)) continue;
    if (sheet === undefined || row.date >= sheet.date)
      sheet = { location: row.location.trim(), date: row.date, source: 'sheet' };
  }
  let remembered: VenueHit | undefined;
  for (const m of memory) {
    if (m.tabKey !== 'calcio' || !isVenue(m.row.location)) continue;
    remembered = { location: m.row.location.trim(), date: m.row.date, source: 'memory' };
    break;
  }
  if (remembered && sheet) return sheet.date > remembered.date ? sheet : remembered;
  return remembered ?? sheet;
}

/**
 * Distinct Locations of rows dated in the `LOCATION_LIST_DAYS` up to `today`, most recently used first (later date,
 * then later row). Case-insensitive; each venue keeps its most recent spelling. Blank and `unknown` are left out.
 */
export function recentLocations(rows: readonly SheetCalcioRow[], today: LocalDate): string[] {
  const from = addDays(today, -LOCATION_LIST_DAYS);
  const recent = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.date >= from && row.date <= today && isVenue(row.location))
    .sort((a, b) => b.row.date.localeCompare(a.row.date) || b.index - a.index);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { row } of recent) {
    const name = row.location.trim();
    const k = name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(name);
  }
  return out;
}

/** The notes column's limit; longer notes are cut and flagged. */
export function capNotes(notes: string): { notes: string; cut: boolean } {
  if (notes.length <= MAX_CALCIO_NOTES) return { notes, cut: false };
  return { notes: notes.slice(0, MAX_CALCIO_NOTES).trim(), cut: true };
}
