import { Component, Element, Host, Method, Prop } from '@stencil/core';
import { computed, signal } from '@preact/signals-core';

import { deferredEffect } from '../../bridge/deferred-effect';
import type { EditorContext } from '../../bridge/editor-context';
import { SignalWatcher } from '../../bridge/signal-watcher';
import { OVERLAY_BASE, isOverlayVisibleAt, nextTrackHue } from '../../editor';
import { isBehind } from '../../editor/people-matte';
import { cropStageBox, cropWindowBox, orWhole, type FrameBox } from '../../state/clip-framing';
import { computedWith } from '../../state/computed-with';
import type { PreviewVideoLayer } from '../../state/editor-store';
import type { EditorPlayer } from '../../state/editor.types';
import { ClipMedia } from './clip-media';
import { LayerMotion } from './layer-motion';
import { MatteCanvas } from './matte-canvas';
import { PhotoReveals } from './photo-reveals';
import {
  NO_GUIDES,
  NO_TARGETS,
  OverlayGestures,
  chromeBounds,
  faceTargets,
  handleSpot,
  layerBox,
  layerTransform,
  type ChromeBounds,
  type DropTarget,
  type SelectionHandle,
  type SnapGuides,
} from './overlay-gestures';
import { PreviewCanvas } from './preview-canvas';
import { PreviewPictures } from './preview-pictures';
import { PreviewPlayer } from './preview-player';
import { SubjectOverlay } from './subject-overlay';
import { TrackOverlay } from './track-overlay';
import { zoomArea, zoomLevelLabel } from './zoom-area';

/** The longest the picture held over the preview waits for the picture under it; see [releasePicture]. */
const HELD_RELEASE_WAIT_MS = 1500;
/** How long the playhead has to rest on a frame, with a box being aimed, before the faces on it are looked for. */
const FACE_LOOK_AFTER_MS = 250;

/**
 * One layer as the render places it AT REST. Positions and sizes are percentages of the frame; the
 * centre, angle and opacity are also kept as the numbers they came from, for [LayerMotion] to move
 * the layer from.
 */
interface LayerView {
  id: string;
  effect: boolean;
  png: string;
  left: number;
  top: number;
  width: number;
  /** CSS `aspect-ratio`. */
  aspect: string;
  transform: string;
  opacity: number;
  cx: number;
  cy: number;
  rotationDeg: number;
  /** The text being typed, which [LayerMotion] leaves at rest so it can be read. */
  held: boolean;
  /** The layer the Track sheet is aiming for, faded so the footage under it can be seen. */
  aiming?: boolean;
  /**
   * A layer ON a flat surface: its box, a share of the frame's width and its own shape, which [LayerMotion]
   * puts on its quad - a photo's cut to the surface's shape, the middle of it shown (`object-fit: cover`).
   */
  quad?: { widthFrac: number; aspect: number; cut: boolean };
  /** Behind the people: drawn under the matte that puts them back over it ([MatteCanvas]), on its quad or flat. */
  behind?: boolean;
}

interface SelectionView {
  /**
   * What the box is around. A LAYER gets all three handles; a CLIP gets the corner that resizes and
   * turns it, and a top-left corner that puts it back over the whole frame instead of deleting it -
   * a segment is deleted from the timeline, never by a gesture whose whole point was to move it.
   */
  kind: 'overlay' | 'clip';
  isText: boolean;
  /** The layer is selected but its time window has left the playhead, so it is not on screen. */
  ghost: boolean;
  left: number;
  top: number;
  width: number;
  aspect: string;
  transform: string;
  /** Keeps the handle icons upright on a turned layer. */
  iconTransform: string;
  /** Per handle, the CSS translation that holds it on the preview; see [handleSpot]. */
  shiftDelete: string;
  shiftEdit: string;
  shiftTransform: string;
}

interface PlaceholderView {
  left: number;
  top: number;
  fontSize: string;
  transform: string;
}

/** A box on the frame as the render writes it: percentages, because the frame's size is the CSS's business. */
interface BoxView {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The zoom area box as the page draws it; see [VePreview.zoomWindow]. */
interface ZoomWindowView {
  box: BoxView;
  /** The playhead is outside the zoom's window: the box is still editable, and drawn dashed to say so. */
  ghost: boolean;
  level: string;
}

function sameBox(a: BoxView, b: BoxView): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

/**
 * One extra video TRACK: which layer of it is under the playhead, and where that layer's picture
 * lands on the frame.
 *
 * Per track and not per layer under the playhead, which is the difference between an element that
 * lives as long as the track does and one that is created and destroyed every time the playhead
 * crosses a gap in it. `layer` is null in those gaps: the element stays in the DOM, paused, keeping
 * its source and its last decoded frame, so coming back costs a seek rather than another load.
 *
 * No box any more. Where a layer is DRAWN is the canvas's business now and is worked out from the
 * same numbers the render uses; what is left here is the picture rectangle, which is chrome - the
 * crop window is drawn over it.
 */
interface ExtraLayerView {
  trackId: string;
  layer: PreviewVideoLayer | null;
}

/**
 * Whether two lists of layers would be DRAWN the same, entry for entry.
 *
 * The playhead writes thirty times a second and almost none of those writes move anything: without
 * this every one of them would rebuild every entry and hand the vdom a new style object per frame.
 */
function sameLayerViews(a: readonly ExtraLayerView[], b: readonly ExtraLayerView[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((one, i) => {
    const other = b[i];
    return one.trackId === other.trackId && one.layer?.clipId === other.layer?.clipId;
  });
}

/** Whether two layers would be DRAWN the same. `sourceMs` is left out on purpose: it moves with the
    playhead 30 times a second, and only the elements playing the layers care where it has got to. */
function sameFraming(a: PreviewVideoLayer | null, b: PreviewVideoLayer | null): boolean {
  return a?.clipId === b?.clipId && a?.crop === b?.crop && a?.rect === b?.rect && a?.fit === b?.fit && a?.opacity === b?.opacity;
}

/**
 * Whether two stacks of layers would be DRAWN the same: the same tracks, in the same order, each
 * showing the same segment of the same source with the same framing. `sourceMs` is left out for the
 * reason [sameFraming] gives, and it matters more here: the store rebuilds its list on every
 * playhead write, so without this every reader of the stack - the selection box among them - would
 * hand the component a new value, and a full re-render, thirty times a second. `clipKey` and `z` are
 * in although nothing reads them today, because a replaced source keeps its segment id and a stack
 * that says it has not changed when its source has is a trap for whoever reads it next.
 */
function sameLayerStack(a: readonly PreviewVideoLayer[], b: readonly PreviewVideoLayer[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((one, i) => {
    const other = b[i];
    return one.trackId === other.trackId && one.clipKey === other.clipKey && one.z === other.z && sameFraming(one, other);
  });
}

/** The base track's layer: the one the preview has drawn all along. */
function baseLayerOf(layers: readonly PreviewVideoLayer[]): PreviewVideoLayer | null {
  return layers.find(layer => layer.trackId === null) ?? null;
}

/**
 * The video at the top of the editor: the edit played back live, every layer drawn over it as the
 * bitmap the render will place, and the layers moved, scaled and turned by hand right on the frame.
 *
 * The picture is ONE CANVAS, composited by `Painter` - the browser renderer's own compositor - from
 * one hidden `<video>` element per video track, and two for the base track, which take turns so
 * that a cut is never a load and a transition has both of its clips. It is not a second
 * implementation of the render contract that agrees with the first by inspection: it is the first,
 * handed the same layers, so where a clip sits here, at the size, angle and colour it shows, is
 * where the finished video has it. See [PreviewCanvas]. Each overlay layer is still the PNG
 * `OverlayBitmaps` rasterised for it, drawn over the canvas as an `<img>`, because that is what the
 * render places too.
 *
 * ONE ELEMENT PER TRACK, with no cap on how many. It was two - the base and the front-most layer -
 * because a phone decodes two video streams comfortably and the feed behind this editor may already
 * hold one. What that cost was worse than the decoders it saved: a post with three layers showed
 * the first and the third, and somebody who split a clip and pushed half of it onto a layer of its
 * own watched it vanish from the preview while the timeline went on showing it and the export went
 * on including it. An editor that draws most of the post is not a preview of anything.
 *
 * So every layer is drawn, and the cost is a hardware decoder each. A customer who stacks more of
 * them than their phone can decode will see that happen; that is a post they built, and the honest
 * thing is to show it to them rather than to leave one out and say nothing.
 *
 * It is also the editor's player: the store forwards every play, pause and seek here. `seek`, `play`
 * and `pause` are therefore plain methods and not `@Method()`s, because a `@Method()` has to return
 * a promise and the store's [EditorPlayer] is synchronous - the store is this component's public
 * API, and the element carries nothing but `ctx`.
 *
 * Scoped rather than shadow, which is the one exception in the package. `chromeBounds` measures the
 * host's own box through `stage.parentElement` to work out how far into the letterbox band a
 * selection handle may hang, and inside a shadow root that parent is null: the fallback clamps every
 * handle to the frame, with no error and nothing failing, and the two regressions `HANDLE_EDGE_PX`
 * exists to prevent are back. Scoped also keeps every `<video>` element in the light DOM, which is
 * where WKWebView decodes them today.
 */
@Component({
  tag: 've-preview',
  styleUrl: 've-preview.css',
  shadow: false,
  scoped: true,
})
export class VePreview implements EditorPlayer {
  @Element() el!: HTMLElement;

  @Prop() ctx!: EditorContext;

  private readonly watcher = new SignalWatcher(this);

  /* -- the elements ------------------------------------------------------------------------ */

  /*
   * Ref callbacks rather than queries, and one stable arrow each: a new function is a changed value
   * to the vdom, which would take the ref off and put it back on every repaint. Stencil calls a ref
   * with the element when it is created and with null when it is removed, so the two optional ones
   * say for themselves whether the second track is on screen.
   */
  private stageEl?: HTMLDivElement;
  private canvasEl?: HTMLCanvasElement;
  private videoEl?: HTMLVideoElement;
  /** The base track's second element; see [PreviewPlayer] for why the base plays on two. */
  private partnerEl?: HTMLVideoElement;
  /** One `<video>` per extra video track, by track id. */
  private readonly extraEls = new Map<string, HTMLVideoElement>();
  /** What each track's element was last attached to the player as, so a repaint does not re-attach. */
  private readonly attachedExtras = new Map<string, HTMLVideoElement>();
  /**
   * The slot each element plays in, which is what the player and the canvas are handed rather than
   * the element: it is the element for a video and a picture for a picture. See [ClipMedia].
   */
  private baseMedia: ClipMedia | null = null;
  private partnerMedia: ClipMedia | null = null;
  private readonly extraMedia = new Map<string, ClipMedia>();
  /**
   * The decoded pictures every element here shares, so a photo on screen in two places - the base
   * track and a layer opening on it - is decoded and uploaded once. See [PreviewPictures].
   */
  private pictures: PreviewPictures | null = null;
  private readonly extraRefs = new Map<string, (el?: HTMLElement) => void>();
  private musicEl?: HTMLAudioElement;
  private voiceEl?: HTMLAudioElement;

  private readonly keepStage = (el?: HTMLElement) => {
    this.stageEl = el as HTMLDivElement | undefined;
  };
  private readonly keepCanvas = (el?: HTMLElement) => {
    this.canvasEl = el as HTMLCanvasElement | undefined;
  };
  /**
   * The picture as it was, laid over the picture while the post plays out of sight
   * ([EditorStore.heldAtMs]) - the export screen's ring draws the moving one, and through the screen
   * the editor has to stand still. Shown and hidden here rather than by a render, because a render
   * comes a frame later and the picture under it may have moved on by then.
   */
  private heldEl?: HTMLCanvasElement;
  private readonly keepHeld = (el?: HTMLElement) => {
    // Hidden from the start, and only a hold shows it: see [holdPicture].
    if (el && el !== this.heldEl) el.hidden = true;
    this.heldEl = el as HTMLCanvasElement | undefined;
  };
  /** Bumped by every hold, so a release still waiting for the picture is called off by the next one. */
  private holds = 0;
  /** The Focus sheet's outlines of the subjects; see [SubjectOverlay]. */
  private subjectsEl?: HTMLCanvasElement;
  private subjects: SubjectOverlay | null = null;
  private readonly keepSubjects = (el?: HTMLElement) => {
    this.subjectsEl = el as HTMLCanvasElement | undefined;
  };
  /** The people put back over the layers behind them; see [MatteCanvas]. */
  private matteEl?: HTMLCanvasElement;
  private matte: MatteCanvas | null = null;
  private readonly keepMatte = (el?: HTMLElement) => {
    this.matteEl = el as HTMLCanvasElement | undefined;
  };
  /** The Track sheet's box, run and path; see [TrackOverlay]. */
  private trackEl?: HTMLCanvasElement;
  private trackOverlay: TrackOverlay | null = null;
  private readonly keepTrack = (el?: HTMLElement) => {
    this.trackEl = el as HTMLCanvasElement | undefined;
  };
  private readonly keepVideo = (el?: HTMLElement) => {
    this.videoEl = el as HTMLVideoElement | undefined;
  };
  private readonly keepPartner = (el?: HTMLElement) => {
    this.partnerEl = el as HTMLVideoElement | undefined;
  };
  /**
   * The ref for one track's element, made once per track id and never again.
   *
   * Cached because a fresh arrow every render is a CHANGED ref to the vdom, which tears the old one
   * down and puts the new one up on every repaint - and every one of those teardowns would take the
   * track's element away from the player and hand it back, which is a load and a black flash per
   * frame of playback.
   */
  private refsFor(trackId: string): (el?: HTMLElement) => void {
    const known = this.extraRefs.get(trackId);
    if (known) return known;
    const made = (el?: HTMLElement) => this.keepExtra(trackId, el);
    this.extraRefs.set(trackId, made);
    return made;
  }

  private keepExtra(trackId: string, el?: HTMLElement): void {
    const video = el as HTMLVideoElement | undefined;
    if (video) this.extraEls.set(trackId, video);
    else this.extraEls.delete(trackId);
  }
  private readonly keepMusic = (el?: HTMLElement) => {
    this.musicEl = el as HTMLAudioElement | undefined;
  };
  private readonly keepVoice = (el?: HTMLElement) => {
    this.voiceEl = el as HTMLAudioElement | undefined;
  };

  /* -- gesture feedback, written by OverlayGestures ---------------------------------------- */

  /** A LAYER is being dragged: the bin is on screen and the layer may be dropped into it. */
  readonly dragging = signal(false);
  /**
   * ANYTHING is being dragged, a clip included. Only the selection chrome reads this: a box and
   * three handles riding along under the finger are in the way of the thing being moved, whether
   * that thing is a sticker or the video itself. It is a second signal and not [dragging] because
   * a clip must not put the bin on screen - there is nothing to drop a segment into.
   */
  readonly moving = signal(false);
  readonly trashHot = signal(false);
  readonly guides = signal<SnapGuides>(NO_GUIDES);
  /**
   * What the layer being dragged can be dropped on to pin it to a track, and the one under the finger:
   * what the Track canvas lights up, and what letting go pins the layer to. See [dropTargets].
   */
  readonly trackTargets = signal<readonly DropTarget[]>(NO_TARGETS);
  readonly trackHot = signal<string | null>(null);
  /**
   * Everything the layer being dragged can be dropped on: the tracks' things, and the faces nothing follows
   * yet, which land a beat into the drag as the store finds them. In the colour a face's track will take.
   */
  private readonly dropOn = computed<readonly DropTarget[]>(() => {
    const tracks = this.trackTargets.value;
    if (!this.dragging.value) return tracks;
    const store = this.ctx.store;
    const faces = store.trackFaces.value;
    return faces.length === 0 ? tracks : [...tracks, ...faceTargets(faces, nextTrackHue(store.tracks.value))];
  });
  /** What a scrub waits out before the faces are looked for on the frame it stopped at. */
  private faceTimer?: ReturnType<typeof setTimeout>;

  private player: PreviewPlayer | null = null;
  /** The compositor: everything the customer sees of their own footage; see [PreviewCanvas]. */
  private canvas: PreviewCanvas | null = null;
  /**
   * What makes the layers MOVE: a text popping in, a sticker pulsing. Each moving layer's `<img>` is
   * written directly, frame by frame, over the resting place the vdom gives it; see [LayerMotion].
   * Read off the player's clock, so a layer moves in step with the picture under it - or held, while
   * the post plays out of sight ([EditorStore.heldAtMs]), where the editor stands still.
   */
  private readonly motion = new LayerMotion(
    () => this.ctx.store.heldAtMs.peek() ?? this.player?.instantMs() ?? this.ctx.store.playheadMs.value,
    () => this.stageSize.value,
  );

  /** A photo layer's cutout arriving: the photo as it was, fading off the cut-out one ([PhotoReveals]). */
  private readonly reveals = new PhotoReveals(() => this.ctx.store.cutoutReveals.peek());
  private gestures: OverlayGestures | null = null;
  private stageResize: ResizeObserver | null = null;
  private readonly disposers: Array<() => void> = [];

  /* -- derived ----------------------------------------------------------------------------- */

  /**
   * By reference. Every edit replaces the manifest, but a layer drag keeps `clips` and a trim keeps
   * `overlays` - so the player does not re-seek on every frame of a drag, nor the layers rebuild on
   * every frame of a trim.
   */
  private readonly overlays = computed(() => this.ctx.store.manifest.value.overlays);
  private readonly segments = computed(() => this.ctx.store.manifest.value.clips);
  /** The same, for the extra video layer: its clips are edited by the same tools as the base's. */
  private readonly videoTracks = computed(() => this.ctx.store.manifest.value.videoTracks);

  /**
   * The ids of the layers on screen, as one string. The playhead moves 30 times a second while
   * playing; a string that comes out the same compares equal, so the layers below are only rebuilt
   * when a layer actually appears or disappears.
   */
  private readonly visibleKey = computed(() => {
    const at = this.ctx.store.heldAtMs.value ?? this.ctx.store.playheadMs.value;
    const total = this.ctx.store.totalMs.value;
    let key = '';
    for (const overlay of this.overlays.value) {
      if (isOverlayVisibleAt(overlay, at, total)) key += `${overlay.id}\n`;
    }
    return key;
  });
  private readonly visibleIds = computed(() => new Set(this.visibleKey.value.split('\n')));

  /** The sound the player has to follow, compared piece by piece so a layer drag does not count. */
  private readonly soundInputs = computedWith(
    () => {
      const m = this.ctx.store.manifest.value;
      return {
        originalMuted: m.originalMuted,
        music: m.music,
        voiceovers: m.voiceovers,
        recording: this.ctx.store.recordingFromMs.value !== null,
        // The post playing out of sight, heard by nobody.
        silent: this.ctx.store.heldAtMs.value !== null,
      };
    },
    (a, b) => a.originalMuted === b.originalMuted && a.music === b.music && a.voiceovers === b.voiceovers && a.recording === b.recording && a.silent === b.silent,
  );

  /**
   * Every layer to draw, bottom to top. A layer whose bitmap has not been drawn yet is left out
   * rather than shown as an empty box. The text being typed stays on screen even outside its time
   * window, so the customer can see what they type; while it is still empty the placeholder stands in.
   */
  private readonly layers = computed<LayerView[]>(() => {
    const store = this.ctx.store;
    const visible = this.visibleIds.value;
    const bitmaps = store.bitmaps.value;
    const editingId = store.textEdit.value?.id ?? null;
    // Compare held in the Cutout sheet: every cut-out photo as it was, background and all.
    const comparing = store.cutoutCompare.value;
    // The layer the Track sheet is boxing the footage under; see [trackBoxing].
    const trackLayer = store.trackLayer.value;
    const aimingId = trackLayer && this.trackBoxing.value ? trackLayer.id : null;
    const views: LayerView[] = [];
    // Layers on a flat surface go under every other layer, as every engine draws them.
    const quads = store.overlayQuads.value;
    const under: LayerView[] = [];
    // And under those, the layers behind the people, with the people put back over them - where the export does it.
    const putBehind = store.canPutBehind.value;
    const behind: LayerView[] = [];
    for (const overlay of this.overlays.value) {
      const editing = overlay.id === editingId;
      if (!visible.has(overlay.id) && !editing) continue;
      if (editing && overlay.kind === 'text' && !overlay.text.trim()) continue;
      const drawn = bitmaps.get(overlay.id);
      if (!drawn) continue;
      const bitmap = comparing && drawn.whole ? { ...drawn, ...drawn.whole } : drawn;

      if (overlay.kind === 'effect') {
        views.push({
          id: overlay.id,
          effect: true,
          png: bitmap.png,
          left: 0,
          top: 0,
          width: 100,
          aspect: 'auto',
          transform: 'none',
          opacity: overlay.opacity,
          cx: 0.5,
          cy: 0.5,
          rotationDeg: 0,
          held: editing,
        });
        continue;
      }
      const back = putBehind && isBehind(overlay);
      const surface = quads.get(overlay.id);
      const width = store.outputWidth.value;
      if (surface && width > 0) {
        // Unseen in the frame's corner at rest: [LayerMotion] puts it on its quad as it is drawn.
        (back ? behind : under).push({
          id: overlay.id,
          effect: false,
          png: bitmap.png,
          left: 0,
          top: 0,
          width: (surface.wPx / width) * 100,
          aspect: `${surface.wPx} / ${surface.hPx}`,
          transform: 'none',
          opacity: overlay.opacity,
          cx: overlay.cx,
          cy: overlay.cy,
          rotationDeg: overlay.rotationDeg,
          held: editing,
          aiming: overlay.id === aimingId,
          quad: { widthFrac: surface.wPx / width, aspect: surface.wPx / surface.hPx, cut: surface.cut !== null },
          ...(back ? { behind: true } : {}),
        });
        continue;
      }
      // A layer at rest is where it was put, and its motion - its track among it - moves it from there.
      // The text being typed is held at rest, so a tracked one rests where it has followed its thing to.
      const rest = editing && overlay.follow ? store.shownOverlay(overlay) : overlay;
      const box = layerBox(rest, bitmap, store.outputWidth.value);
      if (!box) continue;
      (back ? behind : views).push({
        id: overlay.id,
        effect: false,
        png: bitmap.png,
        left: rest.cx * 100,
        top: rest.cy * 100,
        width: box.widthFrac * 100,
        aspect: `${bitmap.wPx} / ${bitmap.hPx}`,
        transform: layerTransform(rest.rotationDeg),
        opacity: overlay.opacity,
        cx: rest.cx,
        cy: rest.cy,
        rotationDeg: rest.rotationDeg,
        held: editing,
        aiming: overlay.id === aimingId,
        ...(back ? { behind: true } : {}),
      });
    }
    return behind.length > 0 || under.length > 0 ? [...behind, ...under, ...views] : views;
  });

  /**
   * When each layer behind the people is, as one string, with whether the preview draws them there: what the matte
   * follows besides the picture, so a drag of any other layer asks it for nothing.
   */
  private readonly behindKey = computed(() => {
    const store = this.ctx.store;
    if (!store.behindShown.value) return '';
    let key = '';
    for (const overlay of this.overlays.value) if (isBehind(overlay)) key += `${overlay.id}:${overlay.startMs}:${overlay.endMs}\n`;
    return key;
  });

  /** TikTok's "Enter text" box, while a new (or emptied) text is being typed. */
  private readonly placeholder = computed<PlaceholderView | null>(() => {
    const edit = this.ctx.store.textEdit.value;
    if (!edit) return null;
    const overlay = this.overlays.value.find(o => o.id === edit.id);
    if (overlay?.kind !== 'text' || overlay.text.trim()) return null;
    return {
      left: overlay.cx * 100,
      top: overlay.cy * 100,
      // The frame is an inline-size container, so this is the font size the rasteriser will use.
      fontSize: `calc(${OVERLAY_BASE.textFont * overlay.scale} * 100cqw)`,
      transform: layerTransform(overlay.rotationDeg),
    };
  });

  /**
   * The white box and handles around the selected layer, when it is not being typed. It goes while
   * the layer is dragged, as TikTok's does: the handles would ride along over the bin the customer
   * is aiming for, and none of them can be used mid-drag anyway.
   *
   * A layer whose time window no longer contains the playhead is not drawn at all, and without the
   * box only the timeline would show it is selected. So the box stays, ghosted and without handles:
   * it says where the layer is while the customer trims its window, and the missing handles say the
   * layer is not there to act on.
   */
  private readonly selectionBox = computed<SelectionView | null>(() => {
    const store = this.ctx.store;
    if (store.textEdit.value || this.moving.value) return null;
    // The Track sheet owns the frame, and its box is the one thing there to take hold of.
    if (store.panel.value === 'track') return null;
    const selected = store.selectedOverlay.value;
    if (!selected) return this.clipSelection();
    if (selected.kind === 'effect') return null;
    // A tracked layer's box would trail the layer a frame behind while it plays, round a layer nothing
    // can be done to until it stops.
    if (selected.follow && store.playing.value) return null;
    // Round the layer where it is drawn now, which for a tracked one is where its thing has led it.
    const overlay = store.shownOverlay(selected);
    const bitmap = store.bitmaps.value.get(overlay.id);
    const whole = bitmap ? layerBox(overlay, bitmap, store.outputWidth.value) : null;
    if (!bitmap || !whole) return null;
    // A photo on a surface is cut to the surface's shape, and so is the box round it.
    const cut = store.overlayQuads.value.get(overlay.id)?.cut ?? null;
    const box = cut ? { widthFrac: whole.widthFrac * cut.w, aspect: (whole.aspect * cut.w) / cut.h } : whole;
    const stage = this.stageSize.value;
    const shift = (handle: SelectionHandle): string => {
      if (!stage) return 'translate(0, 0)';
      const spot = handleSpot(handle, overlay, box, stage.width, stage.height, stage.bounds);
      return `translate(${spot.shiftX.toFixed(1)}px, ${spot.shiftY.toFixed(1)}px)`;
    };
    return {
      kind: 'overlay',
      isText: overlay.kind === 'text',
      ghost: !this.visibleIds.value.has(overlay.id),
      left: overlay.cx * 100,
      top: overlay.cy * 100,
      width: box.widthFrac * 100,
      aspect: cut ? `${box.aspect}` : `${bitmap.wPx} / ${bitmap.hPx}`,
      transform: layerTransform(overlay.rotationDeg),
      iconTransform: `rotate(${-overlay.rotationDeg}deg)`,
      shiftDelete: shift('delete'),
      shiftEdit: shift('edit'),
      shiftTransform: shift('transform'),
    };
  });

  /**
   * The same box and handles around the SELECTED CLIP's rectangle, so a video is managed on the
   * frame the way a sticker is: a border that says where it is and what it is standing at, a corner
   * to resize and turn it by, and a corner to put it back.
   *
   * The rectangle rather than the picture inside it. A clip drawn `contain` shows black down its
   * sides, and a box drawn around the PICTURE would move as the customer changed the fit while the
   * thing their fingers are actually moving stayed where it was. It is also the box the gestures
   * hit test against, which is what makes a handle land where the video can be taken hold of.
   *
   * Ghosted when the selected clip is not the one under the playhead, exactly as a layer outside its
   * own time window is: the box says which video is selected and the missing handles say it is not
   * there to act on, rather than offering a corner that would resize a video nobody can see.
   */
  private clipSelection(): SelectionView | null {
    const store = this.ctx.store;
    const clip = store.selectedClip.value;
    if (!clip) return null;
    const rect = orWhole(clip.rect);
    const turn = rect.rotationDeg ?? 0;
    // ANY layer under the playhead, not the base and the front-most one. Every layer is composited,
    // so a segment on a middle track is on screen; asking only the front one would ghost the box
    // around a video the customer can plainly see, and take its handles away with it.
    const onScreen = this.shownBase.value?.clipId === clip.id || this.shownExtras.value.some(layer => layer.clipId === clip.id);
    const stage = this.stageSize.value;
    // The box in the frame's own pixels, which is what a handle's offset is measured in.
    const box = { widthFrac: rect.w, aspect: (rect.w / rect.h) * store.frameAspect.value };
    const centre = { cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2, rotationDeg: turn };
    const shift = (handle: SelectionHandle): string => {
      if (!stage) return 'translate(0, 0)';
      const spot = handleSpot(handle, centre, box, stage.width, stage.height, stage.bounds);
      return `translate(${spot.shiftX.toFixed(1)}px, ${spot.shiftY.toFixed(1)}px)`;
    };
    return {
      kind: 'clip',
      isText: false,
      ghost: !onScreen,
      left: centre.cx * 100,
      top: centre.cy * 100,
      width: rect.w * 100,
      // A ratio of two numbers rather than a pair of pixel sizes: the frame is not square, so a
      // rectangle that is half the frame wide and half of it tall is not a square on screen.
      aspect: `${rect.w * store.frameAspect.value} / ${rect.h}`,
      transform: layerTransform(turn),
      iconTransform: `rotate(${-turn}deg)`,
      shiftDelete: shift('delete'),
      shiftEdit: shift('edit'),
      shiftTransform: shift('transform'),
    };
  }

  /**
   * The stage's size in CSS pixels, which is the frame's, and the area its selection chrome may use.
   * Only the handles need them - they are held inside that area - and they change rarely (a sheet
   * opening, the fullscreen toggle, the keyboard), so a ResizeObserver is cheaper than measuring on
   * every redraw. Null until the first measurement, when the handles simply sit where the stylesheet
   * puts them.
   */
  private readonly stageSize = signal<{ width: number; height: number; bounds: ChromeBounds } | null>(null);

  private readonly recording = computed(() => this.ctx.store.recordingFromMs.value !== null);

  /**
   * The Track sheet has a box on the footage: a new track aimed, a track being fixed, or a run going - not
   * while it asks which track to follow, when there is none. One answer, so a run's progress, a new object
   * every percent, does not rebuild the layers every percent.
   */
  private readonly trackBoxing = computed(() => {
    const store = this.ctx.store;
    return store.panel.value === 'track' && !store.trackChoosing.value && (!store.trackShown.value || store.trackAimMoved.value || !!store.trackRun.value);
  });

  /** The Track sheet is aiming a new track's box: open, showing no track, not asking which to follow, no run going. */
  private readonly aimingNewTrack = computed(() => {
    const store = this.ctx.store;
    return store.panel.value === 'track' && !store.trackShown.value && !store.trackChoosing.value && !store.trackRun.value;
  });

  /**
   * Each element's source width / height, once its metadata is in. Two of them, because the two
   * layers are two different files and each one's picture is placed against the shape of its own.
   * Zero until the first clip on that element has any, which every reader below treats as "not known
   * yet" and draws exactly as it drew before crops existed.
   */
  private readonly baseAspect = signal(0);
  /** Each extra layer's source shape, by track id. Absent is "its metadata has not landed yet". */
  private readonly extraAspects = signal<ReadonlyMap<string, number>>(new Map());

  /**
   * Read off whichever base element is showing the clip under the playhead, which is the player's to
   * say: the two trade places at every cut, and the one listened to may be the spare loading the
   * next clip, whose shape is not the one on screen yet. The player calls this at every swap too.
   */
  private readonly readBaseAspect = (): void => {
    const video = this.player?.baseVideo ?? this.baseMedia ?? this.videoEl;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      this.baseAspect.value = video.videoWidth / video.videoHeight;
    }
  };

  /**
   * One listener for every layer's element, rather than one bound per track.
   *
   * The element that fired is looked up in the map instead of being closed over, which is what
   * keeps the listener a single stable function: one that was made per track would have to be
   * remembered per track as well, purely to be taken off again.
   */
  private readonly readExtraAspect = (event: Event): void => {
    const media = event.target;
    for (const [trackId, slot] of this.extraMedia) {
      if (slot === media) {
        this.readAspectOf(trackId, slot);
        return;
      }
    }
  };

  /**
   * One layer's shape taken off its element NOW, rather than waiting to be told.
   *
   * `loadedmetadata` fires once per load and never again for anybody who arrives late, and an extra
   * layer's element is written by a RENDER - so by the time `attachExtras` runs in
   * `componentDidRender` and puts the listener on, the element it is listening to has usually
   * loaded already and had its one event. Nothing fires after that, the track never gets an entry
   * in [extraAspects], and `extraAspectOf` goes on answering 0 for the life of the layer.
   *
   * Zero is not a harmless "not yet" - it is what the crop tool is gated on. [cropWindow] returns
   * null for it, so no window is drawn over the picture; the crop sheet's `ready` is false, so
   * every ratio chip is disabled; and `presetFor` answers null. The tool opens on a layer and does
   * nothing whatsoever, which is exactly what it did.
   *
   * Harmless while the metadata genuinely has not landed: an element with no picture yet reports 0
   * and is left to the event.
   */
  private readAspectOf(trackId: string, video: ClipMedia): void {
    if (!(video.videoWidth > 0) || !(video.videoHeight > 0)) return;
    this.setExtraAspect(trackId, video.videoWidth / video.videoHeight);
  }

  private setExtraAspect(trackId: string, aspect: number): void {
    if (this.extraAspects.value.get(trackId) === aspect) return;
    const next = new Map(this.extraAspects.value);
    if (aspect > 0) next.set(trackId, aspect);
    else next.delete(trackId);
    this.extraAspects.value = next;
  }

  /** The shape of one layer's source, or 0 while its metadata is still on its way. */
  private extraAspectOf(trackId: string | null): number {
    return (trackId && this.extraAspects.value.get(trackId)) || 0;
  }

  /**
   * What each `<video>` element is showing: the base track's layer under the playhead, and the one
   * over it when the second track has anything there. Compared on the things the picture's geometry
   * depends on, so the playhead moving 30 times a second does not rebuild a box that has not changed
   * - and a crop gesture, which changes one of them on every frame, does.
   */
  private readonly shownBase = computedWith<PreviewVideoLayer | null>(() => baseLayerOf(this.ctx.store.previewLayers.value), sameFraming);
  /**
   * Every layer above the base one under the playhead, bottom to top - and there is no cap on how
   * many that is. Each gets an element of its own, which costs a decoder each; a post that stacks
   * more layers than the device can decode is a post the customer built, and showing them all of it
   * is the only honest thing to do with it.
   *
   * Compared by [sameLayerStack], so it holds its value while only `sourceMs` has moved: none of its
   * readers look at where a layer has got to in its file, and the player's elements, which do, read
   * the store's own list.
   */
  private readonly shownExtras = computedWith<readonly PreviewVideoLayer[]>(() => this.ctx.store.previewLayers.value.filter(layer => layer.trackId !== null), sameLayerStack);

  /**
   * Every extra track, bottom to top: which of its layers is under the playhead and where that
   * layer's picture lands - which is what the crop window is drawn over.
   *
   * One computed over the whole list rather than a pair per track, because the list is what changes:
   * a layer added or removed changes its length, and a playhead crossing a clip boundary changes one
   * entry. [sameLayerViews] is what keeps the playhead's thirty writes a second from rebuilding
   * boxes that have not moved.
   */
  private readonly extraViews = computedWith<readonly ExtraLayerView[]>(() => {
    const shown = new Map(this.shownExtras.value.map(layer => [layer.trackId as string, layer] as const));
    return this.ctx.store.videoTrackRows.value.map(track => {
      const layer = shown.get(track.id) ?? null;
      return { trackId: track.id, layer };
    });
  }, sameLayerViews);

  /**
   * The crop window drawn over the picture while the crop sheet is open: the rectangle the kept part
   * of the source lands in. Null when the sheet is shut, and null while the playhead is over some
   * OTHER segment than the one being cropped - a window drawn over a clip it does not belong to
   * would be a lie about what is being changed.
   */
  private readonly cropWindow = computedWith<BoxView | null>(
    () => {
      const store = this.ctx.store;
      if (store.panel.value !== 'crop') return null;
      const target = store.cropClip.value;
      if (!target) return null;
      // The shape of the source being cropped, from whichever element is showing that segment.
      const onExtra = this.shownExtras.value.find(layer => layer.clipId === target.id)?.trackId ?? null;
      const aspect = onExtra ? this.extraAspectOf(onExtra) : this.baseAspect.value;
      if (!(aspect > 0)) return null;
      // Over the STAGE, which is where the whole source is drawn while the sheet is open, and not
      // over the finished picture: the window has to sit still under a finger that is dragging its
      // edge, and the finished picture re-fits itself every time the crop's shape changes.
      const stage = cropStageBox(aspect, orWhole(target.rect), store.frameAspect.value);
      return percent(cropWindowBox(stage, target.crop));
    },
    (a, b) => (a === null || b === null ? a === b : sameBox(a, b)),
  );

  /**
   * The zoom AREA drawn over the frame while the zoom sheet is open on a zoom and the camera is off:
   * the part of the unzoomed frame the zoom will fill the screen with, `1/scale` of the frame each
   * way, centred on the zoom's (cx, cy). See [zoomArea].
   *
   * Only while the camera is NOT live - the store's rule, which is paused with the sheet open - so
   * the box is always drawn over the whole frame it is chosen from. While playing the canvas shows
   * the zoom itself and a box over a zoomed picture would be a box around the wrong pixels. Ghosted
   * while the playhead is outside the zoom's window: the area does not depend on time, so it can be
   * edited from anywhere, but the frame under it is not one the zoom will be magnifying.
   */
  private readonly zoomWindow = computedWith<ZoomWindowView | null>(
    () => {
      const store = this.ctx.store;
      if (store.panel.value !== 'zoom' || store.cameraLive.value) return null;
      const zoom = store.selectedZoom.value;
      if (!zoom) return null;
      const at = store.playheadMs.value;
      return {
        box: percent(zoomArea(zoom)),
        ghost: at < zoom.startMs || at >= zoom.endMs,
        level: zoomLevelLabel(zoom.scale),
      };
    },
    (a, b) => (a === null || b === null ? a === b : sameBox(a.box, b.box) && a.ghost === b.ghost && a.level === b.level),
  );

  /* ========================================================================================= */
  /* Lifecycle                                                                                 */
  /* ========================================================================================= */

  /**
   * Everything is wired from here rather than from `componentDidLoad`, because what it waits for is
   * the six elements the player needs and a ref callback that never fires says nothing at all - it
   * simply leaves the field undefined. Running on every render and returning early once the player
   * exists is what that costs, and it is also what hands the second track's element over as it
   * comes and goes: a ref plus this call replace the effect Angular needed for it. It is the moment
   * an element's new box is on it as well, which is the one thing a paused one has to be told about;
   * see [repaintMoved].
   */
  componentDidRender() {
    this.setUp();
    this.attachExtras();
    // A render writes every layer back at rest; the moving ones go straight back where they are.
    this.motion.update(this.layers.value, this.ctx.store.overlayMotions.value, this.ctx.store.overlayQuads.value);
    // A render is also where a photo's new bitmap first shows, which is what starts its reveal.
    this.reveals.update(this.layers.value);
    // The canvas is composited from the store and not from the DOM, so a render cannot move a
    // picture without something in the store having moved it - but a render is also the first
    // moment a newly written element exists, and the cheapest place to ask for the frame that puts
    // it on screen. Asking twice before an animation frame still draws once.
    this.canvas?.request();
  }

  disconnectedCallback() {
    this.watcher.stop();
    clearTimeout(this.faceTimer);
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
    for (const media of [this.baseMedia, this.partnerMedia]) {
      media?.removeEventListener('loadedmetadata', this.readBaseAspect);
      media?.removeEventListener('resize', this.readBaseAspect);
    }
    this.detachExtras();
    this.canvas?.destroy();
    this.canvas = null;
    this.matte?.destroy();
    this.matte = null;
    this.subjects?.destroy();
    this.subjects = null;
    this.trackOverlay?.destroy();
    this.trackOverlay = null;
    this.motion.destroy();
    this.reveals.destroy();
    this.gestures?.destroy();
    this.gestures = null;
    this.stageResize?.disconnect();
    this.stageResize = null;
    this.ctx.store.attachPlayer(null);
    // Pauses, and strips and reloads every media element, so the decoder is handed back at once
    // rather than whenever the element is collected.
    this.player?.destroy();
    this.player = null;
    // After the player, which strips them through these: a picture still held lets its bitmap go.
    this.baseMedia?.dispose();
    this.partnerMedia?.dispose();
    this.baseMedia = null;
    this.partnerMedia = null;
    // Last: every slot above has given its picture back, and what is kept goes with the preview.
    this.pictures?.destroy();
    this.pictures = null;
  }

  /** The player, the gestures, the stage measurement and the four effects, once. */
  private setUp(): void {
    if (this.player) return;
    const stage = this.stageEl;
    const canvas = this.canvasEl;
    const video = this.videoEl;
    const partner = this.partnerEl;
    const music = this.musicEl;
    const voice = this.voiceEl;
    if (!stage || !canvas || !video || !partner || !music || !voice) return;

    const pictures = new PreviewPictures();
    this.pictures = pictures;
    const baseMedia = new ClipMedia(video, pictures);
    const partnerMedia = new ClipMedia(partner, pictures);
    this.baseMedia = baseMedia;
    this.partnerMedia = partnerMedia;

    // `resize` covers the next clip being a different shape; both fire once per load, not per frame.
    for (const base of [baseMedia, partnerMedia]) {
      base.addEventListener('loadedmetadata', this.readBaseAspect);
      base.addEventListener('resize', this.readBaseAspect);
    }
    // The base element is written before it has a source, so its event is still to come - but this
    // costs a comparison and closes the same hole `attachExtras` had, for a remount onto an element
    // that is already loaded.
    this.readBaseAspect();

    const store = this.ctx.store;
    this.canvas = new PreviewCanvas(store, canvas);
    // The people cut out of every frame the picture paints, as it paints it; see [MatteCanvas].
    if (this.matteEl) {
      const matte = new MatteCanvas(store, this.matteEl, canvas);
      this.matte = matte;
      this.canvas.onPaint = atMs => matte.paint(atMs);
    }
    this.player = new PreviewPlayer(store, {
      video: baseMedia,
      partner: partnerMedia,
      music,
      voice,
      // The store's list and not [shownExtras], which holds its value while only `sourceMs` has
      // moved: where the layer has got to in its file is the one thing the element needs.
      extraLayers: () => store.previewLayers.value.filter(layer => layer.trackId !== null),
      onSwap: this.readBaseAspect,
      pictures,
    });
    // The base track is drawn from the player's own reading of its two elements, one reading a
    // frame, so a swap between them can never pair one clip's framing with the other's picture.
    // The clock is the player's too, for the zoom camera on frames that have no base shot to read
    // the instant off - the tail past the base track - so a zoom never falls back to the playhead
    // signal's 30 Hz steps while playing.
    this.canvas.attachBase(
      () => this.player?.baseShot() ?? null,
      [baseMedia, partnerMedia],
      () => this.player?.instantMs() ?? store.playheadMs.value,
    );
    store.attachPlayer(this);
    this.player.start();

    if (this.subjectsEl) this.subjects = new SubjectOverlay(store, this.subjectsEl);
    if (this.trackEl) this.trackOverlay = new TrackOverlay(store, this.trackEl, { targets: this.dropOn, hot: this.trackHot });
    this.gestures = new OverlayGestures(store, stage, {
      dragging: this.dragging,
      moving: this.moving,
      trashHot: this.trashHot,
      guides: this.guides,
      trackTargets: this.trackTargets,
      trackHot: this.trackHot,
      focusTap: (fx, fy) => {
        const id = this.subjects?.hitAt(fx, fy);
        if (id) store.toggleFocusSubject(id);
      },
    });

    // Both boxes, because either can change without the other: a sheet opening resizes the stage,
    // and the keyboard resizes the preview around a stage the aspect ratio keeps the same.
    this.stageResize = new ResizeObserver(() => this.measureStage(stage));
    this.stageResize.observe(stage);
    this.stageResize.observe(this.el);
    this.measureStage(stage);

    this.watchTheEdit();
  }

  /**
   * The four things outside the render that have to follow the edit. Every one of them is deferred:
   * three call into the player, and `resync` seeks, which writes the playhead - run where a preact
   * effect runs them, that write would land in the middle of `commit()`, before the history entry
   * the customer is going to undo has been pushed. The fourth writes the store outright.
   */
  private watchTheEdit(): void {
    const store = this.ctx.store;

    /*
     * Everything the PICTURE is made of, in one effect: which layers are on screen and where each
     * one's clip is in its own file, and the colour the post is graded with. A redraw is asked for,
     * not performed - several of these land in the same tick during an edit, and the canvas draws
     * once on the next animation frame.
     *
     * Deferred like the rest for the same reason: `previewLayers` is read here, and a redraw that
     * ran inside `commit()` would be reading the manifest halfway through being replaced.
     */
    this.disposers.push(
      deferredEffect(
        // The zoom camera redraws a paused frame too: a zoom edited, and the camera switching on
        // and off as the zoom sheet opens, closes and plays. So does a layout opening chosen or
        // re-timed, which moves the clips at the playhead without touching the layers' resting rects.
        () =>
          [
            store.previewLayers.value,
            store.filterOps.value,
            store.frameAspect.value,
            store.camera.value,
            store.cameraLive.value,
            store.layoutMotions.value,
            store.backgroundRgb.value,
            // A focus put on, changed, or its subjects found: the world softens on a paused frame too.
            store.focusFrames.value,
            // A cutout put on or changed, its matte arriving and revealed, Compare held and let go.
            store.cutoutFrames.value,
            store.cutoutReveals.value,
            store.cutoutCompare.value,
          ] as const,
        () => this.canvas?.request(),
      ),
    );

    // The people put back over the layers behind them follow those layers' windows, the people found and the crop
    // sheet, none of which moves the picture: a paused frame is painted again for the matte to be cut from it.
    this.disposers.push(
      deferredEffect(
        () => [this.behindKey.value, store.peopleSources.value, store.panel.value === 'crop'] as const,
        () => this.canvas?.request(),
      ),
    );

    // The subjects' outlines follow the Focus sheet, the frame its clip is on, and who is in focus.
    this.disposers.push(
      deferredEffect(
        () =>
          [
            store.panel.value,
            store.playing.value,
            store.previewLayers.value,
            store.focusTrack.value,
            store.focusSubjectsNow.value,
            store.camera.value,
            store.cameraLive.value,
            store.frameAspect.value,
            store.output.value,
          ] as const,
        () => this.subjects?.request(),
      ),
    );

    // The Track sheet's box, run and path follow the box, the run, the track shown, the people found, the
    // playhead and the post - read only while the sheet is open, so a playing post does not ask a closed
    // sheet for a frame thirty times a second. With the sheet shut, a layer being dragged lights up what it
    // can be dropped on and the one under the finger; the drag over, the canvas draws once more, empty.
    this.disposers.push(
      deferredEffect(
        () =>
          store.panel.value === 'track'
            ? ([
                store.trackLayer.value,
                store.trackShown.value,
                store.trackChoosing.value,
                store.trackAim.value,
                store.trackAimMoved.value,
                store.trackLockOn.value,
                store.trackRun.value,
                store.trackLive.value,
                store.trackThing.value,
                store.trackPeople.value,
                store.trackPeopleBoxes.value,
                store.trackFaces.value,
                store.trackScene.value,
                store.playheadMs.value,
                // The four corners of a flat surface, and its run.
                store.trackAimKind.value,
                store.surfaceAim.value,
                store.surfaceLive.value,
                store.surfaceRunning.value,
                store.surfaceThing.value,
              ] as const)
            : this.dragging.value
              ? ([this.trackHot.value, this.dropOn.value, store.playheadMs.value] as const)
              : null,
        () => this.trackOverlay?.request(),
      ),
    );

    // The people in the footage, looked for as a new track's box goes up, so they light up for a tap. The
    // search is Focus's and kept, so asking each time is asking once; a track's own box and a fix use what
    // is already found rather than starting a whole clip's search the customer did not ask for.
    this.disposers.push(
      deferredEffect(
        () => this.aimingNewTrack.value,
        aiming => {
          if (aiming) store.findTrackPeople();
        },
      ),
    );

    // The faces on the frame, which a tap aims at too, are one picture's: looked for again where the playhead
    // comes to rest while a box is aimed, a moment after it has, so a scrub does not search every frame it
    // passes - and where an edit or an undo has put another picture under a playhead that stayed where it was.
    this.disposers.push(
      deferredEffect(
        () => (this.aimingNewTrack.value && !store.playing.value ? `${store.playheadMs.value} ${store.trackPicture.value}` : null),
        at => {
          clearTimeout(this.faceTimer);
          if (at !== null) this.faceTimer = setTimeout(() => store.refreshFaces(), FACE_LOOK_AFTER_MS);
        },
      ),
    );

    // Each source's shape as its element reports it: what the Track sheet finds the picture under its
    // box by, and places the box on that picture's source with.
    this.disposers.push(
      deferredEffect(
        () => [this.shownBase.value, this.baseAspect.value, this.shownExtras.value, this.extraAspects.value] as const,
        ([base, baseAspect, extras]) => {
          if (base && baseAspect > 0) store.noteSourceShape(base.clipKey, baseAspect);
          for (const layer of extras) {
            const aspect = this.extraAspectOf(layer.trackId);
            if (aspect > 0) store.noteSourceShape(layer.clipKey, aspect);
          }
        },
      ),
    );

    // Playing is a frame per animation frame; stopped is on demand. Nothing is drawn on a timer. The
    // picture goes on being drawn while the post plays out of sight - the export screen's ring draws
    // it - and the layers, which only the editor shows, stand still.
    this.disposers.push(
      deferredEffect(
        () => [store.playing.value, store.heldAtMs.value !== null] as const,
        ([playing, held]) => {
          this.canvas?.setPlaying(playing);
          this.motion.setPlaying(playing && !held);
        },
      ),
    );

    // The picture held over itself while the post plays out of sight, and let go once the picture
    // under it is back where the playhead is; see [holdPicture].
    this.disposers.push(
      deferredEffect(
        () => store.heldAtMs.value !== null,
        held => (held ? this.holdPicture() : this.releasePicture()),
      ),
    );

    // A moving layer where the playhead is, while the post is not playing: a scrub, a seek, a step,
    // and a move or a preset changed under a paused playhead. Playing, the frame loop has it.
    this.disposers.push(
      deferredEffect(
        () => [store.heldAtMs.value ?? store.playheadMs.value, store.overlayMotions.value, store.overlayQuads.value] as const,
        ([, motions, quads]) => this.motion.update(this.layers.value, motions, quads),
      ),
    );

    // A trim, split, speed, reorder, delete or undo: show the right frame again (or keep playing
    // with the new speed). `store.clips` too, because a replaced source keeps its segment id, and
    // the extra track because the same edits are made to the clips on it.
    this.disposers.push(
      deferredEffect(
        () => [this.segments.value, this.videoTracks.value, store.clips.value],
        () => this.player?.resync(),
      ),
    );

    // The store keeps ONE source shape because one tool needs one: the crop sheet turns "1:1" into a
    // fraction of THIS source and the gestures measure a pan against it, both of them for the
    // segment the crop tool is on. So it is given that segment's own element's shape - which, for a
    // post with one video layer, is the base element and exactly what it was given before.
    this.disposers.push(
      deferredEffect(
        () => {
          const target = store.cropClip.value;
          const onExtra = target ? (this.shownExtras.value.find(layer => layer.clipId === target.id)?.trackId ?? null) : null;
          return onExtra ? this.extraAspectOf(onExtra) : this.baseAspect.value;
        },
        aspect => {
          store.sourceAspect.value = aspect;
        },
      ),
    );

    this.disposers.push(
      deferredEffect(
        () => this.soundInputs.value,
        () => this.player?.refreshAudio(),
      ),
    );

    this.disposers.push(
      deferredEffect(
        () => store.filmstrips.value,
        () => this.player?.refreshPoster(),
      ),
    );

    // A source's preview copy landed (or was given up on): its elements take it up from where they
    // are. See [EditorStore.previewUrls]. The end of a voiceover take too, which the player waits for.
    this.disposers.push(
      deferredEffect(
        () => [store.previewUrls.value, this.recording.value] as const,
        () => this.player?.refreshSources(),
      ),
    );
  }

  /**
   * Hands every layer's element to the player, and takes back the ones whose layer has gone.
   *
   * Nothing is done for an element that has not actually changed, which is what makes this safe to
   * call from every render: a second pass would put a second pair of listeners on the same element
   * and a second follower on the same track.
   */
  private attachExtras(): void {
    for (const [trackId, video] of this.extraEls) {
      if (this.attachedExtras.get(trackId) === video) continue;
      this.releaseExtra(trackId);
      this.attachedExtras.set(trackId, video);
      const media = new ClipMedia(video, this.pictures ?? undefined);
      this.extraMedia.set(trackId, media);
      media.addEventListener('loadedmetadata', this.readExtraAspect);
      media.addEventListener('resize', this.readExtraAspect);
      // And read it straight away, because the event this just subscribed to has very likely
      // already been and gone: see [readAspectOf].
      this.readAspectOf(trackId, media);
      this.player?.attachFollower(trackId, { video: media });
      this.canvas?.attach(trackId, media);
    }

    // And the other way: a track the render no longer writes an element for, whose follower is now
    // driving an element that has left the document.
    for (const trackId of [...this.attachedExtras.keys()]) {
      if (!this.extraEls.get(trackId)) this.releaseExtra(trackId);
    }
  }

  /** One track's element given back: listeners off, follower destroyed, stale shape forgotten. */
  private releaseExtra(trackId: string): void {
    const attached = this.attachedExtras.get(trackId);
    if (!attached) return;
    const media = this.extraMedia.get(trackId);
    media?.removeEventListener('loadedmetadata', this.readExtraAspect);
    media?.removeEventListener('resize', this.readExtraAspect);
    this.attachedExtras.delete(trackId);
    this.extraMedia.delete(trackId);
    // The shape belonged to a file that has left the screen, and a stale one would place the next
    // layer's picture against the wrong source for as long as its metadata took to arrive.
    this.setExtraAspect(trackId, 0);
    // The follower strips the slot on its way out, so the slot goes after it.
    this.player?.attachFollower(trackId, null);
    this.canvas?.attach(trackId, null);
    media?.dispose();
  }

  /** The same, on the way out, where the elements have gone and only the listeners are left. */
  private detachExtras(): void {
    this.extraEls.clear();
    this.attachExtras();
  }

  private measureStage(stage: HTMLElement): void {
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    this.stageSize.value = { width: rect.width, height: rect.height, bounds: chromeBounds(stage, rect) };
    // The compositor is sized to the SCREEN and not to the post, so this is also the one thing that
    // changes how many pixels it draws. Compositing a 4K post at 4K for a 400px preview is waste,
    // and everything a layer carries is a fraction, so the picture is the same either way.
    this.canvas?.resize(rect.width, rect.height);
    this.subjects?.request();
    this.trackOverlay?.request();
  }

  /* ========================================================================================= */
  /* EditorPlayer                                                                              */
  /* ========================================================================================= */

  seek(outputMs: number): void {
    this.player?.seek(outputMs);
  }

  play(): void {
    this.player?.play();
  }

  pause(): void {
    this.player?.pause();
  }

  /**
   * The picture on screen at this moment, for whoever wants a still of the post: the editor's
   * export screen shows one while the file is built.
   *
   * The canvas itself, not a copy and not a data URL. A copy is the caller's to make at whatever
   * size it wants, and `toDataURL` throws on a canvas drawn from a clip on another origin - which
   * the example pages' clips are - while `drawImage` of the same canvas works everywhere. It is the
   * video layers, colour and framing included, and none of the text or stickers, which are drawn
   * over it in the DOM.
   *
   * Null until the compositor exists, because before that the element is an empty rectangle.
   */
  @Method()
  async picture(): Promise<HTMLCanvasElement | null> {
    return this.canvas && this.canvasEl ? this.canvasEl : null;
  }

  /**
   * Lays a copy of the picture over it, as it is at this moment, for as long as the post plays out
   * of sight ([EditorStore.heldAtMs]). Run on the microtask after the hold begins: the playhead has
   * been moved by then, but nothing has been drawn at it, because a draw waits for an animation frame.
   */
  private holdPicture(): void {
    this.holds++;
    const picture = this.canvasEl;
    const held = this.heldEl;
    if (!picture || !held || !held.hidden) return;
    held.width = Math.max(1, picture.width);
    held.height = Math.max(1, picture.height);
    const paint = held.getContext('2d');
    if (paint) {
      // Black under it, which is what a frame nothing has been drawn in yet shows - a preview still
      // setting itself up when the hold began has nothing else to hold.
      paint.fillStyle = '#000';
      paint.fillRect(0, 0, held.width, held.height);
      paint.drawImage(picture, 0, 0);
    }
    held.hidden = false;
  }

  /**
   * Takes the copy away once the picture under it is back where the playhead is - the load or seek
   * that brings it there landed and drawn - so what was in between is never seen. Given up on after
   * a second and a half, so a seek that never lands cannot leave the copy over the editor.
   */
  private releasePicture(): void {
    const held = this.heldEl;
    if (!held || held.hidden) return;
    const hold = this.holds;
    const until = performance.now() + HELD_RELEASE_WAIT_MS;
    const check = () => {
      if (hold !== this.holds) return;
      if (!(this.player?.settled() ?? true) && performance.now() < until) {
        requestAnimationFrame(check);
        return;
      }
      // Drawn at the playhead on the next frame, and shown on the one after.
      this.canvas?.request();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (hold === this.holds) held.hidden = true;
        }),
      );
    };
    requestAnimationFrame(check);
  }

  /* ========================================================================================= */
  /* Selection handles                                                                         */
  /* ========================================================================================= */

  /*
   * One stable function each rather than a fresh arrow per render, because a new value is a changed
   * value to the vdom and the listener would be taken off and put back on every repaint. Each reads
   * the selection at the moment of the tap, which is the layer the box is drawn around: the box only
   * exists while there is one.
   */
  private readonly deleteLayer = () => {
    const overlay = this.ctx.store.selectedOverlay.value;
    if (overlay) this.ctx.store.deleteOverlay(overlay.id);
  };

  /**
   * A clip's top-left handle: the framing goes and the video is back over the whole frame.
   *
   * `resetClipFraming` and not a rectangle written by hand, because it clears the crop and the fit
   * with the rectangle - one undo step, and the clip comes out of it with no framing fields at all,
   * which is what puts it back on every engine's fast path and lets it post without a re-encode.
   */
  private readonly resetClip = () => {
    const clip = this.ctx.store.selectedClip.value;
    if (clip) this.ctx.store.resetClipFraming(clip.id);
  };

  /**
   * One layer's bitmap as the render places it at rest: an effect over the whole frame, a layer on a surface unseen
   * in the frame's corner until [LayerMotion] puts it on its quad, and every other layer where it was put.
   */
  private layerImage(layer: LayerView) {
    if (layer.effect) {
      return <img key={layer.id} class="pv__effect" alt="" draggable={false} src={layer.png} ref={this.motion.refFor(layer.id)} style={{ opacity: String(layer.opacity) }} />;
    }
    // A photo whose cutout has just landed: the photo as it was, over it, fading away, and a light rising
    // and falling round what is kept. Not for a photo on a surface, which is drawn on its quad and has no
    // place of its own in the frame for the two to be laid over.
    const ghost = layer.quad ? undefined : this.reveals.ghosts.value.get(layer.id);
    return [
      <img
        key={layer.id}
        class={{ 'pv__layer': true, 'pv__layer--aiming': !!layer.aiming }}
        alt=""
        draggable={false}
        src={layer.png}
        ref={this.motion.refFor(layer.id)}
        style={
          layer.quad
            ? {
                'left': '0%',
                'top': '0%',
                'width': `${layer.width}%`,
                'aspect-ratio': layer.aspect,
                'transform': 'none',
                'transform-origin': '0 0',
                'object-fit': layer.quad.cut ? 'cover' : 'fill',
                'opacity': '0',
              }
            : {
                'left': `${layer.left}%`,
                'top': `${layer.top}%`,
                'width': `${layer.width}%`,
                'aspect-ratio': layer.aspect,
                'transform': layer.transform,
                'opacity': String(layer.opacity),
              }
        }
      />,
      ghost ? (
        <img
          key={`${layer.id}:glow`}
          class="pv__layer pv__layer--glow"
          alt=""
          draggable={false}
          src={layer.png}
          style={{
            'left': `${layer.left}%`,
            'top': `${layer.top}%`,
            'width': `${layer.width}%`,
            'aspect-ratio': layer.aspect,
            'transform': layer.transform,
          }}
        />
      ) : null,
      ghost ? (
        <img
          key={`${layer.id}:ghost`}
          class="pv__layer pv__layer--ghost"
          alt=""
          draggable={false}
          src={ghost.png}
          style={{
            'left': `${layer.left}%`,
            'top': `${layer.top}%`,
            'width': `${ghost.width}%`,
            'aspect-ratio': ghost.aspect,
            'transform': layer.transform,
            'opacity': String(layer.opacity),
          }}
        />
      ) : null,
    ];
  }

  /** The top-right handle: a text opens for typing; anything else is duplicated. */
  private readonly editLayer = () => {
    const store = this.ctx.store;
    const overlay = store.selectedOverlay.value;
    if (!overlay) return;
    if (overlay.kind === 'text') store.startEditText(overlay.id);
    else store.duplicateSelectedOverlay();
  };

  /* ========================================================================================= */
  /* Render                                                                                    */
  /* ========================================================================================= */

  render() {
    return this.watcher.run(() => {
      const store = this.ctx.store;
      const extras = this.extraViews.value;
      const guides = this.guides.value;
      const selection = this.selectionBox.value;
      const ph = this.placeholder.value;
      const crop = this.cropWindow.value;
      const zoom = this.zoomWindow.value;

      return (
        <Host>
          {/*
            The stage is exactly the frame's box, twice over: the frame itself, which CLIPS what it
            shows, and the selection chrome above it, which must not be clipped - the handles of a
            layer scaled past the frame's edge sit outside it, and delete, duplicate and
            corner-resize could not be reached otherwise. Both fill the stage, so a percentage means
            the same in either. Every touch is handled here rather than on the frame, because the
            handles are the stage's children now.
          */}
          <div
            key="stage"
            class={{ 'pv__stage': true, 'pv__stage--full': store.fullscreen.value }}
            /*
              The frame's shape, as the two numbers its own rules are written in. A custom property
              rather than an `aspect-ratio` set from here, because the stage's WIDTH is derived from
              it as well - it may be no wider than the height allows - and a stylesheet that was
              handed only the finished ratio could not work the other one out.
            */
            style={{ '--pv-frame-w': String(store.output.value.width), '--pv-frame-h': String(store.output.value.height) }}
            ref={this.keepStage}
          >
            {/*
              Every child of the frame carries a key. Stencil matches unkeyed siblings of the same
              tag BY POSITION, and there is one `<video>` per video track among a dozen conditional
              blocks here: a base element the vdom re-used for a track's one would leave
              `PreviewPlayer`, which read `media.video` once, driving an element that is no longer in
              the document. The preview freezes on its last composited frame, the transport still
              says it is playing, and nothing throws.
            */}
            <div key="frame" class="pv__frame">
              {/*
                The picture. Every video layer, composited by the browser renderer's own `Painter`
                from the hidden elements below - so the preview and the export are one piece of
                code and cannot drift. Its size on screen is the frame's; how many device pixels it
                is drawn at is [measureStage]'s answer, not the post's.
              */}
              <canvas key="composite" class="pv__canvas" aria-hidden="true" ref={this.keepCanvas}></canvas>
              {/* The picture as it was, over it while the post plays out of sight; see [holdPicture]. */}
              <canvas key="held" class="pv__held" aria-hidden="true" ref={this.keepHeld}></canvas>
              {/* The Focus sheet's subjects, drawn over the picture and under every other piece of chrome. */}
              <canvas key="subjects" class="pv__subjects" aria-hidden="true" ref={this.keepSubjects}></canvas>

              {/*
                The sources. One `<video>` per extra video track and two for the base, seeked by
                `PreviewPlayer` and its followers and drawn from by the canvas above.

                Invisible, and deliberately NOT `display: none`: some WebViews stop decoding a
                video that is not laid out, and an element that has stopped decoding is a black
                layer. They keep a real box at the corner of the frame, at zero opacity and taking
                no touch, which is enough for every platform to go on presenting frames into them.
              */}
              <video key="base-video" ref={this.keepVideo} class="pv__source" data-deck="a" playsinline webkit-playsinline="" preload="auto" aria-hidden="true"></video>
              {/*
                The base track's second element, always there. The two take turns being the clock:
                the one that is not is parked on the next clip before every cut and plays the
                outgoing clip's tail under every transition - see [PreviewPlayer]. Keyed like the
                first and never conditional, because the player holds both for its whole life.
              */}
              <video key="base-video-2" ref={this.keepPartner} class="pv__source" data-deck="b" playsinline webkit-playsinline="" preload="auto" aria-hidden="true"></video>

              {extras.map(view => (
                <video
                  key={`extra-video-${view.trackId}`}
                  ref={this.refsFor(view.trackId)}
                  class="pv__source"
                  playsinline
                  webkit-playsinline=""
                  preload="auto"
                  aria-hidden="true"
                ></video>
              ))}

              {/* The layers behind the people first, under the people put back over them; see [MatteCanvas]. */}
              {this.layers.value.map(layer => (layer.behind ? this.layerImage(layer) : null))}
              <canvas key="matte" class="pv__matte" aria-hidden="true" ref={this.keepMatte}></canvas>
              {this.layers.value.map(layer => (layer.behind ? null : this.layerImage(layer)))}

              {ph && (
                <div
                  key="placeholder"
                  class="pv__placeholder"
                  style={{
                    'left': `${ph.left}%`,
                    'top': `${ph.top}%`,
                    'font-size': ph.fontSize,
                    'transform': ph.transform,
                  }}
                >
                  Enter text
                </div>
              )}

              {/*
                The Track sheet's box, run and path, and the things a dragged layer can be pinned to: over the
                layers, so a box is never under the text it moves or the sticker being dropped on it.
              */}
              <canvas key="track" class="pv__track" aria-hidden="true" ref={this.keepTrack}></canvas>

              {/*
                The crop tool's window: where the part of the source that is kept lands on the frame.
                The dimming is the box's own shadow rather than four more elements, so it can never
                drift out of step with it, and the frame clips it to size.
              */}
              {crop && (
                <div key="crop" class="pv__crop" aria-hidden="true" style={boxStyle(crop)}>
                  <span class="pv__crop-corner pv__crop-corner--tl"></span>
                  <span class="pv__crop-corner pv__crop-corner--tr"></span>
                  <span class="pv__crop-corner pv__crop-corner--bl"></span>
                  <span class="pv__crop-corner pv__crop-corner--br"></span>
                  {/*
                    The four sides, each of which crops that side alone. They are drawn and not
                    touched: every pointer on the frame is `OverlayGestures`'s, which works out
                    which edge a finger landed on from the crop itself - see [cropSideAt] - so a
                    handle with a hit box of its own would be a second answer to the same question
                    and the two would drift. What these are for is SAYING the edges can be dragged.
                  */}
                  <span class="pv__crop-edge pv__crop-edge--t"></span>
                  <span class="pv__crop-edge pv__crop-edge--r"></span>
                  <span class="pv__crop-edge pv__crop-edge--b"></span>
                  <span class="pv__crop-edge pv__crop-edge--l"></span>
                </div>
              )}

              {/*
                The zoom area: the part of the frame the selected zoom fills the screen with. The
                dimming is its own shadow, as the crop window's is. Drawn only - every pointer on the
                frame is `OverlayGestures`'s, which works out body or corner from the zoom itself (see
                [zoomCornerAt]) - and deliberately NOT aria-hidden, so an e2e driver can find the box
                by its name and read the level off it.
              */}
              {zoom && (
                <div key="zoom" class={{ 'pv__zoom': true, 'pv__zoom--ghost': zoom.ghost }} role="img" aria-label="Zoom area" style={boxStyle(zoom.box)}>
                  <span class="pv__zoom-corner pv__zoom-corner--tl"></span>
                  <span class="pv__zoom-corner pv__zoom-corner--tr"></span>
                  <span class="pv__zoom-corner pv__zoom-corner--bl"></span>
                  <span class="pv__zoom-corner pv__zoom-corner--br"></span>
                  <span class="pv__zoom-level">{zoom.level}</span>
                </div>
              )}

              {guides.x && <div key="guide-x" class="pv__guide pv__guide--x"></div>}
              {guides.y && <div key="guide-y" class="pv__guide pv__guide--y"></div>}
              {guides.rotation && (
                <div
                  key="guide-turn"
                  class="pv__guide pv__guide--turn"
                  style={{
                    left: `${guides.rotation.cx * 100}%`,
                    top: `${guides.rotation.cy * 100}%`,
                    transform: `translate(-50%, -50%) rotate(${guides.rotation.deg}deg)`,
                  }}
                ></div>
              )}

              {this.dragging.value && (
                <div key="trash" class={{ 'pv__trash': true, 'pv__trash--hot': this.trashHot.value }} aria-hidden="true">
                  <ve-icon name="trash-outline"></ve-icon>
                </div>
              )}

              {this.recording.value && (
                <div key="rec" class="pv__rec" role="status">
                  ● REC
                </div>
              )}
            </div>

            {selection && (
              <div
                key="select"
                class={{ 'pv__select': true, 'pv__select--ghost': selection.ghost }}
                style={{
                  'left': `${selection.left}%`,
                  'top': `${selection.top}%`,
                  'width': `${selection.width}%`,
                  'aspect-ratio': selection.aspect,
                  'transform': selection.transform,
                }}
              >
                {/*
                  A layer whose time window has moved off the playhead is not on screen: the box says
                  where it is, dimmed and dashed, but there is nothing to delete a copy of or resize
                  by hand.
                */}
                {!selection.ghost && [
                  /*
                    Top left. A layer's is Delete; a clip's puts the video back over the whole frame,
                    because a segment is deleted from the timeline and a corner that threw one away
                    from here would be the same button meaning two different things.
                  */
                  selection.kind === 'clip' ? (
                    <button
                      key="handle-delete"
                      type="button"
                      class="pv__handle pv__handle--tl"
                      data-handle="delete"
                      aria-label="Fit the video to the frame"
                      style={{ '--pv-shift': selection.shiftDelete }}
                      onClick={this.resetClip}
                    >
                      <ve-icon name="scan-outline" style={{ transform: selection.iconTransform }}></ve-icon>
                    </button>
                  ) : (
                    <button
                      key="handle-delete"
                      type="button"
                      class="pv__handle pv__handle--tl"
                      data-handle="delete"
                      aria-label="Delete layer"
                      style={{ '--pv-shift': selection.shiftDelete }}
                      onClick={this.deleteLayer}
                    >
                      <ve-icon name="close" style={{ transform: selection.iconTransform }}></ve-icon>
                    </button>
                  ),
                  /*
                    Top right is a layer's alone: a clip has no second copy to make here (duplicate
                    is a timeline operation on a segment, not on a picture) and nothing to type into.
                  */
                  selection.kind === 'overlay' ? (
                    <button
                      key="handle-edit"
                      type="button"
                      class="pv__handle pv__handle--tr"
                      data-handle="edit"
                      aria-label={selection.isText ? 'Edit text' : 'Duplicate layer'}
                      style={{ '--pv-shift': selection.shiftEdit }}
                      onClick={this.editLayer}
                    >
                      <ve-icon name={selection.isText ? 'pencil' : 'copy-outline'} style={{ transform: selection.iconTransform }}></ve-icon>
                    </button>
                  ) : null,
                  <div key="handle-transform" class="pv__handle pv__handle--br" data-handle="transform" aria-hidden="true" style={{ '--pv-shift': selection.shiftTransform }}>
                    <ve-icon name="resize-outline" style={{ transform: selection.iconTransform }}></ve-icon>
                  </div>,
                ]}
              </div>
            )}
          </div>

          <audio key="music" ref={this.keepMusic} preload="auto"></audio>
          <audio key="voice" ref={this.keepVoice} preload="auto"></audio>
        </Host>
      );
    });
  }
}

/** A box on the frame as percentages of it, which is the only unit the render writes. */
function percent(box: FrameBox): BoxView {
  return { left: box.x * 100, top: box.y * 100, width: box.w * 100, height: box.h * 100 };
}

/** The four numbers as CSS, because JSX writes no units of its own. */
function boxStyle(box: BoxView): { [key: string]: string } {
  return {
    left: `${box.left}%`,
    top: `${box.top}%`,
    width: `${box.width}%`,
    height: `${box.height}%`,
  };
}
