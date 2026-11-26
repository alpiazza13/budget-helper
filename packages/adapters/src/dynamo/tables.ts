/**
 * DynamoDB table definitions (ARCHITECTURE §4): the single source for `pnpm db:create-tables` (DynamoDB Local) and,
 * from Stage 9, the CDK stack, so local and cloud tables never drift apart. Plain data, no SDK calls.
 *
 * All tables are on-demand ("PAY_PER_REQUEST") and every GSI projects all attributes.
 */
import type { CreateTableCommandInput } from '@aws-sdk/client-dynamodb';

export type AttrType = 'S' | 'N';

export interface KeyDef {
  name: string;
  type: AttrType;
}

export interface IndexDef {
  name: string;
  partitionKey: KeyDef;
  sortKey?: KeyDef;
}

export interface TableDef {
  /** Table name without the env prefix (`TABLE_PREFIX`). */
  name: string;
  partitionKey: KeyDef;
  sortKey?: KeyDef;
  indexes: readonly IndexDef[];
}

export const TABLES = {
  users: { name: 'Users', partitionKey: { name: 'email', type: 'S' }, indexes: [] },
  emails: {
    name: 'SourceEmails',
    partitionKey: { name: 'messageId', type: 'S' },
    indexes: [
      {
        name: 'byDisposition',
        partitionKey: { name: 'disposition', type: 'S' },
        sortKey: { name: 'internalDate', type: 'N' },
      },
      // Sparse: only emails still waiting in Needs attention. `waiting` (= the disposition) is derived by the repo on
      // every write and stripped on read (ADR-0024), so the list stays exact however many emails were dismissed.
      {
        name: 'byWaiting',
        partitionKey: { name: 'waiting', type: 'S' },
        sortKey: { name: 'internalDate', type: 'N' },
      },
    ],
  },
  suggestions: {
    name: 'Suggestions',
    partitionKey: { name: 'id', type: 'S' },
    indexes: [
      { name: 'byStatus', partitionKey: { name: 'status', type: 'S' }, sortKey: { name: 'createdAt', type: 'S' } },
      // Sparse: only suggestions with a dedupeKey (Venmo transfers) appear in it.
      { name: 'byDedupeKey', partitionKey: { name: 'dedupeKey', type: 'S' } },
    ],
  },
  interactions: {
    name: 'Interactions',
    partitionKey: { name: 'suggestionId', type: 'S' },
    // `<at>#<id>`: chronological, unique even for two actions in the same millisecond.
    sortKey: { name: 'sk', type: 'S' },
    indexes: [],
  },
  memory: {
    name: 'Memory',
    partitionKey: { name: 'key', type: 'S' },
    // `<at>#<suggestionId>`, so two approvals in the same millisecond don't overwrite each other.
    sortKey: { name: 'sk', type: 'S' },
    indexes: [],
  },
  rules: {
    name: 'ParsingRules',
    partitionKey: { name: 'ruleset', type: 'S' },
    // Zero-padded version (`000001`), so string order is version order.
    sortKey: { name: 'sk', type: 'S' },
    indexes: [],
  },
  meta: { name: 'Meta', partitionKey: { name: 'pk', type: 'S' }, indexes: [] },
} as const satisfies Record<string, TableDef>;

export type TableKey = keyof typeof TABLES;
export const TABLE_KEYS = Object.keys(TABLES) as TableKey[];

/** Full table names for one environment, e.g. `bh-dev-Users`. */
export type TableNames = Record<TableKey, string>;

export function tableNames(prefix: string): TableNames {
  return Object.fromEntries(TABLE_KEYS.map((k) => [k, `${prefix}${TABLES[k].name}`])) as TableNames;
}

function keySchema(pk: KeyDef, sk: KeyDef | undefined) {
  return [
    { AttributeName: pk.name, KeyType: 'HASH' as const },
    ...(sk ? [{ AttributeName: sk.name, KeyType: 'RANGE' as const }] : []),
  ];
}

/** Every key attribute of the table and its indexes, each once (throws if one is declared with two types). */
export function attributeDefinitions(def: TableDef): { AttributeName: string; AttributeType: AttrType }[] {
  const attrs = new Map<string, AttrType>();
  for (const k of [def.partitionKey, def.sortKey, ...def.indexes.flatMap((i) => [i.partitionKey, i.sortKey])]) {
    if (!k) continue;
    const seen = attrs.get(k.name);
    if (seen && seen !== k.type) throw new Error(`attribute ${k.name} has two types in ${def.name}`);
    attrs.set(k.name, k.type);
  }
  return [...attrs].map(([AttributeName, AttributeType]) => ({ AttributeName, AttributeType }));
}

/** The GSI definition DynamoDB expects, for `CreateTable` and `UpdateTable`. */
export function toIndexInput(i: IndexDef) {
  return {
    IndexName: i.name,
    KeySchema: keySchema(i.partitionKey, i.sortKey),
    Projection: { ProjectionType: 'ALL' as const },
  };
}

/** The `CreateTable` request for `def` under `prefix`. */
export function toCreateTableInput(def: TableDef, prefix: string): CreateTableCommandInput {
  return {
    TableName: `${prefix}${def.name}`,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: attributeDefinitions(def),
    KeySchema: keySchema(def.partitionKey, def.sortKey),
    ...(def.indexes.length > 0 && { GlobalSecondaryIndexes: def.indexes.map(toIndexInput) }),
  };
}
