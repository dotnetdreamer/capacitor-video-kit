import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dropKeptExcept, hasKept, keepFile, keptFilesThread, readKept, sha256Hex } from './kept-files';

/*
 * Files fetched once and kept, against a real browser: the fetch, the hash and IndexedDB, none of which
 * the mock DOM has. The files are a few bytes made here and served as `blob:` URLs.
 */

const urls: string[] = [];

/** `text` as a file somebody serves: its URL, and what it hashes to. */
async function served(text: string): Promise<{ url: string; sha256: string }> {
  const bytes = new TextEncoder().encode(text);
  const url = URL.createObjectURL(new Blob([bytes]));
  urls.push(url);
  return { url, sha256: await sha256Hex(bytes.buffer as ArrayBuffer) };
}

beforeEach(() => dropKeptExcept([]));
afterEach(() => {
  for (const url of urls.splice(0)) URL.revokeObjectURL(url);
});

describe('a file kept on the device', () => {
  it('is fetched, kept, and read back as the type it is asked for as', async () => {
    const file = await served('export const answer = 42;');
    expect(await hasKept([file.sha256])).toBe(false);
    await keepFile(file);
    expect(await hasKept([file.sha256])).toBe(true);
    const kept = await readKept(file.sha256, 'text/javascript');
    expect(kept?.type).toBe('text/javascript');
    expect(await kept!.text()).toBe('export const answer = 42;');
  });

  it("is fetched and read on a thread of its own, not the page's", async () => {
    const file = await served('twelve megabytes, in the real thing');
    await keepFile(file);
    expect(keptFilesThread()).toBe('worker');
    await readKept(file.sha256, 'text/plain');
    expect(keptFilesThread()).toBe('worker');
  });

  it("is not fetched where no worker can be made: the page's own thread is not what fetches it", async () => {
    const file = await served('no worker here');
    const kept = await served('kept by a page that had one');
    await keepFile(kept);
    vi.stubGlobal('Worker', undefined);
    vi.resetModules();
    try {
      // The module again, as a page that never had a worker finds it.
      const page = await import('./kept-files');
      await expect(page.keepFile(file)).rejects.toThrow('no thread of its own');
      expect(await page.hasKept([file.sha256])).toBe(false);
      // What is on the device already is still read there, on the page's thread: that is how it gets used.
      expect(await (await page.readKept(kept.sha256, 'text/plain'))!.text()).toBe('kept by a page that had one');
      expect(page.keptFilesThread()).toBe('page');
      // And a file that is kept already asks nothing of any thread.
      await expect(page.keepFile(kept)).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('is not fetched again once it is kept', async () => {
    const file = await served('kept once');
    await keepFile(file);
    // Gone from where it was served: a second fetch would fail.
    URL.revokeObjectURL(file.url);
    await expect(keepFile(file)).resolves.toBeUndefined();
    expect(await (await readKept(file.sha256, 'text/plain'))!.text()).toBe('kept once');
  });

  it('is not kept when it is not the file it should be', async () => {
    const real = await served('the runtime the kit was built against');
    const other = await served('something else served under its name');
    await expect(keepFile({ url: other.url, sha256: real.sha256 })).rejects.toThrow('is not the file it should be');
    expect(await hasKept([real.sha256])).toBe(false);
    expect(await hasKept([other.sha256])).toBe(false);
    expect(await readKept(real.sha256, 'text/plain')).toBeNull();
  });

  it('is not kept when it cannot be fetched, and the reason is said', async () => {
    const file = await served('never reached');
    URL.revokeObjectURL(file.url);
    await expect(keepFile(file)).rejects.toThrow();
    expect(await hasKept([file.sha256])).toBe(false);
  });

  it('is kept whole or not at all: all of a set, or the set is not there', async () => {
    const a = await served('a');
    const b = await served('b');
    await keepFile(a);
    expect(await hasKept([a.sha256, b.sha256])).toBe(false);
    await keepFile(b);
    expect(await hasKept([a.sha256, b.sha256])).toBe(true);
  });

  it('is forgotten when a newer version of the kit has no use for it', async () => {
    const old = await served('last version');
    const current = await served('this version');
    await keepFile(old);
    await keepFile(current);
    await dropKeptExcept([current.sha256]);
    expect(await hasKept([old.sha256])).toBe(false);
    expect(await hasKept([current.sha256])).toBe(true);
  });

  // Last, since it leaves the page without a worker for a while.
  it('is not fetched by a page whose worker will not start, and is fetched once one will', async () => {
    const file = await served('a worker that never speaks');
    // Past the five seconds an idle worker is kept for, so the next one asked for is a new one.
    await new Promise(resolve => setTimeout(resolve, 5500));
    // A worker that is made and never says it is up, nor anything else.
    class Silent {
      onmessage: unknown = null;
      onerror: unknown = null;
      postMessage(): void {}
      terminate(): void {}
    }
    vi.stubGlobal('Worker', Silent);
    const started = performance.now();
    try {
      await expect(keepFile(file)).rejects.toThrow('no thread of its own');
    } finally {
      vi.unstubAllGlobals();
    }
    // Given the three seconds a slow start is allowed, and no longer than a moment more.
    expect(performance.now() - started).toBeGreaterThan(2900);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(await hasKept([file.sha256])).toBe(false);
    // Not tried again straight away: nothing is fetched meanwhile, on any thread.
    await expect(keepFile(file)).rejects.toThrow('no thread of its own');
    // A minute on, a worker is tried again, and the file is fetched on it.
    const now = performance.now.bind(performance);
    const later = vi.spyOn(performance, 'now').mockImplementation(() => now() + 61_000);
    try {
      await keepFile(file);
    } finally {
      later.mockRestore();
    }
    expect(keptFilesThread()).toBe('worker');
    expect(await hasKept([file.sha256])).toBe(true);
  }, 30_000);
});
