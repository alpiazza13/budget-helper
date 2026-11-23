/** AWS clients built from the data config. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { DataConfig } from './config.js';

/** DynamoDB Local accepts any credentials; fixed dummy ones mean local work never needs (or uses) an AWS profile. */
const LOCAL_CREDENTIALS = { accessKeyId: 'local', secretAccessKey: 'local' };

export interface DynamoOptions {
  region: string;
  /** DynamoDB Local URL; unset on AWS. */
  endpoint?: string;
  /**
   * Named AWS profile for CLIs run from a laptop against AWS. Config comes from an env file, not `process.env`, so the
   * SDK wouldn't see `AWS_PROFILE` on its own. Unset in Lambda (its role provides credentials).
   */
  profile?: string;
}

export function dynamoOptions(
  config: Pick<DataConfig, 'AWS_REGION' | 'DYNAMODB_ENDPOINT' | 'AWS_PROFILE'>,
): DynamoOptions {
  if (config.DYNAMODB_ENDPOINT !== undefined) return { region: config.AWS_REGION, endpoint: config.DYNAMODB_ENDPOINT };
  return config.AWS_PROFILE === undefined
    ? { region: config.AWS_REGION }
    : { region: config.AWS_REGION, profile: config.AWS_PROFILE };
}

export function createDynamoClient(options: DynamoOptions): DynamoDBClient {
  return new DynamoDBClient({
    region: options.region,
    ...(options.endpoint !== undefined && { endpoint: options.endpoint, credentials: LOCAL_CREDENTIALS }),
    ...(options.endpoint === undefined && options.profile !== undefined && { profile: options.profile }),
  });
}

/** Document client: plain JS values in and out; `undefined` attributes (optional fields) are dropped. */
export function createDocClient(client: DynamoDBClient): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
}

export function createS3Client(region: string, profile?: string): S3Client {
  return new S3Client({ region, ...(profile !== undefined && { profile }) });
}

/** True for an endpoint on this machine. Destructive and table-creating CLIs refuse anything else. */
export function isLocalEndpoint(endpoint: string | undefined): boolean {
  if (endpoint === undefined) return false;
  try {
    const host = new URL(endpoint).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}
