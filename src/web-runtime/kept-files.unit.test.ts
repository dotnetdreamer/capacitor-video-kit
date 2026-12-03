import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { sha256Hex, sha256Slowly } from './kept-files';

/*
 * The hash a kept file is held to. Storing and fetching need a real browser (`kept-files.cmp.test.ts`);
 * what is checked here is that both ways of working the hash out - the platform's, and the page's own for
 * a WebView without one - give SHA-256.
 */

const hex = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** Bytes that are not all alike, `length` of them. */
function noise(length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = 0x9e3779b9;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

describe('sha256Slowly', () => {
  it("is SHA-256, by the standard's own examples", async () => {
    expect(hex(await sha256Slowly(text('')))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hex(await sha256Slowly(text('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hex(await sha256Slowly(text('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });

  it("agrees with the platform at every length round a block's edge, where the padding changes shape", async () => {
    for (const length of [1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
      const bytes = noise(length);
      expect(hex(await sha256Slowly(bytes)), `length ${length}`).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
  });

  it('agrees with the platform over a file long enough to be worked out in slices', async () => {
    const bytes = noise(600_000);
    expect(hex(await sha256Slowly(bytes))).toBe(createHash('sha256').update(bytes).digest('hex'));
  });
});

describe('sha256Hex', () => {
  it('is the hash as lowercase hex', async () => {
    const bytes = text('abc');
    expect(await sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
