/**
 * Routing (DESIGN §7): which tab and Method a card purchase goes to, whose Venmo account a payment came from, and
 * who the counterparty is. Pure: config values are passed in (they come from `packages/adapters/src/config.ts`).
 */
import type { CardIssuer, Envelope, SpendingTabKey } from '@budget-helper/contracts';

/** CARD_ROUTES: `issuer:last4` or `issuer:*` → tab + Method label. */
export type CardRoutes = Readonly<Record<string, { tab: SpendingTabKey; method: string }>>;

export type CardRoute =
  | { kind: 'routed'; tab: SpendingTabKey; method: string; /** the matching CARD_ROUTES key */ key: string }
  /** No route: the suggestion gets `needs_review` and no tab preselected. */
  | { kind: 'unknown' };

/** Exact `issuer:last4` first, then the issuer's wildcard `issuer:*`. */
export function routeCard(issuer: CardIssuer, last4: string | undefined, routes: CardRoutes): CardRoute {
  const keys = last4 === undefined ? [`${issuer}:*`] : [`${issuer}:${last4}`, `${issuer}:*`];
  for (const key of keys) {
    const route = Object.hasOwn(routes, key) ? routes[key] : undefined;
    if (route) return { kind: 'routed', tab: route.tab, method: route.method, key };
  }
  return { kind: 'unknown' };
}

export type Party = 'self' | 'partner';
export type CounterpartyClass = Party | 'friend';

export interface IdentityConfig {
  /** SELF_EMAILS */
  selfEmails: readonly string[];
  /** SELF_NAMES */
  selfNames: readonly string[];
  /** PARTNER_NAMES */
  partnerNames: readonly string[];
  /** VENMO_DIRECT_OWNER */
  venmoDirectOwner: Party;
}

/**
 * Whose Venmo account a notification belongs to, from how it reached the inbox:
 * - forwarded by one of SELF_EMAILS → self; forwarded by anyone else → unknown (flagged for review);
 * - "direct" (a Gmail auto-forward, which keeps Venmo as the sender and the original `To:`): addressed to one of
 *   SELF_EMAILS → self, otherwise VENMO_DIRECT_OWNER. So switching the owner's own forwarding to an auto-forward
 *   filter can't silently turn their payments into the partner's.
 */
export function venmoOwner(
  envelope: Envelope,
  cfg: Pick<IdentityConfig, 'selfEmails' | 'venmoDirectOwner'>,
): Party | 'unknown' {
  const self = new Set(cfg.selfEmails.map((e) => e.trim().toLowerCase()));
  if (envelope.kind === 'direct') {
    return envelope.to.some((a) => self.has(a.trim().toLowerCase())) ? 'self' : cfg.venmoDirectOwner;
  }
  return self.has(envelope.by.trim().toLowerCase()) ? 'self' : 'unknown';
}

/** Comparable form of a person's name: accents and punctuation removed, lowercase, single spaces. */
export function normalizePersonName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** SELF_NAMES → self, PARTNER_NAMES → partner, anyone else → friend. Whole-name match, ignoring case and accents. */
export function classifyCounterparty(
  name: string,
  cfg: Pick<IdentityConfig, 'selfNames' | 'partnerNames'>,
): CounterpartyClass {
  const n = normalizePersonName(name);
  if (n === '') return 'friend';
  if (cfg.partnerNames.some((p) => normalizePersonName(p) === n)) return 'partner';
  if (cfg.selfNames.some((s) => normalizePersonName(s) === n)) return 'self';
  return 'friend';
}
