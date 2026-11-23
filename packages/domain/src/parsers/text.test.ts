import { describe, expect, it } from 'vitest';
import {
  bodyText,
  decodeEntities,
  htmlToText,
  monthNameDate,
  parseAddressList,
  parseMailbox,
  tidyLines,
} from './text.js';

describe('parseAddressList', () => {
  it('reads angle and bare addresses, lowercased, once each', () => {
    expect(parseAddressList('A <A@X.com>, b@y.com, "A again" <a@x.com>')).toEqual(['a@x.com', 'b@y.com']);
  });
  it('is not fooled by commas or @ inside quoted display names', () => {
    expect(parseAddressList('"Last, First (fake@evil.com)" <real@example.com>')).toEqual(['real@example.com']);
  });
  it('returns nothing for a missing or empty header', () => {
    expect(parseAddressList(undefined)).toEqual([]);
    expect(parseAddressList('undisclosed-recipients:;')).toEqual([]);
  });
});

describe('decodeEntities', () => {
  it('decodes numeric and common named references, leaving unknown ones', () => {
    expect(decodeEntities('A&amp;B &#36;12.00 &#x27;x&#39; &rsquo; &nbsp;&bogus;')).toBe("A&B $12.00 'x' ’  &bogus;");
  });
});

describe('htmlToText', () => {
  it('turns blocks into lines and drops styles, scripts and comments', () => {
    const html =
      '<html><head><style>p{color:red}</style><title>t</title></head><body><!-- c --><p>You paid <b>Pal</b></p>' +
      '<div>$12.00<br>Note</div><table><tr><td>Merchant:</td><td>JOES&nbsp;PIZZA</td></tr></table>' +
      '<script>alert(1)</script></body></html>';
    expect(htmlToText(html)).toBe('You paid Pal\n$12.00\nNote\nMerchant: JOES PIZZA');
  });
});

describe('tidyLines / bodyText', () => {
  it('collapses whitespace, zero-width characters and blank runs', () => {
    expect(tidyLines('  a \t b​ \r\n\n\n\n c d  ')).toBe('a b\n\nc d');
  });
  it('prefers the text part and falls back to the HTML', () => {
    expect(bodyText({ text: ' hi ', html: '<p>no</p>' })).toBe('hi');
    expect(bodyText({ text: '  \n ', html: '<p>yes</p>' })).toBe('yes');
    expect(bodyText({})).toBe('');
  });
});

describe('parseMailbox', () => {
  it('parses named, quoted and bare addresses (lowercased)', () => {
    expect(parseMailbox('Venmo <Venmo@Venmo.com>')).toEqual({ address: 'venmo@venmo.com', name: 'Venmo' });
    expect(parseMailbox('"First Last" <you@example.com>')).toEqual({ address: 'you@example.com', name: 'First Last' });
    expect(parseMailbox('<you@example.com>')).toEqual({ address: 'you@example.com' });
    expect(parseMailbox('you@example.com')).toEqual({ address: 'you@example.com' });
    expect(parseMailbox('not an address')).toBeUndefined();
  });
});

describe('monthNameDate', () => {
  it('reads Gmail and Apple Mail forwarded date lines, ignoring the time', () => {
    expect(monthNameDate('Mon, Nov 10, 2026 at 11:45 PM')).toEqual({ year: 2026, month: 11, day: 10 });
    expect(monthNameDate('November 3, 2026 at 9:15:32 PM EST')).toEqual({ year: 2026, month: 11, day: 3 });
    expect(monthNameDate('Sept. 9, 2026')).toEqual({ year: 2026, month: 9, day: 9 });
    expect(monthNameDate('11/10/2026')).toBeUndefined();
  });
});
