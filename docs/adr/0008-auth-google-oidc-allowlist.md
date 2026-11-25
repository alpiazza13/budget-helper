# ADR-0008: Google OIDC sign-in, allowlist, server-issued session cookie, permission sets

- Status: accepted
- Date: 2026-11-20

## Context
Budget data and raw emails are sensitive even read-only. Only the owner and explicitly invited people may see anything. Read and write may diverge later.

## Decision
- Google OIDC authorization-code flow with PKCE, scopes `openid email profile` only.
- After verifying the ID token, look up the email in the `Users` table. Not present → 403 page; **no account is created**; the attempt is logged.
- Issue an app session JWT (HS256, 12 h) in a `__Host-session` cookie (HttpOnly, Secure, SameSite=Lax). Not stored in localStorage.
- Users carry a permission set (`read`, `write`, `admin`), checked per endpoint. Today everyone invited gets `read,write`.
- The user record is re-read on every request, so revocation is immediate.
- CSRF: SameSite=Lax plus a required custom header on non-GET requests.
- Users are managed by CLI in v1; an admin UI is a v1.1 candidate.

## Alternatives considered
- **Amazon Cognito**: more moving parts for an allowlist of a few emails.
- **Open sign-up with empty accounts**: stores strangers' data for no benefit.
- **Single `role` field**: permission sets avoid a migration when read and write split.

## Consequences
Easy to add a person (`pnpm users:add`). Session secret rotation logs everyone out (acceptable).

## Notes
- 2026-11-24 (Stage 6a): "the attempt is logged" means the email address from the verified ID token is logged, on successful sign-ins (`auth.login.allowed`) as well as allowlist denials (`auth.login.denied`; an email Google hasn't verified is refused without logging it), as a deliberate exception to the no-addresses-in-logs rule (owner decision; CLAUDE.md rule 8, DESIGN §13). Also added: an OIDC `nonce`, and refusing accounts whose email Google hasn't verified. The session is stateless, so signing out clears the cookie but a copied token stays valid until it expires (12 h); removing the user (`pnpm users:remove`) cuts it off at once.
