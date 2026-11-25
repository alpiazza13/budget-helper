import type { ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { toast } from 'sonner';
import { describeError } from './api/messages';
import { useMe, useSignOut, type Me } from './api/queries';
import { Button } from './components/ui/button';
import { LoginPage } from './features/auth/LoginPage';
import { MeContext } from './features/auth/me-context';
import { InboxPage } from './features/inbox/InboxPage';
import { SyncChip } from './features/sync/SyncChip';

/** Signed-in check first: no session → the sign-in page; otherwise the app (ARCHITECTURE §7). */
export function App() {
  const me = useMe();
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
      <Shell me={me.data}>
        <Routes>
          <Route path="/" element={<InboxPage />} />
          <Route path="/suggestions/:id" element={<InboxPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </MeContext.Provider>
  );
}

function Shell({ me, children }: { me: Me; children: ReactNode }) {
  const signOut = useSignOut();
  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-3 border-b px-4 py-2">
        <h1 className="font-semibold">Budget Helper</h1>
        <div className="ml-auto flex items-center gap-3">
          <SyncChip />
          <span className="text-muted-foreground hidden text-sm lg:inline">{me.email}</span>
          <Button
            variant="ghost"
            size="sm"
            disabled={signOut.isPending}
            onClick={() => {
              signOut.mutate(undefined, { onError: (e) => toast.error(describeError(e)) });
            }}
          >
            Sign out
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
