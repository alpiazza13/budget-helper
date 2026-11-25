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
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { z } from 'zod';
import { api, isApiError, unwrap } from './client';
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
  return useQuery({
    queryKey: keys.detail(id ?? ''),
    queryFn: async () =>
      unwrap(await api.GET('/api/suggestions/{id}', { params: { path: { id: id ?? '' } } }), SuggestionDetail),
    enabled: id !== undefined,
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
type Snapshot = [QueryKey, unknown][];

/** Remove a suggestion from every cached list; returns what was there, to restore on failure. */
async function removeFromLists(qc: QueryClient, id: string): Promise<Snapshot> {
  await qc.cancelQueries({ queryKey: keys.lists });
  const snapshot: Snapshot = qc.getQueriesData<ListData>({ queryKey: keys.lists });
  qc.setQueriesData<ListData>({ queryKey: keys.lists }, (d) =>
    d === undefined ? d : { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.filter((s) => s.id !== id) })) },
  );
  return snapshot;
}

function restore(qc: QueryClient, snapshot: Snapshot): void {
  for (const [key, data] of snapshot) qc.setQueryData(key, data);
}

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
  id: string;
  version: number;
  /** Edited operations, sent only when the form changed them (edit-then-approve). */
  operations?: Operation[];
}

/** Publishes inside the request: resolves with the suggestion `published` or `publish_failed` (ADR-0020). */
export function useApprove() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, version, operations }: ApproveVars) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/approve', {
          params: { path: { id } },
          body: { version, ...(operations === undefined ? {} : { operations: operations.map(toWire) }) },
        }),
        Suggestion,
      ),
    onMutate: async ({ id }) => ({ snapshot: await removeFromLists(qc, id) }),
    onError: (_e, _v, ctx) => {
      if (ctx) restore(qc, ctx.snapshot);
    },
    onSuccess: (s) => {
      storeSuggestion(qc, s);
    },
    onSettled: (_d, _e, { id }) => {
      refreshAfterWrite(qc, id);
    },
  });
}

export function useReject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, version, note }: { id: string; version: number; note?: string }) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/reject', {
          params: { path: { id } },
          body: { version, ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }) },
        }),
        Suggestion,
      ),
    onMutate: async ({ id }) => ({ snapshot: await removeFromLists(qc, id) }),
    onError: (_e, _v, ctx) => {
      if (ctx) restore(qc, ctx.snapshot);
    },
    onSuccess: (s) => {
      storeSuggestion(qc, s);
    },
    onSettled: (_d, _e, { id }) => {
      refreshAfterWrite(qc, id);
    },
  });
}

/** Save edited operations without approving (PATCH). */
export function useEdit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, version, operations }: { id: string; version: number; operations: Operation[] }) =>
      unwrap(
        await api.PATCH('/api/suggestions/{id}', {
          params: { path: { id } },
          body: { version, operations: operations.map(toWire) },
        }),
        Suggestion,
      ),
    onMutate: async ({ id, operations }) => {
      await qc.cancelQueries({ queryKey: keys.detail(id) });
      const before = qc.getQueryData<SuggestionDetail>(keys.detail(id));
      if (before) qc.setQueryData(keys.detail(id), { ...before, suggestion: { ...before.suggestion, operations } });
      return { before };
    },
    onError: (_e, { id }, ctx) => {
      if (ctx?.before) qc.setQueryData(keys.detail(id), ctx.before);
    },
    onSuccess: (s) => {
      storeSuggestion(qc, s);
    },
    onSettled: (_d, _e, { id }) => {
      refreshAfterWrite(qc, id);
    },
  });
}

/** Retry a `publish_failed` suggestion, or a `publishing` one left by a crash once its 2-minute lock expired. */
export function useRetry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, version }: { id: string; version: number }) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/retry', { params: { path: { id } }, body: { version } }),
        Suggestion,
      ),
    onSuccess: (s) => {
      storeSuggestion(qc, s);
    },
    onSettled: (_d, _e, { id }) => {
      refreshAfterWrite(qc, id);
    },
  });
}

/** Point an adjust at a sheet row; the server reads the row and stores the snapshot (owner decision D2, 6b). */
export function usePickRow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string; version: number; opIndex: number; rowNumber: number }) =>
      unwrap(
        await api.POST('/api/suggestions/{id}/pick-row', {
          params: { path: { id: v.id } },
          body: { version: v.version, opIndex: v.opIndex, rowNumber: v.rowNumber },
        }),
        Suggestion,
      ),
    onSuccess: (s) => {
      storeSuggestion(qc, s);
    },
    onSettled: (_d, _e, { id }) => {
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
      qc.clear();
      qc.setQueryData(keys.me, null);
    },
  });
}
