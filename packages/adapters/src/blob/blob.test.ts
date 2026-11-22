import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoSuchKey, PutObjectCommand, type GetObjectCommand } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FsBlobStore } from './fs-blob-store.js';
import { InvalidBlobKeyError, assertBlobKey, emailBlobKeys } from './keys.js';
import { S3BlobStore, type S3Send } from './s3-blob-store.js';

describe('blob keys', () => {
  it('accepts the email blob keys', () => {
    for (const key of Object.values(emailBlobKeys('18c2f0a1b2c3d4e5'))) {
      expect(() => {
        assertBlobKey(key);
      }).not.toThrow();
    }
  });

  it.each(['', '../x', 'a/../b', '/abs', 'a//b', 'a/', '.hidden', 'a/./b', 'a\\b', 'a b', 'x'.repeat(513)])(
    'rejects %j',
    (key) => {
      expect(() => {
        assertBlobKey(key);
      }).toThrow(InvalidBlobKeyError);
    },
  );
});

describe('FsBlobStore', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bh-blob-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips text and bytes, overwrites, and returns undefined for a missing key', async () => {
    const store = new FsBlobStore(dir);
    await store.put('emails/m1/body.html', '<p>héllo</p>');
    expect(new TextDecoder().decode(await store.get('emails/m1/body.html'))).toBe('<p>héllo</p>');
    await store.put('emails/m1/body.html', new Uint8Array([1, 2, 3]));
    expect(await store.get('emails/m1/body.html')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await store.get('emails/m2/body.html')).toBeUndefined();
    // No temp files left behind; owner-only permissions.
    expect(await readdir(join(dir, 'emails', 'm1'))).toEqual(['body.html']);
    expect((await stat(join(dir, 'emails', 'm1', 'body.html'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'emails', 'm1'))).mode & 0o777).toBe(0o700);
  });

  it('removes the temp file when the final rename fails', async () => {
    const store = new FsBlobStore(dir);
    // A directory where the blob should go makes rename fail.
    await mkdir(join(dir, 'emails', 'm3', 'body.html'), { recursive: true });
    await expect(store.put('emails/m3/body.html', 'x')).rejects.toThrow();
    expect(await readdir(join(dir, 'emails', 'm3'))).toEqual(['body.html']);
  });

  it('refuses keys that would escape its directory', async () => {
    const store = new FsBlobStore(dir);
    await expect(store.put('../escape', 'x')).rejects.toThrow(InvalidBlobKeyError);
    await expect(store.get('emails/../../etc/passwd')).rejects.toThrow(InvalidBlobKeyError);
  });
});

describe('S3BlobStore (stubbed client)', () => {
  function stub() {
    const objects = new Map<string, Uint8Array>();
    const calls: { name: string; input: { Bucket?: string | undefined; Key?: string | undefined } }[] = [];
    const s3: S3Send = {
      send: ((command: PutObjectCommand | GetObjectCommand) => {
        calls.push({ name: command.constructor.name, input: command.input });
        if (command instanceof PutObjectCommand) {
          const body = command.input.Body;
          const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : (body as Uint8Array);
          objects.set(String(command.input.Key), bytes);
          return Promise.resolve({});
        }
        const found = objects.get(String(command.input.Key));
        if (!found) return Promise.reject(new NoSuchKey({ message: 'no such key', $metadata: {} }));
        return Promise.resolve({ Body: { transformToByteArray: () => Promise.resolve(found) } });
      }) as S3Send['send'],
    };
    return { s3, calls };
  }

  it('puts and gets under the configured bucket', async () => {
    const { s3, calls } = stub();
    const store = new S3BlobStore(s3, 'bucket-a');
    await store.put('emails/m1/body.txt', 'hi');
    expect(new TextDecoder().decode(await store.get('emails/m1/body.txt'))).toBe('hi');
    expect(calls.map((c) => [c.name, c.input.Bucket, c.input.Key])).toEqual([
      ['PutObjectCommand', 'bucket-a', 'emails/m1/body.txt'],
      ['GetObjectCommand', 'bucket-a', 'emails/m1/body.txt'],
    ]);
  });

  it('returns undefined for a missing key and validates keys before calling S3', async () => {
    const { s3, calls } = stub();
    const store = new S3BlobStore(s3, 'bucket-a');
    expect(await store.get('emails/none/body.txt')).toBeUndefined();
    await expect(store.put('../x', 'y')).rejects.toThrow(InvalidBlobKeyError);
    expect(calls).toHaveLength(1);
  });
});
