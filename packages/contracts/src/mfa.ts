/**
 * The `mfa_money` tab's three "owes" columns (issue #40, ADR-0032). Their headers name the three people who share the
 * tab ("Friend One owes First"), so they are private config (`MFA_MONEY_OWES_HEADERS`, like `PARTNER_TAB_LABEL`):
 * never in code, logs or tests, which use placeholders. Everything else is derived from them here, so the order of the
 * people never has to be configured separately:
 * - the people, for the Who Paid picker and the split checkboxes;
 * - which column holds the debt between two people, and with which sign;
 * - the default payer: the person owed in two columns.
 * Pure; shared by the config check, the Sheets header check and the web app.
 */
import { z } from 'zod';

/** Longest owes header (a field label in the editor). */
export const MAX_MFA_OWES_HEADER = 40;

/** `<debtor> owes <creditor>`; each name is one or more words, "owes" is matched in any case. */
const OWES_RE = /^(\S(?:.*\S)?)\s+owes\s+(\S(?:.*\S)?)$/i;

/** One owes column: a positive amount means `debtor` owes `creditor`; negative, the other way round. */
export interface MfaOwesColumn {
  /** The header exactly as in row 1. */
  readonly header: string;
  readonly debtor: string;
  readonly creditor: string;
}

export interface MfaPeople {
  /** Columns E, F, G in order. */
  readonly columns: readonly [MfaOwesColumn, MfaOwesColumn, MfaOwesColumn];
  /** The three people, the default payer first, then in order of first appearance; spelled as first seen. */
  readonly people: readonly [string, string, string];
  /** The person owed in two columns (the usual payer); the first person if nobody is. */
  readonly defaultPayer: string;
}

/** Names compare ignoring case and surrounding spaces. */
export const samePerson = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The three owes headers (columns E–G, in order) → the people and columns, or a value-free problem: the headers may
 * name people, so a problem never quotes them.
 */
export function parseMfaOwesHeaders(
  headers: readonly string[],
): { ok: true; value: MfaPeople } | { ok: false; problem: string } {
  if (headers.length !== 3) return { ok: false, problem: 'must list exactly 3 headers (columns E, F, G)' };
  const columns: MfaOwesColumn[] = [];
  for (const [i, header] of headers.entries()) {
    if (header !== header.trim() || header.length > MAX_MFA_OWES_HEADER) {
      return {
        ok: false,
        problem: `header ${i + 1} must have no surrounding spaces and at most ${MAX_MFA_OWES_HEADER} characters`,
      };
    }
    const [, debtor, creditor] = OWES_RE.exec(header) ?? [];
    if (debtor === undefined || creditor === undefined) {
      return { ok: false, problem: `header ${i + 1} must read "<name> owes <name>"` };
    }
    if (samePerson(debtor, creditor)) return { ok: false, problem: `header ${i + 1} names the same person twice` };
    columns.push({ header, debtor, creditor });
  }
  const people: string[] = [];
  for (const c of columns) {
    for (const name of [c.debtor, c.creditor]) if (!people.some((p) => samePerson(p, name))) people.push(name);
  }
  if (people.length !== 3) return { ok: false, problem: 'the headers must name exactly 3 different people' };
  const pairKey = (c: MfaOwesColumn) =>
    [c.debtor, c.creditor]
      .map((n) => n.trim().toLowerCase())
      .sort()
      .join('\u0000');
  if (new Set(columns.map(pairKey)).size !== 3)
    return { ok: false, problem: 'each pair of people must have exactly one column' };
  const owedIn = (p: string) => columns.filter((c) => samePerson(c.creditor, p)).length;
  const [first, second, third] = people as [string, string, string];
  const defaultPayer = people.find((p) => owedIn(p) === 2) ?? first;
  const ordered = [defaultPayer, ...[first, second, third].filter((p) => p !== defaultPayer)] as [
    string,
    string,
    string,
  ];
  return {
    ok: true,
    value: { columns: columns as [MfaOwesColumn, MfaOwesColumn, MfaOwesColumn], people: ordered, defaultPayer },
  };
}

/** The owes headers as config and the API carry them: three strings, validated by `parseMfaOwesHeaders`. */
export const MfaOwesHeaders = z.tuple([z.string(), z.string(), z.string()]).superRefine((headers, ctx) => {
  const parsed = parseMfaOwesHeaders(headers);
  if (!parsed.ok) ctx.addIssue({ code: 'custom', message: parsed.problem });
});
export type MfaOwesHeaders = z.infer<typeof MfaOwesHeaders>;
