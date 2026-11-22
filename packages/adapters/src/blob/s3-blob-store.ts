import { GetObjectCommand, NoSuchKey, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { BlobPort } from '@budget-helper/app-services';
import { assertBlobKey } from './keys.js';

/** The S3 calls the store makes; `S3Client` satisfies it, and tests pass a stub. */
export type S3Send = Pick<S3Client, 'send'>;

/**
 * AWS blob store (`BLOB_STORE=s3`). The bucket blocks public access and uses default server-side encryption
 * (DESIGN §13); both are set by CDK in Stage 9, not here.
 */
export class S3BlobStore implements BlobPort {
  constructor(
    private readonly s3: S3Send,
    private readonly bucket: string,
  ) {}

  async put(key: string, body: Uint8Array | string): Promise<void> {
    assertBlobKey(key);
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }));
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    assertBlobKey(key);
    try {
      const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return out.Body ? await out.Body.transformToByteArray() : new Uint8Array();
    } catch (e) {
      if (e instanceof NoSuchKey || (e instanceof Error && e.name === 'NoSuchKey')) return undefined;
      throw e;
    }
  }
}
