// The email viewer in the open suggestion's pane: sandboxed HTML, text and headers, each fetched when opened.
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { server } from '../../test/server';

const notFound = () => HttpResponse.json({ error: { code: 'not_found', message: 'x' } }, { status: 404 });

function serveEmail(parts: { html?: string; text?: string; headers?: string }) {
  const requested: string[] = [];
  const s = suggestion();
  server.use(
    http.get('*/api/suggestions', () => HttpResponse.json({ items: [s] })),
    http.get('*/api/suggestions/:id', () => HttpResponse.json(detail(s))),
    http.get('*/api/emails/:messageId/raw', ({ request }) => {
      const format = new URL(request.url).searchParams.get('format') as 'html' | 'text' | 'headers';
      requested.push(format);
      const content = parts[format];
      return content === undefined ? notFound() : HttpResponse.json({ format, content });
    }),
  );
  return requested;
}

describe('email viewer', () => {
  it('renders the HTML in a fully sandboxed frame with the CSP and inert links; text and headers on demand', async () => {
    const requested = serveEmail({
      html: '<p>Purchase of <b>$42.17</b></p><a href="https://bank.example/login">Sign in</a><script>x()</script>',
      text: 'Purchase of $42.17',
      headers: JSON.stringify({ from: 'alerts@bank.example.com', subject: 'You made a purchase', labelIds: ['INBOX'] }),
    });
    const { user } = renderApp(`/suggestions/${ID1}`);
    expect(requested).toEqual([]); // nothing fetched until the email is opened
    await user.click(await screen.findByRole('button', { name: 'Show email' }));

    const frame = await screen.findByTitle('Email (HTML)');
    expect(frame).toHaveAttribute('sandbox', '');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    const srcdoc = frame.getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain('Content-Security-Policy');
    expect(srcdoc).toContain('$42.17');
    expect(srcdoc).not.toContain('href="https://bank.example/login"');
    expect(srcdoc).not.toContain('<script');
    expect(requested).toEqual(['html']);

    await user.click(screen.getByRole('tab', { name: 'Text' }));
    expect(await screen.findByText('Purchase of $42.17')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Headers' }));
    const headers = await screen.findByText('alerts@bank.example.com');
    expect(within(headers.closest('dl') ?? document.body).getByText('Labels')).toBeInTheDocument();
    expect(requested).toEqual(['html', 'text', 'headers']);

    await user.click(screen.getByRole('button', { name: 'Hide email' }));
    expect(screen.queryByTitle('Email (HTML)')).not.toBeInTheDocument();
  });

  it('opens a text-only email on its Text tab', async () => {
    serveEmail({ text: 'Plain only' });
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Show email' }));
    expect(await screen.findByText('Plain only')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: 'HTML' }));
    expect(screen.getByText(/no HTML part/)).toBeInTheDocument();
  });
});
