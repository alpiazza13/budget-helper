/**
 * Turns a stored email's HTML into the `srcdoc` of the viewer's sandboxed iframe (DESIGN §13). Three layers, so no
 * single one has to be perfect:
 * 1. The iframe's `sandbox` (no `allow-*` at all): no scripts, an opaque origin (no cookies, no access to the app),
 *    no forms, no popups, no top navigation.
 * 2. A Content Security Policy as the first thing in `<head>`: nothing is loaded from the network (remote images are
 *    usually tracking pixels), only inline styles and `data:` images/fonts.
 * 3. This rewrite, done on an inert copy (`DOMParser` runs no scripts and loads nothing). Every element and every
 *    attribute is visited (not CSS selectors, which miss namespaced attributes such as SVG's `xlink:href`):
 *    - removed: scripts, `<base>`, every `<meta>` (a `refresh` would navigate the frame; the charset doesn't matter
 *      for a string), `<link>` (preconnect
 *      and dns-prefetch reach the network whatever the CSP says), nested frames and plugins, `<template>` (a
 *      declarative shadow root would be built by the frame's parser with content this rewrite never saw), and SVG
 *      animation (`<set attributeName="href">` could add a link back at render time);
 *    - attributes dropped: `href` in any namespace (kept as a tooltip, so the address is still readable), `target`,
 *      `ping`, `formaction`, `action`, `shadowrootmode`;
 *    - the result is parsed and rewritten a second time, so markup that only turns into an element when the frame
 *      reparses the serialized text (parser round-trip differences) is caught too.
 *    Clicking a link does nothing (owner decision D3, Stage 7b); a `<base target="_blank">` stays as a backstop,
 *    which the sandbox then blocks.
 */

export const EMAIL_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** Element local names (lowercased) removed with their content. */
const REMOVE = new Set([
  'script',
  'base',
  'meta',
  'link',
  'noscript',
  'template',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'portal',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'discard',
]);

/** Attribute local names (lowercased, any namespace) dropped from every element. */
const DROP_ATTRIBUTES = new Set(['href', 'target', 'ping', 'formaction', 'action', 'shadowrootmode']);

function rewrite(doc: Document): void {
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    const name = el.localName.toLowerCase();
    if (REMOVE.has(name)) {
      el.remove();
      continue;
    }
    let href: string | undefined;
    for (const attr of Array.from(el.attributes)) {
      const local = attr.localName.toLowerCase();
      if (!DROP_ATTRIBUTES.has(local)) continue;
      if (local === 'href' && attr.value.trim() !== '') href ??= attr.value.trim();
      el.removeAttributeNode(attr);
    }
    if (href !== undefined && !el.hasAttribute('title')) el.setAttribute('title', href);
  }
}

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

export function emailSrcdoc(html: string): string {
  const first = parse(html);
  rewrite(first);
  const doc = parse(`<!doctype html>${first.documentElement.outerHTML}`);
  rewrite(doc);

  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', EMAIL_CSP);
  const charset = doc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const base = doc.createElement('base');
  base.setAttribute('target', '_blank');
  // The policy first: it applies to everything parsed after it.
  doc.head.prepend(csp, charset, base);

  return `<!doctype html>${doc.documentElement.outerHTML}`;
}
