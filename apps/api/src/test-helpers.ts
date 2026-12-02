/** Fakes and helpers for the API tests (synthetic values only). */
import {
  PublishService,
  ReviewService,
  testing,
  type Clock,
  type LogFields,
  type Logger,
  type UsersRepo,
} from '@budget-helper/app-services';
import type { Permission, User } from '@budget-helper/contracts';
import { createApp, type App } from './app.js';
import type { LoginProvider, SignInClaims } from './auth/google-login.js';
import type { AppDeps, Services } from './env.js';
import { CSRF_HEADER, CSRF_VALUE } from './middleware/csrf.js';

export const TEST_SECRET = Buffer.alloc(48, 9).toString('base64');
export const BASE_URL = 'http://localhost:8787';

export class MutableClock implements Clock {
  constructor(public current = new Date('2026-11-24T15:00:00.000Z')) {}
  now(): Date {
    return new Date(this.current);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export class MemoryUsers implements UsersRepo {
  readonly map = new Map<string, User>();
  get(email: string) {
    return Promise.resolve(this.map.get(email.toLowerCase()));
  }
  put(user: User) {
    this.map.set(user.email, user);
    return Promise.resolve();
  }
  recordLogin(email: string, at: string) {
    const user = this.map.get(email.toLowerCase());
    if (user === undefined) return Promise.resolve(false);
    this.map.set(user.email, { ...user, lastLoginAt: at });
    return Promise.resolve(true);
  }
  remove(email: string) {
    return Promise.resolve(this.map.delete(email.toLowerCase()));
  }
  list() {
    return Promise.resolve([...this.map.values()]);
  }
  add(email: string, permissions: Permission[]): void {
    this.map.set(email, { email, permissions, createdAt: '2026-11-01T00:00:00.000Z', addedBy: 'cli' });
  }
}

export class CapturingLogger implements Logger {
  readonly lines: { level: string; event: string; fields: LogFields }[] = [];
  info(event: string, fields: LogFields = {}) {
    this.lines.push({ level: 'info', event, fields });
  }
  warn(event: string, fields: LogFields = {}) {
    this.lines.push({ level: 'warn', event, fields });
  }
  error(event: string, fields: LogFields = {}) {
    this.lines.push({ level: 'error', event, fields });
  }
  events(): string[] {
    return this.lines.map((l) => l.event);
  }
  text(): string {
    return JSON.stringify(this.lines);
  }
}

/** A Google stand-in: returns `claims`, or throws `error`; records what it was called with. */
export class FakeLogin implements LoginProvider {
  claims: SignInClaims = { email: 'owner@example.com', emailVerified: true };
  error: Error | undefined;
  readonly calls: { code: string; codeVerifier: string; redirectUri: string; nonce: string }[] = [];
  authorizationUrl(p: { redirectUri: string; state: string; codeChallenge: string; nonce: string }): string {
    const q = new URLSearchParams({
      redirect_uri: p.redirectUri,
      state: p.state,
      code_challenge: p.codeChallenge,
      nonce: p.nonce,
    });
    return `https://accounts.example.com/auth?${q.toString()}`;
  }
  signIn(p: { code: string; codeVerifier: string; redirectUri: string; nonce: string }): Promise<SignInClaims> {
    this.calls.push(p);
    return this.error ? Promise.reject(this.error) : Promise.resolve(this.claims);
  }
}

/** The in-memory stores behind the review/publish services (app-services' fakes). */
export function makeStores(clock: Clock) {
  return {
    suggestions: new testing.FakeSuggestions(),
    emails: new testing.FakeEmails(),
    interactions: new testing.FakeInteractions(),
    memory: new testing.FakeMemory(),
    rules: new testing.FakeRulesRepo(),
    meta: new testing.FakeMeta(),
    blobs: new testing.FakeBlobs(),
    sheets: new testing.FakeSheetBook(),
    mail: new testing.FakeMail(),
    lock: new testing.FakeLock(clock),
    trigger: new testing.FakeSyncTrigger(),
  };
}
export type Stores = ReturnType<typeof makeStores>;

export interface TestApp {
  app: App;
  users: MemoryUsers;
  clock: MutableClock;
  logger: CapturingLogger;
  login: FakeLogin;
  stores: Stores;
}

export function makeTestApp(config: Partial<AppDeps['config']> = {}): TestApp {
  const users = new MemoryUsers();
  const clock = new MutableClock();
  const logger = new CapturingLogger();
  const login = new FakeLogin();
  const stores = makeStores(clock);
  const newId = testing.testIds('01JAP');
  const services = (): Services => ({
    publish: new PublishService({ ...stores, clock, logger, newId }),
    review: new ReviewService(
      { ...stores, syncTrigger: stores.trigger, clock, logger, newId },
      {
        partnerNames: ['Partner Name'],
        cardRoutes: { 'wellsfargo:1111': { tab: 'spending', method: 'Autograph Card' } },
        gmailAccount: 'inbox@example.com',
        partnerReviewLabel: 'Ask partner',
        partnerTabLabel: 'Partner spending',
      },
    ),
  });
  const app = createApp({
    config: {
      NODE_ENV: 'test',
      APP_BASE_URL: BASE_URL,
      LOGIN_OAUTH_CLIENT_ID: 'login-client-id',
      LOGIN_OAUTH_CLIENT_SECRET: 'login-client-secret-sentinel',
      SESSION_JWT_SECRET: TEST_SECRET,
      ...config,
    },
    users,
    clock,
    logger,
    login,
    services,
  });
  return { app, users, clock, logger, login, stores };
}

/** `name=value` pairs from a response's Set-Cookie headers (attributes dropped). */
export function cookiesOf(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const header of res.headers.getSetCookie()) {
    const [pair = ''] = header.split(';');
    const i = pair.indexOf('=');
    out.set(pair.slice(0, i), pair.slice(i + 1));
  }
  return out;
}

/** The full Set-Cookie header for `name`. */
export function setCookieHeader(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find((h) => h.startsWith(`${name}=`));
}

export const csrfHeaders = { [CSRF_HEADER]: CSRF_VALUE };
