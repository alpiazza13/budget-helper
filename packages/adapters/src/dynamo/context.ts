import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { TableNames } from './tables.js';

/** What every DynamoDB repository needs: a document client and this environment's table names. */
export interface DynamoContext {
  doc: DynamoDBDocumentClient;
  tables: TableNames;
}
