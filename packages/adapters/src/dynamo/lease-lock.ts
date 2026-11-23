import type { Clock, Lease, LockPort } from '@budget-helper/app-services';
import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { newId } from '../ids.js';
import type { DynamoContext } from './context.js';
import { isConditionFailure, toItem } from './item.js';

/** Lease items are written, never read back through `fromItem`: conditions compare `owner`/`expiresAt` directly. */
export const LEASE_SCHEMA_VERSION = 1;

/** `sync`, `migrate`, `sheet:spending`, … */
export const LockName = z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,99}$/, 'must be a lowercase lock name');

const LeaseItem = z.strictObject({ owner: z.string().min(1), expiresAt: z.number().int() });

const pkOf = (name: string) => `lock#${LockName.parse(name)}`;

function assertTtl(ttlMs: number) {
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be a positive integer');
}

/**
 * Leases in the Meta table (`lock#<name>`). Acquiring is one conditional put: it succeeds only if there is no lease or
 * the current one has expired, so two processes can never both hold it, and a crashed holder blocks others for at
 * most `ttlMs`. Each acquisition gets a fresh random owner id; renew and release only act on the caller's own lease.
 *
 * Expiry compares the caller's clock with the stored `expiresAt`, so it assumes hosts' clocks agree to well within a
 * TTL (true for NTP-synced machines and Lambda). Holders doing long work should `renew` before `expiresAt`.
 */
export class DynamoLeaseLock implements LockPort {
  constructor(
    private readonly ctx: DynamoContext,
    private readonly clock: Clock,
  ) {}

  private get table() {
    return this.ctx.tables.meta;
  }

  async acquire(name: string, ttlMs: number): Promise<Lease | undefined> {
    assertTtl(ttlMs);
    const now = this.clock.now().getTime();
    const lease: Lease = { name, owner: newId(), expiresAt: now + ttlMs };
    const item = toItem(
      'Meta',
      LeaseItem,
      LEASE_SCHEMA_VERSION,
      { owner: lease.owner, expiresAt: lease.expiresAt },
      {
        pk: pkOf(name),
      },
    );
    try {
      await this.ctx.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk) OR expiresAt <= :now',
          ExpressionAttributeValues: { ':now': now },
        }),
      );
      return lease;
    } catch (e) {
      if (isConditionFailure(e)) return undefined;
      throw e;
    }
  }

  async renew(lease: Lease, ttlMs: number): Promise<Lease | undefined> {
    assertTtl(ttlMs);
    const expiresAt = this.clock.now().getTime() + ttlMs;
    try {
      await this.ctx.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: pkOf(lease.name) },
          UpdateExpression: 'SET expiresAt = :e',
          ConditionExpression: '#o = :o',
          ExpressionAttributeNames: { '#o': 'owner' },
          ExpressionAttributeValues: { ':e': expiresAt, ':o': lease.owner },
        }),
      );
      return { ...lease, expiresAt };
    } catch (e) {
      if (isConditionFailure(e)) return undefined;
      throw e;
    }
  }

  async release(lease: Lease): Promise<boolean> {
    try {
      await this.ctx.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: pkOf(lease.name) },
          ConditionExpression: '#o = :o',
          ExpressionAttributeNames: { '#o': 'owner' },
          ExpressionAttributeValues: { ':o': lease.owner },
        }),
      );
      return true;
    } catch (e) {
      if (isConditionFailure(e)) return false;
      throw e;
    }
  }

  async forceRelease(name: string): Promise<boolean> {
    const out = await this.ctx.doc.send(
      new DeleteCommand({ TableName: this.table, Key: { pk: pkOf(name) }, ReturnValues: 'ALL_OLD' }),
    );
    return out.Attributes !== undefined;
  }
}
