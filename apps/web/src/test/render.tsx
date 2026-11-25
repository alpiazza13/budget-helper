// Render the whole app at a path, with a fresh query cache and the toast area, as main.tsx does.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { createQueryClient } from '../api/queries';
import { App } from '../App';
import { Toaster } from '../components/ui/sonner';

export function renderApp(path = '/'): RenderResult & { user: UserEvent; client: QueryClient } {
  const client = createQueryClient();
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
  return { ...view, user, client };
}
