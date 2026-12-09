// The private site name (issue #46): from `GET /api/me` only, in the header and the browser tab, back to the public
// name on sign-out.
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../../test/render';
import { ME, server } from '../../test/server';

const PRIVATE = 'Private Site Name';
const unauthorized = () => HttpResponse.json({ error: { code: 'unauthorized', message: 'x' } }, { status: 401 });

const header = () => within(screen.getByRole('banner'));

describe('site name', () => {
  beforeEach(() => {
    document.title = 'Budget Helper';
  });

  it('is the public name on the sign-in page', async () => {
    server.use(http.get('*/api/me', unauthorized));
    renderApp();
    expect(await screen.findByText('Budget Helper')).toBeInTheDocument();
    expect(document.title).toBe('Budget Helper');
    expect(document.body.textContent).not.toContain(PRIVATE);
  });

  it('is the public name for a signed-in user the API sends no appName for', async () => {
    renderApp();
    expect(await screen.findByRole('banner')).toBeInTheDocument();
    expect(header().getByRole('heading', { name: 'Budget Helper' })).toBeInTheDocument();
    expect(document.title).toBe('Budget Helper');
  });

  it('is the private name for a user given one, and the public name again after Sign out', async () => {
    server.use(
      http.get('*/api/me', () =>
        HttpResponse.json({ ...ME, permissions: ['read', 'write', 'site_name'], appName: PRIVATE }),
      ),
      http.post('*/api/auth/logout', () => {
        server.use(http.get('*/api/me', unauthorized));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = renderApp();
    expect(await screen.findByRole('heading', { name: PRIVATE })).toBeInTheDocument();
    expect(document.title).toBe(PRIVATE);

    await user.click(header().getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('link', { name: 'Sign in with Google' })).toBeInTheDocument();
    expect(document.title).toBe('Budget Helper');
    expect(document.body.textContent).not.toContain(PRIVATE);
  });
});
