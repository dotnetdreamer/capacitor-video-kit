import { describe, expect, it } from 'vitest';

import type { FaceFinder, FaceRegion, FoundFace } from '../editor/face-follow';
import type { LumaFrame } from '../editor/object-tracker';
import { TRACK_EDGE, TrackStoppedError, type TrackFrame, type TrackFrameSource } from '../video-composer/web/track-frames';

import { CARRY_MS, GONE_MS, SceneWatch, faceLook } from '../editor/face-follow';

import { faceEdge, runTrack, type TrackRunRequest } from './track-session';

/*
 * A run handed a face finder: a box that is on a face is followed as the face, and ends where the face
 * does. The footage is made up - a face, a textured square of its own pattern, walking across a noisy
 * background, and after a cut a shot with nobody in it - and so is the finder, which reads where the face
 * was drawn rather than the frame. The box tracker under it is the real one.
 */

const W = 160;
const H = 240;
const STEP = 1000 / 30;
const SIZE = 30;

function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function noise(x: number, y: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const top = hash(x0, y0, seed) + (hash(x0 + 1, y0, seed) - hash(x0, y0, seed)) * fx;
  const bottom = hash(x0, y0 + 1, seed) + (hash(x0 + 1, y0 + 1, seed) - hash(x0, y0 + 1, seed)) * fx;
  return top + (bottom - top) * fy;
}

/**
 * Where the face's middle is at `t` ms, in the frame's pixels, which shot it is in where that is not the
 * first, and whose face it is where it is not the usual one; null in the shot with nobody in it.
 */
type Walk = (t: number) => { x: number; y: number; shot?: number; who?: number } | null;

const FACES = new WeakMap<object, { x: number; y: number; t: number } | null>();

function render(t: number, walk: Walk): Uint8Array {
  const at = walk(t);
  const shot = at ? (at.shot ?? 1) : 2;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = 30 + 190 * noise(x / 40, y / 40, shot) + 20 * noise(x / 5, y / 5, shot + 7);
      if (at) {
        const u = (x + 0.5 - at.x) / SIZE;
        const w = (y + 0.5 - at.y) / SIZE;
        if (Math.abs(u) <= 0.5 && Math.abs(w) <= 0.5) v = 20 + 215 * noise((u + 0.5) * 6, (w + 0.5) * 6, 101 + (at.who ?? 0));
      }
      out[y * W + x] = Math.min(255, Math.max(0, v));
    }
  }
  FACES.set(out, at ? { ...at, t } : null);
  return out;
}

function footage(walk: Walk, durationMs = 6000) {
  const asked: (number | undefined)[] = [];
  let read = 0;
  const source: TrackFrameSource = {
    width: W,
    height: H,
    aspect: W / H,
    durationMs,
    async *frames(fromMs: number, toMs: number, signal: AbortSignal): AsyncGenerator<TrackFrame> {
      for (let k = Math.floor(fromMs / STEP + 1e-9); k * STEP <= toMs + 1e-9; k++) {
        if (signal.aborted) throw new TrackStoppedError('stopped');
        read++;
        yield { timeMs: k * STEP, luma: render(k * STEP, walk) };
      }
    },
    close() {},
  };
  return {
    open: async (_uri: string, maxEdge?: number) => {
      asked.push(maxEdge);
      return source;
    },
    asked,
    read: () => read,
  };
}

/**
 * A finder that sees the face wherever it was drawn, when the square it is shown has it and it fills enough
 * of it - on the frames `sees` says it does: a face turned away is still drawn, and no longer found.
 */
function finder(sees: (t: number) => boolean = () => true): FaceFinder & { calls: number } {
  return {
    calls: 0,
    find(frame: LumaFrame, region: FaceRegion): FoundFace[] {
      this.calls++;
      const at = FACES.get(frame.data as object);
      if (!at || !sees(at.t) || Math.abs(at.x - region.cx) > region.side / 2 || Math.abs(at.y - region.cy) > region.side / 2) return [];
      if (SIZE < 0.1 * region.side || SIZE > 0.9 * region.side) return [];
      return [
        {
          cx: at.x,
          cy: at.y,
          w: SIZE,
          h: SIZE,
          score: 0.9,
          eyes: [
            { x: at.x - 0.2 * SIZE, y: at.y - 0.12 * SIZE },
            { x: at.x + 0.2 * SIZE, y: at.y - 0.12 * SIZE },
          ],
        },
      ];
    },
  };
}

/**
 * [finder], which also sees somebody else's face `dx` pixels to the right of the one that is drawn - the two
 * overlap - as sure of it as `score`; and, with `own` false, does not see the drawn one at all.
 */
function crowded(dx: number, score: number, own = true): FaceFinder {
  const real = finder();
  return {
    find(frame: LumaFrame, region: FaceRegion): FoundFace[] {
      const seen = real.find(frame, region);
      const at = FACES.get(frame.data as object);
      if (!at || seen.length === 0) return seen;
      const other: FoundFace = {
        cx: at.x + dx,
        cy: at.y,
        w: SIZE,
        h: SIZE,
        score,
        eyes: [
          { x: at.x + dx - 0.2 * SIZE, y: at.y - 0.12 * SIZE },
          { x: at.x + dx + 0.2 * SIZE, y: at.y - 0.12 * SIZE },
        ],
      };
      return own ? [other, ...seen] : [other];
    },
  };
}

/**
 * [finder], which sees the drawn face - unless `own` is false - and beside it whatever `others` say: each a
 * face `dx` pixels to the right of the drawn one's middle, `size` pixels across, as sure as `score`.
 */
function among(others: { dx: number; size: number; score: number }[], own = true): FaceFinder {
  const real = finder();
  return {
    find(frame: LumaFrame, region: FaceRegion): FoundFace[] {
      const at = FACES.get(frame.data as object);
      if (!at) return [];
      const extra = others
        .filter(o => Math.abs(at.x + o.dx - region.cx) <= region.side / 2 && Math.abs(at.y - region.cy) <= region.side / 2)
        .filter(o => o.size >= 0.1 * region.side && o.size <= 0.9 * region.side)
        .map(o => ({
          cx: at.x + o.dx,
          cy: at.y,
          w: o.size,
          h: o.size,
          score: o.score,
          eyes: [
            { x: at.x + o.dx - 0.2 * o.size, y: at.y - 0.12 * o.size },
            { x: at.x + o.dx + 0.2 * o.size, y: at.y - 0.12 * o.size },
          ] as [{ x: number; y: number }, { x: number; y: number }],
        }));
      return own ? [...extra, ...real.find(frame, region)] : extra;
    },
  };
}

/** Walking right a pixel a frame from (50, 100), for as long as the shot lasts. */
const walking =
  (untilMs = Infinity): Walk =>
  t =>
    t < untilMs ? { x: 50 + t / STEP, y: 100 } : null;

function request(over: Partial<TrackRunRequest> = {}): TrackRunRequest {
  return {
    uri: 'made-up',
    clipId: 'a',
    clipKey: 'a',
    anchorMs: 1000,
    box: { cx: 80 / W, cy: 100 / H, w: SIZE / W, h: SIZE / H },
    fromMs: 0,
    toMs: 2000,
    direction: 'both',
    ...over,
  };
}

const nobody = new AbortController().signal;

/** A run started on the face at 0.3 s, where it is nine pixels into its walk. */
const early = { anchorMs: 300, box: { cx: 59 / W, cy: 100 / H, w: SIZE / W, h: SIZE / H } };

describe('a run with a face finder', () => {
  it('follows a box put on a face as the face, both ways, and says so', async () => {
    const made = footage(walking());
    const { result } = await runTrack(request({ faces: finder() }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    // The face's own box, as the finder drew it.
    expect(result!.box.w).toBeCloseTo(SIZE / W, 4);
    expect(result!.box.h).toBeCloseTo(SIZE / H, 4);
    expect(result!.atMs[0]).toBe(0);
    expect(result!.atMs.at(-1)).toBe(2000);
    expect(result!.lost).toEqual([]);
    result!.atMs.forEach((t, i) => {
      expect(result!.x[i]! * W).toBeCloseTo(50 + t / STEP, 0);
      expect(result!.y[i]! * H).toBeCloseTo(100, 0);
      expect(result!.scale[i]).toBeCloseTo(1, 1);
      expect(result!.turn[i]).toBeCloseTo(0, 1);
    });
  });

  it('ends where the face does, and keeps only the part it was there for', async () => {
    const made = footage(walking(1500));
    const { result } = await runTrack(request({ toMs: 5500, faces: finder() }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    // The last frame of the shot the face is in, not the end of the stretch asked for.
    expect(result!.atMs.at(-1)).toBe(Math.round(44 * STEP));
    expect(result!.lost).toEqual([]);
    // And it stopped reading a second and a half past the cut: far short of the four seconds left.
    expect(made.read()).toBeLessThan(140);
  });

  it('ends a third of a second after the finder last saw the face, however long the box tracker holds on after it', async () => {
    // The face is there for the whole clip, so the tracker never loses its box. The finder last sees it at 0.9 s.
    const made = footage(walking(), 6000);
    const { result } = await runTrack(request({ ...early, toMs: 5500, faces: finder(t => t < 900) }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    expect(result?.glimpse).toBeUndefined();
    expect(result!.atMs[0]).toBe(0);
    // The finder is asked every other frame from the one the run starts on, so its own last sighting is the
    // frame at 0.833 s. The path runs on from there for as long as the tracker's word alone is kept, and no further.
    const lastSeen = 25 * STEP;
    expect(result!.atMs.at(-1)).toBeGreaterThan(lastSeen + CARRY_MS - 2 * STEP);
    expect(result!.atMs.at(-1)).toBeLessThanOrEqual(Math.round(lastSeen + CARRY_MS));
    expect(result!.lost).toEqual([]);
    // And the run gave up a second and a half on, not at the end of the stretch four seconds later.
    const forward = (900 + GONE_MS - 300) / STEP;
    expect(made.read()).toBeLessThan(forward + 300 / STEP + 12);
  });

  it('keeps the frames the tracker carried the face through, once the finder sees it again where they led', async () => {
    const made = footage(walking());
    const { result } = await runTrack(request({ ...early, faces: finder(t => t < 900 || t > 1500) }), () => undefined, nobody, made.open);
    expect(result!.atMs[0]).toBe(0);
    expect(result!.atMs.at(-1)).toBe(2000);
    expect(result!.lost).toEqual([]);
    // Followed all the way, and less sure of the stretch nobody saw the face in.
    result!.atMs.forEach((t, i) => expect(result!.x[i]! * W).toBeCloseTo(50 + t / STEP, 0));
    const at = (ms: number) => result!.sure[result!.atMs.findIndex(t => t >= ms)]!;
    expect(at(1200)).toBeLessThanOrEqual(60);
    expect(at(600)).toBeGreaterThan(90);
    expect(at(1800)).toBeGreaterThan(90);
  });

  it('has a single frame to show for a face the finder saw on that frame alone', async () => {
    const made = footage(walking());
    const anchor = 30 * STEP;
    const { result } = await runTrack(request({ anchorMs: anchor, faces: finder(t => Math.abs(t - anchor) < 1) }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    // Said to be a glimpse, for the caller not to keep: one sighting, and a third of a second either side of it
    // that the tracker carried.
    expect(result!.glimpse).toBe(true);
    expect(result!.atMs).toContain(Math.round(anchor));
    expect(result!.atMs.at(-1)! - result!.atMs[0]!).toBeLessThanOrEqual(2 * CARRY_MS + 2 * STEP + 1);
  });

  it('does not run on into the next shot, or back into the one before, for as long as it keeps the tracker', async () => {
    // The face is in the picture from 0.5 s to 1.5 s, with a cut at either end, and the finder sees it only from 0.75 s to 1.25 s.
    const made = footage(t => (t >= 500 && t < 1500 ? { x: 50 + t / STEP, y: 100 } : null), 3000);
    const { result } = await runTrack(request({ toMs: 3000, faces: finder(t => t >= 750 && t <= 1250) }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    // The tracker's word for the frames either side, as far as the shot goes and no further.
    expect(result!.atMs[0]).toBe(Math.round(15 * STEP));
    expect(result!.atMs.at(-1)).toBe(Math.round(44 * STEP));
  });

  it('does not run across a shot the face is not in, to where it turns up later than it is waited for', async () => {
    // The face until 1.0 s, a shot with nobody in it until 1.2 s, then a third shot it is in, where the finder
    // first sees it at 1.4 s: two cuts, and the face seen again 0.4 s after the first of them.
    const made = footage(t => (t < 1000 ? { x: 50 + t / STEP, y: 100 } : t < 1200 ? null : { x: 110, y: 100, shot: 3 }), 3000);
    const { result } = await runTrack(request({ ...early, toMs: 3000, faces: finder(t => t < 1000 || t >= 1400) }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    // The last frame of the shot it was followed in: nothing of the two shots after it.
    expect(result!.atMs[0]).toBe(0);
    expect(result!.atMs.at(-1)).toBe(Math.round(29 * STEP));
    expect(result!.lost).toEqual([]);
  });

  it('ends before a slow cross-fade into the face of somebody else in the same place', async () => {
    // A face standing still for a second and a half, then the whole picture cross-fading over two seconds
    // into another shot with somebody else's face in the same place, as a slideshow goes between two portraits.
    const here = { x: 80, y: 100 };
    const hers = render(0, () => here);
    const his = render(0, () => ({ ...here, shot: 3, who: 1 }));
    const fadeFrom = 1500;
    const fadeFor = 2000;
    const source: TrackFrameSource = {
      width: W,
      height: H,
      aspect: W / H,
      durationMs: 6000,
      async *frames(fromMs: number, toMs: number, signal: AbortSignal): AsyncGenerator<TrackFrame> {
        for (let k = Math.floor(fromMs / STEP + 1e-9); k * STEP <= toMs + 1e-9; k++) {
          if (signal.aborted) throw new TrackStoppedError('stopped');
          const t = k * STEP;
          const f = Math.min(1, Math.max(0, (t - fadeFrom) / fadeFor));
          const luma = Uint8Array.from(hers, (v, i) => v * (1 - f) + his[i]! * f);
          FACES.set(luma, { ...here, t });
          yield { timeMs: t, luma };
        }
      },
      close() {},
    };
    const { result } = await runTrack(
      request({ anchorMs: 300, toMs: 5500, faces: finder() }),
      () => undefined,
      nobody,
      async () => source,
    );
    expect(result?.kind).toBe('face');
    expect(result!.atMs[0]).toBe(0);
    // It ends in the fade, while the face under it is still more hers than his - and not at the end of the
    // stretch, two seconds into his shot.
    expect(result!.atMs.at(-1)).toBeGreaterThan(fadeFrom - 2 * STEP);
    expect(result!.atMs.at(-1)).toBeLessThan(fadeFrom + 0.6 * fadeFor);
    expect(result!.lost).toEqual([]);
  });

  it('keeps nothing of a fade it has seen when the footage ends before the face would have been given up', async () => {
    // The same two portraits, cross-fading in one second from 1.5 s - and the stretch asked for ends one frame
    // after the fade is first seen for what it is, which is two thirds of the way through it.
    const here = { x: 80, y: 100 };
    const hers = render(0, () => here);
    const his = render(0, () => ({ ...here, shot: 3, who: 1 }));
    const fadeFrom = 1500;
    const fadeFor = 1000;
    const lumaAt = (t: number): Uint8Array => {
      const f = Math.min(1, Math.max(0, (t - fadeFrom) / fadeFor));
      return Uint8Array.from(hers, (v, i) => v * (1 - f) + his[i]! * f);
    };
    const source: TrackFrameSource = {
      width: W,
      height: H,
      aspect: W / H,
      durationMs: 6000,
      async *frames(fromMs: number, toMs: number, signal: AbortSignal): AsyncGenerator<TrackFrame> {
        for (let k = Math.floor(fromMs / STEP + 1e-9); k * STEP <= toMs + 1e-9; k++) {
          if (signal.aborted) throw new TrackStoppedError('stopped');
          const luma = lumaAt(k * STEP);
          FACES.set(luma, { ...here, t: k * STEP });
          yield { timeMs: k * STEP, luma };
        }
      },
      close() {},
    };
    // When the watch first says so, reading from the frame the run starts on.
    const watch = new SceneWatch();
    let seenAt = -1;
    for (let k = 9; seenAt < 0 && k < 150; k++) if (watch.push({ width: W, height: H, data: lumaAt(k * STEP) }, k * STEP) === 'fade') seenAt = k * STEP;
    expect(seenAt).toBeGreaterThan(fadeFrom + 0.6 * fadeFor);
    expect(seenAt).toBeLessThan(fadeFrom + fadeFor);

    const { result } = await runTrack(
      request({ anchorMs: 300, toMs: seenAt + STEP, faces: finder() }),
      () => undefined,
      nobody,
      async () => source,
    );
    expect(result?.kind).toBe('face');
    // Not through to the frame before the fade was seen, where the face was more his than hers.
    expect(result!.atMs.at(-1)).toBeGreaterThan(fadeFrom - 2 * STEP);
    expect(result!.atMs.at(-1)).toBeLessThan(fadeFrom + 0.6 * fadeFor);
    expect(result!.lost).toEqual([]);
  });

  it('follows nothing for a box said to be on a face, where the first frame finds none in it', async () => {
    const nobodyThere: FaceFinder = { find: () => [] };
    const made = footage(walking());
    const { result, stopped } = await runTrack(request({ faces: nobodyThere, faceOnly: true }), () => undefined, nobody, made.open);
    // Not followed as a box instead: whoever asked for a face gets a face or nothing.
    expect(result).toBeNull();
    expect(stopped).toBe(false);
    // One frame read to find that out, and the rest left alone.
    expect(made.read()).toBe(1);
  });

  it('follows nothing for a box said to be on a face, where there is no finder to see one with', async () => {
    const made = footage(walking());
    const { result } = await runTrack(request({ faceOnly: true }), () => undefined, nobody, made.open);
    expect(result).toBeNull();
    // Not a frame read, and the footage not so much as opened.
    expect(made.read()).toBe(0);
    expect(made.asked).toEqual([]);
  });

  it('follows a box said to be on a face as that face, where the first frame finds it', async () => {
    const made = footage(walking());
    const { result } = await runTrack(request({ faces: finder(), faceOnly: true }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    expect(result!.atMs.at(-1)).toBe(2000);
  });

  it('follows the face its box is the box of, not one beside it that the finder is surer of', async () => {
    // Two faces overlapping: the one the box was put on, and another with its middle 12 pixels along - inside
    // the box - that the finder scores higher.
    const made = footage(walking());
    const { result } = await runTrack(request({ faces: crowded(12, 0.99), faceOnly: true }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    const at = result!.atMs.indexOf(1000);
    // On the face under the box at the frame it was put on: 80 pixels in, and not 92.
    expect(result!.x[at]! * W).toBeCloseTo(80, 0);
    result!.atMs.forEach((t, i) => expect(result!.x[i]! * W).toBeCloseTo(50 + t / STEP, 0));
  });

  it('follows nothing for a box said to be on a face when only another face, overlapping it, is found there', async () => {
    const made = footage(walking());
    const { result } = await runTrack(request({ faces: crowded(12, 0.99, false), faceOnly: true }), () => undefined, nobody, made.open);
    // The other face's middle is in the box, and it is the right size: it is still not the face the box is the box of.
    expect(result).toBeNull();
    expect(made.read()).toBe(1);
  });

  it('does not take a face a fifth of a face along for the one its box is the box of', async () => {
    // Six pixels of thirty: nearer than two heads can be, and further than the same face comes back at.
    const made = footage(walking());
    const { result } = await runTrack(request({ faces: among([{ dx: 6, size: SIZE, score: 0.95 }], false), faceOnly: true }), () => undefined, nobody, made.open);
    expect(result).toBeNull();
  });

  it('is not put off the face its box is the box of by a far bigger one with its middle in the box', async () => {
    // A face two and a half times the size behind it, its middle a pixel from the box's - the box itself sits two
    // pixels off the real face, as a box read at another size does. Counted in its own size the big face is the
    // nearer of the two, and it is no face the box could be the box of.
    const big = [{ dx: 3, size: 2.5 * SIZE, score: 0.99 }];
    const box = { cx: 82 / W, cy: 100 / H, w: SIZE / W, h: SIZE / H };
    const made = footage(walking());
    const { result } = await runTrack(request({ box, faces: among(big), faceOnly: true }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    expect(result!.box.w).toBeCloseTo(SIZE / W, 4);
    expect(result!.x[result!.atMs.indexOf(1000)]! * W).toBeCloseTo(80, 0);
    // And the same for a box drawn by hand: a face too big for the box does not cost it the one that fits.
    const loose = await runTrack(request({ box, faces: among(big) }), () => undefined, nobody, footage(walking()).open);
    expect(loose.result?.kind).toBe('face');
    expect(loose.result!.box.w).toBeCloseTo(SIZE / W, 4);
  });

  it('takes a picked face only where the frame it starts on shows, at the box, what was picked', async () => {
    // The face the box is the box of, on the frame the run starts from, as whoever picked it saw it: how it
    // looked, and where its eyes were.
    const frame = { width: W, height: H, data: render(1000, walking()) };
    const face = finder().find(frame, { cx: 80, cy: 100, side: 3 * SIZE })[0]!;
    const eyes = [
      { x: face.eyes![0].x / W, y: face.eyes![0].y / H },
      { x: face.eyes![1].x / W, y: face.eyes![1].y / H },
    ] as const;
    const hers = faceLook(frame, face);
    const made = footage(walking());
    const same = await runTrack(request({ faces: finder(), faceOnly: true, faceLook: hers, faceEyes: eyes }), () => undefined, nobody, made.open);
    expect(same.result?.kind).toBe('face');
    // Somebody else's face was picked, exactly where the box is and exactly its size: this frame does not show it.
    const his = faceLook({ width: W, height: H, data: render(1000, () => ({ x: 80, y: 100, who: 1 })) }, face);
    const other = await runTrack(request({ faces: finder(), faceOnly: true, faceLook: his, faceEyes: eyes }), () => undefined, nobody, footage(walking()).open);
    expect(other.result).toBeNull();
    // And the right face picked on ANOTHER frame, a third of a second on, where it has walked ten pixels:
    // the run is not on the frame it was picked on.
    const then = { width: W, height: H, data: render(1000 + 10 * STEP, walking()) };
    const later = finder().find(then, { cx: 90, cy: 100, side: 3 * SIZE })[0]!;
    const moved = await runTrack(
      request({
        box: { cx: 90 / W, cy: 100 / H, w: SIZE / W, h: SIZE / H },
        faces: finder(),
        faceOnly: true,
        faceLook: faceLook(then, later),
        faceEyes: [
          { x: later.eyes![0].x / W, y: later.eyes![0].y / H },
          { x: later.eyes![1].x / W, y: later.eyes![1].y / H },
        ],
      }),
      () => undefined,
      nobody,
      footage(walking()).open,
    );
    expect(moved.result).toBeNull();
  });

  it('keeps nothing the tracker alone carried into a fade it has seen, once the finder has stopped seeing the face in it', async () => {
    // A one second cross-fade into somebody else from 1.5 s, and the finder sees no face from a third of the
    // way through it: the box tracker carries on across.
    const here = { x: 80, y: 100 };
    const hers = render(0, () => here);
    const his = render(0, () => ({ ...here, shot: 3, who: 1 }));
    const fadeFrom = 1500;
    const fadeFor = 1000;
    const blind = fadeFrom + 0.3 * fadeFor;
    const source: TrackFrameSource = {
      width: W,
      height: H,
      aspect: W / H,
      durationMs: 6000,
      async *frames(fromMs: number, toMs: number, signal: AbortSignal): AsyncGenerator<TrackFrame> {
        for (let k = Math.floor(fromMs / STEP + 1e-9); k * STEP <= toMs + 1e-9; k++) {
          if (signal.aborted) throw new TrackStoppedError('stopped');
          const f = Math.min(1, Math.max(0, (k * STEP - fadeFrom) / fadeFor));
          const luma = Uint8Array.from(hers, (v, i) => v * (1 - f) + his[i]! * f);
          FACES.set(luma, { ...here, t: k * STEP });
          yield { timeMs: k * STEP, luma };
        }
      },
      close() {},
    };
    const { result } = await runTrack(
      request({ anchorMs: 300, toMs: 5500, faces: finder(t => t < blind) }),
      () => undefined,
      nobody,
      async () => source,
    );
    expect(result?.kind).toBe('face');
    // It ends where the face was last seen - the finder's last look at it, or the frame after that one which
    // the tracker answers between two looks - and not a third of a second further into the fade.
    expect(result!.atMs.at(-1)).toBeLessThanOrEqual(Math.round(blind));
    expect(result!.atMs.at(-1)).toBeGreaterThan(blind - 3 * STEP);
    expect(result!.lost).toEqual([]);
  });

  it("ends a path where the tracker's box last showed the face, not a third of a second into whoever a quick dissolve brings", async () => {
    // The same wall behind, and somebody else's face dissolving in over hers in a fifth of a second from
    // 1.5 s: too quick and too small a part of the picture for its watch to call anything, and the box
    // tracker follows the pixels across. The finder sees no face from the moment the dissolve starts.
    const here = { x: 80, y: 100 };
    const hers = render(0, () => here);
    const his = render(0, () => ({ ...here, who: 1 }));
    const fadeFrom = 1500;
    const fadeFor = 200;
    const lumaAt = (t: number): Uint8Array => {
      const f = Math.min(1, Math.max(0, (t - fadeFrom) / fadeFor));
      return Uint8Array.from(hers, (v, i) => v * (1 - f) + his[i]! * f);
    };
    const source: TrackFrameSource = {
      width: W,
      height: H,
      aspect: W / H,
      durationMs: 6000,
      async *frames(fromMs: number, toMs: number, signal: AbortSignal): AsyncGenerator<TrackFrame> {
        for (let k = Math.floor(fromMs / STEP + 1e-9); k * STEP <= toMs + 1e-9; k++) {
          if (signal.aborted) throw new TrackStoppedError('stopped');
          const luma = lumaAt(k * STEP);
          FACES.set(luma, { ...here, t: k * STEP });
          yield { timeMs: k * STEP, luma };
        }
      },
      close() {},
    };
    const watch = new SceneWatch();
    for (let k = 9; k < 120; k++) expect(watch.push({ width: W, height: H, data: lumaAt(k * STEP) }, k * STEP)).toBeNull();

    const { result } = await runTrack(
      request({ anchorMs: 300, toMs: 5500, faces: finder(t => t <= fadeFrom) }),
      () => undefined,
      nobody,
      async () => source,
    );
    expect(result?.kind).toBe('face');
    expect(result!.atMs[0]).toBe(0);
    // It runs on from the finder's last sighting through the frames her face is still most of what is under
    // the box, and stops there: not through the rest of the dissolve and on over his face.
    expect(result!.atMs.at(-1)).toBeGreaterThanOrEqual(Math.round(fadeFrom));
    expect(result!.atMs.at(-1)).toBeLessThanOrEqual(Math.round(fadeFrom + 0.6 * fadeFor + STEP));
  });

  it('follows the face nearest the middle of a box drawn by hand, where two are in it', async () => {
    const made = footage(walking());
    const { result } = await runTrack(request({ faces: crowded(12, 0.99) }), () => undefined, nobody, made.open);
    expect(result?.kind).toBe('face');
    expect(result!.x[result!.atMs.indexOf(1000)]! * W).toBeCloseTo(80, 0);
  });

  it('follows a box that is on nobody as the box it is', async () => {
    const nobodyThere: FaceFinder = { find: () => [] };
    const made = footage(walking());
    const { result } = await runTrack(request({ faces: nobodyThere }), () => undefined, nobody, made.open);
    expect(result).not.toBeNull();
    expect(result!.kind).toBeUndefined();
    expect(result!.box).toEqual({ w: SIZE / W, h: SIZE / H });
    expect(result!.atMs.at(-1)).toBe(2000);
  });

  it('follows a box drawn round far more than the face as the box it is', async () => {
    const made = footage(walking());
    const round = { cx: 80 / W, cy: 110 / H, w: (3 * SIZE) / W, h: (4 * SIZE) / H };
    const { result } = await runTrack(request({ box: round, faces: finder() }), () => undefined, nobody, made.open);
    expect(result!.kind).toBeUndefined();
    expect(result!.box).toEqual({ w: round.w, h: round.h });
  });

  it('reads the footage bigger for a small face, and at its usual size with no finder', async () => {
    const small = { cx: 0.5, cy: 0.5, w: 0.09, h: 0.05 };
    const withFinder = footage(walking());
    await runTrack(request({ box: small, faces: finder() }), () => undefined, nobody, withFinder.open);
    expect(withFinder.asked).toEqual([faceEdge(small)]);
    const without = footage(walking());
    await runTrack(request({ box: small }), () => undefined, nobody, without.open);
    expect(without.asked).toEqual([undefined]);
  });
});

describe('faceEdge', () => {
  it('is the usual size for a face a tenth of the frame, more for a smaller one, and never past four times the pixels', () => {
    expect(faceEdge({ w: 0.3, h: 0.17 })).toBe(TRACK_EDGE);
    expect(faceEdge({ w: 0.18, h: 0.1 })).toBe(TRACK_EDGE);
    expect(faceEdge({ w: 0.11, h: 0.06 })).toBe(832);
    expect(faceEdge({ w: 0.05, h: 0.028 })).toBe(1024);
  });

  it('is the usual size for a box that is no box', () => {
    expect(faceEdge({ w: 0, h: 0 })).toBe(TRACK_EDGE);
  });
});
