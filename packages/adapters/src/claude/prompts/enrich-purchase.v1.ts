/**
 * Prompt template `enrich-purchase@1`: Description, Category and Period for one row whose facts are already decided
 * by code (CLAUDE.md rule 4). Change a template by adding a new version file, so eval results stay comparable.
 *
 * Superseded by `enrich-purchase@2` (issue #68: the merchant and the Venmo note weren't escaped); no longer used,
 * kept for comparison.
 */
import type { SuggestionContext } from '@budget-helper/app-services';
import { formatCents, type PurchaseEnrichmentRequest } from '@budget-helper/domain';
import { memorySection, nullable, num, rulesSection, section, str, tabSections } from './render.js';

export const ENRICH_PURCHASE_V1 = {
  id: 'enrich-purchase@1',

  system: [
    "You fill in the judgment columns of one row in a person's budget spreadsheet: Description, Category and Period.",
    'The date, amount, tab and payment method were already decided by code from a bank or Venmo notification; you',
    'never change or restate them.',
    '',
    "- Follow the owner's rules first. Where they say nothing, imitate the style of the recent rows and of earlier",
    '  approved rows for the same merchant (wording, capitalization, length).',
    '- Category: use one of the categories in use whenever one fits; invent a new one only if none does.',
    '- Period: leave it null unless the rules or similar rows fill it.',
    '- Description: short, in the owner\'s style. Turn card-processor text ("SQ *JOES PIZZA #12") into the plain',
    '  merchant name. For a Venmo payment, base it on the note.',
    '- confidence: 0 to 1, how sure you are that the owner would accept these values unchanged.',
  ].join('\n'),

  render(input: PurchaseEnrichmentRequest, ctx: SuggestionContext): string {
    const row =
      input.source === 'card'
        ? {
            source: 'card alert',
            merchant_as_shown_by_the_bank: input.merchantRaw,
            amount: formatCents(input.amountCents),
            date: input.date,
          }
        : {
            source: 'Venmo payment',
            direction: input.direction === 'paid' ? 'the account owner paid' : 'the account owner was paid',
            counterparty: input.counterparty,
            note: input.note,
            amount: formatCents(input.amountCents),
            date: input.date,
          };
    return [
      rulesSection(ctx),
      tabSections(ctx, [input.tabKey]),
      memorySection(ctx.memory),
      section('row_to_fill', `tab: ${input.tabKey}\n${JSON.stringify(row, null, 2)}`),
      'Answer with the JSON object only.',
    ].join('\n\n');
  },

  schema: {
    type: 'object',
    properties: { description: str, category: str, period: nullable(str), confidence: num },
    required: ['description', 'category', 'period', 'confidence'],
    additionalProperties: false,
  },
} as const;
