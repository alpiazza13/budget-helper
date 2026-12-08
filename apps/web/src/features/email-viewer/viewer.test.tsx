// The email viewer in the open suggestion's pane: sandboxed HTML, text and headers, each fetched when opened.
import { fireEvent, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { server } from '../../test/server';
import { HEIGHT_KEY, KEY_STEP, MIN_HEIGHT } from './ResizableBox';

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

describe('resizing the email box (issue #51)', () => {
  async function openEmail(parts: { html?: string; text?: string }) {
    serveEmail(parts);
    const view = renderApp(`/suggestions/${ID1}`);
    await view.user.click(await screen.findByRole('button', { name: 'Show email' }));
    return { ...view, bar: await screen.findByRole('separator', { name: 'Resize email' }) };
  }
  const boxHeight = () => screen.getByTestId('email-box').style.height;

  it('starts at 60% of the window; dragging the bar sets the height, never below the minimum', async () => {
    localStorage.setItem(HEIGHT_KEY, '500');
    const { bar } = await openEmail({ html: '<p>Hi</p>' });
    expect(boxHeight()).toBe('500px');
    fireEvent.pointerDown(bar, { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(bar, { pointerId: 1, clientY: 250 });
    expect(boxHeight()).toBe('650px');
    fireEvent.pointerUp(bar, { pointerId: 1, clientY: 300 });
    expect(boxHeight()).toBe('700px');
    expect(localStorage.getItem(HEIGHT_KEY)).toBe('700');
    // A move after letting go does nothing.
    fireEvent.pointerMove(bar, { pointerId: 1, clientY: 900 });
    expect(boxHeight()).toBe('700px');

    fireEvent.pointerDown(bar, { button: 0, pointerId: 2, clientY: 700 });
    fireEvent.pointerUp(bar, { pointerId: 2, clientY: 0 });
    expect(boxHeight()).toBe(`${String(MIN_HEIGHT)}px`);
  });

  it('defaults to 60vh, ignores a bad stored value, and takes ↑/↓ from the keyboard', async () => {
    localStorage.setItem(HEIGHT_KEY, 'tall');
    const { user, bar } = await openEmail({ html: '<p>Hi</p>' });
    expect(boxHeight()).toBe('60vh');
    localStorage.setItem(HEIGHT_KEY, '400');
    await user.click(screen.getByRole('button', { name: 'Hide email' }));
    await user.click(screen.getByRole('button', { name: 'Show email' }));
    const reopened = await screen.findByRole('separator', { name: 'Resize email' });
    expect(bar).not.toBeInTheDocument();
    expect(boxHeight()).toBe('400px');
    reopened.focus();
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}');
    expect(boxHeight()).toBe(`${String(400 + KEY_STEP)}px`);
    expect(reopened).toHaveAttribute('aria-valuenow', String(400 + KEY_STEP));
    expect(localStorage.getItem(HEIGHT_KEY)).toBe(String(400 + KEY_STEP));
  });

  it('a cancelled drag puts the box back and saves nothing', async () => {
    localStorage.setItem(HEIGHT_KEY, '500');
    const { bar } = await openEmail({ html: '<p>Hi</p>' });
    fireEvent.pointerDown(bar, { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(bar, { pointerId: 1, clientY: 300 });
    expect(boxHeight()).toBe('700px');
    fireEvent.pointerCancel(bar, { pointerId: 1 });
    expect(boxHeight()).toBe('500px');
    expect(localStorage.getItem(HEIGHT_KEY)).toBe('500');
  });

  it('a cancelled drag from the default goes back to 60vh', async () => {
    const { bar } = await openEmail({ html: '<p>Hi</p>' });
    fireEvent.pointerDown(bar, { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(bar, { pointerId: 1, clientY: 300 });
    expect(boxHeight()).not.toBe('60vh');
    fireEvent.pointerCancel(bar, { pointerId: 1 });
    expect(boxHeight()).toBe('60vh');
    expect(localStorage.getItem(HEIGHT_KEY)).toBeNull();
  });

  it('↓ on a short text email makes the box taller than the default, not smaller (measured from 60vh)', async () => {
    const { user } = await openEmail({ text: 'Plain only' });
    await screen.findByText('Plain only');
    screen.getByRole('separator', { name: 'Resize email' }).focus();
    await user.keyboard('{ArrowDown}');
    expect(Number(localStorage.getItem(HEIGHT_KEY))).toBe(Math.round(window.innerHeight * 0.6) + KEY_STEP);
  });

  it('the Text tab uses the same remembered height, as a ceiling so short text shrinks', async () => {
    const { user, bar } = await openEmail({ html: '<p>Hi</p>', text: 'Plain' });
    bar.focus();
    await user.keyboard('{ArrowUp}');
    const height = localStorage.getItem(HEIGHT_KEY);
    expect(height).not.toBeNull();
    await user.click(screen.getByRole('tab', { name: 'Text' }));
    await screen.findByText('Plain');
    const box = screen.getByTestId('email-box');
    expect(box.style.maxHeight).toBe(`${String(height)}px`);
    expect(box.style.height).toBe('');
  });
});
