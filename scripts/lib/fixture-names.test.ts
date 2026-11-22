import { describe, expect, it } from 'vitest';
import { fixtureName, parseFixtureNames } from './fixture-names.js';

describe('parseFixtureNames', () => {
  it('parses id => name lines, ignoring comments and blanks', () => {
    const names = parseFixtureNames(
      '# venmo\n1A1C754B00059D83 => direct-request\n\n1a1ab9d266b77073 => direct-statement\n',
    );
    expect([...names]).toEqual([
      ['1a1c754b00059d83', 'direct-request'],
      ['1a1ab9d266b77073', 'direct-statement'],
    ]);
  });

  it('rejects malformed lines and duplicates by line number only', () => {
    expect(() => parseFixtureNames('abc => Not Valid')).toThrow(/^names\.txt line 1: expected/);
    expect(() => parseFixtureNames('abc')).toThrow(/line 1/);
    expect(() => parseFixtureNames('a1 => x\na1 => y')).toThrow(/line 2: duplicate Gmail ID/);
    expect(() => parseFixtureNames('a1 => x\nb2 => x')).toThrow(/line 2: duplicate case name/);
  });
});

describe('fixtureName', () => {
  const names = parseFixtureNames('1a1c754b00059d83 => direct-request');
  it('uses the case name and <group>-<case> id when mapped', () => {
    expect(fixtureName('venmo', '1a1c754b00059d83', names)).toEqual({
      folder: 'direct-request',
      id: 'venmo-direct-request',
      mapped: true,
    });
  });
  it('falls back to the Gmail ID when not mapped', () => {
    expect(fixtureName('venmo', '1a1ffd87a0bb9147', names)).toEqual({
      folder: '1a1ffd87a0bb9147',
      id: '1a1ffd87a0bb9147',
      mapped: false,
    });
  });
});
