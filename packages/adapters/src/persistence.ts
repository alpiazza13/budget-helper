/** Wires the persistence adapters for one environment from the data config. */
import type {
  BlobPort,
  Clock,
  EmailsRepo,
  InteractionsRepo,
  LockPort,
  MemoryRepo,
  MetaRepo,
  RulesRepo,
  SuggestionsRepo,
  UsersRepo,
} from '@budget-helper/app-services';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createDocClient, createDynamoClient, createS3Client, dynamoOptions } from './aws.js';
import { FsBlobStore } from './blob/fs-blob-store.js';
import { S3BlobStore } from './blob/s3-blob-store.js';
import type { DataConfig } from './config.js';
import type { DynamoContext } from './dynamo/context.js';
import { DynamoEmailsRepo } from './dynamo/emails-repo.js';
import { DynamoInteractionsRepo } from './dynamo/interactions-repo.js';
import { DynamoLeaseLock } from './dynamo/lease-lock.js';
import { DynamoMemoryRepo } from './dynamo/memory-repo.js';
import { DynamoMetaRepo } from './dynamo/meta-repo.js';
import { DynamoRulesRepo } from './dynamo/rules-repo.js';
import { DynamoSuggestionsRepo } from './dynamo/suggestions-repo.js';
import { tableNames } from './dynamo/tables.js';
import { DynamoUsersRepo } from './dynamo/users-repo.js';
import { systemClock } from './ids.js';

export interface Repos {
  users: UsersRepo;
  emails: EmailsRepo;
  suggestions: SuggestionsRepo;
  interactions: InteractionsRepo;
  memory: MemoryRepo;
  rules: RulesRepo;
  meta: MetaRepo;
  lock: LockPort;
}

export function createRepos(ctx: DynamoContext, clock: Clock = systemClock): Repos {
  return {
    users: new DynamoUsersRepo(ctx),
    emails: new DynamoEmailsRepo(ctx),
    suggestions: new DynamoSuggestionsRepo(ctx),
    interactions: new DynamoInteractionsRepo(ctx),
    memory: new DynamoMemoryRepo(ctx),
    rules: new DynamoRulesRepo(ctx),
    meta: new DynamoMetaRepo(ctx),
    lock: new DynamoLeaseLock(ctx, clock),
  };
}

export interface Persistence extends Repos {
  /** The low-level client, for table admin and migrations. */
  client: DynamoDBClient;
  ctx: DynamoContext;
}

export function createPersistence(config: DataConfig, clock: Clock = systemClock): Persistence {
  const client = createDynamoClient(dynamoOptions(config));
  const ctx: DynamoContext = { doc: createDocClient(client), tables: tableNames(config.TABLE_PREFIX) };
  return { client, ctx, ...createRepos(ctx, clock) };
}

export function createBlobStore(config: DataConfig): BlobPort {
  if (config.BLOB_STORE === 'fs') {
    if (config.BLOB_FS_DIR === undefined) throw new Error('BLOB_FS_DIR is required when BLOB_STORE=fs');
    return new FsBlobStore(config.BLOB_FS_DIR);
  }
  if (config.BLOB_S3_BUCKET === undefined) throw new Error('BLOB_S3_BUCKET is required when BLOB_STORE=s3');
  return new S3BlobStore(createS3Client(config.AWS_REGION, config.AWS_PROFILE), config.BLOB_S3_BUCKET);
}
