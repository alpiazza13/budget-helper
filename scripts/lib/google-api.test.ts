import { describe, expect, it } from 'vitest';
import { setEnvValue } from './env-file.js';
import { getRawMessage, listMessageIds } from './gmail-read.js';
import {
  buildAuthUrl,
  exchangeCode,
  pkcePair,
  refreshAccessToken,
  revokeToken,
  type FetchLike,
} from './google-oauth.js';

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(responses: { status?: number; body: unknown }[]): { fetchFn: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: FetchLike = (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('unexpected request');
    return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status ?? 200 }));
  };
  return { fetchFn, calls };
}

const client = { clientId: 'cid', clientSecret: 'csecret' };

describe('google-oauth', () => {
  it('builds a PKCE auth URL that always yields a refresh token', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const url = new URL(
      buildAuthUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:5', scope: 's', state: 'st', challenge }),
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      code_challenge: challenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      state: 'st',
    });
  });

  it('exchanges a code and refreshes a token', async () => {
    const { fetchFn, calls } = fakeFetch([
      { body: { access_token: 'at1', refresh_token: 'rt1' } },
      { body: { access_token: 'at2' } },
    ]);
    await expect(
      exchangeCode(client, { code: 'c', verifier: 'v', redirectUri: 'http://127.0.0.1:5' }, fetchFn),
    ).resolves.toEqual({ accessToken: 'at1', refreshToken: 'rt1' });
    await expect(refreshAccessToken(client, 'rt1', fetchFn)).resolves.toBe('at2');
    expect(new URLSearchParams(calls[1]?.init?.body as string).get('grant_type')).toBe('refresh_token');
  });

  it('revokes a token, reporting only the status on failure', async () => {
    const { fetchFn, calls } = fakeFetch([{ body: {} }, { status: 400, body: { error: 'invalid_token' } }]);
    await expect(revokeToken('rt1', fetchFn)).resolves.toBeUndefined();
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/revoke');
    expect(new URLSearchParams(calls[0]?.init?.body as string).get('token')).toBe('rt1');
    await expect(revokeToken('rt1', fetchFn)).rejects.toThrow(/^revoke failed: http_400$/);
  });

  it('reports only the error code, never the response body', async () => {
    const { fetchFn } = fakeFetch([{ status: 400, body: { error: 'invalid_grant', error_description: 'rt1 secret' } }]);
    await expect(refreshAccessToken(client, 'rt1', fetchFn)).rejects.toThrow(/^token request failed: invalid_grant$/);
  });
});

describe('gmail-read', () => {
  it('pages message IDs up to the limit, with GET requests only', async () => {
    const { fetchFn, calls } = fakeFetch([
      { body: { messages: [{ id: 'a1' }, { id: 'b2' }], nextPageToken: 'p2' } },
      { body: { messages: [{ id: 'c3' }, { id: 'd4' }] } },
    ]);
    await expect(listMessageIds('at', 'from:x', 3, fetchFn)).resolves.toEqual(['a1', 'b2', 'c3']);
    expect(calls.every((c) => c.init?.method === 'GET')).toBe(true);
    expect(new URL(calls[1]!.url).searchParams.get('pageToken')).toBe('p2');
    expect(new URL(calls[0]!.url).searchParams.get('includeSpamTrash')).toBe('true');
  });

  it('decodes a raw message', async () => {
    const raw = Buffer.from('Subject: hi\r\n\r\nbody').toString('base64url');
    const { fetchFn, calls } = fakeFetch([{ body: { raw, internalDate: '1794370500000' } }]);
    const msg = await getRawMessage('at', 'a1', fetchFn);
    expect(msg.raw.toString()).toBe('Subject: hi\r\n\r\nbody');
    expect(msg.internalDate).toBe(1_794_370_500_000);
    expect(calls[0]?.url).toContain('/messages/a1?format=raw');
  });
});

describe('setEnvValue', () => {
  it('replaces an existing line (dropping its comment) and keeps every other line', () => {
    const text = 'A=1\nGMAIL_REFRESH_TOKEN=     # comment\nB="x y"\n';
    expect(setEnvValue(text, 'GMAIL_REFRESH_TOKEN', '1//tok-en_')).toBe(
      'A=1\nGMAIL_REFRESH_TOKEN=1//tok-en_\nB="x y"\n',
    );
  });

  it('appends when the key is absent', () => {
    expect(setEnvValue('A=1', 'K', 'v')).toBe('A=1\nK=v\n');
    expect(setEnvValue('', 'K', 'v')).toBe('K=v\n');
  });

  it('rejects values that would need quoting', () => {
    expect(() => setEnvValue('', 'K', 'a b')).toThrow();
    expect(() => setEnvValue('', 'K', 'a#b')).toThrow();
  });
});
