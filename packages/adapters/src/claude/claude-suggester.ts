/**
 * `SUGGESTER=anthropic` (Stage 5b, ADR-0027): Claude through Anthropic's API (the Messages API, authenticated with
 * `ANTHROPIC_API_KEY`), processed in the US only (`inference_geo: 'us'`). Structured outputs
 * (`output_config.format`) shape the answer, and the contracts' zod schemas validate it.
 *
 * One retry per call, for anything a retry can fix (throttling, 5xx, timeouts, an answer that fails validation);
 * then it throws `ClaudeSuggesterError`, and the sync service uses placeholders + `needs_review` (enrichment) or
 * leaves the email in "Needs attention" (fallback). Prompts and completions are never logged, only token counts,
 * stop reasons and error codes (CLAUDE.md rule 8).
 */
import Anthropic from '@anthropic-ai/sdk';
import {
  SuggesterError,
  type CalcioContext,
  type Logger,
  type SuggesterPort,
  type SuggestionContext,
} from '@budget-helper/app-services';
import { CalcioExtraction, FallbackExtraction, LocalDate, PurchaseEnrichment } from '@budget-helper/contracts';
import type { CalcioExtractionRequest, FallbackRequest, PurchaseEnrichmentRequest } from '@budget-helper/domain';
import { CALCIO_EXTRACT_V1 } from './prompts/calcio-extract.v1.js';
import { ENRICH_PURCHASE_V1 } from './prompts/enrich-purchase.v1.js';
import { FALLBACK_EXTRACT_V1 } from './prompts/fallback-extract.v1.js';

/** The part of the SDK client the suggester uses (a fake in tests). */
export interface MessagesClient {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export const CLAUDE_TIMEOUT_MS = 30_000;
export const CLAUDE_RETRY_DELAY_MS = 1_000;
/** Room for adaptive thinking plus a small JSON answer. */
const MAX_TOKENS = 4_096;
/** These are short, routine judgments (DESIGN §12: Haiku-class). */
const EFFORT = 'low' as const;
/** Email text is processed in the US only (owner decision D4; billed at 1.1x). */
export const INFERENCE_GEO = 'us';
/** The prompt versions in use, for eval reports. */
export const PROMPT_VERSIONS = [ENRICH_PURCHASE_V1.id, FALLBACK_EXTRACT_V1.id, CALCIO_EXTRACT_V1.id] as const;

/**
 * A value-free failure: `code` is e.g. `invalid_output`, `refusal`, `http_429`, `timeout`. A `SuggesterError`, so the
 * sync service records the code (item 7 before Stage 8) and `describeError` prints the message.
 */
export class ClaudeSuggesterError extends SuggesterError {
  override readonly name = 'ClaudeSuggesterError';
  constructor(code: string, retryable: boolean) {
    super(code, retryable);
    this.message = `claude call failed: ${this.code}`;
  }
}

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

/**
 * `ANTHROPIC_CUSTOM_HEADERS` is set, so the SDK could replace the API key. Named, because sync's error reports print
 * only an unknown error's class name (`sync failed: UnsafeAnthropicEnvError`). Value-free: never echoes the variable,
 * which may hold a credential.
 */
export class UnsafeAnthropicEnvError extends Error {
  override readonly name = 'UnsafeAnthropicEnvError';
  constructor() {
    super('ANTHROPIC_CUSTOM_HEADERS is set in the environment; it could replace the API key. Unset it (RUNBOOK).');
  }
}

/**
 * The Anthropic API client, with everything that matters pinned here rather than read from the shell or the Lambda
 * environment by the SDK:
 * - the key is passed explicitly, so no other credential on the machine is used (`ANTHROPIC_API_KEY`,
 *   `ANTHROPIC_AUTH_TOKEN`, a CLI login profile);
 * - the base URL, so `ANTHROPIC_BASE_URL` (e.g. a gateway set up for another tool) can't send the key and the email
 *   text to another host;
 * - SDK logging off, so `ANTHROPIC_LOG=debug` can't print request bodies (prompts with email text; CLAUDE.md rule 8);
 *   failures are reported by our own value-free error;
 * - OpenTelemetry off, so no tracer can record request content.
 * `ANTHROPIC_CUSTOM_HEADERS` can't be turned off, and the SDK applies it after its auth header, so it could replace
 * our key (an `Authorization:` line) and bill another account outside the workspace's cap: the client refuses to start
 * while it is set. No SDK retries: we retry once ourselves.
 */
export function createAnthropicClient(opts: { apiKey: string; fetch?: typeof fetch }): MessagesClient {
  if ((process.env.ANTHROPIC_CUSTOM_HEADERS ?? '').trim() !== '') throw new UnsafeAnthropicEnvError();
  const client = new Anthropic({
    apiKey: opts.apiKey,
    baseURL: ANTHROPIC_BASE_URL,
    logLevel: 'off',
    openTelemetry: false,
    timeout: CLAUDE_TIMEOUT_MS,
    maxRetries: 0,
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });
  return { messages: { create: (params) => client.messages.create(params) } };
}

/** Map anything thrown by the SDK (or our parsing) to a value-free error. Never keeps the message: it may echo input. */
function classify(e: unknown): ClaudeSuggesterError {
  if (e instanceof ClaudeSuggesterError) return e;
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new ClaudeSuggesterError('timeout', true);
  if (e instanceof Anthropic.APIConnectionError) return new ClaudeSuggesterError('connection', true);
  if (e instanceof Anthropic.APIError) {
    // `instanceof` on the generic class gives `any` type parameters: narrow the status by hand.
    const raw: unknown = e.status;
    const status = typeof raw === 'number' ? raw : 0;
    // 529 is the API's "overloaded": retryable like any 5xx.
    return new ClaudeSuggesterError(`http_${status}`, status === 408 || status === 429 || status >= 500);
  }
  return new ClaudeSuggesterError('unexpected', false);
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optString = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

export interface ClaudeSuggesterOptions {
  client: MessagesClient;
  modelId: string;
  logger?: Logger;
  /** Pause before the retry (tests pass 0). */
  retryDelayMs?: number;
}

export class ClaudeSuggester implements SuggesterPort {
  readonly modelId: string;
  readonly usesAi = true;

  constructor(private readonly opts: ClaudeSuggesterOptions) {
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

  /**
   * A calcio log (DESIGN §9, Stage 5c): date, duration, team, the lead-in to cut, a venue guess and a period if the
   * rules define one. A malformed date fails the answer (the sync then uses placeholders); the domain checks the rest.
   */
  async extractCalcio(input: CalcioExtractionRequest, context: CalcioContext): Promise<CalcioExtraction> {
    return this.call('calcio', CALCIO_EXTRACT_V1.system, CALCIO_EXTRACT_V1.render(input, context), {
      schema: CALCIO_EXTRACT_V1.schema,
      parse: (j) => {
        if (!isObject(j)) return undefined;
        const venueGuess = optString(j.venue_guess);
        const period = optString(j.period);
        const r = CalcioExtraction.safeParse({
          date: j.date,
          durationMinutes: j.duration_minutes,
          // Passed as is: a missing lead-in must fail the answer, not read as "no lead-in" (notes would keep it).
          teamOrEvent: j.team_or_event,
          leadIn: j.lead_in,
          ...(venueGuess === undefined ? {} : { venueGuess }),
          ...(period === undefined ? {} : { period }),
          confidence: clamp01(Number(j.confidence)),
        });
        return r.success ? r.data : undefined;
      },
    });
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
          inference_geo: INFERENCE_GEO,
        });
        logger?.info('ai.call', {
          op,
          attempt,
          stopReason: res.stop_reason ?? 'none',
          inputTokens: res.usage.input_tokens,
          outputTokens: res.usage.output_tokens,
          // Where it actually ran, as the API reports it (confirms US-only on the first real call).
          ...(typeof res.usage.inference_geo === 'string' ? { inferenceGeo: res.usage.inference_geo } : {}),
        });
        if (res.stop_reason === 'refusal') throw new ClaudeSuggesterError('refusal', false);
        if (res.stop_reason === 'max_tokens') throw new ClaudeSuggesterError('max_tokens', true);
        const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new ClaudeSuggesterError('invalid_json', true);
        }
        const value = format.parse(json);
        if (value === undefined) throw new ClaudeSuggesterError('invalid_output', true);
        return value;
      } catch (e) {
        const err = classify(e);
        if (!err.retryable || attempt >= 2) {
          // The only place the final code is visible: sync's reports print just the error's class name.
          logger?.warn('ai.failed', { op, attempt, code: err.code });
          throw err;
        }
        logger?.warn('ai.retry', { op, code: err.code });
        await new Promise((r) => setTimeout(r, this.opts.retryDelayMs ?? CLAUDE_RETRY_DELAY_MS));
      }
    }
  }
}
