import { describe, expect, it } from 'vitest';

import {
  AFTER_CHANGE_MS,
  CARRY_MS,
  FOUND_AGAIN,
  FaceFollower,
  FaceLooks,
  GONE_MS,
  SAME_FACE,
  SceneWatch,
  faceAt,
  facesIn,
  tiltOf,
  type FaceFinder,
  type FaceRegion,
  type FaceStep,
  type FlowPass,
  type FoundFace,
} from './face-follow';
import type { LumaFrame, TrackerBox, TrackerState } from './object-tracker';

/*
 * Footage made up for the test: a noisy background - one per shot - with people's faces on it, each a
 * textured square of its own pattern, so two people do not look alike and one person looks like themselves
 * wherever they are, however big and however tilted. The finder is a stand-in that reads the scene a frame
 * was drawn from rather than the frame, and so is the box tracker: what is under test is what the follower
 * makes of the two.
 */

const W = 160;
const H = 240;
const STEP = 1000 / 30;

interface Person {
  who: number;
  cx: number;
  cy: number;
  size: number;
  tilt?: number;
  /** Still in the picture, but the finder does not see it: turned away, or half covered. */
  unseen?: boolean;
  /** How sure the finder is of this face, where that is not the finder's own figure. */
  score?: number;
  /** A lookalike: this much of the face's pattern is person `like`'s, 0..1. */
  shares?: { like: number; much: number };
}

interface Scene {
  shot: number;
  people: Person[];
  /** Added to every pixel: a flash. */
  lift?: number;
  /** How far the shot's background has slid to the left, in pixels: a camera moving past people who stay where they are in the frame. */
  pan?: number;
}

const SCENES = new WeakMap<LumaFrame, Scene>();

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

/** A shot's background at a pixel: big soft blotches, so two shots differ a sixteenth of the frame at a time. */
function back(x: number, y: number, shot: number): number {
  return 30 + 190 * noise(x / 40, y / 40, shot);
}

function frameOf(scene: Scene): LumaFrame {
  const data = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = back(x + (scene.pan ?? 0), y, scene.shot);
      for (const p of scene.people) {
        const rad = ((p.tilt ?? 0) * Math.PI) / 180;
        const dx = x + 0.5 - p.cx;
        const dy = y + 0.5 - p.cy;
        // The pixel in the face's own terms: -0.5..0.5 across and down it, whatever its size and tilt.
        const u = (dx * Math.cos(rad) + dy * Math.sin(rad)) / p.size;
        const w = (-dx * Math.sin(rad) + dy * Math.cos(rad)) / p.size;
        if (Math.abs(u) <= 0.5 && Math.abs(w) <= 0.5) {
          const own = noise((u + 0.5) * 6, (w + 0.5) * 6, 100 + p.who);
          const much = p.shares?.much ?? 0;
          v = 20 + 215 * (much > 0 ? (1 - much) * own + much * noise((u + 0.5) * 6, (w + 0.5) * 6, 100 + p.shares!.like) : own);
        }
      }
      data[y * W + x] = Math.min(255, Math.max(0, v + (scene.lift ?? 0)));
    }
  }
  const frame: LumaFrame = { width: W, height: H, data };
  SCENES.set(frame, scene);
  return frame;
}

function found(p: Person, score = 0.9): FoundFace {
  const rad = ((p.tilt ?? 0) * Math.PI) / 180;
  const eye = (side: number) => ({
    x: p.cx + (side * 0.2 * Math.cos(rad) + 0.12 * Math.sin(rad)) * p.size,
    y: p.cy + (side * 0.2 * Math.sin(rad) - 0.12 * Math.cos(rad)) * p.size,
  });
  return { cx: p.cx, cy: p.cy, w: p.size, h: p.size, score, eyes: [eye(-1), eye(1)] };
}

/** A finder that sees every face of the scene inside the square it is shown that fills enough of it, as the model does. */
class SceneFinder implements FaceFinder {
  calls = 0;
  score = 0.9;
  find(frame: LumaFrame, region: FaceRegion): FoundFace[] {
    this.calls++;
    const scene = SCENES.get(frame);
    if (!scene) return [];
    return scene.people
      .filter(p => !p.unseen && Math.abs(p.cx - region.cx) <= region.side / 2 && Math.abs(p.cy - region.cy) <= region.side / 2)
      .filter(p => p.size >= 0.1 * region.side && p.size <= 0.9 * region.side)
      .map(p => found(p, p.score ?? this.score));
  }
}

/**
 * A box tracker that holds on to whoever its box was started on for as long as they are in the same shot -
 * sliding off them `slide` pixels more with every frame it reads, as a real one drifts.
 */
function flows(slide = 0): (box: TrackerBox) => FlowPass {
  return box => {
    let held: { who: number; shot: number; size: number } | null = null;
    let read = -1;
    return {
      here: true,
      end() {},
      async read(frame: LumaFrame): Promise<TrackerState> {
        const scene = SCENES.get(frame)!;
        read++;
        if (!held) {
          const near = [...scene.people].sort((a, b) => Math.hypot(a.cx - box.cx, a.cy - box.cy) - Math.hypot(b.cx - box.cx, b.cy - box.cy))[0];
          if (near) held = { who: near.who, shot: scene.shot, size: box.w };
        }
        const p = held && scene.shot === held.shot ? scene.people.find(q => q.who === held!.who) : undefined;
        if (!p || !held) return { cx: box.cx, cy: box.cy, w: box.w, h: box.h, scale: 1, angle: 0, confidence: 0, lost: true };
        const scale = p.size / held.size;
        return { cx: p.cx - 0.5 + slide * read, cy: p.cy - 0.5, w: box.w * scale, h: box.h * scale, scale, angle: 0, confidence: 0.9, lost: false };
      },
    };
  };
}

/** A follower started on person `who` of the first scene, and its answers to every scene after. */
async function follow(scenes: Scene[], finder = new SceneFinder(), slide = 0): Promise<{ steps: FaceStep[]; finder: SceneFinder }> {
  const frames = scenes.map(frameOf);
  const seed = found(scenes[0]!.people[0]!);
  const follower = new FaceFollower(finder, flows(slide), frames[0]!, seed, 0);
  const steps: FaceStep[] = [];
  for (let k = 0; k < frames.length; k++) steps.push(await follower.read(frames[k]!, k * STEP));
  follower.end();
  return { steps, finder };
}

const ANNA = 1;
const BEN = 2;

/**
 * The last frame of `steps` that is still a sighting once each step's taking-back ([FaceStep.unseenFrom])
 * has been applied to the ones before it, as a run applies them: where the path those steps make would end.
 */
function lastKept(steps: FaceStep[]): number {
  const lost = steps.map(step => step.lost || !!step.unseen);
  steps.forEach((step, k) => {
    if (step.unseenFrom === undefined) return;
    for (let j = k - 1; j >= 0 && j * STEP >= step.unseenFrom - 1e-6; j--) lost[j] = true;
  });
  return lost.lastIndexOf(false);
}

/** A box tracker that holds whatever is in its box for as long as it is asked, as pixels arriving slowly let a real one. */
function holding(): (box: TrackerBox) => FlowPass {
  return box => ({
    here: true,
    end() {},
    async read(): Promise<TrackerState> {
      return { cx: box.cx, cy: box.cy, w: box.w, h: box.h, scale: 1, angle: 0, confidence: 0.9, lost: false };
    },
  });
}

/**
 * `hold` frames of scene `a`, a cross-fade of `fade` frames into scene `b`, and `tail` frames of `b`: every
 * pixel on its way from the one picture to the other, as an editor's dissolve makes it. The finder is told
 * of whichever scene shows more, so it sees a face all the way across where both have one in the same place.
 */
function crossFade(a: Scene, b: Scene, hold: number, fade: number, tail: number): LumaFrame[] {
  const from = frameOf(a);
  const to = frameOf(b);
  return Array.from({ length: hold + fade + tail }, (_, k) => {
    const f = Math.min(1, Math.max(0, (k - hold) / fade));
    if (f === 0) return from;
    if (f === 1) return to;
    const frame: LumaFrame = { width: W, height: H, data: Uint8Array.from(from.data as Uint8Array, (v, i) => v * (1 - f) + (to.data as Uint8Array)[i]! * f) };
    SCENES.set(frame, f < 0.5 ? a : b);
    return frame;
  });
}

/** [crossFade] between two shots that are each still playing: frame `k` of the one into frame `k` of the other. */
function crossFadePlaying(a: (k: number) => Scene, b: (k: number) => Scene, hold: number, fade: number, tail: number): LumaFrame[] {
  return Array.from({ length: hold + fade + tail }, (_, k) => {
    const f = Math.min(1, Math.max(0, (k - hold) / fade));
    if (f === 0) return frameOf(a(k));
    if (f === 1) return frameOf(b(k));
    const from = frameOf(a(k));
    const to = frameOf(b(k));
    const frame: LumaFrame = { width: W, height: H, data: Uint8Array.from(from.data as Uint8Array, (v, i) => v * (1 - f) + (to.data as Uint8Array)[i]! * f) };
    SCENES.set(frame, f < 0.5 ? a(k) : b(k));
    return frame;
  });
}

/** A box tracker with nothing to hold, on any frame: a face too flat for it. The finder follows the face alone. */
function holdingNothing(): (box: TrackerBox) => FlowPass {
  return box => ({
    here: true,
    end() {},
    async read(): Promise<TrackerState> {
      return { cx: box.cx, cy: box.cy, w: box.w, h: box.h, scale: 1, angle: 0, confidence: 0, lost: true };
    },
  });
}

/** A follower started on `seed` in the first of `frames`, read to the end of them or to the frame the face is gone on. */
async function read(frames: LumaFrame[], seed: Person, tracker: (box: TrackerBox) => FlowPass, finder = new SceneFinder()): Promise<FaceStep[]> {
  const follower = new FaceFollower(finder, tracker, frames[0]!, found(seed), 0);
  const steps: FaceStep[] = [];
  for (let k = 0; k < frames.length; k++) {
    steps.push(await follower.read(frames[k]!, k * STEP));
    if (steps[k]!.gone) break;
  }
  follower.end();
  return steps;
}

describe('tiltOf', () => {
  it('is how far the line through the eyes has turned, clockwise', () => {
    expect(tiltOf(found({ who: ANNA, cx: 80, cy: 80, size: 40 }))).toBeCloseTo(0, 5);
    expect(tiltOf(found({ who: ANNA, cx: 80, cy: 80, size: 40, tilt: 20 }))).toBeCloseTo(20, 5);
    expect(tiltOf(found({ who: ANNA, cx: 80, cy: 80, size: 40, tilt: -35 }))).toBeCloseTo(-35, 5);
  });

  it('is nothing for a face with no eyes read', () => {
    expect(tiltOf({ cx: 1, cy: 1, w: 4, h: 4, score: 1 })).toBe(0);
  });
});

describe('faceAt', () => {
  const scene: Scene = {
    shot: 1,
    people: [
      { who: ANNA, cx: 50, cy: 60, size: 30 },
      { who: BEN, cx: 115, cy: 150, size: 12 },
    ],
  };

  it('finds the face a point is on, whatever its size', () => {
    const frame = frameOf(scene);
    expect(faceAt(new SceneFinder(), frame, 52, 63)).toMatchObject({ cx: 50, cy: 60, w: 30 });
    expect(faceAt(new SceneFinder(), frame, 116, 151)).toMatchObject({ cx: 115, cy: 150, w: 12 });
  });

  it('finds none where the point is on nobody', () => {
    expect(faceAt(new SceneFinder(), frameOf(scene), 120, 40)).toBeNull();
  });

  it('takes a point a little past the box, and no further', () => {
    const frame = frameOf(scene);
    // Anna's box is 15 either way of her middle: a forehead's width past it still lands on her.
    expect(faceAt(new SceneFinder(), frame, 50 + 18, 60)).not.toBeNull();
    expect(faceAt(new SceneFinder(), frame, 50 + 24, 60)).toBeNull();
  });

  it('takes the face whose middle the point is nearer, of two it is in: not the bigger one, and not the one the finder is surer of', () => {
    // A big face the finder is very sure of, and a small one in front of it. The point is on the small one,
    // eight pixels from its middle and twelve from the big one's - which, counted in each face's own size, is
    // the nearer of the two.
    const crowd: Scene = {
      shot: 1,
      people: [
        { who: BEN, cx: 80, cy: 100, size: 60, score: 0.99 },
        { who: ANNA, cx: 100, cy: 100, size: 24, score: 0.7 },
      ],
    };
    expect(faceAt(new SceneFinder(), frameOf(crowd), 92, 100)).toMatchObject({ cx: 100, w: 24 });
    // And a point nearer the big one's middle is on the big one.
    expect(faceAt(new SceneFinder(), frameOf(crowd), 84, 100)).toMatchObject({ cx: 80, w: 60 });
  });

  it('does not start from something the finder is not sure is a face', () => {
    const finder = new SceneFinder();
    finder.score = 0.55;
    expect(faceAt(finder, frameOf(scene), 50, 60)).toBeNull();
  });

  it('looks at the size it was told to expect first, and no further once that finds the face', () => {
    const finder = new SceneFinder();
    expect(faceAt(finder, frameOf(scene), 50, 60, 30)).toMatchObject({ cx: 50, cy: 60 });
    // The square the guess asks for, and the face looked at once more up close.
    expect(finder.calls).toBe(2);
  });
});

describe('facesIn', () => {
  it('finds every face big enough to matter, each once', async () => {
    const frame = frameOf({
      shot: 1,
      people: [
        { who: ANNA, cx: 50, cy: 60, size: 34 },
        { who: BEN, cx: 110, cy: 170, size: 26 },
      ],
    });
    const faces = await facesIn(new SceneFinder(), frame);
    expect(faces.map(f => [f.cx, f.cy]).sort((a, b) => a[0]! - b[0]!)).toEqual([
      [50, 60],
      [110, 170],
    ]);
  });

  it('gives the caller the thread back between looks', async () => {
    const finder = new SceneFinder();
    let breaths = 0;
    await facesIn(finder, frameOf({ shot: 1, people: [] }), async () => void breaths++);
    expect(breaths).toBe(finder.calls);
    expect(breaths).toBeGreaterThan(5);
  });
});

describe('SceneWatch', () => {
  it('says nothing of a shot that holds', () => {
    const watch = new SceneWatch();
    for (let k = 0; k < 30; k++) expect(watch.push(frameOf({ shot: 1, people: [{ who: ANNA, cx: 40 + k, cy: 100, size: 30 }] }), k * STEP)).toBeNull();
  });

  it('calls a jump to another shot a cut', () => {
    const watch = new SceneWatch();
    for (let k = 0; k < 5; k++) watch.push(frameOf({ shot: 1, people: [] }), k * STEP);
    expect(watch.push(frameOf({ shot: 2, people: [] }), 5 * STEP)).toBe('cut');
    // And then holds again: the new shot is compared with itself.
    expect(watch.push(frameOf({ shot: 2, people: [] }), 6 * STEP)).toBeNull();
  });

  it('does not take a flash for a cut', () => {
    const watch = new SceneWatch();
    for (let k = 0; k < 5; k++) watch.push(frameOf({ shot: 1, people: [], lift: 0 }), k * STEP);
    expect(watch.push(frameOf({ shot: 1, people: [], lift: 30 }), 5 * STEP)).toBeNull();
    expect(watch.push(frameOf({ shot: 1, people: [], lift: 0 }), 6 * STEP)).toBeNull();
  });

  it('catches a dissolve, which never jumps, by how far the picture has gone in half a second', () => {
    const from = frameOf({ shot: 1, people: [] });
    // Its negative: as unlike it as a picture gets, so the dissolve is one whatever the two backgrounds happen to be.
    const to: LumaFrame = { width: W, height: H, data: Uint8Array.from(from.data as Uint8Array, v => 250 - v) };
    const watch = new SceneWatch();
    const said: (string | null)[] = [];
    for (let k = 0; k <= 15; k++) {
      const f = Math.min(1, k / 12);
      const data = new Uint8Array(W * H);
      for (let i = 0; i < data.length; i++) data[i] = from.data[i]! * (1 - f) + to.data[i]! * f;
      said.push(watch.push({ width: W, height: H, data }, k * STEP));
    }
    expect(said).not.toContain('cut');
    expect(said).toContain('change');
  });
});

describe('SceneWatch, a slow fade', () => {
  /** What the watch says of each frame, and how far through the fade it first said `'fade'`: null where it never did. */
  function watched(frames: LumaFrame[], hold = 0, fade = 1): { said: (string | null)[]; at: number | null } {
    const watch = new SceneWatch();
    const said = frames.map((frame, k) => watch.push(frame, k * STEP));
    const first = said.indexOf('fade');
    return { said, at: first < 0 ? null : (first - hold) / fade };
  }

  it('sees one shot cross-fading slowly into another, which half a second never has far enough off', () => {
    for (const seconds of [1, 2, 3, 4]) {
      const fade = Math.round((seconds * 1000) / STEP);
      const { said, at } = watched(crossFade({ shot: 1, people: [] }, { shot: 2, people: [] }, 45, fade, 30), 45, fade);
      expect(said).not.toContain('cut');
      expect(said).not.toContain('change');
      // In the middle of it, with most of the new picture still to come.
      expect(at).not.toBeNull();
      expect(at!).toBeGreaterThan(0);
      expect(at!).toBeLessThan(0.75);
    }
  });

  it('does not take a camera moving across a scene for a fade, however far it takes the picture', () => {
    // The same background sliding by at a pixel and a half a frame: a whole frame's width in under four seconds.
    const frames = Array.from({ length: 120 }, (_, k) => {
      const data = new Uint8Array(W * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data[y * W + x] = back(x + 1.5 * k, y, 1);
      return { width: W, height: H, data } as LumaFrame;
    });
    expect(watched(frames).said.filter(Boolean)).toEqual([]);
  });

  it('does not take a shot that holds for a fade', () => {
    const still = frameOf({ shot: 1, people: [{ who: ANNA, cx: 80, cy: 100, size: 30 }] });
    expect(watched(Array.from({ length: 120 }, () => still)).said.filter(Boolean)).toEqual([]);
  });

  it('says it of a title fading in over a shot too, which is a picture arriving the same way', () => {
    // A bright card over the lower third, up from nothing in a second.
    const under = frameOf({ shot: 1, people: [] });
    const frames = Array.from({ length: 90 }, (_, k) => {
      const f = Math.min(1, Math.max(0, (k - 40) / 30));
      const data = Uint8Array.from(under.data as Uint8Array, (v, i) => (Math.floor(i / W) > 0.6 * H ? v * (1 - f) + 250 * f : v));
      return { width: W, height: H, data } as LumaFrame;
    });
    expect(watched(frames).said).toContain('fade');
  });
});

describe('FaceLooks', () => {
  it('knows a face again wherever it is, however big and however tilted, and does not take another for it', () => {
    const anna = { who: ANNA, cx: 50, cy: 60, size: 30 };
    const first = frameOf({ shot: 1, people: [anna] });
    const looks = new FaceLooks(first, found(anna), 0);
    const moved = { who: ANNA, cx: 100, cy: 150, size: 44, tilt: 15 };
    expect(looks.like(frameOf({ shot: 2, people: [moved] }), found(moved), 1000)).toBeGreaterThan(0.8);
    const ben = { who: BEN, cx: 50, cy: 60, size: 30 };
    expect(looks.like(frameOf({ shot: 1, people: [ben] }), found(ben), 1000)).toBeLessThan(0.4);
  });

  it('forgets how the face looked while the picture was changing, and never how it first looked', () => {
    const anna = { who: ANNA, cx: 50, cy: 60, size: 30 };
    const ben = { who: BEN, cx: 50, cy: 60, size: 30 };
    const annas = frameOf({ shot: 1, people: [anna] });
    const bens = frameOf({ shot: 1, people: [ben] });
    const looks = new FaceLooks(annas, found(anna), 0);
    // Kept as hers at 900 ms, by a follower a dissolve had fooled: somebody else's face.
    looks.keep(bens, found(ben), 900);
    expect(looks.like(bens, found(ben), 2000)).toBeGreaterThan(0.9);
    looks.forget(1000, 500);
    expect(looks.like(bens, found(ben), 2000)).toBeLessThan(0.4);
    // Her first look is the face itself: a change in the half second after it does not take it away.
    looks.forget(200, 500);
    expect(looks.like(annas, found(anna), 2000)).toBeGreaterThan(0.9);
  });
});

/**
 * The time allowed a test that follows a face with the real tracker through several seconds of made-up
 * footage: two to four seconds of work on a quiet machine, and past the usual five on a busy one.
 */
const SLOW_TEST_MS = 30_000;

describe('FaceFollower', () => {
  /** Anna walking right and towards the camera, her head tilting over as she comes. */
  const walk = (k: number): Person => ({ who: ANNA, cx: 50 + 1.5 * k, cy: 100, size: 30 * (1 + 0.01 * k), tilt: 0.5 * k });

  it('has the face where the finder sees it, its size and its tilt read off the face', async () => {
    const { steps } = await follow(Array.from({ length: 24 }, (_, k) => ({ shot: 1, people: [walk(k)] })));
    steps.forEach((step, k) => {
      const at = walk(k);
      expect(step.lost).toBe(false);
      expect(step.cx + 0.5).toBeCloseTo(at.cx, 3);
      expect(step.cy + 0.5).toBeCloseTo(at.cy, 3);
      expect(step.scale).toBeCloseTo(at.size / 30, 3);
      expect(step.confidence).toBeGreaterThan(0.6);
    });
    // The tilt is the finder's, and held between its looks.
    expect(steps[22]!.angle).toBeCloseTo(11, 0);
  });

  it('asks the finder every other frame while the tracker has the face', async () => {
    const { finder } = await follow(Array.from({ length: 40 }, (_, k) => ({ shot: 1, people: [walk(k)] })));
    expect(finder.calls).toBeGreaterThanOrEqual(18);
    expect(finder.calls).toBeLessThanOrEqual(24);
  });

  it('puts the tracker right by what the finder last said, on the frames between its looks', async () => {
    // The tracker slides a third of a pixel a frame: four pixels off the face by the end, and never far
    // enough - a seventh of a face - to be started again.
    const { steps } = await follow(
      Array.from({ length: 12 }, (_, k) => ({ shot: 1, people: [walk(k)] })),
      new SceneFinder(),
      0.35,
    );
    // Never further off than the one frame it has slid since the finder last looked.
    steps.forEach((step, k) => expect(Math.abs(step.cx + 0.5 - walk(k).cx)).toBeLessThan(0.5));
  });

  it('carries a face the finder cannot see on the tracker, and is unsure of it once that has gone on a third of a second', async () => {
    const scenes = Array.from({ length: 40 }, (_, k) => ({ shot: 1, people: [{ ...walk(k), unseen: k >= 6 }] }));
    const { steps } = await follow(scenes);
    for (let k = 6; k < 40; k++) {
      expect(steps[k]!.lost).toBe(false);
      expect(steps[k]!.cx + 0.5).toBeCloseTo(walk(k).cx, 3);
      // Said to be the tracker's word alone, for whoever keeps the path to end it on a sighting.
      expect(steps[k]!.unseen).toBe(true);
    }
    expect(steps[4]!.unseen).toBeUndefined();
    expect(steps[10]!.confidence).toBeGreaterThanOrEqual(0.5);
    expect(steps[39]!.confidence).toBeLessThan(0.5);
  });

  it('gives a face up once the finder has not seen it for a second and a half, whatever the tracker still holds', async () => {
    // The finder last sees her at 0.9 s. The tracker holds its box for as long as it is asked: it is a box, not a face.
    const gone = 900;
    const scenes = Array.from({ length: 127 }, (_, k) => ({ shot: 1, people: [{ who: ANNA, cx: 80, cy: 100, size: 30, unseen: k * STEP >= gone }] }));
    const { steps } = await follow(scenes);
    const at = steps.findIndex(step => step.gone);
    expect(at).toBeGreaterThan(0);
    expect(at * STEP).toBeGreaterThan(gone + GONE_MS - 2 * STEP);
    expect(at * STEP).toBeLessThanOrEqual(gone + GONE_MS + STEP);
    // Carried all the way there, and never once called a sighting.
    for (let k = Math.ceil(gone / STEP) + 1; k <= at; k++) {
      expect(steps[k]!.lost).toBe(false);
      expect(steps[k]!.unseen).toBe(true);
    }
  });

  it('never takes somebody for the followed face because the tracker brought its box to them', async () => {
    // Anna, followed for a second through a shot that holds - then she turns away and Ben's face is where
    // hers was, under the tracker's box.
    const scenes: Scene[] = Array.from({ length: 30 + Math.ceil(GONE_MS / STEP) + 6 }, (_, k) => ({
      shot: 1,
      people:
        k < 30
          ? [{ who: ANNA, cx: 60, cy: 100, size: 30 }]
          : [
              { who: ANNA, cx: 60, cy: 100, size: 30, unseen: true },
              { who: BEN, cx: 62, cy: 100, size: 30 },
            ],
    }));
    const { steps } = await follow(scenes);
    for (let k = 31; k < scenes.length; k++) {
      // Where the tracker has her, and not where the finder has him.
      expect(steps[k]!.cx + 0.5).toBeCloseTo(60, 3);
      expect(steps[k]!.unseen).toBe(true);
    }
    expect(steps[scenes.length - 1]!.gone).toBe(true);
  });

  it('takes the face that looks like the followed one, not the one nearest the box', async () => {
    // The tracker slides four pixels a frame towards Ben, whose smaller face is then the nearer to its box.
    const anna = { who: ANNA, cx: 60, cy: 100, size: 30 };
    const scene: Scene = { shot: 1, people: [{ who: BEN, cx: 75, cy: 100, size: 20 }, anna] };
    const frames = [0, 1, 2, 3].map(() => frameOf(scene));
    const follower = new FaceFollower(new SceneFinder(), flows(4), frames[0]!, found(anna), 0);
    const steps: FaceStep[] = [];
    for (let k = 0; k < frames.length; k++) steps.push(await follower.read(frames[k]!, k * STEP));
    follower.end();
    expect(steps[2]!.cx + 0.5).toBeCloseTo(60, 3);
    expect(steps[2]!.unseen).toBeUndefined();
  });

  it('does not take somebody else who turns up where the face was after a cut, and gives the face up', async () => {
    const anna = { who: ANNA, cx: 80, cy: 100, size: 32 };
    const ben = { who: BEN, cx: 80, cy: 100, size: 32 };
    const after = Math.ceil(GONE_MS / STEP) + 4;
    const scenes: Scene[] = [...Array.from({ length: 10 }, () => ({ shot: 1, people: [anna] })), ...Array.from({ length: after }, () => ({ shot: 2, people: [ben] }))];
    const { steps } = await follow(scenes);
    for (let k = 0; k < 10; k++) expect(steps[k]!.lost).toBe(false);
    for (let k = 10; k < scenes.length; k++) expect(steps[k]!.lost).toBe(true);
    expect(steps[12]!.gone).toBeUndefined();
    expect(steps[scenes.length - 1]!.gone).toBe(true);
  });

  it('takes the face up again a quarter of a second after a cut and no later, not by one frame', async () => {
    const before = { who: ANNA, cx: 80, cy: 100, size: 30 };
    // The cut is frame 10, and the finder first sees her in the new shot on frame `from`.
    const cutThen = (from: number): Scene[] => [
      ...Array.from({ length: 10 }, () => ({ shot: 1, people: [before] })),
      ...Array.from({ length: 14 }, (_, k) => ({ shot: 2, people: [{ who: ANNA, cx: 96, cy: 112, size: 44, unseen: 10 + k < from }] })),
    ];
    // The last frame inside the wait, 233 ms after the cut, and the first one past it, 267 ms after.
    const last = 10 + Math.floor(AFTER_CHANGE_MS / STEP);
    const inTime = (await follow(cutThen(last))).steps;
    expect(inTime[last]!.lost).toBe(false);
    expect(inTime[last]!.cx + 0.5).toBeCloseTo(96, 3);
    expect(inTime.some(step => step.gone)).toBe(false);
    const late = (await follow(cutThen(last + 1))).steps;
    expect(late[last]!.gone).toBeUndefined();
    expect(late[last + 1]!.lost).toBe(true);
    expect(late[last + 1]!.gone).toBe(true);
  });

  it('does not start the wait again at a second cut', async () => {
    // Cuts at 1.0 s and at 1.2 s, with nobody in the shot between, and her face seen again at 1.4 s: 0.2 s
    // into the third shot, and 0.4 s after she was last seen.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 32 };
    const scenes: Scene[] = Array.from({ length: 48 }, (_, k) =>
      k < 30 ? { shot: 1, people: [anna] } : k < 36 ? { shot: 2, people: [] } : { shot: 3, people: [{ ...anna, unseen: k < 42 }] },
    );
    const { steps } = await follow(scenes);
    expect(steps[29]!.lost).toBe(false);
    for (let k = 30; k < scenes.length; k++) expect(steps[k]!.lost).toBe(true);
    // Given up a quarter of a second after the FIRST cut, with the second come and gone meanwhile.
    expect(steps.findIndex(step => step.gone)).toBe(30 + Math.floor(AFTER_CHANGE_MS / STEP) + 1);
  });

  it('does not take the face back later than a second and a half after the finder last saw it, not by one frame', async () => {
    // The tracker holds its box throughout. The finder sees her up to frame 26, and again from frame `back`.
    const seen = 26;
    const scenes = (back: number): Scene[] => Array.from({ length: 80 }, (_, k) => ({ shot: 1, people: [{ who: ANNA, cx: 80, cy: 100, size: 30, unseen: k > seen && k < back }] }));
    // 1,467 ms on, which is in time, and 1,533 ms on, which is not.
    const inTime = (await follow(scenes(seen + 44))).steps;
    expect(inTime[seen + 44]!.unseen).toBeUndefined();
    expect(inTime[seen + 44]!.lost).toBe(false);
    expect(inTime.some(step => step.gone)).toBe(false);
    const late = (await follow(scenes(seen + 46))).steps;
    expect(late[seen + 44]!.gone).toBeUndefined();
    // Still only where the tracker has its box, and over.
    expect(late[seen + 46]!.unseen).toBe(true);
    expect(late[seen + 46]!.gone).toBe(true);
  });

  it('says which of the frames the tracker alone answered for are past the moment its word is good for, counted from the finder', async () => {
    // Seen by the finder up to frame 26; frame 27 is the tracker's between two looks, and from 28 she is turned away.
    const seen = 26;
    const scenes: Scene[] = Array.from({ length: 50 }, (_, k) => ({ shot: 1, people: [{ who: ANNA, cx: 80, cy: 100, size: 30, unseen: k > seen }] }));
    const { steps } = await follow(scenes);
    expect(steps[seen + 1]!.unseen).toBeUndefined();
    const last = seen + Math.floor(CARRY_MS / STEP + 1e-6);
    for (let k = seen + 2; k <= last; k++) expect(steps[k]!).toMatchObject({ unseen: true, lost: false });
    for (let k = seen + 2; k <= last; k++) expect(steps[k]!.unsure).toBeUndefined();
    // From the first frame more than a third of a second after the finder's own last look at her.
    for (let k = last + 1; k < 50; k++) expect(steps[k]!.unsure).toBe(true);
  });

  it('takes the same face again across a cut, by how it looks', async () => {
    const before = { who: ANNA, cx: 80, cy: 100, size: 30 };
    const closer = { who: ANNA, cx: 96, cy: 112, size: 44 };
    const scenes: Scene[] = [...Array.from({ length: 10 }, () => ({ shot: 1, people: [before] })), ...Array.from({ length: 6 }, () => ({ shot: 2, people: [closer] }))];
    const { steps } = await follow(scenes);
    expect(steps[10]!.lost).toBe(false);
    expect(steps[10]!.cx + 0.5).toBeCloseTo(96, 3);
    expect(steps[15]!.scale).toBeCloseTo(44 / 30, 3);
  });

  it('does not take the next person along while the one it follows is still there to be seen', async () => {
    const scenes: Scene[] = Array.from({ length: 20 }, (_, k) => ({
      shot: 1,
      people: [
        { who: ANNA, cx: 60, cy: 100, size: 30 },
        { who: BEN, cx: 60 + 34 - 0.2 * k, cy: 100, size: 30 },
      ],
    }));
    const { steps } = await follow(scenes);
    for (const step of steps) expect(step.cx + 0.5).toBeCloseTo(60, 3);
  });

  it('does not take a lookalike for the face across a cut', async () => {
    const anna = { who: ANNA, cx: 80, cy: 100, size: 32 };
    // Half Anna to look at: like enough to pass beside her under the tracker's box, and not her.
    const sister: Person = { who: BEN, cx: 80, cy: 100, size: 32, shares: { like: ANNA, much: 0.5 } };
    const looks = new FaceLooks(frameOf({ shot: 1, people: [anna] }), found(anna), 0);
    const alike = looks.like(frameOf({ shot: 2, people: [sister] }), found(sister), 1000);
    expect(alike).toBeGreaterThan(SAME_FACE);
    expect(alike).toBeLessThan(FOUND_AGAIN);

    const after = Math.ceil(GONE_MS / STEP) + 4;
    const scenes: Scene[] = [...Array.from({ length: 10 }, () => ({ shot: 1, people: [anna] })), ...Array.from({ length: after }, () => ({ shot: 2, people: [sister] }))];
    const { steps } = await follow(scenes);
    for (let k = 10; k < scenes.length; k++) expect(steps[k]!.lost).toBe(true);
    expect(steps[scenes.length - 1]!.gone).toBe(true);
  });

  it('does not take a face the finder is not sure of across a cut, even one that looks right', async () => {
    const before = { who: ANNA, cx: 80, cy: 100, size: 30 };
    const closer = { who: ANNA, cx: 96, cy: 112, size: 44, score: 0.55 };
    const scenes: Scene[] = [...Array.from({ length: 10 }, () => ({ shot: 1, people: [before] })), ...Array.from({ length: 6 }, () => ({ shot: 2, people: [closer] }))];
    const { steps } = await follow(scenes);
    for (let k = 10; k < scenes.length; k++) expect(steps[k]!.lost).toBe(true);
  });

  it('keeps the moment the tracker carried the face after a sighting, and takes back what it said past that once it loses its hold', async () => {
    // Seen up to frame 5, turned away from 6, and out of the picture from 26: the tracker has nothing to hold.
    const scenes: Scene[] = Array.from({ length: 28 }, (_, k) => ({ shot: 1, people: k < 26 ? [{ who: ANNA, cx: 80, cy: 100, size: 32, unseen: k >= 6 }] : [] }));
    const { steps } = await follow(scenes);
    expect(steps[25]!.lost).toBe(false);
    expect(steps[25]!.unseen).toBe(true);
    expect(steps[26]!.lost).toBe(true);
    // From the first frame further past the finder's last sighting of her than the tracker's word alone is kept
    // for. That sighting was frame 4: frame 5 was the tracker's own, between two looks.
    const from = steps[26]!.unseenFrom!;
    expect(from - 4 * STEP).toBeGreaterThan(CARRY_MS);
    expect(from - 4 * STEP).toBeLessThanOrEqual(CARRY_MS + STEP + 1e-6);
    expect(steps[27]!.unseenFrom).toBeUndefined();
  });

  it('takes nothing back that the tracker carried for a few frames before a cut, and says where the cut is', async () => {
    const anna = (k: number): Person => ({ who: ANNA, cx: 80, cy: 100, size: 32, unseen: k >= 6 });
    const scenes: Scene[] = [...Array.from({ length: 9 }, (_, k) => ({ shot: 1, people: [anna(k)] })), { shot: 2, people: [] }];
    const { steps } = await follow(scenes);
    // The finder last saw her on frame 5; the tracker alone had her on 6, 7 and 8, and the cut is frame 9.
    expect(steps[8]!.lost).toBe(false);
    expect(steps[8]!.unseen).toBe(true);
    expect(steps[9]!.lost).toBe(true);
    expect(steps[9]!.changed).toBe('cut');
    expect(steps[9]!.unseenFrom).toBeUndefined();
  });

  it('takes back all the tracker alone said of the frames a new picture was arriving in', async () => {
    const anna = { who: ANNA, cx: 80, cy: 100, size: 32 };
    const turned: Scene = { shot: 1, people: [{ ...anna, unseen: true }] };
    const from = frameOf({ shot: 1, people: [anna] });
    // Dissolving into its own negative from frame 6, where the finder stops seeing her: as unlike it as a
    // picture gets. The tracker holds on all the way across, as a real one follows the pixels arriving.
    const frames: LumaFrame[] = Array.from({ length: 24 }, (_, k) => {
      if (k < 6) return frameOf({ shot: 1, people: [anna] });
      const f = Math.min(1, (k - 5) / 12);
      const frame: LumaFrame = { width: W, height: H, data: Uint8Array.from(from.data as Uint8Array, v => v * (1 - f) + (250 - v) * f) };
      SCENES.set(frame, turned);
      return frame;
    });
    const follower = new FaceFollower(new SceneFinder(), flows(), frames[0]!, found(anna), 0);
    const steps: FaceStep[] = [];
    for (let k = 0; k < frames.length; k++) steps.push(await follower.read(frames[k]!, k * STEP));
    follower.end();
    const at = steps.findIndex(step => step.changed === 'change');
    expect(at).toBeGreaterThan(6);
    expect(at * STEP - 5 * STEP).toBeLessThan(CARRY_MS + 100);
    // Every frame of it, those its word alone is otherwise good for included.
    expect(steps[at]!.unseenFrom).toBeCloseTo(6 * STEP, 3);
    expect(steps[at]!.lost).toBe(true);
  });

  it('does not follow a face through a slow cross-fade into the face of somebody else in the same place', async () => {
    // What a slideshow does between two portraits. Each frame looks like the one a third of a second before
    // it all the way across, the finder sees a face in every one, and the tracker holds its box throughout.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 40 };
    const ben = { who: BEN, cx: 80, cy: 100, size: 40 };
    for (const seconds of [1, 2, 4]) {
      const hold = 45;
      const fade = Math.round((seconds * 1000) / STEP);
      const frames = crossFade({ shot: 1, people: [anna] }, { shot: 2, people: [ben] }, hold, fade, 75);
      const follower = new FaceFollower(new SceneFinder(), holding(), frames[0]!, found(anna), 0);
      const steps: FaceStep[] = [];
      for (let k = 0; k < frames.length; k++) {
        steps.push(await follower.read(frames[k]!, k * STEP));
        if (steps[k]!.gone) break;
      }
      follower.end();
      // Given up, in the fade or just after it: never still going on Ben's face.
      const last = steps.length - 1;
      expect(steps[last]!.gone).toBe(true);
      expect(last).toBeLessThan(hold + fade + 15);
      expect(steps.some(step => step.changed === 'fade')).toBe(true);
      // And everything since she last looked plainly like herself is taken back, so the path ends about the
      // fade's half way, where two made-up patterns with next to nothing in common are still 0.7 alike to the
      // first of them. (Two real faces part company sooner: a third of the way across, measured.)
      const kept = lastKept(steps);
      expect(kept).toBeGreaterThan(hold);
      expect(kept).toBeLessThan(hold + 0.6 * fade);
      // Nothing before the fade is touched.
      for (let k = 0; k <= hold; k++) expect(steps[k]!.lost).toBe(false);
    }
  });

  it('takes the sightings of a fade back the moment the fade is seen, with no wait for the face to be given up', async () => {
    // A one second fade is two thirds over before the picture's own watch can call it one, and by then she
    // has been less than plainly herself for several frames that were taken as sightings. The tracker holds
    // nothing here, so the picture's watch is the only one: her face itself is read in the tracker's box.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 40 };
    const ben = { who: BEN, cx: 80, cy: 100, size: 40 };
    const hold = 45;
    const fade = 30;
    const frames = crossFade({ shot: 1, people: [anna] }, { shot: 2, people: [ben] }, hold, fade, 75);
    const follower = new FaceFollower(new SceneFinder(), holdingNothing(), frames[0]!, found(anna), 0);
    const steps: FaceStep[] = [];
    // Read as far as the first frame the fade is seen on and she is not found plainly herself - and no further:
    // the footage ends there, a quarter of a second before she would have been given up.
    for (let k = 0; k < frames.length; k++) {
      steps.push(await follower.read(frames[k]!, k * STEP));
      if (steps[k]!.changed === 'fade' && steps[k]!.lost) break;
    }
    follower.end();
    const seen = steps.length - 1;
    expect(steps[seen]!.changed).toBe('fade');
    expect(steps[seen]!.gone).toBeUndefined();
    // Sightings had been taken past the fade's half way...
    expect(steps[seen - 1]!.lost).toBe(false);
    expect(seen - 1).toBeGreaterThan(hold + 0.6 * fade);
    // ...and are taken back there and then, so what is kept ends where she was last plainly herself.
    expect(steps[seen]!.unseenFrom).toBeDefined();
    expect(lastKept(steps)).toBeLessThan(hold + 0.6 * fade);
    expect(lastKept(steps)).toBeGreaterThan(hold);
  });

  it('keeps a face that is still itself through a title fading in over its shot', async () => {
    const anna = { who: ANNA, cx: 80, cy: 80, size: 36 };
    const scene: Scene = { shot: 1, people: [anna] };
    const under = frameOf(scene);
    const frames = Array.from({ length: 110 }, (_, k) => {
      const f = Math.min(1, Math.max(0, (k - 40) / 30));
      if (f === 0) return under;
      const frame: LumaFrame = { width: W, height: H, data: Uint8Array.from(under.data as Uint8Array, (v, i) => (Math.floor(i / W) > 0.6 * H ? v * (1 - f) + 250 * f : v)) };
      SCENES.set(frame, scene);
      return frame;
    });
    const follower = new FaceFollower(new SceneFinder(), flows(), frames[0]!, found(anna), 0);
    const steps: FaceStep[] = [];
    for (let k = 0; k < frames.length; k++) steps.push(await follower.read(frames[k]!, k * STEP));
    follower.end();
    // The watch did say a picture was arriving, and she was found plainly herself on every frame of it.
    expect(steps.some(step => step.changed === 'fade')).toBe(true);
    expect(steps.some(step => step.gone)).toBe(false);
    for (const step of steps) expect(step.lost).toBe(false);
    expect(steps.some(step => step.unseenFrom !== undefined)).toBe(false);
  });

  it('does not follow a face through a slow cross-fade into somebody else where nothing else in the picture changes', async () => {
    // The same room and the same chair, and Ben where Anna was: the picture's grid hardly moves, so its own
    // watch says nothing. Her face, held still in the tracker's box, goes from her to him in a straight line.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 40 };
    const ben = { who: BEN, cx: 80, cy: 100, size: 40 };
    for (const seconds of [1, 2, 4]) {
      const hold = 45;
      const fade = Math.round((seconds * 1000) / STEP);
      const frames = crossFade({ shot: 1, people: [anna] }, { shot: 1, people: [ben] }, hold, fade, 75);
      const whole = new SceneWatch();
      expect(frames.some((frame, k) => whole.push(frame, k * STEP) !== null)).toBe(false);
      const steps = await read(frames, anna, holding());
      const last = steps.length - 1;
      expect(steps[last]!.gone).toBe(true);
      expect(last).toBeLessThan(hold + fade + 15);
      expect(steps.some(step => step.changed === 'fade')).toBe(true);
      // The path ends about the fade's half way, where she was last plainly herself, as it does where the
      // whole picture fades - and a frame on at most, the tracker's between two of the finder's looks.
      const kept = lastKept(steps);
      expect(kept).toBeGreaterThan(hold);
      expect(kept).toBeLessThanOrEqual(hold + 0.6 * fade + 1);
      for (let k = 0; k <= hold; k++) expect(steps[k]!.lost).toBe(false);
    }
  });

  it('does not follow a face through a slow cross-fade between two shots that both move, into somebody else', { timeout: SLOW_TEST_MS }, async () => {
    // Two cameras each moving past somebody who stays put in the frame: the whole picture goes nowhere in
    // a straight line, so its own watch does not call it a fade, and the two faces stay one on the other.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 40 };
    const ben = { who: BEN, cx: 80, cy: 100, size: 40 };
    for (const seconds of [1, 2, 4]) {
      const hold = 45;
      const fade = Math.round((seconds * 1000) / STEP);
      const frames = crossFadePlaying(
        k => ({ shot: 1, people: [anna], pan: 2.5 * k }),
        k => ({ shot: 2, people: [ben], pan: -2 * k }),
        hold,
        fade,
        75,
      );
      const whole = new SceneWatch();
      expect(frames.some((frame, k) => whole.push(frame, k * STEP) === 'fade')).toBe(false);
      const steps = await read(frames, anna, holding());
      const last = steps.length - 1;
      expect(steps[last]!.gone).toBe(true);
      expect(last).toBeLessThan(hold + fade + 15);
      const kept = lastKept(steps);
      expect(kept).toBeGreaterThan(hold);
      expect(kept).toBeLessThanOrEqual(hold + 0.6 * fade + 1);
      for (let k = 0; k <= hold; k++) expect(steps[k]!.lost).toBe(false);
    }
  });

  it('holds a face to its first look once the face itself has been seen fading, however little the tracker holds after that', { timeout: SLOW_TEST_MS }, async () => {
    // The same room, Ben fading in over Anna in two seconds. The tracker holds until the fade has been seen
    // in its box, and from then on loses its hold every quarter of a second: each new start is too short to
    // read a fade by, so it is never seen a second time.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 40 };
    const ben = { who: BEN, cx: 80, cy: 100, size: 40 };
    const hold = 45;
    const fade = 60;
    const frames = crossFade({ shot: 1, people: [anna] }, { shot: 1, people: [ben] }, hold, fade, 75);
    let passes = 0;
    let fades = 0;
    const stumbling = (box: TrackerBox): FlowPass => {
      const first = passes++ === 0;
      let reads = 0;
      return {
        here: true,
        end() {},
        async read(): Promise<TrackerState> {
          reads++;
          const lost = first ? fades > 0 && reads > hold + 0.3 * fade : reads > 8;
          return { cx: box.cx, cy: box.cy, w: box.w, h: box.h, scale: 1, angle: 0, confidence: lost ? 0 : 0.9, lost };
        },
      };
    };
    const follower = new FaceFollower(new SceneFinder(), stumbling, frames[0]!, found(anna), 0);
    const steps: FaceStep[] = [];
    for (let k = 0; k < frames.length; k++) {
      steps.push(await follower.read(frames[k]!, k * STEP));
      if (steps[k]!.changed === 'fade') fades++;
      if (steps[k]!.gone) break;
    }
    follower.end();
    // Seen fading once, about a third of the way across, while she was still plainly herself...
    const seen = steps.findIndex(step => step.changed === 'fade');
    expect(seen).toBeGreaterThan(hold);
    expect(seen).toBeLessThan(hold + 0.5 * fade);
    expect(steps[seen]!.lost).toBe(false);
    expect(passes).toBeGreaterThan(1);
    expect(steps.filter(step => step.changed === 'fade').length).toBeLessThan(0.3 * fade);
    // ...and that is enough: nobody is taken for her after she stops being, and the path ends in the fade.
    expect(steps.at(-1)!.gone).toBe(true);
    expect(lastKept(steps)).toBeLessThanOrEqual(hold + 0.6 * fade + 1);
    expect(lastKept(steps)).toBeGreaterThan(hold);
  });

  it('does not take scenery drifting slowly past a face that holds still for a fade', { timeout: SLOW_TEST_MS }, async () => {
    // A slow, steady drift moves everything round her in a straight line for seconds on end. Her face, which
    // is all that is read for it, has not moved at all.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 40 };
    for (const speed of [0.1, 0.25, 0.5]) {
      const frames = Array.from({ length: 150 }, (_, k) => frameOf({ shot: 1, people: [anna], pan: speed * k }));
      const steps = await read(frames, anna, flows());
      expect(steps).toHaveLength(150);
      expect(steps.some(step => step.changed !== undefined)).toBe(false);
      for (const step of steps) expect(step.lost).toBe(false);
    }
  });

  it('keeps a face that tilts and grows slowly, whatever the box round it reads on the way', async () => {
    const frames = Array.from({ length: 150 }, (_, k) => frameOf({ shot: 1, people: [{ who: ANNA, cx: 80 + 0.1 * k, cy: 100, size: 36 + 0.06 * k, tilt: 0.2 * k }] }));
    const steps = await read(frames, { who: ANNA, cx: 80, cy: 100, size: 36 }, flows());
    expect(steps).toHaveLength(150);
    expect(steps.some(step => step.gone)).toBe(false);
    for (const step of steps) expect(step.lost).toBe(false);
    expect(steps.some(step => step.unseenFrom !== undefined)).toBe(false);
  });

  it("does not keep the tracker's word for a frame its box shows something else on, where no cut was seen", async () => {
    // The same wall behind, so the picture's watch sees no cut: Anna until frame 5, and from frame 6 Ben in
    // her place, turned away. The tracker holds its box where it was, as pixels that look alike let it.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 32 };
    const ben: Person = { who: BEN, cx: 80, cy: 100, size: 32, unseen: true };
    const frames = Array.from({ length: 14 }, (_, k) => frameOf({ shot: 1, people: [k < 6 ? anna : ben] }));
    const steps = await read(frames, anna, holding());
    expect(steps.some(step => step.changed !== undefined)).toBe(false);
    // Frame 6 is the tracker's alone, a moment after the finder's last sighting - and already not its to
    // answer for: not a frame a path ends on.
    expect(steps[5]!.lost).toBe(false);
    expect(steps[5]!.unseen).toBeUndefined();
    expect(steps[6]!.unseen).toBe(true);
    expect(steps[6]!.unsure).toBe(true);
    for (let k = 7; k < steps.length; k++) expect(steps[k]!.unsure ?? steps[k]!.lost).toBe(true);
    // Where the box still shows her, turned away, its word stands for the moment it always has.
    const turned = Array.from({ length: 14 }, (_, k) => frameOf({ shot: 1, people: [{ ...anna, unseen: k >= 6 }] }));
    const there = await read(turned, anna, holding());
    expect(there[6]!.unseen).toBe(true);
    expect(there[6]!.unsure).toBeUndefined();
  });

  it('does not let the tracker answer for the frame between two looks once its box shows something else', async () => {
    // The finder looks on every other frame, and the tracker answers for the one between. Here the picture
    // becomes another on such a frame, with no cut for the watch to see.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 32 };
    const ben: Person = { who: BEN, cx: 80, cy: 100, size: 32, unseen: true };
    const frames = Array.from({ length: 10 }, (_, k) => frameOf({ shot: 1, people: [k < 5 ? anna : ben] }));
    const finder = new SceneFinder();
    const follower = new FaceFollower(finder, holding(), frames[0]!, found(anna), 0);
    const steps: FaceStep[] = [];
    const calls: number[] = [];
    for (let k = 0; k < frames.length; k++) {
      const before = finder.calls;
      steps.push(await follower.read(frames[k]!, k * STEP));
      calls.push(finder.calls - before);
    }
    follower.end();
    // Frame 3 was the tracker's, between the looks of frames 2 and 4, and the finder was not asked.
    expect(calls[3]).toBe(0);
    expect(steps[3]!.unseen).toBeUndefined();
    // Frame 5 would have been too. Its box shows somebody else, so the finder is asked, and does not see her.
    expect(calls[5]).toBeGreaterThan(0);
    expect(steps[5]!.unseen).toBe(true);
    expect(steps[5]!.unsure).toBe(true);
  });

  it('takes a face up again where it was in a picture that has not changed, at what it takes one the tracker brought', async () => {
    // Out of the picture for a few frames - the tracker loses her - and back a little to one side, looking
    // half like somebody else: a face it would not take across a cut.
    const anna = { who: ANNA, cx: 80, cy: 100, size: 32 };
    const back: Person = { who: BEN, cx: 86, cy: 100, size: 32, shares: { like: ANNA, much: 0.4 } };
    const looks = new FaceLooks(frameOf({ shot: 1, people: [anna] }), found(anna), 0);
    const alike = looks.like(frameOf({ shot: 1, people: [back] }), found(back), 1000);
    expect(alike).toBeGreaterThan(SAME_FACE);
    expect(alike).toBeLessThan(FOUND_AGAIN);
    const scenes: Scene[] = Array.from({ length: 16 }, (_, k) => ({ shot: 1, people: k < 8 ? [anna] : k < 11 ? [] : [back] }));
    const { steps } = await follow(scenes);
    expect(steps[9]!.lost).toBe(true);
    expect(steps[11]!.lost).toBe(false);
    expect(steps[11]!.cx + 0.5).toBeCloseTo(86, 3);
    // And the same face further off than its own width is not where she was: only how it looks counts there.
    const far: Scene[] = Array.from({ length: 16 }, (_, k) => ({ shot: 1, people: k < 8 ? [anna] : k < 11 ? [] : [{ ...back, cx: 80 + 40 }] }));
    expect((await follow(far)).steps[11]!.lost).toBe(true);
  });
});
