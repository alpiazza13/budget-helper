import { resolve } from 'node:path';
import { ConfigError, isLocalEndpoint, loadDataConfig, type DataConfig } from '@budget-helper/adapters';
import { REPO_ROOT, readEnvFile } from './env-file.js';

/**
 * Read `--env <file>` (default `.env`) and validate it with `load` (one of the adapters' config loaders). Prints a
 * value-free error and exits on failure. Returns the env file's path too, for resolving relative paths in it.
 */
export function loadEnvConfigOrExit<T>(
  envFlag: string | undefined,
  load: (env: Record<string, string>) => T,
): { config: T; envPath: string } {
  const envPath = resolve(envFlag ?? resolve(REPO_ROOT, '.env'));
  const env = readEnvFile(envPath);
  if (!env) {
    console.error(`No env file at ${envPath}. Copy .env.example to .env and fill it in (docs/SETUP.md).`);
    process.exit(1);
  }
  try {
    return { config: load(env), envPath };
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }
}

/** The data config (AWS/DynamoDB/blob keys only) for the data CLIs; exits on failure (`loadEnvConfigOrExit`). */
export function loadDataEnvOrExit(envFlag: string | undefined): DataConfig {
  return loadEnvConfigOrExit(envFlag, loadDataConfig).config;
}

/** One line saying which tables a command is about to use. Table prefix and endpoint aren't private. */
export function describeTarget(config: DataConfig): string {
  const where = config.DYNAMODB_ENDPOINT ?? `AWS ${config.AWS_REGION}`;
  return `tables ${config.TABLE_PREFIX}* on ${where}`;
}

/** Table creation and reset are for DynamoDB Local only; AWS tables are managed by CDK (Stage 9). */
export function requireLocalEndpointOrExit(config: DataConfig, command: string): void {
  if (!isLocalEndpoint(config.DYNAMODB_ENDPOINT)) {
    console.error(
      `${command} only runs against DynamoDB Local (DYNAMODB_ENDPOINT on localhost). AWS tables are managed by CDK.`,
    );
    process.exit(1);
  }
}
