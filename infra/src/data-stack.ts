/**
 * `BudgetHelper-Data`: what holds data, kept apart from the code so the App stack can be replaced freely (owner
 * decision D4). Tables from the shared definitions (`TABLES`, `toCreateTableInput`), so local and cloud tables never
 * drift apart, and the raw-email bucket. Both are retained if the stack is deleted, and the tables have deletion
 * protection: removing data takes a deliberate step outside CDK.
 */
import { AWS_PROD, TABLES, TABLE_KEYS, toCreateTableInput, type TableKey } from '@budget-helper/adapters';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnTable } from 'aws-cdk-lib/aws-dynamodb';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/** Objects `pnpm blobs:check` writes; they expire after a day. Never an email key (`emails/…`). */
export const BLOB_CHECK_PREFIX = AWS_PROD.blobCheckPrefix;

export interface DataStackProps extends StackProps {
  tablePrefix: string;
}

export class DataStack extends Stack {
  readonly tables: Readonly<Record<TableKey, CfnTable>>;
  readonly blobBucket: Bucket;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const tables = {} as Record<TableKey, CfnTable>;
    for (const key of TABLE_KEYS) {
      const input = toCreateTableInput(TABLES[key], props.tablePrefix);
      const table = new CfnTable(this, `Table${TABLES[key].name}`, {
        tableName: `${props.tablePrefix}${TABLES[key].name}`,
        billingMode: input.BillingMode ?? 'PAY_PER_REQUEST',
        attributeDefinitions: (input.AttributeDefinitions ?? []).map((a) => ({
          attributeName: a.AttributeName ?? '',
          attributeType: a.AttributeType ?? '',
        })),
        keySchema: (input.KeySchema ?? []).map((k) => ({
          attributeName: k.AttributeName ?? '',
          keyType: k.KeyType ?? '',
        })),
        ...(input.GlobalSecondaryIndexes !== undefined && {
          globalSecondaryIndexes: input.GlobalSecondaryIndexes.map((i) => ({
            indexName: i.IndexName ?? '',
            keySchema: (i.KeySchema ?? []).map((k) => ({
              attributeName: k.AttributeName ?? '',
              keyType: k.KeyType ?? '',
            })),
            projection: { projectionType: i.Projection?.ProjectionType ?? 'ALL' },
          })),
        }),
        // Encrypted at rest with the AWS-owned key (the default, free). Point-in-time recovery stays off (DEPLOY).
        deletionProtectionEnabled: true,
      });
      table.applyRemovalPolicy(RemovalPolicy.RETAIN);
      tables[key] = table;
    }
    this.tables = tables;

    this.blobBucket = new Bucket(this, 'RawEmails', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      // Raw emails never expire: "see the raw email" must keep working for old suggestions.
      lifecycleRules: [
        { id: 'abort-incomplete-uploads', abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { id: 'expire-checks', prefix: BLOB_CHECK_PREFIX, expiration: Duration.days(1) },
      ],
    });

    new CfnOutput(this, 'BlobBucketName', {
      description: 'BLOB_S3_BUCKET for .env.aws (used by pnpm blobs:check)',
      value: this.blobBucket.bucketName,
    });
  }
}
