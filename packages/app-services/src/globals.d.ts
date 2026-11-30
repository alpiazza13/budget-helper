/**
 * WHATWG `TextDecoder`, a global in Node and browsers. app-services compiles without DOM/Node types (`types: []`), so
 * the one piece it uses is declared here. Pure decoding, no I/O (it isn't in eslint.boundaries.js's IO_GLOBALS).
 * Used to read a stored email's text part for the "Add to budget" prefill.
 */
declare const TextDecoder: new () => { decode(input: Uint8Array): string };
