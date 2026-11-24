import { describe, expect, it } from 'vitest';
import { bedrockProfileOf } from './sync-wiring.js';

describe('bedrockProfileOf', () => {
  it('prefers the Bedrock-only profile (the kill-switch role), then AWS_PROFILE', () => {
    expect(bedrockProfileOf({ BEDROCK_AWS_PROFILE: 'bedrock-role', AWS_PROFILE: 'admin' })).toBe('bedrock-role');
    expect(bedrockProfileOf({ AWS_PROFILE: 'admin' })).toBe('admin');
    expect(bedrockProfileOf({})).toBeUndefined();
  });
});
