/**
 * TanStack Query hooks over the API. Approve and reject remove the suggestion from every cached list at once
 * (optimistic) and put it back if the API refuses; an edit shows the new operations at once and is rolled back the
 * same way. After any refusal (`version_conflict`, `sheet_busy`, …) the suggestion is re-read, so the screen
 * always ends up showing what the server has.
 */
import {
  CandidatesResponse,
  Permission,
  Suggestion,
  SuggestionDetail,
  SuggestionPage,
  SyncStarted,
  SyncStatus,
  TabsMeta,
  UserEmail,
  type Operation,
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
import { announcePublishResult } from '../lib/publish-result';
import { api, isApiError, unwrap } from './client';
import { describeError } from './messages';
import { toWire } from './wire';

export const Me = z.strictObject({ email: UserEmail, permissions: z.array(Permission) });
export type Me = z.infer<typeof Me>;

export const keys = {
  me: ['me'] as const,
  lists: ['suggestions'] as const,
  list: (status: SuggestionStatus) => ['suggestions', status] as const,
  detail: (id: string) => ['suggestion', id] as const,
  candidates: (id: string) => ['candidates', id] as const,
  tabs: ['meta', 'tabs'] as const,
  syncStatus: ['sync', 'status'] as const,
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
      announcePublishResult(s);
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
      announcePublishResult(s);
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

export function useSyncNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => unwrap(await api.POST('/api/sync'), SyncStarted),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.syncStatus });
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
