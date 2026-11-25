import { describe, expect, it } from 'vitest';
import { EMAIL_CSP, emailSrcdoc } from './srcdoc';

const parse = (html: string) => new DOMParser().parseFromString(emailSrcdoc(html), 'text/html');

describe('emailSrcdoc', () => {
  it('puts the CSP first in <head>, even for an email with no <head> or <html>', () => {
    const doc = parse('<p>Hello</p>');
    const first = doc.head.firstElementChild;
    expect(first?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect(first?.getAttribute('content')).toBe(EMAIL_CSP);
    expect(doc.body.textContent).toBe('Hello');
    expect(emailSrcdoc('<p>x</p>').startsWith('<!doctype html><html>')).toBe(true);
  });

  it('blocks every network load but inline styles and data: images', () => {
    expect(EMAIL_CSP).toContain("default-src 'none'");
    expect(EMAIL_CSP).toContain('img-src data:');
    expect(EMAIL_CSP).not.toMatch(/https?:|\*/);
  });

  it("keeps the app's policy ahead of one the email brings, and drops the email's meta tags", () => {
    const doc = parse(
      `<html><head><meta http-equiv="Content-Security-Policy" content="img-src *">` +
        `<meta http-equiv="refresh" content="0;url=https://tracker.example/x"></head><body>x</body></html>`,
    );
    const metas = Array.from(doc.querySelectorAll('meta[http-equiv]'));
    expect(metas).toHaveLength(1);
    expect(metas[0]?.getAttribute('content')).toBe(EMAIL_CSP);
  });

  it('makes links inert, keeping the address as a tooltip (D3)', () => {
    const doc = parse(
      '<a href="https://bank.example/login" target="_self" ping="https://t.example">Sign in</a>' +
        '<a href="https://x.example" title="Kept">Titled</a><map><area href="https://y.example"></map>' +
        '<svg><a xlink:href="https://z.example"><text>z</text></a></svg>',
    );
    const [signIn, titled] = Array.from(doc.querySelectorAll('a'));
    expect(signIn?.hasAttribute('href')).toBe(false);
    expect(signIn?.hasAttribute('target')).toBe(false);
    expect(signIn?.hasAttribute('ping')).toBe(false);
    expect(signIn?.getAttribute('title')).toBe('https://bank.example/login');
    expect(titled?.getAttribute('title')).toBe('Kept');
    expect(doc.querySelector('[href]:not(link)')).toBeNull();
    expect(doc.querySelector('[xlink\\:href]')).toBeNull();
  });

  it("removes scripts, the email's <base>, nested frames and plugins; keeps a base target only of its own", () => {
    const doc = parse(
      '<head><base href="https://evil.example/" target="_top"></head><body><script>alert(1)</script>' +
        '<iframe srcdoc="<a href=https://a.example>x</a>"></iframe><object data="x"></object><embed src="y">' +
        '<noscript><img src="https://t.example/p.gif"></noscript><p>Body</p></body>',
    );
    expect(doc.querySelectorAll('script, iframe, object, embed, noscript')).toHaveLength(0);
    const bases = Array.from(doc.querySelectorAll('base'));
    expect(bases.map((b) => [b.getAttribute('href'), b.getAttribute('target')])).toEqual([[null, '_blank']]);
    expect(doc.body.textContent).toBe('Body');
  });

  it('removes <template> (declarative shadow roots) and <link> (preconnect / dns-prefetch)', () => {
    const doc = parse(
      '<link rel="preconnect" href="https://id1.tracker.example"><link rel="dns-prefetch" href="//t.example">' +
        '<div><template shadowrootmode="open"><a href="https://evil.example" target="_self">Sign in</a></template></div>',
    );
    expect(doc.querySelectorAll('template, link')).toHaveLength(0);
    expect(emailSrcdoc('<div><template shadowrootmode="open"><a href="x">y</a></template></div>')).not.toMatch(
      /shadowrootmode|evil|href=/,
    );
  });

  it('drops namespaced SVG hrefs and removes SVG animation that could set one', () => {
    const out = emailSrcdoc(
      '<svg><use xlink:href="https://t.example/s.svg#a"></use><image xlink:href="https://t.example/i.png"></image>' +
        '<a><set attributeName="href" to="https://evil.example"></set><animate attributeName="href"></animate>' +
        '<animateMotion></animateMotion><text>x</text></a></svg>',
    );
    expect(out).not.toMatch(/href=|evil|<set|<animate/i);
    const doc = new DOMParser().parseFromString(out, 'text/html');
    expect(doc.querySelector('use')?.getAttribute('title')).toBe('https://t.example/s.svg#a');
  });

  it('drops form and ping attributes on any element', () => {
    const out = emailSrcdoc(
      '<form action="https://x.example"><button formaction="https://y.example">Go</button></form>',
    );
    expect(out).not.toMatch(/action=|x\.example|y\.example/);
  });

  it('is stable: rewriting its own output finds nothing more to remove', () => {
    const tricky =
      '<math><mtext><table><mglyph><style><img src=x title="</style><a href=https://evil.example>x</a>">' +
      '</style></mglyph></table></mtext></math><form><math><mtext></form><form><mglyph><a href="https://e.example">e';
    const once = emailSrcdoc(tricky);
    const doc = new DOMParser().parseFromString(once, 'text/html');
    expect(Array.from(doc.querySelectorAll('*')).some((el) => el.hasAttribute('href'))).toBe(false);
    expect(emailSrcdoc(once)).toBe(once);
  });

  it('keeps inline styles and images (the CSP decides whether they load)', () => {
    const doc = parse('<style>p{color:red}</style><p style="font-weight:bold"><img src="https://t.example/p.gif"></p>');
    expect(doc.querySelector('style')?.textContent).toBe('p{color:red}');
    expect(doc.querySelector('img')?.getAttribute('src')).toBe('https://t.example/p.gif');
  });
});
