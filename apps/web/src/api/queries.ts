/**
 * TanStack Query hooks over the API. Approve and reject remove the suggestion from every cached list at once
 * (optimistic) and put it back if the API refuses; an edit shows the new operations at once and is rolled back the
 * same way. After any refusal (`version_conflict`, `sheet_busy`, …) the suggestion is re-read, so the screen
 * always ends up showing what the server has.
 */
import {
  CandidatesResponse,
  DEFAULT_PARTNER_REVIEW_LABEL,
  EmailDetail,
  EmailPage,
  ParsingRules,
  MAX_APP_NAME,
  Permission,
  RawEmail,
  RulesResponse,
  RulesVersions,
  SourceEmail,
  Suggestion,
  SuggestionDetail,
  SuggestionPage,
  SyncStarted,
  SyncStatus,
  TabsMeta,
  UserEmail,
  parseMfaOwesHeaders,
  type EmailDisposition,
  type MfaPeople,
  type Operation,
  type RawFormat,
  type SuggestionStatus,
} from '@budget-helper/contracts';
import {
  QueryCache,
  MutationCache,
  QueryClient,
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { toast } from 'sonner';
import { z } from 'zod';
import { tabLabels, type TabLabels } from '../format';
import { announcePublishResult } from '../lib/publish-result';
import { api, isApiError, unwrap } from './client';
import { describeAddError, describeEmailError, describeError } from './messages';
import { toWire } from './wire';

/** `appName`: the private site name, only for a user with `site_name` (issue #46); never a constant in the bundle. */
export const Me = z.strictObject({
  email: UserEmail,
  permissions: z.array(Permission),
  appName: z.string().min(1).max(MAX_APP_NAME).optional(),
});
export type Me = z.infer<typeof Me>;

export const keys = {
  me: ['me'] as const,
  lists: ['suggestions'] as const,
  list: (status: SuggestionStatus) => ['suggestions', status] as const,
  /** Under `lists`, so approve/reject remove a card from it too and every write re-reads it. */
  askPartnerList: ['suggestions', 'pending', 'askPartner'] as const,
  detail: (id: string) => ['suggestion', id] as const,
  candidates: (id: string) => ['candidates', id] as const,
  tabs: ['meta', 'tabs'] as const,
  syncStatus: ['sync', 'status'] as const,
  emailLists: ['emails'] as const,
  emailList: (disposition: EmailDisposition, dismissed: boolean) => ['emails', disposition, dismissed] as const,
  email: (messageId: string) => ['email', messageId] as const,
  rawEmail: (messageId: string, format: RawFormat) => ['email-raw', messageId, format] as const,
  rules: ['rules'] as const,
  rulesVersions: ['rules', 'versions'] as const,
};

const PAGE_SIZE = 50;

/**
 * The app's QueryClient. Any 401 (session expired, user removed) marks the user signed out, which shows the
 * sign-in page; it never redirects by itself, so it can't loop.
 */
export function createQueryClient(): QueryClient {
  const onError = (e: unknown) => {
    if (isApiError(e) && e.status === 401) client.setQueryData(keys.me, null);
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: { retry: (count, e) => !isApiError(e) && count < 2, staleTime: 15_000 },
      mutations: { retry: false },
    },
  });
  return client;
}

// ---------- Queries ----------

/** The signed-in user, or `null` when there's no valid session. */
export function useMe() {
  return useQuery({
    queryKey: keys.me,
    queryFn: async (): Promise<Me | null> => {
      try {
        return unwrap(await api.GET('/api/me'), Me);
      } catch (e) {
        if (isApiError(e) && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 5 * 60_000,
  });
}

export function useSuggestionList(status: SuggestionStatus, opts: { refetchInterval?: number } = {}) {
  return useInfiniteQuery({
    queryKey: keys.list(status),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/api/suggestions', {
          params: { query: { status, limit: PAGE_SIZE, ...(pageParam === undefined ? {} : { cursor: pageParam }) } },
        }),
        SuggestionPage,
      ),
    getNextPageParam: (last) => last.cursor,
    ...(opts.refetchInterval === undefined ? {} : { refetchInterval: opts.refetchInterval }),
  });
}

/** Pending suggestions flagged "Ask partner" (item 4 before Stage 8), newest first. */
export function useAskPartnerList(opts: { refetchInterval?: number } = {}) {
  return useInfiniteQuery({
    queryKey: keys.askPartnerList,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/api/suggestions', {
          params: {
            query: {
              status: 'pending',
              askPartner: 'true',
              limit: PAGE_SIZE,
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
            },
          },
        }),
        SuggestionPage,
      ),
    getNextPageParam: (last) => last.cursor,
    ...(opts.refetchInterval === undefined ? {} : { refetchInterval: opts.refetchInterval }),
  });
}

export function useSuggestion(id: string | undefined) {
  // While a write to this suggestion runs, don't refetch it (e.g. on window focus): a newer version arriving
  // mid-approve would remount the editor under the user (the write's own result updates the cache).
  const writing = useWriting(id ?? '');
  return useQuery({
    queryKey: keys.detail(id ?? ''),
    queryFn: async () =>
      unwrap(await api.GET('/api/suggestions/{id}', { params: { path: { id: id ?? '' } } }), SuggestionDetail),
    enabled: id !== undefined,
    refetchOnWindowFocus: !writing,
    refetchOnReconnect: !writing,
  });
}

/** Ranked reimbursement rows, computed live from the sheet (DESIGN §8). Only for suggestions with an adjust. */
export function useCandidates(id: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.candidates(id),
    queryFn: async () =>
      unwrap(await api.GET('/api/suggestions/{id}/candidates', { params: { path: { id } } }), CandidatesResponse),
    enabled,
    staleTime: 60_000,
  });
}

/** Tab headers plus the category and method lists the form picks from. */
export function useTabsMeta() {
  return useQuery({
    queryKey: keys.tabs,
    queryFn: async () => unwrap(await api.GET('/api/meta/tabs'), TabsMeta),
    staleTime: 10 * 60_000,
  });
}

export function useSyncStatus(refetchInterval: number) {
  return useQuery({
    queryKey: keys.syncStatus,
    queryFn: async () => unwrap(await api.GET('/api/sync/status'), SyncStatus),
    refetchInterval,
  });
}

/** The sync status, shared with the sync chip's query, for values that rarely change (config). */
function useSyncStatusConfig() {
  return useQuery({
    queryKey: keys.syncStatus,
    queryFn: async () => unwrap(await api.GET('/api/sync/status'), SyncStatus),
    staleTime: 60_000,
  }).data;
}

/** `GMAIL_RESOLVE_ACTION` (from the sync status), for dialog copy. */
export function useResolveAction() {
  return useSyncStatusConfig()?.resolveAction;
}

/** `GMAIL_ACCOUNT` (from the sync status), for "Open in Gmail" links; `undefined` while loading. */
export function useGmailAccount() {
  return useSyncStatusConfig()?.gmailAccount;
}

/** The last sync run's AI problem, if not cleared since (item 7 before Stage 8); kept fresh by the Sync chip's poll. */
export function useLastAiIssue() {
  return useSyncStatusConfig()?.lastAiIssue;
}

/** `PARTNER_REVIEW_LABEL` (from the sync status): the "Ask partner" flag's label; the default while loading. */
export function usePartnerReviewLabel(): string {
  return useSyncStatusConfig()?.partnerReviewLabel ?? DEFAULT_PARTNER_REVIEW_LABEL;
}

/** The tabs' names, with `partner_spending` from `PARTNER_TAB_LABEL` (the sync status); the defaults while loading. */
export function useTabLabels(): TabLabels {
  return tabLabels(useSyncStatusConfig()?.partnerTabLabel);
}

/**
 * The MFA money tab's people and owes columns (`MFA_MONEY_OWES_HEADERS` from the sync status, issue #40): the owes
 * fields' labels, the Who Paid picker and "Split price". `undefined` while loading. They name people: never put into
 * the bundle or logged.
 */
export function useMfaPeople(): MfaPeople | undefined {
  const headers = useSyncStatusConfig()?.mfaOwesHeaders;
  if (headers === undefined) return undefined;
  const parsed = parseMfaOwesHeaders(headers);
  return parsed.ok ? parsed.value : undefined;
}

/** `useTabLabels` for code outside components (a mutation's toast): whatever sync status is cached. */
function cachedTabLabels(qc: QueryClient): TabLabels {
  return tabLabels(qc.getQueryData<SyncStatus>(keys.syncStatus)?.partnerTabLabel);
}

/**
 * Emails of one disposition, newest first: still waiting (`dismissed: false`, Needs attention) or dismissed. A
 * filtered page can be short while more follow, so "Load more" stays while there is a cursor.
 */
export function useEmailList(
  disposition: EmailDisposition,
  dismissed: boolean,
  opts: { refetchInterval?: number } = {},
) {
  return useInfiniteQuery({
    queryKey: keys.emailList(disposition, dismissed),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/api/emails', {
          params: {
            query: {
              disposition,
              dismissed: dismissed ? 'true' : 'false',
              limit: PAGE_SIZE,
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
            },
          },
        }),
        EmailPage,
      ),
    getNextPageParam: (last) => last.cursor,
    ...(opts.refetchInterval === undefined ? {} : { refetchInterval: opts.refetchInterval }),
  });
}

/** One stored email (metadata, no body) with the suggestions made from it. */
export function useEmail(messageId: string | undefined) {
  return useQuery({
    queryKey: keys.email(messageId ?? ''),
    queryFn: async () =>
      unwrap(
        await api.GET('/api/emails/{messageId}', { params: { path: { messageId: messageId ?? '' } } }),
        EmailDetail,
      ),
    enabled: messageId !== undefined,
  });
}

/** One stored part of an email (`html`, `text` or `headers` JSON), or `null` when the email has no such part. */
export function useRawEmail(messageId: string, format: RawFormat, enabled: boolean) {
  return useQuery({
    queryKey: keys.rawEmail(messageId, format),
    queryFn: async (): Promise<string | null> => {
      try {
        return unwrap(
          await api.GET('/api/emails/{messageId}/raw', { params: { path: { messageId }, query: { format } } }),
          RawEmail,
        ).content;
      } catch (e) {
        if (isApiError(e, 'not_found')) return null;
        throw e;
      }
    },
    enabled,
    // A stored email never changes.
    staleTime: Infinity,
  });
}

export function useRules() {
  return useQuery({
    queryKey: keys.rules,
    queryFn: async () => unwrap(await api.GET('/api/rules'), RulesResponse).rules,
  });
}

export function useRulesVersions() {
  return useQuery({
    queryKey: keys.rulesVersions,
    queryFn: async () => unwrap(await api.GET('/api/rules/versions'), RulesVersions).versions,
  });
}

// ---------- Cache helpers ----------

type ListData = InfiniteData<SuggestionPage, string | undefined>;
/** Where a suggestion was removed from, to put just it back (other cards may have changed meanwhile). */
type Removed = { key: QueryKey; page: number; index: number; item: Suggestion }[];

/** Remove a suggestion from every cached list; returns where it was. */
async function removeFromLists(qc: QueryClient, id: string): Promise<Removed> {
  await qc.cancelQueries({ queryKey: keys.lists });
  const removed: Removed = [];
  for (const [key, data] of qc.getQueriesData<ListData>({ queryKey: keys.lists })) {
    data?.pages.forEach((p, page) => {
      const index = p.items.findIndex((s) => s.id === id);
      const item = p.items[index];
      if (item) removed.push({ key, page, index, item });
    });
  }
  qc.setQueriesData<ListData>({ queryKey: keys.lists }, (d) =>
    d === undefined ? d : { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.filter((s) => s.id !== id) })) },
  );
  return removed;
}

/** Put a removed suggestion back where it was, unless a refetch already brought it back. */
function restore(qc: QueryClient, removed: Removed): void {
  for (const { key, page, index, item } of removed) {
    qc.setQueryData<ListData>(key, (d) => {
      if (d === undefined || d.pages.some((p) => p.items.some((s) => s.id === item.id))) return d;
      return {
        ...d,
        pages: d.pages.map((p, i) =>
          i === page ? { ...p, items: [...p.items.slice(0, index), item, ...p.items.slice(index)] } : p,
        ),
      };
    });
  }
}

/** Every write to one suggestion shares this key, so the UI can tell when any of them is running. */
const writeKey = (id: string) => ['write', id] as const;

/** True while any write (approve, edit, reject, retry, pick-row) to this suggestion is in flight. */
export function useWriting(id: string): boolean {
  return useIsMutating({ mutationKey: writeKey(id) }) > 0;
}

/**
 * Toasts are raised here, in the mutation's own callbacks, not in `mutate(…, callbacks)`: those are skipped if the
 * component unmounts first, and the result of a publish must always be shown.
 */
const toastError = (e: unknown) => {
  toast.error(describeError(e));
};

/** Put a suggestion the API returned into the cached detail, so the pane shows it without another request. */
function storeSuggestion(qc: QueryClient, s: Suggestion): void {
  qc.setQueryData<SuggestionDetail>(keys.detail(s.id), (d) => (d === undefined ? d : { ...d, suggestion: s }));
}

/** After any write: lists, the detail (history, status) and the sync chip's pending count may all have changed. */
function refreshAfterWrite(qc: QueryClient, id: string): void {
  void qc.invalidateQueries({ queryKey: keys.lists });
  void qc.invalidateQueries({ queryKey: keys.detail(id) });
  void qc.invalidateQueries({ queryKey: keys.syncStatus });
}

// ---------- Mutations ----------

export interface ApproveVars {
  version: number;
  /** Edited operations, sent only when the form changed them (edit-then-approve). */
  operations?: Operation[];
}

/**
 * Publishes inside the request: resolves with the suggestion `published` or `publish_failed` (ADR-0020); a toast
 * says which. Removes the card from the lists at once and puts it back if the API refuses.
 */
export function useApprove(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: writeKey(id),
    mutationFn: async ({ version, operations }: ApproveVars) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/approve', {
          params: { path: { id } },
          body: { version, ...(operations === undefined ? {} : { operations: operations.map(toWire) }) },
        }),
        Suggestion,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
      return { removed: await removeFromLists(qc, id) };
    },
    onError: (e, _v, ctx) => {
      if (ctx) restore(qc, ctx.removed);
      toastError(e);
    },
    onSuccess: (s) => {
      storeSuggestion(qc, s);
      announcePublishResult(s, cachedTabLabels(qc));
    },
    onSettled: () => {
      refreshAfterWrite(qc, id);
    },
  });
}

export function useReject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: writeKey(id),
    mutationFn: async ({ version, note }: { version: number; note?: string }) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/reject', {
          params: { path: { id } },
          body: { version, ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }) },
        }),
        Suggestion,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
      return { removed: await removeFromLists(qc, id) };
    },
    onError: (e, _v, ctx) => {
      if (ctx) restore(qc, ctx.removed);
      toastError(e);
    },
    onSuccess: (s) => {
      storeSuggestion(qc, s);
      toast.success('Rejected.');
    },
    onSettled: () => {
      refreshAfterWrite(qc, id);
    },
  });
}

/** Save edited operations without approving (PATCH). */
export function useEdit(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: writeKey(id),
    mutationFn: async ({ version, operations }: { version: number; operations: Operation[] }) =>
      unwrap(
        await api.PATCH('/api/suggestions/{id}', {
          params: { path: { id } },
          body: { version, operations: operations.map(toWire) },
        }),
        Suggestion,
      ),
    onMutate: async ({ operations }) => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
      const before = qc.getQueryData<SuggestionDetail>(keys.detail(id));
      if (before) qc.setQueryData(keys.detail(id), { ...before, suggestion: { ...before.suggestion, operations } });
      return { before };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.before) qc.setQueryData(keys.detail(id), ctx.before);
      // Say plainly the edits weren't kept: the user may already be on another suggestion.
      toast.error(`Your edits weren't saved. ${describeError(e)}`);
    },
    onSuccess: (s) => {
      storeSuggestion(qc, s);
      toast.success('Saved.');
    },
    onSettled: () => {
      refreshAfterWrite(qc, id);
    },
  });
}

/** Retry a `publish_failed` suggestion, or a `publishing` one left by a crash once its 2-minute lock expired. */
export function useRetry(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: writeKey(id),
    mutationFn: async ({ version }: { version: number }) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/retry', { params: { path: { id } }, body: { version } }),
        Suggestion,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
    },
    onError: toastError,
    onSuccess: (s) => {
      storeSuggestion(qc, s);
      announcePublishResult(s, cachedTabLabels(qc));
    },
    onSettled: () => {
      refreshAfterWrite(qc, id);
    },
  });
}

/** Point an adjust at a sheet row; the server reads the row and stores the snapshot (owner decision D2, 6b). */
export function usePickRow(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: writeKey(id),
    mutationFn: async (v: { version: number; opIndex: number; rowNumber: number }) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/pick-row', {
          params: { path: { id } },
          body: { version: v.version, opIndex: v.opIndex, rowNumber: v.rowNumber },
        }),
        Suggestion,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
    },
    onError: toastError,
    onSuccess: (s, v) => {
      storeSuggestion(qc, s);
      toast.success(`Row ${v.rowNumber} picked.`);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.detail(id) });
    },
  });
}

/** Flag a pending suggestion "Ask partner", with an optional question (item 4 before Stage 8). */
export function useAskPartner(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: writeKey(id),
    mutationFn: async ({ version, question }: { version: number; question?: string }) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/ask-partner', {
          params: { path: { id } },
          body: { version, ...(question === undefined || question.trim() === '' ? {} : { question: question.trim() }) },
        }),
        Suggestion,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
    },
    onError: toastError,
    onSuccess: (s) => {
      storeSuggestion(qc, s);
      toast.success('Flagged.');
    },
    onSettled: () => {
      refreshAfterWrite(qc, id);
    },
  });
}

export interface AnswerPartnerVars {
  version: number;
  /** Edited operations to save first (PATCH), when the form has unsaved changes. */
  operations?: Operation[];
  note?: string;
}

/**
 * Hand a flagged suggestion back: saves the form's edits first when there are any (PATCH, then the hand-back with the
 * saved version), so "Done" never loses what the partner filled in. One write as far as the UI is concerned.
 */
export function useAnswerPartner(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: writeKey(id),
    mutationFn: async ({ version, operations, note }: AnswerPartnerVars) => {
      let at = version;
      if (operations !== undefined) {
        const saved = unwrap(
          await api.PATCH('/api/suggestions/{id}', {
            params: { path: { id } },
            body: { version, operations: operations.map(toWire) },
          }),
          Suggestion,
        );
        // Not stored in the cache yet: that would remount the editor mid-write. onSettled re-reads it either way.
        at = saved.version;
      }
      return unwrap(
        await api.POST('/api/suggestions/{id}/answer-partner', {
          params: { path: { id } },
          body: { version: at, ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }) },
        }),
        Suggestion,
      );
    },
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
    },
    onError: toastError,
    onSuccess: (s) => {
      storeSuggestion(qc, s);
      toast.success('Review submitted.');
    },
    onSettled: () => {
      refreshAfterWrite(qc, id);
    },
  });
}

export function useSyncNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => unwrap(await api.POST('/api/sync'), SyncStarted),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.syncStatus });
    },
  });
}

type EmailListData = InfiniteData<EmailPage, string | undefined>;

/**
 * Dismiss an unparsed or ignored email: the API resolves it in Gmail per `GMAIL_RESOLVE_ACTION` (label, trash, or
 * under `none` only a log line) and marks it dismissed. It leaves the waiting lists at once and comes back if the API refuses; any refusal re-reads.
 */
export function useDismiss(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['dismiss', messageId],
    mutationFn: async ({ version }: { version: number }) =>
      unwrap(
        await api.POST('/api/emails/{messageId}/dismiss', { params: { path: { messageId } }, body: { version } }),
        SourceEmail,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.emailLists });
      const before = qc.getQueriesData<EmailListData>({ queryKey: keys.emailLists });
      qc.setQueriesData<EmailListData>({ queryKey: keys.emailLists }, (d) =>
        d === undefined
          ? d
          : { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.filter((e) => e.messageId !== messageId) })) },
      );
      return { before };
    },
    onError: (e, _v, ctx) => {
      for (const [key, data] of ctx?.before ?? []) qc.setQueryData(key, data);
      toast.error(describeEmailError(e));
    },
    onSuccess: () => {
      toast.success('Dismissed.');
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.emailLists });
      void qc.invalidateQueries({ queryKey: keys.email(messageId) });
    },
  });
}

/**
 * "Add to budget" (item 5 before Stage 8): make a pending `manual` suggestion from a waiting email. The email moves to
 * `suggested`, so every email list and the inbox are re-read; the caller opens the suggestion. A refusal re-reads the
 * email (it may have been dismissed or changed) and says why.
 */
export function useAddFromEmail(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['add-from-email', messageId],
    mutationFn: async ({ version }: { version: number }) =>
      unwrap(
        await api.POST('/api/emails/{messageId}/suggestion', { params: { path: { messageId } }, body: { version } }),
        Suggestion,
      ),
    onSuccess: () => {
      toast.success('Added: fill in the row and approve it.');
    },
    onError: (e) => {
      toast.error(describeAddError(e));
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.emailLists });
      void qc.invalidateQueries({ queryKey: keys.email(messageId) });
      void qc.invalidateQueries({ queryKey: keys.lists });
      void qc.invalidateQueries({ queryKey: keys.syncStatus });
    },
  });
}

/** Someone saved a newer rules version since the editor was opened (checked just before saving). */
export class RulesChangedError extends Error {
  constructor(readonly active: ParsingRules) {
    super('rules changed');
    this.name = 'RulesChangedError';
  }
}

/**
 * Save a new rules version (admin). `PUT /rules` has no "based on" version, so the active version is re-read first
 * and the save stops with `RulesChangedError` if it moved, unless `force`.
 */
export function useSaveRules() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ text, baseVersion, force }: { text: string; baseVersion: number; force?: boolean }) => {
      if (force !== true) {
        const active = unwrap(await api.GET('/api/rules'), RulesResponse).rules;
        if (active !== null && active.version !== baseVersion) throw new RulesChangedError(active);
      }
      return unwrap(await api.PUT('/api/rules', { body: { text } }), ParsingRules);
    },
    onError: (e) => {
      if (!(e instanceof RulesChangedError)) toast.error(describeError(e));
    },
    onSuccess: (r) => {
      qc.setQueryData(keys.rules, r);
      toast.success(`Saved as version ${r.version}.`);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.rules });
    },
  });
}

export function useSignOut() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { response } = await api.POST('/api/auth/logout');
      if (!response.ok) throw new Error(`logout ${response.status}`);
    },
    onSuccess: () => {
      // Signed out first (the watched `me` entry → the sign-in page), then drop every other cached response.
      // `qc.clear()` would also drop the entry the page watches, so it never re-rendered: the inbox stayed up.
      qc.setQueryData(keys.me, null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== keys.me[0] });
    },
  });
}
