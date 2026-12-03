import { GLIMPSE_MS, faceLook, faceThat, FaceFollower, lookAlike, type FaceFinder, type FaceStep, type FoundFace } from '../editor/face-follow';
import { ObjectTracker, type LumaFrame, type TrackerBox, type TrackerState } from '../editor/object-tracker';
import { TRACKER_WORKER_SOURCE } from '../editor/object-tracker-worker';
import { coastLost, MAX_TRACK_SAMPLES } from '../editor/overlay-track';
import type { TrackRunResult } from '../editor/track-motion';
import { openTrackFrames, TRACK_EDGE, TrackStoppedError, type TrackFrame, type TrackFrameSource } from '../video-composer/web/track-frames';

/**
 * One tracking run: the thing in the box followed through a stretch of its footage, frame by frame,
 * from the frame the box was drawn on - on to the end of the stretch, and back to its start.
 *
 * Read on as it plays; read back in short stretches, each decoded forwards and followed backwards, so a
 * long run holds a couple of seconds of frames at a time and never the whole clip. The preview is told
 * about every frame as it goes ([TrackRunLive]), which is what lets it show the box riding along while
 * the run works.
 *
 * The tracker runs in a worker where the WebView lets one be made ([RunTrackers]), so the page's own
 * thread only reads the footage, a frame ahead: it decodes the next frame while the worker follows the
 * last. Where none can be, the tracker runs here, a frame at a time, handing the thread back between
 * frames so the screen keeps drawing. Either way the answers are the same, and Stop is heard between
 * any two frames.
 *
 * A box put on a FACE is followed as a face, where there is a finder to follow it with ([TrackRunRequest.faces]):
 * the finder says where the face is in every frame it can read it, and the tracker only carries it through
 * the frames it cannot (`face-follow.ts`). Nobody has to ask for that; the run's first frame decides it -
 * and a caller that knows its box is on a face says so ([TrackRunRequest.faceOnly]), for a run that follows
 * that face or nothing. Such a run ends where the face does - a cut to another shot, the face gone from the
 * frame, the finder not having seen it for a second and a half - instead of at the end of its stretch, and
 * its path is only the part the face was there for: from the finder's first sighting of it to its last, and
 * either side of those the frames the box tracker's box still showed the face on, a third of a second of
 * them at most ([whileThere]).
 */

/** What a run is asked to follow. */
export interface TrackRunRequest {
  uri: string;
  clipId: string;
  clipKey: string;
  /** SOURCE ms of the frame the box was drawn on. */
  anchorMs: number;
  /** The box on that frame, as fractions of the oriented source: its middle and its size. */
  box: { cx: number; cy: number; w: number; h: number };
  /** The SOURCE stretch to follow the thing through, with the anchor inside it. */
  fromMs: number;
  toMs: number;
  /** Both ways from the anchor, or only on from it. */
  direction: 'both' | 'forward';
  /**
   * A mend's test against the path it mends: whether the thing at SOURCE `sourceMs`, its middle at `at`
   * (fractions of the source), is where the old path already had it, and surely. Each pass ends once this
   * has held for [REJOIN_FRAMES] frames in a row - the old path is right from there on, and the mend hands
   * back to it. Absent, a pass runs to its end of the stretch.
   */
  rejoin?: (sourceMs: number, at: { x: number; y: number }) => boolean;
  /**
   * A face finder, where the page has one. With it, a box that turns out to be on a face is followed as
   * that face. Absent or null, everything is followed by its box, as it always was.
   */
  faces?: FaceFinder | null;
  /**
   * The box is one face's OWN box, as the finder drew it on the frame the run starts from - a layer was let
   * go on that face, or it was tapped - so the run follows that face or nothing. Where its first frame does
   * not find a face sitting where the box does and of its size, or there is no finder to find one with,
   * there is nothing to follow ([TrackRunOutcome.result] is null): never the box as a box, which on a face
   * slides off it and would hold whatever was put on the face to a patch of picture for as long as the
   * footage lasts, and never another face that overlaps the one that was picked.
   */
  faceOnly?: boolean;
  /**
   * How the picked face looked on the frame it was picked on ([faceLook]), where the caller kept it, and its
   * two eyes there as fractions of the source, where the finder read them. With [faceOnly], the run cuts
   * its own first frame at the same place and by the same eyes and takes a face there only where the two
   * are all but the same picture: where the box is says which face was picked, and this says that the frame
   * the run starts on is the one it was picked on, with that face in it.
   */
  faceLook?: Float32Array;
  faceEyes?: readonly [{ x: number; y: number }, { x: number; y: number }];
}

/** How a run opens its footage: the page's own decoder at the size it asks for, or frames made up under test. */
export type OpenTrackFootage = (uri: string, maxEdge?: number) => Promise<TrackFrameSource>;

/** A face is read at least this many pixels across, where the footage has them: under it the finder misses it. */
const FACE_PIXELS = 48;

/** The longest side a run's frames are ever read at. Four times the pixels of [TRACK_EDGE], and four times the reading. */
const FACE_EDGE = 1024;

/**
 * The longest side to read `box`'s footage at, for a face in it to be [FACE_PIXELS] across: [TRACK_EDGE]
 * for a face a tenth of the frame, more for a smaller one. A face is as wide as it is tall, so the smaller
 * of the box's two fractions is the one of the frame's longer side.
 */
export function faceEdge(box: { w: number; h: number }): number {
  const share = Math.min(box.w, box.h);
  if (!(share > 0)) return TRACK_EDGE;
  return Math.min(FACE_EDGE, Math.max(TRACK_EDGE, Math.ceil(FACE_PIXELS / share / 64) * 64));
}

/** How many frames in a row a mend's pass must agree with the old path before it hands back to it. */
export const REJOIN_FRAMES = 8;

/** No pass hands back this near the frame the box was put on: the old path was wrong there. */
const REJOIN_AFTER_MS = 250;

/** What the preview shows while a run goes: the frame being read, and where the thing is in it. */
export interface TrackRunLive {
  /** 0..1 of the whole run. */
  progress: number;
  frame: { width: number; height: number; luma: Uint8Array };
  /** Where the thing is in that frame, as fractions of the source, and its size and turn against the anchor's. */
  box: { cx: number; cy: number; w: number; h: number; scale: number; angle: number };
  lost: boolean;
  sourceMs: number;
  /** The way this run has come so far, oldest first, as fractions of the source. */
  trail: readonly { x: number; y: number; lost: boolean }[];
  /** Whether the run is following a face: its first frame found one in the box. */
  face: boolean;
}

/** How a run ended. */
export interface TrackRunOutcome {
  /** The path, or null when there was nothing to follow: a flat box, or footage that would not read. */
  result: TrackRunResult | null;
  /** Stopped by the caller; [result] holds what was found up to then. */
  stopped: boolean;
}

/** A run under way. */
export interface TrackRun {
  /**
   * What the run has found so far, as a path: what a stop keeps, there and then, without waiting for the
   * run to wind down - so a post exported the moment the sheet shuts already has it. Null before the
   * first frame, and when the box held nothing to follow.
   */
  found(): TrackRunResult | null;
  /** How it ended, once it has let go of its footage. Rejects when the footage would not open at all. */
  readonly done: Promise<TrackRunOutcome>;
}

/** The size frames are read at, and the oriented source's width over its height. */
interface FrameShape {
  width: number;
  height: number;
  aspect: number;
}

/** How much footage is held at once while reading back: about sixty frames of a phone's preview copy. */
export const BACK_CHUNK_MS = 2000;

/** Work done before the thread is handed back to the screen. */
const SLICE_MS = 12;

interface Sample {
  t: number;
  state: FaceStep;
}

/** [startTrackRun], waited out. */
export function runTrack(request: TrackRunRequest, onLive: (live: TrackRunLive) => void, signal: AbortSignal, open: OpenTrackFootage = openTrackFrames): Promise<TrackRunOutcome> {
  return startTrackRun(request, onLive, signal, open).done;
}

/**
 * Follows the thing through the stretch `request` names, telling `onLive` about every frame. A stop
 * through `signal` is heard between any two frames of either pass - the frames already read back for the
 * way back included - and the run then settles with what it found.
 */
export function startTrackRun(request: TrackRunRequest, onLive: (live: TrackRunLive) => void, signal: AbortSignal, open: OpenTrackFootage = openTrackFrames): TrackRun {
  // Both passes' samples, kept where [found] can read them at any moment of either.
  const forward: Sample[] = [];
  const backward: Sample[] = [];
  let shape: FrameShape | null = null;
  // The face the run turned out to be following, once its first frame has said so.
  const what: Followed = { face: null };
  const found = (): TrackRunResult | null => {
    if (!shape || forward.length === 0 || forward[0]!.state.lost) return null;
    // The way back was walked backwards; oldest first, it is that walk reversed.
    let samples: Sample[] = [];
    for (let i = backward.length - 1; i >= 0; i--) samples.push(backward[i]!);
    samples = samples.concat(forward);
    let glimpse = false;
    if (what.face) {
      const there = whileThere(samples);
      samples = there.samples;
      glimpse = there.glimpse;
    }
    const result = resultOf(request, shape, samples, what.face);
    if (glimpse) result.glimpse = true;
    return result;
  };
  const done = (async (): Promise<TrackRunOutcome> => {
    // A face asked for with nothing to see one with: not a frame is read to find that out.
    if (request.faceOnly && !request.faces) return { result: null, stopped: false };
    // A small box is read bigger where it may hold a face: the finder needs the pixels.
    const source = await (request.faces ? open(request.uri, faceEdge(request.box)) : open(request.uri));
    shape = { width: source.width, height: source.height, aspect: source.aspect };
    const stopped = await follow(request, source, onLive, signal, forward, backward, what);
    return { result: found(), stopped };
  })();
  return { found, done };
}

/** A frame the face was seen on: the finder's own sighting, or the frame after one that the tracker answers between two looks. */
function sighting(sample: Sample): boolean {
  return !sample.state.lost && !sample.state.unseen;
}

/**
 * A face's samples held to the part it was there for: from its first sighting to its last, and on from each
 * end through the frames straight after it that the box tracker still had it in, for as long as its word
 * alone is kept - while what is under its box still looks like the face, and a third of a second past the
 * finder's own last sighting at most, both of which the follower works out and says ([FaceStep.unsure]) -
 * a face fading out into the next shot, or blurring as it turns away, is still under its sticker for as
 * long as it is most of what is there - and never onto a frame the picture changed on, which is the next
 * shot's. Not the frames it was looked for in with nothing holding it, and not those the tracker went on
 * answering for past that, or with something else under its box.
 *
 * `glimpse` says the sightings themselves span next to nothing: the finder saw the face for an instant.
 */
function whileThere(samples: Sample[]): { samples: Sample[]; glimpse: boolean } {
  let first = 0;
  let last = samples.length - 1;
  while (first < last && !sighting(samples[first]!)) first++;
  while (last > first && !sighting(samples[last]!)) last--;
  const firstAt = samples[first]!.t;
  const lastAt = samples[last]!.t;
  let from = first;
  let to = last + 1;
  // Frames the tracker carried the face through while its word alone was still good, whether that word for
  // where still stands or was taken back at a cut or a quick dissolve - those are carried along at the face's
  // own speed instead - and not those a slow fade took back, which are lost outright ([unsee]). The pass that
  // read these read away from the sighting, so the frame the picture changed on is the far one.
  const carried = (sample: Sample): boolean => !!sample.state.unseen && !sample.state.unsure && !sample.state.changed;
  while (from > 0 && carried(samples[from - 1]!)) from--;
  while (to < samples.length && carried(samples[to]!)) to++;
  return { samples: samples.slice(from, to), glimpse: lastAt - firstAt < GLIMPSE_MS };
}

/** What a run is following, as its first frame found it: a face, or null for whatever is in the box. */
interface Followed {
  face: FoundFace | null;
}

/** One pass's follower: the box tracker, or a face's. */
interface Follower {
  read(frame: LumaFrame, timeMs: number): Promise<FaceStep>;
  end(): void;
  readonly here: boolean;
}

/**
 * How far a face may sit off a box that is said to be its OWN ([TrackRunRequest.faceOnly]) and still be
 * that face: its middle this share of the box's width from the box's, and its width within this many times
 * the box's either way. The box was drawn by the same finder on the same frame, read at another size:
 * measured over 503 faces of two films, the face it is the box of came back within 0.09 of a width of it
 * and between 0.90 and 1.09 times its size. A second face overlapping it has its middle most of a face away.
 */
const OWN_OFF = 0.15;
const OWN_SIZE = 1.25;

/**
 * And how alike the run's first frame has to be, cut where the picked face was and by its eyes, to how that
 * face looked when it was picked ([TrackRunRequest.faceLook]), where that is known. It is the same frame
 * read at another size, so it is all but the same picture: measured over the same 503 faces, 0.996 at the
 * least. Another frame is not: five seconds on, the same cut read 0.41 at most nineteen times in twenty,
 * and another face on the same frame 0.52 at most. (The face as the run's own finder draws it is no good
 * for this: it puts the eyes a little differently at each size, and the same face then reads as low as 0.5.)
 */
const OWN_LIKE = 0.9;

/** A picked face as a run is told of it: how it looked, and its eyes in the run's own pixels. */
interface Picked {
  look?: Float32Array;
  eyes?: readonly [{ x: number; y: number }, { x: number; y: number }];
}

/**
 * The face `box` (the tracker's own pixels) is on in `frame`, or null: one whose middle is inside the box
 * and that is a good part of it - of two, the one whose middle is nearer the box's. A box drawn round a
 * whole person has a face in it and is not a box on a face, and is followed as the person it is round.
 *
 * With `own`, the box is one face's own box and only that face will do. Where `own.look` says how it
 * looked, the frame has first to show that at the box ([OWN_LIKE]): the picture the face was picked on, with
 * the face where it was. Then a face the finder sees has to sit where the box does and be the box's size
 * ([OWN_OFF], [OWN_SIZE]) - of two that do, the nearer. The face the box was put on, not seen on this frame,
 * is not made up for by one that overlaps it.
 *
 * Either way a face that does not qualify is not in the running: one too big for the box, its middle nearer
 * the box's than the right one's, does not cost the box the face that fits ([faceThat]).
 */
function faceInBox(finder: FaceFinder, frame: LumaFrame, box: TrackerBox, own: Picked | null = null): FoundFace | null {
  const cx = box.cx + 0.5;
  const cy = box.cy + 0.5;
  const short = Math.min(box.w, box.h);
  const off = (face: FoundFace): number => Math.hypot(face.cx - cx, face.cy - cy);
  if (own) {
    if (own.look) {
      const picked: FoundFace = { cx, cy, w: box.w, h: box.h, score: 1, ...(own.eyes ? { eyes: own.eyes } : {}) };
      if (lookAlike(faceLook(frame, picked), own.look) < OWN_LIKE) return null;
    }
    return faceThat(finder, frame, cx, cy, short, face => {
      const size = face.w / box.w;
      return off(face) <= OWN_OFF * box.w && size >= 1 / OWN_SIZE && size <= OWN_SIZE ? -off(face) : null;
    });
  }
  const long = Math.max(box.w, box.h);
  return faceThat(finder, frame, cx, cy, short, face => {
    if (Math.abs(face.cx - cx) > box.w / 2 || Math.abs(face.cy - cy) > box.h / 2) return null;
    return face.w >= 0.4 * short && face.w <= 2.2 * long ? -off(face) : null;
  });
}

/** The picked face of `request` as [faceInBox] wants it, for frames `width` by `height`. */
function picked(request: TrackRunRequest, width: number, height: number): Picked {
  const out: Picked = {};
  if (request.faceLook) out.look = request.faceLook;
  const eyes = request.faceEyes;
  if (eyes) {
    out.eyes = [
      { x: eyes[0].x * width, y: eyes[0].y * height },
      { x: eyes[1].x * width, y: eyes[1].y * height },
    ];
  }
  return out;
}

/** Both passes over `source`, into `forward` and `backward`; whether the caller stopped them. Closes `source`. */
async function follow(
  request: TrackRunRequest,
  source: TrackFrameSource,
  onLive: (live: TrackRunLive) => void,
  signal: AbortSignal,
  forward: Sample[],
  backward: Sample[],
  what: Followed,
): Promise<boolean> {
  const yielder = new Yielder();
  const trackers = new RunTrackers(signal);
  // Heard between frames whether or not the footage hears it: frames read back for the way back are
  // already in hand, and a source need not look at the signal at all.
  const heard = (): void => {
    if (signal.aborted) throw new TrackStoppedError('stopped');
  };
  try {
    const { width: W, height: H } = source;
    const box = { cx: request.box.cx * W - 0.5, cy: request.box.cy * H - 0.5, w: request.box.w * W, h: request.box.h * H };
    const span = Math.max(1, request.toMs - request.fromMs);
    const forwardShare = request.direction === 'both' ? Math.max(0.05, (request.toMs - request.anchorMs) / span) : 1;

    const lumaFrame = (frame: TrackFrame): LumaFrame => ({ width: W, height: H, data: frame.luma });
    // Each pass's way so far, added to a point at a time rather than rebuilt every frame: a long run
    // would otherwise copy its whole path once a frame.
    let trail: { x: number; y: number; lost: boolean }[] = [];
    const toLive = (frame: TrackFrame, state: TrackerState, progress: number): TrackRunLive => {
      trail.push({ x: (state.cx + 0.5) / W, y: (state.cy + 0.5) / H, lost: state.lost });
      return {
        progress: Math.min(1, Math.max(0, progress)),
        frame: { width: W, height: H, luma: frame.luma },
        box: { cx: (state.cx + 0.5) / W, cy: (state.cy + 0.5) / H, w: state.w / W, h: state.h / H, scale: state.scale, angle: state.angle },
        lost: state.lost,
        sourceMs: frame.timeMs,
        trail,
        face: !!what.face,
      };
    };

    // Whether a mend's pass has met the old path: REJOIN_FRAMES sightings in a row where the old path agrees.
    let agreed = 0;
    const rejoined = (timeMs: number, state: TrackerState): boolean => {
      const rejoin = request.rejoin;
      if (!rejoin || state.lost || Math.abs(timeMs - request.anchorMs) < REJOIN_AFTER_MS) {
        agreed = 0;
        return false;
      }
      agreed = rejoin(timeMs, { x: (state.cx + 0.5) / W, y: (state.cy + 0.5) / H }) ? agreed + 1 : 0;
      return agreed >= REJOIN_FRAMES;
    };

    // On from the anchor, a frame ahead: frame N goes to the tracker, N+1 is read from the footage while N
    // is followed, and only then is N's answer waited for, so a worker follows while this thread decodes.
    // A frame followed here is done with before the next is asked for, as it always was.
    let stopped = false;
    const plain = (pass: PassTracker): Follower => ({
      read: frame => pass.read(frame),
      end: () => pass.end(),
      get here() {
        return pass.here;
      },
    });
    const finder = request.faces ?? null;
    const flows = (start: TrackerBox) => trackers.pass(start);
    let on: Follower | null = null;
    const frames = source.frames(request.anchorMs, request.toMs, signal);
    let ahead: Promise<IteratorResult<TrackFrame>> | null = null;
    try {
      let next = await frames.next();
      while (!next.done) {
        heard();
        const frame = next.value;
        if (!on) {
          // The run's first frame says what it follows: the face the box is on, or the box.
          if (finder) what.face = faceInBox(finder, lumaFrame(frame), box, request.faceOnly ? picked(request, W, H) : null);
          // Asked for a face and nothing else: none in the box on this frame is nothing to follow.
          if (request.faceOnly && !what.face) break;
          on = what.face && finder ? new FaceFollower(finder, flows, lumaFrame(frame), what.face, frame.timeMs) : plain(trackers.pass(box));
        }
        const reading = on.read(lumaFrame(frame), frame.timeMs);
        ahead = frames.next();
        // Met where it is waited for, below; this only keeps a failure that lands first from reading as unhandled.
        ahead.catch(() => undefined);
        const state = await reading;
        if (!on.here) yielder.handedBack();
        if (state.unseenFrom !== undefined) unsee(forward, state.unseenFrom, frame.timeMs, state.changed === 'fade');
        forward.push({ t: frame.timeMs, state });
        const done = (frame.timeMs - request.anchorMs) / Math.max(1, request.toMs - request.anchorMs);
        onLive(toLive(frame, state, forwardShare * done));
        if (state.gone || rejoined(frame.timeMs, state)) break;
        await yielder.maybe();
        next = await ahead;
        ahead = null;
      }
    } catch (error) {
      if (!(error instanceof TrackStoppedError)) throw error;
      stopped = true;
    } finally {
      on?.end();
      await letGo(frames, ahead);
    }
    if (forward.length === 0 || forward[0]!.state.lost) return stopped;

    // Back from it, a stretch at a time, with a trail of its own.
    if (!stopped && request.direction === 'both' && request.anchorMs > request.fromMs) {
      trail = [];
      agreed = 0;
      let back: Follower | null = null;
      try {
        let end = request.anchorMs;
        let started = false;
        let met = false;
        while (end > request.fromMs && !met) {
          const start = Math.max(request.fromMs, end - BACK_CHUNK_MS);
          const chunk: TrackFrame[] = [];
          for await (const frame of source.frames(start, end, signal)) {
            heard();
            chunk.push(frame);
          }
          if (chunk.length === 0) break;
          for (let i = chunk.length - 1; i >= 0; i--) {
            heard();
            const frame = chunk[i]!;
            // The way back starts on the frame the way on did, and follows what that one followed.
            if (!back) back = what.face && finder ? new FaceFollower(finder, flows, lumaFrame(frame), what.face, frame.timeMs) : plain(trackers.pass(box));
            const state = await back.read(lumaFrame(frame), frame.timeMs);
            if (!back.here) yielder.handedBack();
            if (!started) {
              // The anchor frame, which the run on already holds: here it only starts the tracker.
              started = true;
              continue;
            }
            if (state.unseenFrom !== undefined) unsee(backward, state.unseenFrom, frame.timeMs, state.changed === 'fade');
            backward.push({ t: frame.timeMs, state });
            const done = (request.anchorMs - frame.timeMs) / Math.max(1, request.anchorMs - request.fromMs);
            onLive(toLive(frame, state, forwardShare + (1 - forwardShare) * done));
            if (state.gone || rejoined(frame.timeMs, state)) {
              met = true;
              break;
            }
            await yielder.maybe();
          }
          // The next stretch ends on the frame before this one's first.
          const first = chunk[0]!.timeMs;
          if (!(first < end) || first <= request.fromMs) break;
          end = first - 0.5;
          chunk.length = 0;
        }
      } catch (error) {
        if (!(error instanceof TrackStoppedError)) throw error;
        stopped = true;
      } finally {
        back?.end();
      }
    }

    return stopped;
  } finally {
    trackers.close();
    source.close();
  }
}

/**
 * A pass's latest samples marked lost, back as far as instant `fromMs`: a face's follower has said they were
 * not sightings ([FaceStep.unseenFrom]). `nowMs` is the frame it said so on, either side of `fromMs`
 * depending on which way the pass reads.
 *
 * With `fade`, it said so on seeing one picture fading into another, and those samples are lost outright:
 * the ones the box tracker alone answered for are no longer its word either, so a path's end does not run
 * on through them ([whileThere]) - the tracker was following pixels that were on their way to being
 * somebody else. Taken back at a cut or a quick dissolve they stay the tracker's, on the frames its word
 * was good for when it gave it - its box still showing the face: a face going out with its shot is still
 * under its sticker while it is most of what is there.
 */
function unsee(samples: Sample[], fromMs: number, nowMs: number, fade = false): void {
  const lo = Math.min(fromMs, nowMs);
  const hi = Math.max(fromMs, nowMs);
  for (let i = samples.length - 1; i >= 0; i--) {
    const sample = samples[i]!;
    if (sample.t < lo || sample.t > hi) break;
    const { unseen: carried, ...rest } = sample.state;
    sample.state = { ...rest, ...(carried && !fade ? { unseen: true } : {}), lost: true, confidence: 0 };
  }
}

/**
 * Lets go of a pass's reading of the footage, as leaving a `for await` does: once the frame being read
 * ahead has landed, since a reading is let go between frames and not in the middle of one.
 */
async function letGo(frames: AsyncGenerator<TrackFrame>, ahead: Promise<unknown> | null): Promise<void> {
  if (ahead) await ahead.catch(() => undefined);
  await frames.return(undefined);
}

/**
 * The samples as a run's path: fractions of the source, in time order, how sure each is, the lost frames as
 * spans - and carried along through those, rather than held where the thing was last seen ([coastLost]).
 */
function resultOf(request: TrackRunRequest, source: FrameShape, samples: Sample[], face: FoundFace | null = null): TrackRunResult {
  const every = Math.max(1, Math.ceil(samples.length / MAX_TRACK_SAMPLES));
  const kept: Sample[] = [];
  for (let i = 0; i < samples.length; i += every) {
    const sample = samples[i]!;
    const t = Math.round(sample.t);
    if (kept.length > 0 && !(t > Math.round(kept[kept.length - 1]!.t))) continue;
    kept.push(sample);
  }
  const lost: number[] = [];
  let lostFrom = -1;
  kept.forEach((sample, i) => {
    const t = Math.round(sample.t);
    if (sample.state.lost && lostFrom < 0) lostFrom = t;
    const endsHere = lostFrom >= 0 && (i === kept.length - 1 || !kept[i + 1]!.state.lost);
    if (endsHere) {
      lost.push(lostFrom, Math.max(t, lostFrom + 1));
      lostFrom = -1;
    }
  });
  const round5 = (v: number) => Math.round(v * 1e5) / 1e5;
  const times = kept.map(s => Math.round(s.t));
  let scale = kept.map(s => s.state.scale);
  let turn = kept.map(s => s.state.angle);
  if (face) {
    // A finder's box breathes a few percent a frame and its eyes a degree or two, on a face doing neither.
    const seen = kept.map(s => !s.state.lost);
    scale = settled(times, scale, seen);
    turn = settled(times, turn, seen);
  }
  const run: TrackRunResult = {
    clipId: request.clipId,
    clipKey: request.clipKey,
    aspect: source.aspect,
    // A face's box is the face's own, as the finder drew it on the first frame: the box put on it was only where to look.
    box: face ? { w: round5(face.w / source.width), h: round5(face.h / source.height) } : { w: request.box.w, h: request.box.h },
    atMs: times,
    x: kept.map(s => round5((s.state.cx + 0.5) / source.width)),
    y: kept.map(s => round5((s.state.cy + 0.5) / source.height)),
    scale: scale.map(v => Math.round(v * 1e4) / 1e4),
    turn: turn.map(v => Math.round(v * 100) / 100),
    sure: kept.map(s => (s.state.lost ? 0 : Math.round(Math.min(1, Math.max(0, s.state.confidence)) * 100))),
    lost,
    anchorMs: Math.round(request.anchorMs),
  };
  if (face) run.kind = 'face';
  return lost.length > 0 ? coastLost(run, i => !kept[i]!.state.lost) : run;
}

/** How wide a face's size and tilt are settled over, in ms: the sigma of a Gaussian. */
const SETTLE_MS = 120;

/**
 * `values` with each seen sample replaced by the Gaussian-weighted mean of the seen ones round it in time:
 * the same both ways, so nothing lags. Unseen samples are left as they are, and say nothing to the others.
 */
function settled(times: readonly number[], values: readonly number[], seen: readonly boolean[]): number[] {
  const out = values.slice();
  const reach = 3 * SETTLE_MS;
  let lo = 0;
  for (let i = 0; i < values.length; i++) {
    if (!seen[i]) continue;
    while (times[i]! - times[lo]! > reach) lo++;
    let sum = 0;
    let weight = 0;
    for (let j = lo; j < values.length && times[j]! - times[i]! <= reach; j++) {
      if (!seen[j]) continue;
      const d = (times[j]! - times[i]!) / SETTLE_MS;
      const w = Math.exp(-0.5 * d * d);
      sum += w * values[j]!;
      weight += w;
    }
    out[i] = sum / weight;
  }
  return out;
}

/**
 * Hands the thread back to the page once a slice of work has run. `scheduler.yield` where the WebView
 * has it, which hands it back without a timer's four-millisecond floor; a timer otherwise.
 */
class Yielder {
  private since = performance.now();

  /** Starts the slice again: the thread was handed back meanwhile, while a worker followed a frame. */
  handedBack(): void {
    this.since = performance.now();
  }

  async maybe(): Promise<void> {
    if (performance.now() - this.since < SLICE_MS) return;
    const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    if (typeof scheduler?.yield === 'function') await scheduler.yield();
    else await new Promise<void>(resolve => setTimeout(resolve, 0));
    this.since = performance.now();
  }
}

/** How long a new worker may take over its first frame before the run carries on without it. */
const FIRST_ANSWER_MS = 3000;

/** The worker's answer to a frame: where the thing is in it, or what stopped the tracker. */
interface Answer {
  run: number;
  seq: number;
  state?: TrackerState;
  error?: string;
  /** The frame's pixels, handed back to carry the next frame's. */
  data?: Uint8Array<ArrayBuffer>;
}

/** The frame in the worker, and who waits on its answer. */
interface Waiting {
  pass: PassTracker;
  seq: number;
  /** The frame itself, not the copy sent: what a pass's first frame is started on here if the worker fails. */
  frame: LumaFrame;
  resolve: (state: TrackerState) => void;
  reject: (error: unknown) => void;
}

/**
 * Where a run's frames are followed: in a worker where the WebView lets one be made, so the page's own
 * thread is left to the screen and to reading the footage; on the page's own thread where none can be -
 * no Worker, a content policy that refuses a blob: script, a WebView too old for the script. One worker
 * for the whole run, both passes, let go by [close].
 *
 * The worker runs [TRACKER_WORKER_SOURCE], the tracker's own code generated into a string, since no
 * worker file survives a host app's build (scripts/build-tracker-worker.mjs says why). The answers are
 * the same either way - one tracker, handed the same frames in the same order - so falling back is
 * silent: a worker that cannot be made, that fails on a pass's first frame or that does not answer its
 * first frame at all leaves the rest of the run to this thread, the frame it held followed here instead.
 * Failing later in a pass, it fails the run, as an error in the tracker here would: the frames that
 * pass's tracker has seen are gone, and its next answer depends on them.
 *
 * One frame is in the worker at a time, as a copy, since the preview still draws the frame's own
 * pixels. A stop is heard at once, the frame's answer no longer waited for.
 */
class RunTrackers {
  private worker: Worker | null = null;
  private url: string | null = null;
  private passes = 0;
  private waiting: Waiting | null = null;
  /** Whether the worker has answered a frame, so is up and no longer timed. */
  private answered = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** A frame's worth of pixels back from the worker: the next frame's copy goes into it, rather than into a new array each frame. */
  private spare: Uint8Array<ArrayBuffer> | null = null;

  constructor(private readonly signal: AbortSignal) {
    signal.addEventListener('abort', this.onStop);
    if (typeof Worker !== 'function') return;
    try {
      this.url = URL.createObjectURL(new Blob([TRACKER_WORKER_SOURCE], { type: 'text/javascript' }));
      const worker = new Worker(this.url);
      worker.onmessage = event => this.answer(event.data as Answer);
      worker.onerror = event => {
        // The run carries on without it, so this is not an error for the page to report.
        event.preventDefault();
        this.failed(new Error(`the tracker's worker failed: ${event.message}`));
      };
      worker.onmessageerror = () => this.failed(new Error("the tracker's worker answered with something that could not be read"));
      this.worker = worker;
    } catch {
      this.release();
    }
  }

  /** Whether frames go to the worker. */
  get working(): boolean {
    return this.worker !== null;
  }

  /** A tracker for one pass, started on `box` by the first frame handed to it. */
  pass(box: TrackerBox): PassTracker {
    return new PassTracker(this, ++this.passes, box);
  }

  /** Hands `pass`'s frame number `seq` to the worker, for where the thing is in it. */
  send(pass: PassTracker, seq: number, frame: LumaFrame): Promise<TrackerState> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error("the tracker's worker stopped part way through a pass"));
    if (this.signal.aborted) return Promise.reject(new TrackStoppedError('stopped'));
    return new Promise<TrackerState>((resolve, reject) => {
      this.waiting = { pass, seq, frame, resolve, reject };
      const data = this.copyOf(frame.data);
      const sent = { width: frame.width, height: frame.height, data };
      try {
        worker.postMessage(seq === 0 ? { op: 'start', run: pass.run, frame: sent, box: pass.box } : { op: 'step', run: pass.run, frame: sent }, [data.buffer]);
      } catch (error) {
        this.failed(error);
        return;
      }
      if (!this.answered && this.timer === null) this.timer = setTimeout(() => this.failed(new Error("the tracker's worker did not answer")), FIRST_ANSWER_MS);
    });
  }

  /** Lets `pass`'s tracker in the worker go. */
  end(pass: PassTracker): void {
    if (this.waiting?.pass === pass) this.waiting = null;
    this.worker?.postMessage({ op: 'end', run: pass.run });
  }

  /** Lets the worker go, once the run is over. */
  close(): void {
    this.signal.removeEventListener('abort', this.onStop);
    this.waiting = null;
    this.release();
  }

  /** A stop, heard at once with a frame in the worker: its answer is no longer waited for. */
  private readonly onStop = (): void => {
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(new TrackStoppedError('stopped'));
  };

  private answer(answer: Answer): void {
    if (answer.data) this.spare = answer.data;
    this.answered = true;
    this.clearTimer();
    const waiting = this.waiting;
    // An answer no longer waited for: a stop let its frame go.
    if (!waiting || answer.run !== waiting.pass.run || (answer.error === undefined && answer.seq !== waiting.seq)) return;
    this.waiting = null;
    if (answer.error !== undefined) waiting.reject(new Error(answer.error));
    else waiting.resolve(answer.state!);
  }

  /**
   * The worker has failed: it is let go, and the rest of the run is followed here. The frame it held is
   * followed here too when it was a pass's first, which is all that pass's tracker had seen; a later one
   * cannot be, and fails the run.
   */
  private failed(error: unknown): void {
    const waiting = this.waiting;
    this.waiting = null;
    this.release();
    if (!waiting) return;
    if (waiting.seq > 0) {
      waiting.reject(error);
      return;
    }
    try {
      waiting.resolve(waiting.pass.startHere(waiting.frame));
    } catch (thrown) {
      waiting.reject(thrown);
    }
  }

  /** `data` copied into the array the worker handed back, or into a new one the first time. */
  private copyOf(data: ArrayLike<number>): Uint8Array<ArrayBuffer> {
    const spare = this.spare;
    this.spare = null;
    const copy = spare && spare.length === data.length ? spare : new Uint8Array(data.length);
    copy.set(data);
    return copy;
  }

  /** Lets the worker and its script's URL go. */
  private release(): void {
    this.clearTimer();
    this.worker?.terminate();
    this.worker = null;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** One pass's tracker: the first frame handed in starts it on [box]. */
class PassTracker {
  /** The tracker on this thread, once the pass is followed here. */
  private local: ObjectTracker | null = null;
  private count = 0;

  constructor(
    private readonly trackers: RunTrackers,
    readonly run: number,
    readonly box: TrackerBox,
  ) {}

  /** Whether the pass's frames are followed on the page's own thread rather than in the worker. */
  get here(): boolean {
    return this.local !== null || !this.trackers.working;
  }

  /** Where the thing is in `frame`, the pass's next. */
  async read(frame: LumaFrame): Promise<TrackerState> {
    const seq = this.count++;
    if (this.local) return this.local.step(frame);
    if (seq === 0 && !this.trackers.working) return this.startHere(frame);
    return this.trackers.send(this, seq, frame);
  }

  /** Starts the pass here, on its first frame. */
  startHere(frame: LumaFrame): TrackerState {
    this.local = new ObjectTracker();
    return this.local.start(frame, this.box);
  }

  /** Lets the pass's tracker go. */
  end(): void {
    this.trackers.end(this);
  }
}
