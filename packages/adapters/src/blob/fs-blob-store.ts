import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { BlobPort } from '@budget-helper/app-services';
import { newId } from '../ids.js';
import { assertBlobKey } from './keys.js';

/** Local blob store (`BLOB_STORE=fs`): one file per key under `BLOB_FS_DIR` (default `.data/blobs`, gitignored). */
export class FsBlobStore implements BlobPort {
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  private path(key: string): string {
    assertBlobKey(key);
    return join(this.root, ...key.split('/'));
  }

  async put(key: string, body: Uint8Array | string): Promise<void> {
    const path = this.path(key);
    // Raw emails are sensitive (DESIGN §13): owner-only directories and files.
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // Write then rename, so a reader never sees a half-written file.
    const tmp = `${path}.${newId()}.tmp`;
    try {
      await writeFile(tmp, body, { mode: 0o600 });
      await rename(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(this.path(key)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }
}
