import type {
  ComposeAudio,
  ComposeAudioEffect,
  ComposeClip,
  ComposeFocus,
  ComposeMatte,
  ComposeOverlay,
  ComposeOverlayMotion,
  ComposePlacement,
  ComposeRect,
  ComposeSpec,
  ComposeTrack,
} from '../video-composer/definitions';

import {
  MAX_SPEED,
  MIN_LAYER_MS,
  audioEffectSpeed,
  audioEffectWindow,
  backgroundRgb,
  byteCeiling,
  clamp,
  normaliseBackground,
  isFullFrameRect,
  isUprightRect,
  rectRotationDeg,
  resolveFilterOps,
  clipsDurationMs,
  totalDurationMs,
  videoBitrateFor,
  type EditAudioEffect,
  type EditClip,
  type EditFit,
  type EditManifest,
  type EditMusic,
  type EditOverlay,
  type EditPlacement,
  type EditRect,
} from './edit-manifest';
import { joinContinuousAudio, musicSpeed, overlayEndMs } from './edit-ops';
import { compileCutout, cutoutTarget, matteKey, type MatteRef } from './cutout';
import { compileFocus, focusChangesPicture, type SubjectTrackRef } from './focus';
import { compileLayoutMotions, type LayoutMotions } from './layout-motion';
import { compileOverlayMotion, overlayRasterDetail } from './motion';
import { compileLayerMotion, type TrackScene } from './track-motion';
import { rasteriseOverlay } from './overlay-raster';
import type { RasterContext, RasterisedOverlay } from './raster-context';
import { compileOverlayQuad, type SurfaceQuad } from './surface';
import { soundEffectSteps } from './sound-effects';
import { compileTransition, transitionSpans } from './transitions';
import { compileCamera } from './zoom';

export interface ComposeSpecIds {
  jobId: string;
  batchId: string;
}

/**
 * What the host holds the finished file to, which is not part of the edit: the same manifest may be
 * rendered by an app with an upload limit and by one without.
 */
export interface ComposeSpecLimits {
  /**
   * The spec's `output.maxBytes`: the host's upload limit, usually [RenderRequest.maxBytes] passed
   * straight on. Written in whole bytes, rounded down; absent, null, or anything that does not round
   * down to at least one byte writes no ceiling at all (see [byteCeiling]).
   */
  maxBytes?: number | null;
}

/**
 * The subject track of each clip key a focused segment plays, from `findSubjects`: what a segment's
 * [EditClip.focus] is drawn from ([compileFocus]). A focused segment whose source has none here is
 * sent with no focus - the footage as it is - which is what a platform with no segmenter can draw.
 */
export type SubjectTracksByKey = ReadonlyMap<string, SubjectTrackRef>;

const NO_SUBJECT_TRACKS: SubjectTracksByKey = new Map();

/**
 * The matte track of each source a cut-out segment plays, from `findMatte`, by [matteKey] - the clip key
 * and what the cutout keeps: what a segment's [EditClip.cutout] is drawn from ([compileCutout]). A
 * cut-out segment whose source has none here is sent with no cutout - the footage as it is - which is
 * what a platform with no segmenter can draw.
 */
export type MattesByKey = ReadonlyMap<string, MatteRef>;

const NO_MATTES: MattesByKey = new Map();

/**
 * The focus each segment's track looks are drawn with ([EditTrack.look]), by SEGMENT id - which looks a
 * segment shows is its own trim's and its own Focus's business - as `segmentLook` made it, with its `uri`
 * the subject track made beside it, somewhere the render can read: a `blob:` in a page, which
 * `withNativeRenderInputs` writes out as a file on a phone. A segment with a Focus of its own shows that
 * instead, and its look here is not sent.
 */
export type TrackLooksByClip = ReadonlyMap<string, ComposeFocus>;

const NO_TRACK_LOOKS: TrackLooksByClip = new Map();

/**
 * Where the people are on the OUTPUT frame, for the layers drawn behind them ([OverlayCommon.behind]): the
 * matte `buildPeopleMatte` made of the post, its `uri` somewhere the render can read - a `blob:` in a page,
 * which `withNativeRenderInputs` writes out as a file on a phone. Null, or absent, sends no matte, and an
 * engine then draws every layer behind on top as any other.
 */
export type PeopleMatte = ComposeMatte | null;

/** Thrown when a manifest names a clip the host has no file for. */
export class MissingClipError extends Error {
  constructor(readonly clipKey: string) {
    super(`clip ${clipKey} has no file`);
  }
}

/**
 * The `outMs` of a sound that is not trimmed at its end: longer than any post can run, so every
 * engine plays to the end of the file, which it reads for itself (see [ComposeMusic.outMs]).
 */
const UNKNOWN_TRACK_END_MS = 3_600_000;

/**
 * The one translation from an edit to something the native composer renders.
 *
 * This file is not called `compose-spec.ts`, after the `ComposeSpec` it builds, and it must not be
 * renamed to anything else ending in `spec`. Stencil's emitter drops every file whose emitted path
 * contains the substring `spec.`, taking `compose-spec.js` with the real test files, and the module
 * then never reaches the bundler as JavaScript at all. What the build says instead names the line
 * rather than the cause:
 *
 *   Rollup: Parse Error: src/editor/compose-spec.ts (1:12): Expected ',', got '{'
 *
 * Every number the preview used is carried across unchanged - trims, speeds, the resolved colour
 * ops, each layer's 0..1 centre, clockwise rotation, opacity and time window - and every layer is
 * rasterised here by [rasteriseOverlay], the same function that draws the preview's bitmaps, so the
 * native side only ever places PNGs and the posted video matches what the customer saw.
 *
 * Asynchronous because drawing a layer is: a text layer waits for its web font to load before it is
 * measured, and photos and stickers have to be decoded before they can be drawn. Layers are drawn
 * one after another rather than all at once, so a phone holds one layer's canvas at a time instead
 * of thirty. Rejects with [MissingClipError] for a clip without a file - a clip on an extra video
 * layer needs one exactly as a base clip does - and with the rasteriser's error for a photo or
 * sticker that cannot be loaded.
 *
 * @param uriByKey the file each clip key refers to (`file://` or `content://`).
 * @param raster the host's fonts, stickers and file URLs. Its `output` must be `manifest.output`, the frame this spec
 *   renders (`DEFAULT_OUTPUT`), because every `wPx`/`hPx` is measured against it.
 * @param limits the host's size ceiling, written as `output.maxBytes` only when there is one, so a host with no upload
 *   limit sends exactly the spec it always sent.
 * @param subjects the subject track of every clip key a focused segment plays (see [SubjectTracksByKey]).
 * @param mattes the matte track of every source a cut-out segment plays (see [MattesByKey]). A photo
 *   layer's cutout is the raster context's business ([RasterContext.matte]), being drawn into its bitmap.
 * @param looks the focus every segment's track looks are drawn with (see [TrackLooksByClip]). Absent, or
 *   empty, sends the spec a post with no look always was, byte for byte.
 * @param matte where the people are, for the layers behind them (see [PeopleMatte]): sent only when a layer
 *   on the wire is behind anyone. A post with no layer behind is the spec it always was, byte for byte.
 */
export async function toComposeSpec(
  manifest: EditManifest,
  uriByKey: ReadonlyMap<string, string>,
  ids: ComposeSpecIds,
  raster: RasterContext,
  limits: ComposeSpecLimits = {},
  subjects: SubjectTracksByKey = NO_SUBJECT_TRACKS,
  mattes: MattesByKey = NO_MATTES,
  looks: TrackLooksByClip = NO_TRACK_LOOKS,
  matte: PeopleMatte = null,
): Promise<ComposeSpec> {
  const totalMs = Math.round(totalDurationMs(manifest));

  // Every clip a layer's arrangement opens and closes around, with its keys. Empty for a post with no
  // animated layer, and then every clip is sent exactly as it was before arrangements could move.
  const layout = compileLayoutMotions(manifest);

  const clips: ComposeClip[] = baseClips(manifest, uriByKey, layout, subjects, mattes, looks);

  // Resolved here beside the base clips rather than further down, so a layer whose footage the host
  // has no file for fails before the phone has spent a second drawing bitmaps for a render that was
  // never going to happen. `null` rather than an empty list, because the key it becomes is left off
  // the wire entirely and there is nothing in between.
  const tracks: ComposeTrack[] | null =
    manifest.videoTracks.length > 0
      ? manifest.videoTracks.map(track => ({
          id: track.id,
          clips: track.clips.map(edit => wireClip(edit, manifest.fit, uriByKey, layout, subjects, mattes, looks)),
          startMs: Math.max(0, Math.round(track.startMs)),
          z: track.z,
          opacity: clamp(track.opacity, 0, 1),
        }))
      : null;

  // The camera the footage is drawn through, which a tracked layer is carried along by; on the wire
  // below, where it is set only when a zoom is visible. A zoom following a track is aimed through the
  // footage's own placement, so it is handed what the footage is drawn through.
  const camera = compileCamera(manifest.zooms ?? [], totalMs, { manifest, layout });
  const scene: TrackScene = { manifest, camera, layout };

  const overlays: ComposeOverlay[] = [];
  // Manifest order is drawing order: the native render stacks bitmaps in array order.
  for (const overlay of manifest.overlays) {
    // An empty text layer is only a placeholder in the editor, and a layer that starts at the very
    // end would never be on screen.
    if (overlay.kind === 'text' && overlay.text.trim().length === 0) continue;
    if (overlay.startMs >= totalMs - 1) continue;

    const { startMs, endMs } = overlayWireWindow(overlay, totalMs);
    // Its animation, and the path of whatever it is pinned to: a layer with no track moves exactly as
    // it always has, and one with neither sends no motion at all.
    const motion = compileLayerMotion(overlay, scene, { startMs, endMs });

    // The preview's own bitmap when the editor vouches for it (see RasterContext.drawn): the same
    // function, context and key drew it, so drawing it again here would only repeat the decode and
    // the PNG encode. Anything it does not vouch for is drawn exactly as before, errors included.
    //
    // Except a layer whose motion MAGNIFIES it - a slam, a pop, a grow out - which is drawn again with
    // up to half as many pixels again as its resting size, so it is not soft exactly while it is
    // largest. `wPx`/`hPx` stay the resting size: every engine scales the bitmap it decodes to them.
    const detail = overlayRasterDetail(motion);
    const bitmap = detail > 1 ? await rasteriseOverlay(overlay, raster, { detail }) : (raster.drawn?.(overlay) ?? (await rasteriseOverlay(overlay, raster)));
    // On a flat surface: its quad a frame, and as its motion the quad's best fit for a build that draws no
    // quads - a photo cut to the surface's shape first. Null for every other layer, which goes as it always has.
    const surface = await surfaceWire(overlay, scene, { startMs, endMs }, bitmap);
    // An effect covers the frame: its bitmap is the whole picture, so it is never moved or turned.
    const fullFrame = overlay.kind === 'effect';
    const wire: ComposeOverlay = {
      id: overlay.id,
      png: surface ? surface.png : bitmap.png,
      wPx: surface ? surface.wPx : bitmap.wPx,
      hPx: surface ? surface.hPx : bitmap.hPx,
      cx: fullFrame ? 0.5 : overlay.cx,
      cy: fullFrame ? 0.5 : overlay.cy,
      rotationDeg: fullFrame ? 0 : overlay.rotationDeg,
      startMs,
      endMs,
      opacity: clamp(overlay.opacity, 0, 1),
    };
    // Only for a layer that moves, and assigned after the object for the reason a clip's crop is: a
    // still layer is the overlay this package has always sent, byte for byte, and every engine tests
    // the ABSENCE of the key once, when it builds its plan, to place it exactly as it always has.
    const moves = surface ? surface.motion : motion;
    if (moves) wire.motion = moves;
    // Last, and only on a surface, for the same reason: every other layer is the overlay it always was.
    if (surface) wire.quad = surface.quad;
    // After the quad, and only on a layer behind the people, never an effect: every other layer is the
    // overlay it always was. A behind layer on a surface is drawn through its quad, behind them.
    if (overlay.behind === true && overlay.kind !== 'effect') wire.behind = true;
    overlays.push(wire);
  }

  const maxBytes = byteCeiling(limits.maxBytes);

  const spec: ComposeSpec = {
    jobId: ids.jobId,
    batchId: ids.batchId,
    clips,
    output: {
      ...manifest.output,
      videoBitrate: videoBitrateFor(manifest.output),
      audioBitrate: 128_000,
      ...(maxBytes !== null ? { maxBytes } : {}),
    },
    filter: resolveFilterOps(manifest),
    overlays,
    audio: wireAudio(manifest, totalMs),
    // A little way in, so the poster is a frame of the video rather than a fade from black.
    posterAtMs: Math.min(500, Math.max(0, totalMs - 1)),
  };

  // Set only when there is a layer to set, with the key left off entirely otherwise. An empty
  // `tracks` and a missing one say the same thing to a reader and different things to every engine:
  // the missing key is what keeps a one-layer post on the single-sequence path it has always taken,
  // and a single untouched clip is posted with no re-encode at all on the strength of it. Assigned
  // after the object for the same reason a clip's crop is.
  if (tracks) spec.tracks = tracks;

  // Only when the customer has actually pulled the end past the base track. Left off otherwise, for
  // the reason `tracks` is: a post nobody has stretched produces the spec this package has always
  // produced, byte for byte, and every engine keeps the path it takes for one.
  const baseMs = Math.round(clipsDurationMs(manifest.clips));
  if (totalMs > baseMs) spec.durationMs = totalMs;

  // Only when a zoom is visible, for the reason `tracks` is: a post with no zoom is the spec this
  // package has always produced, byte for byte, and every engine decides once, when it builds its
  // plan, that there is no camera to apply. [compileCamera] answers `null` by the same test
  // [isUntouched] makes, so the fast path and the wire can never disagree.
  if (camera) spec.camera = camera;

  // Only a canvas somebody coloured, for the reason `tracks` is left off: a black one is the spec this
  // package has always produced, byte for byte, and [normaliseBackground] keeps black out of the
  // manifest so the two questions cannot disagree.
  const background = normaliseBackground(manifest.background);
  if (background) spec.background = backgroundRgb(background);

  // Where the people are, only when a layer on the wire is behind them, for the reason `tracks` is left
  // off: a post with no layer behind anyone is the spec this package has always produced, byte for byte.
  if (matte && overlays.some(wire => wire.behind)) spec.matte = matte;

  // Only the layers the post plays, and the key only when there is one, for the reason `tracks` is
  // left off: a post with no layer is the spec this package has always produced, byte for byte.
  const effects = wireAudioEffects(manifest.audioEffects ?? [], totalMs);
  if (effects.length > 0) spec.audio.effects = effects;

  return spec;
}

/**
 * Every sound of the post as the wire carries it: the clips' own (muted or not), the music, every
 * lane and every voiceover - and none of the audio effect layers, which [toComposeSpec] adds after it
 * when there are any, for the reason it leaves `tracks` off.
 */
function wireAudio(manifest: EditManifest, totalMs: number): ComposeAudio {
  const music = manifest.music;
  return {
    originalMuted: manifest.originalMuted,
    originalVolume: 1,
    music: music
      ? {
          uri: music.uri,
          startMs: Math.max(0, Math.round(music.startMs)),
          ...(music.phaseMs ? { phaseMs: Math.round(music.phaseMs) } : {}),
          inMs: Math.max(0, Math.round(music.inMs)),
          // A trim the customer made, or "to the end of the file" - never the page's own measure of
          // that end. WebKit reads a 12 s m4a as 11975 ms, which AVFoundation and Chromium read as
          // 12000, and sending that clipped the last 25 ms off every pass on iOS: a click at every
          // loop seam, and a sliver of a last pass. Each engine reads the file's real length.
          outMs: Math.round(music.outMs > 0 ? music.outMs : UNKNOWN_TRACK_END_MS),
          // Only a stop that cuts the music short, for the reason `tracks` is left off: music that
          // plays to the end is the spec this package has always produced, byte for byte.
          ...(music.endMs > 0 && music.endMs < totalMs ? { endMs: Math.round(music.endMs) } : {}),
          volume: music.volume,
          loop: music.loop,
          fadeInMs: Math.max(0, Math.round(music.fadeInMs ?? 0)),
          fadeOutMs: Math.max(0, Math.round(music.fadeOutMs)),
          ...wireSpeed(music),
        }
      : null,
    voiceover: [...manifest.voiceovers]
      .sort((a, b) => a.startMs - b.startMs)
      .map(take => ({
        uri: take.uri,
        startMs: Math.max(0, Math.round(take.startMs)),
        durationMs: Math.max(0, Math.round(take.durationMs)),
        volume: take.volume,
      })),
    ...(manifest.audioTracks?.length
      ? {
          // The halves of a cut go as the one sound they still are, so no engine has a seam to close.
          musicTracks: manifest.audioTracks.map(track =>
            joinContinuousAudio(track.clips).map(sound => ({
              uri: sound.uri,
              startMs: Math.max(0, Math.round(sound.startMs)),
              ...(sound.phaseMs ? { phaseMs: Math.round(sound.phaseMs) } : {}),
              inMs: Math.max(0, Math.round(sound.inMs)),
              outMs: Math.round(sound.outMs > 0 ? sound.outMs : UNKNOWN_TRACK_END_MS),
              ...(sound.endMs > 0 && sound.endMs < totalMs ? { endMs: Math.round(sound.endMs) } : {}),
              volume: sound.volume,
              loop: sound.loop,
              fadeInMs: Math.max(0, Math.round(sound.fadeInMs ?? 0)),
              fadeOutMs: Math.max(0, Math.round(sound.fadeOutMs)),
              ...wireSpeed(sound),
            })),
          ),
        }
      : {}),
  };
}

/**
 * What the post SOUNDS like, as the wire carries it: its clips, its layers' clips, its sounds, its
 * voiceovers and its audio effect layers, with no picture - nothing is drawn, the frame is a
 * placeholder and there are no overlays. What the preview's copy of an audio effect layer is planned
 * from (`effect-copy.ts`), with uris the page itself can read, so the copy is laid by the render's own
 * arithmetic. Synchronous, as nothing is drawn. Throws [MissingClipError] as [toComposeSpec] does.
 */
export function toComposeSoundSpec(manifest: EditManifest, uriByKey: ReadonlyMap<string, string>): ComposeSpec {
  const totalMs = Math.round(totalDurationMs(manifest));
  const layout = compileLayoutMotions(manifest);
  const spec: ComposeSpec = {
    jobId: 'sound',
    batchId: 'sound',
    clips: baseClips(manifest, uriByKey, layout),
    output: { width: 2, height: 2, fps: 30, videoBitrate: 0, audioBitrate: 0 },
    filter: [],
    overlays: [],
    audio: wireAudio(manifest, totalMs),
    posterAtMs: 0,
  };
  if (manifest.videoTracks.length > 0) {
    spec.tracks = manifest.videoTracks.map(track => ({
      id: track.id,
      clips: track.clips.map(edit => wireClip(edit, manifest.fit, uriByKey, layout, NO_SUBJECT_TRACKS, NO_MATTES)),
      startMs: Math.max(0, Math.round(track.startMs)),
      z: track.z,
      opacity: clamp(track.opacity, 0, 1),
    }));
  }
  if (totalMs > Math.round(clipsDurationMs(manifest.clips))) spec.durationMs = totalMs;
  const effects = wireAudioEffects(manifest.audioEffects ?? [], totalMs);
  if (effects.length > 0) spec.audio.effects = effects;
  return spec;
}

/**
 * A sound's speed as the wire carries it: only when it is not 1x, so a sound nobody sped up is the
 * music this package has always sent, byte for byte, and every engine keeps the path it takes for it.
 */
function wireSpeed(music: EditMusic): { speed?: number } {
  const speed = musicSpeed(music);
  return speed === 1 ? {} : { speed };
}

/**
 * The audio effect layers as the wire carries them ([ComposeAudioEffect]): each one the post plays,
 * cut to the post's end ([audioEffectWindow]), with the steps its effect stands for at its sliders and
 * its Slow where it slows. The steps are made afresh for every spec rather than handed over from the
 * frozen catalogue, so nothing that holds the spec can change an effect for every post after it.
 */
export function wireAudioEffects(layers: readonly EditAudioEffect[], totalMs: number): ComposeAudioEffect[] {
  const wire: ComposeAudioEffect[] = [];
  for (const layer of layers) {
    const window = audioEffectWindow(layer, totalMs);
    const effect = soundEffectSteps(layer.effect, layer.effectSettings);
    if (!window || !effect) continue;
    const speed = audioEffectSpeed(layer);
    wire.push({ startMs: Math.round(window.startMs), endMs: Math.round(window.endMs), ...(speed !== 1 ? { speed } : {}), effect });
  }
  return wire;
}

/**
 * Where a layer is on screen on the OUTPUT timeline, as the wire carries it: its start in whole
 * milliseconds, and its end with "until the end" resolved against the post and held at least
 * [MIN_LAYER_MS] after the start. The window a layer's motion is compiled over, so the preview reads
 * its moves against the same two numbers the render does.
 */
export function overlayWireWindow(overlay: Pick<EditOverlay, 'startMs' | 'endMs'>, totalMs: number): { startMs: number; endMs: number } {
  const startMs = Math.max(0, Math.round(overlay.startMs));
  const endMs = Math.max(startMs + MIN_LAYER_MS, Math.round(overlayEndMs(overlay, totalMs)));
  return { startMs, endMs };
}

/**
 * The motion `toComposeSpec` sends for a layer, or null for one that does not move: its animation
 * compiled over [overlayWireWindow], and with `scene` its track too. The live preview reads the same
 * keys through `overlayMotionAt`, so a layer moves on screen exactly as it will in the file.
 */
export function overlayMotionFor(overlay: EditOverlay, totalMs: number, scene?: TrackScene): ComposeOverlayMotion | null {
  const window = overlayWireWindow(overlay, totalMs);
  if (scene) return compileLayerMotion(overlay, scene, window);
  if (!overlay.animation) return null;
  return compileOverlayMotion(window, overlay.animation, overlay.kind);
}

/**
 * The base track on the wire, with every transition LOWERED so no engine has to do its arithmetic.
 *
 * A transition overlaps two clips, and neither native sequence type can hold two items at once. So
 * the outgoing clip is sent stopping where the incoming one starts, and the part of it that plays
 * under the transition travels on the incoming clip as [ComposeTransition.from] - the same clip,
 * trimmed to its last moments. The base track stays the flat sequence every engine already builds,
 * the tails go on one extra sequence, and an engine that has never heard of transitions still
 * renders a video of the right length with a cut where each one was.
 *
 * The overlap is carried in whole milliseconds of the OUTGOING clip's source, the unit the wire
 * trims in, and [transitionSpan] measured it the same way - so the editor's timeline and the render
 * agree about where every clip starts.
 */
function baseClips(
  manifest: EditManifest,
  uriByKey: ReadonlyMap<string, string>,
  layout: LayoutMotions,
  subjects: SubjectTracksByKey = NO_SUBJECT_TRACKS,
  mattes: MattesByKey = NO_MATTES,
  looks: TrackLooksByClip = NO_TRACK_LOOKS,
): ComposeClip[] {
  const spans = transitionSpans(manifest.clips);
  // The outgoing side of a transition is spread from these, so it carries its clip's keys with it -
  // keys that already run on through the stretch it plays under the next clip. Its focus too, whose
  // keys are in the source's time and cover the whole of the segment's trim - a track look's as well.
  const wired = manifest.clips.map(edit => wireClip(edit, manifest.fit, uriByKey, layout, subjects, mattes, looks));
  // A segment sent with more source than it has ([sourceStretch]) gives a transition that much more
  // of it too, so the overlap runs the output time it runs in the editor.
  const stretches = manifest.clips.map(sourceStretch);
  return wired.map((clip, i) => {
    const giving = Math.round((spans[i + 1]?.sourceMs ?? 0) * stretches[i]);
    const lowered: ComposeClip = giving > 0 ? { ...clip, outMs: clip.outMs - giving } : clip;
    const span = spans[i];
    const kind = manifest.clips[i].transitionIn?.kind;
    const compiled = span.sourceMs > 0 && kind ? compileTransition(kind) : null;
    if (!compiled) return lowered;
    const outgoing = wired[i - 1];
    lowered.transitionIn = {
      ...structuredCloneOf(compiled),
      // The outgoing clip whole - its sound, its speed, its framing - and only its last moments.
      from: { ...outgoing, inMs: outgoing.outMs - Math.round(span.sourceMs * stretches[i - 1]) },
    };
    return lowered;
  });
}

/** A plain copy of the cached (and frozen) compiled transition, so nothing downstream shares it. */
function structuredCloneOf<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * One segment on the wire. Shared by the base track and by every extra video layer, because a clip
 * on the second layer is the same kind of thing as one on the first - the same trim, speed, sound
 * and framing - and a second copy of this mapping is exactly how the two layers would quietly start
 * disagreeing about which rectangle or which fit a clip is drawn with.
 */
function wireClip(
  edit: EditClip,
  manifestFit: EditFit,
  uriByKey: ReadonlyMap<string, string>,
  layout: LayoutMotions,
  subjects: SubjectTracksByKey,
  mattes: MattesByKey = NO_MATTES,
  looks: TrackLooksByClip = NO_TRACK_LOOKS,
): ComposeClip {
  const uri = uriByKey.get(edit.clipKey);
  if (!uri) throw new MissingClipError(edit.clipKey);
  const clip = edit.image ? pictureClip(edit, manifestFit, uri, layout) : videoClip(edit, manifestFit, uri, layout);
  // Last, and only for a segment it changes, for the reason a crop is left off when it has none: a
  // clip nobody focused is the clip this package has always sent, byte for byte. A segment has one
  // focus, and its own wins: its tracks' looks only where it has none that changes the picture -
  // even one whose subjects could not be had, which the preview shows as nothing, too.
  const track = edit.focus ? subjects.get(edit.clipKey) : undefined;
  const look = focusChangesPicture(edit.focus) ? undefined : looks.get(edit.id);
  const own = track ? compileFocus(edit, track) : null;
  const focus = own ?? (look ? structuredCloneOf(look) : null);
  if (focus) clip.focus = focus;
  // After the focus, as the contract orders them and every parser reads them.
  const matte = edit.cutout ? mattes.get(matteKey(edit.clipKey, cutoutTarget(edit.cutout))) : undefined;
  const cutout = matte ? compileCutout(edit, matte) : null;
  if (cutout) clip.cutout = cutout;
  return clip;
}

function videoClip(edit: EditClip, manifestFit: EditFit, uri: string, layout: LayoutMotions): ComposeClip {
  const stretch = sourceStretch(edit);
  const clip: ComposeClip = {
    // The segment id, not the clip key: split and duplicate put several segments over one source,
    // and a failure reported against a key could not say which of them it was.
    key: edit.id,
    uri,
    inMs: Math.max(0, Math.round(edit.inMs)),
    outMs: Math.max(Math.round(edit.inMs) + MIN_WIRE_SOURCE_MS, Math.round(edit.outMs)),
    speed: stretch > 1 ? Math.min(MAX_SPEED, edit.speed * stretch) : edit.speed,
    volume: edit.volume,
    muted: edit.muted,
    // A segment may carry its own fit for the rectangle it sits in; without one it is the post's,
    // which is every clip of every manifest written before framing existed.
    fit: edit.fit ?? manifestFit,
  };
  // Set only when they say something. A crop of the whole frame and an upright rectangle covering
  // the whole frame are both "what the renderer did before crops existed", and every engine tests
  // for the ABSENCE of these fields once, when it builds its plan, to keep taking that path with no
  // extra work per frame. Writing a full-frame rectangle here would be the same picture at a real
  // cost, and it would stop an untouched clip producing the spec it produces today.
  const crop = wireRect(edit.crop);
  if (crop) clip.crop = crop;
  placeOnWire(clip, edit, layout);
  return clip;
}

/**
 * A segment's placement on the wire: the rectangle it rests in, and the keys it moves by when an
 * arrangement opens or closes while it is on screen.
 *
 * A base clip that plays only while every arrangement is closed goes with NO rectangle at all, which
 * is the whole frame - the picture it is on screen as - and the path every engine takes for a clip
 * nobody framed. One that moves keeps its rectangle, as the arrangement it opens into, so an engine
 * that has never heard of `rectMotion` draws the split screen it always drew rather than nothing.
 */
function placeOnWire(clip: ComposeClip, edit: EditClip, layout: LayoutMotions): void {
  const placed = layout.get(edit.id);
  if (placed && !placed.motion) return;
  const rect = wirePlacement(edit.rect);
  if (rect) clip.rect = rect;
  // Assigned after the rectangle, and only for a clip that moves, for the reason a crop is: a still
  // clip is the clip this package has always sent, byte for byte.
  if (placed?.motion) clip.rectMotion = placed.motion;
}

/** The least source a video segment is sent with; shorter trims are lengthened to it on the wire. */
const MIN_WIRE_SOURCE_MS = 100;

/**
 * How many times over a video segment's source is lengthened to reach [MIN_WIRE_SOURCE_MS], and so
 * how much faster it is sent: 1 for a segment that already has that much, or none at all.
 *
 * The floor is the wire's and it stays. What must not change with it is how long the segment PLAYS.
 * A template's hard slow on the hit is a 240 ms step at 0.3x - 72 ms of footage - and lengthened to
 * 100 ms at the same speed it would play for 333 ms: every cut after it would land that much after
 * its beat in the export, while the editor, which reads the manifest, showed them on it. Sent at the
 * speed that plays 100 ms of source in the step's own 240 ms instead, the export runs the editor's
 * timeline to the millisecond, and a slow that was 0.3x plays at 0.42x - which nobody can tell apart
 * on a single beat. A segment already at [MAX_SPEED] cannot go faster and keeps the old lengthening.
 */
function sourceStretch(edit: EditClip): number {
  if (edit.image) return 1;
  const span = Math.round(edit.outMs) - Math.round(edit.inMs);
  return span > 0 && span < MIN_WIRE_SOURCE_MS ? MIN_WIRE_SOURCE_MS / span : 1;
}

/**
 * A picture segment on the wire: its length from 0, silent, at 1x (see [ComposeClip.image]).
 *
 * The trim is REBASED to start at 0 rather than sent as the manifest has it. A picture's segment
 * sits in the middle of the long source it is given (see [EditClip.image]), and that number means
 * something to the editor's trim handles and nothing to an engine - which would only have to be
 * told to ignore it. What an engine needs is the length, and a picture's source time IS its output
 * time, so the transition arithmetic in [baseClips] that subtracts source milliseconds off `outMs`
 * works on the rebased numbers unchanged.
 */
function pictureClip(edit: EditClip, manifestFit: EditFit, uri: string, layout: LayoutMotions): ComposeClip {
  const clip: ComposeClip = {
    key: edit.id,
    uri,
    inMs: 0,
    outMs: Math.max(100, Math.round(edit.outMs - edit.inMs)),
    speed: 1,
    volume: edit.volume,
    muted: true,
    fit: edit.fit ?? manifestFit,
    image: true,
  };
  const crop = wireRect(edit.crop);
  if (crop) clip.crop = crop;
  placeOnWire(clip, edit, layout);
  return clip;
}

/** A rectangle worth putting on the wire, or `undefined` for one that says nothing. */
/**
 * A layer on a flat surface as the wire carries it ([compileOverlayQuad]): its bitmap - a photo's cut to the
 * surface's shape - and its size, its quad, and the motion a build without quads draws instead. A page that
 * cannot cut the photo sends it whole, on the rectangle its own shape makes on the surface. Null for a layer
 * not on a surface.
 */
async function surfaceWire(
  overlay: EditOverlay,
  scene: TrackScene,
  window: { startMs: number; endMs: number },
  bitmap: RasterisedOverlay,
): Promise<(Pick<SurfaceQuad, 'quad' | 'motion' | 'wPx' | 'hPx'> & { png: string }) | null> {
  const compiled = compileOverlayQuad(overlay, scene, window, bitmap);
  if (!compiled) return null;
  const png = compiled.cut ? await cutBitmap(bitmap.png, compiled.cut) : bitmap.png;
  if (png) return { png, wPx: compiled.wPx, hPx: compiled.hPx, quad: compiled.quad, motion: compiled.motion };
  const whole = compileOverlayQuad(overlay, scene, window, bitmap, { cut: false });
  return whole ? { png: bitmap.png, wPx: whole.wPx, hPx: whole.hPx, quad: whole.quad, motion: whole.motion } : null;
}

/** The part `cut` (fractions of it) of the PNG `png`, as a PNG of its own; null where this page cannot draw one. */
async function cutBitmap(png: string, cut: { x: number; y: number; w: number; h: number }): Promise<string | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  try {
    const image = new Image();
    image.src = png;
    await image.decode();
    const sw = image.naturalWidth * cut.w;
    const sh = image.naturalHeight * cut.h;
    if (!(sw >= 1) || !(sh >= 1)) return null;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sw));
    canvas.height = Math.max(1, Math.round(sh));
    const g = canvas.getContext('2d');
    if (!g) return null;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(image, image.naturalWidth * cut.x, image.naturalHeight * cut.y, sw, sh, 0, 0, canvas.width, canvas.height);
    const out = canvas.toDataURL('image/png');
    return out.startsWith('data:image/png') ? out : null;
  } catch {
    return null;
  }
}

function wireRect(rect: EditRect | undefined): ComposeRect | undefined {
  if (!rect || isFullFrameRect(rect)) return undefined;
  // Copied field by field rather than passed through, so nothing a host happened to hang on its
  // own rectangle object rides across the bridge with it.
  return { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
}

/**
 * Where the picture is drawn, and the angle it is turned to, for a segment that says something
 * about either. A whole-frame rectangle standing upright says nothing and goes no further.
 */
function wirePlacement(rect: EditPlacement | undefined): ComposePlacement | undefined {
  const wire = wireRect(rect);
  if (!wire) return undefined;
  // The key is left off for an upright rectangle rather than sent as 0, for the reason the whole
  // rectangle is left off for a clip nobody framed: a missing key is what tells every engine it has
  // no rotation to fold into its transform, and it is checked once when the plan is built.
  return isUprightRect(rect) ? wire : { ...wire, rotationDeg: rectRotationDeg(rect) };
}
