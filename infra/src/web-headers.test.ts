/**
 * The viewer-request CloudFront Function, run as plain JavaScript with CloudFront-shaped events (synthetic hosts only).
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { webRequestFunction } from './web-headers.js';

type QueryValue = { value: string; multiValue?: { value: string }[] };
interface Request {
  uri: string;
  headers: Record<string, { value: string }>;
  querystring: Record<string, QueryValue>;
}
type Result = Request | { statusCode: number; headers: { location: { value: string } } };

// Run in a fresh context with no Node globals, roughly like CloudFront's own runtime.
const compile = (source: string) => runInNewContext(`${source}\nhandler;`, {}) as (e: { request: Request }) => Result;
const run = (source: string, host: string, uri: string, querystring: Record<string, QueryValue> = {}) =>
  compile(source)({ request: { uri, headers: { host: { value: host } }, querystring } });

const DOMAIN = 'budget.example.com';
const OLD = 'd1abcdefghijkl.cloudfront.net';

describe('without a custom domain', () => {
  const fn = webRequestFunction();
  it('rewrites app routes to /index.html and leaves files alone, on any host', () => {
    expect(run(fn, OLD, '/attention')).toMatchObject({ uri: '/index.html' });
    expect(run(fn, OLD, '/suggestions/01JABC')).toMatchObject({ uri: '/index.html' });
    expect(run(fn, OLD, '/assets/app.js')).toMatchObject({ uri: '/assets/app.js' });
  });
});

describe('with a custom domain', () => {
  const fn = webRequestFunction(DOMAIN);
  it('serves the domain itself as before (any case of the Host header)', () => {
    expect(run(fn, DOMAIN, '/history')).toMatchObject({ uri: '/index.html' });
    expect(run(fn, 'Budget.Example.com', '/assets/app.js')).toMatchObject({ uri: '/assets/app.js' });
  });

  it('sends every other host to the same path and query on the domain, permanently', () => {
    expect(run(fn, OLD, '/')).toEqual({
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: `https://${DOMAIN}/` } },
    });
    const withQuery = run(fn, OLD, '/history', {
      show: { value: 'rejected' },
      flag: { value: '' },
      tag: { value: 'a', multiValue: [{ value: 'a' }, { value: 'b' }] },
    });
    expect(withQuery).toMatchObject({
      statusCode: 301,
      headers: { location: { value: `https://${DOMAIN}/history?show=rejected&flag&tag=a&tag=b` } },
    });
    // The redirect keeps the original path (not the SPA rewrite), so a bookmark lands where it pointed.
    expect(run(fn, OLD, '/attention/emails/abc')).toMatchObject({
      headers: { location: { value: `https://${DOMAIN}/attention/emails/abc` } },
    });
  });

  it('refuses a domain that is not a plain lowercase hostname (it is inlined into the code)', () => {
    expect(() => webRequestFunction("x.com'; evil()")).toThrow(/lowercase hostname/);
    expect(() => webRequestFunction('Budget.Example.com')).toThrow(/lowercase hostname/);
  });
});
