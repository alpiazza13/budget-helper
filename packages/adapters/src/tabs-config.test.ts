import { TABS } from '@budget-helper/domain';
import { describe, expect, it } from 'vitest';
import { CONFIG_KEYS, PRIVATE_KEYS } from './config.js';

describe('tab registry ↔ config', () => {
  it('every tab title comes from a known config key', () => {
    for (const tab of Object.values(TABS)) expect(CONFIG_KEYS).toContain(tab.titleEnv);
  });
  it('the partner tab title is private (ADR-0009)', () => {
    expect(PRIVATE_KEYS).toContain(TABS.partner_spending.titleEnv);
  });
});
