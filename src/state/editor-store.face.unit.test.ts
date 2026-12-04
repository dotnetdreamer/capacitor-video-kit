import { beforeEach, describe, expect, it } from 'vitest';
import {
  defaultClipEdit,
  emptyManifest,
  isOverlayVisibleAt,
  trackedPoseAt,
  type EditClip,
  type EditManifest,
  type EditOverlay,
  type EditTrack,
  type EditVideoTrack,
} from '../editor';

import type { FaceFinder, FaceRegion, FoundFace } from '../editor/face-follow';
import type { LumaFrame } from '../editor/object-tracker';
import { resolveEditorHost } from '../host/defaults';
import type { EditorSource } from '../host/host.types';
import { TrackStoppedError, type TrackFrame, type TrackFrameSource } from '../video-composer/web/track-frames';
import { EditorStore } from './editor-store';

/*
 * A sticker put on a face, as the store drives it: the faces a dragged layer is offered, what letting go on
 * one does, and what lands on the post when the run is over. The footage is made up - a face standing still
 * on a noisy background for two seconds, then a cut to a shot with nobody in it - and so is the finder,
 * which reads where the face was drawn rather than the frame. The box tracker under it is the real one.
 */

const W = 90;
const H = 160;
const STEP = 1000 / 30;
/** The face: 24 pixels a side, its middle at (45, 60), there until [CUT_MS]. */
const FACE = { x: 45, y: 60, size: 24 };
const CUT_MS = 2000;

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

function picture(withFace: boolean): Uint8Array {
  const shot = withFace ? 1 : 2;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = 30 + 190 * noise(x / 25, y / 25, shot) + 20 * noise(x / 4, y / 4, shot + 7);
      const u = (x + 0.5 - FACE.x) / FACE.size;
      const w = (y + 0.5 - FACE.y) / FACE.size;
      if (withFace && Math.abs(u) <= 0.5 && Math.abs(w) <= 0.5) v = 20 + 215 * noise((u + 0.5) * 6, (w + 0.5) * 6, 101);
      out[y * W + x] = Math.min(255, Math.max(0, v));
    }
  }
  return out;
}

const WITH_FACE = picture(true);
const EMPTY = picture(false);

/** The made-up footage, as a file `aspect` wide for its height says it is: upright, unless told otherwise. */
function footage(aspect = 720 / 1280) {
  let opened = 0;
  let read = 0;
  const source: TrackFrameSource = {
    width: W,
    height: H,
    aspect,
    durationMs: 10_000,
    async *frames(fromMs: number, toMs: number, signal: AbortSignal): AsyncGenerator<TrackFrame> {
      for (let k = Math.floor(fromMs / STEP + 1e-9); k * STEP <= toMs + 1e-9; k++) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (signal.aborted) throw new TrackStoppedError('stopped');
        read++;
        yield { timeMs: k * STEP, luma: k * STEP < CUT_MS ? WITH_FACE : EMPTY };
      }
    },
    close() {},
  };
  return {
    open: async () => {
      opened++;
      return source;
    },
    opened: () => opened,
    read: () => read,
  };
}

/**
 * A finder that sees the face in the shot it is in, when the square it is shown has it and it fills enough
 * of it - for its first `looks` looks, where that is given: a face read on the frame a run starts from and
 * never again.
 */
function finder(looks = Infinity): FaceFinder {
  let asked = 0;
  return {
    find(frame: LumaFrame, region: FaceRegion): FoundFace[] {
      if (++asked > looks) return [];
      if (frame.data !== WITH_FACE) return [];
      if (Math.abs(FACE.x - region.cx) > region.side / 2 || Math.abs(FACE.y - region.cy) > region.side / 2) return [];
      if (FACE.size < 0.1 * region.side || FACE.size > 0.9 * region.side) return [];
      return [
        {
          cx: FACE.x,
          cy: FACE.y,
          w: FACE.size,
          h: FACE.size,
          score: 0.9,
          eyes: [
            { x: FACE.x - 0.2 * FACE.size, y: FACE.y - 0.12 * FACE.size },
            { x: FACE.x + 0.2 * FACE.size, y: FACE.y - 0.12 * FACE.size },
          ],
        },
      ];
    },
  };
}

/**
 * A finder that sees faces the size of the drawn one, each `dx` pixels to the right of it and as sure as
 * `score`, in the shot the drawn one is in: with a `dx` of nothing, the drawn face itself; with more, somebody
 * whose face overlaps it.
 */
function seeing(faces: { dx: number; score: number }[]): FaceFinder {
  return {
    find(frame: LumaFrame, region: FaceRegion): FoundFace[] {
      if (frame.data !== WITH_FACE) return [];
      if (FACE.size < 0.1 * region.side || FACE.size > 0.9 * region.side) return [];
      return faces
        .filter(face => Math.abs(FACE.x + face.dx - region.cx) <= region.side / 2 && Math.abs(FACE.y - region.cy) <= region.side / 2)
        .map(face => ({
          cx: FACE.x + face.dx,
          cy: FACE.y,
          w: FACE.size,
          h: FACE.size,
          score: face.score,
          eyes: [
            { x: FACE.x + face.dx - 0.2 * FACE.size, y: FACE.y - 0.12 * FACE.size },
            { x: FACE.x + face.dx + 0.2 * FACE.size, y: FACE.y - 0.12 * FACE.size },
          ] as const,
        }));
    },
  };
}

function clip(id: string, outMs: number, over: Partial<EditClip> = {}): EditClip {
  return { ...defaultClipEdit(id, outMs), ...over };
}

/** A sticker from the start of the post to its end, on the face unless `over` says otherwise. */
function sticker(over: Partial<EditOverlay> = {}): EditOverlay {
  return {
    id: 's',
    kind: 'sticker',
    emoji: '😀',
    assetId: null,
    cx: FACE.x / W,
    cy: FACE.y / H,
    scale: 1,
    rotationDeg: 0,
    opacity: 1,
    startMs: 0,
    endMs: 0,
    ...over,
  } as EditOverlay;
}

function caption(): EditOverlay {
  return {
    id: 't',
    kind: 'text',
    text: 'Hi',
    styleId: 'classic',
    color: '#ffffff',
    effect: 'shadow',
    align: 'center',
    cx: 0.5,
    cy: 0.8,
    scale: 1,
    rotationDeg: 0,
    opacity: 1,
    startMs: 0,
    endMs: 0,
  } as EditOverlay;
}

/**
 * The time allowed each test here. Several follow a box or a face through seconds of made-up footage with the
 * real tracker, a frame a timer tick: about two seconds on a quiet machine, and past the usual five on one
 * that is busy with something else.
 */
const TEST_MS = 30_000;

describe('EditorStore, a layer put on a face', { timeout: TEST_MS }, () => {
  let store: EditorStore;
  let made: ReturnType<typeof footage>;

  function load(overlays: EditOverlay[], tracks?: EditTrack[], clips: EditClip[] = [clip('a', 6000)], videoTracks: EditVideoTrack[] = []): void {
    const every = [...clips, ...videoTracks.flatMap(track => track.clips)];
    const sources: EditorSource[] = every.map(c => ({ key: c.clipKey, fileName: `${c.clipKey}.mp4`, playbackUrl: `https://example.test/${c.clipKey}.mp4` }));
    const m: EditManifest = { ...emptyManifest(), clips, overlays, ...(tracks ? { tracks } : {}), videoTracks };
    m.output = { width: 720, height: 1280, fps: 30 };
    store.load(sources, new Map(every.map(c => [c.clipKey, c.outMs])), m);
    for (const c of every) store.noteSourceShape(c.clipKey, 720 / 1280);
  }

  const layer = (id = 's') => store.manifest.value.overlays.find(o => o.id === id)!;

  async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 5000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 2));
    if (!done()) throw new Error('timed out');
  }

  /** The faces looked for at `atMs`, and waited for. */
  async function faces(atMs = 500): Promise<void> {
    store.seek(atMs);
    store.lookForFaces();
    await until(() => store.trackFaces.value.length > 0);
  }

  /** The run a drop started, waited out. */
  const landed = () => until(() => store.tracks.value.length > 0 && !store.trackRun.value);

  beforeEach(() => {
    store = new EditorStore(resolveEditorHost());
    store.attachPlayer({
      seek: ms => (store.playheadMs.value = ms),
      play: () => (store.playing.value = true),
      pause: () => (store.playing.value = false),
    });
    made = footage();
    store.openTrackFootage = made.open;
    store.loadFaces = async () => finder();
    // Nothing here can be measured ahead of being opened, unless a test says it can: a file's own header and
    // a picture's size are the page's to read, and there is no page.
    store.probeTrackFootage = async () => {
      throw new Error('not measured');
    };
    store.probePicture = async () => null;
  });

  it('finds the faces on the frame at the playhead, each as its box on the frame', async () => {
    load([sticker()]);
    await faces();
    const [face] = store.trackFaces.value;
    expect(store.trackFaces.value).toHaveLength(1);
    expect(face!.cx).toBeCloseTo(FACE.x / W, 3);
    expect(face!.cy).toBeCloseTo(FACE.y / H, 3);
    expect(face!.w).toBeCloseTo(FACE.size / W, 3);
    expect(face!.h).toBeCloseTo(FACE.size / H, 3);
  });

  it('finds none on a frame with nobody in it, and none where the page has no finder', async () => {
    load([sticker()]);
    store.seek(3000);
    store.lookForFaces();
    await until(() => made.read() >= 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(store.trackFaces.value).toHaveLength(0);

    store.loadFaces = async () => null;
    const opened = made.opened();
    store.seek(500);
    store.lookForFaces();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(store.trackFaces.value).toHaveLength(0);
    // Not even opened: with nothing to look with there is nothing to read.
    expect(made.opened()).toBe(opened);
  });

  it('does not read the frame again for a sticker picked up a second time on it', async () => {
    load([sticker()]);
    await faces();
    const opened = made.opened();
    store.forgetFaces();
    expect(store.trackFaces.value).toHaveLength(0);
    store.lookForFaces();
    await until(() => store.trackFaces.value.length > 0);
    expect(made.opened()).toBe(opened);
  });

  it('lets the faces go when the frame is left, and a look that lands after that says nothing', async () => {
    load([sticker()]);
    store.seek(500);
    store.lookForFaces();
    store.forgetFaces();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(store.trackFaces.value).toHaveLength(0);
  });

  it('does not offer a face a track follows already', async () => {
    const frames = Array.from({ length: 61 }, (_, k) => Math.round(k * STEP));
    const track: EditTrack = {
      id: 'k',
      name: 'Face 1',
      hue: 0,
      clipId: 'a',
      clipKey: 'a',
      aspect: 720 / 1280,
      box: { w: FACE.size / W, h: FACE.size / H },
      atMs: frames,
      x: frames.map(() => FACE.x / W),
      y: frames.map(() => FACE.y / H),
      scale: frames.map(() => 1),
      turn: frames.map(() => 0),
    };
    load([sticker()], [track]);
    store.seek(500);
    store.lookForFaces();
    await until(() => made.read() >= 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(store.trackFaces.value).toHaveLength(0);
  });

  it('lands a layer on a face from a little past its box, and a tap only from inside it', async () => {
    load([sticker()]);
    await faces();
    const face = store.trackFaces.value[0]!;
    const past = face.cx + face.w / 2 + 0.05;
    expect(store.trackFaceAt(face.cx, face.cy)?.id).toBe(face.id);
    expect(store.trackFaceAt(past, face.cy)?.id).toBe(face.id);
    expect(store.trackFaceAt(past, face.cy, true)).toBeNull();
    expect(store.trackFaceAt(face.cx + face.w, face.cy)).toBeNull();
  });

  it('offers faces to a sticker and to a photo, and not to a text', () => {
    const photo = { ...sticker({ id: 'p' }), kind: 'image', uri: 'blob:x', fileName: 'x.png', aspect: 1 } as unknown as EditOverlay;
    load([sticker(), caption(), photo]);
    expect(store.offersFaces('s')).toBe(true);
    expect(store.offersFaces('p')).toBe(true);
    expect(store.offersFaces('t')).toBe(false);
    expect(store.offersFaces('nobody')).toBe(false);
  });

  it('follows the face a sticker is let go on: the sheet opens with the run going, and the sticker lands pinned to it', async () => {
    load([sticker({ cx: 0.2, cy: 0.8 })]);
    await faces();
    // The drag, as the preview makes it: the sticker moved onto the face and let go there.
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.52, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
    expect(store.panel.value).toBe('track');
    expect(store.trackRun.value?.mode).toBe('new');
    // Known to be a face before a frame is read, so its row is named for one from the start.
    expect(store.trackRun.value?.face).toBe(true);
    // The faces were the drag's, and the run has read the one it wanted.
    expect(store.trackFaces.value).toHaveLength(0);
    await landed();

    const track = store.tracks.value[0]!;
    expect(track.name).toBe('Face 1');
    expect(track.box.w).toBeCloseTo(FACE.size / W, 3);
    // Only the part the face was there for: back to the start of the sticker, and on to the cut.
    expect(track.atMs[0]).toBe(0);
    expect(track.atMs.at(-1)).toBe(Math.round(59 * STEP));
    expect(track.lost).toBeUndefined();

    const pinned = layer();
    expect(pinned.follow).toMatchObject({ trackId: track.id, scaleWith: true, turnWith: true });
    // Where the finger left it, not snapped to the face's middle.
    const pose = trackedPoseAt(pinned, store.trackScene.value, 500)!;
    expect(pose.cx).toBeCloseTo(0.52, 2);
    expect(pose.cy).toBeCloseTo(0.38, 2);
    // And on screen for as long as the face is: the sticker ran to the end of the post, and now ends at the cut.
    expect(pinned.startMs).toBe(0);
    expect(pinned.endMs).toBe(2000);
  });

  it('makes the move and the follow two steps, so one undo leaves the sticker where it was let go', async () => {
    load([sticker({ cx: 0.2, cy: 0.8 })]);
    await faces();
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.52, cy: 0.38 } : o)) }));
    store.dropOnFace('s', store.trackFaces.value[0]!.id);
    await landed();
    store.undo();
    expect(layer().follow).toBeUndefined();
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().cx).toBeCloseTo(0.52, 4);
    expect(layer().endMs).toBe(0);
    store.undo();
    expect(layer().cx).toBeCloseTo(0.2, 4);
  });

  /** A sticker dragged from the corner onto the face and let go there, as the preview makes the drag. */
  async function dropOnTheFace(): Promise<void> {
    load([sticker({ cx: 0.2, cy: 0.8 })]);
    await faces();
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.52, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
  }

  it('calls the run off when the drop that started it is undone, so the sticker is not pinned behind the undo', async () => {
    await dropOnTheFace();
    expect(store.trackRun.value).not.toBeNull();
    store.undo();
    // The move is taken back, and the run with it: nothing is still reading the footage.
    expect(store.trackRun.value).toBeNull();
    expect(layer().cx).toBeCloseTo(0.2, 4);
    const read = made.read();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(made.read()).toBeLessThanOrEqual(read + 2);
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(layer().cx).toBeCloseTo(0.2, 4);
    expect(layer().endMs).toBe(0);
    // And redone, the move is back and still nothing follows anything.
    store.redo();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(layer().cx).toBeCloseTo(0.52, 4);
    expect(layer().follow).toBeUndefined();
    expect(store.manifest.value.tracks).toBeUndefined();
  });

  it('calls a run off when a step is redone under it', async () => {
    load([sticker({ cx: 0.2, cy: 0.8 })]);
    store.commit('Move', m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.3 } : o)) }));
    store.undo();
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    store.openTrack();
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    void store.startTracking();
    await until(() => !!store.trackRun.value && made.read() > 3);
    store.redo();
    expect(store.trackRun.value).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(layer().cx).toBeCloseTo(0.3, 4);
  });

  it('has no faces to offer the moment the playhead is anywhere but the frame they were found on', async () => {
    load([sticker()]);
    await faces(500);
    const face = store.trackFaces.value[0]!;
    // The customer seeks: gone at once, not when the next look gets round to it.
    store.seek(3000);
    expect(store.trackFaces.value).toHaveLength(0);
    expect(store.trackFaceAt(face.cx, face.cy, true)).toBeNull();

    // The player moves its own playhead, which nobody tells the store about.
    await faces(500);
    expect(store.trackFaces.value).toHaveLength(1);
    store.playheadMs.value = 3000;
    expect(store.trackFaces.value).toHaveLength(0);
    expect(store.trackFaceAt(face.cx, face.cy, true)).toBeNull();
    expect(store.dropOnFace('s', face.id)).toBe(false);
  });

  it('does not light the faces of a frame the playhead left while they were being looked for', async () => {
    load([sticker()]);
    store.seek(500);
    store.lookForFaces();
    store.playheadMs.value = 3000;
    await until(() => made.read() >= 1);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(store.trackFaces.value).toHaveLength(0);
  });

  it('has no faces to offer once an undo has put another frame of the clip under the playhead', async () => {
    // At twice its speed the clip is three seconds in at 1.5 s, past its cut, with nobody there. Put back to
    // its own speed it is 1.5 s in, on the face.
    load([sticker()], undefined, [clip('a', 6000, { speed: 2 })]);
    store.commit('Speed', m => ({ ...m, clips: m.clips.map(c => ({ ...c, speed: 1 })) }));
    await faces(1500);
    const face = store.trackFaces.value[0]!;
    store.undo();
    // The playhead has not moved, and the picture under it is another one.
    expect(store.playheadMs.value).toBe(1500);
    expect(store.manifest.value.clips[0]!.speed).toBe(2);
    expect(store.trackFaces.value).toHaveLength(0);
    expect(store.trackFaceAt(face.cx, face.cy, true)).toBeNull();
    expect(store.dropOnFace('s', face.id)).toBe(false);
    expect(store.trackRun.value).toBeNull();
  });

  it('has no faces to offer once an undo has put another clip under the playhead', async () => {
    // Clip b has nobody in it. With a moved in front of it the playhead is on the face; undone, it is on b.
    const nobodyIn: TrackFrameSource = {
      width: W,
      height: H,
      aspect: 720 / 1280,
      durationMs: 10_000,
      async *frames(fromMs: number, toMs: number): AsyncGenerator<TrackFrame> {
        for (let k = Math.floor(fromMs / STEP + 1e-9); k * STEP <= toMs + 1e-9; k++) yield { timeMs: k * STEP, luma: EMPTY };
      },
      close() {},
    };
    store.openTrackFootage = async (uri: string) => (uri.includes('/b.') ? nobodyIn : made.open());
    load([sticker()], undefined, [clip('b', 3000), clip('a', 6000)]);
    store.noteSourceShape('b', 720 / 1280);
    store.commit('Move clip', m => ({ ...m, clips: [m.clips[1]!, m.clips[0]!] }));
    await faces(500);
    const face = store.trackFaces.value[0]!;
    store.undo();
    expect(store.playheadMs.value).toBe(500);
    expect(store.manifest.value.clips[0]!.id).toBe('b');
    expect(store.trackFaces.value).toHaveLength(0);
    expect(store.trackFaceAt(face.cx, face.cy, true)).toBeNull();
    expect(store.dropOnFace('s', face.id)).toBe(false);
  });

  it('keeps the faces through an undo that leaves the picture as it was', async () => {
    load([sticker({ cx: 0.2, cy: 0.8 })]);
    store.commit('Move', m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.3 } : o)) }));
    await faces(500);
    store.undo();
    // The sticker is back where it was, over the same frame of the same clip: its faces are still its faces.
    expect(layer().cx).toBeCloseTo(0.2, 4);
    expect(store.trackFaces.value).toHaveLength(1);
  });

  it('puts nothing on the post for a face the run does not find on the frame it starts from, and says so', async () => {
    // Lit during the drag, and then not there for the run's own first look.
    await dropOnTheFaceWith(finder(0));
    await until(() => !store.trackRun.value);
    // Not followed as a box instead, which would pin the sticker to a patch of picture for as long as it lasts.
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(layer().cx).toBeCloseTo(0.52, 4);
    expect(layer().endMs).toBe(0);
    expect(store.toast.value?.text).toBe('Face not followed. Try another frame');
    expect(store.panel.value).toBe('track');
  });

  it('puts nothing on the post for a face let go on when the finder is not there for the run', async () => {
    await dropOnTheFaceWith(null);
    await until(() => !store.trackRun.value);
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(layer().endMs).toBe(0);
    expect(store.toast.value?.text).toBe('Face not followed. Try another frame');
  });

  it('puts nothing on the post when the run finds only somebody whose face overlaps the one the sticker was let go on', async () => {
    // Lit, and let go on. The run's own look then misses that face and finds another, its middle ten pixels
    // along and inside the first one's box.
    await dropOnTheFaceWith(seeing([{ dx: 10, score: 0.95 }]));
    await until(() => !store.trackRun.value);
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(layer().endMs).toBe(0);
    expect(store.toast.value?.text).toBe('Face not followed. Try another frame');
  });

  it('pins the sticker to the face it was let go on where the run finds that one and another the finder is surer of', async () => {
    await dropOnTheFaceWith(
      seeing([
        { dx: 10, score: 0.99 },
        { dx: 0, score: 0.7 },
      ]),
    );
    await landed();
    const track = store.tracks.value[0]!;
    expect(track.name).toBe('Face 1');
    // The face under the sticker, and not the one ten pixels along.
    expect(track.x[0]! * W).toBeCloseTo(FACE.x, 0);
    expect(layer().follow?.trackId).toBe(track.id);
  });

  it('follows a face tapped on the Track sheet as that face or not at all, and a box moved by hand since as the box it is', async () => {
    load([]);
    store.seek(500);
    store.openNewTrack();
    await store.fitTrackAimAt({ x: FACE.x / W + 0.02, y: FACE.y / H });
    expect(store.trackAim.value!.w).toBeCloseTo(FACE.size / W, 3);
    // The run finds only the face overlapping the one that was tapped.
    store.loadFaces = async () => seeing([{ dx: 10, score: 0.95 }]);
    await store.startTracking();
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(store.toast.value?.text).toBe('Face not followed. Try another frame');

    // The box nudged by hand is no longer the tapped face's own: whatever face is in it is followed.
    const aim = store.trackAim.value!;
    store.setTrackAim({ ...aim, cx: aim.cx + 0.01 });
    await store.startTracking();
    expect(store.tracks.value).toHaveLength(1);
  });

  it('offers the face that can be seen where a video over it is wholly transparent, and follows that one', async () => {
    // A second video laid over the first across the whole frame, at no opacity at all: the face on screen is the base's.
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0 };
    load([sticker({ cx: 0.2, cy: 0.8 })], undefined, undefined, [over]);
    await faces();
    expect(store.trackFaces.value).toHaveLength(1);
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.52, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
    await landed();
    // The clip that is seen, not the one nobody can see.
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('offers a face that nothing follows, where a track follows something in the same place on another video', async () => {
    // The transparent video over the top has a track of its own, right where the face under it is.
    const frames = Array.from({ length: 61 }, (_, k) => Math.round(k * STEP));
    const other: EditTrack = {
      id: 'k',
      name: 'Face 1',
      hue: 0,
      clipId: 'b',
      clipKey: 'b',
      aspect: 720 / 1280,
      box: { w: FACE.size / W, h: FACE.size / H },
      atMs: frames,
      x: frames.map(() => FACE.x / W),
      y: frames.map(() => FACE.y / H),
      scale: frames.map(() => 1),
      turn: frames.map(() => 0),
    };
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0 };
    load([sticker()], [other], undefined, [over]);
    await faces();
    expect(store.trackFaces.value).toHaveLength(1);
    expect(store.trackFaces.value[0]!.source.clipId).toBe('a');
  });

  it('offers a face on a video when a track follows the same footage where it is used a second time, transparent, over it', async () => {
    // The one video twice: as the post's own clip, and again as a layer over the whole frame at no opacity.
    // The layer's copy has a track on the face in it, and at this instant that is where the base's face is too.
    const frames = Array.from({ length: 61 }, (_, k) => Math.round(k * STEP));
    const again: EditClip = { ...clip('a', 6000), id: 'a-again' };
    const onTheLayer: EditTrack = {
      id: 'k',
      name: 'Face 1',
      hue: 0,
      clipId: 'a-again',
      clipKey: 'a',
      aspect: 720 / 1280,
      box: { w: FACE.size / W, h: FACE.size / H },
      atMs: frames,
      x: frames.map(() => FACE.x / W),
      y: frames.map(() => FACE.y / H),
      scale: frames.map(() => 1),
      turn: frames.map(() => 0),
    };
    const over: EditVideoTrack = { id: 'v', clips: [again], startMs: 0, z: 1, opacity: 0 };
    load([sticker()], [onTheLayer], undefined, [over]);
    await faces();
    expect(store.trackFaces.value).toHaveLength(1);
    expect(store.trackFaces.value[0]!.source.clipId).toBe('a');
  });

  it('offers a track to let a layer go on only where the thing it follows can be seen', async () => {
    const frames = Array.from({ length: 61 }, (_, k) => Math.round(k * STEP));
    const path = {
      aspect: 720 / 1280,
      box: { w: FACE.size / W, h: FACE.size / H },
      atMs: frames,
      x: frames.map(() => FACE.x / W),
      y: frames.map(() => FACE.y / H),
      scale: frames.map(() => 1),
      turn: frames.map(() => 0),
    };
    const onTheBase: EditTrack = { id: 'base', name: 'Face 1', hue: 0, clipId: 'a', clipKey: 'a', ...path };
    const onTheLayer: EditTrack = { id: 'layer', name: 'Face 2', hue: 1, clipId: 'b', clipKey: 'b', ...path };
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0 };
    load([sticker()], [onTheBase, onTheLayer], undefined, [over]);
    store.seek(500);
    const [base, layerTrack] = store.tracks.value;
    // The layer draws nothing: the thing on it is not there to be let go on, and the one under it is.
    expect(store.trackThingSeen(base!)).toBe(true);
    expect(store.trackThingSeen(layerTrack!)).toBe(false);
    // Brought up to full opacity it is in front, and what is under it is behind a picture.
    store.commit('Opacity', m => ({ ...m, videoTracks: m.videoTracks.map(track => ({ ...track, opacity: 1 })) }));
    expect(store.trackThingSeen(base!)).toBe(false);
    expect(store.trackThingSeen(layerTrack!)).toBe(true);
  });

  it('drops the answer to a tap on the Track sheet that lands after the picture under the tap has changed', async () => {
    load([]);
    store.seek(500);
    store.openNewTrack();
    // The frame the tap asks for is slow in coming.
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const open = made.open;
    store.openTrackFootage = async () => {
      await held;
      return open();
    };
    const tapped = store.fitTrackAimAt({ x: FACE.x / W + 0.02, y: FACE.y / H });
    // Meanwhile the customer has moved on, to the shot with nobody in it.
    store.seek(3000);
    release();
    await tapped;
    // The box is the plain one a tap puts down, round the tap: not the box of a face that is not on this picture.
    expect(store.trackAim.value!.cx).toBeCloseTo(FACE.x / W + 0.02, 3);
    expect(store.trackAim.value!.w).toBeGreaterThan(0.29);
    // And nothing is left waiting for a fit that will not come.
    expect(store.trackLockOn.value?.fitted).not.toBe(false);
    // Track from here follows what is in the box on this picture as a box: no face is asked for, and none is said to have been lost.
    store.openTrackFootage = made.open;
    await store.startTracking();
    expect(store.toast.value?.text).not.toBe('Face not followed. Try another frame');
    expect(store.tracks.value.every(track => !track.name.startsWith('Face'))).toBe(true);
  });

  it("puts the Track sheet's box on the video that can be seen, under one that is wholly transparent", async () => {
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0 };
    load([], undefined, undefined, [over]);
    store.seek(500);
    store.openNewTrack();
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    await store.startTracking();
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('has no faces to offer once an undo has made the video they are on wholly transparent', async () => {
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0 };
    load([sticker()], undefined, undefined, [over]);
    store.commit('Opacity', m => ({ ...m, videoTracks: m.videoTracks.map(track => ({ ...track, opacity: 1 })) }));
    await faces(500);
    const face = store.trackFaces.value[0]!;
    store.undo();
    // The same playhead, the same clips in the same places - and the top one no longer to be seen.
    expect(store.manifest.value.videoTracks[0]!.opacity).toBe(0);
    expect(store.trackFaces.value).toHaveLength(0);
    expect(store.dropOnFace('s', face.id)).toBe(false);
  });

  it('puts a new sticker on the frame under the playhead, wherever playback happened to stop', () => {
    load([]);
    // Where a paused playhead rests is the player's to say, and rarely a whole millisecond.
    for (const at of [1252.946, 1313.461, 1000, 0.7]) {
      store.seek(at);
      const id = store.addSticker({ emoji: '😀' })!;
      const added = store.manifest.value.overlays.find(o => o.id === id)!;
      expect(added.startMs).toBeLessThanOrEqual(at);
      expect(at - added.startMs).toBeLessThan(1);
      // On screen on the frame it was added on: there to be seen, and to be picked up.
      expect(isOverlayVisibleAt(added, store.playheadMs.value, store.totalMs.value)).toBe(true);
    }
  });

  it("keeps the faces a look finds when the video's shape is only learnt while it is looking", async () => {
    // A phone's WebView says what shape a video is once it has a frame of it to show, which can be after a
    // sticker has been picked up: here, between the look starting and the look landing.
    const only = clip('a', 6000);
    const m: EditManifest = { ...emptyManifest(), clips: [only], overlays: [sticker()], videoTracks: [] };
    m.output = { width: 720, height: 1280, fps: 30 };
    store.load([{ key: only.clipKey, fileName: 'a.mp4', playbackUrl: 'https://example.test/a.mp4' }], new Map([[only.clipKey, only.outMs]]), m);
    store.seek(500);
    const before = store.trackPicture.value;
    store.lookForFaces();
    store.noteSourceShape(only.clipKey, 720 / 1280);
    // The same picture, whatever is known of its shape.
    expect(store.trackPicture.value).toBe(before);
    await until(() => store.trackFaces.value.length > 0);
    expect(store.trackFaces.value).toHaveLength(1);
    expect(store.trackFaces.value[0]!.cx).toBeCloseTo(FACE.x / W, 3);
    expect(store.trackFaces.value[0]!.cy).toBeCloseTo(FACE.y / H, 3);
    // And an edit that does put another picture there is still one: the clip cropped.
    store.commit('Crop', mm => ({ ...mm, clips: mm.clips.map(c => ({ ...c, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } })) }));
    expect(store.trackPicture.value).not.toBe(before);
    expect(store.trackFaces.value).toHaveLength(0);
  });

  it('offers the face on the video that is most of what shows, under a video drawn fainter than that over it', async () => {
    // A second video over the whole frame at 40%: it is two fifths of the picture, and the post's own clip
    // under it three fifths. Both have a face in the same place, and the one on screen is mostly the base's.
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0.4 };
    load([sticker({ cx: 0.2, cy: 0.8 })], undefined, undefined, [over]);
    await faces();
    expect(store.trackFaces.value).toHaveLength(1);
    expect(store.trackFaces.value[0]!.source.clipId).toBe('a');
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.52, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
    await landed();
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('offers the face on the video in front once it is most of what shows, and at an even share', async () => {
    for (const opacity of [0.5, 0.6, 1]) {
      const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity };
      load([sticker()], undefined, undefined, [over]);
      await faces();
      expect(store.trackFaces.value).toHaveLength(1);
      expect(store.trackFaces.value[0]!.source.clipId).toBe('b');
      store.forgetFaces();
    }
    // Three deep: 40% of the top one, 60% x 40% of the one under it, and 36% of the post's own clip. The top one.
    const middle: EditVideoTrack = { id: 'v1', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0.4 };
    const top: EditVideoTrack = { id: 'v2', clips: [clip('c', 6000)], startMs: 0, z: 2, opacity: 0.4 };
    load([sticker()], undefined, undefined, [middle, top]);
    await faces();
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['c']);
  });

  it('has no faces to offer once an edit has left the video they are on the fainter of two', async () => {
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0.8 };
    load([sticker()], undefined, undefined, [over]);
    await faces(500);
    const face = store.trackFaces.value[0]!;
    expect(face.source.clipId).toBe('b');
    // The same playhead, the same clips in the same places, and the top one turned down to a fifth.
    store.commit('Opacity', m => ({ ...m, videoTracks: m.videoTracks.map(track => ({ ...track, opacity: 0.2 })) }));
    expect(store.trackFaces.value).toHaveLength(0);
    expect(store.dropOnFace('s', face.id)).toBe(false);
    // Looked for again, the face there is the one under it.
    store.lookForFaces();
    await until(() => store.trackFaces.value.length > 0);
    expect(store.trackFaces.value[0]!.source.clipId).toBe('a');
  });

  it("puts the Track sheet's box, and a track's thing, on the video that is most of what shows", async () => {
    const frames = Array.from({ length: 61 }, (_, k) => Math.round(k * STEP));
    const path = {
      aspect: 720 / 1280,
      box: { w: FACE.size / W, h: FACE.size / H },
      atMs: frames,
      x: frames.map(() => FACE.x / W),
      y: frames.map(() => FACE.y / H),
      scale: frames.map(() => 1),
      turn: frames.map(() => 0),
    };
    const onTheBase: EditTrack = { id: 'base', name: 'Track 1', hue: 0, clipId: 'a', clipKey: 'a', ...path };
    const onTheLayer: EditTrack = { id: 'layer', name: 'Track 2', hue: 1, clipId: 'b', clipKey: 'b', ...path };
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0.4 };
    load([sticker()], [onTheBase, onTheLayer], undefined, [over]);
    store.seek(500);
    const [base, layerTrack] = store.tracks.value;
    expect(store.trackThingSeen(base!)).toBe(true);
    expect(store.trackThingSeen(layerTrack!)).toBe(false);
    store.commit('Opacity', m => ({ ...m, videoTracks: m.videoTracks.map(track => ({ ...track, opacity: 0.6 })) }));
    expect(store.trackThingSeen(base!)).toBe(false);
    expect(store.trackThingSeen(layerTrack!)).toBe(true);

    // And a box drawn on the Track sheet goes on the same one.
    load([], undefined, undefined, [over]);
    store.seek(500);
    store.openNewTrack();
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    await store.startTracking();
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('offers no face while two clips are on screen at once in a transition, and follows a box drawn there as a box', async () => {
    // The second clip comes in under a dissolve over the first one's last 0.6 s: from 2.4 s to 3.0 s the two
    // are on screen at once.
    const second: EditClip = { ...clip('b', 6000), transitionIn: { kind: 'dissolve', durationMs: 600 } };
    const frames = Array.from({ length: 61 }, (_, k) => Math.round(k * STEP));
    const onTheSecond: EditTrack = {
      id: 'k',
      name: 'Track 1',
      hue: 0,
      clipId: 'b',
      clipKey: 'b',
      aspect: 720 / 1280,
      box: { w: FACE.size / W, h: FACE.size / H },
      atMs: frames,
      x: frames.map(() => FACE.x / W + 0.2),
      y: frames.map(() => FACE.y / H + 0.2),
      scale: frames.map(() => 1),
      turn: frames.map(() => 0),
    };
    load([sticker()], [onTheSecond], [clip('a', 3000), second]);
    // Clear of the transition, the second clip is the picture, with its face and its track's thing.
    await faces(3300);
    expect(store.trackFaces.value[0]!.source.clipId).toBe('b');
    expect(store.trackThingSeen(store.tracks.value[0]!)).toBe(true);
    const opened = made.opened();

    // A tenth of a second into it, the frame is mostly the first clip's last moments and a little of the second.
    store.seek(2500);
    expect(store.previewTransition.value).not.toBeNull();
    expect(store.trackFaces.value).toHaveLength(0);
    store.lookForFaces();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(store.trackFaces.value).toHaveLength(0);
    // Not a frame of either clip was read for it.
    expect(made.opened()).toBe(opened);
    expect(store.trackThingSeen(store.tracks.value[0]!)).toBe(false);

    // A tap on the Track sheet's frame there is on nobody's face: the box stays the plain one...
    store.openNewTrack();
    await store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    expect(store.trackAim.value!.w).toBeGreaterThan(FACE.size / W + 0.01);
    // ...and Track follows what is in it as a box, face in the footage or not.
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    await store.startTracking();
    await until(() => !store.trackRun.value);
    expect(store.toast.value?.text).not.toBe('Face not followed. Try another frame');
    expect(store.tracks.value).toHaveLength(2);
    expect(store.tracks.value.every(track => !track.name.startsWith('Face'))).toBe(true);
  });

  it('has no faces to offer once a transition has been put on where the playhead stands', async () => {
    load([sticker()], undefined, [clip('a', 1500), clip('b', 6000)]);
    await faces(1000);
    const face = store.trackFaces.value[0]!;
    expect(face.source.clipId).toBe('a');
    // The same playhead and the same two clips: the second now comes in under a dissolve over the first
    // one's last 0.6 s, which is where the playhead is.
    store.commit('Transition', m => ({ ...m, clips: m.clips.map(c => (c.id === 'b' ? { ...c, transitionIn: { kind: 'dissolve', durationMs: 600 } } : c)) }));
    expect(store.previewTransition.value).not.toBeNull();
    expect(store.trackFaces.value).toHaveLength(0);
    expect(store.dropOnFace('s', face.id)).toBe(false);
  });

  /** The footage made slow to open, as a phone's can be: nothing of it is read until what this hands back is called. */
  function slowFootage(): () => void {
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const open = made.open;
    store.openTrackFootage = async () => {
      await held;
      return open();
    };
    return release;
  }

  it('starts nothing for a Track pressed while a tap was still being fitted, once another picture is under the playhead', async () => {
    // Two clips with the face in the same place in each: the second is on from 3 s.
    load([], undefined, [clip('a', 3000), clip('b', 6000)]);
    store.seek(500);
    const release = slowFootage();
    store.openNewTrack();
    const tapped = store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    expect(store.trackLockOn.value?.fitted).toBe(false);
    // Track, pressed before the fit has landed, and then the playhead taken into the second clip.
    const pressed = store.startTracking();
    store.seek(3500);
    release();
    await tapped;
    await pressed;
    // The press was on the first clip's picture, which is gone: nothing was started on the second.
    expect(store.trackRun.value).toBeNull();
    expect(store.tracks.value).toHaveLength(0);
    // The box is still there, on the picture that is: Track pressed on it follows what is in it, there.
    await store.startTracking();
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('b');
  });

  it('starts nothing for a Track pressed while a tap was still being fitted, once an undo has put another picture where the playhead stands', async () => {
    load([]);
    store.commit('Crop', m => ({ ...m, clips: m.clips.map(c => ({ ...c, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } })) }));
    store.seek(500);
    const release = slowFootage();
    store.openNewTrack();
    const tapped = store.fitTrackAimAt({ x: 0.5, y: 0.35 });
    const pressed = store.startTracking();
    // The playhead has not moved: the crop under it is gone, and with it the picture the tap and the press were on.
    store.undo();
    release();
    await tapped;
    await pressed;
    expect(store.trackRun.value).toBeNull();
    expect(store.tracks.value).toHaveLength(0);
  });

  it('follows the box a tap put down where its fit is still not in a good second after Track was pressed', async () => {
    load([]);
    store.seek(500);
    const release = slowFootage();
    store.openNewTrack();
    const tapped = store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    const put = store.trackAim.value;
    const pressed = store.startTracking();
    // Not lost: the run is under way on the box as the tap left it, and the fit that lands after says nothing.
    await until(() => !!store.trackRun.value);
    expect(store.trackAim.value).toBe(put);
    release();
    await tapped;
    // Still the tap's box while the run has it: a fit that lands under a run moves nothing.
    expect(store.trackRun.value ? store.trackAim.value : put).toBe(put);
    await pressed;
    expect(store.tracks.value).toHaveLength(1);
  });

  it('starts nothing for a Track pressed while a tap was still being fitted, once the box is another box', async () => {
    // Moved by hand, which drops the fit.
    load([]);
    store.seek(500);
    let release = slowFootage();
    store.openNewTrack();
    let tapped = store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    let pressed = store.startTracking();
    store.setTrackAim({ cx: 0.5, cy: 0.8, w: 0.3, h: 0.2 });
    release();
    await tapped;
    await pressed;
    expect(store.trackRun.value).toBeNull();
    expect(store.tracks.value).toHaveLength(0);

    // Put somewhere else by another tap, whose own fit then lands.
    load([]);
    store.seek(500);
    store.openTrackFootage = made.open;
    release = slowFootage();
    store.openNewTrack();
    tapped = store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    pressed = store.startTracking();
    const again = store.fitTrackAimAt({ x: 0.5, y: 0.8 });
    release();
    await Promise.all([tapped, again, pressed]);
    expect(store.trackRun.value).toBeNull();
    expect(store.tracks.value).toHaveLength(0);

    // The sheet shut and opened again, with its box back in the middle.
    load([]);
    store.seek(500);
    store.openTrackFootage = made.open;
    release = slowFootage();
    store.openNewTrack();
    tapped = store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    pressed = store.startTracking();
    store.closePanel();
    store.openNewTrack();
    release();
    await tapped;
    await pressed;
    expect(store.trackRun.value).toBeNull();
    expect(store.tracks.value).toHaveLength(0);
  });

  it('follows the fitted box for a Track pressed while its tap was still being fitted, where nothing else has happened', async () => {
    load([]);
    store.seek(500);
    const release = slowFootage();
    store.openNewTrack();
    const tapped = store.fitTrackAimAt({ x: FACE.x / W + 0.02, y: FACE.y / H });
    const pressed = store.startTracking();
    // Held for the fit: nothing is under way on the thumb-wide box the tap put down.
    expect(store.trackRun.value).toBeNull();
    release();
    await tapped;
    await pressed;
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.name).toBe('Face 1');
    expect(store.tracks.value[0]!.box.w).toBeCloseTo(FACE.size / W, 3);
  });

  it('does not hold Track up for a fit that was dropped when the box was drawn by hand under it', async () => {
    load([]);
    store.seek(500);
    const release = slowFootage();
    store.openNewTrack();
    const tapped = store.fitTrackAimAt({ x: 0.5, y: 0.8 });
    // The customer puts the box on the face themselves before the fit lands, which drops it.
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    release();
    await tapped;
    const running = store.startTracking();
    // Under way from the press, with nothing waited for.
    expect(store.trackRun.value).not.toBeNull();
    await running;
    expect(store.tracks.value).toHaveLength(1);
  });

  it('does not leave a face lit, or follow it in another video, once the video over it is most of what shows by a hair', async () => {
    // Both videos have a face in the same place. The one over the top is at 49.98%: the post's own clip is most of what shows.
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0.4998 };
    load([sticker({ cx: 0.2, cy: 0.8 })], undefined, undefined, [over]);
    await faces();
    const face = store.trackFaces.value[0]!;
    expect(store.trackFaces.value).toHaveLength(1);
    expect(face.source.clipId).toBe('a');
    // Turned up to 50.02%, the top one is.
    store.commit('Opacity', m => ({ ...m, videoTracks: m.videoTracks.map(track => ({ ...track, opacity: 0.5002 })) }));
    expect(store.trackFaces.value.some(lit => lit.source.clipId === 'a')).toBe(false);
    expect(store.dropOnFace('s', face.id)).toBe(false);
    expect(store.trackRun.value).toBeNull();
    // Looked for again, the face there is the top one's.
    store.lookForFaces();
    await until(() => store.trackFaces.value.length > 0);
    expect(store.trackFaces.value.map(lit => lit.source.clipId)).toEqual(['b']);
  });

  it('follows a picked face in its own video, whatever else is most of what shows under its box by then', async () => {
    // The video over the top is three fifths of the picture where the face is, and has a face there itself.
    const over: EditVideoTrack = { id: 'v', clips: [clip('b', 6000)], startMs: 0, z: 1, opacity: 0.6 };
    load([], undefined, undefined, [over]);
    store.seek(500);
    store.openNewTrack();
    const box = { cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H };
    store.setTrackAim(box);
    // The face of the post's own clip, handed to the run as a sticker let go on it hands it over.
    await store.startTracking({ face: { clipId: 'a', ...box } });
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
    expect(store.tracks.value[0]!.name).toBe('Face 1');
  });

  it('follows the face that was tapped, in its own video, where a small video lies over the middle of it', async () => {
    // A small video over the middle of the face in the post's own clip: the rest of the face shows round it.
    const small: EditClip = { ...clip('b', 6000), rect: { x: 0.45, y: 0.35, w: 0.1, h: 0.05 }, fit: 'cover' };
    const over: EditVideoTrack = { id: 'v', clips: [small], startMs: 0, z: 1, opacity: 1 };
    load([], undefined, undefined, [over]);
    store.seek(500);
    store.openNewTrack();
    // A tap on the forehead, clear of the small video.
    await store.fitTrackAimAt({ x: FACE.x / W - 0.08, y: FACE.y / H - 0.05 });
    expect(store.trackAim.value!.cx).toBeCloseTo(FACE.x / W, 3);
    expect(store.trackAim.value!.w).toBeCloseTo(FACE.size / W, 3);
    await store.startTracking();
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
    expect(store.tracks.value[0]!.name).toBe('Face 1');
  });

  /**
   * The post's own clip with the face in it, and `over` laid over it as a second video: loaded with the
   * clip's shape known and nothing said yet of what shape `over` is.
   */
  function loadUnder(over: EditClip, overlays: EditOverlay[] = [sticker()], opacity = 1): void {
    const base = clip('a', 6000);
    const lane: EditVideoTrack = { id: 'v', clips: [over], startMs: 0, z: 1, opacity };
    const m: EditManifest = { ...emptyManifest(), clips: [base], overlays, videoTracks: [lane] };
    m.output = { width: 720, height: 1280, fps: 30 };
    const sources: EditorSource[] = [base, over].map(c => ({ key: c.clipKey, fileName: `${c.clipKey}.mp4`, playbackUrl: `https://example.test/${c.clipKey}.mp4` }));
    store.load(sources, new Map([base, over].map(c => [c.clipKey, c.outMs])), m);
    store.noteSourceShape(base.clipKey, 720 / 1280);
  }

  /**
   * `over` fitted whole inside a rectangle that is wider than it is: its picture is the middle of the
   * rectangle, with a bar of the rectangle either side, and the face in the clip under it is in a bar.
   */
  const inBars = (over: EditClip): EditClip => ({ ...over, rect: { x: 0.4, y: 0.2, w: 0.6, h: 0.35 }, fit: 'contain' });

  it('lights a face in the video underneath once the shape of a picture over it is known, and it is not under the picture', async () => {
    // A photo, which is never read as footage: what shape it is, only its element can say, and has not yet.
    loadUnder(inBars({ ...clip('p', 6000), image: true }));
    store.seek(500);
    store.lookForFaces();
    await new Promise(resolve => setTimeout(resolve, 150));
    // Its rectangle stands in for it until then, and the face is under that.
    expect(store.trackFaces.value).toHaveLength(0);
    const picture = store.trackPicture.value;
    store.noteSourceShape('p', 720 / 1280);
    // The same picture, looked at once: the face that turns out to be in the open is lit.
    expect(store.trackPicture.value).toBe(picture);
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['a']);
    expect(store.trackFaces.value[0]!.cx).toBeCloseTo(FACE.x / W, 3);
  });

  it('does not light a face behind a picture that is turned, while the shape of the picture is not known', async () => {
    // A photo lying across the frame above the face, turned a quarter: as it is drawn, it stands upright
    // over the face. Its element has not said what shape it is.
    loadUnder({ ...clip('p', 6000), image: true, rect: { x: 0.2, y: 0.15, w: 0.6, h: 0.15, rotationDeg: 90 }, fit: 'cover' });
    store.seek(500);
    store.lookForFaces();
    await new Promise(resolve => setTimeout(resolve, 150));
    // Its rectangle stands in for it as the rectangle is placed, turn and all: the face is behind it.
    expect(store.trackFaces.value).toHaveLength(0);
    // And is once the shape is said: a picture that fills its rectangle is where its rectangle is.
    store.noteSourceShape('p', 720 / 1280);
    expect(store.trackFaces.value).toHaveLength(0);
  });

  it('lights a face in the video underneath where the video over it has not said what shape it is, and does not cover it', async () => {
    loadUnder(inBars(clip('b', 6000)));
    store.seek(500);
    store.lookForFaces();
    await until(() => store.trackFaces.value.length > 1);
    // The video's own face, in its picture, and the face under the bar beside it.
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['b', 'a']);
    expect(store.trackFaces.value[1]!.cx).toBeCloseTo(FACE.x / W, 3);
    // Its element saying the same later changes nothing.
    store.noteSourceShape('b', 720 / 1280);
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['b', 'a']);
  });

  it('follows a box in the video underneath where the video over it has not said what shape it is, and does not cover it', async () => {
    loadUnder(inBars(clip('b', 6000)), []);
    store.probeTrackFootage = async () => ({ width: 720, height: 1280 });
    store.seek(500);
    store.openNewTrack();
    // Before a frame of either has been read: the box is drawn by hand on the face in the bar, and Track pressed.
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    await store.startTracking();
    await until(() => !store.trackRun.value);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  /**
   * A wide video cut down by a crop to a strip of its right-hand side, fitted whole in a rectangle wider
   * than the strip: the strip stands in the middle of the rectangle with a bar either side. The face in the
   * clip underneath is in the left bar. The wide video's OWN face is on the part of it the crop takes away,
   * and the footage that would be drawn at the left bar's middle, if the video reached that far, is that face.
   */
  const stripOverTheFace = (): EditClip => ({
    ...clip('b', 6000),
    // 300 by 256 output pixels, from 355.6 across and 384 down: the strip is 163.8 wide in its middle.
    rect: { x: 355.6 / 720, y: 0.3, w: 300 / 720, h: 0.2 },
    fit: 'contain',
    crop: { x: 0.64, y: 0, w: 0.36, h: 1 },
  });

  /** [loadUnder] with [stripOverTheFace] over the clip: the wide video's file says it is 16 by 9, and nothing else has yet. */
  function loadUnderTheStrip(overlays?: EditOverlay[]): ReturnType<typeof footage> {
    loadUnder(stripOverTheFace(), overlays);
    const wide = footage(16 / 9);
    store.openTrackFootage = async uri => (uri.includes('/b.mp4') ? wide.open() : made.open());
    return wide;
  }

  it('follows the face that can be seen for a sticker let go on it at once, under the bar of a cropped video that had not said what shape it is', async () => {
    const wide = loadUnderTheStrip();
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    // Let go before any face is lit: the video over the face is taken to fill its rectangle, and is opened first.
    expect(store.trackFaces.value).toHaveLength(0);
    await store.followFaceUnder('s');
    expect(wide.opened()).toBe(1);
    // Measured, it is not what is under the sticker: not a frame of it is read, and the face is the clip's.
    expect(wide.read()).toBe(0);
    await landed();
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
    expect(store.tracks.value[0]!.name).toBe('Face 1');
    expect(layer().follow?.trackId).toBe(store.tracks.value[0]!.id);
  });

  it('follows nothing for a sticker let go on the bar of a cropped video, where its own face is on the part the crop takes away', async () => {
    // Nobody in the clip underneath: the only face there is, is the one the crop hides.
    const wide = loadUnderTheStrip();
    const nobody: TrackFrameSource = {
      width: W,
      height: H,
      aspect: 720 / 1280,
      durationMs: 10_000,
      async *frames(fromMs: number): AsyncGenerator<TrackFrame> {
        yield { timeMs: fromMs, luma: EMPTY };
      },
      close() {},
    };
    store.openTrackFootage = async uri => (uri.includes('/b.mp4') ? wide.open() : nobody);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    await store.followFaceUnder('s');
    expect(store.panel.value).toBeNull();
    expect(store.trackRun.value).toBeNull();
    expect(store.manifest.value.tracks).toBeUndefined();
  });

  it('looks no further than the cropped video for a sticker let go on its own picture, where it had not said what shape it is', async () => {
    // On the strip itself, to the right of the face in the clip underneath: the video opened first IS the one there.
    const wide = loadUnderTheStrip([sticker({ cx: 500 / 720, cy: 500 / 1280 })]);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    await store.followFaceUnder('s');
    // Its frame is read, the clip underneath is never opened, and there is nobody on that part of it to follow.
    expect(wide.opened()).toBe(1);
    expect(wide.read()).toBe(1);
    expect(made.opened()).toBe(0);
    expect(store.panel.value).toBeNull();
    expect(store.trackRun.value).toBeNull();
  });

  it("puts the Track sheet's box round the face that can be seen, tapped under the bar of a cropped video that had not said what shape it is", async () => {
    loadUnderTheStrip([]);
    store.seek(500);
    store.openNewTrack();
    await store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    // The clip's own face, at its own size: the hidden one would have been a sixth of the frame wide and a sliver high.
    expect(store.trackAim.value!.cx).toBeCloseTo(FACE.x / W, 3);
    expect(store.trackAim.value!.w).toBeCloseTo(FACE.size / W, 3);
    expect(store.trackAim.value!.h).toBeCloseTo(FACE.size / H, 3);
    await store.startTracking();
    await until(() => !store.trackRun.value);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
    expect(store.tracks.value[0]!.name).toBe('Face 1');
  });

  it('fits a tap under the bar of a cropped video in the video underneath, and reads no frame of the one it opened first', async () => {
    const wide = loadUnderTheStrip([]);
    // No finder on this page: the tap is fitted by how what is under it looks and moves.
    store.loadFaces = async () => null;
    store.seek(500);
    store.openNewTrack();
    await store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    expect(wide.opened()).toBe(1);
    expect(wide.read()).toBe(0);
    expect(made.read()).toBeGreaterThan(0);
    expect(store.trackLockOn.value?.fitted).toBe(true);
  });

  /**
   * The post's own clip with the face in it, `between` laid over it at 40%, and a video the same as the
   * clip laid over both at 45%: the face of each is in the same place. While `between` covers the face, the
   * video on top is most of what shows there (45% against 22% and 33%); where it does not, the clip
   * underneath is (55% against 45%). Loaded with nothing said yet of what shape `between` is.
   */
  function loadUnderTwo(between: EditClip, overlays: EditOverlay[] = [sticker()]): void {
    const base = clip('a', 6000);
    const top = clip('b', 6000);
    const lanes: EditVideoTrack[] = [
      { id: 'v1', clips: [between], startMs: 0, z: 1, opacity: 0.4 },
      { id: 'v2', clips: [top], startMs: 0, z: 2, opacity: 0.45 },
    ];
    const m: EditManifest = { ...emptyManifest(), clips: [base], overlays, videoTracks: lanes };
    m.output = { width: 720, height: 1280, fps: 30 };
    const every = [base, between, top];
    const sources: EditorSource[] = every.map(c => ({ key: c.clipKey, fileName: `${c.clipKey}.mp4`, playbackUrl: `https://example.test/${c.clipKey}.mp4` }));
    store.load(sources, new Map(every.map(c => [c.clipKey, c.outMs])), m);
    store.noteSourceShape(base.clipKey, 720 / 1280);
    store.noteSourceShape(top.clipKey, 720 / 1280);
  }

  /**
   * The video on top opened as footage whose first frame is held back until `let` is called, and `reading`
   * says when somebody is waiting for it. Opened again after that, it reads as any footage here does.
   */
  function heldRead(): { reading: Promise<void>; let: () => void; top: ReturnType<typeof footage> } {
    const top = footage();
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let waiting!: () => void;
    const reading = new Promise<void>(resolve => (waiting = resolve));
    let held = true;
    const slow: TrackFrameSource = {
      width: W,
      height: H,
      aspect: 720 / 1280,
      durationMs: 10_000,
      async *frames(fromMs: number): AsyncGenerator<TrackFrame> {
        waiting();
        await gate;
        yield { timeMs: fromMs, luma: WITH_FACE };
        yield { timeMs: fromMs + STEP, luma: WITH_FACE };
      },
      close() {},
    };
    store.openTrackFootage = async uri => (uri.includes('/b.mp4') ? (held ? slow : top.open()) : made.open());
    return {
      reading,
      let: () => {
        held = false;
        release();
      },
      top,
    };
  }

  it('follows the face in the clip underneath for a sticker let go at once, where a layer says it does not reach the face while a frame of the video on top is being read', async () => {
    loadUnderTwo(inBars(clip('c', 6000)));
    const read = heldRead();
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    const going = store.followFaceUnder('s');
    // The video on top has passed for the picture under the sticker, and its frame is being read...
    await read.reading;
    // ...when the layer between says what shape it is: it does not reach the face, and the clip is most of what shows.
    store.noteSourceShape('c', 720 / 1280);
    read.let();
    await going;
    await landed();
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
    expect(layer().follow?.trackId).toBe(store.tracks.value[0]!.id);
  });

  it("puts the Track sheet's box on the face in the clip underneath, where a layer says it does not reach the tap while a frame of the video on top is being read", async () => {
    loadUnderTwo(inBars(clip('c', 6000)), []);
    store.seek(500);
    store.openNewTrack();
    // No look of the whole frame has landed: the tap is answered by a look at the tap itself.
    store.forgetFaces();
    const read = heldRead();
    const going = store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    await read.reading;
    store.noteSourceShape('c', 720 / 1280);
    read.let();
    await going;
    await store.startTracking();
    await until(() => !store.trackRun.value);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
    expect(store.tracks.value[0]!.name).toBe('Face 1');
  });

  it('fits a tap in the clip underneath, where a layer says it does not reach the tap while the frames of the video on top are being read', async () => {
    loadUnderTwo(inBars(clip('c', 6000)), []);
    // No finder on this page: the tap is fitted by how what is under it looks and moves.
    store.loadFaces = async () => null;
    store.seek(500);
    store.openNewTrack();
    const read = heldRead();
    const going = store.fitTrackAimAt({ x: FACE.x / W, y: FACE.y / H });
    await read.reading;
    expect(made.opened()).toBe(0);
    store.noteSourceShape('c', 720 / 1280);
    read.let();
    await going;
    // Fitted over again in the clip, which is the picture under the tap by then.
    expect(made.read()).toBeGreaterThan(0);
    expect(store.trackLockOn.value?.fitted).toBe(true);
  });

  it('has a layer over the sticker measured before it looks for a face, and looks in the video that turns out to be the picture', async () => {
    loadUnderTwo(inBars(clip('c', 6000)));
    const top = footage();
    store.openTrackFootage = async uri => (uri.includes('/b.mp4') ? top.open() : made.open());
    // The file says what shape it is when asked.
    const asked: string[] = [];
    store.probeTrackFootage = async uri => {
      asked.push(uri);
      return { width: 720, height: 1280 };
    };
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    await store.followFaceUnder('s');
    expect(asked).toEqual(['https://example.test/c.mp4']);
    // The video on top was never opened: by the time anything was, the clip was known for the picture there.
    expect(top.opened()).toBe(0);
    await landed();
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('has a picture over the sticker measured before it looks for a face, as a video is', async () => {
    loadUnderTwo(inBars({ ...clip('p', 6000), image: true }));
    const top = footage();
    store.openTrackFootage = async uri => (uri.includes('/b.mp4') ? top.open() : made.open());
    store.probePicture = async () => ({ width: 720, height: 1280 });
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    await store.followFaceUnder('s');
    expect(top.opened()).toBe(0);
    await landed();
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('lights the faces once the pictures on screen are measured, and not the face of a video a picture turns out not to hide the clip from', async () => {
    loadUnderTwo(inBars({ ...clip('p', 6000), image: true }));
    store.probePicture = async () => ({ width: 720, height: 1280 });
    store.seek(500);
    store.lookForFaces();
    await until(() => store.trackFaces.value.length > 0);
    // The clip's face, which is most of what shows there once the picture is known not to reach it.
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['a']);
  });

  /** The shape of a picture that fills the rectangle [inBars] fits one inside: no bar of the rectangle is left, and it covers the face. */
  const FILLS = (0.6 * 720) / (0.35 * 1280);

  /** The Track sheet's box put round the face, on a frame no look has lit a face on. */
  function boxOnTheFace(): void {
    store.seek(500);
    store.openNewTrack();
    store.forgetFaces();
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
  }

  /** The video on top read as footage of its own, so a test can tell which of the two was read. */
  function topFootage(): ReturnType<typeof footage> {
    const top = footage();
    store.openTrackFootage = async uri => (uri.includes('/b.mp4') ? top.open() : made.open());
    return top;
  }

  it('keeps nothing of a box followed in the video on top once a layer says its shape again, and does not reach the box, and follows it in the clip underneath', async () => {
    loadUnderTwo(inBars(clip('c', 6000)), []);
    // The layer between has said a shape that fills its rectangle: it covers the box, and the video on top is
    // most of what shows there.
    store.noteSourceShape('c', FILLS);
    const top = topFootage();
    boxOnTheFace();
    void store.startTracking();
    await until(() => top.read() > 6);
    expect(store.trackRun.value?.clipId).toBe('b');
    // ...when its element says another, the one its frames are: it does not reach the box after all.
    store.noteSourceShape('c', 720 / 1280);
    await until(() => !store.trackRun.value && store.tracks.value.length > 0);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('keeps nothing of a face followed in the video on top once a picture says its shape again, and does not hide the clip there, and says so', async () => {
    loadUnderTwo(inBars({ ...clip('p', 6000), image: true }), [sticker({ cx: 0.2, cy: 0.8 })]);
    // The picture has said a shape that fills its rectangle: the face of the video on top is the one lit.
    store.noteSourceShape('p', FILLS);
    const top = topFootage();
    await faces();
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['b']);
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.5, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
    await until(() => top.read() > 6);
    // The picture's element says another shape while the run is going.
    store.noteSourceShape('p', 720 / 1280);
    await until(() => !store.trackRun.value);
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(store.toast.value?.text).toBe('Face not followed. Try another frame');
  });

  /** A box's run under way in the video on top, which is the picture under the box while the layer between is taken to cover it. */
  async function runOnTop(overlays: EditOverlay[] = []): Promise<ReturnType<typeof footage>> {
    loadUnderTwo(inBars(clip('c', 6000)), overlays);
    store.noteSourceShape('c', FILLS);
    const top = topFootage();
    boxOnTheFace();
    void store.startTracking();
    await until(() => top.read() > 6);
    expect(store.trackRun.value?.clipId).toBe('b');
    return top;
  }

  it('keeps nothing of a box followed in the video on top once a layer says its shape again, where the customer has moved along the post meanwhile, and says so', async () => {
    await runOnTop();
    // The layer's element says the shape its frames are: it does not reach the box, and the clip underneath
    // is the picture there. And the customer moves along the post while the run is still going.
    store.noteSourceShape('c', 720 / 1280);
    store.seek(2000);
    await until(() => !store.trackRun.value);
    expect(store.manifest.value.tracks).toBeUndefined();
    // Not followed again from where the playhead is now: the box is on another frame there.
    expect(made.read()).toBe(0);
    expect(store.toast.value?.text).toBe('Not tracked. Try again');
  });

  it('keeps nothing of a run stopped on the video on top, once a layer has said its shape again and the customer has moved along the post', async () => {
    await runOnTop();
    store.noteSourceShape('c', 720 / 1280);
    store.seek(2000);
    store.stopTracking();
    expect(store.trackRun.value).toBeNull();
    expect(store.manifest.value.tracks).toBeUndefined();
  });

  it('keeps nothing of a box followed in the video on top once a layer says its shape again, where a sticker has been moved on the post meanwhile', async () => {
    await runOnTop([sticker({ cx: 0.2, cy: 0.8 })]);
    store.noteSourceShape('c', 720 / 1280);
    // The post is another one for it, and the frame the box was put on is the one the run is asked of still.
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.25 } : o)) }));
    store.endGesture('Move');
    await until(() => !store.trackRun.value);
    expect(layer().cx).toBe(0.25);
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(store.toast.value?.text).toBe('Not tracked. Try again');
  });

  it('asks a run that is landing about the frame it started on, where the layer that came to cover the box is not on screen where the playhead has got to', async () => {
    // The layer between is over by three seconds: past it the clip underneath is most of what shows, whatever shape the layer is.
    loadUnderTwo(inBars(clip('c', 3000)), []);
    // It does not reach the box, so the clip is the picture there, and the box is followed in the clip.
    store.noteSourceShape('c', 720 / 1280);
    boxOnTheFace();
    void store.startTracking();
    await until(() => made.read() > 6);
    expect(store.trackRun.value?.clipId).toBe('a');
    // It says a shape that fills its rectangle: on the frame the box was put on, the video on top is most of what shows under it.
    store.noteSourceShape('c', FILLS);
    store.seek(4000);
    await until(() => !store.trackRun.value);
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(store.toast.value?.text).toBe('Not tracked. Try again');
  });

  it('keeps a box followed in the video on top where the customer has moved along the post and nothing has said another shape', async () => {
    await runOnTop();
    store.seek(2000);
    await until(() => !store.trackRun.value);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('b');
  });

  it('keeps nothing of a face followed in the video on top once a picture says its shape again, where the customer has moved along the post meanwhile, and says so', async () => {
    loadUnderTwo(inBars({ ...clip('p', 6000), image: true }), [sticker({ cx: 0.2, cy: 0.8 })]);
    store.noteSourceShape('p', FILLS);
    const top = topFootage();
    await faces();
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.5, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
    await until(() => top.read() > 6);
    store.noteSourceShape('p', 720 / 1280);
    store.seek(2000);
    await until(() => !store.trackRun.value);
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(store.toast.value?.text).toBe('Face not followed. Try another frame');
  });

  it('keeps nothing of a box put where a layer nothing can measure may or may not reach, says so, and follows the box once the layer has said its shape', async () => {
    loadUnderTwo(inBars(clip('c', 6000)), []);
    const top = topFootage();
    boxOnTheFace();
    await store.startTracking();
    // The video on top is the picture there only if the layer reaches the box, and the clip only if it does
    // not: the box is followed in neither, and no frame of either is read.
    expect(store.trackRun.value).toBeNull();
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(top.read()).toBe(0);
    expect(made.read()).toBe(0);
    expect(store.toast.value?.text).toBe('Not tracked. Try again');
    // It says what shape it is, and does not reach the box: the next press follows the box in the clip.
    store.noteSourceShape('c', 720 / 1280);
    await store.startTracking();
    await until(() => !store.trackRun.value && store.tracks.value.length > 0);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('follows a box in the video on top once a layer nothing could measure has said a shape that reaches the box', async () => {
    loadUnderTwo(inBars(clip('c', 6000)), []);
    topFootage();
    boxOnTheFace();
    await store.startTracking();
    expect(store.manifest.value.tracks).toBeUndefined();
    store.noteSourceShape('c', FILLS);
    await store.startTracking();
    await until(() => !store.trackRun.value && store.tracks.value.length > 0);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('b');
  });

  it('follows a box in the video on top where a layer nothing can measure reaches the box whatever its shape', async () => {
    // Fitted to FILL its rectangle: at no shape does it leave a bar where the box is.
    loadUnderTwo({ ...inBars(clip('c', 6000)), fit: 'cover' }, []);
    topFootage();
    boxOnTheFace();
    await store.startTracking();
    await until(() => !store.trackRun.value && store.tracks.value.length > 0);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('b');
    expect(store.toast.value?.text).not.toBe('Not tracked. Try again');
  });

  it('follows a box in the clip under a layer nothing can measure, where the layer shows too little to be the picture there either way', async () => {
    // One layer at 40% over the clip: the clip is most of what shows at the box whether the layer reaches it
    // (three fifths) or not (all of it).
    loadUnder(inBars(clip('c', 6000)), [], 0.4);
    boxOnTheFace();
    await store.startTracking();
    await until(() => !store.trackRun.value && store.tracks.value.length > 0);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
  });

  it('follows no face for a sticker let go at once where a layer nothing can measure may or may not reach the face, and the face that shows once the layer has said its shape', async () => {
    loadUnderTwo(inBars(clip('c', 6000)));
    topFootage();
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    await store.followFaceUnder('s');
    expect(store.trackRun.value).toBeNull();
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    store.noteSourceShape('c', 720 / 1280);
    await store.followFaceUnder('s');
    await landed();
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('a');
    expect(layer().follow?.trackId).toBe(store.tracks.value[0]!.id);
  });

  it('lights no face where a picture nothing can measure may or may not hide the clip, and the face that shows once the picture has said its shape', async () => {
    loadUnderTwo(inBars({ ...clip('p', 6000), image: true }), []);
    const top = topFootage();
    store.seek(500);
    store.lookForFaces();
    await until(() => top.read() > 0 && made.read() > 0);
    await new Promise(resolve => setTimeout(resolve, 150));
    // The face of the video on top is the one on the frame only if the picture reaches it, and the clip's
    // only if it does not.
    expect(store.trackFaces.value).toHaveLength(0);
    store.noteSourceShape('p', 720 / 1280);
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['a']);
    // Said again, as one that fills its rectangle: the face of the video on top.
    store.noteSourceShape('p', FILLS);
    expect(store.trackFaces.value.map(face => face.source.clipId)).toEqual(['b']);
  });

  it('does not pin to a picture nothing can measure where the box may be on a bar beside it, and does at its middle', async () => {
    // A photo fitted inside a rectangle over the clip. Nothing has said its shape, and nothing will.
    loadUnder(inBars({ ...clip('p', 6000), image: true }), []);
    // Where the face is: under the rectangle, and on the photo only if the photo is wide enough to reach it.
    boxOnTheFace();
    await store.startTracking();
    expect(store.trackRun.value).toBeNull();
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(store.toast.value?.text).toBe('Not tracked. Try again');
    // The middle of the rectangle is on the photo whatever its shape.
    store.setTrackAim({ cx: 0.7, cy: 0.375, w: 0.1, h: 0.1 });
    await store.startTracking();
    await until(() => !store.trackRun.value && store.tracks.value.length > 0);
    expect(store.tracks.value).toHaveLength(1);
    expect(store.tracks.value[0]!.clipId).toBe('p');
  });

  /** [dropOnTheFace] where the run is handed `forRun` for its finder: not the one that lit the face. */
  async function dropOnTheFaceWith(forRun: FaceFinder | null): Promise<void> {
    load([sticker({ cx: 0.2, cy: 0.8 })]);
    await faces();
    store.loadFaces = async () => forRun;
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.52, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
  }

  it("does not put the Track sheet's box where a face was on the frame before", async () => {
    load([]);
    store.seek(500);
    store.openNewTrack();
    await until(() => store.trackFaces.value.length > 0);
    // On to the shot with nobody in it, and a tap where the face had been.
    store.seek(3000);
    await store.fitTrackAimAt({ x: FACE.x / W + 0.02, y: FACE.y / H });
    // Round the tap, as a box put on nothing is: not the face's own, which is on its middle.
    expect(store.trackAim.value!.cx).toBeCloseTo(FACE.x / W + 0.02, 3);
  });

  it('puts nothing on the post for a face the finder saw on one frame only, and says so', async () => {
    await dropOnTheFaceSeenOnce();
    await until(() => !store.trackRun.value);
    expect(store.manifest.value.tracks).toBeUndefined();
    // Where the finger left it, following nothing, and on screen for as long as it was.
    expect(layer().follow).toBeUndefined();
    expect(layer().cx).toBeCloseTo(0.52, 4);
    expect(layer().endMs).toBe(0);
    expect(store.toast.value?.text).toBe('Face not followed. Try another frame');
    // The sheet is still there, its box on the face, for another go from another frame.
    expect(store.panel.value).toBe('track');
  });

  it('says nothing of a glimpsed face when the run was stopped by the customer', async () => {
    await dropOnTheFaceSeenOnce();
    await until(() => made.read() > 6);
    store.toast.value = null;
    store.closePanel();
    expect(store.trackRun.value).toBeNull();
    expect(store.manifest.value.tracks).toBeUndefined();
    expect(layer().follow).toBeUndefined();
    expect(store.toast.value).toBeNull();
  });

  /** [dropOnTheFace] where the run's finder reads the face on the frame it starts from and on no other. */
  async function dropOnTheFaceSeenOnce(): Promise<void> {
    load([sticker({ cx: 0.2, cy: 0.8 })]);
    await faces();
    // The two looks a run's first frame takes: the face in its box, and that face up close.
    store.loadFaces = async () => finder(2);
    store.select({ kind: 'overlay', id: 's' });
    store.beginGesture();
    store.preview(m => ({ ...m, overlays: m.overlays.map(o => (o.id === 's' ? { ...o, cx: 0.52, cy: 0.38 } : o)) }));
    expect(store.dropOnFace('s', store.trackFaces.value[0]!.id)).toBe(true);
  }

  it('follows a face a sticker was let go on before any face was lit, looked for at the sticker itself', async () => {
    load([sticker()]);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    expect(store.trackFaces.value).toHaveLength(0);
    await store.followFaceUnder('s');
    expect(store.panel.value).toBe('track');
    await landed();
    expect(layer().follow?.trackId).toBe(store.tracks.value[0]!.id);
    expect(store.tracks.value[0]!.name).toBe('Face 1');
  });

  it('follows nothing for a sticker let go where there is no face', async () => {
    load([sticker({ cx: 0.5, cy: 0.9 })]);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    await store.followFaceUnder('s');
    expect(store.panel.value).toBeNull();
    expect(store.trackRun.value).toBeNull();
  });

  it('follows nothing when the post has moved on while the face was looked for', async () => {
    load([sticker()]);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    const looking = store.followFaceUnder('s');
    store.seek(900);
    await looking;
    expect(store.panel.value).toBeNull();
  });

  it('does not press a face on a layer whose tracking was taken off by hand', async () => {
    load([sticker()]);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    await store.followFaceUnder('s');
    await landed();
    store.unpinLayer();
    expect(layer().follow).toBeUndefined();
    expect(store.offersFaces('s')).toBe(false);
    await store.followFaceUnder('s');
    expect(store.panel.value).toBeNull();
  });

  it("puts the Track sheet's box round the face a layer is sitting on", async () => {
    load([sticker()]);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    store.openTrack();
    // A thumb wide round the layer first, then the face's own once it is found.
    expect(store.trackAim.value!.w).toBeGreaterThan(0.29);
    await until(() => store.trackFaces.value.length > 0);
    expect(store.trackAim.value!.cx).toBeCloseTo(FACE.x / W, 3);
    expect(store.trackAim.value!.w).toBeCloseTo(FACE.size / W, 3);
    expect(store.trackLockOn.value?.fitted).toBe(true);
  });

  it("leaves the Track sheet's box where the customer has since put it", async () => {
    load([sticker()]);
    store.seek(500);
    store.select({ kind: 'overlay', id: 's' });
    store.openTrack();
    store.setTrackAim({ cx: 0.5, cy: 0.8, w: 0.2, h: 0.1 });
    await until(() => store.trackFaces.value.length > 0);
    expect(store.trackAim.value).toMatchObject({ cx: 0.5, cy: 0.8 });
  });

  it("puts the box round a face tapped on the Track sheet's frame, and follows it as a face", async () => {
    load([]);
    store.seek(500);
    store.openNewTrack();
    await store.fitTrackAimAt({ x: FACE.x / W + 0.02, y: FACE.y / H });
    expect(store.trackAim.value!.cx).toBeCloseTo(FACE.x / W, 3);
    expect(store.trackAim.value!.w).toBeCloseTo(FACE.size / W, 3);
    await store.startTracking();
    expect(store.tracks.value[0]!.name).toBe('Face 1');
    expect(store.tracks.value[0]!.atMs.at(-1)).toBe(Math.round(59 * STEP));
  });

  it('says a run is following a face once its first frame has found one, so its row is named as it will land', async () => {
    load([]);
    store.seek(500);
    store.openNewTrack();
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    const running = store.startTracking();
    expect(store.trackRun.value?.face).toBeUndefined();
    await until(() => !store.trackRun.value || store.trackRun.value.face === true);
    expect(store.trackRun.value?.face).toBe(true);
    await running;
    expect(store.tracks.value[0]!.name).toBe('Face 1');
  });

  it("starts the finder while the stickers' sheet is open, once, so it is there before a sticker is picked up", async () => {
    load([]);
    let asked = 0;
    store.loadFaces = async () => {
      asked++;
      return finder();
    };
    store.openPanel('stickers');
    // Not as the sheet opens, which is when it is coming up: a moment after.
    expect(asked).toBe(0);
    await until(() => asked === 1);
    store.closePanel();
    store.openPanel('stickers');
    store.addSticker({ emoji: '😀' });
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(asked).toBe(1);
  });

  it('starts the finder again the next time, where a phone had not fetched its files the first time', async () => {
    load([]);
    let asked = 0;
    let fetched = false;
    store.loadFaces = async () => {
      asked++;
      return fetched ? finder() : null;
    };
    store.openPanel('stickers');
    await until(() => asked === 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    fetched = true;
    store.closePanel();
    store.openPanel('stickers');
    await until(() => asked === 2);
  });

  it('starts the finder for a photo, which has no sheet to have started it', async () => {
    load([]);
    let asked = 0;
    store.loadFaces = async () => {
      asked++;
      return finder();
    };
    store.addImage('blob:https://example.test/photo', 'photo.png', 1);
    await until(() => asked === 1);
  });

  it('names a track of something that is not a face as it always did', async () => {
    store.loadFaces = async () => null;
    load([]);
    store.seek(500);
    store.openNewTrack();
    store.setTrackAim({ cx: FACE.x / W, cy: FACE.y / H, w: FACE.size / W, h: FACE.size / H });
    await store.startTracking();
    expect(store.tracks.value[0]!.name).toBe('Track 1');
  });
});
