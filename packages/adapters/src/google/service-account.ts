/**
 * The Sheets service-account key (SETUP §2.7). Locally a gitignored JSON file (`GOOGLE_SERVICE_ACCOUNT_KEY_FILE`);
 * on AWS (Stage 9) the same JSON from SSM, so parsing takes the text, not a path. Errors name fields only: the key
 * file is a credential and its contents are never echoed.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

export const ServiceAccountKey = z.object({
  type: z.literal('service_account'),
  client_email: z.email(),
  private_key: z.string().startsWith('-----BEGIN PRIVATE KEY-----'),
});
export type ServiceAccountKey = z.infer<typeof ServiceAccountKey>;

export class ServiceAccountKeyError extends Error {
  override readonly name = 'ServiceAccountKeyError';
}

export function parseServiceAccountKey(json: string): ServiceAccountKey {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new ServiceAccountKeyError('service-account key is not valid JSON');
  }
  const parsed = ServiceAccountKey.safeParse(value);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? 'key')))].join(', ');
    throw new ServiceAccountKeyError(`service-account key is missing or has invalid fields: ${fields}`);
  }
  return parsed.data;
}

/**
 * The key from config: the JSON itself on AWS (`GOOGLE_SERVICE_ACCOUNT_KEY_JSON`, from SSM), else the key file
 * (relative paths resolved against `baseDir`). Config validation already requires exactly one of them.
 */
export function loadServiceAccountKey(
  config: {
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE?: string | undefined;
    GOOGLE_SERVICE_ACCOUNT_KEY_JSON?: string | undefined;
  },
  baseDir?: string,
): ServiceAccountKey {
  if (config.GOOGLE_SERVICE_ACCOUNT_KEY_JSON !== undefined) {
    return parseServiceAccountKey(config.GOOGLE_SERVICE_ACCOUNT_KEY_JSON);
  }
  const file = config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE;
  if (file === undefined) {
    throw new ServiceAccountKeyError(
      'set GOOGLE_SERVICE_ACCOUNT_KEY_FILE (or, on AWS, GOOGLE_SERVICE_ACCOUNT_KEY_JSON); see docs/SETUP.md §2.7',
    );
  }
  return readServiceAccountKeyFile(baseDir === undefined || isAbsolute(file) ? file : resolve(baseDir, file));
}

export function readServiceAccountKeyFile(path: string): ServiceAccountKey {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'read error';
    throw new ServiceAccountKeyError(`cannot read GOOGLE_SERVICE_ACCOUNT_KEY_FILE (${code}); see docs/SETUP.md §2.7`);
  }
  return parseServiceAccountKey(text);
}
