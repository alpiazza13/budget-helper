// The site logo (issue #52): the tab icon and the in-app picture both come from src/assets/logo.png.
// The web app's types are the browser's, so files are read through Vite: `?raw` for index.html, and a glob listing the
// assets that exist, keyed by their path from apps/web (the same form as index.html's `/src/...` addresses).
import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import html from '../../index.html?raw';
import { renderApp } from '../test/render';
import { server } from '../test/server';

const assets = Object.keys(import.meta.glob('/src/assets/*'));

describe('logo', () => {
  it('index.html names the logo as the tab and home-screen icon, and the file exists', () => {
    const hrefs = ['icon', 'apple-touch-icon'].map((rel) => {
      const m = new RegExp(`<link rel="${rel}"[^>]*href="([^"]+)"`).exec(html);
      expect(m, `<link rel="${rel}">`).not.toBeNull();
      return m?.[1] ?? '';
    });
    for (const href of hrefs) {
      expect(href).toBe('/src/assets/logo.png');
      expect(assets).toContain(href);
    }
  });

  it('shows the logo in the header, hidden from screen readers next to the title', async () => {
    renderApp();
    await screen.findByRole('button', { name: 'Sign out' });
    const logo = screen.getByTestId('logo');
    expect(logo).toHaveAttribute('alt', '');
    expect(logo.getAttribute('src')).toMatch(/logo.*\.png/);
    expect(screen.getByRole('heading', { level: 1, name: 'Budget Helper' })).toContainElement(logo);
  });

  it('shows the logo on the sign-in page', async () => {
    server.use(
      http.get('*/api/me', () => HttpResponse.json({ error: { code: 'unauthorized', message: 'x' } }, { status: 401 })),
    );
    renderApp();
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(screen.getByTestId('logo')).toHaveAttribute('alt', '');
  });
});
