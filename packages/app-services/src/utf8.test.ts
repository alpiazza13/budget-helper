import { describe, expect, it } from 'vitest';
import { decodeUtf8 } from './utf8.js';

// Byte arrays written out by hand: app-services has no DOM/Node types, so no TextEncoder/TextDecoder here.
const bytes = (...b: number[]) => new Uint8Array(b);

describe('decodeUtf8', () => {
  it.each([
    [bytes(), ''],
    [bytes(0x24, 0x34, 0x35, 0x2e, 0x30, 0x30), '$45.00'],
    [bytes(0x63, 0x61, 0x66, 0xc3, 0xa9), 'café'],
    [bytes(0xe2, 0x80, 0x93, 0x20, 0xc2, 0xbd), '– ½'],
    [bytes(0xef, 0xbc, 0x84, 0xef, 0xbc, 0x94), '＄４'],
    [bytes(0xf0, 0x9f, 0x98, 0x80), '😀'],
  ])('decodes %j', (input, expected) => {
    expect(decodeUtf8(input)).toBe(expected);
  });

  // Expected values are what WHATWG's TextDecoder gives (checked in Node).
  it.each([
    [bytes(0xff), '�'],
    [bytes(0xc3), '�'],
    [bytes(0xe2, 0x82), '�'],
    [bytes(0xc0, 0xaf), '��'],
    [bytes(0xed, 0xa0, 0x80), '���'],
    [bytes(0xe0, 0x80, 0x80), '���'],
    [bytes(0xf4, 0x90, 0x80, 0x80), '����'],
    [bytes(0x41, 0x80, 0x42), 'A�B'],
    [bytes(0xe2, 0x82, 0x41), '�A'],
  ])('replaces the invalid sequence %j', (input, expected) => {
    expect(decodeUtf8(input)).toBe(expected);
  });
});
