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
 * The SPA fallback, as a CloudFront Function on the static files only (`/api/*` never reaches it): a path whose last
 * segment has no file extension is an app route (`/attention`, `/suggestions/01J…`) and gets `/index.html`. A missing
 * asset (`/assets/x.js`) stays a 403/404 instead of turning into HTML. CloudFront's error-page setting isn't used, since
 * it would also replace the API's JSON errors with the page.
 */
export const SPA_REWRITE_FUNCTION = `function handler(event) {
  var request = event.request;
  var last = request.uri.substring(request.uri.lastIndexOf('/') + 1);
  if (last.indexOf('.') === -1) request.uri = '/index.html';
  return request;
}`;
