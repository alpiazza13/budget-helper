// Render the whole app at a path, with a fresh query cache and the toast area, as main.tsx does.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { createQueryClient } from '../api/queries';
import { App } from '../App';
import { Toaster } from '../components/ui/sonner';

type MemoryRouter = ReturnType<typeof createMemoryRouter>;

/** The same router setup as main.tsx (a data router, so `useBlocker` works), in memory. */
export function renderApp(path = '/'): RenderResult & { user: UserEvent; client: QueryClient; router: MemoryRouter } {
  const client = createQueryClient();
  const user = userEvent.setup();
  const router = createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: [path] });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
      <Toaster />
    </QueryClientProvider>,
  );
  return { ...view, user, client, router };
}
