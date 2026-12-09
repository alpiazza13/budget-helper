/** Minimal HTML pages for browser navigations (the sign-in callback). Every inserted value is escaped. */
import { PUBLIC_APP_NAME } from '@budget-helper/contracts';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch);
}

/** No scripts, no remote resources, can't be framed. */
export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'";

/**
 * `bodyHtml` is trusted markup built by the caller with `escapeHtml` around any value. These pages are shown to people
 * who aren't signed in, so the title always has the public name, never APP_NAME (issue #46).
 */
export function page(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · ${PUBLIC_APP_NAME}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${bodyHtml}
</body>
</html>
`;
}

const tryAgain = '<p><a href="/api/auth/google/start">Try signing in again</a></p>';

export const notAllowedPage = (email: string) =>
  page(
    'No access',
    `<p>The Google account <strong>${escapeHtml(email)}</strong> doesn't have access to this budget.</p>
<p>If it should, ask the owner to add it. You can also sign in with a different account.</p>
${tryAgain}`,
  );

export const unverifiedEmailPage = () =>
  page('No access', `<p>Google hasn't verified this account's email address, so it can't be used here.</p>${tryAgain}`);

export const signInFailedPage = () =>
  page('Sign-in failed', `<p>Something went wrong while signing in, or the sign-in link expired.</p>${tryAgain}`);

export const signInCancelledPage = () => page('Sign-in cancelled', `<p>You didn't finish signing in.</p>${tryAgain}`);
