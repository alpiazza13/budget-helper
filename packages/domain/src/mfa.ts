/**
 * The `mfa_money` tab's "Split price" button (issue #40, ADR-0032): fill the three owes columns from the price, who paid
 * and who the cost is split between.
 *
 * Each person in `between` owes the payer an equal share: the price divided by how many share it, rounded toward zero
 * to the cent, so nobody is ever charged more than the price and the payer absorbs the leftover cents (owner decision
 * Q1: $10.00 three ways is $3.33 each). The debt goes into the column that links the two people, positive when the
 * column reads "<debtor> owes <payer>", negative when it reads "<payer> owes <debtor>". The column between two people
 * who aren't the payer stays blank. Pure; integer cents only.
 */
import { samePerson, type MfaPeople } from '@budget-helper/contracts';

export type OwesCells = [number | null, number | null, number | null];

export type MfaSplitResult =
  | { ok: true; owesCents: OwesCells }
  /** `unknown_payer`: Who Paid isn't one of the three people. `too_few`: fewer than two people ticked, or only the payer.
   * `unknown_person`: a ticked name isn't one of the three (the editor only offers the three, so a caller's bug). */
  | { ok: false; reason: 'unknown_payer' | 'too_few' | 'unknown_person' };

export function mfaSplit(input: {
  priceCents: number;
  payer: string;
  between: readonly string[];
  people: MfaPeople;
}): MfaSplitResult {
  const { priceCents, payer, people } = input;
  if (!people.people.some((p) => samePerson(p, payer))) return { ok: false, reason: 'unknown_payer' };
  const between: string[] = [];
  for (const name of input.between) {
    if (!people.people.some((p) => samePerson(p, name))) return { ok: false, reason: 'unknown_person' };
    if (!between.some((b) => samePerson(b, name))) between.push(name);
  }
  const debtors = between.filter((b) => !samePerson(b, payer));
  if (between.length < 2 || debtors.length === 0) return { ok: false, reason: 'too_few' };

  // Round toward zero, so a refund (negative price) is split the same way.
  const share = Math.sign(priceCents) * Math.floor(Math.abs(priceCents) / between.length);
  const owesCents = people.columns.map((column): number | null => {
    for (const debtor of debtors) {
      if (samePerson(column.debtor, debtor) && samePerson(column.creditor, payer)) return share;
      if (samePerson(column.debtor, payer) && samePerson(column.creditor, debtor)) return -share;
    }
    return null;
  }) as OwesCells;
  // `-0` would be written as "-0"; a zero share is a plain 0.
  return { ok: true, owesCents: owesCents.map((c) => (c === 0 ? 0 : c)) as OwesCells };
}
