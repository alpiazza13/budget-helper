/**
 * Response headers for the web app's static files (the `/api/*` responses carry the API's own secure headers).
 *
 * The Content Security Policy allows only the app's own files: no inline scripts (the Vite build has none), styles
 * inline as well as from files (React and Radix set `style` attributes), images and fonts from the app or `data:`, and
 * requests to the same origin (the API is under `/api`). The raw-email viewer's `<iframe sandbox srcdoc>` inherits this
 * policy on top of its own (DESIGN §13), which is stricter anyway: it allows inline styles and `data:` images, both
 * permitted here. Google sign-in is a top-level navigation, not a fetch, so it needs nothing here.
 */
export const WEB_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * The viewer-request CloudFront Function on the static files only (`/api/*` never reaches it).
 *
 * - **Custom domain** (Stage 9b, owner decision D3), when `domain` is given: a request for any other host (the old
 *   `…cloudfront.net` address) gets a 301 to the same path and query on the domain. Sign-in only works on the host
 *   `APP_BASE_URL` names (its cookies are per host), so old bookmarks keep working this way.
 * - **SPA fallback**: a path whose last segment has no file extension is an app route (`/attention`,
 *   `/suggestions/01J…`) and gets `/index.html`. A missing asset (`/assets/x.js`) stays a 403/404 instead of turning
 *   into HTML. CloudFront's error-page setting isn't used, since it would also replace the API's JSON errors with the
 *   page.
 *
 * Plain ES5 (CloudFront Functions JavaScript runtime 2.0); `domain` is a validated hostname, so it is safe to inline.
 */
export function webRequestFunction(domain?: string): string {
  if (domain !== undefined && !/^[a-z0-9.-]+$/.test(domain)) throw new Error('domain must be a lowercase hostname');
  const redirect =
    domain === undefined
      ? ''
      : `
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  if (host !== '${domain}') {
    var parts = [];
    for (var name in request.querystring) {
      var q = request.querystring[name];
      var values = q.multiValue ? q.multiValue : [q];
      for (var i = 0; i < values.length; i++) {
        parts.push(values[i].value === '' ? name : name + '=' + values[i].value);
      }
    }
    var query = parts.length ? '?' + parts.join('&') : '';
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: 'https://${domain}' + request.uri + query } },
    };
  }`;
  return `function handler(event) {
  var request = event.request;${redirect}
  var last = request.uri.substring(request.uri.lastIndexOf('/') + 1);
  if (last.indexOf('.') === -1) request.uri = '/index.html';
  return request;
}`;
}
