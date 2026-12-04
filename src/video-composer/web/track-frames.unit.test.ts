import { describe, expect, it } from 'vitest';

import { EAGER_FRAMES, READ_AHEAD, readAhead, SKIP, TrackStoppedError } from './track-frames';

/**
 * [readAhead] against a decoder that behaves the way mediabunny's does in Android System WebView 157: frames
 * are decoded ahead of whoever takes them, eight waiting at most, and at the end of the stretch the decoder is
 * flushed and closed, which spoils every frame still waiting - taken after that, it shows another frame's
 * picture. A run takes its frames slowly, following one while the next is read; it must still get none of them
 * spoilt.
 */
interface Frame {
  n: number;
  spoilt: boolean;
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** `count` frames decoded as described above, with what was asked of it: frames pulled, and whether it was let go. */
function decoded(count: number, failAt: number | null = null) {
  const waiting: Frame[] = [];
  const asked = { pulled: 0, letGo: false };
  let closed = false;
  let failed = false;
  let wake: (() => void) | null = null;
  const woken = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  void (async () => {
    for (let n = 0; n < count && !asked.letGo; n++) {
      while (waiting.length >= 8 && !asked.letGo) await pause(1);
      await pause(1);
      if (n === failAt) {
        failed = true;
        woken();
        return;
      }
      waiting.push({ n, spoilt: false });
      woken();
    }
    // The flush's own task comes after the last frame's: then the decoder is closed under what still waits.
    await pause(1);
    closed = true;
    for (const frame of waiting) frame.spoilt = true;
    woken();
  })();
  const frames: AsyncIterable<Frame> = {
    [Symbol.asyncIterator]: () => ({
      async next(): Promise<IteratorResult<Frame>> {
        while (waiting.length === 0 && !closed && !failed) await new Promise<void>(resolve => (wake = resolve));
        if (waiting.length === 0 && failed) throw new Error('the decoder failed');
        const frame = waiting.shift();
        if (!frame) return { done: true, value: undefined };
        asked.pulled++;
        return { done: false, value: frame };
      },
      async return(): Promise<IteratorResult<Frame>> {
        asked.letGo = true;
        return { done: true, value: undefined };
      },
    }),
  };
  return { frames, asked };
}

/** What a frame shows once it is taken: whatever its decoder has left it with at that moment. */
const takenAs = (count: number) => (frame: Frame) => ({ frame: { n: frame.n, spoilt: frame.spoilt }, near: count - 1 - frame.n <= EAGER_FRAMES });

describe('readAhead', () => {
  it('the hazard: a slow caller taking its frames from the decoder itself gets the last ones spoilt', async () => {
    const { frames } = decoded(120);
    const got: Frame[] = [];
    for await (const frame of frames) {
      got.push({ n: frame.n, spoilt: frame.spoilt });
      await pause(3);
    }
    expect(got).toHaveLength(120);
    expect(got.filter(frame => frame.spoilt).length).toBeGreaterThan(0);
    expect(got.slice(0, 100).some(frame => frame.spoilt)).toBe(false);
  });

  it('hands a slow caller every frame, in order, none spoilt', async () => {
    const { frames } = decoded(120);
    const got: Frame[] = [];
    for await (const frame of readAhead(frames, takenAs(120), new AbortController().signal)) {
      got.push(frame);
      await pause(3);
    }
    expect(got.map(frame => frame.n)).toEqual(Array.from({ length: 120 }, (_, n) => n));
    expect(got.filter(frame => frame.spoilt)).toEqual([]);
  });

  it('takes only a few ahead of the caller while the end is far off', async () => {
    const { frames, asked } = decoded(240);
    let most = 0;
    let had = 0;
    for await (const frame of readAhead(frames, takenAs(240), new AbortController().signal)) {
      had++;
      if (240 - 1 - frame.n > EAGER_FRAMES + 8) most = Math.max(most, asked.pulled - had);
      await pause(2);
    }
    expect(had).toBe(240);
    expect(most).toBeLessThanOrEqual(READ_AHEAD);
  });

  it('passes over what take skips and ends where take says the stretch does', async () => {
    const { frames, asked } = decoded(60);
    const take = (frame: Frame) => (frame.n < 5 ? SKIP : frame.n > 20 ? null : { frame: frame.n, near: false });
    const got: number[] = [];
    for await (const n of readAhead(frames, take, new AbortController().signal)) got.push(n);
    expect(got).toEqual(Array.from({ length: 16 }, (_, i) => i + 5));
    expect(asked.letGo).toBe(true);
  });

  it('lets go of the decoder when the caller lets go early, and takes nothing more', async () => {
    const { frames, asked } = decoded(240);
    let had = 0;
    for await (const _frame of readAhead(frames, takenAs(240), new AbortController().signal)) {
      if (++had === 10) break;
      await pause(2);
    }
    expect(asked.letGo).toBe(true);
    const pulled = asked.pulled;
    await pause(30);
    expect(asked.pulled).toBe(pulled);
    expect(pulled).toBeLessThanOrEqual(10 + READ_AHEAD);
  });

  it('hands over what it took before the decoder failed, then the failure', async () => {
    const { frames } = decoded(60, 7);
    const got: number[] = [];
    await expect(
      (async () => {
        for await (const frame of readAhead(frames, takenAs(60), new AbortController().signal)) got.push(frame.n);
      })(),
    ).rejects.toThrow('the decoder failed');
    expect(got).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('stops as a run stopped by its caller once the signal is aborted', async () => {
    const { frames, asked } = decoded(240);
    const stop = new AbortController();
    let had = 0;
    await expect(
      (async () => {
        for await (const _frame of readAhead(frames, takenAs(240), stop.signal)) {
          if (++had === 3) stop.abort();
        }
      })(),
    ).rejects.toBeInstanceOf(TrackStoppedError);
    expect(had).toBe(3);
    expect(asked.letGo).toBe(true);
  });
});
