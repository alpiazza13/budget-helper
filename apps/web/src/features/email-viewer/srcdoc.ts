/**
 * Turns a stored email's HTML into the `srcdoc` of the viewer's sandboxed iframe (DESIGN §13). Three layers, so no
 * single one has to be perfect:
 * 1. The iframe's `sandbox` (no `allow-*` at all): no scripts, an opaque origin (no cookies, no access to the app),
 *    no forms, no popups, no top navigation.
 * 2. A Content Security Policy as the first thing in `<head>`: nothing is loaded from the network (remote images are
 *    usually tracking pixels), only inline styles and `data:` images/fonts.
 * 3. This rewrite, done on an inert copy (`DOMParser` runs no scripts and loads nothing): links lose their `href`
 *    (kept as a tooltip, so the address is still readable), and the email's own `<base>`, `<meta http-equiv>`
 *    (a `refresh` would navigate the frame), `<script>` and nested frames are removed. Clicking a link does nothing (owner
 *    decision D3, Stage 7b); a `<base target="_blank">` stays as a backstop, which the sandbox then blocks.
 */

export const EMAIL_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** Elements whose `href` would navigate or fetch. SVG links use `href` or `xlink:href`. */
const LINKS = 'a, area, [href], [xlink\\:href]';
/** Also nested frames and plugins: an `<iframe srcdoc>` inside the email would hold HTML this rewrite never saw. */
const REMOVE = 'script, base, meta[http-equiv], noscript, iframe, frame, frameset, object, embed';

export function emailSrcdoc(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');

  for (const el of Array.from(doc.querySelectorAll(REMOVE))) el.remove();
  for (const el of Array.from(doc.querySelectorAll(LINKS))) {
    if (el.tagName.toLowerCase() === 'link') continue; // `<link>`: no navigation; the CSP blocks loading it
    const href = el.getAttribute('href') ?? el.getAttribute('xlink:href');
    el.removeAttribute('href');
    el.removeAttribute('xlink:href');
    el.removeAttribute('target');
    el.removeAttribute('ping');
    if (href !== null && href.trim() !== '' && !el.hasAttribute('title')) el.setAttribute('title', href.trim());
  }

  const head = doc.head;
  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', EMAIL_CSP);
  const charset = doc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const base = doc.createElement('base');
  base.setAttribute('target', '_blank');
  // The policy first: it applies to everything parsed after it.
  head.prepend(csp, charset, base);

  return `<!doctype html>${doc.documentElement.outerHTML}`;
}
