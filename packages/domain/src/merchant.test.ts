import { describe, expect, it } from 'vitest';
import { normalizeMerchant } from './merchant.js';

describe('normalizeMerchant', () => {
  it.each([
    // processor prefixes
    ['SQ *BLUE BOTTLE COFFEE', 'blue bottle coffee'],
    ['SQ*BLUE BOTTLE COFFEE', 'blue bottle coffee'],
    ['TST* Joe’s Pizza', 'joes pizza'],
    ['TST*JOES PIZZA', 'joes pizza'],
    ['PAYPAL *SPOTIFY', 'spotify'],
    ['PP*SPOTIFY', 'spotify'],
    ['SP * ALLBIRDS', 'allbirds'],
    ['PAYPAL *SQ *CORNER SHOP', 'corner shop'],
    // store numbers
    ['WALGREENS #1234', 'walgreens'],
    ['WALGREENS STORE 1234', 'walgreens'],
    ['Trader Joe’s #552 Brooklyn', 'trader joes'],
    ['DUANE READE NO. 14', 'duane reade'],
    ['CVS/PHARMACY 01234', 'cvs pharmacy'],
    ['7ELEVEN 12345', '7eleven'], // the first word is never dropped
    // numbers that are part of the name are kept
    ['21st Amendment Brewery', '21st amendment brewery'],
    ['42nd Street Deli', '42nd street deli'],
    ['Forever 21', 'forever 21'],
    ['STUDIO 54', 'studio 54'],
    ['PIER 1 IMPORTS', 'pier 1 imports'],
    ['7-ELEVEN 34012', '7 eleven'],
    // reference suffixes and domains
    ['AMAZON.COM*AB12CD3EF', 'amazon'],
    ['Amazon.com', 'amazon'],
    ['AMZN Mktp US*2K4AB12', 'amzn mktp us'],
    ['www.etsy.com', 'etsy'],
    ['UBER *EATS', 'uber eats'],
    ['UBER *TRIP HELP.UBER.COM', 'uber trip help uber'],
    // case, accents, punctuation, whitespace
    ['Café Grumpy', 'cafe grumpy'],
    ["  TRADER   JOE'S  ", 'trader joes'],
    ['Barnes & Noble', 'barnes and noble'],
    ['B&H PHOTO', 'b and h photo'],
    ["MCDONALD'S F12345", 'mcdonalds'],
    ['1-800-FLOWERS.COM', '1 800 flowers'],
    // names that merely start like a prefix are untouched
    ['SPOTIFY USA', 'spotify usa'],
    ['INNOVATION BAKERY', 'innovation bakery'],
    ['DDS DENTAL', 'dds dental'],
    // degenerate input
    ['', ''],
    ['   ', ''],
    ['#123', ''],
  ])('%j → %j', (raw, expected) => {
    expect(normalizeMerchant(raw)).toBe(expected);
  });

  it('gives the same key for the same merchant in different alert styles', () => {
    const keys = ['SQ *BLUE BOTTLE COFFEE #12', 'Blue Bottle Coffee', 'BLUE BOTTLE COFFEE 0042'].map(normalizeMerchant);
    expect(new Set(keys).size).toBe(1);
  });

  it('is idempotent', () => {
    for (const raw of ['SQ *BLUE BOTTLE #12', 'AMAZON.COM*AB12CD', 'Café & Bar', 'TST* Joe’s', '7-ELEVEN 34012']) {
      const once = normalizeMerchant(raw);
      expect(normalizeMerchant(once)).toBe(once);
    }
  });
});
