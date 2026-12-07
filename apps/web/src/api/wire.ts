/**
 * Operations as the API's request body types them. The contracts' zod types allow `period: undefined` (an optional,
 * transformed field), while the generated body types say `period?: string`; with `exactOptionalPropertyTypes` the two
 * differ, so blank optional fields are dropped here instead of cast away.
 */
import type { paths } from '@budget-helper/api-client';
import type { Operation } from '@budget-helper/contracts';

type ApproveBody = NonNullable<
  paths['/api/suggestions/{id}/approve']['post']['requestBody']
>['content']['application/json'];
export type WireOperation = NonNullable<ApproveBody['operations']>[number];

export function toWire(op: Operation): WireOperation {
  if (op.type === 'adjust') {
    // The server keeps each adjust's stored row (only pick-row sets one), so the row isn't sent.
    return { type: 'adjust', tabKey: op.tabKey, deltaCents: op.deltaCents };
  }
  if (op.tabKey === 'calcio') {
    const { period, ...row } = op.row;
    return { type: 'append', tabKey: 'calcio', row: { ...row, ...(period === undefined ? {} : { period }) } };
  }
  if (op.tabKey === 'mfa_money') {
    const { notes, ...row } = op.row;
    return { type: 'append', tabKey: 'mfa_money', row: { ...row, ...(notes === undefined ? {} : { notes }) } };
  }
  const { period, ...row } = op.row;
  return { type: 'append', tabKey: op.tabKey, row: { ...row, ...(period === undefined ? {} : { period }) } };
}
