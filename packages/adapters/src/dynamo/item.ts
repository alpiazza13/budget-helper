/**
 * Stored-item helpers: every item carries `schemaVersion` and is validated with zod on write and on read
 * (ARCHITECTURE §4, ADR-0015). Errors carry the table, attribute paths and issue codes only, never values: items hold
 * email metadata and budget rows.
 */
import type { z } from 'zod';

export type Item = Record<string, unknown>;

/** A stored item has a `schemaVersion` this code doesn't read. Run `pnpm migrate`. */
export class SchemaVersionError extends Error {
  override readonly name = 'SchemaVersionError';
  constructor(
    readonly table: string,
    readonly found: unknown,
    readonly expected: number,
  ) {
    super(
      `${table} item has schemaVersion ${typeof found === 'number' ? String(found) : 'missing'}, expected ${String(expected)}; run \`pnpm migrate\``,
    );
  }
}

/** An item (or a record about to be written) failed validation. */
export class ItemValidationError extends Error {
  override readonly name = 'ItemValidationError';
  constructor(
    readonly table: string,
    readonly direction: 'read' | 'write',
    readonly issues: readonly string[],
  ) {
    super(`invalid ${table} item on ${direction}: ${issues.join('; ')}`);
  }
}

function describeIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.code}`);
}

/** Validate `record` and turn it into an item: the record plus its key attributes and `schemaVersion`. */
export function toItem<S extends z.ZodType>(
  table: string,
  schema: S,
  version: number,
  record: z.input<S>,
  keys: Item = {},
): Item {
  const result = schema.safeParse(record);
  if (!result.success) throw new ItemValidationError(table, 'write', describeIssues(result.error));
  return { ...(result.data as Item), ...keys, schemaVersion: version };
}

/** Check `schemaVersion`, drop the storage-only attributes in `extraAttrs`, and validate. */
export function fromItem<S extends z.ZodType>(
  table: string,
  schema: S,
  version: number,
  item: Item,
  extraAttrs: readonly string[] = [],
): z.output<S> {
  const { schemaVersion, ...rest } = item;
  if (schemaVersion !== version) throw new SchemaVersionError(table, schemaVersion, version);
  for (const a of extraAttrs) Reflect.deleteProperty(rest, a);
  const result = schema.safeParse(rest);
  if (!result.success) throw new ItemValidationError(table, 'read', describeIssues(result.error));
  return result.data;
}

/** Opaque page cursor: DynamoDB's `LastEvaluatedKey`, base64url JSON. */
export function encodeCursor(key: Item | undefined): string | undefined {
  return key ? Buffer.from(JSON.stringify(key)).toString('base64url') : undefined;
}

/**
 * Decode a cursor and check it against the index's key shape (`shape`), so a tampered cursor from an API client is
 * an `InvalidCursorError` (a 400) rather than a DynamoDB `ValidationException`.
 */
export function decodeCursor(cursor: string | undefined, shape: z.ZodType<Item>): Item | undefined {
  if (cursor === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  const result = shape.safeParse(value);
  if (!result.success) throw new InvalidCursorError();
  return result.data;
}

export class InvalidCursorError extends Error {
  override readonly name = 'InvalidCursorError';
  constructor() {
    super('invalid page cursor');
  }
}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export function pageSize(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(limit)));
}

/** True for the SDK error a failed `ConditionExpression` raises (also inside a transaction). */
export function isConditionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'ConditionalCheckFailedException') return true;
  if (error.name === 'TransactionCanceledException') {
    const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
    return reasons.some((r) => r.Code === 'ConditionalCheckFailed');
  }
  return false;
}
