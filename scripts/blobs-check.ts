/**
 * `pnpm blobs:check [--env .env.aws]`: check the S3 blob store against the real bucket (Stage 9a; the S3 store was
 * only stub-tested before). Writes `checks/<ulid>.txt` (the bucket expires `checks/` after a day; never an email key),
 * reads it back, and reads a key that doesn't exist, which must come back as "missing" rather than an error. Prints
 * booleans only. Uses the env file's AWS profile, not a Lambda role: the roles' own ListBucket grant (which makes S3
 * answer NoSuchKey instead of 403) is asserted in the CDK tests.
 */
import { parseArgs } from 'node:util';
import { AWS_PROD, createBlobStore, newId } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit } from './lib/data-env.js';
import { REPO_ROOT } from './lib/env-file.js';
import { resolve } from 'node:path';

const { values } = parseArgs({ options: { env: { type: 'string' } } });
const config = loadDataEnvOrExit(values.env ?? resolve(REPO_ROOT, AWS_PROD.envFile));
if (config.BLOB_STORE !== 's3') {
  console.error('BLOB_STORE must be s3 in this env file (blobs:check is for the AWS bucket).');
  process.exit(1);
}
console.log(`(${describeTarget(config)}, blobs in S3)`);

const blobs = createBlobStore(config);
const id = newId();
const key = `${AWS_PROD.blobCheckPrefix}${id}.txt`;
const body = `budget-helper blob check ${id}`;

await blobs.put(key, body);
const back = await blobs.get(key);
const missing = await blobs.get(`${AWS_PROD.blobCheckPrefix}${id}-missing.txt`);

const results = {
  putWorked: true,
  readBackMatches: back !== undefined && new TextDecoder().decode(back) === body,
  missingKeyIsUndefined: missing === undefined,
};
for (const [k, v] of Object.entries(results)) console.log(`${k.padEnd(22)} ${String(v)}`);
process.exitCode = Object.values(results).every(Boolean) ? 0 : 1;
