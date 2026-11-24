/**
 * `SUGGESTER=bedrock` (Stage 5b, ADR-0019): Claude on Amazon Bedrock through Anthropic's Bedrock SDK (the Messages
 * API in the AWS account, signed with the AWS profile; no API key). Structured outputs (`output_config.format`)
 * shape the answer, and the contracts' zod schemas validate it.
 *
 * One retry per call, for anything a retry can fix (throttling, 5xx, timeouts, an answer that fails validation);
 * then it throws `BedrockSuggesterError`, and the sync service uses placeholders + `needs_review` (enrichment) or
 * leaves the email in "Needs attention" (fallback). Prompts and completions are never logged, only token counts,
 * stop reasons and error codes (CLAUDE.md rule 8).
 */
import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';
import type { Logger, SuggesterPort, SuggestionContext } from '@budget-helper/app-services';
import { FallbackExtraction, LocalDate, PurchaseEnrichment, type CalcioExtraction } from '@budget-helper/contracts';
import type { CalcioExtractionRequest, FallbackRequest, PurchaseEnrichmentRequest } from '@budget-helper/domain';
import { FakeSuggester } from '../suggester/fake-suggester.js';
import { ENRICH_PURCHASE_V1 } from './prompts/enrich-purchase.v1.js';
import { FALLBACK_EXTRACT_V1 } from './prompts/fallback-extract.v1.js';

/** The part of the SDK client the suggester uses (a fake in tests). */
export interface MessagesClient {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export const BEDROCK_TIMEOUT_MS = 30_000;
export const BEDROCK_RETRY_DELAY_MS = 1_000;
/** Room for adaptive thinking plus a small JSON answer. */
const MAX_TOKENS = 4_096;
/** These are short, routine judgments (DESIGN §12: Haiku-class). */
const EFFORT = 'low' as const;
/** The prompt versions in use, for eval reports. */
export const PROMPT_VERSIONS = [ENRICH_PURCHASE_V1.id, FALLBACK_EXTRACT_V1.id] as const;

/** A value-free failure: `code` is e.g. `invalid_output`, `refusal`, `http_429`, `timeout`. */
export class BedrockSuggesterError extends Error {
  override readonly name = 'BedrockSuggesterError';
  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(`bedrock call failed: ${code}`);
  }
}

/** The Mantle client for `region`, signed with the named AWS profile (SSO or keys); no SDK retries (we retry once). */
export function createBedrockClient(opts: { region: string; profile?: string; fetch?: typeof fetch }): MessagesClient {
  const client = new AnthropicBedrockMantle({
    awsRegion: opts.region,
    ...(opts.profile === undefined ? {} : { awsProfile: opts.profile }),
    timeout: BEDROCK_TIMEOUT_MS,
    maxRetries: 0,
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });
  return { messages: { create: (params) => client.messages.create(params) } };
}

/** Map anything thrown by the SDK (or our parsing) to a value-free error. Never keeps the message: it may echo input. */
function classify(e: unknown): BedrockSuggesterError {
  if (e instanceof BedrockSuggesterError) return e;
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new BedrockSuggesterError('timeout', true);
  if (e instanceof Anthropic.APIConnectionError) return new BedrockSuggesterError('connection', true);
  if (e instanceof Anthropic.APIError) {
    // `instanceof` on the generic class gives `any` type parameters: narrow the status by hand.
    const raw: unknown = e.status;
    const status = typeof raw === 'number' ? raw : 0;
    return new BedrockSuggesterError(`http_${status}`, status === 408 || status === 429 || status >= 500);
  }
  return new BedrockSuggesterError('unexpected', false);
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optString = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

export interface BedrockSuggesterOptions {
  client: MessagesClient;
  modelId: string;
  logger?: Logger;
  /** Pause before the retry (tests pass 0). */
  retryDelayMs?: number;
}

export class BedrockSuggester implements SuggesterPort {
  readonly modelId: string;
  readonly usesAi = true;
  private readonly calcio = new FakeSuggester();

  constructor(private readonly opts: BedrockSuggesterOptions) {
    this.modelId = opts.modelId;
  }

  async enrichPurchase(input: PurchaseEnrichmentRequest, context: SuggestionContext): Promise<PurchaseEnrichment> {
    const json = await this.call('enrich', ENRICH_PURCHASE_V1.system, ENRICH_PURCHASE_V1.render(input, context), {
      schema: ENRICH_PURCHASE_V1.schema,
      parse: (j) => {
        if (!isObject(j)) return undefined;
        const period = optString(j.period);
        const r = PurchaseEnrichment.safeParse({
          description: j.description,
          category: j.category,
          ...(period === undefined ? {} : { period }),
          confidence: clamp01(Number(j.confidence)),
        });
        return r.success ? r.data : undefined;
      },
    });
    return json;
  }

  /** Until Stage 5c, calcio logs use the fake extraction (DESIGN §9). */
  extractCalcio(input: CalcioExtractionRequest): Promise<CalcioExtraction> {
    return this.calcio.extractCalcio(input);
  }

  async fallbackExtract(input: FallbackRequest, context: SuggestionContext): Promise<FallbackExtraction> {
    return this.call('fallback', FALLBACK_EXTRACT_V1.system, FALLBACK_EXTRACT_V1.render(input, context), {
      schema: FALLBACK_EXTRACT_V1.schema,
      parse: (j) => {
        if (!isObject(j) || typeof j.relevant !== 'boolean') return undefined;
        const confidence = clamp01(Number(j.confidence));
        if (!j.relevant) return { relevant: false, confidence };
        const date = optString(j.date);
        const fields = {
          tabKey: j.tab === 'spending' || j.tab === 'partner_spending' ? j.tab : undefined,
          period: optString(j.period),
          method: optString(j.method),
          // A malformed date is dropped (the draft then asks for one), not a reason to fail the whole answer.
          date: date !== undefined && LocalDate.safeParse(date).success ? date : undefined,
          amountText: optString(j.amount_text),
        };
        const r = FallbackExtraction.safeParse({
          relevant: true,
          description: j.description,
          category: j.category,
          ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
          confidence,
        });
        return r.success ? r.data : undefined;
      },
    });
  }

  /** One request, retried once if a retry can help. `parse` returns `undefined` for an invalid answer. */
  private async call<T>(
    op: string,
    system: string,
    user: string,
    format: { schema: Record<string, unknown>; parse: (json: unknown) => T | undefined },
  ): Promise<T> {
    const { client, logger } = this.opts;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await client.messages.create({
          model: this.modelId,
          max_tokens: MAX_TOKENS,
          system,
          messages: [{ role: 'user', content: user }],
          output_config: { effort: EFFORT, format: { type: 'json_schema', schema: format.schema } },
        });
        logger?.info('bedrock.call', {
          op,
          attempt,
          stopReason: res.stop_reason ?? 'none',
          inputTokens: res.usage.input_tokens,
          outputTokens: res.usage.output_tokens,
        });
        if (res.stop_reason === 'refusal') throw new BedrockSuggesterError('refusal', false);
        if (res.stop_reason === 'max_tokens') throw new BedrockSuggesterError('max_tokens', true);
        const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new BedrockSuggesterError('invalid_json', true);
        }
        const value = format.parse(json);
        if (value === undefined) throw new BedrockSuggesterError('invalid_output', true);
        return value;
      } catch (e) {
        const err = classify(e);
        if (!err.retryable || attempt >= 2) throw err;
        logger?.warn('bedrock.retry', { op, code: err.code });
        await new Promise((r) => setTimeout(r, this.opts.retryDelayMs ?? BEDROCK_RETRY_DELAY_MS));
      }
    }
  }
}
