import { cameraAt } from '../../editor/camera';
import { byteCeiling, cssFor } from '../../editor/edit-manifest';
import { drawsNothing, rectMotionAt } from '../../editor/layout-motion';
import { overlayMotionAt } from '../../editor/motion';
import { lookAt } from '../../editor/transitions';
import { parseSubjectTrack, type SubjectTrack } from '../../editor/subject-track';
import { normaliseOverlayQuad, quadAt } from '../../editor/surface';
import { describe, resolve } from '../../web-runtime/files';
import type { ComposeClip, ComposeCutout, ComposeFailureCode, ComposeFocus, ComposeOutput, ComposeOverlayQuad, ComposeRect, ComposeSpec } from '../definitions';

import { mixdown } from './audio';
import { throughCamera } from './camera-draw';
import { renderSupport } from './capabilities';
import { openSink, type FrameSink } from './encode';
import { FocusFrames } from './focus-frames';
import { CutoutFrames } from './cutout-frames';
import { parseMatteTrack, type MatteTrack } from '../../editor/matte-track';
import { pictureDest } from './geometry';
import { flatCorners, type MatteDraw } from './matte-pass';
import { decodeImage, FrameReader, probeMedia, probePicture, readFrameTimes, StillReader, type SourceReader } from './media';
import { Painter, WHOLE_FRAME, type LayerDraw, type LayerSource, type TransitionDraw } from './painter';
import { buildPlan, clipIndexAt, sourceTimeUs, transitionAt, visibleIndexAt, type PlannedClip, type ProbedInput, type RenderPlan } from './plan';
import type { QuadDraw } from './quad-layers';
import { clipWindow, isSlowMotion } from './slow-motion';

/**
 * The render itself: plan, mix, then one pass down the output timeline.
 *
 * The loop is the shape the whole web implementation is built around. The output is stepped at
 * exactly one frame interval; at each step every visible layer is asked for the source frame it
 * needs, the painter assembles them, the overlays go on, and the finished canvas goes to the sink.
 * The loop itself is scheduled against nothing, so on the WebCodecs engine a phone produces the same
 * file as a desktop, just later. The recorder engine is the exception and owns its own pacing - see
 * `encode.ts` - because `MediaRecorder` timestamps by the wall clock and cannot be hurried.
 *
 * Decoders are held per LAYER, not per clip: each layer keeps ONE `<video>` and re-points it when
 * its clip changes, so a post of ten clips still only ever has one video element open for the base,
 * and every extra layer adds one of its own. A post with transitions adds exactly one more, for the
 * outgoing clips' tails: at most two base clips are ever on screen at once - each transition is held
 * to half of either clip it joins, so a clip's own two transitions never overlap - and every tail of
 * the post can share the one extra element. It is a separate element even when the tail and the
 * clip it runs under are the two halves of one split file, because one element cannot be at two
 * moments of its file at once. The export composites offline, so none of this is a budget it has to
 * hold to the way a phone's player does; it is simply the fewest decoders that draw the post - and
 * the tails' element is given back as soon as the last window has closed.
 */

/** The reader slot the base track is drawn from. */
const BASE_READER = 'base';

/**
 * The reader slot the transition tails are drawn from. No extra layer can land on it, or on
 * [BASE_READER], because every layer's slot is its track id behind [layerReader]'s prefix: a track
 * whose id happened to be one of these would otherwise re-point that element under the base track
 * every frame, and close it in the middle of a draw.
 */
const TAIL_READER = 'base:tail';

/** An extra layer's reader slot, kept apart from the base track's two whatever the track is called. */
function layerReader(trackId: string): string {
  return `track:${trackId}`;
}

/**
 * The rectangle a base clip or a tail is framed into at output time `atUs`: where its `rectMotion`
 * has it then, read at the frame's own unrounded milliseconds as the camera is, or its resting `rect`
 * for one that does not move - which is every clip of every spec written before clips moved.
 */
function rectAt(clip: ComposeClip, atUs: number): ComposeRect | undefined {
  return clip.rectMotion ? rectMotionAt(clip.rectMotion, atUs / 1000) : clip.rect;
}

/** Whether a picture placed in `rect` is too thin to show on this output, so its frame is not even fetched. */
function hidden(rect: ComposeRect | undefined, output: ComposeOutput): boolean {
  return rect !== undefined && drawsNothing(rect, output.width, output.height);
}

/** How often the bar is allowed to move. Any faster and it is work rather than feedback. */
const PROGRESS_STEP = 0.01;

/** Where the bar sits when the frames start, with probing and the audio mix behind it. */
const FRAMES_FROM = 0.1;
const FRAMES_TO = 0.98;

/** What the finished render hands back to the plugin. */
export interface RenderOutcome {
  blob: Blob;
  /** `video/mp4`, or `video/webm` where that is all this browser would encode. */
  mimeType: string;
  poster: Blob | null;
  durationMs: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

/** A render that ended without a video, carrying the code the contract's `failed` event names. */
export class RenderFailure extends Error {
  constructor(
    readonly code: ComposeFailureCode,
    message: string,
    readonly clipKey?: string,
  ) {
    super(message);
    this.name = 'RenderFailure';
  }
}

export interface RenderOptions {
  signal: AbortSignal;
  onProgress(progress: number): void;
}

export async function renderSpec(spec: ComposeSpec, options: RenderOptions): Promise<RenderOutcome> {
  const support = await renderSupport(spec.output.width, spec.output.height, spec.output.fps);
  if (!support.supported) throw new RenderFailure('unsupported', support.reason);

  const probes = await probeInputs(spec, options.signal);
  const plan = buildPlan(spec, probes);
  // Read before anything is drawn, like the probes, so a subject track that is not there fails the
  // render before a frame of it is encoded.
  const focus = await loadFocus(spec, options.signal);
  // And every matte track, for the same reason, each frame of it decoded once now.
  const cutouts = await loadCutouts(spec, options.signal);
  // The same for the people the layers behind them are drawn under.
  const matte = await loadMatte(spec, options.signal);
  options.onProgress(0.02);

  const mix = await guard(() => mixdown(plan, options.signal), 'unknown');
  options.onProgress(FRAMES_FROM);

  const painter = new Painter(plan.output);
  painter.setColour(plan.colorMatrix, cssFor(spec.filter));
  // Once, before the first frame: the canvas every frame is painted on, black for a spec with none.
  painter.setBackground(plan.background);
  // Each element closed is one the painter will never be handed again, so its texture goes with it.
  // A picture is decoded at twice the output's long side, so a crop can zoom into it before it
  // softens, and never past 4096, the largest texture every GL implementation guarantees. A camera
  // that magnifies more than that asks for as much more as it magnifies, so a still under a 3x zoom
  // is not a 2x still stretched; a post with no camera has a `cameraMaxScale` of 1 and decodes at
  // exactly the size it always did.
  const pictureEdge = Math.min(4096, Math.ceil(Math.max(2, plan.cameraMaxScale) * Math.max(plan.output.width, plan.output.height)));
  const layers = new LayerReaders(source => painter.forget(source), pictureEdge);
  const overlays = new OverlayBitmaps();
  // Opened last, and immediately before the loop: the recorder engine starts recording the moment
  // it is opened, and every millisecond between that and the first frame is a millisecond of the
  // finished video with nothing in it.
  const sink = await guard(
    () =>
      openSink({
        output: plan.output,
        support,
        canvas: painter.frame,
        mix,
        signal: options.signal,
      }),
    'encoder',
  );

  try {
    const poster = await drawEveryFrame(plan, painter, sink, layers, overlays, focus, cutouts, options, surfaceQuads(spec), matte);
    const { blob, hasAudio, mimeType } = await guard(() => sink.finish(), 'muxer');
    // The finished file, measured once more: the running count leaves out the container's boxes and
    // the sound, which is only encoded now. A file over the ceiling is dropped here, before anything
    // stores it, which is the web's way of deleting it.
    holdToCeiling(plan.output.maxBytes, blob.size);
    options.onProgress(1);
    return {
      blob,
      mimeType,
      poster,
      durationMs: Math.round(plan.totalUs / 1000),
      width: plan.output.width,
      height: plan.output.height,
      hasAudio,
    };
  } finally {
    // Every decoder, texture and bitmap goes back on every path. A render that failed halfway and
    // left two `<video>` elements holding hardware decoders is a page whose next render cannot
    // start.
    layers.close();
    overlays.close();
    painter.dispose();
    await sink.close();
  }
}

/* -------------------------------------------------------------------------------------------- */

/**
 * One pass down the output timeline. Returns the poster, cut from the frame the spec asked for
 * rather than encoded a second time.
 */
async function drawEveryFrame(
  plan: RenderPlan,
  painter: Painter,
  sink: FrameSink,
  layers: LayerReaders,
  overlays: OverlayBitmaps,
  focus: ClipFocus,
  cutouts: ClipCutouts,
  options: RenderOptions,
  quads: ReadonlyMap<string, ComposeOverlayQuad> = new Map(),
  matte: PeopleMatte | null = null,
): Promise<Blob | null> {
  const fps = plan.output.fps;
  const frameUs = 1_000_000 / fps;
  // CEIL, with the last frame shortened below - so the video ends exactly where the plan says and
  // not on a frame boundary near it. Rounding the count instead makes the file disagree with its own
  // `durationMs` and with the audio, which is mixed to the plan's total to the sample: three
  // quarters of a second at 10 fps is seven and a half frames, and rounding that up to eight whole
  // ones is fifty milliseconds of video with no sound under it.
  const frames = Math.max(1, Math.ceil(plan.totalUs / frameUs));
  const frameSeconds = 1 / fps;
  let poster: Blob | null = null;
  let posterCut = false;
  let reported = FRAMES_FROM;
  // Asked once, before the first frame: a post with no transitions never looks for a window.
  const hasTransitions = plan.transitions.length > 0;
  // Where the last window closes. The windows run in timeline order, so from there on no tail is
  // drawn again and its decoder can go back for the rest of the render rather than sit idle.
  let tailsUntilUs = hasTransitions ? Math.max(...plan.transitions.map(transition => transition.startUs + transition.durUs)) : 0;
  // Asked once as well: a post with no zoom never evaluates a camera, and its draws go to the painter
  // exactly as they always did.
  const camera = plan.camera;

  for (let index = 0; index < frames; index++) {
    throwIfAborted(options.signal);
    const atUs = Math.round(index * frameUs);

    /*
     * Every layer this frame draws is asked for its frame at once, and the frame is assembled when
     * they have all landed. Each layer is its own `<video>`, so one seeking does not hold another up,
     * and waiting for them in turn made a frame with a transition or a picture-in-picture cost the
     * SUM of its seeks rather than the longest. Each layer is still asked for the same source moment,
     * and painted only once every one of them has landed, so the frame is the same picture. The jobs
     * are started in drawing order, which keeps the order elements are closed and re-pointed in.
     */

    // The base track. A moment past its last clip draws nothing and the frame is black - the same
    // picture the native engines leave when a layer outlasts what is under it.
    const baseIndex = clipIndexAt(plan, atUs);
    const base = baseIndex >= 0 ? plan.clips[baseIndex] : undefined;
    // The base track's picture is placed by its `rect` INSIDE the whole frame rather than by a
    // destination of its own, so the angle comes off the clip; the painter turns it about that
    // same rectangle's centre either way. A rectangle that moves is read at this frame's instant,
    // through the one helper the preview reads it with, and one too thin to show draws nothing.
    const baseRect = base ? rectAt(base.clip, atUs) : undefined;
    const baseJob =
      base && !hidden(baseRect, plan.output)
        ? layerDraw(layers, BASE_READER, base, atUs - (plan.prefixOutUs[baseIndex] ?? 0), frameSeconds, WHOLE_FRAME, 1, base.clip.rect?.rotationDeg ?? 0, null, baseRect, focus, cutouts)
        : null;
    // Inside a transition's window the base clip is its INCOMING side, and the outgoing clip's
    // tail - read from its own element, drawn the way the base clip it continues was drawn - is
    // the other. The spec was lowered, so the window opens exactly where the base clip starts
    // and `clipIndexAt` has already named the right clip for it.
    const active = base && hasTransitions ? transitionAt(plan, atUs) : null;
    const crossing = active && active.index === baseIndex ? active : null;
    // The tail is its clip carried on, keys and all, so it moves on through the window as that clip would have.
    const tailRect = crossing ? rectAt(crossing.planned.tail.clip, atUs) : undefined;
    const tailJob =
      crossing && !hidden(tailRect, plan.output)
        ? layerDraw(
            layers,
            TAIL_READER,
            crossing.planned.tail,
            atUs - crossing.planned.startUs,
            frameSeconds,
            WHOLE_FRAME,
            1,
            crossing.planned.tail.clip.rect?.rotationDeg ?? 0,
            null,
            tailRect,
            focus,
            cutouts,
          )
        : null;
    // Never on a frame that asked for a tail: the last window has closed by the time this is true.
    if (tailsUntilUs > 0 && atUs >= tailsUntilUs) {
      layers.release(TAIL_READER);
      tailsUntilUs = 0;
    }

    // ...then every extra layer, bottom to top, each one placed by its own rectangle.
    const trackJobs: Promise<LayerDraw | null>[] = [];
    // A reader slot is one element, and two jobs on one element at once would each seek it from
    // under the other. The editor never names two tracks alike, but a hand-written spec can, and
    // nothing rejects it - so a job whose slot is already busy this frame waits for the one before
    // it, which is the order the serial loop this replaced gave them.
    const busy = new Map<string, Promise<LayerDraw | null>>();
    for (const track of plan.tracks) {
      const visible = visibleIndexAt(track, atUs);
      if (visible < 0) continue;
      const clip = track.clips[visible];
      const placement = track.placements[visible];
      if (!clip || !placement) continue;
      // Where the layer is at this instant: its keys' rectangle when it moves - sliding in, or growing
      // out of an edge, as its arrangement opens - and its resting one when it does not. Too thin to
      // show, it is skipped for the frame, and the layers under it show through.
      const dest = placement.motion ? rectMotionAt(placement.motion, atUs / 1000) : placement.rect;
      if (hidden(dest, plan.output)) continue;
      const slot = layerReader(track.id);
      // The frame's shape goes with it, because an extra layer's destination narrows to the shape
      // its picture comes out at rather than staying its whole rectangle: bars inside a layer are
      // opaque black over the picture beneath it. See [pictureDest].
      const run = () =>
        layerDraw(layers, slot, clip, atUs - placement.startUs, frameSeconds, dest, track.opacity, placement.rect.rotationDeg ?? 0, plan.output.width / plan.output.height, undefined, focus, cutouts);
      const before = busy.get(slot);
      const job = before ? before.then(run, run) : run();
      busy.set(slot, job);
      trackJobs.push(job);
    }

    const [draw, from, ...tracks] = await settleInOrder([baseJob, tailJob, ...trackJobs]);
    const draws: (LayerDraw | TransitionDraw)[] = [];
    if (crossing) {
      draws.push({
        kind: 'transition',
        from: from ?? null,
        to: draw ?? null,
        look: lookAt(crossing.planned.curves, crossing.progress),
        transition: crossing.planned,
      });
    } else if (draw) {
      draws.push(draw);
    }
    for (const layer of tracks) if (layer) draws.push(layer);

    // Every VIDEO layer through the camera at this instant - the base, both sides of a transition,
    // every extra layer - by the one helper the preview calls too, so the zoom a customer checked
    // in the editor is the zoom in the file. Read at the frame's own unrounded time, on the same
    // milliseconds the preview reads it on. `cameraAt` is null outside every zoom, and the array
    // then goes through untouched. The overlays below never see it: they stay where they were put.
    // The layers on a flat surface at this frame's own instant, through their quads, and the layers behind the
    // people, through theirs or the corners their pose puts them at: over the video and under every other layer,
    // as every engine draws them, each at its opacity times its motion's - the ones behind first, then the people
    // put back over them through the matte at this instant, then the surfaces nobody is behind. A post with
    // neither hands the painter nothing, and the frame is the one it always drew.
    const onSurfaces: QuadDraw[] = [];
    const behind: QuadDraw[] = [];
    if (quads.size > 0 || matte) {
      for (const overlay of plan.overlays) {
        const quad = quads.get(overlay.id);
        const back = matte?.behind.has(overlay.id) === true;
        if ((!quad && !back) || atUs < overlay.startUs || atUs >= overlay.endUs) continue;
        const motion = overlay.motion ? overlayMotionAt(overlay.motion, atUs / 1000) : null;
        const corners = quad ? quadAt(quad, atUs / 1000) : flatCorners(overlay, motion, plan.output);
        const bitmap = corners ? await overlays.get(overlay.id, overlay.png) : null;
        if (!corners || !bitmap) continue;
        (back ? behind : onSurfaces).push({ bitmap, corners, opacity: overlay.opacity * (motion?.opacity ?? 1) });
      }
    }
    const video = camera ? throughCamera(draws, cameraAt(camera, atUs / 1000)) : draws;
    if (behind.length > 0) painter.paintLayers(video, { behind, matte: matte ? matteAt(matte.frames, atUs / 1000) : null, quads: onSurfaces });
    else painter.paintLayers(video, onSurfaces);

    // Manifest order is drawing order, which the plan preserved. A layer that moves is read at the
    // frame's own unrounded instant, on the milliseconds the preview reads it on, through the one
    // helper both call; a layer that does not has a null motion and is drawn as it always was.
    for (const overlay of plan.overlays) {
      if (atUs < overlay.startUs || atUs >= overlay.endUs) continue;
      // Drawn on its surface above, or behind the people, never again over them.
      if (quads.has(overlay.id) || matte?.behind.has(overlay.id)) continue;
      const bitmap = await overlays.get(overlay.id, overlay.png);
      if (!bitmap) continue;
      painter.paintOverlay({
        bitmap,
        cx: overlay.cx,
        cy: overlay.cy,
        wPx: overlay.wPx,
        hPx: overlay.hPx,
        rotationDeg: overlay.rotationDeg,
        opacity: overlay.opacity,
        motion: overlay.motion ? overlayMotionAt(overlay.motion, atUs / 1000) : null,
      });
    }
    overlays.retire(plan, atUs, bitmap => painter.forgetQuad(bitmap));

    if (!posterCut && atUs >= plan.posterAtUs) {
      posterCut = true;
      poster = await toJpeg(painter.frame);
    }

    // The last frame is only as long as there is timeline left for it.
    const holdUs = Math.max(1, Math.min(frameUs, plan.totalUs - atUs));
    await guard(() => sink.addFrame(atUs, holdUs), 'encoder');
    // Every frame rather than a few times a second, as iOS measures its writer's files and Android
    // reads its muxer's count on each progress poll: this is a number the sink already holds, not a
    // trip to the disk.
    holdToCeiling(plan.output.maxBytes, sink.bytes);

    const progress = FRAMES_FROM + ((index + 1) / frames) * (FRAMES_TO - FRAMES_FROM);
    if (progress - reported >= PROGRESS_STEP) {
      reported = progress;
      options.onProgress(progress);
    }
  }

  // A spec whose poster time fell past the last frame still gets one: the last frame drawn is a
  // frame of this video, and an empty poster is a broken thumbnail in the feed.
  if (!posterCut) poster = await toJpeg(painter.frame);
  return poster;
}

/** One layer's source frame, seeked and ready to draw, or null when its file would not open. */
async function layerDraw(
  layers: LayerReaders,
  layerId: string,
  clip: PlannedClip,
  offsetUs: number,
  frameSeconds: number,
  dest: ComposeRect,
  opacity: number,
  rotationDeg: number,
  /**
   * The output's width / height, for an EXTRA layer. A layer's destination is blacked before its
   * picture goes into it, so a destination wider than the picture is a pair of opaque bars laid
   * over whatever is underneath - which on the base track is the post's own background and on a
   * layer is somebody else's video. Narrowing the destination to the picture's own shape leaves no
   * bar to be the wrong colour; see [pictureDest].
   *
   * Null for the base track, which is drawn into the whole frame and whose bars ARE the background.
   */
  extraFrameAspect: number | null = null,
  /**
   * The rectangle a base clip or a tail is framed into at THIS frame: its resting `rect`, or where its
   * `rectMotion` has it now. An extra layer's rectangle is its `dest` instead, and is not given here.
   */
  framingRect: ComposeRect | undefined = clip.clip.rect,
  /** Each focused clip's frames of focus; see [loadFocus]. */
  focus: ClipFocus = NO_FOCUS,
  /** Each cut-out clip's frames of cutout; see [loadCutouts]. */
  cutouts: ClipCutouts = NO_CUTOUTS,
): Promise<LayerDraw | null> {
  const reader = await layers.reader(layerId, clip.clip);
  const seconds = sourceTimeUs(clip, Math.max(0, offsetUs)) / 1_000_000;
  // A clip slowed below 1x is made from the two recorded frames either side of this instant rather
  // than from whichever one covers it, so it moves at the output's frame rate instead of stepping at
  // the source's times the speed; see `slow-motion.ts`. Everything else - and a slowed clip whose
  // frames could not be had - is seeked and drawn exactly as it always was.
  const synthesised = isSlowMotion(clip) && reader.tweenAt ? await reader.tweenAt(seconds, clipWindow(clip)) : null;
  if (!synthesised) await reader.seek(seconds, frameSeconds);
  if (reader.width <= 0 || reader.height <= 0) return null;
  // An extra layer's `rect` became its destination when the plan was built and was taken off the
  // clip, so what is left here is the crop and the fit - which is the whole of the difference
  // between a clip on the base track and one on a layer.
  const framing = { fit: clip.clip.fit, crop: clip.clip.crop, rect: framingRect };
  const draw: LayerDraw = {
    source: synthesised ? synthesised.source : reader.source,
    sourceWidth: reader.width,
    sourceHeight: reader.height,
    framing,
    dest: extraFrameAspect === null ? dest : pictureDest(dest, framing, extraFrameAspect, reader.width, reader.height),
    opacity,
    rotationDeg,
  };
  if (synthesised?.tween) draw.tween = synthesised.tween;
  // At the instant the frame stands for, which for a synthesised one is between the two it is made
  // from; both are focused with it, which is the contract's focusing of the frame made.
  const frames = clip.clip.focus ? focus.get(clip.clip.focus) : undefined;
  if (frames) draw.focus = focusAt(frames, seconds * 1000, clip.clip.key);
  // And its cutout, at the same instant, by the same rule.
  const cut = clip.clip.cutout ? cutouts.get(clip.clip.cutout) : undefined;
  if (cut) draw.cutout = cutoutAt(cut, seconds * 1000, clip.clip.key);
  return draw;
}

/** The frames of every cutout in a spec, by the cutout itself, for [ClipFocus]'s reason. */
type ClipCutouts = ReadonlyMap<ComposeCutout, CutoutFrames>;

const NO_CUTOUTS: ClipCutouts = new Map();

/**
 * Reads the matte track of every clip that has a cutout, once per file however many clips share it,
 * decodes each of its frames once, and pairs each clip with the frames of its cutout. Empty for a spec
 * with none, which reads nothing. A track that cannot be read - or has a frame that does not decode -
 * fails the render as `unreadable_input` before a frame is encoded, naming the first clip that needed
 * it, as footage that cannot be read does.
 */
async function loadCutouts(spec: ComposeSpec, signal: AbortSignal): Promise<ClipCutouts> {
  const tails = spec.clips.flatMap(clip => (clip.transitionIn ? [clip.transitionIn.from] : []));
  const cut = [...spec.clips, ...tails, ...(spec.tracks ?? []).flatMap(track => track.clips)].filter(clip => clip.cutout);
  if (cut.length === 0) return NO_CUTOUTS;
  const tracks = new Map<string, MatteTrack>();
  const out = new Map<ComposeCutout, CutoutFrames>();
  for (const clip of cut) {
    throwIfAborted(signal);
    const cutout = clip.cutout!;
    let track = tracks.get(cutout.uri);
    if (!track) {
      try {
        track = parseMatteTrack(await (await resolve(cutout.uri)).arrayBuffer());
        track.checkFrames();
      } catch (error) {
        throw new RenderFailure('unreadable_input', `matte track: ${describe(error)}`, clip.key);
      }
      tracks.set(cutout.uri, track);
    }
    out.set(cutout, new CutoutFrames(track, cutout));
  }
  return out;
}

/** The cutout at a source instant; every frame was decoded before the render began, so this cannot meet a damaged one. */
function cutoutAt(frames: CutoutFrames, sourceMs: number, clipKey: string) {
  try {
    return frames.at(sourceMs);
  } catch (error) {
    throw new RenderFailure('unreadable_input', `matte track: ${describe(error)}`, clipKey);
  }
}

/**
 * The frames of every focus in a spec - a base clip's, a tail's, a layer's - by the focus itself, which
 * the plan carries over by reference onto the copies it makes of a clip: a layer's clip is planned as
 * a copy with its rectangle taken off.
 */
type ClipFocus = ReadonlyMap<ComposeFocus, FocusFrames>;

const NO_FOCUS: ClipFocus = new Map();

/**
 * Reads the subject track of every clip that has a focus, once per file however many clips share it,
 * and pairs each clip with the frames of its focus. Empty for a spec with none, which reads nothing.
 * A track that cannot be read fails the render as `unreadable_input`, naming the first clip that
 * needed it, as footage that cannot be read does.
 */
async function loadFocus(spec: ComposeSpec, signal: AbortSignal): Promise<ClipFocus> {
  const tails = spec.clips.flatMap(clip => (clip.transitionIn ? [clip.transitionIn.from] : []));
  const focused = [...spec.clips, ...tails, ...(spec.tracks ?? []).flatMap(track => track.clips)].filter(clip => clip.focus);
  if (focused.length === 0) return NO_FOCUS;
  const tracks = new Map<string, SubjectTrack>();
  const out = new Map<ComposeFocus, FocusFrames>();
  for (const clip of focused) {
    throwIfAborted(signal);
    const focus = clip.focus!;
    let track = tracks.get(focus.uri);
    if (!track) {
      try {
        track = parseSubjectTrack(await (await resolve(focus.uri)).arrayBuffer());
      } catch (error) {
        throw new RenderFailure('unreadable_input', `subject track: ${describe(error)}`, clip.key);
      }
      tracks.set(focus.uri, track);
    }
    out.set(focus, new FocusFrames(track, focus));
  }
  return out;
}

/** The people matte of a render ([loadMatte]): its frames, and the layers drawn behind it, by id. */
interface PeopleMatte {
  frames: FocusFrames;
  behind: ReadonlySet<string>;
}

/**
 * Reads the post's people matte ([ComposeSpec.matte]), a subject track over the OUTPUT frame in OUTPUT ms, and
 * names the layers behind it - or null for none, and for a matte nobody is behind, which changes no pixel and whose
 * layers would be drawn as any other: the old path in full. A matte that cannot be read fails the render as
 * `unreadable_input`, as a focus's track does, naming no clip: it is the post's.
 */
async function loadMatte(spec: ComposeSpec, signal: AbortSignal): Promise<PeopleMatte | null> {
  const matte = spec.matte;
  if (!matte) return null;
  const behind = new Set(spec.overlays.filter(overlay => overlay.behind === true).map(overlay => overlay.id));
  if (behind.size === 0) return null;
  throwIfAborted(signal);
  let track: SubjectTrack;
  try {
    track = parseSubjectTrack(await (await resolve(matte.uri)).arrayBuffer());
  } catch (error) {
    throw new RenderFailure('unreadable_input', `people matte: ${describe(error)}`);
  }
  // Read as a focus is read, with nothing out of focus to soften: only its grid is drawn from.
  return { frames: new FocusFrames(track, { uri: matte.uri, atMs: matte.atMs, subjects: matte.subjects, blur: 0 }), behind };
}

/** The matte at an output instant, a frame of it that does not decode failing the render as unreadable. */
function matteAt(frames: FocusFrames, outputMs: number): MatteDraw {
  try {
    const at = frames.at(outputMs);
    return { mask: at.mask, maskWidth: at.maskWidth, maskHeight: at.maskHeight, maskKey: at.maskKey };
  } catch (error) {
    throw new RenderFailure('unreadable_input', `people matte: ${describe(error)}`);
  }
}

/** The focus at a source instant, a frame of its track that does not decode failing the render as unreadable. */
function focusAt(frames: FocusFrames, sourceMs: number, clipKey: string) {
  try {
    return frames.at(sourceMs);
  } catch (error) {
    throw new RenderFailure('unreadable_input', `subject track: ${describe(error)}`, clipKey);
  }
}

/**
 * What each of a frame's layer jobs drew, in the order they were given, once EVERY one of them has
 * settled; a job that was not needed is null.
 *
 * All of them settle before anything is thrown, and not merely the first to fail: a failure goes up
 * to [renderSpec]'s cleanup, which closes every layer's element, and a layer still opening then would
 * store its element after the close and hold its decoder for the life of the page. The failure
 * thrown is the first in drawing order - the base clip before its tail before the layers - which is
 * the clip the render blamed when the layers were asked in turn and the first failure stopped it.
 *
 * Exported for its unit test only.
 */
export async function settleInOrder(jobs: (Promise<LayerDraw | null> | null)[]): Promise<(LayerDraw | null)[]> {
  const settled = await Promise.allSettled(jobs);
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/**
 * Every distinct input, opened once to find out what it is.
 *
 * The plan needs real durations before it can lay anything out - a manifest may carry a length read
 * before the file was trimmed - and it needs to know which files have sound so the mixer does not
 * try to decode audio out of a silent screen recording. Serially, one file at a time: ten `<video>`
 * elements opened at once is exactly how a phone runs out of decoders.
 */
async function probeInputs(spec: ComposeSpec, signal: AbortSignal): Promise<Map<string, ProbedInput>> {
  // A transition's tail is planned as a clip, clamped to its file and told whether it has sound, so
  // its file is probed with the rest. The editor's tail is always the file of the clip before it,
  // which the set below then costs nothing for; a spec written by hand need not be.
  const tails = spec.clips.flatMap(clip => (clip.transitionIn ? [clip.transitionIn.from] : []));
  const every = [...spec.clips, ...tails, ...(spec.tracks ?? []).flatMap(track => track.clips)];
  const uris = new Set(every.map(clip => clip.uri));

  // A picture is opened as one, which a `<video>` cannot do. The same file on the timeline twice is
  // the same kind twice, so the first clip that names a uri says which it is.
  const pictures = new Set(every.filter(clip => clip.image).map(clip => clip.uri));

  const probes = new Map<string, ProbedInput>();
  for (const uri of uris) {
    throwIfAborted(signal);
    try {
      probes.set(uri, pictures.has(uri) ? await probePicture(uri) : await probeMedia(uri));
    } catch (error) {
      const clip = every.find(candidate => candidate.uri === uri);
      throw new RenderFailure('unreadable_input', describe(error), clip?.key);
    }
  }
  return probes;
}

/**
 * One `<video>` per LAYER, re-pointed when that layer's clip changes.
 *
 * A post of ten clips is ten files and one decoder, because the clips play one after another and
 * only one of them is on screen at a time. A clip split into six segments does not even cost a
 * re-open: the URI has not changed, so the same element seeks on.
 *
 * Re-pointing a layer at another file is a NEW element, though, and so is every transition tail,
 * and whatever was drawing from the old one kept something for it - the painter a texture per
 * element, a frame of GPU memory each. `onClose` hears about every element as it goes, whichever
 * way it goes, so that can be let go of at the same moment rather than at the end of the render -
 * and about every frame a slowed clip held and has finished with, for the same reason.
 *
 * A file's frame times, which a slowed clip is drawn by, are read once a render: a post that comes
 * back to a file, or draws it on two layers, asks the one reading rather than parsing it again.
 */
class LayerReaders {
  private readonly open = new Map<string, { uri: string; reader: SourceReader }>();
  private readonly frameTimes = new Map<string, Promise<Float64Array | null>>();

  /**
   * @param pictureEdge the long side a picture is decoded at: enough for a crop to zoom into it
   *   before it softens, and no more than every GL implementation can hold in one texture.
   */
  constructor(
    private readonly onClose: (source: LayerSource) => void,
    private readonly pictureEdge: number,
  ) {}

  /**
   * The layer's reader for this clip's file, reused while the layer stays on the same file. A
   * picture is a [StillReader] and anything else a [FrameReader], so a layer that goes from a
   * video to a picture re-points exactly as it does between two videos.
   */
  async reader(layerId: string, clip: ComposeClip): Promise<SourceReader> {
    const uri = clip.uri;
    const current = this.open.get(layerId);
    if (current && current.uri === uri) return current.reader;
    if (current) this.closeReader(current.reader);
    this.open.delete(layerId);
    try {
      const reader = clip.image ? await StillReader.open(uri, this.pictureEdge) : await FrameReader.open(uri, { onDrop: this.onClose, frameTimes: () => this.frameTimesOf(uri) });
      this.open.set(layerId, { uri, reader });
      return reader;
    } catch (error) {
      throw new RenderFailure('unreadable_input', describe(error), clip.key);
    }
  }

  /** Closes one layer's element, which will not be asked for again; a later ask simply reopens it. */
  release(layerId: string): void {
    const current = this.open.get(layerId);
    if (current) this.closeReader(current.reader);
    this.open.delete(layerId);
  }

  close(): void {
    for (const entry of this.open.values()) this.closeReader(entry.reader);
    this.open.clear();
    this.frameTimes.clear();
  }

  private frameTimesOf(uri: string): Promise<Float64Array | null> {
    let times = this.frameTimes.get(uri);
    if (!times) {
      times = readFrameTimes(uri);
      this.frameTimes.set(uri, times);
    }
    return times;
  }

  private closeReader(reader: SourceReader): void {
    this.onClose(reader.source);
    reader.close();
  }
}

/**
 * Overlay bitmaps, decoded when their window opens and released when it closes.
 *
 * Thirty full-frame effect layers at output scale is over a hundred megabytes of decoded pixels,
 * which a phone does not have - and never needs to, because an overlay that is not on screen is not
 * being drawn. Holding only what is visible is the same budget the native engines keep, arrived at
 * from the other direction.
 */
class OverlayBitmaps {
  private readonly bitmaps = new Map<string, ImageBitmap | HTMLImageElement>();

  async get(id: string, png: string): Promise<ImageBitmap | HTMLImageElement | null> {
    const existing = this.bitmaps.get(id);
    if (existing) return existing;
    try {
      const bitmap = await decodeImage(png);
      this.bitmaps.set(id, bitmap);
      return bitmap;
    } catch {
      // One layer that will not decode is one layer missing from the post, not a post that cannot
      // be made. The spec already refused anything that is not a PNG data URL.
      return null;
    }
  }

  /** Lets go of every bitmap whose window has closed, telling `gone` first of each, for what was made from it. */
  retire(plan: RenderPlan, atUs: number, gone?: (bitmap: ImageBitmap | HTMLImageElement) => void): void {
    if (this.bitmaps.size === 0) return;
    for (const overlay of plan.overlays) {
      if (atUs < overlay.endUs) continue;
      const bitmap = this.bitmaps.get(overlay.id);
      if (!bitmap) continue;
      this.bitmaps.delete(overlay.id);
      gone?.(bitmap);
      if ('close' in bitmap) bitmap.close();
    }
  }

  close(): void {
    for (const bitmap of this.bitmaps.values()) if ('close' in bitmap) bitmap.close();
    this.bitmaps.clear();
  }
}

/**
 * Each layer's quad on a flat surface, by id ([ComposeOverlay.quad]), read by the one reader the editor's
 * tests share ([normaliseOverlayQuad]). A quad that does not read is none, and its layer is drawn by its
 * motion, as a build without quads draws it. Empty for a post with no layer on a surface.
 */
function surfaceQuads(spec: ComposeSpec): ReadonlyMap<string, ComposeOverlayQuad> {
  const out = new Map<string, ComposeOverlayQuad>();
  for (const overlay of spec.overlays) {
    const quad = normaliseOverlayQuad((overlay as { quad?: unknown }).quad);
    if (quad) out.set(overlay.id, quad);
  }
  return out;
}

/* -------------------------------------------------------------------------------------------- */

/**
 * Runs a step and turns whatever it throws into a `RenderFailure` with a code the contract knows.
 *
 * A cancel keeps its own code whatever step it landed in, and a `RenderFailure` thrown deeper down -
 * an unreadable clip, say - passes through with the clip key it already carries rather than being
 * relabelled by the step it happened to surface in.
 */
async function guard<T>(run: () => Promise<T>, code: ComposeFailureCode): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RenderFailure) throw error;
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new RenderFailure('cancelled', 'cancelled by caller');
    }
    if (error instanceof DOMException && error.name === 'QuotaExceededError') {
      throw new RenderFailure('no_space', 'this browser has no room left for the video');
    }
    throw new RenderFailure(code, describe(error));
  }
}

/**
 * Fails the render `too_large` once the file has passed [ComposeOutput.maxBytes], in the words every
 * engine uses, so a host's log reads the same whichever platform it came from.
 *
 * Checked as the file grows, where it stops the encode instead of spending the rest of it on a file
 * the host cannot send, and on the finished file. Read through [byteCeiling], which `validateSpec`
 * reads it through too, so a spec handed to [renderSpec] directly is held to the same rule.
 */
function holdToCeiling(maxBytes: number | undefined, bytes: number): void {
  const ceiling = byteCeiling(maxBytes);
  if (ceiling !== null && bytes > ceiling) throw new RenderFailure('too_large', `too_large max=${ceiling} bytes=${bytes}`);
}

/** The poster, as a JPEG. Null where the canvas would not give one - a tainted canvas, mostly. */
function toJpeg(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise(resolve => {
    try {
      canvas.toBlob(blob => resolve(blob), 'image/jpeg', 0.85);
    } catch {
      resolve(null);
    }
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new RenderFailure('cancelled', 'cancelled by caller');
}
