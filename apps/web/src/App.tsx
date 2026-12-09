import { PUBLIC_APP_NAME } from '@budget-helper/contracts';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { toast } from 'sonner';
import { describeError } from './api/messages';
import { useMe, useSignOut, type Me } from './api/queries';
import { Logo } from './components/logo';
import { Button } from './components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './components/ui/dialog';
import { LoginPage } from './features/auth/LoginPage';
import { MeContext } from './features/auth/me-context';
import { Badge } from './components/ui/badge';
import { AttentionPage, useAttentionCount } from './features/attention/AttentionPage';
import { HistoryPage } from './features/history/HistoryPage';
import { InboxPage } from './features/inbox/InboxPage';
import { RulesPage } from './features/rules/RulesPage';
import { cn } from './lib/utils';
import { UnsavedEditsContext, useHasUnsavedEdits } from './features/suggestion-editor/unsaved-edits';
import { SyncChip } from './features/sync/SyncChip';

/** Signed-in check first: no session → the sign-in page; otherwise the app (ARCHITECTURE §7). */
export function App() {
  const me = useMe();
  // The private site name only for a signed-in user with `site_name`; the public one otherwise, and after sign-out.
  const siteName = me.data?.appName ?? PUBLIC_APP_NAME;
  useEffect(() => {
    document.title = siteName;
  }, [siteName]);
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);
  const unsaved = useMemo(() => ({ hasUnsavedEdits, setHasUnsavedEdits }), [hasUnsavedEdits]);
  if (me.isPending) return <p className="text-muted-foreground p-6 text-sm">Loading…</p>;
  if (me.isError) {
    return (
      <div className="flex flex-col items-start gap-3 p-6 text-sm">
        <p>{describeError(me.error)}</p>
        <Button variant="outline" size="sm" onClick={() => void me.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (me.data === null) return <LoginPage />;
  return (
    <MeContext.Provider value={me.data}>
      <UnsavedEditsContext.Provider value={unsaved}>
        <Shell me={me.data}>
          <Routes>
            <Route path="/" element={<InboxPage />} />
            <Route path="/suggestions/:id" element={<InboxPage />} />
            <Route path="/attention" element={<AttentionPage />} />
            <Route path="/attention/emails/:messageId" element={<AttentionPage />} />
            <Route path="/attention/suggestions/:suggestionId" element={<AttentionPage />} />
            <Route path="/history" element={<HistoryPage />} />
            <Route path="/history/emails/:messageId" element={<HistoryPage />} />
            <Route path="/history/:id" element={<HistoryPage />} />
            <Route path="/rules" element={<RulesPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Shell>
      </UnsavedEditsContext.Provider>
    </MeContext.Provider>
  );
}

const NAV = [
  { to: '/', label: 'Inbox', match: (p: string) => p === '/' || p.startsWith('/suggestions/') },
  { to: '/attention', label: 'Needs attention', match: (p: string) => p.startsWith('/attention') },
  { to: '/history', label: 'History', match: (p: string) => p.startsWith('/history') },
  { to: '/rules', label: 'Rules', match: (p: string) => p.startsWith('/rules') },
] as const;

function Nav() {
  const { pathname } = useLocation();
  const attention = useAttentionCount();
  return (
    <nav aria-label="Screens" className="flex items-center gap-1">
      {NAV.map((n) => (
        <Link
          key={n.to}
          to={n.to}
          aria-current={n.match(pathname) ? 'page' : undefined}
          className={cn(
            'rounded-md px-2 py-1 text-sm',
            n.match(pathname) ? 'bg-accent font-medium' : 'text-muted-foreground hover:bg-accent',
          )}
        >
          {n.label}
          {n.to === '/attention' && attention !== undefined ? (
            <Badge variant="warning" className="ml-1" aria-label={`${attention} waiting`}>
              {attention}
            </Badge>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}

function Shell({ me, children }: { me: Me; children: ReactNode }) {
  const location = useLocation();
  const signOut = useSignOut();
  const hasUnsavedEdits = useHasUnsavedEdits();
  const [confirming, setConfirming] = useState(false);
  const doSignOut = () => {
    setConfirming(false);
    signOut.mutate(undefined, { onError: (e) => toast.error(describeError(e)) });
  };
  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-3 border-b px-4 py-2">
        <h1 className="flex items-center gap-2 font-semibold">
          <Logo className="size-6 rounded" />
          {me.appName ?? PUBLIC_APP_NAME}
        </h1>
        <Nav />
        <div className="ml-auto flex items-center gap-3">
          <SyncChip />
          <span className="text-muted-foreground hidden text-sm lg:inline">{me.email}</span>
          <Button
            variant="ghost"
            size="sm"
            disabled={signOut.isPending}
            onClick={() => {
              // Signing out doesn't navigate, so the editor's guard can't catch it: ask here (owner request).
              if (hasUnsavedEdits) setConfirming(true);
              else doSignOut();
            }}
          >
            Sign out
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1">{children}</div>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Sign out and discard your changes?</DialogTitle>
            <DialogDescription>
              {location.pathname.startsWith('/rules')
                ? 'The rules have edits that aren’t saved.'
                : 'The open suggestion has edits that aren’t saved. Save changes keeps them without publishing.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setConfirming(false);
              }}
            >
              Keep editing
            </Button>
            <Button variant="destructive" onClick={doSignOut}>
              Sign out
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
