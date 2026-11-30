/**
 * Review and publishing endpoints (ARCHITECTURE §5, Stage 6b): suggestions, candidates, emails, sync, meta and rules.
 * Handlers are thin: validation is the route schemas (zod), the work is `PublishService` / `ReviewService`, built
 * fresh per request (`deps.services()`) so each request gets its own Sheets adapter and header check.
 */
import {
  AddFromEmailBody,
  AnswerPartnerBody,
  ApproveSuggestionBody,
  AskPartnerBody,
  CandidatesResponse,
  DismissEmailBody,
  EditSuggestionBody,
  EmailDetail,
  EmailListQuery,
  EmailPage,
  EmailSummary,
  ParsingRules,
  PickRowBody,
  PutRulesBody,
  RawEmail,
  RawEmailQuery,
  RejectSuggestionBody,
  RetrySuggestionBody,
  SourceEmail,
  Suggestion,
  SuggestionDetail,
  SuggestionListQuery,
  SuggestionPage,
  SyncStarted,
  SyncStatus,
  TabsMeta,
  RulesResponse,
  RulesVersions,
} from '@budget-helper/contracts';
import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import type { AppDeps, AppEnv } from '../env.js';
import type { RequirePerm } from '../middleware/session.js';
import { SESSION_SECURITY, errorResponses, json, jsonError } from '../schemas.js';

// Component names for the generated client (contracts' schemas predate the OpenAPI extension: `.meta({ id })`).
const SuggestionSchema = Suggestion.meta({ id: 'Suggestion' });
const SourceEmailSchema = SourceEmail.meta({ id: 'SourceEmail' });
const schemas = {
  suggestionPage: SuggestionPage.meta({ id: 'SuggestionPage' }),
  suggestionDetail: SuggestionDetail.meta({ id: 'SuggestionDetail' }),
  candidates: CandidatesResponse.meta({ id: 'CandidatesResponse' }),
  emailPage: EmailPage.meta({ id: 'EmailPage' }),
  emailDetail: EmailDetail.meta({ id: 'EmailDetail' }),
  rawEmail: RawEmail.meta({ id: 'RawEmail' }),
  syncStarted: SyncStarted.meta({ id: 'SyncStarted' }),
  syncStatus: SyncStatus.meta({ id: 'SyncStatus' }),
  tabs: TabsMeta.meta({ id: 'TabsMeta' }),
  rules: RulesResponse.meta({ id: 'RulesResponse' }),
  rulesVersions: RulesVersions.meta({ id: 'RulesVersions' }),
  parsingRules: ParsingRules.meta({ id: 'ParsingRules' }),
};

const IdParam = z.object({ id: z.string().min(1).max(64) });
const MessageIdParam = z.object({ messageId: z.string().min(1).max(64) });

const body = <T extends z.ZodType>(schema: T) => ({
  body: { required: true, content: { 'application/json': { schema } } },
});

const conflict = jsonError(
  'Changed by someone else (`version_conflict`), or not allowed in its state (`invalid_state`)',
);
const notFound = jsonError('No such suggestion or email (`not_found`)');

const read = (perm: RequirePerm) => ({ security: SESSION_SECURITY, middleware: perm('read') });
const write = (perm: RequirePerm) => ({ security: SESSION_SECURITY, middleware: perm('write') });

const readErrors = { 401: errorResponses[401], 403: errorResponses[403], 500: errorResponses[500] };
const writeErrors = { ...readErrors, 400: errorResponses[400], 404: notFound, 409: conflict };

/**
 * `EmailSummary` from a stored email, for the suggestion detail. (`GET /emails/{id}` and dismiss return the whole
 * `SourceEmail` record; neither carries a body, which only `/raw` returns.)
 */
function summary(e: SourceEmail): z.infer<typeof EmailSummary> {
  return EmailSummary.parse({
    messageId: e.messageId,
    from: e.from,
    subject: e.subject,
    internalDate: e.internalDate,
    disposition: e.disposition,
    ...(e.resolved === undefined ? {} : { resolved: e.resolved }),
    ...(e.dismissedAt === undefined ? {} : { dismissedAt: e.dismissedAt }),
    ...(e.gaveUp === undefined ? {} : { gaveUp: e.gaveUp }),
  });
}

export function registerReviewRoutes(app: OpenAPIHono<AppEnv>, deps: AppDeps, perm: RequirePerm): void {
  const services = () => deps.services();

  // ---------- suggestions ----------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/suggestions',
      tags: ['suggestions'],
      summary: 'List suggestions',
      description:
        'By status (default `pending`), newest `createdAt` first. Pass `cursor` back for the next page. ' +
        '`askPartner=true`: only suggestions flagged "Ask partner".',
      ...read(perm),
      request: { query: SuggestionListQuery },
      responses: {
        200: json('A page of suggestions', schemas.suggestionPage),
        400: errorResponses[400],
        ...readErrors,
      },
    }),
    async (c) => {
      const q = c.req.valid('query');
      const page = await services().review.listSuggestions(
        q.status,
        { cursor: q.cursor, limit: q.limit },
        { askPartner: q.askPartner === 'true' },
      );
      return c.json(page, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/suggestions/{id}',
      tags: ['suggestions'],
      summary: 'A suggestion with its source emails and history',
      ...read(perm),
      request: { params: IdParam },
      responses: { 200: json('The suggestion', schemas.suggestionDetail), 404: notFound, ...readErrors },
    }),
    async (c) => {
      const view = await services().review.viewSuggestion(c.req.valid('param').id);
      return c.json({ ...view, emails: view.emails.map(summary) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/suggestions/{id}/candidates',
      tags: ['suggestions'],
      summary: 'Reimbursement candidate rows',
      description: 'For each adjust: the best rows of its tab (last 200 rows, 21-day window), computed live.',
      ...read(perm),
      request: { params: IdParam },
      responses: { 200: json('Candidates per adjust', schemas.candidates), 404: notFound, ...readErrors },
    }),
    async (c) => c.json({ adjusts: await services().review.candidates(c.req.valid('param').id) }, 200),
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/suggestions/{id}',
      tags: ['suggestions'],
      summary: 'Edit a pending suggestion’s operations',
      ...write(perm),
      request: { params: IdParam, ...body(EditSuggestionBody) },
      responses: { 200: json('The updated suggestion', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      const out = await services().review.edit(c.req.valid('param').id, b.version, b.operations, c.get('user'));
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/suggestions/{id}/pick-row',
      tags: ['suggestions'],
      summary: 'Point an adjust at a sheet row',
      description:
        'The server reads the row and stores its snapshot; for a self↔partner reimbursement the payer’s row takes the ' +
        'original’s date, description, category and period. Allowed on `pending`, and on `publish_failed` (after ' +
        '`row_moved`) for an adjust not yet written.',
      ...write(perm),
      request: { params: IdParam, ...body(PickRowBody) },
      responses: { 200: json('The updated suggestion', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      const out = await services().review.pickRow(
        c.req.valid('param').id,
        b.version,
        b.opIndex,
        b.rowNumber,
        c.get('user'),
      );
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/suggestions/{id}/approve',
      tags: ['suggestions'],
      summary: 'Approve and publish',
      description:
        'Optionally with edited `operations` (or a completed fallback draft). Publishes inside the request and answers ' +
        'with the suggestion `published` or `publish_failed` (`publishError` says why). `409 sheet_busy` changes nothing.',
      ...write(perm),
      request: { params: IdParam, ...body(ApproveSuggestionBody) },
      responses: { 200: json('The suggestion after publishing', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      const out = await services().publish.approve(c.req.valid('param').id, b.version, c.get('user'), b.operations);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/suggestions/{id}/reject',
      tags: ['suggestions'],
      summary: 'Reject',
      ...write(perm),
      request: { params: IdParam, ...body(RejectSuggestionBody) },
      responses: { 200: json('The rejected suggestion', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      const out = await services().review.reject(c.req.valid('param').id, b.version, c.get('user'), b.note);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/suggestions/{id}/ask-partner',
      tags: ['suggestions'],
      summary: 'Flag for the partner ("Ask partner")',
      description:
        'A pending suggestion only, with an optional question; flagging again replaces the question. It stays pending.',
      ...write(perm),
      request: { params: IdParam, ...body(AskPartnerBody) },
      responses: { 200: json('The flagged suggestion', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      const out = await services().review.askPartner(c.req.valid('param').id, b.version, c.get('user'), b.question);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/suggestions/{id}/answer-partner',
      tags: ['suggestions'],
      summary: 'Hand back a flagged suggestion',
      description: 'Clears the "Ask partner" flag of a pending suggestion, with an optional reply. It stays pending.',
      ...write(perm),
      request: { params: IdParam, ...body(AnswerPartnerBody) },
      responses: { 200: json('The suggestion, no longer flagged', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      const out = await services().review.answerPartner(c.req.valid('param').id, b.version, c.get('user'), b.note);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/suggestions/{id}/retry',
      tags: ['suggestions'],
      summary: 'Retry publishing',
      description: 'For `publish_failed`, or `publishing` left by a crash once its 2-minute lock has expired.',
      ...write(perm),
      request: { params: IdParam, ...body(RetrySuggestionBody) },
      responses: { 200: json('The suggestion after publishing', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      return c.json(await services().publish.retry(c.req.valid('param').id, b.version, c.get('user')), 200);
    },
  );

  // ---------- emails ----------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/emails',
      tags: ['emails'],
      summary: 'List emails by disposition',
      description:
        'Default `unparsed`, newest first. `dismissed=false` lists only emails still waiting ("Needs attention"), ' +
        '`dismissed=true` only dismissed ones. A filtered page can hold fewer than `limit` emails while `cursor` is set.',
      ...read(perm),
      request: { query: EmailListQuery },
      responses: { 200: json('A page of emails', schemas.emailPage), 400: errorResponses[400], ...readErrors },
    }),
    async (c) => {
      const q = c.req.valid('query');
      const filter = q.dismissed === undefined ? {} : { dismissed: q.dismissed === 'true' };
      return c.json(
        await services().review.listEmails(q.disposition, { cursor: q.cursor, limit: q.limit }, filter),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/emails/{messageId}',
      tags: ['emails'],
      summary: 'An email with its suggestions',
      ...read(perm),
      request: { params: MessageIdParam },
      responses: { 200: json('The email', schemas.emailDetail), 404: notFound, ...readErrors },
    }),
    async (c) => c.json(await services().review.viewEmail(c.req.valid('param').messageId), 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/emails/{messageId}/raw',
      tags: ['emails'],
      summary: 'Raw content of an email',
      description:
        '`html`, `text` or `headers` (JSON text), as a JSON string. Never served as `text/html`: the web app renders ' +
        'HTML in a sandboxed iframe via `srcdoc` (DESIGN §13).',
      ...read(perm),
      request: { params: MessageIdParam, query: RawEmailQuery },
      responses: { 200: json('The content', schemas.rawEmail), 404: notFound, 400: errorResponses[400], ...readErrors },
    }),
    async (c) => {
      const { format } = c.req.valid('query');
      const bytes = await services().review.rawEmail(c.req.valid('param').messageId, format);
      return c.json({ format, content: new TextDecoder().decode(bytes) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/emails/{messageId}/dismiss',
      tags: ['emails'],
      summary: 'Dismiss an unparsed or ignored email',
      description:
        'Resolves it in Gmail per `GMAIL_RESOLVE_ACTION` (`label`: labels it `processed` and marks it read; `trash`: ' +
        'moves it to Trash; `none`: only logs it) and marks it dismissed.',
      ...write(perm),
      request: { params: MessageIdParam, ...body(DismissEmailBody) },
      responses: { 200: json('The dismissed email', SourceEmailSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      return c.json(await services().review.dismiss(c.req.valid('param').messageId, b.version, c.get('user')), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/emails/{messageId}/suggestion',
      tags: ['emails'],
      summary: 'Add an unparsed or ignored email to the budget',
      description:
        'Creates a pending `manual` suggestion with no operations (its `draft` holds the email’s date and, if the ' +
        'email shows exactly one money amount, that amount) and moves the email to `suggested`, so it leaves Needs ' +
        'attention. Fill it in and approve it like any suggestion. Repeating the call for the same email answers ' +
        'with the same suggestion. `409 invalid_state` if the email is dismissed (also when a Dismiss won the race), ' +
        'unreadable, or already has suggestions.',
      ...write(perm),
      request: { params: MessageIdParam, ...body(AddFromEmailBody) },
      responses: { 200: json('The manual suggestion', SuggestionSchema), ...writeErrors },
    }),
    async (c) => {
      const b = c.req.valid('json');
      return c.json(
        await services().review.addFromEmail(c.req.valid('param').messageId, b.version, c.get('user')),
        200,
      );
    },
  );

  // ---------- sync ----------

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/sync',
      tags: ['sync'],
      summary: 'Sync now',
      description:
        'Starts a run in the background → `202 {runId}`. Refused with `429 rate_limited` (`Retry-After`, ' +
        '`details.retryAfterSeconds`) within 5 minutes of the last run or request; `409 invalid_state` before ' +
        '`pnpm sync:init`.',
      ...write(perm),
      responses: {
        202: json('Started', schemas.syncStarted),
        409: conflict,
        429: jsonError('Too soon after the last run (`rate_limited`)'),
        ...readErrors,
      },
    }),
    async (c) => c.json({ runId: await services().review.requestSync() }, 202),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/sync/status',
      tags: ['sync'],
      summary: 'Last run, last success, last error, pending count',
      ...read(perm),
      responses: { 200: json('Sync status', schemas.syncStatus), ...readErrors },
    }),
    async (c) => c.json(await services().review.syncStatus(), 200),
  );

  // ---------- meta and rules ----------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/meta/tabs',
      tags: ['meta'],
      summary: 'Tab schemas with category and method vocabularies',
      ...read(perm),
      responses: { 200: json('Tabs', schemas.tabs), ...readErrors },
    }),
    async (c) => c.json({ tabs: await services().review.tabs() }, 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/rules',
      tags: ['rules'],
      summary: 'The active parsing rules',
      ...read(perm),
      responses: { 200: json('The active version, or `null`', schemas.rules), ...readErrors },
    }),
    async (c) => c.json({ rules: (await services().review.activeRules()) ?? null }, 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/rules/versions',
      tags: ['rules'],
      summary: 'Every rules version, newest first',
      description: 'At most 50. Permission `read`, like the active rules; saving needs `admin`.',
      ...read(perm),
      responses: { 200: json('The versions', schemas.rulesVersions), ...readErrors },
    }),
    async (c) => c.json({ versions: await services().review.rulesVersions() }, 200),
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/rules',
      tags: ['rules'],
      summary: 'Save a new rules version',
      description: 'Permission: `admin`. The new version becomes the only active one.',
      security: SESSION_SECURITY,
      middleware: perm('admin'),
      request: body(PutRulesBody),
      responses: {
        200: json('The new version', schemas.parsingRules),
        400: errorResponses[400],
        409: conflict,
        ...readErrors,
      },
    }),
    async (c) => c.json(await services().review.putRules(c.req.valid('json').text, c.get('user')), 200),
  );
}
