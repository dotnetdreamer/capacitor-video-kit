import type { LumaFrame, TrackerBox, TrackerState } from './object-tracker';

/**
 * Following a FACE through footage: what makes a sticker dropped on somebody's face stay on it.
 *
 * The box tracker (`object-tracker.ts`) follows pixels, and on a face it drifts: a head turns, a hand
 * passes, and the box ends up on a cheek or the wall behind. A face finder knows where the face IS in
 * every frame it can see one, so here the two work together. The finder looks in a small square round
 * where the face should be - a face has to fill a good part of what the finder is shown, which is why it
 * is never shown the whole frame - and says where it is, how big, and how far it has tilted. The box
 * tracker carries the face through the frames the finder cannot read: turned away, half covered, blurred.
 *
 * WHOSE face is the hard part. A finder finds faces, not people, and footage cuts: the next shot can put
 * somebody else's face exactly where this one was. So a face is only ever taken for the same one when it
 * LOOKS like it did a moment ago ([FaceLooks]): enough alike to tell it from whoever stands beside it where
 * it is found where it was, in a picture that has not changed since ([SAME_FACE]), and a good deal more
 * alike than that anywhere else - across a cut above all ([FOUND_AGAIN]). How a face looks is a weak thing
 * to know somebody by: the same person in the next shot can look less like themselves than a stranger does,
 * so across a cut only a face that is plainly the same picture of the same face is taken up again - a jump
 * cut in one take - and any other cut ends the path.
 *
 * The box tracker never says whose face it is. Its word is where the face was while the finder could not
 * read it ([FaceStep.unseen]), and it is good on its own only on a frame where what is under its box
 * still looks like the face ([SAME_FACE], against the same looks the finder's own sightings are held to),
 * and for a third of a second of those at most ([CARRY_MS]): a box follows pixels across a cut the picture's
 * watch did not see, or into a dissolve, as readily as it follows a face. Past that its word stands only
 * once the finder has seen the face again where the tracker brought it. What it said past that is taken
 * back when it loses what it held or the picture is cut ([FaceStep.unseenFrom]), and all of what it said
 * when the picture turns out to have been changing under it. A face the finder has not seen for [GONE_MS]
 * is gone and the pass ends, whatever the tracker still holds: a sticker that stops is a small fault, one
 * that hops onto a stranger, or stays on the wall the face walked away from, is not.
 *
 * Every wait here is counted from the finder's own last sighting - or, after the picture changes, from the
 * first change since it ([AFTER_CHANGE_MS]) - and none is run past: on the first frame after a wait is over
 * the face is gone without being looked for, so one that turns up a frame late is not taken up, and a second
 * cut does not start a wait again.
 *
 * A SLOW cross-fade is the one change of picture that looking like "a moment ago" cannot catch: over a
 * second or more each frame looks like the one a third of a second before it all the way from one person's
 * face into another's, and the box tracker follows the pixels across. So the picture is watched for
 * arriving that way ([SceneWatch], `'fade'`) - and so is the face itself, in the box the tracker holds it
 * still in ([NEAR_GRID]), since two pictures can be alike everywhere but in whose face it is, and two
 * shots that both move bend the whole picture's line while the two faces stay one on the other.
 * While either is, a face is only taken up when it still looks like the face the pass STARTED on
 * ([FaceLooks.likeFirst]). One that does not has everything said since it last did taken back on the frame
 * the fade is first seen - not later, when it is given up, since the footage can end before that - and is
 * gone a quarter of a second on unless it is plainly itself again.
 *
 * Pure arithmetic over grey frames but for the finder itself, which is handed in, so all of it runs
 * under test with a finder made up for the test.
 */

/** A face in one frame, in the frame's pixels: (0, 0) is the frame's top-left corner, not its first pixel's middle. */
export interface FoundFace {
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** How sure the finder is, 0..1. */
  score: number;
  /** Its two eyes, the one on the picture's left first. Absent where the finder reads none. */
  eyes?: readonly [{ x: number; y: number }, { x: number; y: number }];
}

/** A square of a frame, in its pixels: what a finder is shown. */
export interface FaceRegion {
  cx: number;
  cy: number;
  side: number;
}

/** Finds the faces in a square of a grey frame. The square may hang off the frame; there is nothing there. */
export interface FaceFinder {
  find(frame: LumaFrame, region: FaceRegion): FoundFace[];
}

/** One pass of the box tracker: `track-session.ts`' own, or one made up under test. */
export interface FlowPass {
  read(frame: LumaFrame): Promise<TrackerState>;
  end(): void;
  /** Whether it runs on the page's own thread. */
  readonly here: boolean;
}

/** What the follower knows after a frame: the tracker's own answer, and whether the face is gone for good. */
export interface FaceStep extends TrackerState {
  /**
   * The face is gone: the finder has not seen it for [GONE_MS], or has not found it again within
   * [AFTER_CHANGE_MS] of the picture changing. It is not looked for on this frame, and nothing after this is
   * worth reading.
   */
  gone?: boolean;
  /**
   * The finder did not see the face in this frame: where it is, is the box tracker's word alone. Good while
   * what is under its box still looks like the face, for [CARRY_MS] past the finder's last sighting at most,
   * and beyond either ([unsure]) once the finder sees the face again where the tracker has brought it - so
   * a path runs no further than that past the finder's last sighting.
   */
  unseen?: boolean;
  /**
   * An [unseen] frame the tracker's word is no longer good for on its own: what is under its box does not
   * look like the face, or did not on a frame since the finder last saw it, or the frame is more than
   * [CARRY_MS] past that sighting. Not a frame a path ends on.
   */
  unsure?: boolean;
  /**
   * The frames from this instant up to this one were not sightings after all. The box tracker alone had
   * carried the face through them, and its word can no longer be borne out: the picture changed under it -
   * a cut, or a dissolve into the next shot, which its pixels followed - or it lost what it held. Or the
   * picture has been fading into another, and the face in them was no longer plainly the one the pass
   * started on. Whoever kept those frames' answers marks them lost.
   */
  unseenFrom?: number;
  /** The picture changed on this frame, at a cut or by arriving slowly: no path runs across it but one that found the face again after it. */
  changed?: SceneChange;
}

/** How a picture changes: see [SceneWatch]. */
export type SceneChange = 'cut' | 'change' | 'fade';

/** A face the finder is at least this sure of is one to start from. Below it are leaves and brickwork. */
export const SEED_SCORE = 0.62;

/** A face the whole frame is searched for is one to light up at this. */
export const SCAN_SCORE = 0.8;

/** How many times the face's size the square the finder is shown is: the face a third of it. */
const LOOK = 3;

/**
 * Two patches of a face at least this alike are the same face, where it is found where it was: under the
 * box tracker's box, or in the same place in a picture that has not changed ([FaceLooks]). Measured over
 * two films, one person in one shot reads 0.7 and up nineteen times in twenty, and two people in one shot
 * 0.52 at the most.
 */
export const SAME_FACE = 0.6;

/**
 * With nothing saying where the face should be - across a cut above all - how it looks is all that says
 * whose it is, so it has to look this much like the followed one. Measured over the same two films: one
 * person either side of a jump cut in one take reads 0.77 and up, two different people 0.53 at the most -
 * and the same person in another shot anything from 0.47 to 0.78, which is why another shot ends the path.
 */
export const FOUND_AGAIN = 0.7;

/** How old a look has to be before a face is compared with it: older than a dissolve is long. */
const LOOK_AGE_MS = 350;

/** How often a look is kept, how many, and for how long. */
const LOOK_EVERY_MS = 150;
const LOOKS_KEPT = 10;

/**
 * How long a face may go unseen by the finder before it is gone, whatever the box tracker still holds. Seen
 * again this long after its last sighting it is taken up; on the first frame later than that it is not looked for.
 */
export const GONE_MS = 1500;

/**
 * How long after the picture changes the face has to be found again in the new one, or it is gone. A jump
 * cut has the same face there on its first frame, give or take the frames a transition smears; a shot the
 * face is not in is not waited through, with the sticker gliding across it towards wherever the face
 * turns up next.
 *
 * Counted from the FIRST change since the finder last saw the face. A second cut before the face is found
 * does not start the wait again: it would be waited for through every shot of a run of short ones. So this
 * is also the longest stretch of frames a path can cross with the face not seen in them after a cut.
 */
export const AFTER_CHANGE_MS = 250;

/**
 * The longest the box tracker's word alone is kept past the finder's last sighting with nothing but the
 * picture under its box to bear it out: long enough to cover a face fading out into the next shot - the
 * fades measured ran to a quarter of a second - or blurring as it turns away, and short enough that a
 * sticker left where a face has gone from is gone itself before anybody minds. And only on frames where
 * that picture still looks like the face ([SAME_FACE]). Measured over 126 real face paths from twelve
 * clips: about half of the frames the tracker had answered for alone at a path's end did, and the rest
 * were what came next - the shot a cut had gone to, a wipe or a dissolve past its middle - so 16 of those
 * paths end 33 to 300 ms sooner for it, and the finder's own sightings are the same 2,675 in all. Past it,
 * or past the first frame that does not, the frames are unsure ([FaceStep.unsure]), and kept only once the
 * finder has seen the face again where they led.
 */
export const CARRY_MS = 300;

/** How far the box tracker's box may sit off the finder's, in face widths and in size, before it is started again there. */
const DRIFT = 0.15;

/**
 * How long after the finder saw the face before it looks again, while the box tracker has it: every other
 * frame of footage at 30 a second. A look is most of what a frame costs on a phone.
 *
 * The frame between is answered by the tracker, one frame on from a sighting, in a picture [SceneWatch]
 * has just said is still the same one. It counts as a sighting for where the face is and no more: it is
 * not what [GONE_MS] or [CARRY_MS] is counted from, and nothing is learnt of how the face looks on it.
 */
const LOOK_GAP_MS = 50;

/**
 * A path shorter than this is a glimpse: one sighting, and the frames the tracker answered between looks
 * either side of it. Not a face that was followed.
 */
export const GLIMPSE_MS = 2 * LOOK_GAP_MS;

/** The tilt of a face, clockwise degrees: the line through its eyes against the frame's. 0 where it has none. */
export function tiltOf(face: FoundFace): number {
  const eyes = face.eyes;
  if (!eyes) return 0;
  return (Math.atan2(eyes[1].y - eyes[0].y, eyes[1].x - eyes[0].x) * 180) / Math.PI;
}

function overlap(a: FoundFace, b: FoundFace): number {
  const x0 = Math.max(a.cx - a.w / 2, b.cx - b.w / 2);
  const y0 = Math.max(a.cy - a.h / 2, b.cy - b.h / 2);
  const x1 = Math.min(a.cx + a.w / 2, b.cx + b.w / 2);
  const y1 = Math.min(a.cy + a.h / 2, b.cy + b.h / 2);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** The surest of each set of faces that are one face found twice. */
function distinct(faces: readonly FoundFace[]): FoundFace[] {
  const kept: FoundFace[] = [];
  for (const face of [...faces].sort((a, b) => b.score - a.score)) if (!kept.some(k => overlap(k, face) > 0.3)) kept.push(face);
  return kept;
}

/** `face` as the finder reads it shown up close, which is how the follower will see it: the nearest it finds there. */
function upClose(finder: FaceFinder, frame: LumaFrame, face: FoundFace): FoundFace | null {
  const size = Math.max(face.w, face.h);
  let best: FoundFace | null = null;
  let nearest = Infinity;
  for (const hit of finder.find(frame, { cx: face.cx, cy: face.cy, side: LOOK * size })) {
    const d = Math.hypot(hit.cx - face.cx, hit.cy - face.cy);
    if (d <= 0.5 * size && d < nearest) {
      nearest = d;
      best = hit;
    }
  }
  return best;
}

/**
 * The face round point (`x`, `y`) of `frame` that `fits`, or null: looked for in squares of several sizes
 * round the point since nothing says how big it is - `about`, where the caller has a guess, is tried first,
 * and is the answer where it finds one that fits. A face is found when it fills between a tenth and most of
 * a square, so squares doubling in size leave no size out.
 *
 * `fits` is asked of every face the finder is sure of there, and answers how well that face will do - more
 * is better - or null for not at all. The best of those that will do is taken. A face that will not do
 * never stands in the way of one that will, however near the point it is or however sure the finder is of
 * it: which face is meant is `fits`' to say, and how sure the finder is says only that a thing is a face.
 *
 * The one taken is then read up close, as the follower will see it, and that reading is the answer where it
 * fits too.
 */
export function faceThat(finder: FaceFinder, frame: LumaFrame, x: number, y: number, about: number | undefined, fits: (face: FoundFace) => number | null): FoundFace | null {
  const short = Math.min(frame.width, frame.height);
  const sides = [0.14, 0.28, 0.56, 1.12].map(f => f * short);
  if (about !== undefined && about > 0) sides.unshift(LOOK * about);
  let best: FoundFace | null = null;
  let most = -Infinity;
  for (const side of sides) {
    for (const hit of finder.find(frame, { cx: x, cy: y, side })) {
      if (hit.score < SEED_SCORE) continue;
      const how = fits(hit);
      if (how === null || how <= most) continue;
      most = how;
      best = hit;
    }
    // The guess, where it found one, is the answer: the other sizes would only find it again.
    if (best && about !== undefined && side === sides[0]) break;
  }
  if (!best) return null;
  const close = upClose(finder, frame, best);
  return close && close.score >= SEED_SCORE && fits(close) !== null ? close : best;
}

/**
 * The face at point (`x`, `y`) of `frame`, or null: the one whose box the point is in ([faceThat]).
 *
 * Where the point is in two faces' boxes - one head half in front of another - it is the face whose middle
 * the point is nearer, in pixels: not the one the finder is surer of, and not the nearer counted in each
 * face's own size, which is whichever is bigger.
 */
export function faceAt(finder: FaceFinder, frame: LumaFrame, x: number, y: number, about?: number): FoundFace | null {
  // A little past the box all round: a finger lands on a forehead or a chin as often as on a nose.
  return faceThat(finder, frame, x, y, about, hit => (Math.abs(x - hit.cx) > 0.65 * hit.w || Math.abs(y - hit.cy) > 0.65 * hit.h ? null : -Math.hypot(x - hit.cx, y - hit.cy)));
}

/**
 * Every face in `frame` big enough to matter: squares as wide as the frame's shorter side and half that,
 * each half over the next, so a face a twentieth of the frame across and up is in one that shows it well.
 * Smaller ones are left out - a search fine enough for them is five times the squares and finds mostly
 * leaves - and [faceAt] still finds one of those where it is pointed at.
 *
 * Some two dozen looks, each a few milliseconds of the page's own thread - and several times that on a
 * phone, where one after another they would hold up whatever the finger is doing. `breathe` is awaited
 * between looks, for a caller with a screen to keep drawing.
 */
export async function facesIn(finder: FaceFinder, frame: LumaFrame, breathe?: () => Promise<void>): Promise<FoundFace[]> {
  const { width: W, height: H } = frame;
  const short = Math.min(W, H);
  const found: FoundFace[] = [];
  for (const side of [short, short / 2]) {
    const step = side / 2;
    const cols = Math.max(1, Math.ceil((W - side) / step) + 1);
    const rows = Math.max(1, Math.ceil((H - side) / step) + 1);
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const x0 = Math.min(i * step, Math.max(0, W - side));
        const y0 = Math.min(j * step, Math.max(0, H - side));
        for (const hit of finder.find(frame, { cx: x0 + side / 2, cy: y0 + side / 2, side })) if (hit.score >= SCAN_SCORE) found.push(hit);
        await breathe?.();
      }
    }
  }
  const out: FoundFace[] = [];
  for (const face of distinct(found)) {
    const close = upClose(finder, frame, face);
    if (close && close.score >= SEED_SCORE) out.push(close);
  }
  return distinct(out);
}

/* ============================================================================================= */
/* Whether the footage is still the same picture                                                  */
/* ============================================================================================= */

/** The frame as a grid this many cells a side. */
const GRID = 16;

/** One frame to the next, the grids this far apart is a cut. */
const CUT_STEP = 16;

/** Over [CHANGE_LAG_MS], this far apart with this share of the cells moved is a new picture arriving slowly. */
const CHANGE_FAR = 38;
const CHANGE_SHARE = 0.65;
const CHANGE_LAG_MS = 500;

/** A cell that moved this many levels has changed. */
const CELL_MOVED = 20;

/**
 * A FADE is looked for over each of these stretches, ms: one picture arriving over another slowly enough
 * that [CHANGE_LAG_MS] never sees it far enough off. The longest is how far back a fade is taken to reach.
 */
const FADE_WINDOWS = [1000, 2000, 3000];
export const FADE_BACK_MS = 3000;

/** How often a grid is kept for that. */
const FADE_EVERY_MS = 100;

/**
 * Over a window, each half of it has to have moved the grid at least this far (levels, root mean square)
 * for the two to be compared: under it there is only noise to read a direction off.
 */
const FADE_HALF = 8;

/**
 * And the two halves have to have moved it the same way, their cosine at least this. A cross-fade moves
 * every cell along one straight line from the old picture to the new: measured on real footage it reads
 * 1.00 between two still pictures and 0.90 to 0.96 between two hand-held ones. A camera moving, however
 * far it takes the picture, does not: through a hand-held film the most it read was 0.84, and 0.42 where
 * the picture ended as far off as another one, and over twenty-nine more clips it never reached this.
 */
const FADE_STRAIGHT = 0.9;

/**
 * The FACE ITSELF is watched for a fade too: the box tracker's own box, riding with it and turning with it,
 * as a grid [NEAR_GRID] cells a side. The whole picture's grid cannot see a fade between two pictures that
 * differ only in whose face it is - same room, same chair - and two shots that both move bend its line
 * while the two faces stay one on the other. Held still by the tracker, a face fading into another is a
 * straight line whatever the rest of the picture does, and a face that turns, talks or walks is not.
 */
const NEAR_GRID = 8;

/**
 * The stretches the face's box is read over, ms. Half a second is among them: nothing else catches a
 * quick change here, where the whole picture has its cut and its half second ([CHANGE_LAG_MS]).
 */
const NEAR_WINDOWS = [500, 1000, 2000, 3000];

/**
 * How far each half of a stretch has to have moved that grid (levels, root mean square) to be compared.
 * Less than the whole picture's ([FADE_HALF]): two faces are more alike than two pictures, and a fade
 * between them moves the grid less. Measured over 126 real face paths from twelve clips: off the two real
 * fades in them - a clip fading in, a film fading out, which it called - 5,822 stretches were read, both
 * halves had moved the grid this far on 226, and the straightest of those read 0.74, nine in ten under
 * 0.43, against the 0.9 a fade has to read ([FADE_STRAIGHT]). And each of the made-up fades of a second and
 * more between two real faces that the picture's own watch missed was seen here before its half way.
 */
const NEAR_HALF = 6;

/**
 * Whether footage is still the picture it was: a frame at a time, each as a coarse grid of how bright it
 * is, compared with the frame before and with one half a second back. A CUT is the grid jumping between
 * two frames. A dissolve, a wipe or a whip of the camera never jumps, so it is caught by how far the grid
 * has gone over the half second instead (a CHANGE). Each grid's own mean is taken off first: a flash, or
 * the exposure settling, moves every cell alike and is not a new picture.
 *
 * A cross-fade slower than that is never far enough off in any half second, and a camera that pans for
 * three seconds ends as far off as a fade does. What tells them apart is the WAY there: a fade takes every
 * cell along one straight line from the old picture to the new, so the first half of a stretch and its
 * second half move the grid in the same direction, and a moving camera's two halves do not. That is a
 * FADE, said on every frame it holds for - the frames in the middle of one. It is also said of a title
 * fading in over a shot, or a shot coming up out of white: the picture did arrive that way, and whoever
 * asks has to tell a face that is still itself from one that is not.
 *
 * Frames are handed in the order they are read, which for the way back is backwards: only how far apart
 * two frames are is ever asked.
 */
export class SceneWatch {
  private readonly ring: { t: number; grid: Float32Array }[] = [];
  private readonly slow = new Arriving(FADE_WINDOWS, FADE_HALF);
  private last: Float32Array | null = null;

  /** What `frame` is to the ones before it: a cut, a new picture arriving slowly or very slowly, or none of them. */
  push(frame: LumaFrame, timeMs: number): SceneChange | null {
    const grid = gridOf(frame);
    const last = this.last;
    this.last = grid;
    const ring = this.ring;
    if (last && distance(grid, last).far >= CUT_STEP) {
      // Nothing before a cut says anything about what comes after it.
      ring.length = 0;
      ring.push({ t: timeMs, grid });
      this.slow.start(grid, timeMs);
      return 'cut';
    }
    ring.push({ t: timeMs, grid });
    while (ring.length > 2 && Math.abs(timeMs - ring[1]!.t) >= CHANGE_LAG_MS) ring.shift();
    const lagged = distance(grid, ring[0]!.grid);
    if (lagged.far >= CHANGE_FAR && lagged.share >= CHANGE_SHARE) {
      ring.length = 0;
      ring.push({ t: timeMs, grid });
      this.slow.start(grid, timeMs);
      return 'change';
    }
    return this.slow.push(grid, timeMs) ? 'fade' : null;
  }
}

/**
 * Whether a picture has been ARRIVING in one straight line: a grid of it kept every [FADE_EVERY_MS], back
 * as far as the longest of its stretches, and over each stretch its first half held against its second.
 * The whole frame's grid for [SceneWatch], and the grid of a face's own box for its follower.
 */
class Arriving {
  private readonly kept: { t: number; grid: Float32Array }[] = [];
  private readonly back: number;

  /** `half` is how far each half of a stretch has to have moved the grid to be compared, levels root mean square. */
  constructor(
    private readonly windows: readonly number[],
    private readonly half: number,
  ) {
    this.back = Math.max(...windows);
  }

  /** Forgets every grid kept: what was read before now says nothing about what comes after. */
  clear(): void {
    this.kept.length = 0;
  }

  /** Starts again from `grid`. */
  start(grid: Float32Array, timeMs: number): void {
    this.kept.length = 0;
    this.kept.push({ t: timeMs, grid });
  }

  /** Whether the grids up to `grid`, read at `timeMs`, have been moving in one straight line over any of the stretches. */
  push(grid: Float32Array, timeMs: number): boolean {
    const kept = this.kept;
    const newest = kept[kept.length - 1];
    if (!newest || Math.abs(timeMs - newest.t) >= FADE_EVERY_MS) kept.push({ t: timeMs, grid });
    while (kept.length > 2 && Math.abs(timeMs - kept[1]!.t) >= this.back) kept.shift();
    for (const window of this.windows) {
      const from = nearest(kept, timeMs, window);
      // Not kept that far back yet: the stretch is shorter than it says.
      if (!from || Math.abs(timeMs - from.t) < 0.9 * window) continue;
      const middle = nearest(kept, timeMs, window / 2);
      if (!middle || middle === from) continue;
      let ab = 0;
      let aa = 0;
      let bb = 0;
      for (let i = 0; i < grid.length; i++) {
        const a = middle.grid[i]! - from.grid[i]!;
        const b = grid[i]! - middle.grid[i]!;
        ab += a * b;
        aa += a * a;
        bb += b * b;
      }
      const least = this.half * this.half * grid.length;
      if (aa >= least && bb >= least && ab >= FADE_STRAIGHT * Math.sqrt(aa * bb)) return true;
    }
    return false;
  }
}

/**
 * The square of `frame` `side` across round (`cx`, `cy`), turned `turn` degrees clockwise with whatever is
 * held there, as a grid [NEAR_GRID] cells a side of how bright it is, its mean taken off: the edge's
 * value, off the frame.
 */
function nearOf(frame: LumaFrame, cx: number, cy: number, side: number, turn: number): Float32Array {
  const out = new Float32Array(NEAR_GRID * NEAR_GRID);
  const cell = side / NEAR_GRID;
  const taps = Math.min(PATCH_TAPS, Math.max(1, Math.round(cell / 2)));
  const cos = Math.cos((turn * Math.PI) / 180);
  const sin = Math.sin((turn * Math.PI) / 180);
  let mean = 0;
  for (let j = 0; j < NEAR_GRID; j++) {
    for (let i = 0; i < NEAR_GRID; i++) {
      let v = 0;
      for (let b = 0; b < taps; b++) {
        const dy = (j + (b + 0.5) / taps) * cell - side / 2;
        for (let a = 0; a < taps; a++) {
          const dx = (i + (a + 0.5) / taps) * cell - side / 2;
          v += greyAt(frame, cx + dx * cos - dy * sin, cy + dx * sin + dy * cos);
        }
      }
      v /= taps * taps;
      out[j * NEAR_GRID + i] = v;
      mean += v;
    }
  }
  mean /= out.length;
  for (let i = 0; i < out.length; i++) out[i] = out[i]! - mean;
  return out;
}

/** The grid of `kept` nearest to `backMs` before or after `timeMs`, whichever way the frames are read. */
function nearest(kept: readonly { t: number; grid: Float32Array }[], timeMs: number, backMs: number): { t: number; grid: Float32Array } | null {
  let best: { t: number; grid: Float32Array } | null = null;
  let off = Infinity;
  for (const one of kept) {
    const d = Math.abs(Math.abs(timeMs - one.t) - backMs);
    if (d < off) {
      off = d;
      best = one;
    }
  }
  return best;
}

function gridOf(frame: LumaFrame): Float32Array {
  const { width: W, height: H, data } = frame;
  const sums = new Float32Array(GRID * GRID);
  const counts = new Uint32Array(GRID * GRID);
  // Every other pixel each way: a quarter of the frame says how bright a sixteenth of it is.
  for (let y = 0; y < H; y += 2) {
    const row = Math.min(GRID - 1, Math.floor((y * GRID) / H)) * GRID;
    const at = y * W;
    for (let x = 0; x < W; x += 2) {
      const cell = row + Math.min(GRID - 1, Math.floor((x * GRID) / W));
      sums[cell]! += data[at + x]!;
      counts[cell]!++;
    }
  }
  let mean = 0;
  for (let i = 0; i < sums.length; i++) {
    sums[i] = sums[i]! / (counts[i] || 1);
    mean += sums[i]!;
  }
  mean /= sums.length;
  for (let i = 0; i < sums.length; i++) sums[i] = sums[i]! - mean;
  return sums;
}

function distance(a: Float32Array, b: Float32Array): { far: number; share: number } {
  let sum = 0;
  let moved = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i]! - b[i]!);
    sum += d;
    if (d > CELL_MOVED) moved++;
  }
  return { far: sum / a.length, share: moved / a.length };
}

/* ============================================================================================= */
/* What a face looks like                                                                         */
/* ============================================================================================= */

/** A face's patch is this many cells a side. */
const PATCH = 24;

/** The most a cell of the patch is read at each way: sixteen readings a cell, for a face big enough to have them. */
const PATCH_TAPS = 4;

/**
 * What a face looked like, to tell it from somebody else's: a small grey patch of it with its eyes put at
 * fixed places, so the same face reads alike however big it is and however it tilts, and how alike two
 * patches are (a normalised cross correlation, 1 for the same picture). The same face a third of a second
 * apart reads 0.9 and up as a rule; two people, about 0.3, and as much as 0.5 for two of one family.
 *
 * It is a weak thing to know somebody by. It tells apart people standing side by side in one light, and
 * it knows a face again across a jump cut in one take; it does NOT know a person again in another shot,
 * where the light and the angle have changed more than two strangers differ ([FOUND_AGAIN]).
 *
 * A face is compared with how it looked at least [LOOK_AGE_MS] ago, never with the frame before. One
 * frame to the next everything looks like itself - and through a dissolve from one person's face into
 * another's, each frame looks like the one before all the way across. A dissolve slower than that looks
 * like itself a third of a second ago all the way across too, which is what [likeFirst] is for.
 */
export class FaceLooks {
  private readonly first: Float32Array;
  private readonly kept: { t: number; patch: Float32Array }[] = [];

  constructor(frame: LumaFrame, face: FoundFace, timeMs: number) {
    this.first = patchOf(frame, face);
    this.kept.push({ t: timeMs, patch: this.first });
  }

  /** How alike `face` is to how the followed face has looked: the best of its first look and its older ones. */
  like(frame: LumaFrame, face: FoundFace, timeMs: number): number {
    const patch = patchOf(frame, face);
    let best = alike(patch, this.first);
    let old = false;
    for (const look of this.kept) {
      if (Math.abs(timeMs - look.t) < LOOK_AGE_MS) continue;
      old = true;
      best = Math.max(best, alike(patch, look.patch));
    }
    // Just found, with no look old enough yet: the oldest there is.
    if (!old && this.kept.length > 0) best = Math.max(best, alike(patch, this.kept[0]!.patch));
    return best;
  }

  /**
   * How alike `face` is to the FIRST look alone: the face the pass started on, which nothing since has
   * been let to stand in for. It is the one comparison a slow cross-fade cannot walk across.
   */
  likeFirst(frame: LumaFrame, face: FoundFace): number {
    return alike(patchOf(frame, face), this.first);
  }

  /** Keeps how `face` looks now, for later frames to be compared with. */
  keep(frame: LumaFrame, face: FoundFace, timeMs: number): void {
    const newest = this.kept[this.kept.length - 1];
    if (newest && Math.abs(timeMs - newest.t) < LOOK_EVERY_MS) return;
    this.kept.push({ t: timeMs, patch: patchOf(frame, face) });
    if (this.kept.length > LOOKS_KEPT) this.kept.shift();
  }

  /**
   * Forgets the looks kept in the `withinMs` up to `timeMs`: the picture was on its way to being another
   * one then, and what the face looked like was partly whatever was arriving under it. The first look is
   * the face itself and is never forgotten.
   */
  forget(timeMs: number, withinMs: number): void {
    for (let i = this.kept.length - 1; i >= 0; i--) {
      const look = this.kept[i]!;
      if (look.patch !== this.first && Math.abs(timeMs - look.t) <= withinMs) this.kept.splice(i, 1);
    }
  }
}

/**
 * How `face` looks in `frame`, to be held against how a face looks in another reading of the same picture
 * ([lookAlike]): the patch [FaceLooks] keeps. The same face read at another size comes out all but the same.
 */
export function faceLook(frame: LumaFrame, face: FoundFace): Float32Array {
  return patchOf(frame, face);
}

/** How alike two looks are ([faceLook]): 1 for the same picture of the same face, about 0.3 for two people. */
export function lookAlike(a: Float32Array, b: Float32Array): number {
  return alike(a, b);
}

/** A grey value of `frame` at (`x`, `y`), between its pixels; the edge's, off it. */
function greyAt(frame: LumaFrame, x: number, y: number): number {
  const { width: W, height: H, data } = frame;
  const sx = Math.min(W - 1, Math.max(0, x - 0.5));
  const sy = Math.min(H - 1, Math.max(0, y - 0.5));
  const x0 = Math.min(W - 2, Math.floor(sx));
  const y0 = Math.min(H - 2, Math.floor(sy));
  if (x0 < 0 || y0 < 0) return data[0] ?? 0;
  const fx = sx - x0;
  const fy = sy - y0;
  const p = y0 * W + x0;
  return (data[p]! * (1 - fx) + data[p + 1]! * fx) * (1 - fy) + (data[p + W]! * (1 - fx) + data[p + W + 1]! * fx) * fy;
}

/**
 * `face` as a patch: its eyes on a level line two fifths of the patch apart, a little above its middle, so
 * the patch runs from the brows to the chin. A face with no eyes read is cut by its box instead. Its mean
 * taken off and its length made 1, which is what leaves [alike] a plain dot product.
 */
function patchOf(frame: LumaFrame, face: FoundFace): Float32Array {
  const out = new Float32Array(PATCH * PATCH);
  const eyes = face.eyes;
  let mx = face.cx;
  let my = face.cy - 0.1 * face.h;
  let ux = 1;
  let uy = 0;
  let unit = face.w / PATCH;
  if (eyes) {
    const dx = eyes[1].x - eyes[0].x;
    const dy = eyes[1].y - eyes[0].y;
    const apart = Math.hypot(dx, dy);
    if (apart > 1e-3) {
      ux = dx / apart;
      uy = dy / apart;
      mx = (eyes[0].x + eyes[1].x) / 2;
      my = (eyes[0].y + eyes[1].y) / 2;
      unit = apart / (0.4 * PATCH);
    }
  }
  // Each cell is the mean of the pixels under it, not one of them: a face three hundred pixels across and
  // the same face sixty across have to read alike, and one pixel in six of a beard is not the beard.
  const taps = Math.min(PATCH_TAPS, Math.max(1, Math.round(unit)));
  let mean = 0;
  for (let j = 0; j < PATCH; j++) {
    for (let i = 0; i < PATCH; i++) {
      let v = 0;
      for (let b = 0; b < taps; b++) {
        const py = (j + (b + 0.5) / taps - 0.35 * PATCH) * unit;
        for (let a = 0; a < taps; a++) {
          const px = (i + (a + 0.5) / taps - 0.5 * PATCH) * unit;
          v += greyAt(frame, mx + px * ux - py * uy, my + px * uy + py * ux);
        }
      }
      v /= taps * taps;
      out[j * PATCH + i] = v;
      mean += v;
    }
  }
  mean /= out.length;
  let squares = 0;
  for (let i = 0; i < out.length; i++) {
    out[i] = out[i]! - mean;
    squares += out[i]! * out[i]!;
  }
  // A flat patch - a wall, a blown-out sky - is like nothing: left at nothing rather than divided by it.
  const length = Math.sqrt(squares);
  if (length > 1e-3) for (let i = 0; i < out.length; i++) out[i] = out[i]! / length;
  else out.fill(0);
  return out;
}

function alike(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

/* ============================================================================================= */
/* Following                                                                                      */
/* ============================================================================================= */

/** A face as the follower holds it between frames. */
interface Held {
  cx: number;
  cy: number;
  size: number;
  tilt: number;
}

/** A face's two eyes against its middle, in its widths. */
type EyesOff = readonly [{ dx: number; dy: number }, { dx: number; dy: number }];

function eyesOff(face: FoundFace): EyesOff | null {
  const eyes = face.eyes;
  if (!eyes || !(face.w > 0)) return null;
  return [
    { dx: (eyes[0].x - face.cx) / face.w, dy: (eyes[0].y - face.cy) / face.w },
    { dx: (eyes[1].x - face.cx) / face.w, dy: (eyes[1].y - face.cy) / face.w },
  ];
}

/** `angle` brought to within half a turn of `near`, so a tilt read frame by frame never jumps a whole turn. */
function unwrapped(angle: number, near: number): number {
  return angle - 360 * Math.round((angle - near) / 360);
}

/**
 * One face followed through one pass of the footage, either way: handed each frame in the order it is
 * read, it answers where the face is in the box tracker's own terms ([TrackerState]), so a run reads its
 * answers exactly as it reads the tracker's.
 *
 * Its size is the face's width against the first face's, and its angle the tilt of its eyes against the
 * first face's. The box tracker's own angle is never used: it reads a turn off how points move round each
 * other, and a face that smiles moves them as surely as one that tilts.
 */
export class FaceFollower {
  private readonly watch = new SceneWatch();
  /** The face itself, read where the box tracker holds it: see [NEAR_GRID]. Started again with the tracker. */
  private readonly near = new Arriving(NEAR_WINDOWS, NEAR_HALF);
  private readonly looks: FaceLooks;
  private readonly first: Held;
  private face: Held;
  /** Where the finder last read the face's eyes, against its middle and in its widths: carried along under the tracker's box. Null where it read none. */
  private eyes: EyesOff | null;
  private flow: FlowPass | null = null;
  /** The face's size when the box tracker was last started on it: its scale is against this. */
  private flowSize = 1;
  /** When the finder last saw the face: what [GONE_MS] and [CARRY_MS] are counted from. */
  private seenAt = 0;
  /** The first frame since then that the box tracker alone answered for, the finder not having seen the face. Null with none. */
  private carriedFrom: number | null = null;
  /** The first of those more than [CARRY_MS] past the sighting. Null with none. */
  private carriedPast: number | null = null;
  /**
   * When the picture FIRST changed since the finder last saw the face, or null where it has not: what
   * [AFTER_CHANGE_MS] is counted from, and where the face was before it says nothing of where it is.
   */
  private changedAt: number | null = null;
  /**
   * The first frame since the finder last saw the face looking plainly like the one the pass started on
   * ([FOUND_AGAIN] alike to its first look), or null on such a frame: back to here is what a fade takes back.
   */
  private unsureFrom: number | null = null;
  /** When the picture was first said to be fading in since then, or null: until the face is plainly itself again, no other is taken up. */
  private fadingAt: number | null = null;
  /**
   * The last frame the face ITSELF was seen fading on, in the tracker's box, or null. It is read by a box
   * that is started again whenever the tracker has slid off the face, and each start is half a second of
   * not reading it - so one sighting of a fade there has to stand for as long as a fade is read over
   * ([FADE_BACK_MS]): until then no face is taken up that is not plainly the one the pass started on, and
   * the tracker's word alone is good for nothing.
   */
  private nearFadeAt: number | null = null;
  /**
   * Whether, on the frame being read, only a face that is plainly the one the pass started on is taken up:
   * a fade has been seen and the face not plainly itself since, or the face itself was seen fading within
   * [FADE_BACK_MS] - or it was not found while that held, and has not been since.
   */
  private strict = false;
  private started = false;
  /**
   * How far off the box tracker's own answer the finder had the face at its last sighting, with the
   * tracker's scale then divided out: added back to every answer of the tracker's since. Without it a
   * frame the finder did not look at, or looked at and missed, would be drawn where the tracker has slid
   * to - up to [DRIFT] of a face off - and the next sighting would jump it back.
   */
  private bias = { dx: 0, dy: 0, size: 1 };
  /** When the finder last looked, whether it saw the face, and how sure the answer it gave was. */
  private lookedAt = -Infinity;
  private lookSaw = false;
  private sure = 1;

  /**
   * `seed` is the face on the pass's first frame ([faceAt] found it), `timeMs` that frame's time, and
   * `flows` starts a pass of the box tracker on a box.
   */
  constructor(
    private readonly finder: FaceFinder,
    private readonly flows: (box: TrackerBox) => FlowPass,
    frame: LumaFrame,
    seed: FoundFace,
    timeMs: number,
  ) {
    this.first = { cx: seed.cx, cy: seed.cy, size: seed.w, tilt: tiltOf(seed) };
    this.face = { ...this.first };
    this.eyes = eyesOff(seed);
    this.looks = new FaceLooks(frame, seed, timeMs);
  }

  /** Whether the box tracker under this runs on the page's own thread: see [FlowPass.here]. */
  get here(): boolean {
    return this.flow?.here ?? true;
  }

  /** Lets the box tracker go. */
  end(): void {
    this.flow?.end();
    this.flow = null;
  }

  /** Where the face is in `frame`, the pass's next. */
  async read(frame: LumaFrame, timeMs: number): Promise<FaceStep> {
    if (!this.started) {
      // The first frame is the one the seed was found on: nothing to look for, only the tracker to start.
      this.started = true;
      this.watch.push(frame, timeMs);
      this.lookedAt = timeMs;
      this.lookSaw = true;
      this.seenAt = timeMs;
      await this.startFlow(frame, this.face);
      return this.step(1, false);
    }

    // A new picture: the box tracker's pixels are another shot's, and its word is worth nothing. Nor was it
    // while the picture was arriving slowly under it, a dissolve its pixels followed: all it carried goes
    // then, and at a cut only what it had carried past the moment its word alone is good for.
    let unseenFrom: number | null = null;
    if (this.unsureFrom === null) this.unsureFrom = timeMs;
    let changed = this.watch.push(frame, timeMs);
    if (changed) unseenFrom = this.newPicture(changed, timeMs);

    // The tracker's own answer, and that answer put right by what the finder last said of it.
    let raw: { cx: number; cy: number; size: number; scale: number; turn: number } | null = null;
    let carried: Held | null = null;
    if (this.flow) {
      const state = await this.flow.read(frame);
      // It has lost what it held: nothing will bear out what it said past the moment its word alone is good for.
      if (state.lost) unseenFrom = this.dropFlow(false);
      else {
        raw = { cx: state.cx + 0.5, cy: state.cy + 0.5, size: this.flowSize * state.scale, scale: state.scale, turn: state.angle };
        carried = { cx: raw.cx + this.bias.dx * raw.scale, cy: raw.cy + this.bias.dy * raw.scale, size: raw.size * this.bias.size, tilt: this.face.tilt };
      }
    }

    // The face itself, held still by the tracker, arriving the way a fade does - where the whole picture has
    // said nothing: one face is turning into another under the box. The tracker is kept, since it is what
    // holds the face still to be read, but where it has the box is no longer where to look: the face is
    // looked for by how it looks, as in any fade.
    if (raw && !changed && this.near.push(nearOf(frame, raw.cx, raw.cy, raw.size, raw.turn), timeMs)) {
      changed = 'fade';
      unseenFrom = this.newPicture(changed, timeMs, true);
      carried = null;
      this.nearFadeAt = timeMs;
    }
    // Held to its first look since a fade was seen; for as long as a fade is read over since the face itself
    // was; and from a frame it was not found on while either held until it is found again, plainly itself.
    this.strict = this.fadingAt !== null || (this.strict && !this.lookSaw) || (this.nearFadeAt !== null && Math.abs(timeMs - this.nearFadeAt) <= FADE_BACK_MS);

    // What is under the tracker's box, where its word is all there is: asked once a frame at most.
    let shown: boolean | null = null;
    const shows = (at: Held): boolean => (shown ??= this.looks.like(frame, this.under(at), timeMs) >= SAME_FACE);

    // Between looks: the finder saw it a frame ago, and the tracker has brought it here - to something that
    // still looks like the face. Where it does not, the picture is another one and nothing said so, and the
    // finder is asked on this frame too.
    if (carried && this.lookSaw && Math.abs(timeMs - this.lookedAt) < LOOK_GAP_MS && shows(carried)) {
      this.face = carried;
      // One frame on from a face that was plainly itself, in the same picture: as sure as that was.
      if (this.unsureFrom === timeMs) this.unsureFrom = null;
      return this.step(this.sure, false);
    }

    // Counted from the finder's last sighting, not from when the tracker let go: a box is not a face. And a
    // face that is not in the new picture straight away is not waited for through it. Past either wait the
    // face is not looked for: one seen on this frame would be taken up later than a face is waited for.
    const left = this.changedAt !== null && Math.abs(timeMs - this.changedAt) > AFTER_CHANGE_MS;
    const over = left || Math.abs(timeMs - this.seenAt) > GONE_MS;
    const seen = over ? null : carried ? this.lookNear(frame, carried, timeMs) : this.lookFor(frame, timeMs);
    this.lookedAt = timeMs;
    this.lookSaw = !!seen;
    let step: FaceStep;
    if (seen) {
      const tilt = unwrapped(tiltOf(seen), this.face.tilt);
      this.face = { cx: seen.cx, cy: seen.cy, size: seen.w, tilt };
      this.eyes = eyesOff(seen);
      this.looks.keep(frame, seen, timeMs);
      this.seenAt = timeMs;
      this.changedAt = null;
      // Plainly the face the pass started on: whatever the picture does next, what was said up to here stands.
      if (this.strict || this.looks.likeFirst(frame, seen) >= FOUND_AGAIN) this.unsureFrom = null;
      this.fadingAt = null;
      // Seen where the tracker brought it: what the tracker said on the way here is borne out.
      this.carriedFrom = null;
      this.carriedPast = null;
      // Started again where the finder has the face, once it has slid off it: the tracker drifts, the finder does not.
      const off = raw ? Math.hypot(raw.cx - seen.cx, raw.cy - seen.cy) / seen.w : Infinity;
      const size = raw ? raw.size / seen.w : 0;
      if (!raw || off > DRIFT || size < 1 - DRIFT || size > 1 + DRIFT) await this.startFlow(frame, this.face);
      else this.bias = { dx: (seen.cx - raw.cx) / raw.scale, dy: (seen.cy - raw.cy) / raw.scale, size: seen.w / raw.size };
      this.sure = 0.6 + 0.4 * Math.min(1, Math.max(0, seen.score));
      step = this.step(this.sure, false);
    } else if (carried) {
      // Turned away, or half covered: where the box tracker has it, until the finder sees it there again or it is given up.
      this.face = carried;
      // Its word alone is good while its box still shows the face, and for a moment at most: not from the
      // first frame the box shows something else - the next shot, where no cut was seen, or a dissolve past
      // its middle - and not again after one, until the finder has seen the face. And not at all while the
      // face itself has lately been seen fading: what the box shows then is two faces at once.
      const past = this.strict || this.carriedPast !== null || Math.abs(timeMs - this.seenAt) > CARRY_MS || !shows(carried);
      if (this.carriedFrom === null) this.carriedFrom = timeMs;
      if (past && this.carriedPast === null) this.carriedPast = timeMs;
      step = this.step(past ? 0.4 : 0.6, false);
      step.unseen = true;
      if (past) step.unsure = true;
    } else step = this.step(0, true);
    // Found again by how it looks, or not found: either way what the tracker alone said before this goes.
    if (unseenFrom !== null) step.unseenFrom = unseenFrom;
    // A fade first seen on this frame, and the face on it not plainly the one the pass started on: the
    // sightings since it last was were of one picture turning into another, and are taken back - as far as
    // a fade is taken to reach, and no further. Here and now, on the frame the fade is seen, and not when the
    // face is given up a quarter of a second on: the footage can end first, or the run be stopped, and what
    // it has found by then is what is kept.
    if (!seen && this.fadingAt === timeMs && this.unsureFrom !== null && this.unsureFrom !== timeMs) {
      const reach = Math.abs(timeMs - this.unsureFrom) > FADE_BACK_MS;
      step.unseenFrom = reach ? timeMs - Math.sign(timeMs - this.unsureFrom) * FADE_BACK_MS : this.unsureFrom;
    }
    if (changed) step.changed = changed;
    if (over) step.gone = true;
    return step;
  }

  /**
   * The face where the box tracker has it: of those the finder sees there, about that size, the one that
   * looks most like the followed face - and none where none looks like it. Where the tracker has brought
   * the box says where to look and never whose face is found there: two people's heads come together, and
   * one passes in front of the other.
   */
  private lookNear(frame: LumaFrame, carried: Held, timeMs: number): FoundFace | null {
    let best: FoundFace | null = null;
    let most = SAME_FACE;
    for (const hit of this.finder.find(frame, { cx: carried.cx, cy: carried.cy, side: LOOK * carried.size })) {
      const ratio = hit.w / carried.size;
      const d = Math.hypot(hit.cx - carried.cx, hit.cy - carried.cy) / carried.size;
      if (d > 0.6 || ratio < 0.6 || ratio > 1.6) continue;
      const like = this.looks.like(frame, hit, timeMs);
      if (like < most) continue;
      // Since a fade was seen: only the first look says whose face this is.
      if (this.strict && this.looks.likeFirst(frame, hit) < FOUND_AGAIN) continue;
      most = like;
      best = hit;
    }
    return best;
  }

  /** The face as it would be under the box tracker's box at `held`: its eyes where the finder last read them, carried along. */
  private under(held: Held): FoundFace {
    const eyes = this.eyes;
    const face: FoundFace = { cx: held.cx, cy: held.cy, w: held.size, h: held.size, score: 0 };
    if (!eyes) return face;
    return {
      ...face,
      eyes: [
        { x: held.cx + eyes[0].dx * held.size, y: held.cy + eyes[0].dy * held.size },
        { x: held.cx + eyes[1].dx * held.size, y: held.cy + eyes[1].dy * held.size },
      ],
    };
  }

  /**
   * The picture is another one, or on its way to being one: what the box tracker alone carried can no longer
   * stand - all of it, but at a cut, which leaves the frames before it as they were - and the face's waits
   * are counted from here. Answers the first of the frames taken back, or null. The tracker itself is let
   * go, its pixels another shot's - but with `held`, where it is the face itself that is fading and the
   * tracker is what that is read by.
   */
  private newPicture(changed: SceneChange, timeMs: number, held = false): number | null {
    const unseenFrom = held ? this.uncarried(true) : this.dropFlow(changed !== 'cut');
    // The first change since the face was last seen is what its wait is counted from: a second cut before
    // the face is found again does not start the wait again.
    if (this.changedAt === null) this.changedAt = timeMs;
    // How the face looked while one picture turned into the other is a look of neither.
    if (changed === 'change') this.looks.forget(timeMs, CHANGE_LAG_MS);
    // A picture arriving slowly: from here only a face that is plainly the one the pass started on is taken up.
    if (changed === 'fade' && this.fadingAt === null) this.fadingAt = timeMs;
    return unseenFrom;
  }

  /**
   * The face with nothing carrying it - lost, or across a cut: looked for round where it was, wider the
   * longer it has been gone, and only ever taken by how it looks, and only as a face the finder is sure of
   * ([SEED_SCORE]). In a picture that has not changed since the face was last seen, one found where it was
   * is taken at what the tracker's own look takes it at ([SAME_FACE]): people do not change places between
   * two frames. Anywhere else nothing but how it looks says whose it is, and it has to look a good deal
   * like the followed one ([FOUND_AGAIN]): the next shot's stranger, in the same place, does not. A jump
   * cut puts the same face somewhere near at another size, so size says little there. And while the picture
   * is fading into another, like the face the pass started on, whatever it has looked like on the way.
   */
  private lookFor(frame: LumaFrame, timeMs: number): FoundFace | null {
    const was = this.face;
    const unseen = Math.abs(timeMs - this.seenAt);
    const short = Math.min(frame.width, frame.height);
    const sides = [LOOK * was.size, 2 * LOOK * was.size];
    if (unseen > 100) sides.push(Math.min(short, 4 * LOOK * was.size));
    let best: FoundFace | null = null;
    let most = -Infinity;
    for (const side of sides) {
      for (const hit of this.finder.find(frame, { cx: was.cx, cy: was.cy, side })) {
        if (hit.score < SEED_SCORE) continue;
        const ratio = hit.w / was.size;
        if (ratio < 0.4 || ratio > 2.5) continue;
        const where = this.changedAt === null && Math.hypot(hit.cx - was.cx, hit.cy - was.cy) <= was.size && ratio >= 0.6 && ratio <= 1.6;
        const like = this.looks.like(frame, hit, timeMs);
        if (like < (where ? SAME_FACE : FOUND_AGAIN) || like <= most) continue;
        // In a fade the looks kept on the way are of two pictures at once: only the first look says whose face this is.
        if (this.strict && this.looks.likeFirst(frame, hit) < FOUND_AGAIN) continue;
        most = like;
        best = hit;
      }
      if (best) break;
    }
    return best;
  }

  /** Starts the box tracker on `face` in `frame`. */
  private async startFlow(frame: LumaFrame, face: Held): Promise<void> {
    this.flow?.end();
    // A new box is another square of the picture: nothing read in the old one says how this one is moving.
    this.near.clear();
    const flow = this.flows({ cx: face.cx - 0.5, cy: face.cy - 0.5, w: face.size, h: face.size });
    this.flow = flow;
    this.flowSize = face.size;
    this.bias = { dx: 0, dy: 0, size: 1 };
    const state = await flow.read(frame);
    // Nothing in the box for it to hold: a face too small or too flat. The finder follows it alone.
    if (state.lost && this.flow === flow) this.dropFlow();
  }

  /**
   * Lets the box tracker go. Answers the first frame of those it had carried the face through alone that
   * can no longer stand, or null: with the tracker gone the finder will not see the face where the tracker
   * brought it, so nothing bears out what it said past the moment its word alone is good for - or,
   * with `all`, any of what it said.
   */
  private dropFlow(all = false): number | null {
    this.flow?.end();
    this.flow = null;
    this.near.clear();
    return this.uncarried(all);
  }

  /**
   * The first frame of those the box tracker alone had carried the face through that can no longer stand,
   * or null: those past the moment its word alone is good for, or with `all`, every one. None is carried after this.
   */
  private uncarried(all: boolean): number | null {
    const from = all ? this.carriedFrom : this.carriedPast;
    this.carriedFrom = null;
    this.carriedPast = null;
    return from;
  }

  private step(confidence: number, lost: boolean): FaceStep {
    const face = this.face;
    return {
      cx: face.cx - 0.5,
      cy: face.cy - 0.5,
      w: face.size,
      h: face.size,
      scale: face.size / this.first.size,
      angle: face.tilt - this.first.tilt,
      confidence,
      lost,
    };
  }
}
