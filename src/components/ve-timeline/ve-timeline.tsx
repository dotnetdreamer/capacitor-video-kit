import { Component, Element, Host, Prop, Watch } from '@stencil/core';
import { computed, effect, signal, untracked } from '@preact/signals-core';

import type { EditorContext } from '../../bridge/editor-context';
import { SignalWatcher } from '../../bridge/signal-watcher';
import { stickerById, stickerUrl } from '../../data/stickers';
import {
  MAX_POST_MS,
  MIN_CLIP_MS,
  MIN_LAYER_MS,
  MIN_ZOOM_MS,
  TRACK_HUES,
  clamp,
  effectPreset,
  findClip,
  findOverlay,
  findVideoTrack,
  followedTrack,
  moveLayerTo,
  musicMovedTo,
  musicPhaseMs,
  musicSectionMs,
  musicSourceMsAt,
  musicSpeed,
  musicWindow,
  overlayAnimationSpans,
  overlayEndMs,
  overlayWireWindow,
  soundEffectPreset,
  timelineSlots,
  totalDurationMs,
  nextTrackHue,
  nextTrackName,
  trackIdOfClip,
  transitionPreset,
  weakSpots,
  zoomSlots,
  type ClipDropTarget,
  type EditOverlay,
  type EditTrack,
  type OverlayKind,
  type TrackHealthSpan,
  type WeakSpot,
} from '../../editor';
import type { EditorIconName } from '../../icons/icons';
import { computedWith } from '../../state/computed-with';
import type { EditorStore } from '../../state/editor-store';
import { clipWaveKey, type EditorSelection, type TrackRunView } from '../../state/editor.types';
import { SOUND_EFFECT_ICONS } from '../ve-audio-effects-sheet/effect-icons';
import { TRACK_LOOK_NAMES } from '../ve-track-sheet/look-names';
import { ZOOM_FRAMING_LABELS } from '../ve-zoom-sheet/zoom-labels';
import {
  musicEndTrim,
  musicStartTrim,
  zoomDragWindow,
  type AudioDrag,
  type AudioEffectDrag,
  type ClipReorderDrag,
  type DragBase,
  type EndDrag,
  type TrackDrag,
  type HitKind,
  type LanesScrollDrag,
  type LayerDrag,
  type LayerReorderDrag,
  type MusicDrag,
  type Press,
  type ScrubDrag,
  type TimelineDrag,
  type TrimDrag,
  type VoiceDrag,
  type ZoomDrag,
} from './timeline-drags';
import {
  LANE_PITCH,
  MAX_PPS,
  MIN_ITEM_PX,
  MIN_PPS,
  RULER_H,
  SEGMENT_GAP_PX,
  TRACK2_H,
  TRACK_H,
  TRACK_H_COMPACT,
  cutX,
  dotFits,
  dotHitWidth,
  durationChip,
  dropTargetAt,
  frameUrl,
  healthGradient,
  healthRuns,
  nearestSnap,
  snapTargets,
  rulerLabel,
  rulerStepMs,
  runFill,
  segmentTiles,
  spotLabel,
  spotOutputMs,
  stretchOnPost,
  touchDistance,
  trackedRowLabel,
  zoomBar,
  zoomBarLabel,
  zoomNeighbours,
  zoomSnapTargets,
  type DropRow,
  type FilmTile,
} from './timeline-geometry';
import { WAVE_VIEW_H, waveView, type WaveSource, type WaveView } from './timeline-waveform';

/** Shared, so a timeline with no voiceover hands back the same empty map every time it is asked. */
const EMPTY_WAVES: ReadonlyMap<string, WaveView> = new Map();

/** Movement that turns a press into a scroll or a drag, and cancels a long press. */
const MOVE_SLOP_PX = 8;
/**
 * How long after a press lets go a click on a transition dot or on "Add sound" is still that press's
 * own click. A browser fires it straight after the pointer's up, a few milliseconds at most; a
 * screen reader's click comes with no pointer at all, and never this close behind one.
 */
const CLICK_ECHO_MS = 700;
const LONG_PRESS_MS = 350;
/** A drag this close to the side of the timeline scrolls it, faster the closer it gets. */
const EDGE_ZONE_PX = 36;
const EDGE_SPEED_PX = 12;
/** The same, for the lanes while a layer is being lifted to another row. */
const LANE_EDGE_PX = 24;
const LANE_AUTO_PX = 6;
/** Seeks to a segment's right edge land this far inside it, so the preview shows ITS last frame. */
const EDGE_FRAME_MS = 50;
/** A scroll with no event for this long, finger up, has come to rest. */
const SCROLL_SETTLE_MS = 160;
/**
 * A press that lands this soon after a fling's last scroll is the press that stopped the fling
 * (touching the screen ends a compositor fling), so it does nothing else on the way up.
 */
const FLING_STOP_MS = 120;
/**
 * The player writes the playhead about every 33 ms while playing. The timeline estimates the time in
 * between from the clock so it scrolls on every frame, but never runs further ahead than this.
 */
const FOLLOW_LEAD_MS = 50;
/** How far the rail of lifted thumbnails slides per frame while the finger holds at an edge. */
const REORDER_RAIL_PX = 6;
/**
 * How far before a spot to check a tap on its marker puts the playhead, before it asks the store for
 * the next spot. `fixNextSpot` goes to the first spot more than 50 ms past the playhead, so from here
 * the next spot is the one tapped and not the one after it.
 */
const SPOT_LEAD_MS = 60;

/** The add button's own size and the air it keeps from the edge of the screen. Its width is the usual
 *  44px finger target. */
const ADD_SIZE_PX = 44;
const ADD_GAP_PX = 12;
/**
 * How far past the end of the video the add button stands while it follows that end. The end handle of
 * a selected last segment is a 44px finger target that reaches 30px out past the edge it holds (see
 * [edgeHandles]), and the button starts 6px beyond that. At 12px it covered the outer 18px of the
 * handle and took the press, which made the last clip nearly impossible to pull longer.
 */
const ADD_AFTER_END_PX = 36;

/**
 * What kind of thing a layer's lane is, as the glyph at its head. The lanes are told apart by this
 * before anything else: a colour alone left a text lane and an effect lane two shades of pink, and a
 * short lane's label was a letter and an ellipsis that named nothing.
 *
 * The pictures of the tools that make them, drawn solid because the lane draws them a dozen pixels
 * across, where an outline's stroke is a smudge (the transition dot is solid for the same reason).
 * The one exception is a photo, whose tool is Overlay's stacked squares: what its lane has to say is
 * that it is a picture.
 */
const LAYER_GLYPHS: Readonly<Record<OverlayKind, EditorIconName>> = {
  text: 'text',
  sticker: 'happy',
  image: 'image',
  effect: 'sparkles',
};

/**
 * Below this width a lane is its glyph alone, centred, with the bar itself as the glyph's tile. Any
 * narrower and the label beside the glyph gets under five letters, which says less than the glyph
 * does and pushes it against the bar's edge. The label stays in the accessibility tree either way.
 */
const LANE_GLYPH_ONLY_PX = 88;

/*
 * The mouse's three numbers.
 *
 * A wheel reports its delta in one of three units and says which in `deltaMode`; the constants are
 * the DOM's own (0 pixels, 1 lines, 2 pages), written out because `WheelEvent` is not a global in
 * the hydrate build. A "line" is taken as 16px, which is what every browser that still reports
 * lines means by it.
 */
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;
const WHEEL_LINE_PX = 16;
/**
 * How hard a zoom wheel bites: the zoom is multiplied by `e^(-delta / this)`, so one ordinary notch
 * of about 100 moves it by a factor of 1.7 and a trackpad's much smaller deltas move it smoothly.
 * Exponential rather than additive because zoom is a ratio - a step that feels right at 6 pixels
 * per second is imperceptible at 320.
 */
const WHEEL_ZOOM_DIVISOR = 180;

interface SegmentView {
  id: string;
  x: number;
  w: number;
  /** A temporary translate while the left trim handle is held, so nothing slides under the finger. */
  shift: number;
  selected: boolean;
  chip: string;
  tiles: FilmTile[];
  /** Its file could not be opened. The segment says so rather than showing an empty strip. */
  missing: boolean;
}

/**
 * One segment of an extra video layer. It carries no `shift`, because the left trim handle that
 * nudges a segment is the base track's alone: a layer's row can be tapped, and lifted onto another
 * layer, but its edges are not pulled. That is why it is a view of its own rather than a
 * [SegmentView] with the drag parts left empty.
 */
interface TrackSegmentView {
  id: string;
  x: number;
  w: number;
  selected: boolean;
  chip: string;
  tiles: FilmTile[];
  /** Its file could not be opened. The segment says so rather than showing an empty strip. */
  missing: boolean;
}

/**
 * The white dot on one cut of the base track: LightCut's way in to a transition.
 *
 * Named by the INCOMING clip, because that is the clip whose `transitionIn` holds what the dot
 * dresses the cut with - the same name the store's `openTransition` and the sheet use, so a tap is
 * the id handed on and nothing else.
 */
interface TransitionDotView {
  id: string;
  /** The middle of the cut, content px: the dot's centre. */
  x: number;
  /** How wide its finger target is, px: 44 where the segments either side have room (see [dotHitWidth]). */
  hit: number;
  /** The whole accessible name, which Maestro matches as a full-string regex, so it is built once here. */
  label: string;
  /** The transition on the cut, or null for a plain cut. */
  kind: string | null;
  /** The transition sheet is open on this cut. */
  open: boolean;
}

/** One extra video layer's row, nearest the base track first - the order they are drawn in. */
interface TrackRowView {
  id: string;
  segments: TrackSegmentView[];
}

/**
 * Where a selected thing's two edge handles are drawn, in content px.
 *
 * Always ON its own two edges, so they travel with it as the timeline scrolls instead of standing
 * still against the viewport. An edge that is off the screen is reached by scrolling to it or by
 * zooming out - [MIN_PPS] takes a video over a minute long in at one glance.
 *
 * Placed against the ROW rather than inside the item so that every kind of handle - a segment's, a
 * layer's, a sound's - is positioned by the same arithmetic. A segment is the one that needs it:
 * it is DRAWN narrower than its duration is worth, by the gap it leaves for the cut after it.
 */
interface EdgeHandlesView {
  inX: number;
  outX: number;
}

interface TrimHandlesView extends EdgeHandlesView {
  id: string;
}

/** The same, for a segment's handles, which are drawn in whichever row the segment is on. */
interface ClipHandlesView extends TrimHandlesView {
  trackId: string | null;
}

interface LayerLaneView {
  id: string;
  kind: OverlayKind;
  x: number;
  w: number;
  /** How much of each end the layer's animation arrives and leaves over, drawn as the zoom bars' fade. 0 for a cut. */
  rampInPx: number;
  rampOutPx: number;
  selected: boolean;
  label: string;
  emoji: string | null;
  image: string | null;
  /** The colour of the track the layer follows, as its dot is drawn in, or null for a layer that follows none. */
  follow: string | null;
  /** The layer is behind the people in the picture, where the editor draws it there: a people glyph after its words. */
  behind: boolean;
}

/**
 * One track's row - a thing followed through the footage, not a video layer; see the component's own
 * comment - with what its bars, its strip and its markers are drawn from.
 */
interface TrackedRowView {
  id: string;
  /** The track's colour, as the CSS value its row is drawn in. */
  hue: string;
  name: string;
  /** `2 pinned`: how many layers follow the track, or null when none does. */
  pinned: string | null;
  /** The look the track puts on its thing, as its tool's glyph beside the name, or null for none. */
  look: EditorIconName | null;
  selected: boolean;
  /** The whole accessible name: `Track 1, 2 spots to check`, or with `, selected` on the end. */
  label: string;
  /**
   * Which path the track has, as a number: the strip and the markers are keyed by it, so a new path - a
   * run landing, a fix, an undo of either - makes them again and they fade in, where a rename or a
   * change of smoothing, which keep the path, leaves them alone.
   */
  version: number;
  bars: TrackedBarView[];
  spots: TrackedSpotView[];
}

/**
 * One stretch of the post a track's footage plays in, as its bar: a segment of the track's source, or
 * each of several where the source is cut. Where it is in content px, and where in output ms, which is
 * what the markers on it are placed by.
 */
interface TrackedBarView {
  x: number;
  w: number;
  startMs: number;
  endMs: number;
  /** The health strip along its foot, as a gradient across it; null where the track was sure the whole way. */
  strip: string | null;
  /** Too short for the track's name, so drawn as its dot alone. */
  short: boolean;
}

/** A spot worth a second look on a track's row, as its marker: a tap opens the track's sheet on it. */
interface TrackedSpotView {
  /** Unique on the timeline: what the marker's `data-id` is and a tap finds it by. */
  id: string;
  trackId: string;
  /** The output instant it is marked at, the spot's middle, as the store's `fixNextSpot` reckons it. */
  ms: number;
  x: number;
  /** Some of it was not seen at all: red rather than amber. */
  lost: boolean;
  label: string;
}

/**
 * The row a run that makes a NEW track fills in: where the stretch it follows is drawn, that stretch in
 * output ms with the frame the box was put on inside it, and the name and colour the track will land
 * with. How far the run has got is not here; see [VeTimeline.trackRunRow].
 */
interface TrackRunRowView {
  x: number;
  w: number;
  startMs: number;
  endMs: number;
  anchorMs: number;
  name: string;
  hue: string;
  short: boolean;
}

interface MusicLaneView {
  x: number;
  w: number;
  label: string;
  selected: boolean;
}

interface AudioLaneView {
  id: string;
  clips: (MusicLaneView & { id: string })[];
}

/**
 * A zoom's bar. No centre in it: dragging the zoom's box on the preview rewrites the centre on every
 * frame, and a view that carried it would repaint the whole timeline for a change it does not draw.
 */
interface ZoomBarView {
  id: string;
  x: number;
  w: number;
  rampInPx: number;
  rampOutPx: number;
  selected: boolean;
  /** The zoom follows a track (Follow cam): a video camera on the bar rather than a magnifier. */
  follows: boolean;
  /** `2.0x`, on the bar, or a following zoom's framing, `Medium`. */
  text: string;
  /** `Zoom 2.0x`, or `Zoom 2.0x, selected`; `Follow cam, Medium` for one that follows. */
  label: string;
}

/** An audio effect layer's bar: where it is, and what it is called on the bar and to a screen reader. */
interface AudioEffectBarView {
  id: string;
  x: number;
  w: number;
  selected: boolean;
  icon: EditorIconName;
  /** `Megaphone`, on the bar. */
  text: string;
  /** `Megaphone effect`, or `Megaphone effect, selected`. */
  label: string;
}

interface VoiceLaneView {
  id: string;
  x: number;
  w: number;
  selected: boolean;
}

interface ClipReorderView {
  id: string;
  media: 'video' | 'audio';
  /** The layer the segment was lifted from: null for the base track. */
  fromTrackId: string | null;
  to: number;
  size: number;
  pitch: number;
  /** Every tile on the row, the lifted one among them: a frame for video, a name and its wave for sound. */
  thumbs: { id: string; url: string | null; label?: string; wave?: WaveView | null }[];
  /** The rail's and the lifted tile's positions when the lift began; the drag moves them directly. */
  ox0: number;
  lx0: number;
  ly0: number;
  /** Where the rail is drawn, `.tl`-relative px: on the row the segment came off. */
  railTop: number;
  /** The layer a drop would land on, or null while the drag is still a reorder of its own row. */
  drop: ClipDropTarget | null;
}

interface PinchState {
  startDistance: number;
  distance: number;
  startPps: number;
  /** The time under the centre line when the pinch began; it stays there while the zoom changes. */
  ms: number;
}

/**
 * TikTok's timeline: a ruler, the base video track as a filmstrip, and under it a row for every
 * extra video layer and a lane for every overlay, the sound and the voiceover - all on one
 * horizontal native scroller that moves under a WHITE playhead fixed at the centre. Scrolling IS
 * seeking.
 *
 * A long press lifts a segment, and a lifted segment is two drags in one. Carried SIDEWAYS it
 * reorders the row it came off, which collapses into a rail of square thumbnails to do it. Carried
 * DOWN it leaves that row: the row under the finger lights up, the gap under each row opens a video
 * layer that is not there yet, and letting go puts the segment there. That is the whole of how a
 * post gets more than one picture on the frame from the timeline.
 *
 * Sounds use the same lift, compact rail and drop cues on their audio lanes. A selected sound
 * dragged without holding moves in time; a held sound commits its reorder or lane transfer on release.
 *
 * Every cut of the base track carries LightCut's white dot, and a tap on one opens the transition
 * sheet on that cut. The dot is a plain press like any other here - no lift, no drag - so a swipe
 * that happens to start on one is still the timeline's scroll.
 *
 * Under the filmstrip, above the lanes, is the ZOOM row when the post has zooms: one bar per
 * zoom (the camera closing in on an area of the picture - nothing to do with this timeline's own
 * pinch zoom), its ramps drawn as a fade at each end from the same slots the camera compiler plays.
 * A tap opens the zoom's sheet; the selected bar is dragged to move it and its handles retime it,
 * stopping at the zooms either side, because there is one camera. It stays in the slim timeline
 * over the zoom sheet, where the lanes are hidden.
 *
 * Above the layers' lanes is a row for every TRACK: a thing followed through the footage, which text,
 * stickers and photos are pinned to. Not a video layer, which this file has called a track since long
 * before them (`trackRows`, `TrackRowView`, `TrackDrag`), so in here they are the TRACKED rows. Each
 * draws a bar over every stretch of the post its footage plays in, with a strip along its foot saying
 * how sure the tracker was and a marker on every spot worth a second look; a tap selects it, a tap on
 * a marker opens it there to fix it, and a lane whose layer follows one wears its colour. The Track
 * sheet's own track keeps its row in the slim timeline over that sheet, as the zoom row does over the
 * zoom sheet, and a run making a new track fills its row in as it goes.
 *
 * Two directions of truth meet here, and keeping them from feeding each other is most of this file:
 *  - the customer's finger (and the fling after it) moves the scroller, which seeks the store;
 *  - everything else - playback, undo, a split, a sheet - moves the store's playhead, which scrolls
 *    the scroller.
 * A scroll only seeks while the customer's own scroll is live (from touchstart until the fling has
 * settled); in every other state a scroll event is ours, and is only used to move the render window.
 *
 * Gestures are handled by delegation on the scroller, with every frame coalesced into one
 * `requestAnimationFrame`. What a touch means is read from the `data-hit` of the element under it.
 * The browser keeps doing what it does best: the content is `touch-action: pan-x`, so a horizontal
 * swipe anywhere is a native, compositor-driven scroll with momentum, while a vertical one is
 * refused by the browser and handed to us as pointer events (Chrome decides the axis from the first
 * movement past the touch slop and zeroes the other axis for the whole gesture) - which is how
 * the whole timeline pans vertically, ruler and filmstrip included, without the two directions
 * ever mixing. Handles and selected items are `touch-action: none`, so dragging them never scrolls
 * anything.
 */
@Component({
  tag: 've-timeline',
  styleUrl: 've-timeline.css',
  shadow: true,
})
export class VeTimeline {
  @Prop() ctx!: EditorContext;

  /** The slim arrangement above a compact sheet: the filmstrip only (and the voiceover lane while recording). */
  @Prop() compact = false;

  @Element() el!: HTMLElement;

  private readonly watcher = new SignalWatcher(this);
  /** The store this timeline is counted in as drawing waveforms; see [countAsWaveformViewer]. */
  private waveformStore: EditorStore | null = null;

  /**
   * `compact` again, as a signal. A `@Prop` is a plain field: a computed that read `this.compact`
   * would track nothing and keep its first answer for the life of the element, so every computed
   * below reads this instead.
   */
  private readonly compactSig = signal(false);

  @Watch('compact')
  compactChanged(next: boolean) {
    this.compactSig.value = next;
  }

  /* -- geometry ---------------------------------------------------------------------------- */

  /**
   * Measured once the scroller exists. The timeline spans the screen, so the window's width is the
   * first guess - it keeps the first frame from laying everything out with no padding at all.
   */
  private readonly viewportWidth = signal(typeof window === 'undefined' ? 0 : window.innerWidth);
  /**
   * `scrollLeft` rounded down to half a viewport. The filmstrip and the ruler only render what is
   * near the viewport, and reading this instead of the raw scroll position re-renders them twice a
   * screen's width of scrolling rather than on every frame.
   */
  private readonly scrollChunk = signal(0);

  /**
   * The content width a trim drag started with. Trimming the end shortens the video, and a scroller
   * scrolled to its end would be clamped back under the finger - which the drag would read as the
   * finger moving further, and trim further, and run away. The content keeps its width until the
   * finger lifts.
   */
  private readonly holdWidth = signal(0);

  /**
   * What the cursor is while a drag is live: nothing, the closed hand, or the resize arrows.
   *
   * It is put on the whole timeline rather than on the item being dragged because a drag captures
   * the pointer - the cursor then follows the pointer wherever it goes, including well off the lane
   * it started on, and a hand that turned back into an arrow halfway through a move would read as
   * the drag having been dropped.
   *
   * A signal rather than a field because the class it draws sits on `.tl`, which the vdom owns: a
   * class added by hand would be wiped by the next repaint, and a drag repaints constantly.
   */
  private readonly dragCursor = signal<DragCursor>(null);
  private readonly audioDrop = signal<AudioDrag['drop']>(null);

  private readonly pad = computed(() => this.viewportWidth.value / 2);
  private readonly totalPx = computed(() => (this.ctx.store.totalMs.value / 1000) * this.ctx.store.pps.value);
  /**
   * The black tail: where the base track's footage stops and where the post does, content px, or
   * null while the two are the same place.
   *
   * Drawn so that the empty stretch reads as deliberate. A timeline that simply ran on past the
   * filmstrip with nothing in it looks like a bug, and a customer who has just dragged the end out
   * needs to see the room they made.
   */
  private readonly tail = computed<{ x: number; w: number } | null>(() => {
    const store = this.ctx.store;
    const baseMs = store.baseMs.value;
    const extraMs = store.totalMs.value - baseMs;
    if (extraMs <= 0) return null;
    const pps = store.pps.value;
    return { x: this.pad.value + (baseMs / 1000) * pps, w: (extraMs / 1000) * pps };
  });
  /**
   * Whether the post is already as short as its footage, so the end grip can only be pulled OUT.
   *
   * The same question [tail] answers by returning null, asked in the one place that has to say it
   * out loud: `startEndDrag` floors the drag at the base track's length, because the grip makes
   * room PAST the footage and never cuts into it. Pulled left at the floor it simply does not move,
   * and nothing on screen said why - which reads as a grip that has failed rather than one that has
   * run out of room. The cursor says it; see `.tl__end--min`.
   */
  private readonly atMinDuration = computed(() => this.tail.value === null);
  private readonly contentWidth = computed(() => Math.max(this.viewportWidth.value + this.totalPx.value, this.holdWidth.value));
  private readonly tileW = computed(() => (this.compactSig.value ? TRACK_H_COMPACT : TRACK_H));

  /** Content px worth rendering: the viewport, a viewport either side, and some. */
  private readonly renderWindow = computed(() => {
    const vw = this.viewportWidth.value || 400;
    const chunk = this.scrollChunk.value;
    return { left: chunk - vw, right: chunk + vw * 2.5 };
  });

  /**
   * The six computeds that rebuild an array all carry a comparison of their own, because the
   * timeline is on screen while the preview's own gestures rewrite the manifest on every frame of a
   * drag. Handing back the previous array is what stops a pinch on a sticker, an opacity drag or a
   * filter change from repainting several hundred filmstrip tiles thirty times a second for a
   * picture that did not move.
   */
  private readonly ruler = computedWith(
    () => {
      const store = this.ctx.store;
      const pps = store.pps.value;
      const total = store.totalMs.value;
      const pad = this.pad.value;
      const stepMs = rulerStepMs(pps);
      const stepPx = (stepMs / 1000) * pps;
      if (!(stepPx > 0)) return { labels: [] as { ms: number; x: number; text: string }[], dotSize: 'auto' };
      const win = this.renderWindow.value;
      const first = Math.max(0, Math.floor((win.left - pad) / stepPx));
      const last = Math.min(Math.floor(total / stepMs), Math.ceil((win.right - pad) / stepPx));
      const labels: { ms: number; x: number; text: string }[] = [];
      for (let i = first; i <= last; i++) {
        const ms = i * stepMs;
        labels.push({ ms, x: pad + i * stepPx, text: rulerLabel(ms) });
      }
      return { labels, dotSize: `${stepPx}px 100%` };
    },
    (a, b) => a.dotSize === b.dotSize && sameList(a.labels, b.labels, (x, y) => x.ms === y.ms && x.x === y.x),
  );

  /**
   * While a left trim handle is held: which ROW is nudged, from which segment, and by how far. The
   * row matters now that every layer has handles of its own - a nudge is one row's ripple, and the
   * others must not move with it.
   */
  private readonly trimShift = signal<{ trackId: string | null; index: number; px: number } | null>(null);

  private readonly segments = computedWith<SegmentView[]>(
    () => {
      const store = this.ctx.store;
      const pps = store.pps.value;
      const pad = this.pad.value;
      const tileW = this.tileW.value;
      const strips = store.filmstrips.value;
      const selection = store.selection.value;
      const win = this.renderWindow.value;
      const shift = this.trimShift.value;
      const slots = store.slots.value;
      const missing = store.unreadable.value;
      return slots.map((slot, i) => {
        const clip = slot.clip;
        const last = i === slots.length - 1;
        const x = pad + (slot.startMs / 1000) * pps;
        const full = (slot.durationMs / 1000) * pps;
        const nudge = shift && shift.trackId === null && i >= shift.index ? shift.px : 0;
        return {
          id: clip.id,
          x,
          w: Math.max(2, last ? full : full - SEGMENT_GAP_PX),
          shift: nudge,
          selected: selection?.kind === 'clip' && selection.id === clip.id,
          chip: durationChip(slot.durationMs),
          tiles: segmentTiles({
            inMs: clip.inMs,
            outMs: clip.outMs,
            speed: clip.speed,
            pps,
            tileW,
            segX: x + nudge,
            winLeft: win.left,
            winRight: win.right,
            strip: strips.get(clip.clipKey),
          }),
          missing: missing.has(clip.clipKey),
        };
      });
    },
    (a, b) =>
      sameList(a, b, (x, y) => x.id === y.id && x.x === y.x && x.w === y.w && x.shift === y.shift && x.selected === y.selected && x.chip === y.chip && sameTiles(x.tiles, y.tiles)),
  );

  /**
   * A dot on every cut of the base track that has room for one, in the order of the cuts.
   *
   * Two kinds of cut get none. The two beside the SELECTED base segment belong to its trim handles,
   * which stand on exactly those edges, and a dot under a handle would be a finger target on top of
   * another one. And a cut beside a segment drawn too narrow to carry it (see [dotFits]) - which
   * only happens far enough zoomed out that nobody is aiming at a cut.
   *
   * The compact timeline keeps them. The transition sheet is a compact sheet, and the dot being
   * dressed has to stay on screen above it, ringed, so it is clear which cut the sheet is about.
   * Except under a voiceover take: the voiceover sheet is compact too, and a dot tapped there would
   * shut that sheet under the take and stop it, from a timeline the customer is only watching go by.
   *
   * What the dot shows is what is STORED on the incoming clip, which is also what the sheet shows
   * as chosen. A transition on two clips too short to hold one plays as a cut until they are longer
   * again, and the store keeps it for exactly that reason, so the dot keeps saying it is there.
   */
  private readonly transitionDots = computedWith<TransitionDotView[]>(
    () => {
      const store = this.ctx.store;
      const slots = store.slots.value;
      if (slots.length < 2 || store.recordingFromMs.value !== null) return [];
      const pps = store.pps.value;
      const pad = this.pad.value;
      const shift = this.trimShift.value;
      const selection = store.selection.value;
      const selected = selection?.kind === 'clip' ? slots.findIndex(slot => slot.clip.id === selection.id) : -1;
      // Only ever set while the sheet is open: the store lets go of it as the sheet shuts.
      const openId = store.transitionTarget.value;
      const dots: TransitionDotView[] = [];
      for (let i = 1; i < slots.length; i++) {
        if (selected >= 0 && (i === selected || i === selected + 1)) continue;
        if (!dotFits(slots, i, pps)) continue;
        const clip = slots[i].clip;
        const preset = clip.transitionIn ? transitionPreset(clip.transitionIn.kind) : null;
        // Clips counted from one, the way the customer counts them: the cut in front of slot 1 is
        // between clip 1 and clip 2.
        const between = `between clip ${i} and clip ${i + 1}`;
        dots.push({
          id: clip.id,
          x: cutX(pad, slots[i].startMs, pps) + (shift && shift.trackId === null && i >= shift.index ? shift.px : 0),
          hit: dotHitWidth(slots, i, pps),
          label: preset ? `${preset.label} transition ${between}` : `Transition ${between}`,
          kind: preset?.id ?? null,
          open: openId === clip.id,
        });
      }
      return dots;
    },
    (a, b) => sameList(a, b, (x, y) => x.id === y.id && x.x === y.x && x.hit === y.hit && x.label === y.label && x.kind === y.kind && x.open === y.open),
  );

  /**
   * One row per extra video layer, nearest the base track first, each holding that layer's segments
   * at their real place on the output timeline - offset by the layer's own start, and cut where the
   * base track ends, because the base track's length is the length of the post and the render cuts
   * everything to it.
   *
   * A segment here selects and lifts exactly as one on the base track does: the same tap opens the
   * same tools, and the same long press carries it to another layer. What it has no handles for is
   * trimming, which stays the base track's - an extra layer has a `startMs` of its own and a left
   * trim there is a question about whether the layer moves with the cut or ripples inside it, which
   * is a drag of its own rather than a variation on this one.
   */
  private readonly trackRows = computedWith<TrackRowView[]>(
    () => {
      const store = this.ctx.store;
      // Compact is the slim arrangement above a sheet: the filmstrip, and nothing that is not needed
      // to keep one's place in the video.
      if (this.compactSig.value) return [];
      const tracks = store.videoTrackRows.value;
      if (!tracks.length) return [];
      const pps = store.pps.value;
      const pad = this.pad.value;
      const strips = store.filmstrips.value;
      const selection = store.selection.value;
      const win = this.renderWindow.value;
      const total = store.totalMs.value;
      const shift = this.trimShift.value;

      const missing = store.unreadable.value;
      return tracks.map(track => {
        const segments: TrackSegmentView[] = [];
        for (const slot of timelineSlots({ clips: track.clips })) {
          const startMs = track.startMs + slot.startMs;
          const durationMs = Math.min(slot.durationMs, total - startMs);
          if (durationMs <= 0) continue;
          const clip = slot.clip;
          const nudge = shift && shift.trackId === track.id && slot.index >= shift.index ? shift.px : 0;
          const x = pad + (startMs / 1000) * pps + nudge;
          segments.push({
            id: clip.id,
            x,
            w: Math.max(2, (durationMs / 1000) * pps),
            selected: selection?.kind === 'clip' && selection.id === clip.id,
            chip: durationChip(durationMs),
            tiles: segmentTiles({
              inMs: clip.inMs,
              // The cut above is in OUTPUT time; the strip is grided on SOURCE time, so it is the
              // trim the cut leaves that decides which tiles there are to draw.
              outMs: Math.min(clip.outMs, clip.inMs + durationMs * (clip.speed || 1)),
              speed: clip.speed,
              pps,
              tileW: TRACK2_H,
              segX: x,
              winLeft: win.left,
              winRight: win.right,
              strip: strips.get(clip.clipKey),
            }),
            missing: missing.has(clip.clipKey),
          });
        }
        return { id: track.id, segments };
      });
    },
    (a, b) =>
      sameList(
        a,
        b,
        (x, y) =>
          x.id === y.id &&
          sameList(x.segments, y.segments, (p, q) => p.id === q.id && p.x === q.x && p.w === q.w && p.selected === q.selected && p.chip === q.chip && sameTiles(p.tiles, q.tiles)),
      ),
  );

  /**
   * Where to draw the selected segment's trim handles, or null when there is nothing to trim or too
   * little of the segment is on screen to put a finger on.
   *
   * Each handle is held inside the viewport on ITS OWN side only - the left one never crosses to the
   * right, nor the right one to the left - so the two can neither swap nor stack, and a handle that
   * is pinned says so rather than pretending to be the real edge.
   *
   * Compared field by field, like the tile arrays: the body reads the whole manifest, so a volume
   * or opacity drag on the selected segment - or a sticker pinched on the stage - rebuilds this on
   * every frame, and a new object with the same two numbers in it would still repaint every tile.
   */
  private readonly trimHandles = computedWith<ClipHandlesView | null>(
    () => {
      const store = this.ctx.store;
      const selection = store.selection.value;
      if (selection?.kind !== 'clip') return null;
      const manifest = store.manifest.value;
      const trackId = trackIdOfClip(manifest, selection.id);
      if (trackId === undefined) return null;
      const pps = store.pps.value;
      const shift = this.trimShift.value;
      const nudged = (index: number): number => (shift && shift.trackId === trackId && index >= shift.index ? shift.px : 0);

      if (trackId === null) {
        const slots = store.slots.value;
        const slot = slots.find(s => s.clip.id === selection.id);
        if (!slot) return null;
        const x = this.pad.value + (slot.startMs / 1000) * pps + nudged(slot.index);
        // The width the segment is DRAWN with, gap included, not the width its duration is worth.
        // Every segment but the last gives [SEGMENT_GAP_PX] back to the cut after it, and an end
        // handle placed on the duration instead would stand that far past the border it holds.
        const full = (slot.durationMs / 1000) * pps;
        const last = slot.index === slots.length - 1;
        return { trackId, id: slot.clip.id, ...edgeHandles(x, Math.max(2, last ? full : full - SEGMENT_GAP_PX)) };
      }

      // A layer's segments are drawn with no gap between them and cut where the base track ends, so
      // their handles are placed on the width the row really drew - the same arithmetic `trackRows`
      // uses, for the same reason the base track's handles use the base track's.
      const track = findVideoTrack(manifest, trackId);
      const slot = track && timelineSlots({ clips: track.clips }).find(s => s.clip.id === selection.id);
      if (!track || !slot) return null;
      const startMs = track.startMs + slot.startMs;
      const durationMs = Math.min(slot.durationMs, store.totalMs.value - startMs);
      if (durationMs <= 0) return null;
      const x = this.pad.value + (startMs / 1000) * pps + nudged(slot.index);
      return { trackId, id: slot.clip.id, ...edgeHandles(x, Math.max(2, (durationMs / 1000) * pps)) };
    },
    (a, b) => a === b || (!!a && !!b && a.trackId === b.trackId && a.id === b.id && a.inX === b.inX && a.outX === b.outX),
  );

  /** The selected layer's two edge handles, on its own two edges. */
  private readonly layerHandles = computed<TrimHandlesView | null>(() => {
    const lane = this.layerLanes.value.find(l => l.selected);
    return lane ? { id: lane.id, ...edgeHandles(lane.x, lane.w) } : null;
  });

  /** The sound bar's, when it is selected. A looping track's end handle sets where the repeats stop. */
  private readonly musicHandles = computedWith<EdgeHandlesView | null>(
    () => {
      const music = this.musicLane.value;
      return music?.selected ? edgeHandles(music.x, music.w) : null;
    },
    (a, b) => a === b || (!!a && !!b && a.inX === b.inX && a.outX === b.outX),
  );

  /**
   * One row per track, in the order the tracks were made: a bar over every stretch of the post the
   * track's footage plays in, cut to the post, a strip along each bar's foot saying how sure the tracker
   * was there, and a marker on every spot worth a second look. A track none of whose footage is on the
   * post any more has nowhere to be drawn, and no row.
   *
   * Under a compact sheet only the Track sheet's own track keeps its row, as the zoom row stays under
   * the zoom sheet: the slim timeline has room for one row, and that is the one the sheet is about.
   *
   * Compared field by field, for the zoom bars' reason and one more: the store's `trackRows` is a new
   * array of new objects on every change to the post - every frame of a sticker pinched on the stage -
   * so the strips and the spots are worked out once per track ([stripOf], [spotsOf]), and a frame that
   * moved nothing here works out neither again and repaints nothing.
   */
  private readonly trackedRows = computedWith<TrackedRowView[]>(
    () => {
      const store = this.ctx.store;
      // Asked first in the slim timeline: `trackRows` works out every track's health and spots, and a
      // row that is not going to be drawn is no reason to have them worked out on every edit.
      const shown = this.compactSig.value ? (store.panel.value === 'track' ? store.trackShown.value : null) : undefined;
      if (shown === null) return [];
      const rows = shown ? store.trackRows.value.filter(row => row.track.id === shown.id) : store.trackRows.value;
      if (!rows.length) return [];
      const pps = store.pps.value;
      const pad = this.pad.value;
      const total = store.totalMs.value;
      const selection = store.selection.value;
      const views: TrackedRowView[] = [];
      for (const { track, stretches, health, followers, spots } of rows) {
        const bars: TrackedBarView[] = [];
        for (const stretch of stretches) {
          const on = stretchOnPost(stretch, total);
          if (!on) continue;
          const w = Math.max(MIN_ITEM_PX, ((on.endMs - on.startMs) / 1000) * pps);
          bars.push({
            x: pad + (on.startMs / 1000) * pps,
            w,
            startMs: on.startMs,
            endMs: on.endMs,
            strip: stripOf(track, health, on.fromMs, on.toMs),
            short: w < LANE_GLYPH_ONLY_PX,
          });
        }
        if (!bars.length) continue;
        const marks: TrackedSpotView[] = [];
        spotsOf(track).forEach((spot, i) => {
          const ms = spotOutputMs(spot, stretches);
          const bar = ms === null ? undefined : bars.find(b => ms >= b.startMs && ms <= b.endMs);
          if (ms === null || !bar) return;
          // Along the bar as it is DRAWN, which a bar floored at the narrowest item is wider than its
          // time: the marker stays on the part of the strip it marks.
          const along = bar.endMs > bar.startMs ? (ms - bar.startMs) / (bar.endMs - bar.startMs) : 0;
          marks.push({ id: `${track.id}#${i}`, trackId: track.id, ms, x: bar.x + along * bar.w, lost: spot.lost, label: spotLabel(ms) });
        });
        const selected = selection?.kind === 'track' && selection.id === track.id;
        views.push({
          id: track.id,
          hue: trackHue(track.hue),
          name: track.name,
          pinned: followers > 0 ? `${followers} pinned` : null,
          look: track.look ? TRACK_LOOK_NAMES[track.look.kind].icon : null,
          selected,
          label: trackedRowLabel(track.name, spots, selected),
          version: pathVersion(track),
          bars,
          spots: marks,
        });
      }
      return views;
    },
    (a, b) =>
      sameList(
        a,
        b,
        (x, y) =>
          x.id === y.id &&
          x.hue === y.hue &&
          x.name === y.name &&
          x.pinned === y.pinned &&
          x.look === y.look &&
          x.selected === y.selected &&
          x.label === y.label &&
          x.version === y.version &&
          sameList(x.bars, y.bars, (p, q) => p.x === q.x && p.w === q.w && p.strip === q.strip && p.short === q.short) &&
          sameList(x.spots, y.spots, (p, q) => p.id === q.id && p.ms === q.ms && p.x === q.x && p.lost === q.lost && p.label === q.label),
      ),
  );

  /**
   * The row a run that makes a NEW track fills in while it goes, under the name and in the colour the
   * track will land with (see [nextTrackLook]), over the stretch the run follows - which is where the
   * row it lands as will be.
   *
   * Where the stretch is, and nothing of how far the run has got. A run reports every percent, and a
   * render that read that would repaint the whole timeline a hundred times a run while the tracker and
   * the preview fight for the thread; the fill is sized from [trackRunFill] by an effect instead, the
   * way the take being recorded grows.
   */
  private readonly trackRunRow = computedWith<TrackRunRowView | null>(
    () => {
      const store = this.ctx.store;
      const run = store.trackRun.value;
      if (!run || run.mode !== 'new') return null;
      const span = this.runSpan(run);
      if (!span) return null;
      const pps = store.pps.value;
      const look = nextTrackLook(store.tracks.value, !!run.face);
      const w = Math.max(MIN_ITEM_PX, ((span.endMs - span.startMs) / 1000) * pps);
      return { x: this.pad.value + (span.startMs / 1000) * pps, w, ...span, name: look.name, hue: trackHue(look.hue), short: w < LANE_GLYPH_ONLY_PX };
    },
    (a, b) =>
      a === b ||
      (!!a &&
        !!b &&
        a.x === b.x &&
        a.w === b.w &&
        a.startMs === b.startMs &&
        a.endMs === b.endMs &&
        a.anchorMs === b.anchorMs &&
        a.name === b.name &&
        a.hue === b.hue &&
        a.short === b.short),
  );

  /** How much of the run's row is filled, as fractions of it. Only the effect that sizes the fill reads this; see [trackRunRow]. */
  private readonly trackRunFill = computed<{ from: number; to: number } | null>(() => {
    const row = this.trackRunRow.value;
    const run = this.ctx.store.trackRun.value;
    return row && run ? runFill(row.startMs, row.endMs, row.anchorMs, run.progress) : null;
  });

  /**
   * The stretch of the post a run follows the thing through, output ms, with the frame the box was put
   * on inside it - the store's own choice in `startTracking`, read back from the segment and the layer
   * the run names: the whole segment, its transition tail included, where the clip plays on under the
   * next one's dissolve; or for a run from a layer, the layer's time on screen inside it. Cut to the
   * post. Null once the segment is gone.
   */
  private runSpan(run: TrackRunView): { startMs: number; endMs: number; anchorMs: number } | null {
    const store = this.ctx.store;
    const m = store.manifest.value;
    const total = store.totalMs.value;
    const laneId = trackIdOfClip(m, run.clipId);
    if (laneId === undefined) return null;
    const lane = laneId === null ? null : findVideoTrack(m, laneId);
    const slot = (lane ? timelineSlots({ clips: lane.clips }) : store.slots.value).find(s => s.clip.id === run.clipId);
    if (!slot) return null;
    let startMs = (lane?.startMs ?? 0) + slot.startMs;
    let endMs = startMs + Math.max(0, slot.durationMs) + slot.tailMs;
    const layer = run.overlayId ? findOverlay(m, run.overlayId) : null;
    if (layer) {
      const shown = overlayWireWindow(layer, total);
      startMs = Math.max(startMs, shown.startMs);
      endMs = Math.min(endMs, shown.endMs);
    }
    const anchorMs = run.outputMs;
    startMs = Math.max(0, Math.min(startMs, anchorMs));
    endMs = Math.min(total, Math.max(endMs, anchorMs));
    return endMs > startMs ? { startMs, endMs, anchorMs } : null;
  }

  /** One lane per layer, FRONT-MOST FIRST: the top lane is the layer drawn on top. */
  private readonly layerLanes = computedWith<LayerLaneView[]>(
    () => {
      const store = this.ctx.store;
      const m = store.manifest.value;
      const total = store.totalMs.value;
      const pps = store.pps.value;
      const pad = this.pad.value;
      const selection = store.selection.value;
      const lanes: LayerLaneView[] = [];
      for (let i = m.overlays.length - 1; i >= 0; i--) {
        const overlay = m.overlays[i];
        const start = Math.min(overlay.startMs, total);
        const end = Math.max(start, overlayEndMs(overlay, total));
        // The in and the out as they PLAY - squeezed when the layer is too short for both - over the
        // window the render compiles them against, so the fade drawn is the move exported. The
        // zoom bars' geometry, because a lane is the same bar: the same x and width, ramps and all.
        const wire = overlayWireWindow(overlay, total);
        const spans = overlay.animation ? overlayAnimationSpans(overlay.animation, wire.endMs - wire.startMs) : null;
        // Effects never follow; a follow whose track the post no longer has is no follow.
        const followed = overlay.kind === 'effect' ? null : followedTrack(m, overlay);
        lanes.push({
          id: overlay.id,
          kind: overlay.kind,
          ...zoomBar({ startMs: start, endMs: end, rampInMs: spans?.inMs ?? 0, rampOutMs: spans?.outMs ?? 0 }, pps, pad),
          selected: selection?.kind === 'overlay' && selection.id === overlay.id,
          follow: followed ? trackHue(followed.track.hue) : null,
          behind: overlay.behind === true && overlay.kind !== 'effect' && store.canPutBehind.value,
          ...this.laneContent(overlay),
        });
      }
      return lanes;
    },
    (a, b) =>
      sameList(
        a,
        b,
        (x, y) =>
          x.id === y.id &&
          x.x === y.x &&
          x.w === y.w &&
          x.rampInPx === y.rampInPx &&
          x.rampOutPx === y.rampOutPx &&
          x.selected === y.selected &&
          x.label === y.label &&
          x.emoji === y.emoji &&
          x.image === y.image &&
          x.follow === y.follow &&
          x.behind === y.behind,
      ),
  );

  /*
   * Compared field by field for the same reason as `trimHandles`: `music` is a field of the manifest,
   * so any live write anywhere - a sticker pinched on the stage - rebuilds this, and the sound bar is
   * on screen whenever the timeline is at full height.
   */
  private readonly musicLane = computedWith<MusicLaneView | null>(
    () => {
      const store = this.ctx.store;
      const music = store.manifest.value.music;
      if (!music) return null;
      const pps = store.pps.value;
      const { startMs, endMs } = musicWindow(music, store.totalMs.value);
      return {
        x: this.pad.value + (startMs / 1000) * pps,
        w: Math.max(MIN_ITEM_PX, ((endMs - startMs) / 1000) * pps),
        label: music.fileName || 'Sound',
        selected: store.selection.value?.kind === 'music',
      };
    },
    (a, b) => a === b || (!!a && !!b && a.x === b.x && a.w === b.w && a.label === b.label && a.selected === b.selected),
  );

  private readonly audioLanes = computedWith<AudioLaneView[]>(
    () => {
      const store = this.ctx.store;
      const pps = store.pps.value;
      const pad = this.pad.value;
      const total = store.totalMs.value;
      const selected = store.selection.value;
      return (store.manifest.value.audioTracks ?? []).map(track => ({
        id: track.id,
        clips: track.clips.map(clip => {
          const { startMs, endMs } = musicWindow(clip, total);
          return {
            id: clip.id,
            x: pad + (startMs / 1000) * pps,
            w: Math.max(MIN_ITEM_PX, ((endMs - startMs) / 1000) * pps),
            label: clip.fileName || 'Audio',
            selected: selected?.kind === 'audio' && selected.id === clip.id,
          };
        }),
      }));
    },
    (a, b) =>
      sameList(
        a,
        b,
        (x, y) =>
          x.id === y.id &&
          sameList(x.clips, y.clips, (one, two) => one.id === two.id && one.x === two.x && one.w === two.w && one.label === two.label && one.selected === two.selected),
      ),
  );

  /** TikTok's "Add sound" bar runs the length of the video, but never shorter than its label. */
  private readonly addSoundWidth = computed(() => Math.max(160, this.totalPx.value));

  private readonly voiceLane = computedWith<VoiceLaneView[]>(
    () => {
      const store = this.ctx.store;
      const pps = store.pps.value;
      const pad = this.pad.value;
      const selection = store.selection.value;
      return store.manifest.value.voiceovers.map(take => ({
        id: take.id,
        x: pad + (take.startMs / 1000) * pps,
        w: Math.max(MIN_ITEM_PX, (take.durationMs / 1000) * pps),
        selected: selection?.kind === 'voice' && selection.id === take.id,
      }));
    },
    (a, b) => sameList(a, b, (x, y) => x.id === y.id && x.x === y.x && x.w === y.w && x.selected === y.selected),
  );

  /*
   * ------------------------------------------------------------------------------------------
   * The waveforms.
   *
   * Each is a pair: a KEY that is cheap to compute and a PICTURE that is not. The key is a plain
   * string, so a computed holding one only wakes its dependents when the string actually changes -
   * and the picture, which depends on nothing else, is simply not rebuilt on the frames where it
   * would come out the same.
   *
   * That split is load-bearing rather than tidy. The timeline re-renders on every frame of every
   * gesture anywhere in the editor - a pinch on a sticker, an opacity drag, the playhead during a
   * voiceover - and `computedWith` cannot help here the way it helps the tile arrays, because it
   * runs its body first and compares afterwards. Building a few hundred bars and a path string to
   * discover they were identical is exactly the work worth not doing.
   * ------------------------------------------------------------------------------------------
   */

  private readonly musicWaveKey = computed<string | null>(() => {
    const store = this.ctx.store;
    const music = store.manifest.value.music;
    const lane = this.musicLane.value;
    if (!music || !lane) return null;
    // Absent is "not measured yet" and null is "nothing to draw"; neither is a picture.
    const wave = store.waveforms.value.get(music.uri);
    if (!wave) return null;
    const win = this.renderWindow.value;
    return [
      music.uri,
      music.inMs,
      music.outMs,
      music.phaseMs ?? 0,
      music.startMs,
      music.endMs,
      music.loop ? 1 : 0,
      music.sourceDurationMs,
      music.speed ?? 1,
      store.totalMs.value,
      store.pps.value,
      // Everything the build reads off the measurement, so a key can never outlive its picture.
      wave.peaks.length,
      wave.max,
      wave.durationMs,
      Math.round(this.pad.value),
      Math.round(win.left),
      Math.round(win.right),
      Math.round(lane.x),
      Math.round(lane.w),
    ].join('|');
  });

  private readonly musicWave = computed<WaveView | null>(() => {
    if (this.musicWaveKey.value === null) return null;
    // Untracked because the key above already names every input: subscribing again here would
    // undo the memo by waking this computed on signals the key has decided do not matter.
    return untracked(() => {
      const store = this.ctx.store;
      const music = store.manifest.value.music;
      const lane = this.musicLane.value;
      const wave = music && store.waveforms.value.get(music.uri);
      if (!music || !lane || !wave) return null;

      const totalMs = store.totalMs.value;
      const section = musicSectionMs(music);
      const win = this.renderWindow.value;
      const { startMs, endMs } = musicWindow(music, totalMs);
      // How much of the FILE is heard: the time on the post at the sound's speed.
      const heardMs = Math.max(0, endMs - startMs) * musicSpeed(music);
      const repeats = music.loop && section > 0;
      const source: WaveSource = {
        at: outputMs => musicSourceMsAt(music, outputMs, totalMs),
        /*
         * Where the sound actually stops, which is rarely where the trim does.
         *
         * A track longer than the post is cut off by the post; a repeating one is cut off partway
         * through whichever pass the post ends in, so the last bar reads to that point inside the
         * section and not to the section's end. `heardMs % section` of 0 means the post ended
         * exactly on a join, and the pass that finished there ran the whole way.
         */
        endsAtMs: music.inMs + (repeats ? (musicPhaseMs(music) + heardMs) % section || section : musicPhaseMs(music) + heardMs),
        // A track that repeats shows the same stretch of itself several times over, and the bar
        // that straddles the join hears the end of one pass and the start of the next.
        repeat: repeats ? { fromMs: music.inMs, toMs: music.inMs + section } : null,
      };
      return waveView({
        wave,
        source,
        pps: store.pps.value,
        itemStartMs: startMs,
        itemX: lane.x,
        itemW: lane.w,
        winLeft: win.left,
        winRight: win.right,
      });
    });
  });

  private readonly audioWaveKey = computed<string | null>(() => {
    const tracks = this.ctx.store.manifest.value.audioTracks ?? [];
    if (!tracks.length) return null;
    const store = this.ctx.store;
    const win = this.renderWindow.value;
    const parts: (string | number)[] = [store.totalMs.value, store.pps.value, Math.round(this.pad.value), Math.round(win.left), Math.round(win.right)];
    for (const track of tracks)
      for (const clip of track.clips) {
        const wave = store.waveforms.value.get(clip.uri);
        parts.push(clip.id, clip.uri, clip.inMs, clip.outMs, clip.phaseMs ?? 0, clip.startMs, clip.endMs, clip.loop ? 1 : 0, clip.sourceDurationMs, clip.speed ?? 1);
        parts.push(wave ? `${wave.peaks.length}/${wave.max}/${wave.durationMs}` : '');
      }
    return parts.join('|');
  });

  private readonly audioWaves = computed<ReadonlyMap<string, WaveView>>(() => {
    if (this.audioWaveKey.value === null) return EMPTY_WAVES;
    return untracked(() => {
      const store = this.ctx.store;
      const tracks = store.manifest.value.audioTracks ?? [];
      const lanes = new Map(this.audioLanes.value.flatMap(lane => lane.clips.map(clip => [clip.id, clip] as const)));
      const win = this.renderWindow.value;
      const totalMs = store.totalMs.value;
      const built = new Map<string, WaveView>();
      for (const track of tracks)
        for (const clip of track.clips) {
          const lane = lanes.get(clip.id);
          const wave = store.waveforms.value.get(clip.uri);
          if (!lane || !wave) continue;
          const section = musicSectionMs(clip);
          const { startMs, endMs } = musicWindow(clip, totalMs);
          // How much of the FILE is heard, as the music's is above.
          const heardMs = Math.max(0, endMs - startMs) * musicSpeed(clip);
          const repeats = clip.loop && section > 0;
          const source: WaveSource = {
            at: outputMs => musicSourceMsAt(clip, outputMs, totalMs),
            endsAtMs: clip.inMs + (repeats ? (musicPhaseMs(clip) + heardMs) % section || section : musicPhaseMs(clip) + heardMs),
            repeat: repeats ? { fromMs: clip.inMs, toMs: clip.inMs + section } : null,
          };
          const view = waveView({ wave, source, pps: store.pps.value, itemStartMs: startMs, itemX: lane.x, itemW: lane.w, winLeft: win.left, winRight: win.right });
          if (view) built.set(clip.id, view);
        }
      return built.size ? built : EMPTY_WAVES;
    });
  });

  private readonly clipWaveKeySig = computed<string | null>(() => {
    const store = this.ctx.store;
    const slots = store.slots.value;
    if (!slots.length) return null;
    const waves = store.waveforms.value;
    const win = this.renderWindow.value;
    const parts: (string | number)[] = [store.pps.value, Math.round(this.pad.value), Math.round(win.left), Math.round(win.right)];
    // The speaker on the video row turns EVERY clip's own sound off in one go.
    parts.push(store.manifest.value.originalMuted ? 'muted' : 'heard');
    const shift = this.trimShift.value;
    parts.push(shift ? `${shift.trackId}/${shift.index}/${Math.round(shift.px)}` : '');
    for (const slot of slots) {
      const clip = slot.clip;
      const wave = waves.get(clipWaveKey(clip.clipKey));
      /*
       * Whether the clip is heard is in the key because it decides whether there is a picture at
       * all. A clip whose sound is turned off is a clip with nothing to draw, and the moment the
       * customer turns it back up the bars have to come back - which they only can if the key
       * they are memoised against noticed the difference.
       *
       * Heard or silent, and not the level itself: the bars are drawn against the measurement's own
       * loudest peak, so their shape never depends on the volume, and a key carrying the raw level
       * rebuilt every clip's picture - and repainted every tile - on each step of a Volume drag.
       * This is exactly the test `clipWaves` makes below.
       */
      parts.push(
        clip.id,
        clip.clipKey,
        clip.inMs,
        clip.outMs,
        clip.speed,
        clip.muted || clip.volume <= 0 ? 0 : 1,
        slot.startMs,
        slot.durationMs,
        wave ? `${wave.peaks.length}/${wave.max}/${wave.durationMs}` : '',
      );
    }
    return parts.join('|');
  });

  /** One picture per segment, by segment id. A clip with its sound off has no entry at all. */
  private readonly clipWaves = computed<ReadonlyMap<string, WaveView>>(() => {
    if (this.clipWaveKeySig.value === null) return EMPTY_WAVES;
    return untracked(() => {
      const store = this.ctx.store;
      const waves = store.waveforms.value;
      const win = this.renderWindow.value;
      const pps = store.pps.value;
      const pad = this.pad.value;
      const shift = this.trimShift.value;
      /*
       * Silenced means no picture, and there are two ways to silence a clip.
       *
       * `originalMuted` is the speaker beside the video row and turns the lot off at once;
       * `muted`/`volume` are this one clip's own, which the Volume sheet sets together - turning a
       * clip down to zero mutes it in the same write. Either way there is nothing left to draw.
       */
      if (store.manifest.value.originalMuted) return EMPTY_WAVES;

      const built = new Map<string, WaveView>();
      this.ctx.store.slots.value.forEach((slot, i) => {
        const clip = slot.clip;
        if (clip.muted || clip.volume <= 0) return;
        const wave = waves.get(clipWaveKey(clip.clipKey));
        if (!wave) return;

        const speed = clip.speed || 1;
        const nudge = shift && shift.trackId === null && i >= shift.index ? shift.px : 0;
        const view = waveView({
          wave,
          source: {
            /*
             * Output time into the SOURCE, through the trim and the speed together. A clip at 2x
             * covers twice as much of the file per second on the screen, which is exactly what the
             * filmstrip's own tiles do - the picture and the sound have to agree about where in
             * the file they are.
             */
            at: outputMs => {
              const into = (outputMs - slot.startMs) * speed;
              return into >= 0 && clip.inMs + into < clip.outMs ? clip.inMs + into : null;
            },
            endsAtMs: clip.outMs,
            repeat: null,
          },
          pps,
          itemStartMs: slot.startMs,
          itemX: pad + (slot.startMs / 1000) * pps + nudge,
          itemW: Math.max(2, (slot.durationMs / 1000) * pps),
          winLeft: win.left,
          winRight: win.right,
        });
        if (view) built.set(clip.id, view);
      });
      // The shared empty map when nothing was drawn, so a post with no measured sound hands back
      // the same reference whenever the key moves and does not repaint the tiles for nothing.
      return built.size ? built : EMPTY_WAVES;
    });
  });

  private readonly voiceWaveKey = computed<string | null>(() => {
    const store = this.ctx.store;
    const lanes = this.voiceLane.value;
    if (!lanes.length) return null;
    const takes = store.manifest.value.voiceovers;
    const waves = store.waveforms.value;
    const win = this.renderWindow.value;
    const parts: (string | number)[] = [store.pps.value, Math.round(this.pad.value), Math.round(win.left), Math.round(win.right)];
    for (const take of takes) {
      const wave = waves.get(take.uri);
      // The URI as well as the id: a take re-recorded in place keeps both its id and its length,
      // and a key that could not tell the two files apart would leave the old picture on screen.
      parts.push(take.id, take.uri, take.startMs, take.durationMs, wave ? `${wave.peaks.length}/${wave.max}/${wave.durationMs}` : '');
    }
    for (const lane of lanes) parts.push(Math.round(lane.x), Math.round(lane.w));
    return parts.join('|');
  });

  /** One picture per take, by take id. A take still being measured simply has no entry. */
  private readonly voiceWaves = computed<ReadonlyMap<string, WaveView>>(() => {
    if (this.voiceWaveKey.value === null) return EMPTY_WAVES;
    return untracked(() => {
      const store = this.ctx.store;
      const waves = store.waveforms.value;
      const win = this.renderWindow.value;
      const pps = store.pps.value;
      const byId = new Map(this.voiceLane.value.map(lane => [lane.id, lane] as const));

      const built = new Map<string, WaveView>();
      for (const take of store.manifest.value.voiceovers) {
        const lane = byId.get(take.id);
        const wave = waves.get(take.uri);
        if (!lane || !wave) continue;
        // A take is a plain stretch of a recording laid down once: no trim, no repeat, so output
        // time and source time differ only by where the take starts.
        const source: WaveSource = {
          at: outputMs => {
            const into = outputMs - take.startMs;
            return into >= 0 && into < take.durationMs ? into : null;
          },
          endsAtMs: take.durationMs,
          repeat: null,
        };
        const view = waveView({ wave, source, pps, itemStartMs: take.startMs, itemX: lane.x, itemW: lane.w, winLeft: win.left, winRight: win.right });
        if (view) built.set(take.id, view);
      }
      return built;
    });
  });

  /**
   * The take being recorded, growing from where it started to the playhead.
   *
   * Only an effect reads this, never the render: it follows the playhead, which is written thirty
   * times a second for the whole of a take, and a render that read it repainted every tile and lane
   * on each of those writes while the recorder and the preview were both fighting for the thread.
   * The render draws the bar from `recordingX`, and its width is written onto the element directly
   * by `keepRecording` and the effect in `startEffects`.
   */
  private readonly recording = computed(() => {
    const store = this.ctx.store;
    const from = store.recordingFromMs.value;
    if (from === null) return null;
    const pps = store.pps.value;
    const to = Math.max(from, store.playheadMs.value);
    return { x: this.pad.value + (from / 1000) * pps, w: Math.max(MIN_ITEM_PX, ((to - from) / 1000) * pps) };
  });

  /** Where the take being recorded starts, content px - the same `x` as above, without the playhead. */
  private readonly recordingX = computed<number | null>(() => {
    const from = this.ctx.store.recordingFromMs.value;
    return from === null ? null : this.pad.value + (from / 1000) * this.ctx.store.pps.value;
  });

  private readonly showVoiceLane = computed(() => {
    const store = this.ctx.store;
    const any = store.manifest.value.voiceovers.length > 0 || store.recordingFromMs.value !== null;
    return any && (!this.compactSig.value || store.panel.value === 'voiceover');
  });

  private readonly showLanes = computed(() => !this.compactSig.value || this.showVoiceLane.value || this.showAfxRow.value);

  /**
   * The zooms' bars, from the slots the camera compiler plays, so the ramps drawn are the ramps
   * rendered. Compared element by element: the store's `zooms` is a new array on every frame of a
   * box drag on the preview, and only what the bar draws may wake the render.
   */
  private readonly zoomBars = computedWith<ZoomBarView[]>(
    () => {
      const store = this.ctx.store;
      const zooms = store.zooms.value;
      if (!zooms.length) return [];
      const pps = store.pps.value;
      const pad = this.pad.value;
      const selection = store.selection.value;
      const byId = new Map(zooms.map(zoom => [zoom.id, zoom]));
      const tracks = store.tracks.value;
      return zoomSlots(zooms, store.totalMs.value).map(slot => {
        const selected = selection?.kind === 'zoom' && selection.id === slot.id;
        const zoom = byId.get(slot.id);
        const scale = zoom?.scale ?? 1;
        // Only a track the post has: a zoom whose track was taken off holds its own area, and says its level.
        const framing = zoom?.follow && tracks.some(track => track.id === zoom.follow!.trackId) ? ZOOM_FRAMING_LABELS[zoom.follow.framing] : null;
        if (framing) {
          const name = `Follow cam, ${framing}`;
          return { id: slot.id, ...zoomBar(slot, pps, pad), selected, follows: true, text: framing, label: selected ? `${name}, selected` : name };
        }
        return { id: slot.id, ...zoomBar(slot, pps, pad), selected, follows: false, text: `${scale.toFixed(1)}x`, label: zoomBarLabel(scale, selected) };
      });
    },
    (a, b) =>
      sameList(
        a,
        b,
        (x, y) =>
          x.id === y.id &&
          x.x === y.x &&
          x.w === y.w &&
          x.rampInPx === y.rampInPx &&
          x.rampOutPx === y.rampOutPx &&
          x.selected === y.selected &&
          x.follows === y.follows &&
          x.label === y.label,
      ),
  );

  /** The selected zoom's two edge handles. */
  private readonly zoomHandles = computed<TrimHandlesView | null>(() => {
    const bar = this.zoomBars.value.find(b => b.selected);
    return bar ? { id: bar.id, ...edgeHandles(bar.x, bar.w) } : null;
  });

  /**
   * The zoom row sits with the base track, straight under the filmstrip - not among the lanes, which
   * compact mode hides - so it is still on screen while the zoom's own sheet is open. In compact mode
   * it is shown only for that sheet: the slim timeline over any other sheet has no height to spare
   * for it.
   */
  private readonly showZoomRow = computed(() => this.zoomBars.value.length > 0 && (!this.compactSig.value || this.ctx.store.panel.value === 'zoom'));

  /**
   * The audio effect layers' bars, a lane each, the top of the stack first - as the picture layers'
   * lanes run, front-most first - so the lane above works on what the lanes under it made. Compared
   * element by element, for the zoom bars' reason - a drag rewrites the layer on every frame.
   */
  private readonly afxBars = computedWith<AudioEffectBarView[]>(
    () => {
      const store = this.ctx.store;
      const layers = store.audioEffects.value;
      if (!layers.length) return [];
      const pps = store.pps.value;
      const pad = this.pad.value;
      const total = store.totalMs.value;
      const selection = store.selection.value;
      return layers
        .filter(layer => layer.startMs < total)
        .map(layer => {
          const preset = soundEffectPreset(layer.effect);
          const text = preset?.label ?? layer.effect;
          const selected = selection?.kind === 'audioEffect' && selection.id === layer.id;
          const bar = zoomBar({ startMs: layer.startMs, endMs: Math.min(layer.endMs, total), rampInMs: 0, rampOutMs: 0 }, pps, pad);
          return {
            id: layer.id,
            x: bar.x,
            w: bar.w,
            selected,
            icon: SOUND_EFFECT_ICONS[layer.effect] ?? 'sparkles-outline',
            text,
            label: selected ? `${text} effect, selected` : `${text} effect`,
          };
        })
        .reverse();
    },
    (a, b) => sameList(a, b, (x, y) => x.id === y.id && x.x === y.x && x.w === y.w && x.selected === y.selected && x.text === y.text),
  );

  /** The selected audio effect layer's two edge handles. */
  private readonly afxHandles = computed<TrimHandlesView | null>(() => {
    const bar = this.afxBars.value.find(b => b.selected);
    return bar ? { id: bar.id, ...edgeHandles(bar.x, bar.w) } : null;
  });

  /**
   * The audio effects' lanes sit with the others, over the sounds they change. In the slim timeline the
   * selected layer's lane stays while the Audio effects sheet is open, as the zoom row stays under the
   * zoom sheet, so the layer being changed is on screen; the rest are not, for the room.
   */
  private readonly showAfxRow = computed(() => this.afxBars.value.length > 0 && (!this.compactSig.value || this.ctx.store.panel.value === 'audioEffects'));

  /**
   * The speaker's state on its own, rather than read off the manifest in the render. The render is
   * the whole of this component's dependency tracking, and a read of `manifest` there would repaint
   * every tile on every frame of a gesture anywhere else in the editor.
   */
  private readonly originalMuted = computed(() => this.ctx.store.manifest.value.originalMuted);

  /* -- reordering -------------------------------------------------------------------------- */

  private readonly clipReorder = signal<ClipReorderView | null>(null);

  /** The other segments' thumbnails, each in the slot it would take if the lifted one landed now. */
  private readonly reorderSlots = computedWith<(ClipReorderView['thumbs'][number] & { x: number })[]>(
    () => {
      const r = this.clipReorder.value;
      if (!r) return [];
      return r.thumbs.filter(thumb => thumb.id !== r.id).map((thumb, i) => ({ ...thumb, x: (i < r.to ? i : i + 1) * r.pitch }));
    },
    (a, b) => sameList(a, b, (x, y) => x.id === y.id && x.url === y.url && x.label === y.label && x.wave === y.wave && x.x === y.x),
  );

  /** The lane held up and moving through its stack: a picture layer's, or an audio effect layer's. */
  private readonly layerReorder = signal<{ media: LayerReorderDrag['media']; id: string; from: number; to: number } | null>(null);

  /* -- gesture state (plain fields: read and written per frame) ------------------------------ */

  private press: Press | null = null;
  private drag: TimelineDrag | null = null;
  private pinch: PinchState | null = null;
  /**
   * When a pointer last let go of the timeline, or the browser took it for a scroll, or a key
   * opened a dot: the moment after which a click on a dot is the browser's echo of a press that
   * has already been answered. See [onDotClick].
   */
  private pressEndedAt = -Infinity;
  /**
   * When the pointer path last took a press on "Add sound" for a tap, which is what lets the click
   * that follows it open the Sound sheet. See [onAddSoundClick].
   */
  private soundTapAt = -Infinity;
  /**
   * The identifiers of the touches that went down on the timeline. `event.touches` counts EVERY
   * finger on the screen, and a finger resting on the preview or on an open sheet is not ours: it
   * must neither start a pinch here nor hold the timeline waiting for a lift it will never hear.
   */
  private readonly ourTouches = new Set<number>();
  /**
   * The nodes those touches began on, each listening for its own end. A touch's end is dispatched to
   * the node it started on, and a lane item that re-renders mid-gesture takes that node out of the
   * document - where the event reaches no listener of ours and the flags below would stay set.
   */
  private readonly touchTargets = new Set<HTMLElement>();
  /** A finger is on the timeline. */
  private touching = false;
  /** When a fling's scroll last ran, so the press that stops the fling can be told from a tap. */
  private flingAt = 0;
  /** The customer's own scroll (or its fling) is live, so scroll events are seeks. */
  private userScrollActive = false;
  /** Set while a drag owns the finger: touchmove's default (a native scroll) is refused. */
  private blockTouchScroll = false;
  private scrollX = 0;
  private laneY = 0;
  private revealedKey = '';

  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private tickRaf = 0;
  private seekRaf = 0;
  private pendingSeekMs: number | null = null;
  private pinchRaf = 0;
  private followRaf = 0;
  private inertiaRaf = 0;
  private unbind: (() => void) | null = null;
  private stopFollowEffect: (() => void) | null = null;
  private stopPlayingEffect: (() => void) | null = null;
  private stopRecordingEffect: (() => void) | null = null;
  private stopRunFillEffect: (() => void) | null = null;

  /* -- the elements -------------------------------------------------------------------------- */

  /*
   * One stable function per element rather than a fresh arrow per render: a new value is a changed
   * value to Stencil, and every ref would run again on every repaint. Three of the elements are
   * behind a condition, and Stencil calls a ref with null on the way out, so each one clears what it
   * held.
   */
  private tlEl?: HTMLDivElement;
  private scrollerEl?: HTMLDivElement;
  private contentEl?: HTMLDivElement;
  private rowsEl?: HTMLDivElement;
  private lanesEl?: HTMLDivElement;
  private reorderEl?: HTMLDivElement;
  private addLayerEl?: HTMLDivElement;

  private readonly keepTl = (el?: HTMLDivElement | null) => {
    this.tlEl = el ?? undefined;
  };
  private readonly keepScroller = (el?: HTMLDivElement | null) => {
    this.scrollerEl = el ?? undefined;
  };
  private readonly keepContent = (el?: HTMLDivElement | null) => {
    this.contentEl = el ?? undefined;
  };
  private readonly keepRows = (el?: HTMLDivElement | null) => {
    this.rowsEl = el ?? undefined;
  };
  private readonly keepLanes = (el?: HTMLDivElement | null) => {
    this.lanesEl = el ?? undefined;
  };
  private readonly keepReorder = (el?: HTMLDivElement | null) => {
    this.reorderEl = el ?? undefined;
  };
  /*
   * The add button's layer goes while a segment is lifted, and the one made when the lift ends has to
   * start out where the base track is - which is wherever the rows have been panned to. Its place
   * along the timeline is written by `componentDidRender`, straight after the patch that made it.
   */
  private readonly keepAddLayer = (el?: HTMLDivElement | null) => {
    this.addLayerEl = el ?? undefined;
    if (el) panAddLayer(el, this.laneY);
  };

  /*
   * The bar of the take being recorded. Its width is not in the render - see `recording` - so a new
   * element gets it here, the moment it is made: the effect that keeps it growing only runs when the
   * playhead moves, and a bar made between two writes would otherwise start out with no width.
   */
  private recordingEl?: HTMLDivElement;
  private readonly keepRecording = (el?: HTMLDivElement | null) => {
    this.recordingEl = el ?? undefined;
    if (el) this.sizeRecording(untracked(() => this.recording.value));
  };

  private sizeRecording(recording: { w: number } | null): void {
    if (recording && this.recordingEl) this.recordingEl.style.width = `${recording.w}px`;
  }

  /*
   * The fill of the row a run is making a new track on. How far it reaches is not in the render - see
   * `trackRunRow` - so a new element gets it here, the moment it is made, as the take's bar does.
   */
  private runFillEl?: HTMLSpanElement;
  private readonly keepRunFill = (el?: HTMLSpanElement | null) => {
    this.runFillEl = el ?? undefined;
    if (el) this.sizeRunFill(untracked(() => this.trackRunFill.value));
  };

  /** In percent of the bar, so a zoom mid-run - which draws the bar again at its new width - leaves the fill where it was. */
  private sizeRunFill(fill: { from: number; to: number } | null): void {
    const el = this.runFillEl;
    if (!el || !fill) return;
    el.style.left = `${Math.round(fill.from * 100_000) / 1000}%`;
    el.style.width = `${Math.round((fill.to - fill.from) * 100_000) / 1000}%`;
  }

  /* ========================================================================================= */
  /* Lifecycle                                                                                 */
  /* ========================================================================================= */

  connectedCallback() {
    this.startEffects();
    // Stencil does not render an element again when one that has already loaded is put back into
    // the document, so a re-attach would otherwise come back with its listeners gone.
    this.ensureBound();
    this.countAsWaveformViewer(this.ctx.store);
  }

  componentWillLoad() {
    this.compactSig.value = this.compact;
  }

  componentDidRender() {
    this.ensureBound();
    this.clampLanes();
    // A repaint that changed the length of the video, the zoom, or the width of the screen moves
    // the end the add button follows without any scroll having happened.
    this.placeAdd(this.scrollX);
  }

  disconnectedCallback() {
    this.teardown();
    this.watcher.stop();
    this.countAsWaveformViewer(null);
  }

  /**
   * Counts this timeline in the store's `waveformViewers` while it is in the document - it draws the
   * waveforms, and nothing measures them for a post nobody is looking at them in - and out again when
   * it leaves. The store counted in is remembered, so it is the one counted out.
   */
  private countAsWaveformViewer(store: EditorStore | null): void {
    if (store === this.waveformStore) return;
    const leaving = this.waveformStore;
    if (leaving) leaving.waveformViewers.value = Math.max(0, leaving.waveformViewers.value - 1);
    this.waveformStore = store;
    if (store) store.waveformViewers.value += 1;
  }

  /**
   * The effects that cannot be a render hook, created here and dropped on the way out.
   *
   * No body writes to the store while the store is part way through a change of its own, which is
   * what would make them `deferredEffect` instead: the first only scrolls, the second only runs
   * when the player starts or stops, and the last two only size the bar of a take being recorded
   * and the fill of the row a run is making.
   */
  private startEffects(): void {
    const store = this.ctx.store;

    // The store's playhead moved while nobody is scrolling: bring it under the centre line. This
    // reads `playheadMs`, which the render does not, so it cannot be a render hook - playback, undo
    // and a sheet that moves the playhead would all leave the content where it was.
    // Not while the post plays out of sight behind the export screen ([EditorStore.heldAtMs]): the
    // editor stands still there, and the timeline shows where it was left until the hold ends.
    this.stopFollowEffect = effect(() => {
      if (store.heldAtMs.value !== null) return;
      const pps = store.pps.value;
      const playhead = store.playheadMs.value;
      const playing = store.playing.value;
      const width = this.contentWidth.value;
      untracked(() => this.followPlayhead(pps, playhead, playing, width));
    });

    this.stopPlayingEffect = effect(() => {
      const playing = store.playing.value && store.heldAtMs.value === null;
      untracked(() => {
        if (!playing) {
          this.stopFollowLoop();
          return;
        }
        // Play tapped while a fling is still coasting: the fling would keep seeking against the
        // playback. Playback wins, as it does in TikTok.
        if (!this.touching && this.userScrollActive) {
          this.stopFling();
          this.endUserScroll();
        }
        this.startFollowLoop();
      });
    });

    // The take being recorded grows with the playhead. Written onto its bar here rather than
    // through the render, which would repaint the whole timeline on every frame of the take; the
    // zoom and the pad are read by `recording` too, so a pinch mid-take keeps the width in step
    // with the `left` the render gives the bar.
    this.stopRecordingEffect = effect(() => {
      const recording = this.recording.value;
      untracked(() => this.sizeRecording(recording));
    });

    // A new track's row fills in as its run goes, written onto the fill for the take's reason: the run
    // reports every percent, and the render would repaint the whole timeline for each of them.
    this.stopRunFillEffect = effect(() => {
      const fill = this.trackRunFill.value;
      untracked(() => this.sizeRunFill(fill));
    });
  }

  /**
   * Puts the playhead's moment under the centre line, unless something else owns the scroll. The
   * follow effect runs it whenever the playhead, the zoom or the width changes, and `bind` runs it
   * once there is a scroller to scroll.
   */
  private followPlayhead(pps: number, playhead: number, playing: boolean, width: number): void {
    if (!this.scrollerEl) return;
    // The width the content is about to be laid out with, written now rather than waited for: a
    // scroller near its end clamps `scrollLeft` against the width it has THIS frame, and the
    // clamped value reads back as a seek to the wrong time.
    if (this.contentEl) this.contentEl.style.width = `${width}px`;
    if (this.pinch) {
      this.scrollLaneTo((this.pinch.ms / 1000) * pps, true);
      return;
    }
    // While playing, the frame loop owns the scroll position.
    if (playing || this.drag || this.userScrollActive) return;
    this.scrollLaneTo((playhead / 1000) * pps, true);
  }

  /* ========================================================================================= */
  /* Template helpers                                                                          */
  /* ========================================================================================= */

  /** The other lanes of the lifted one's stack slide a row up or down to show where it would land. */
  private laneShift(index: number, media: LayerReorderDrag['media']): string | null {
    const r = this.layerReorder.value;
    if (!r || r.media !== media || index === r.from) return null;
    if (r.from < r.to && index > r.from && index <= r.to) return `translateY(${-LANE_PITCH}px)`;
    if (r.from > r.to && index >= r.to && index < r.from) return `translateY(${LANE_PITCH}px)`;
    return null;
  }

  private readonly toggleAddMenu = () => {
    const { store, media } = this.ctx;
    if (media.busy.value) return;
    store.pause();
    store.timelineAddMenuOpen.value = !store.timelineAddMenuOpen.value;
  };

  private readonly addVideo = () => {
    this.ctx.store.timelineAddMenuOpen.value = false;
    const { store, media } = this.ctx;
    if (!store.canAddClip.value || media.busy.value) return;
    void media.addClip();
  };

  private readonly addAudio = () => {
    this.ctx.store.timelineAddMenuOpen.value = false;
    if (this.ctx.media.busy.value) return;
    this.ctx.media.openSound();
  };

  private readonly onAddOutside = (event: PointerEvent): void => {
    if (!this.ctx.store.timelineAddMenuOpen.value) return;
    const path = event.composedPath();
    if (path.some(node => node instanceof HTMLElement && (node.classList.contains('tl__add') || node.classList.contains('tl__add-menu')))) return;
    this.ctx.store.timelineAddMenuOpen.value = false;
  };

  private readonly onAddKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !this.ctx.store.timelineAddMenuOpen.value) return;
    this.ctx.store.timelineAddMenuOpen.value = false;
    this.el.shadowRoot?.querySelector<HTMLButtonElement>('.tl__add')?.focus();
    event.stopPropagation();
  };

  /** Up and down between the choices a menu promises, as the toolbar's Sound menu does. */
  private readonly onAddMenuKey = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const menu = event.currentTarget as HTMLElement;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(this.el.shadowRoot?.activeElement as HTMLButtonElement);
    const down = event.key === 'ArrowDown';
    const next = index < 0 ? (down ? 0 : items.length - 1) : (index + (down ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  };

  /** What a layer's lane shows: a line of its text, its sticker, a thumbnail of its photo, its effect. */
  private laneContent(overlay: EditOverlay): Pick<LayerLaneView, 'label' | 'emoji' | 'image'> {
    switch (overlay.kind) {
      case 'text': {
        const line = overlay.text.split('\n').find(l => l.trim()) ?? '';
        return { label: line.trim() || 'Text', emoji: null, image: null };
      }
      case 'sticker':
        // An emoji lane is labelled like every other lane: the glyph on its own said nothing about
        // what the row was, and two emoji lanes looked like two of the same thing.
        if (overlay.emoji) return { label: 'Sticker', emoji: overlay.emoji, image: null };
        return {
          label: (overlay.assetId && stickerById(overlay.assetId)?.label) || 'Sticker',
          emoji: null,
          image: overlay.assetId ? this.stickerImage(overlay.assetId) : null,
        };
      case 'image':
        return { label: 'Photo', emoji: null, image: overlay.uri ? this.ctx.store.host.platform.fileUrl(overlay.uri) : null };
      case 'effect':
        return { label: effectPreset(overlay.effectId)?.label ?? 'Effect', emoji: null, image: null };
    }
  }

  /**
   * A sticker's file, or null when nothing has told the package where its own assets are served
   * from. `stickerUrl` throws in that case rather than handing back a URL that would 404, and a
   * lane is not where that should be discovered: the row still carries its label, so it draws
   * without the picture.
   */
  private stickerImage(assetId: string): string | null {
    try {
      return stickerUrl(assetId);
    } catch {
      return null;
    }
  }

  /* ========================================================================================= */
  /* Listeners                                                                                 */
  /* ========================================================================================= */

  private scroller(): HTMLDivElement {
    // Every caller runs from a listener bound to the scroller or from a loop one of them started,
    // so there is no path here before the first render has put it on screen.
    return this.scrollerEl as HTMLDivElement;
  }

  private ensureBound(): void {
    if (this.unbind || !this.scrollerEl || !this.tlEl) return;
    this.unbind = this.bind(this.scrollerEl, this.tlEl);
  }

  private bind(el: HTMLDivElement, tl: HTMLDivElement): () => void {
    const offs: Array<() => void> = [];
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (event: HTMLElementEventMap[K]) => void, options: AddEventListenerOptions, target: HTMLElement = el): void => {
      target.addEventListener(type, fn, options);
      offs.push(() => target.removeEventListener(type, fn, options));
    };
    const passive = { passive: true };
    document.addEventListener('pointerdown', this.onAddOutside, passive);
    document.addEventListener('keydown', this.onAddKey);
    offs.push(() => document.removeEventListener('pointerdown', this.onAddOutside));
    offs.push(() => document.removeEventListener('keydown', this.onAddKey));

    on('scroll', this.onScroll, passive);
    on('scrollend', this.onScrollEnd, passive);
    // Touches are heard on the whole timeline, not just the scroller: the add button floats over the
    // filmstrip outside it, and a swipe that starts on the button still scrolls the scroller under
    // it. Heard only on the scroller, that scroll was never the customer's - the content moved while
    // the playhead, the clock and the preview stayed where they were.
    //
    // On `.tl` rather than on the host, because a listener on the host is outside the shadow root:
    // every touch would arrive retargeted to the host, `trackTouch` would refuse it, the per-touch
    // listeners would never be attached and `touching` would stick true the first time a lane item
    // re-rendered mid-gesture - after which every scroll is read as the customer's own.
    on('touchstart', this.onTouchStart, passive, tl);
    // Not passive: a drag and a pinch refuse the native scroll by cancelling touchmove. Chrome only
    // waits on this listener for the first move of a touch, so an ordinary scroll starts as before.
    on('touchmove', this.onTouchMove, { passive: false }, tl);
    on('touchend', this.onTouchEnd, passive, tl);
    on('touchcancel', this.onTouchEnd, passive, tl);
    // Not passive: a plain wheel is the timeline's own scroll and must not also scroll the page,
    // and a ctrl wheel would otherwise zoom the whole WebView, which this layout does not survive.
    on('wheel', this.onWheel, { passive: false });
    on('pointerdown', this.onPointerDown, passive);
    on('pointermove', this.onPointerMove, passive);
    on('pointerup', this.onPointerUp, passive);
    on('pointercancel', this.onPointerCancel, passive);
    // A long press is a reorder here, never the WebView's context menu.
    on('contextmenu', event => event.preventDefault(), { passive: false });

    const resize = new ResizeObserver(() => {
      const width = el.clientWidth;
      if (width !== this.viewportWidth.value) this.viewportWidth.value = width;
      this.updateChunk(el.scrollLeft);
      // A change of HEIGHT alone renders nothing, and the rows' pan is only clamped on a render. A
      // timeline that got taller - a split screen's divider dragged, a window made taller - left
      // rows panned to their end past the new one, a band of black under the last row, until
      // something else repainted. Shorter is harmless: it only gives the pan more room.
      if (this.laneY > 0) this.setLaneY(this.laneY);
    });
    resize.observe(el);
    offs.push(() => resize.disconnect());

    this.viewportWidth.value = el.clientWidth;
    this.scrollX = el.scrollLeft;
    this.updateChunk(this.scrollX);

    // A new scroller starts at 00:00 wherever the playhead is, and `ve-editor` makes a new timeline
    // every time a tall sheet or full screen closes. The follow effect cannot catch that: its first
    // run came on connect, before there was a scroller, and it runs again only on a change - and on
    // a phone the width measured just above is the `window.innerWidth` it started from, so not even
    // that changes. Left alone, the clock read 00:06 over lanes showing 00:00, and the next Cut or
    // take acted on a moment the screen was not showing.
    // A scroller made while the editor is held (a sheet closed by Next) starts where the hold is.
    const store = this.ctx.store;
    untracked(() => this.followPlayhead(store.pps.value, store.heldAtMs.value ?? store.playheadMs.value, store.playing.value && store.heldAtMs.value === null, this.contentWidth.value));
    return () => offs.forEach(off => off());
  }

  private teardown(): void {
    this.unbind?.();
    this.unbind = null;
    this.stopFollowEffect?.();
    this.stopFollowEffect = null;
    this.stopPlayingEffect?.();
    this.stopPlayingEffect = null;
    this.stopRecordingEffect?.();
    this.stopRecordingEffect = null;
    this.stopRunFillEffect?.();
    this.stopRunFillEffect = null;
    this.unbindTouchTargets();
    this.ourTouches.clear();
    this.cancelPress();
    if (this.drag) this.endDrag(true);
    this.pinch = null;
    this.clearSettle();
    this.stopFollowLoop();
    this.stopLaneInertia();
    for (const id of [this.tickRaf, this.seekRaf, this.pinchRaf]) if (id) cancelAnimationFrame(id);
  }

  /* ========================================================================================= */
  /* Scroll = seek                                                                             */
  /* ========================================================================================= */

  private readonly onScroll = (): void => {
    const store = this.ctx.store;
    const el = this.scroller();
    const x = el.scrollLeft;
    this.scrollX = x;
    this.updateChunk(x);

    if (this.pinch) {
      // A pinch that began as a one-finger scroll can still carry the scroll along with its focal
      // point; the time under the centre line is pinned instead.
      const pinned = (this.pinch.ms / 1000) * store.pps.value;
      if (Math.abs(x - pinned) > 1) this.scrollLaneTo(pinned, true);
      return;
    }
    // Everything else that scrolls - playback, a drag's edge auto-scroll, a clamp - is not a seek.
    if (this.drag || !this.userScrollActive) return;
    if (!this.touching) {
      // Nobody is touching and the content is still moving: this is the fling after the swipe.
      this.flingAt = performance.now();
      this.armSettle();
    }

    this.pendingSeekMs = (x / store.pps.value) * 1000;
    if (!this.seekRaf) {
      this.seekRaf = requestAnimationFrame(() => {
        this.seekRaf = 0;
        const ms = this.pendingSeekMs;
        this.pendingSeekMs = null;
        if (ms !== null) store.seek(ms);
      });
    }
  };

  private readonly onScrollEnd = (): void => {
    if (this.touching || this.pinch) return;
    this.endUserScroll();
  };

  private readonly onTouchStart = (event: TouchEvent): void => {
    const store = this.ctx.store;
    // Whatever the browser no longer reports has been lifted, however its end reached us - or did
    // not reach us at all, which is why this runs before every new touch is counted.
    this.reconcileTouches(event.touches);
    for (const touch of Array.from(event.changedTouches)) this.trackTouch(touch);
    this.touching = this.ourTouches.size > 0;
    this.userScrollActive = true;
    this.clearSettle();
    this.stopLaneInertia();
    if (store.playing.value) {
      store.pause();
      // The frame loop runs a few ms ahead of the player's last write; line the content up with
      // the frame playback actually stopped on before the finger starts moving it.
      this.scrollLaneTo((store.playheadMs.value / 1000) * store.pps.value, true);
    }
    const ours = this.ourTouchList(event.touches);
    if (ours.length >= 2 && !this.pinch) this.startPinch(ours);
  };

  private readonly onTouchMove = (event: TouchEvent): void => {
    const pinch = this.pinch;
    if (pinch) {
      const ours = this.ourTouchList(event.touches);
      if (ours.length < 2) return;
      if (event.cancelable) event.preventDefault();
      pinch.distance = touchDistance(ours);
      this.schedulePinch();
      return;
    }
    if (this.blockTouchScroll && event.cancelable) event.preventDefault();
  };

  /**
   * Heard both on the timeline and on each touch's own node, so the same end can arrive twice; every
   * step here is idempotent.
   */
  private readonly onTouchEnd = (event: TouchEvent): void => {
    for (const touch of Array.from(event.changedTouches)) this.ourTouches.delete(touch.identifier);
    this.reconcileTouches(event.touches);
    if (this.pinch && this.ourTouches.size < 2) this.endPinch();
    if (this.ourTouches.size === 0) {
      this.touching = false;
      this.armSettle();
    }
  };

  /** The fingers of `touches` that went down on the timeline, in the order the browser reports them. */
  private ourTouchList(touches: TouchList): Touch[] {
    const ours: Touch[] = [];
    for (let i = 0; i < touches.length; i++) {
      if (this.ourTouches.has(touches[i].identifier)) ours.push(touches[i]);
    }
    return ours;
  }

  private trackTouch(touch: Touch): void {
    const tl = this.tlEl;
    const target = touch.target;
    // Fingers that land on two elements in the same instant can be reported in one event; only the
    // ones that came down on the timeline are the timeline's. Asked of `.tl` rather than of the
    // host, because a shadow tree is not a descendant of its host in the node tree: the host's own
    // `contains` is false for every element this component draws. The host is still accepted, for
    // the browser that hands a listener inside the shadow root a touch retargeted to it anyway.
    if (!tl || !(target instanceof Node) || !(tl.contains(target) || target === this.el)) return;
    this.ourTouches.add(touch.identifier);
    if (!(target instanceof HTMLElement) || target === tl || this.touchTargets.has(target)) return;
    this.touchTargets.add(target);
    target.addEventListener('touchend', this.onTouchEnd, { passive: true });
    target.addEventListener('touchcancel', this.onTouchEnd, { passive: true });
  }

  /** Drops the touches the browser no longer reports, and unbinds the nodes once none are left. */
  private reconcileTouches(touches: TouchList): void {
    if (this.ourTouches.size > 0) {
      const live = new Set<number>();
      for (let i = 0; i < touches.length; i++) live.add(touches[i].identifier);
      for (const id of this.ourTouches) {
        if (!live.has(id)) this.ourTouches.delete(id);
      }
    }
    if (this.ourTouches.size === 0) this.unbindTouchTargets();
  }

  private unbindTouchTargets(): void {
    for (const target of this.touchTargets) {
      target.removeEventListener('touchend', this.onTouchEnd);
      target.removeEventListener('touchcancel', this.onTouchEnd);
    }
    this.touchTargets.clear();
  }

  /** Ends the customer's scroll once nothing has moved for a moment (for WebViews without `scrollend`). */
  private armSettle(): void {
    this.clearSettle();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.touching) this.endUserScroll();
    }, SCROLL_SETTLE_MS);
  }

  /**
   * The customer's scroll is over. Its last seek goes out now rather than a frame later, and if the
   * playhead was moved by something else while the finger held the timeline (the follow is paused
   * for as long as a scroll is live), the content catches up with it.
   */
  private endUserScroll(): void {
    const store = this.ctx.store;
    this.clearSettle();
    if (!this.userScrollActive) return;
    this.userScrollActive = false;
    if (this.seekRaf) {
      cancelAnimationFrame(this.seekRaf);
      this.seekRaf = 0;
    }
    const pending = this.pendingSeekMs;
    this.pendingSeekMs = null;
    if (pending !== null) store.seek(pending);
    if (!store.playing.value && !this.drag && !this.pinch) {
      this.scrollLaneTo((store.playheadMs.value / 1000) * store.pps.value, true);
    }
  }

  private clearSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  /**
   * Stops a coasting fling. Chrome runs flings on the compositor, where script cannot reach them;
   * a scroller that briefly stops being user-scrollable makes the fling end itself.
   */
  private stopFling(): void {
    const el = this.scrollerEl;
    if (!el) return;
    el.style.overflowX = 'hidden';
    requestAnimationFrame(() => (el.style.overflowX = ''));
  }

  /**
   * Follows playback on every frame. The playhead signal arrives at about 30 Hz; between two writes
   * the time is estimated from the clock, and a write that lands a hair behind the estimate never
   * pulls the content backwards.
   */
  private startFollowLoop(): void {
    if (this.followRaf) return;
    const store = this.ctx.store;
    let seenMs = store.playheadMs.value;
    let seenAt = performance.now();
    let lastTarget = seenMs;
    const step = (now: number): void => {
      this.followRaf = requestAnimationFrame(step);
      if (this.pinch || this.drag || this.userScrollActive) return;
      const ms = store.playheadMs.value;
      if (ms !== seenMs) {
        seenMs = ms;
        seenAt = now;
      }
      let target = Math.min(store.totalMs.value, ms + clamp(now - seenAt, 0, FOLLOW_LEAD_MS));
      if (target < lastTarget && lastTarget - target < FOLLOW_LEAD_MS * 2) target = lastTarget;
      lastTarget = target;
      this.scrollLaneTo((target / 1000) * store.pps.value, false);
    };
    this.followRaf = requestAnimationFrame(step);
  }

  private stopFollowLoop(): void {
    if (this.followRaf) cancelAnimationFrame(this.followRaf);
    this.followRaf = 0;
  }

  /**
   * A programmatic scroll of the lanes. `exact` compares against the element itself (a layout read,
   * fine off the frame loop); otherwise against the last position seen, which is enough to skip
   * no-op writes.
   *
   * Not `scrollTo`: under `dist-custom-elements` a component class IS its element, so that name
   * would replace `Element.prototype.scrollTo` on `<ve-timeline>` with a method of a different
   * shape, and anything scrolling the element from outside would land here instead.
   */
  private scrollLaneTo(x: number, exact: boolean): void {
    const el = this.scrollerEl;
    if (!el) return;
    const current = exact ? el.scrollLeft : this.scrollX;
    if (Math.abs(current - x) < 0.5) return;
    el.scrollLeft = x;
    this.scrollX = x;
    this.updateChunk(x);
  }

  private updateChunk(x: number): void {
    const half = Math.max(80, this.viewportWidth.value / 2);
    const chunk = Math.floor(x / half) * half;
    if (chunk !== this.scrollChunk.value) this.scrollChunk.value = chunk;
    this.placeAdd(x);
  }

  /**
   * Puts the add button a handle's reach after the end of the video (see [ADD_AFTER_END_PX]), or
   * against the right edge once the end has been scrolled off past it.
   *
   * On a phone the two are almost always the same place - the filmstrip fills the width - which is
   * why the button could simply live at the right edge. On a monitor they are not: the timeline is
   * three or four times as wide, and scrolling to the end of the video, which is exactly where
   * somebody reaches for "add another clip", left the button most of a screen away from the clip it
   * would be added after.
   *
   * Written as a property rather than through the render because it answers to `scrollLeft`, which
   * changes on every frame of a scroll and is not state the vdom has any business repainting for.
   * On the button's own layer rather than on `.tl`: a custom property is inherited, and one written
   * on `.tl` reached every element of the timeline on every frame of a scroll. The CSS reads it with
   * no fallback on purpose: until this has run, `left` is invalid and the button keeps the
   * `right: 12px` the stylesheet gives it.
   */
  private placeAdd(scrollX: number): void {
    const layer = this.addLayerEl;
    if (!layer) return;
    const width = this.viewportWidth.value;
    if (width <= 0) return;
    const afterVideo = this.pad.value + this.totalPx.value - scrollX + ADD_AFTER_END_PX;
    const atEdge = width - ADD_SIZE_PX - ADD_GAP_PX;
    layer.style.setProperty('--tl-add-x', `${Math.round(Math.max(0, Math.min(afterVideo, atEdge)))}px`);
  }

  /**
   * The output time under the centre line. Deliberately not clamped to the video's length: while a
   * trim shortens the video the line can sit past the new end, and a line clamped to the end would
   * follow the edge being trimmed and hold it there as a snap target. `seek` clamps on its own.
   */
  private centreMs(pps = this.ctx.store.pps.value): number {
    return Math.max(0, (this.scroller().scrollLeft / pps) * 1000);
  }

  /* ========================================================================================= */
  /* Wheel and trackpad                                                                        */
  /* ========================================================================================= */

  /**
   * What a mouse has instead of a swipe and a pinch.
   *
   * A finger gets both from the browser: the content is `touch-action: pan-x`, so a sideways swipe
   * is a native scroll with a fling on the end of it, and two fingers are a pinch this component
   * reads as a zoom. A mouse gets neither - a vertical wheel over a scroller that only scrolls
   * sideways is left to the browser's own guess about what was meant, and a pinch has no mouse at
   * all - so both are answered here. Ctrl is the zoom modifier every timeline uses, and it is also
   * what a trackpad pinch sends whether or not a key is down; Cmd is the same gesture from a Mac
   * keyboard.
   */
  private readonly onWheel = (event: WheelEvent): void => {
    if (event.cancelable) event.preventDefault();
    if (this.drag || this.pinch) return;
    const store = this.ctx.store;
    this.stopLaneInertia();

    const unit = event.deltaMode === DOM_DELTA_LINE ? WHEEL_LINE_PX : event.deltaMode === DOM_DELTA_PAGE ? this.viewportWidth.value : 1;

    if (event.ctrlKey || event.metaKey) {
      /*
       * Any scrub still in flight is committed first. The effect that re-centres the content at the
       * new zoom stands aside for as long as a scroll of the customer's own is live, so without
       * this the timeline would keep the pixels it had and the picture under the line would stop
       * agreeing with the clock beside it. Committed, that effect puts the playhead back under the
       * centre line at the new scale - which is what makes the zoom happen around the line rather
       * than around the start of the video.
       */
      this.endUserScroll();
      const pps = clamp(store.pps.value * Math.exp((-event.deltaY * unit) / WHEEL_ZOOM_DIVISOR), MIN_PPS, MAX_PPS);
      if (Math.abs(pps - store.pps.value) > 0.01) store.pps.value = pps;
      return;
    }

    // A trackpad reports a sideways swipe as deltaX; a wheel has only deltaY, and the one direction
    // a timeline goes in is along itself. Whichever axis was pushed harder is the one that is meant.
    const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * unit;
    if (!delta) return;

    // From here it is the same scroll a finger makes, and it seeks through the same path: the write
    // below fires `scroll`, which seeks for as long as a scroll of the customer's own is live.
    this.userScrollActive = true;
    if (store.playing.value) {
      store.pause();
      this.scrollLaneTo((store.playheadMs.value / 1000) * store.pps.value, true);
    }
    const el = this.scroller();
    this.scrollLaneTo(clamp(el.scrollLeft + delta, 0, Math.max(0, el.scrollWidth - el.clientWidth)), true);
    this.armSettle();
  };

  /* ========================================================================================= */
  /* Pinch zoom                                                                                */
  /* ========================================================================================= */

  private startPinch(touches: readonly Touch[]): void {
    this.cancelPress();
    if (this.drag) this.endDrag(true);
    const distance = touchDistance(touches);
    if (distance < 10) return;
    this.pinch = { startDistance: distance, distance, startPps: this.ctx.store.pps.value, ms: this.centreMs() };
  }

  private schedulePinch(): void {
    if (this.pinchRaf) return;
    this.pinchRaf = requestAnimationFrame(() => {
      this.pinchRaf = 0;
      const pinch = this.pinch;
      if (!pinch) return;
      const store = this.ctx.store;
      const pps = clamp((pinch.startPps * pinch.distance) / pinch.startDistance, MIN_PPS, MAX_PPS);
      // The scroll position follows in the effect above, once the new width is laid out.
      if (Math.abs(pps - store.pps.value) > 0.01) store.pps.value = pps;
    });
  }

  private endPinch(): void {
    if (this.pinchRaf) cancelAnimationFrame(this.pinchRaf);
    this.pinchRaf = 0;
    this.pinch = null;
  }

  /* ========================================================================================= */
  /* Pointers                                                                                  */
  /* ========================================================================================= */

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // A second finger belongs to the pinch, which listens to touches.
    if (this.drag || this.press || this.pinch) return;
    this.stopLaneInertia();

    const store = this.ctx.store;
    // `HTMLElement` rather than `Element`, which this file imports from Stencil as the decorator:
    // every hit target here is an ordinary element, and an icon's SVG is inside its own shadow root
    // and arrives retargeted to the `ve-icon` element.
    const target = event.target instanceof HTMLElement ? event.target : null;
    const hitEl = target?.closest<HTMLElement>('[data-hit]') ?? null;
    const kind = (hitEl?.dataset['hit'] as HitKind | undefined) ?? 'empty';
    const id = hitEl?.dataset['id'] ?? null;

    // Handles are drags from the first pixel.
    if (kind === 'clip-in' || kind === 'clip-out') {
      if (id) this.startTrim(this.dragBase(event.pointerId, event.clientX, event.clientY), id, kind === 'clip-in' ? 'in' : 'out');
      return;
    }
    if (kind === 'layer-start' || kind === 'layer-end') {
      if (id) this.startLayerDrag(this.dragBase(event.pointerId, event.clientX, event.clientY), id, kind === 'layer-start' ? 'start' : 'end');
      return;
    }
    if (kind === 'zoom-start' || kind === 'zoom-end') {
      if (id) this.startZoomDrag(this.dragBase(event.pointerId, event.clientX, event.clientY), id, kind === 'zoom-start' ? 'start' : 'end');
      return;
    }
    if (kind === 'afx-start' || kind === 'afx-end') {
      if (id) this.startAudioEffectDrag(this.dragBase(event.pointerId, event.clientX, event.clientY), id, kind === 'afx-start' ? 'start' : 'end');
      return;
    }
    if (kind === 'music-start' || kind === 'music-end') {
      this.startMusicDrag(this.dragBase(event.pointerId, event.clientX, event.clientY), kind === 'music-start' ? 'start' : 'end');
      return;
    }
    if (kind === 'audio-start' || kind === 'audio-end') {
      if (id) this.startAudioDrag(this.dragBase(event.pointerId, event.clientX, event.clientY), id, kind === 'audio-start' ? 'start' : 'end');
      return;
    }
    if (kind === 'end') {
      this.startEndDrag(this.dragBase(event.pointerId, event.clientX, event.clientY));
      return;
    }

    const press: Press = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      kind,
      id,
      x0: event.clientX,
      y0: event.clientY,
      x: event.clientX,
      y: event.clientY,
      // The fling is still running a hair before this finger landed, and landing is what stopped it.
      // Never true of a mouse: a compositor fling is something a FINGER stops by touching the
      // screen, and a click a moment after a wheel is a click rather than a brake.
      consumed: event.pointerType !== 'mouse' && this.userScrollActive && performance.now() - this.flingAt < FLING_STOP_MS,
      timer: null,
      downAt: performance.now(),
    };
    // A base segment lifts once there is a second one: with only one, there is nothing to reorder it
    // past and nowhere to carry it either, because the base track may not be emptied. A segment on a
    // layer always lifts - it has the base track and every other layer to go to, and the gap under
    // any of them. An audio effect layer lifts once there is another to carry it past in the stack.
    const canLift =
      (kind === 'clip' && store.slots.value.length > 1) ||
      kind === 'track-clip' ||
      kind === 'audio' ||
      (kind === 'layer' && store.layerCount.value > 1) ||
      (kind === 'afx' && this.afxBars.value.length > 1);
    if (canLift) press.timer = setTimeout(() => this.onLongPress(press), LONG_PRESS_MS);
    this.press = press;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (drag) {
      if (event.pointerId !== drag.pointerId) return;
      if (drag.kind === 'lanes') {
        const dt = event.timeStamp - drag.lastT;
        if (dt > 0) drag.velocity = drag.velocity * 0.2 + (-(event.clientY - drag.lastY) / dt) * 0.8;
        drag.lastY = event.clientY;
        drag.lastT = event.timeStamp;
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      if (!drag.moved && Math.hypot(drag.x - drag.x0, drag.y - drag.y0) > 2) drag.moved = true;
      this.scheduleTick();
      return;
    }

    const press = this.press;
    if (!press || event.pointerId !== press.pointerId) return;
    press.x = event.clientX;
    press.y = event.clientY;
    const dx = press.x - press.x0;
    const dy = press.y - press.y0;
    if (Math.hypot(dx, dy) < MOVE_SLOP_PX) return;

    // Moved: no longer a tap or a long press. A horizontal move on an unselected thing is the
    // browser's scroll, which announces itself with pointercancel; only these two are ours.
    this.cancelPress();
    const vertical = Math.abs(dy) > Math.abs(dx);
    if (this.isSelectedBody(press) && (!vertical || press.kind === 'audio')) {
      this.startBodyDrag(press);
    } else if (vertical) {
      // Anywhere on the timeline, the ruler and the filmstrip included: they pan with the rest.
      this.startLanesScroll(press, event);
    } else if (!vertical && press.pointerType === 'mouse') {
      // Sideways, from a mouse, on something that is not a selected item: the timeline itself is
      // being pulled along. A finger never reaches here - the browser has already claimed a
      // horizontal swipe as its own `pan-x` scroll and said so with a pointercancel.
      this.startScrub(press);
    }
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    this.pressEndedAt = performance.now();
    if (this.drag) {
      if (event.pointerId === this.drag.pointerId) this.endDrag(false);
      return;
    }
    const press = this.press;
    if (!press || event.pointerId !== press.pointerId) return;
    this.cancelPress();
    this.onTap(press);
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    this.pressEndedAt = performance.now();
    const drag = this.drag;
    if (drag && event.pointerId === drag.pointerId) {
      // A reorder the system interrupted is put back; a trim or a move keeps what was shown.
      this.endDrag(drag.kind === 'clip-reorder' || drag.kind === 'layer-reorder');
      return;
    }
    if (this.press?.pointerId === event.pointerId) this.cancelPress();
  };

  private cancelPress(): void {
    if (this.press?.timer) clearTimeout(this.press.timer);
    this.press = null;
  }

  private onTap(press: Press): void {
    // The press that caught a coasting fling has already done its job by stopping it.
    if (press.consumed) return;
    const { store } = this.ctx;
    const id = press.id;
    switch (press.kind) {
      case 'mute':
        store.toggleOriginalMuted();
        return;
      case 'add-sound':
        // Not opened here: the click this tap is about to become opens it. See [onAddSoundClick].
        this.soundTapAt = performance.now();
        return;
      case 'clip':
      // A segment on either layer selects the same way; the tools it opens differ, not the tap.
      case 'track-clip':
        if (id) this.toggleSelection({ kind: 'clip', id });
        return;
      case 'layer':
        if (id) this.toggleSelection({ kind: 'overlay', id });
        return;
      case 'music':
        this.toggleSelection({ kind: 'music' });
        return;
      case 'audio':
        if (id) this.toggleSelection({ kind: 'audio', id });
        return;
      case 'voice':
        if (id) this.toggleSelection({ kind: 'voice', id });
        return;
      case 'zoom':
        if (id) this.tapZoom(id);
        return;
      case 'afx':
        if (id) this.tapAudioEffect(id);
        return;
      case 'tracked':
        if (id) this.tapTracked(id);
        return;
      case 'tracked-spot':
        if (id) this.tapSpot(id);
        return;
      case 'transition':
        // A tap and only a tap: a swipe that began on the dot was the browser's scroll, which ended
        // the press with a pointercancel before it could get here. A finger HELD on the dot is not a
        // tap either, however still it stayed: everywhere else on the timeline a hold means something
        // other than a tap (it lifts a segment), so somebody who holds a dot and lets go has not
        // asked for the sheet, and it opening under their finger on the way up is a surprise. The
        // browser's click after the lift lands in [onDotClick]'s echo window and opens nothing either.
        if (id && performance.now() - press.downAt <= LONG_PRESS_MS) store.openTransition(id);
        return;
      default:
        if (store.selection.value) store.select(null);
    }
  }

  /**
   * Enter and Space on a focused dot, which is how a keyboard reaches a transition.
   *
   * The dot's tap arrives through the pointer path like every other press on the timeline, and its
   * click listener answers only the clicks no pointer came before (see [onDotClick]), so the keys
   * are answered here, on the way down. Cancelling the key also stops the native click a button
   * fires for it, and tells the editor's own shortcuts that Space was not a play/pause.
   */
  private readonly onDotKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
    const id = (event.currentTarget as HTMLElement | null)?.dataset['id'];
    if (!id) return;
    event.preventDefault();
    // A browser that still clicks the button on Space's keyup, cancelled or not, is answered by
    // [onDotClick] as an echo.
    this.pressEndedAt = performance.now();
    if (!event.repeat) this.ctx.store.openTransition(id);
  };

  /**
   * A click on a dot that no finger, mouse or key here has answered: a screen reader's double tap,
   * or switch access.
   *
   * Those arrive as a bare `click`, with no pointer events before it, so the pointer path never
   * hears them - and without this a TalkBack customer could find every dot by name and open none.
   * A click that FOLLOWS a press is something else: the browser's echo of a tap the pointer path
   * has already answered, or deliberately refused (a tap that stopped a fling). Both of those are
   * ignored, which is what keeps one touch to one opening.
   */
  private readonly onDotClick = (event: MouseEvent): void => {
    if (performance.now() - this.pressEndedAt < CLICK_ECHO_MS) return;
    const id = (event.currentTarget as HTMLElement | null)?.dataset['id'];
    if (id) this.ctx.store.openTransition(id);
  };

  /**
   * A zoom tapped opens its sheet, selected; the selected one tapped again lets it go. The same
   * toggle every bar here has, except that the way in is the sheet rather than only the tool row,
   * because a zoom has nothing to do on the timeline beyond its window.
   */
  private tapZoom(id: string): void {
    const store = this.ctx.store;
    if (store.isSelected({ kind: 'zoom', id })) store.select(null);
    else store.openZoom(id);
    store.haptic('light');
  }

  /** Enter and Space on a focused zoom bar; see [onDotKey], which this copies. */
  private readonly onZoomKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
    const id = (event.currentTarget as HTMLElement | null)?.dataset['id'];
    if (!id) return;
    event.preventDefault();
    this.pressEndedAt = performance.now();
    if (!event.repeat) this.tapZoom(id);
  };

  /** A bare click on a zoom bar - a screen reader's, or switch access; see [onDotClick]. */
  private readonly onZoomClick = (event: MouseEvent): void => {
    if (performance.now() - this.pressEndedAt < CLICK_ECHO_MS) return;
    const id = (event.currentTarget as HTMLElement | null)?.dataset['id'];
    if (id) this.tapZoom(id);
  };

  /** An audio effect layer tapped is selected, as every bar here is, and the selected one let go. */
  private tapAudioEffect(id: string): void {
    this.toggleSelection({ kind: 'audioEffect', id });
  }

  /** Enter and Space on a focused audio effect bar; see [onDotKey], which this copies. */
  private readonly onAfxKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
    const id = (event.currentTarget as HTMLElement | null)?.dataset['id'];
    if (!id) return;
    event.preventDefault();
    this.pressEndedAt = performance.now();
    if (!event.repeat) this.tapAudioEffect(id);
  };

  /** A bare click on an audio effect bar - a screen reader's, or switch access; see [onDotClick]. */
  private readonly onAfxClick = (event: MouseEvent): void => {
    if (performance.now() - this.pressEndedAt < CLICK_ECHO_MS) return;
    const id = (event.currentTarget as HTMLElement | null)?.dataset['id'];
    if (id) this.tapAudioEffect(id);
  };

  /**
   * A track's row tapped is selected, as every bar here is, and the selected one let go.
   *
   * Not while a run is under way. A new selection shuts the Track sheet, and the sheet shutting stops
   * the run - which is right for Next, or for the customer closing the sheet, and wrong for a finger
   * that lands on the slim timeline while the customer watches the thing being followed.
   */
  private tapTracked(id: string): void {
    if (this.ctx.store.trackRun.value) return;
    this.toggleSelection({ kind: 'track', id });
  }

  /**
   * A spot to check tapped: the track's sheet, open on the spot to fix it from there. Through the
   * store's own `fixNextSpot`, which goes to the first spot more than 50 ms past the playhead - so the
   * playhead goes [SPOT_LEAD_MS] before THIS one first, and the next spot is the one tapped. Not while
   * a run is under way, for [tapTracked]'s reason.
   */
  private tapSpot(id: string): void {
    const store = this.ctx.store;
    if (store.trackRun.value) return;
    let spot: TrackedSpotView | undefined;
    for (const row of this.trackedRows.value) {
      spot = row.spots.find(one => one.id === id);
      if (spot) break;
    }
    if (!spot) return;
    store.seek(Math.max(0, spot.ms - SPOT_LEAD_MS));
    store.fixNextSpot(spot.trackId);
  }

  /** Enter and Space on a focused track row or spot; see [onDotKey], which this copies. */
  private readonly onTrackedKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
    const target = event.currentTarget as HTMLElement | null;
    const id = target?.dataset['id'];
    if (!target || !id) return;
    event.preventDefault();
    this.pressEndedAt = performance.now();
    if (!event.repeat) this.pressTracked(target, id);
  };

  /** A bare click on a track row or a spot - a screen reader's, or switch access; see [onDotClick]. */
  private readonly onTrackedClick = (event: MouseEvent): void => {
    if (performance.now() - this.pressEndedAt < CLICK_ECHO_MS) return;
    const target = event.currentTarget as HTMLElement | null;
    const id = target?.dataset['id'];
    if (target && id) this.pressTracked(target, id);
  };

  private pressTracked(target: HTMLElement, id: string): void {
    if (target.dataset['hit'] === 'tracked-spot') this.tapSpot(id);
    else this.tapTracked(id);
  }

  /**
   * "Add sound" opens on its CLICK, where every other press on the timeline acts on the pointer's
   * way up, and the reason is what opens.
   *
   * The Sound sheet comes up over the bottom of the editor, which is where the music lane was a
   * moment before, and WebKit on iOS fires the click that follows a tap AFTER the lift, aiming it at
   * whatever is under the finger by then. Opened on the way up, the sheet was under the finger, so
   * that click landed inside it - on Extract from video, which opened the video picker over the
   * sheet the customer had not yet seen. An Android WebView never showed it. Opened by the click,
   * the sheet cannot be there to receive it. The click is also what every browser allows a file
   * picker from, which matters to a host with no sound library, where this opens the audio picker
   * itself.
   *
   * The pointer path still decides what was a TAP, as it does for every press here: a click after a
   * press it answered as something else - a drag or a scrub that ended over the button, a tap that
   * stopped a fling - opens nothing, because [onTap] never marked it. A click no pointer came before
   * at all is a key, a screen reader's double tap or switch access, and opens it, which the pointer
   * path alone never could.
   *
   * A finger HELD on it and let go opens nothing, where the way up used to open it at any length.
   * That is the price, and it is paid on Android too: Chrome there fires `contextmenu` half a second
   * into a press, which the timeline cancels, and sends no click after it (measured in an Android
   * emulator's Chrome: let go at 450ms, a click; at 700ms, none). A hold is not a tap anywhere else
   * on the timeline either - a transition dot held and let go opens nothing, and a segment held
   * lifts - so this is the one place it had not been true yet, rather than a new rule.
   */
  private readonly onAddSoundClick = (): void => {
    const now = performance.now();
    const tapped = now - this.soundTapAt < CLICK_ECHO_MS;
    this.soundTapAt = -Infinity;
    if (tapped || now - this.pressEndedAt >= CLICK_ECHO_MS) this.ctx.media.openSound();
  };

  private toggleSelection(selection: EditorSelection): void {
    const store = this.ctx.store;
    store.select(store.isSelected(selection) ? null : selection);
    store.haptic('light');
  }

  private onLongPress(press: Press): void {
    if (this.press !== press || this.drag || this.pinch) return;
    press.timer = null;
    this.press = null;
    if (press.kind === 'clip' || press.kind === 'track-clip' || press.kind === 'audio') this.startClipReorder(press);
    else if (press.kind === 'layer') this.startLayerReorder(press, 'overlay');
    else if (press.kind === 'afx') this.startLayerReorder(press, 'afx');
  }

  private isSelectedBody(press: Press): boolean {
    const store = this.ctx.store;
    switch (press.kind) {
      case 'layer':
        return !!press.id && store.isSelected({ kind: 'overlay', id: press.id });
      // A selected segment on a LAYER is a body to drag; one on the base track is not. The base
      // track has no start of its own to move - it is the post - so a sideways drag there is the
      // timeline being pulled along, which is what it has always been.
      case 'track-clip':
        return !!press.id && store.isSelected({ kind: 'clip', id: press.id });
      case 'music':
        return store.musicSelected.value;
      case 'audio':
        return !!press.id && store.isSelected({ kind: 'audio', id: press.id });
      case 'voice':
        return !!press.id && store.isSelected({ kind: 'voice', id: press.id });
      // Mandatory rather than a nicety: a selected bar is `touch-action: none`, so without a body
      // drag a sideways finger on it would be neither a scroll nor a move.
      case 'zoom':
        return !!press.id && store.isSelected({ kind: 'zoom', id: press.id });
      case 'afx':
        return !!press.id && store.isSelected({ kind: 'audioEffect', id: press.id });
      default:
        return false;
    }
  }

  /* ========================================================================================= */
  /* Drags                                                                                     */
  /* ========================================================================================= */

  private dragBase(pointerId: number, x0: number, y0: number): DragBase {
    const el = this.scroller();
    const rect = el.getBoundingClientRect();
    return {
      pointerId,
      x0,
      y0,
      x: x0,
      y: y0,
      scroll0: el.scrollLeft,
      viewLeft: rect.left,
      viewWidth: rect.width,
      snap: null,
      moved: false,
    };
  }

  private beginDrag(drag: TimelineDrag): void {
    this.drag = drag;
    this.dragCursor.value = dragCursor(drag);
    this.blockTouchScroll = true;
    try {
      this.scroller().setPointerCapture(drag.pointerId);
    } catch {
      // The pointer is already gone; pointerup/cancel has been or will be delivered anyway.
    }
    if (drag.moved) this.scheduleTick();
  }

  /**
   * 0, the end of the post, and the start and end of every segment on EVERY row - what clips,
   * layers, sound and voice all snap to. See [snapTargets], which is where the rule is written.
   */
  private snapTargets(): number[] {
    const store = this.ctx.store;
    const manifest = store.manifest.value;
    return snapTargets({
      totalMs: store.totalMs.value,
      rows: [
        { startMs: 0, durationsMs: store.slots.value.map(slot => slot.durationMs) },
        ...manifest.videoTracks.map(track => ({
          startMs: track.startMs,
          durationsMs: timelineSlots({ clips: track.clips }).map(slot => slot.durationMs),
        })),
      ],
    });
  }

  private startTrim(base: DragBase, id: string, edge: 'in' | 'out'): void {
    const store = this.ctx.store;
    const manifest = store.manifest.value;
    const trackId = trackIdOfClip(manifest, id);
    if (trackId === undefined) return;
    const track = trackId === null ? null : findVideoTrack(manifest, trackId);
    if (trackId !== null && !track) return;
    const slot = (track ? timelineSlots({ clips: track.clips }) : store.slots.value).find(s => s.clip.id === id);
    if (!slot) return;
    const trackStart0 = track?.startMs ?? 0;
    store.beginGesture();
    this.holdWidth.value = this.contentWidth.value;
    const drag: TrimDrag = {
      ...base,
      kind: 'trim',
      edge,
      id,
      trackId,
      index: slot.index,
      in0: slot.clip.inMs,
      out0: slot.clip.outMs,
      speed: slot.clip.speed || 1,
      slotStart: trackStart0 + slot.startMs,
      trackStart0,
      movesTrack: track !== null && edge === 'in' && slot.index === 0,
      dur0: slot.durationMs,
      lastValue: edge === 'in' ? slot.clip.inMs : slot.clip.outMs,
    };
    this.beginDrag(drag);
  }

  /**
   * A selected segment on a layer, dragged sideways: the layer goes with it.
   *
   * The whole row and not the one segment, because a track is a sequence with no gaps in it - there
   * is no place inside one for a segment to be moved TO. Carrying a segment somewhere of its own is
   * the long press, which puts it on a layer of its own.
   */
  private startTrackDrag(base: DragBase, clipId: string): void {
    const store = this.ctx.store;
    const trackId = trackIdOfClip(store.manifest.value, clipId);
    if (typeof trackId !== 'string') return;
    const track = findVideoTrack(store.manifest.value, trackId);
    if (!track) return;
    store.beginGesture();
    this.beginDrag({
      ...base,
      kind: 'track',
      trackId,
      start0: track.startMs,
      lengthMs: totalDurationMs({ clips: track.clips }),
      targets: this.snapTargets(),
    });
  }

  /**
   * The grip on the end of the ruler: how long the post runs.
   *
   * `holdWidth` is taken for the reason a trim takes it. The content is as wide as the post, so
   * pulling the end IN shrinks it under a scroller that may be scrolled to it - and a `scrollLeft`
   * clamped back under the finger reads as the finger having moved further, which drags further,
   * which clamps again.
   */
  private startEndDrag(base: DragBase): void {
    const store = this.ctx.store;
    store.beginGesture();
    this.holdWidth.value = this.contentWidth.value;
    const drag: EndDrag = {
      ...base,
      kind: 'end',
      duration0: store.totalMs.value,
      /*
       * The base track's length USED to be the floor, and that is what made this grip feel broken:
       * a post nobody had stretched was already sitting on it, so the one drag anybody tries first
       * - pulling the end in to shorten the video - moved nothing at all and gave no reason why.
       *
       * The floor is now the shortest post there can be. Past the content the grip stops giving
       * back empty tail and starts CUTTING, through every row at once; see [applyEnd] and
       * [cutPostTo].
       */
      minMs: MIN_CLIP_MS,
      targets: this.snapTargets(),
    };
    this.beginDrag(drag);
  }

  private startLayerDrag(base: DragBase, id: string, mode: LayerDrag['mode']): void {
    const store = this.ctx.store;
    const overlay = findOverlay(store.manifest.value, id);
    if (!overlay) return;
    const total = store.totalMs.value;
    store.beginGesture();
    this.beginDrag({
      ...base,
      kind: 'layer',
      mode,
      id,
      start0: Math.min(overlay.startMs, total),
      end0: overlayEndMs(overlay, total),
      targets: this.snapTargets(),
    });
  }

  /**
   * A zoom's window, moved or retimed. No store gesture: every frame goes through `setZoomWindow`
   * with a coalesce key of the drag's own, which folds the whole drag into one undo step and keeps
   * the next drag out of it; the op itself stops at the neighbours and the end of the post as this
   * does.
   *
   * The key is the store's to hand out (see [EditorStore.coalesceKey]) and not a count kept here:
   * the editor takes this element out in full screen and under the tall sheets, and a count of its
   * own started again at the same number in the one put back, so that one's first drag folded into
   * the undo step of the last drag made before it.
   */
  private startZoomDrag(base: DragBase, id: string, mode: ZoomDrag['mode']): void {
    const store = this.ctx.store;
    const zooms = store.zooms.value;
    const zoom = zooms.find(z => z.id === id);
    if (!zoom) return;
    const total = store.totalMs.value;
    const { lo, hi } = zoomNeighbours(zooms, id, total);
    this.beginDrag({
      ...base,
      kind: 'zoom',
      mode,
      id,
      start0: Math.min(zoom.startMs, total),
      end0: Math.min(zoom.endMs, total),
      lo,
      hi,
      coalesce: store.coalesceKey('zoom-window'),
      targets: [...this.snapTargets(), ...zoomSnapTargets(zooms, id)],
    });
  }

  /** An audio effect layer's window, moved or retimed: [startZoomDrag]'s drag, on the effects' row. */
  private startAudioEffectDrag(base: DragBase, id: string, mode: AudioEffectDrag['mode']): void {
    const store = this.ctx.store;
    const layers = store.audioEffects.value;
    const layer = layers.find(one => one.id === id);
    if (!layer) return;
    const total = store.totalMs.value;
    // Layers stack, so nothing but the post's own ends stops one.
    const lo = 0;
    const hi = Math.max(total, MIN_LAYER_MS);
    this.beginDrag({
      ...base,
      kind: 'afx',
      mode,
      id,
      start0: Math.min(layer.startMs, total),
      end0: Math.min(layer.endMs, total),
      lo,
      hi,
      coalesce: store.coalesceKey('audio-effect-window'),
      targets: [...this.snapTargets(), ...zoomSnapTargets(layers, id)],
    });
  }

  private startMusicDrag(base: DragBase, mode: MusicDrag['mode']): void {
    const store = this.ctx.store;
    const music = store.manifest.value.music;
    if (!music) return;
    store.beginGesture();
    this.beginDrag({
      ...base,
      kind: 'music',
      mode,
      music0: music,
      end0: musicWindow(music, store.totalMs.value).endMs,
      targets: this.snapTargets(),
    });
  }

  private startBodyDrag(press: Press): void {
    const store = this.ctx.store;
    // From where the finger went down, so the item catches up with the slop instead of lagging it.
    const base = { ...this.dragBase(press.pointerId, press.x0, press.y0), x: press.x, y: press.y, moved: true };
    if (press.kind === 'layer' && press.id) {
      this.startLayerDrag(base, press.id, 'move');
    } else if (press.kind === 'zoom' && press.id) {
      this.startZoomDrag(base, press.id, 'move');
    } else if (press.kind === 'afx' && press.id) {
      this.startAudioEffectDrag(base, press.id, 'move');
    } else if (press.kind === 'track-clip' && press.id) {
      this.startTrackDrag(base, press.id);
    } else if (press.kind === 'music') {
      this.startMusicDrag(base, 'move');
    } else if (press.kind === 'audio' && press.id) {
      this.startAudioDrag(base, press.id, 'move');
    } else if (press.kind === 'voice' && press.id) {
      const take = store.selectedVoice.value;
      if (!take || take.id !== press.id) return;
      store.beginGesture();
      const drag: VoiceDrag = {
        ...base,
        kind: 'voice',
        id: take.id,
        start0: take.startMs,
        duration: take.durationMs,
        targets: this.snapTargets(),
      };
      this.beginDrag(drag);
    }
  }

  /**
   * The mouse's answer to a finger's swipe. From where the button went down rather than from where
   * the slop was crossed, so the timeline catches those first pixels up instead of lagging them,
   * and the playback it interrupts stops exactly the way a touch stops it.
   */
  private startScrub(press: Press): void {
    const store = this.ctx.store;
    this.userScrollActive = true;
    this.clearSettle();
    if (store.playing.value) {
      store.pause();
      // The frame loop runs a few ms ahead of the player's last write; line the content up with the
      // frame playback actually stopped on before the mouse starts moving it.
      this.scrollLaneTo((store.playheadMs.value / 1000) * store.pps.value, true);
    }
    this.beginDrag({
      ...this.dragBase(press.pointerId, press.x0, press.y0),
      x: press.x,
      y: press.y,
      moved: true,
      kind: 'scrub',
    });
  }

  private startLanesScroll(press: Press, event: PointerEvent): void {
    const maxY = this.laneMaxY();
    if (maxY <= 0) return;
    const drag: LanesScrollDrag = {
      ...this.dragBase(press.pointerId, press.x0, press.y0),
      x: press.x,
      y: press.y,
      moved: true,
      kind: 'lanes',
      laneY0: this.laneY,
      maxY,
      velocity: 0,
      lastY: event.clientY,
      lastT: event.timeStamp,
    };
    this.beginDrag(drag);
  }

  /**
   * A long press on a segment lifts it, and a lifted segment is two drags in one.
   *
   * SIDEWAYS its own row collapses into a rail of square thumbnails - the lifted one under the
   * finger - because segments can be any width, and a 40-second segment could never be carried past
   * its neighbours on a screen 400 px wide. DOWNWARDS it leaves that row: the rows come back, the
   * one under the finger lights up, and the gap under each of them opens a video layer of its own.
   */
  private startClipReorder(press: Press): void {
    const store = this.ctx.store;
    const id = press.id;
    if (!id) return;
    const manifest = store.manifest.value;
    const audio = press.kind === 'audio';
    const audioTrack = audio ? manifest.audioTracks?.find(track => track.clips.some(clip => clip.id === id)) : null;
    const trackId = audio ? audioTrack?.id : trackIdOfClip(manifest, id);
    if (trackId === undefined) return;
    const track = !audio && trackId !== null ? findVideoTrack(manifest, trackId) : null;
    if (!audio && trackId !== null && !track) return;

    const rows = audio ? this.audioRows() : this.videoRows();
    const row = rows.find(r => r.trackId === trackId);
    if (!row) return;

    const slots = timelineSlots({ clips: track ? track.clips : manifest.clips });
    const from = audio ? audioTrack!.clips.findIndex(clip => clip.id === id) : slots.findIndex(slot => slot.clip.id === id);
    if (from < 0) return;

    const base = { ...this.dragBase(press.pointerId, press.x, press.y) };
    const tlTop = this.tlEl?.getBoundingClientRect().top ?? 0;
    // The tiles are square and as tall as the row they came off, which is the whole point of the
    // rail: it reads as the same strip, laid out so a finger can carry one tile past another.
    const size = (audio ? row.bottom - row.top : trackId === null ? this.tileW.value : TRACK2_H) - 8;
    const pitch = size + 8;
    const rel = press.x - base.viewLeft;
    const originX = rel - (from * pitch + size / 2);
    const railTop = row.top - tlTop + (row.bottom - row.top - size) / 2;
    const strips = store.filmstrips.value;
    const thumbs: ClipReorderView['thumbs'] = audio
      ? audioTrack!.clips.map(clip => ({
          id: clip.id,
          url: null,
          label: clip.fileName || 'Audio',
          wave: this.audioWaves.value.get(clip.id) ?? null,
        }))
      : slots.map(slot => ({
          id: slot.clip.id,
          url: frameUrl(strips.get(slot.clip.clipKey), slot.clip.inMs),
        }));
    const atMs0 = audio ? audioTrack!.clips[from].startMs : (track?.startMs ?? 0) + slots[from].startMs;
    const drag: ClipReorderDrag = {
      ...base,
      kind: 'clip-reorder',
      media: audio ? 'audio' : 'video',
      id,
      fromTrackId: trackId,
      from,
      to: from,
      count: thumbs.length,
      originX,
      size,
      pitch,
      rows,
      tlTop,
      drop: null,
      atMs0,
      atMs: atMs0,
      targets: this.snapTargets(),
    };
    this.beginDrag(drag);
    this.clipReorder.value = {
      id,
      media: drag.media,
      fromTrackId: trackId,
      to: from,
      size,
      pitch,
      thumbs,
      ox0: originX,
      lx0: rel - size / 2,
      ly0: press.y - tlTop - size / 2,
      railTop,
      drop: null,
    };
    store.haptic('medium');
  }

  /**
   * The video rows as they are on the screen, TOP FIRST: the base track's filmstrip, then every
   * layer. Measured when a lift begins and not again - the rows do not move during one, and
   * re-measuring under a finger is how a drop target starts drifting.
   */
  private videoRows(): DropRow[] {
    const nodes = this.contentEl?.querySelectorAll<HTMLElement>('[data-vrow]');
    if (!nodes?.length) return [];
    return Array.from(nodes, node => {
      const rect = node.getBoundingClientRect();
      return { trackId: node.dataset['vrow'] === 'base' ? null : (node.dataset['vrow'] ?? null), top: rect.top, bottom: rect.bottom };
    });
  }

  private audioRows(): DropRow[] {
    return [...(this.lanesEl?.querySelectorAll<HTMLElement>('[data-arow]') ?? [])].map(node => {
      const rect = node.getBoundingClientRect();
      return { trackId: node.dataset['arow']!, top: rect.top, bottom: rect.bottom };
    });
  }

  /**
   * A lane held up to be carried up or down its stack: a picture layer's among the picture layers, an
   * audio effect layer's among the audio effects. Nothing to carry with one lane.
   */
  private startLayerReorder(press: Press, media: LayerReorderDrag['media']): void {
    const store = this.ctx.store;
    const lanes = media === 'afx' ? this.afxBars.value : this.layerLanes.value;
    const from = lanes.findIndex(lane => lane.id === press.id);
    if (!press.id || from < 0 || lanes.length < 2) return;
    // The window the rows pan in, which is the whole timeline under the ruler: a lane held at its top
    // edge brings the rows above it back down, the filmstrip among them.
    const rect = this.contentEl?.getBoundingClientRect();
    const rulerH = this.rulerH();
    const attribute = media === 'afx' ? 'data-afx-lane' : 'data-lane-id';
    const row = this.lanesEl?.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(press.id)}"]`) ?? null;
    const drag: LayerReorderDrag = {
      ...this.dragBase(press.pointerId, press.x, press.y),
      kind: 'layer-reorder',
      media,
      id: press.id,
      from,
      to: from,
      count: lanes.length,
      laneY0: this.laneY,
      viewTop: (rect?.top ?? 0) + rulerH,
      viewHeight: Math.max(0, (rect?.height ?? 0) - rulerH),
      row,
    };
    this.beginDrag(drag);
    const id = press.id;
    this.layerReorder.value = { media, id, from, to: from };
    store.haptic('medium');
  }

  private scheduleTick(): void {
    if (!this.tickRaf) this.tickRaf = requestAnimationFrame(this.tick);
  }

  private readonly tick = (): void => {
    this.tickRaf = 0;
    const drag = this.drag;
    if (drag && this.applyDrag(drag, true)) this.scheduleTick();
  };

  /** One frame of a drag. Returns whether another frame is wanted while the finger holds still. */
  private applyDrag(drag: TimelineDrag, autoScroll: boolean): boolean {
    switch (drag.kind) {
      case 'trim':
      case 'track':
      case 'end':
      case 'layer':
      case 'zoom':
      case 'afx':
      case 'music':
      case 'audio':
      case 'voice': {
        if (!drag.moved) return false;
        const scrolling = autoScroll && this.edgeAutoScroll(drag);
        if (drag.kind === 'trim') this.applyTrim(drag);
        else if (drag.kind === 'track') this.applyTrack(drag);
        else if (drag.kind === 'end') this.applyEnd(drag);
        else if (drag.kind === 'layer') this.applyLayer(drag);
        else if (drag.kind === 'zoom') this.applyZoom(drag);
        else if (drag.kind === 'afx') this.applyAudioEffect(drag);
        else if (drag.kind === 'music') this.applyMusic(drag);
        else if (drag.kind === 'audio') this.applyAudio(drag);
        else this.applyVoice(drag);
        return scrolling;
      }
      case 'clip-reorder':
        return this.applyClipReorder(drag, autoScroll);
      case 'layer-reorder':
        return this.applyLayerReorder(drag, autoScroll);
      case 'lanes':
        this.setLaneY(drag.laneY0 - (drag.y - drag.y0), drag.maxY);
        return false;
      case 'scrub':
        this.applyScrub(drag);
        return false;
    }
  }

  /**
   * One frame of a mouse pulling the timeline along: the content moves the way the mouse did, and
   * scrolling the timeline is the same thing as seeking it.
   *
   * The seek is made here rather than left to the `scroll` listener, which stands down for as long
   * as a drag is live - it has to, because a trim's edge auto-scroll is a scroll that is
   * emphatically not a seek. Recomputed from where the button went down and the scroll position it
   * had then, never from the last frame's, so a clamp at either end of the video cannot accumulate.
   */
  private applyScrub(drag: ScrubDrag): void {
    const store = this.ctx.store;
    const el = this.scroller();
    const x = clamp(drag.scroll0 - (drag.x - drag.x0), 0, Math.max(0, el.scrollWidth - el.clientWidth));
    this.scrollLaneTo(x, true);
    store.seek((x / store.pps.value) * 1000);
  }

  /** How far the finger has carried the drag along the timeline, output ms (auto-scroll included). */
  private dragDeltaMs(drag: DragBase, pps: number): number {
    return ((drag.x - drag.x0 + (this.scroller().scrollLeft - drag.scroll0)) / pps) * 1000;
  }

  /**
   * Trimming from a handle. The preview is kept on the edge being cut, and a left trim nudges the
   * segment (and those after it) right by exactly what it lost, so its right edge stays put and the
   * left edge stays under the finger; the ripple happens when the finger lifts.
   */
  private applyTrim(drag: TrimDrag): void {
    const store = this.ctx.store;
    const pps = store.pps.value;
    const deltaMs = this.dragDeltaMs(drag, pps);
    const centre = [this.centreMs(pps)];

    if (drag.edge === 'in') {
      const edge = this.snapEdge(drag, drag.slotStart + deltaMs, centre, pps);
      store.previewTrim(drag.id, drag.in0 + (edge - drag.slotStart) * drag.speed, drag.out0);
      const inMs = findClip(store.manifest.value, drag.id)?.inMs ?? drag.in0;
      const lost = (inMs - drag.in0) / drag.speed;
      if (drag.movesTrack) {
        // The layer starts where its first segment does, so the two move together and everything
        // after stays where it was on the video. There is no nudge to make: the row re-lays itself
        // around the new start on the same frame.
        store.setTrackStart(drag.trackId as string, drag.trackStart0 + lost, true);
      } else {
        const px = (lost / 1000) * pps;
        const shift = this.trimShift.value;
        if (!shift || shift.trackId !== drag.trackId || shift.index !== drag.index || Math.abs(shift.px - px) > 0.1) {
          this.trimShift.value = { trackId: drag.trackId, index: drag.index, px };
        }
      }
      if (inMs !== drag.lastValue) {
        drag.lastValue = inMs;
        store.seek(drag.movesTrack ? edge : drag.slotStart);
      }
      return;
    }

    const edge = this.snapEdge(drag, drag.slotStart + drag.dur0 + deltaMs, centre, pps);
    store.previewTrim(drag.id, drag.in0, drag.out0 + (edge - drag.slotStart - drag.dur0) * drag.speed);
    const clip = findClip(store.manifest.value, drag.id);
    const outMs = clip?.outMs ?? drag.out0;
    if (outMs !== drag.lastValue) {
      drag.lastValue = outMs;
      const duration = (outMs - (clip?.inMs ?? drag.in0)) / drag.speed;
      store.seek(drag.slotStart + Math.max(0, duration - EDGE_FRAME_MS));
    }
  }

  /**
   * One frame of a video layer being carried along the timeline. It keeps its length and whichever
   * of its two edges comes near something sticks to it.
   *
   * It can go no further than the end of the post. The base track is what fixes how long the post
   * runs and everything over it is cut to that, in the preview and in both native engines, so a
   * layer dragged past the end would be a layer that renders as nothing.
   */
  private applyTrack(drag: TrackDrag): void {
    const store = this.ctx.store;
    const pps = store.pps.value;
    const targets = [...drag.targets, this.centreMs(pps)];
    const hi = Math.max(0, store.totalMs.value - MIN_LAYER_MS);
    let start = clamp(drag.start0 + this.dragDeltaMs(drag, pps), 0, hi);
    const hit = nearestSnap([start, start + drag.lengthMs], targets, pps);
    if (hit) start = clamp(start + hit.shiftMs, 0, hi);
    this.noteSnap(drag, hit?.target ?? null);
    store.setTrackStart(drag.trackId, start, true);
  }

  /**
   * One frame of the end being dragged. It sticks to the same edges everything else on the timeline
   * does, the base track's own end among them, so letting the tail go is one gesture rather than a
   * hunt for the pixel where it disappears.
   */
  private applyEnd(drag: EndDrag): void {
    const store = this.ctx.store;
    const pps = store.pps.value;
    const targets = [...drag.targets, this.centreMs(pps)];
    const wanted = clamp(drag.duration0 + this.dragDeltaMs(drag, pps), drag.minMs, MAX_POST_MS);
    const end = clamp(this.snapEdge(drag, wanted, targets, pps), drag.minMs, MAX_POST_MS);
    /*
     * One call for both halves of the drag. `cutPostTo` hands anything at or past the content
     * straight to `setPostDuration`, so pulling OUT still only makes tail and touches no footage;
     * it is only inside the content that it starts cutting. Deciding here instead would mean this
     * file holding its own copy of where the content ends, and getting it a frame out of date.
     */
    store.cutPostTo(end, true);
  }

  private applyLayer(drag: LayerDrag): void {
    const store = this.ctx.store;
    const pps = store.pps.value;
    const total = store.totalMs.value;
    const deltaMs = this.dragDeltaMs(drag, pps);
    const targets = [...drag.targets, this.centreMs(pps)];

    if (drag.mode === 'start') {
      store.previewOverlayWindow(drag.id, this.snapEdge(drag, drag.start0 + deltaMs, targets, pps), drag.end0);
    } else if (drag.mode === 'end') {
      store.previewOverlayWindow(drag.id, drag.start0, this.snapEdge(drag, drag.end0 + deltaMs, targets, pps));
    } else {
      // The whole window moves, keeping its length; whichever edge comes near something sticks.
      const lo = -drag.start0;
      const hi = Math.max(lo, total - drag.end0);
      let shift = clamp(deltaMs, lo, hi);
      const hit = nearestSnap([drag.start0 + shift, drag.end0 + shift], targets, pps);
      if (hit) shift = clamp(shift + hit.shiftMs, lo, hi);
      this.noteSnap(drag, hit?.target ?? null);
      store.previewOverlayWindow(drag.id, drag.start0 + shift, drag.end0 + shift);
    }
  }

  /** One frame of an audio effect layer's window, as a zoom's: see [applyZoom]. */
  private applyAudioEffect(drag: AudioEffectDrag): void {
    const next = this.dragWindow(drag, MIN_LAYER_MS);
    this.ctx.store.setAudioEffectWindow(drag.id, next.startMs, next.endMs, { coalesce: drag.coalesce });
  }

  /** One frame of a zoom's window: snapped like a layer's, then held between its neighbours. */
  private applyZoom(drag: ZoomDrag): void {
    const next = this.dragWindow(drag, MIN_ZOOM_MS);
    this.ctx.store.setZoomWindow(drag.id, next.startMs, next.endMs, { coalesce: drag.coalesce });
  }

  /** Where a zoom's or an audio effect layer's window goes this frame: snapped, then held between its neighbours. */
  private dragWindow(drag: ZoomDrag | AudioEffectDrag, minMs: number): { startMs: number; endMs: number } {
    const pps = this.ctx.store.pps.value;
    const deltaMs = this.dragDeltaMs(drag, pps);
    const targets = [...drag.targets, this.centreMs(pps)];
    let edge: number;
    if (drag.mode === 'start') edge = this.snapEdge(drag, drag.start0 + deltaMs, targets, pps);
    else if (drag.mode === 'end') edge = this.snapEdge(drag, drag.end0 + deltaMs, targets, pps);
    else {
      // The whole window moves, keeping its length; whichever edge comes near something sticks.
      let start = drag.start0 + deltaMs;
      const hit = nearestSnap([start, start + (drag.end0 - drag.start0)], targets, pps);
      if (hit) start += hit.shiftMs;
      this.noteSnap(drag, hit?.target ?? null);
      edge = start;
    }
    return zoomDragWindow(drag.mode, drag.start0, drag.end0, edge, drag.lo, drag.hi, minMs);
  }

  private applyMusic(drag: MusicDrag): void {
    const store = this.ctx.store;
    const pps = store.pps.value;
    const total = store.totalMs.value;
    const deltaMs = this.dragDeltaMs(drag, pps);
    const targets = [...drag.targets, this.centreMs(pps)];
    const music0 = drag.music0;

    if (drag.mode === 'start') {
      store.previewMusic(musicStartTrim(music0, this.snapEdge(drag, music0.startMs + deltaMs, targets, pps), total));
    } else if (drag.mode === 'end') {
      store.previewMusic(musicEndTrim(music0, this.snapEdge(drag, drag.end0 + deltaMs, targets, pps), total));
    } else {
      const hi = Math.max(0, total - MIN_LAYER_MS);
      let start = clamp(music0.startMs + deltaMs, 0, hi);
      // A looping track with no stop always ends with the video, and so does one the bar had to cut
      // off - one whose length is unknown, or longer than what is left of the video. The bar's right
      // edge is then the video's end rather than the sound's, and snapping to it would hold the whole
      // bar against a line that is not the sound's at all. Only an end the sound really has before
      // the video's - its section running out, or the stop it was given - is worth offering.
      const end = musicWindow({ ...music0, ...musicMovedTo(music0, start, total) }, total).endMs;
      const hit = nearestSnap(end < total ? [start, end] : [start], targets, pps);
      if (hit) start = clamp(start + hit.shiftMs, 0, hi);
      this.noteSnap(drag, hit?.target ?? null);
      // The stop travels with the bar, so what is heard keeps its length.
      store.previewMusic(musicMovedTo(music0, start, total));
    }
  }

  private applyVoice(drag: VoiceDrag): void {
    const store = this.ctx.store;
    const pps = store.pps.value;
    const targets = [...drag.targets, this.centreMs(pps)];
    let start = drag.start0 + this.dragDeltaMs(drag, pps);
    const hit = nearestSnap([start, start + drag.duration], targets, pps);
    if (hit) start += hit.shiftMs;
    this.noteSnap(drag, hit?.target ?? null);
    // The op stops the take at its neighbours and the ends of the video.
    store.previewMoveVoice(drag.id, start);
  }

  private snapEdge(drag: DragBase, edgeMs: number, targets: readonly number[], pps: number): number {
    const hit = nearestSnap([edgeMs], targets, pps);
    this.noteSnap(drag, hit?.target ?? null);
    return hit ? hit.target : edgeMs;
  }

  /** One selection tick each time an edge sticks to something new. */
  private noteSnap(drag: DragBase, target: number | null): void {
    if (target !== null && (drag.snap === null || Math.abs(target - drag.snap) > 1)) {
      this.ctx.store.haptic('selection');
    }
    drag.snap = target;
  }

  /** Scrolls the timeline while a drag holds near either side. Returns whether it scrolled. */
  private edgeAutoScroll(drag: DragBase): boolean {
    const rel = drag.x - drag.viewLeft;
    let velocity = 0;
    if (rel < EDGE_ZONE_PX) {
      velocity = -EDGE_SPEED_PX * Math.min(1, (EDGE_ZONE_PX - rel) / EDGE_ZONE_PX);
    } else if (rel > drag.viewWidth - EDGE_ZONE_PX) {
      velocity = EDGE_SPEED_PX * Math.min(1, (rel - drag.viewWidth + EDGE_ZONE_PX) / EDGE_ZONE_PX);
    }
    if (Math.abs(velocity) < 0.5) return false;
    // Never against the finger. A handle pinned to the side of the viewport begins its drag already
    // inside the edge zone, and scrolling from the first frame would pull the timeline one way while
    // the finger pulls the other - the two cancel and the drag does nothing at all. Only a finger
    // that has actually travelled towards the edge is asking for more timeline that way.
    if (velocity > 0 ? drag.x <= drag.x0 : drag.x >= drag.x0) return false;
    const el = this.scroller();
    const next = clamp(el.scrollLeft + velocity, 0, el.scrollWidth - el.clientWidth);
    if (Math.abs(next - el.scrollLeft) < 0.5) return false;
    el.scrollLeft = next;
    return true;
  }

  /**
   * One frame of a lifted segment.
   *
   * Which of the two drags is live is decided from the finger's ROW and nothing else: back on the
   * row it came off, it is a reorder and the rail answers; on any other row, or in a gap between
   * two, it is a move to another video layer. Lifted clear above the whole stack it is neither, and
   * the segment goes back where it was - the one gesture that has always meant "changed my mind".
   */
  private applyClipReorder(drag: ClipReorderDrag, autoScroll: boolean): boolean {
    const store = this.ctx.store;
    const target = dropTargetAt(drag.y, drag.rows);
    if (!target) {
      this.endDrag(true);
      return false;
    }
    const ownRow = (target.kind === 'base' && drag.fromTrackId === null) || (target.kind === 'track' && target.trackId === drag.fromTrackId);
    const drop = ownRow ? null : target;

    const rel = drag.x - drag.viewLeft;
    let scrolling = false;
    if (autoScroll) {
      // Carrying the segment to another layer scrolls the TIMELINE, because where it lands there is
      // a time; reordering its own row slides the RAIL, because where it lands there is an index.
      if (drop) {
        scrolling = this.edgeAutoScroll(drag);
      } else {
        const railEnd = drag.originX + (drag.count - 1) * drag.pitch + drag.size;
        if (rel < EDGE_ZONE_PX && drag.originX < EDGE_ZONE_PX) {
          drag.originX = Math.min(EDGE_ZONE_PX, drag.originX + REORDER_RAIL_PX);
          scrolling = true;
        } else if (rel > drag.viewWidth - EDGE_ZONE_PX && railEnd > drag.viewWidth - EDGE_ZONE_PX) {
          drag.originX = Math.max(drag.viewWidth - EDGE_ZONE_PX - (drag.count - 1) * drag.pitch - drag.size, drag.originX - REORDER_RAIL_PX);
          scrolling = true;
        }
      }
    }

    const root = this.reorderEl;
    root?.style.setProperty('--ox', `${drag.originX}px`);
    root?.style.setProperty('--lx', `${rel - drag.size / 2}px`);
    root?.style.setProperty('--ly', `${drag.y - drag.tlTop - drag.size / 2}px`);

    if (drop) {
      // The sideways half of the drag is still worth something on another layer: it is where the
      // segment lands in TIME. It sticks to the same edges a layer or a sound sticks to.
      const pps = store.pps.value;
      const targets = [...drag.targets, this.centreMs(pps)];
      drag.atMs = Math.max(0, this.snapEdge(drag, drag.atMs0 + this.dragDeltaMs(drag, pps), targets, pps));
    } else {
      const to = clamp(Math.round((rel - drag.originX - drag.size / 2) / drag.pitch), 0, drag.count - 1);
      if (to !== drag.to) {
        drag.to = to;
        store.haptic('selection');
      }
    }

    if (!sameDrop(drag.drop, drop)) {
      drag.drop = drop;
      // A row lighting up is worth a tick of its own: it is a different landing place, not a
      // different place in the same row.
      store.haptic('selection');
    }
    const view = this.clipReorder.value;
    if (view && (view.to !== drag.to || !sameDrop(view.drop, drag.drop))) {
      this.clipReorder.value = { ...view, to: drag.to, drop: drag.drop };
    }
    return scrolling;
  }

  private applyLayerReorder(drag: LayerReorderDrag, autoScroll: boolean): boolean {
    let scrolling = false;
    if (autoScroll) {
      const rel = drag.y - drag.viewTop;
      const max = this.laneMaxY();
      if (rel < LANE_EDGE_PX && this.laneY > 0) {
        this.setLaneY(this.laneY - LANE_AUTO_PX, max);
        scrolling = true;
      } else if (rel > drag.viewHeight - LANE_EDGE_PX && this.laneY < max) {
        this.setLaneY(this.laneY + LANE_AUTO_PX, max);
        scrolling = true;
      }
    }
    const dy = drag.y - drag.y0 + (this.laneY - drag.laneY0);
    drag.row?.style.setProperty('--lift', `${dy}px`);
    const to = clamp(Math.round(drag.from + dy / LANE_PITCH), 0, drag.count - 1);
    if (to !== drag.to) {
      drag.to = to;
      this.ctx.store.haptic('selection');
      this.layerReorder.value = { media: drag.media, id: drag.id, from: drag.from, to };
    }
    return scrolling;
  }

  private endDrag(cancelled: boolean): void {
    const drag = this.drag;
    if (!drag) return;
    if (this.tickRaf) {
      cancelAnimationFrame(this.tickRaf);
      this.tickRaf = 0;
      // The finger's last position may not have been applied yet.
      if (
        !cancelled &&
        (drag.kind === 'trim' ||
          drag.kind === 'track' ||
          drag.kind === 'end' ||
          drag.kind === 'layer' ||
          drag.kind === 'zoom' ||
          drag.kind === 'afx' ||
          drag.kind === 'music' ||
          drag.kind === 'audio' ||
          drag.kind === 'voice' ||
          drag.kind === 'clip-reorder' ||
          drag.kind === 'scrub')
      ) {
        this.applyDrag(drag, false);
        if (this.drag !== drag) return;
      }
    }
    this.drag = null;
    this.dragCursor.value = null;
    this.blockTouchScroll = false;
    const el = this.scroller();
    // The element is taken out of the document before `disconnectedCallback` runs, so a teardown in
    // the middle of a drag arrives here with a scroller that is no longer in it. Such an element
    // reads `scrollLeft` 0, which would look like a scroll all the way back to the start of the
    // video.
    const live = el.isConnected;
    try {
      if (el.hasPointerCapture(drag.pointerId)) el.releasePointerCapture(drag.pointerId);
    } catch {
      // Nothing to release.
    }

    if (drag.kind === 'lanes') {
      const idle = performance.now() - drag.lastT;
      if (live) this.startLaneInertia(idle > 80 ? 0 : drag.velocity, drag.maxY);
      return;
    }

    const scrolled = live && Math.abs(el.scrollLeft - drag.scroll0) >= 1;
    const store = this.ctx.store;
    switch (drag.kind) {
      case 'trim':
        this.trimShift.value = null;
        this.holdWidth.value = 0;
        store.endGesture('Trim');
        break;
      case 'track':
        store.endGesture('Move video');
        break;
      case 'end':
        this.holdWidth.value = 0;
        store.endGesture('Length');
        break;
      case 'layer':
        store.endGesture(drag.mode === 'move' ? 'Move layer' : 'Timing');
        break;
      case 'music':
        store.endGesture('Sound');
        break;
      case 'audio':
        this.audioDrop.value = null;
        if (cancelled) store.cancelGesture();
        else if (drag.drop && drag.mode === 'move') {
          store.cancelGesture();
          store.moveAudioClipToTrack(drag.id, drag.drop, drag.atMs);
        } else store.endGesture(drag.mode === 'move' ? 'Move audio' : 'Trim audio');
        break;
      case 'zoom':
      case 'afx':
        // Nothing to close: every frame was already a coalesced step (see [startZoomDrag]).
        break;
      case 'voice':
        store.endGesture('Move voiceover');
        break;
      case 'clip-reorder':
        this.clipReorder.value = null;
        if (cancelled) break;
        // Another layer, or a layer of its own under the row it was dropped on; otherwise another
        // place in the row it never left.
        if (drag.media === 'audio') {
          if (drag.drop?.kind === 'track') store.moveAudioClipToTrack(drag.id, drag.drop, drag.atMs);
          else if (drag.drop?.kind === 'new') store.moveAudioClipToTrack(drag.id, { kind: 'new', index: drag.drop.index + 1 }, drag.atMs);
          else if (!drag.drop && drag.to !== drag.from) store.reorderAudio(drag.id, drag.to);
        } else if (drag.drop) store.moveClipToTrack(drag.id, drag.drop, drag.atMs);
        else if (drag.to !== drag.from) store.moveClipTo(drag.id, drag.to);
        break;
      case 'layer-reorder': {
        drag.row?.style.removeProperty('--lift');
        this.layerReorder.value = null;
        if (cancelled || drag.to === drag.from) break;
        if (drag.media === 'afx') {
          // Into the place in the stack of the layer whose lane it was dropped on: lanes run top
          // first, the manifest bottom to top, and a layer past the end of the post has no lane.
          const onto = this.afxBars.value[drag.to];
          const toIndex = onto ? store.audioEffects.value.findIndex(layer => layer.id === onto.id) : -1;
          if (toIndex >= 0) store.moveAudioEffectTo(drag.id, toIndex);
          break;
        }
        // Lanes run front-most first; the manifest runs bottom to top.
        const toIndex = drag.count - 1 - drag.to;
        if (store.commit('Layer order', m => moveLayerTo(m, drag.id, toIndex))) store.haptic('light');
        break;
      }
    }
    // A trim showed its edge in the preview, and an edge auto-scroll moved the centre line: either
    // way the playhead goes back under the line, which is where the customer is looking. There is no
    // line to go back to once the timeline is gone.
    if (live && ((drag.kind === 'trim' && drag.moved) || scrolled)) store.seek(this.centreMs());
  }

  /* ========================================================================================= */
  /* Rows, vertically                                                                          */
  /* ========================================================================================= */

  /*
   * Every row pans up and down as one column - the filmstrip and the zoom row as well as the lanes -
   * so a post with more rows than fit is read top to bottom like any other list. The ruler stays
   * where it is and the column pans up under it, so the times a row is read against never leave the
   * screen. The names below still say "lane" from the days when the base track stood still too;
   * `laneY` is how far the whole column is panned.
   */

  /**
   * The rows' vertical offset is ours, not the browser's, so it is clamped again whenever the rows
   * change - and a row selected from elsewhere (a new text, a sheet, a tap on the preview) is
   * scrolled into view.
   *
   * Every signal this reads is one the render has just read, which is what makes it a render hook
   * rather than an effect. The dedupe on the key is what keeps it from scrolling the rows back to
   * the selection on each of the sixty renders a drag elsewhere in the editor costs.
   */
  private clampLanes(): void {
    // Rows that are not panned have nothing to clamp: 0 is already the floor, and finding the
    // ceiling reads `offsetHeight` straight after the patch, which forces a layout on every render -
    // every frame of a pinch zoom among them. The resize observer skips it the same way.
    if (this.laneY > 0) this.setLaneY(this.laneY);
    const selection = this.ctx.store.selection.value;
    const row = this.selectionRow(selection);
    // The ROW a selection is on and not merely which selection it is. A layer sent to the back, a
    // segment carried onto another video layer, or an undo of either is the same selection on a new
    // row - and with more rows than fit on the screen, that row can be out of sight. The two rows at
    // the head of the column never trade places with anything, so they go by name: measuring them
    // would force a layout straight after the patch, and a base segment stays selected through every
    // frame of its own trim.
    const place = row ? (headRow(row) ?? row.offsetTop) : -1;
    const key = `${selectionKey(selection)}@${place}`;
    if (key === this.revealedKey) return;
    this.revealedKey = key;
    this.revealRow(row);
  }

  /** The row the selection is drawn on, or null when it has none on the timeline. */
  private selectionRow(selection: EditorSelection | null): HTMLElement | null {
    const rows = this.rowsEl;
    if (!rows || !selection) return null;
    switch (selection.kind) {
      case 'overlay':
        return rows.querySelector<HTMLElement>(`[data-lane-id="${CSS.escape(selection.id)}"]`);
      case 'music':
        return rows.querySelector<HTMLElement>('[data-row="music"]');
      case 'audio': {
        const track = (this.ctx.store.manifest.value.audioTracks ?? []).find(track => track.clips.some(clip => clip.id === selection.id));
        return track ? rows.querySelector<HTMLElement>(`[data-arow="${CSS.escape(track.id)}"]`) : null;
      }
      case 'voice':
        return rows.querySelector<HTMLElement>('[data-row="voice"]');
      case 'zoom':
        return rows.querySelector<HTMLElement>('[data-row="zoom"]');
      case 'audioEffect':
        return rows.querySelector<HTMLElement>(`[data-afx-lane="${CSS.escape(selection.id)}"]`);
      case 'track':
        return rows.querySelector<HTMLElement>(`[data-tracked-row="${CSS.escape(selection.id)}"]`);
      case 'clip': {
        // The base track pans away with everything else, and a segment on it is selected from
        // outside the timeline too: by touching the video on the preview, or by Edit and Crop.
        const trackId = this.ctx.store.selectedClipTrackId.value;
        return rows.querySelector<HTMLElement>(trackId ? `[data-vrow="${CSS.escape(trackId)}"]` : '[data-vrow="base"]');
      }
    }
  }

  private laneMaxY(): number {
    const view = this.contentEl;
    const rows = this.rowsEl;
    return view && rows ? Math.max(0, rows.offsetHeight - view.clientHeight) : 0;
  }

  private setLaneY(y: number, max = this.laneMaxY()): void {
    const next = clamp(y, 0, max);
    this.laneY = next;
    if (this.rowsEl) this.rowsEl.style.transform = panTransform(next);
    // The add button sits outside the scroller, level with the base track, so it is moved with it.
    if (this.addLayerEl) panAddLayer(this.addLayerEl, next);
  }

  /** The ruler's height, which is the top of the window the rows can be seen in. */
  private rulerH(): number {
    return this.compactSig.value ? 0 : RULER_H;
  }

  private startLaneInertia(velocity: number, max: number): void {
    this.stopLaneInertia();
    if (Math.abs(velocity) < 0.05) return;
    let v = velocity;
    let last = performance.now();
    const step = (now: number): void => {
      const dt = Math.min(32, now - last);
      last = now;
      const before = this.laneY;
      this.setLaneY(before + v * dt, max);
      v *= Math.pow(0.95, dt / 16);
      if (Math.abs(v) < 0.02 || this.laneY === before) {
        this.inertiaRaf = 0;
        return;
      }
      this.inertiaRaf = requestAnimationFrame(step);
    };
    this.inertiaRaf = requestAnimationFrame(step);
  }

  private stopLaneInertia(): void {
    if (this.inertiaRaf) cancelAnimationFrame(this.inertiaRaf);
    this.inertiaRaf = 0;
  }

  /**
   * Scrolls a row into view, measured off the row itself rather than counted in pitches: the rows
   * are no longer all one height now that the video layers are among them, and a count would put a
   * selection under the fold as soon as one of them had been scrolled past.
   */
  private revealRow(row: HTMLElement | null): void {
    const view = this.contentEl;
    if (!view || !row) return;
    const gap = this.compactSig.value ? 4 : 8;
    const bottom = row.offsetTop + row.offsetHeight;
    // Any other row comes to rest just under the ruler, which hides whatever has panned up under it.
    const top = headRow(row) === 'base' ? 0 : row.offsetTop - this.rulerH();
    const height = view.clientHeight;
    if (top < this.laneY) this.setLaneY(top);
    else if (bottom > this.laneY + height) this.setLaneY(bottom - height + gap);
  }

  /* ========================================================================================= */
  /* Render                                                                                    */
  /* ========================================================================================= */

  /**
   * Every conditional block here carries a key, so does every row of every list, and so does every
   * element this file holds on to by hand.
   *
   * The lanes, the two video rows and the four blocks of the column inside the scroller are all
   * `div`s, and Stencil matches unkeyed siblings of the same tag BY POSITION: hiding the ruler in
   * compact mode would patch the ruler's element into the video track's place, taking the
   * filmstrip's images with it. The scroller, the content, the column, the lanes and the add
   * button's layer are keyed for the other half of the same reason: each is an element a listener,
   * a measurement or an imperative style is bound to, and a vdom that rebuilt one of them would
   * leave this component driving a node that is no longer on screen. Neither failure throws and
   * both look right for one frame.
   */
  render() {
    return this.watcher.run(() => {
      const store = this.ctx.store;
      const compact = this.compactSig.value;
      const pad = this.pad.value;
      const cursor = this.dragCursor.value;
      const reorder = this.clipReorder.value;
      const trim = this.trimHandles.value;
      const rows = this.trackRows.value;
      const marks = dropMarks(reorder?.media === 'video' ? reorder.drop : null, rows);
      const tail = this.tail.value;

      return (
        <Host>
          <div
            class={{
              'tl': true,
              'tl--compact': compact,
              'tl--reordering': reorder !== null,
              'tl--dropping': reorder?.drop != null,
              'tl--drag-move': cursor === 'move',
              'tl--drag-resize': cursor === 'resize',
            }}
            key="tl"
            ref={this.keepTl}
          >
            {/* One native horizontal scroller for every row, so they can never drift apart. */}
            <div class="tl__scroller" key="scroller" ref={this.keepScroller}>
              <div class="tl__content" key="content" ref={this.keepContent} style={{ width: `${this.contentWidth.value}px` }}>
                {/* Outside the column, so the rows pan up under it and the times stay in sight. */}
                {compact ? null : this.rulerRow(pad)}

                <div class="tl__rows" key="rows" ref={this.keepRows}>
                  <div
                    class={{
                      'tl__track': true,
                      'tl__vrow': true,
                      'tl__vrow--source': reorder?.media === 'video' && reorder.fromTrackId === null,
                      'tl__vrow--drop': marks.on === 0,
                      'tl__vrow--drop-under': marks.under === 0,
                    }}
                    key="track"
                    data-vrow="base"
                  >
                    {/*
                      Keyed now that the row holds other buttons: the dots are buttons too, and an
                      unkeyed sibling of the same tag is matched by position.
                    */}
                    <button
                      type="button"
                      class="tl__mute"
                      key="mute"
                      data-hit="mute"
                      style={{ left: `${pad - 74}px` }}
                      aria-label={this.originalMuted.value ? 'Turn original sound on' : 'Turn original sound off'}
                    >
                      <ve-icon name={this.originalMuted.value ? 'volume-mute' : 'volume-high'}></ve-icon>
                    </button>

                    {this.segments.value.map(seg => (
                      <div
                        class={{ 'seg': true, 'seg--selected': seg.selected, 'seg--ghost': reorder?.media === 'video' && reorder.drop != null && reorder.id === seg.id }}
                        key={seg.id}
                        data-hit="clip"
                        data-id={seg.id}
                        style={{ left: `${seg.x}px`, width: `${seg.w}px`, transform: seg.shift ? `translateX(${seg.shift}px)` : undefined }}
                      >
                        {this.segmentInner(seg)}
                      </div>
                    ))}

                    {/*
                      The stretch past the base track's last frame, where the picture is black. Drawn
                      so the room a customer has just made reads as room rather than as a timeline
                      that has run out of filmstrip.
                    */}
                    {tail ? <span class="tl__tail" key="tail" aria-hidden="true" style={{ left: `${tail.x}px`, width: `${tail.w}px` }}></span> : null}

                    {/*
                      The dots on the cuts, in the row itself so they scroll and zoom with the
                      filmstrip, and after the segments so they paint over the gap they mark.

                      No `touch-action` of their own: a tap comes through the pointer path by
                      `data-hit`, and a swipe that starts on a dot inherits the row's `pan-x` and
                      scrolls the timeline like a swipe anywhere else on it. The click listener is for
                      the clicks no pointer came before, a screen reader's. Keys are prefixed because
                      the segments beside them are keyed by the very same clip ids.

                      The target is narrowed beside a short segment (see [dotHitWidth]), always about
                      the cut: the width and the margin that centres it are written together.
                    */}
                    {this.transitionDots.value.map(dot => (
                      <button
                        type="button"
                        class={{ 'tl__trans': true, 'tl__trans--set': dot.kind !== null, 'tl__trans--open': dot.open }}
                        key={`trans-${dot.id}`}
                        data-hit="transition"
                        data-id={dot.id}
                        // No `aria-pressed`, although the open dot is lit. Chrome hands a button that has
                        // both an aria-label and aria-pressed to Android as a ToggleButton, and the
                        // WebViews still in use (Chrome 99 on the Samsung A13) send that ToggleButton
                        // with NO text - so TalkBack reads nothing and Maestro finds nothing. The label
                        // already says what the boundary carries, which is the state worth hearing.
                        aria-label={dot.label}
                        style={{ left: `${dot.x}px`, width: `${dot.hit}px`, marginLeft: `${-dot.hit / 2}px` }}
                        onKeyDown={this.onDotKey}
                        onClick={this.onDotClick}
                      >
                        <span class="tl__trans-dot" aria-hidden="true">
                          {dot.kind !== null ? <ve-icon name="transition" key="glyph"></ve-icon> : null}
                        </span>
                      </button>
                    ))}

                    {/* Outside the segments, so one set of arithmetic places every handle on the timeline. */}
                    {trim && trim.trackId === null
                      ? [
                          <span class="handle handle--in" key="trim-in" data-hit="clip-in" data-id={trim.id} style={{ left: `${trim.inX}px` }}></span>,
                          <span class="handle handle--out" key="trim-out" data-hit="clip-out" data-id={trim.id} style={{ left: `${trim.outX}px` }}></span>,
                        ]
                      : null}
                  </div>

                  {this.showZoomRow.value ? this.zoomRow() : null}

                  {/* The lanes are gone under a compact sheet; the Track sheet's own track keeps its row here. */}
                  {compact ? this.trackedLanes() : null}

                  {this.showLanes.value ? this.lanes(compact, pad, rows, marks, reorder) : null}
                </div>
              </div>
            </div>

            {/* Fixed over everything, never part of the scrolling content. */}
            <div class="tl__playhead" key="playhead" aria-hidden="true"></div>

            {/* In compact mode as well: the slim timeline under a sheet is where clips are added too. */}
            {reorder ? (
              this.reorderRail(reorder)
            ) : (
              <div class="tl__add-layer" key="add-layer" ref={this.keepAddLayer}>
                {this.addButton()}
                {store.timelineAddMenuOpen.value ? this.addMenu() : null}
              </div>
            )}
          </div>
        </Host>
      );
    });
  }

  /**
   * The audio effects' lanes: one per layer, the top of the stack first, each with its bar - its
   * effect's sign and name on it - and the selected one's two handles. Held, a bar lifts its lane to
   * carry it up or down the stack. In the slim timeline only the selected one's lane is drawn. Buttons
   * named with their state, never `aria-pressed`, for the reason the zoom bars give; no `touch-action`
   * of their own until selected, so a swipe that starts on one scrolls.
   */
  private afxRows() {
    const handles = this.afxHandles.value;
    const compact = this.compactSig.value;
    const lifted = this.layerReorder.value;
    return this.afxBars.value.map((bar, i) => {
      if (compact && !bar.selected) return null;
      const shift = this.laneShift(i, 'afx');
      return (
        <div
          class={{ 'lane': true, 'lane--lifted': lifted?.media === 'afx' && lifted.id === bar.id }}
          key={`afx-lane-${bar.id}`}
          data-row="afx"
          data-afx-lane={bar.id}
          style={shift ? { transform: shift } : undefined}
        >
          <button
            type="button"
            key={`afx-${bar.id}`}
            class={{ 'item': true, 'item--afx': true, 'item--selected': bar.selected, 'item--glyph': bar.w < LANE_GLYPH_ONLY_PX }}
            data-hit="afx"
            data-id={bar.id}
            aria-label={bar.label}
            style={{ left: `${bar.x}px`, width: `${bar.w}px` }}
            onKeyDown={this.onAfxKey}
            onClick={this.onAfxClick}
          >
            <span class="item__label" aria-hidden="true">
              {laneGlyph(bar.icon)}
              <span class="item__text" key="text">
                {bar.text}
              </span>
            </span>
          </button>
          {handles?.id === bar.id
            ? [
                <span class="handle handle--in" key="afx-in" data-hit="afx-start" data-id={handles.id} style={{ left: `${handles.inX}px` }}></span>,
                <span class="handle handle--out" key="afx-out" data-hit="afx-end" data-id={handles.id} style={{ left: `${handles.outX}px` }}></span>,
              ]
            : null}
        </div>
      );
    });
  }

  /**
   * The zoom row: one bar per zoom, its ramps drawn as a fade at either end so the bar reads as the
   * camera going in, holding and coming back out, and the selected one's two handles.
   *
   * The bars are buttons, named with their state (`Zoom 2.0x, selected`) and never `aria-pressed`,
   * for the reason the dots give. No `touch-action` of their own until selected: a swipe that starts
   * on an unselected bar is the timeline's scroll. Keyed, as every row in this column is.
   */
  private zoomRow() {
    const handles = this.zoomHandles.value;
    return (
      <div class="tl__zoom" key="zoom-row" data-row="zoom">
        {this.zoomBars.value.map(bar => (
          <button
            type="button"
            key={`zoom-${bar.id}`}
            class={{ 'item': true, 'item--zoom': true, 'item--selected': bar.selected }}
            data-hit="zoom"
            data-id={bar.id}
            aria-label={bar.label}
            style={{ 'left': `${bar.x}px`, 'width': `${bar.w}px`, '--ramp-in': `${bar.rampInPx}px`, '--ramp-out': `${bar.rampOutPx}px` }}
            onKeyDown={this.onZoomKey}
            onClick={this.onZoomClick}
          >
            <span class="item__ramp item__ramp--in" aria-hidden="true"></span>
            <span class="item__ramp item__ramp--out" aria-hidden="true"></span>
            <span class="item__label" aria-hidden="true">
              <ve-icon name={bar.follows ? 'videocam-outline' : 'search-outline'}></ve-icon>
              <span class="item__text">{bar.text}</span>
            </span>
          </button>
        ))}
        {handles
          ? [
              <span class="handle handle--in" key="zoom-in" data-hit="zoom-start" data-id={handles.id} style={{ left: `${handles.inX}px` }}></span>,
              <span class="handle handle--out" key="zoom-out" data-hit="zoom-end" data-id={handles.id} style={{ left: `${handles.outX}px` }}></span>,
            ]
          : null}
      </div>
    );
  }

  /**
   * The tracks' rows, and the row a run making a new track fills in, after them: just above the lanes
   * of the layers that follow them in the full timeline, and straight under the filmstrip in the slim
   * one, where the lanes are not drawn (see [trackedRows]).
   */
  private trackedLanes() {
    const rows = this.trackedRows.value;
    const run = this.trackRunRow.value;
    if (!rows.length && !run) return null;
    return [...rows.map(row => this.trackedRow(row)), run ? this.trackRunLane(run) : null];
  }

  /**
   * One track's row: a bar over each stretch of its footage, dark, with the track's colour down its
   * left edge and on the dot before its name, how many layers follow it beside the name, and the strip
   * along its foot; then a marker over each spot to check.
   *
   * The bars are buttons named with their state (`Track 1, 1 spot to check, selected`), never
   * `aria-pressed`, for the reason the zoom bars give, and the markers are buttons of their own. The
   * strip and the markers are keyed by the path they are drawn from, so they are made again - and fade
   * in - when a new one lands. Never `touch-action: none`, selected or not: nothing here is dragged, so
   * a swipe that starts on any of it is the timeline's scroll.
   */
  private trackedRow(row: TrackedRowView) {
    return (
      <div class="lane tl__tracked" key={`tracked-${row.id}`} data-row="tracked" data-tracked-row={row.id} style={{ '--tracked-hue': row.hue }}>
        {row.bars.map((bar, i) => (
          <button
            type="button"
            key={`bar-${i}`}
            class={{ 'item': true, 'item--tracked': true, 'item--selected': row.selected, 'item--tracked-short': bar.short }}
            data-hit="tracked"
            data-id={row.id}
            aria-label={row.label}
            style={{ left: `${bar.x}px`, width: `${bar.w}px` }}
            onKeyDown={this.onTrackedKey}
            onClick={this.onTrackedClick}
          >
            <span class="item__paint" key="paint" aria-hidden="true">
              <span class="item__strip" key={`strip-${row.version}`} style={bar.strip ? { backgroundImage: bar.strip } : undefined}></span>
            </span>
            <span class="item__label" key="label" aria-hidden="true">
              <span class="item__dot" key="dot"></span>
              <span class="item__text" key="text">
                {row.name}
              </span>
              {row.look ? <ve-icon class="item__look" key="look" name={row.look}></ve-icon> : null}
              {row.pinned ? (
                <span class="item__pinned" key="pinned">
                  {row.pinned}
                </span>
              ) : null}
            </span>
          </button>
        ))}
        {row.spots.map(spot => (
          <button
            type="button"
            key={`spot-${row.version}-${spot.id}`}
            class={{ 'tl__spot': true, 'tl__spot--lost': spot.lost }}
            data-hit="tracked-spot"
            data-id={spot.id}
            aria-label={spot.label}
            style={{ left: `${spot.x}px` }}
            onKeyDown={this.onTrackedKey}
            onClick={this.onTrackedClick}
          ></button>
        ))}
      </div>
    );
  }

  /**
   * The row a run making a new track fills in, under the name and in the colour the track will land
   * with: the bar over the stretch the run follows, and in it the fill an effect keeps sized (see
   * [trackRunRow]). A picture and nothing else - the sheet says how far the run has got, and a finger
   * on it is a finger on the timeline, as anywhere else - so it is out of the accessibility tree.
   */
  private trackRunLane(run: TrackRunRowView) {
    return (
      <div class="lane tl__tracked" key="tracked-run" data-row="tracked" aria-hidden="true" style={{ '--tracked-hue': run.hue }}>
        <div
          class={{ 'item': true, 'item--tracked': true, 'item--tracked-run': true, 'item--tracked-short': run.short }}
          key="run"
          style={{ left: `${run.x}px`, width: `${run.w}px` }}
        >
          <span class="item__paint" key="paint">
            <span class="item__fill" key="fill" ref={this.keepRunFill}></span>
          </span>
          <span class="item__label" key="label">
            <span class="item__dot" key="dot"></span>
            <span class="item__text" key="text">
              {run.name}
            </span>
          </span>
        </div>
      </div>
    );
  }

  /**
   * The ruler, and on the end of it the grip that says how long the post runs.
   *
   * Not `aria-hidden` any more, because the grip is a control: it is the only way to make room past
   * the base track, and a row nobody can reach is a feature only a mouse and a finger have.
   */
  private rulerRow(pad: number) {
    const ruler = this.ruler.value;
    return (
      <div class="tl__ruler" key="ruler">
        <div class="tl__ruler-dots" aria-hidden="true" style={{ 'left': `${pad}px`, 'width': `${this.totalPx.value}px`, 'background-size': ruler.dotSize }}></div>
        {ruler.labels.map(label => (
          <span class="tl__ruler-label" aria-hidden="true" key={label.ms} style={{ left: `${label.x}px` }}>
            {label.text}
          </span>
        ))}
        <span
          class={{ 'tl__end': true, 'tl__end--min': this.atMinDuration.value }}
          key="end"
          data-hit="end"
          role="separator"
          aria-label="Video length"
          style={{ left: `${pad + this.totalPx.value}px` }}
        ></span>
      </div>
    );
  }

  /**
   * The sound inside a video, along the foot of its own filmstrip.
   *
   * A band rather than the full height the audio lanes use: the picture is what a customer reads a
   * video segment by, and a wave drawn over all of it would be competing with the thing it is
   * meant to annotate. Nothing at all when the clip is muted or turned to zero - see `clipWaves`.
   *
   * No clip wrapper of its own: `.seg__frames` is already `overflow: hidden` with the segment's
   * corner radius, which is exactly the box this has to stay inside.
   */
  private clipWave(id: string) {
    const wave = this.clipWaves.value.get(id);
    if (!wave) return null;
    return (
      <svg
        class="seg__wave"
        key="wave"
        width={wave.w}
        height="100%"
        viewBox={`0 0 ${wave.w} ${WAVE_VIEW_H}`}
        preserveAspectRatio="none"
        aria-hidden="true"
        style={{ left: `${wave.x}px` }}
      >
        <path d={wave.d}></path>
      </svg>
    );
  }

  /** The filmstrip of one segment, and the border and chip it wears while it is selected. */
  private segmentInner(seg: SegmentView | TrackSegmentView) {
    return [
      <div class="seg__frames" key="frames">
        {seg.tiles.map(tile =>
          tile.url ? (
            // The key is the tile's place on the SOURCE grid and both branches carry the same one:
            // keyed by position instead, every `src` would be repointed each time the render window
            // moved, which is a flash of grey across the whole strip on every chunk of scrolling.
            <img class="seg__tile" key={tile.key} src={tile.url} style={{ left: `${tile.x}px` }} decoding="async" draggable={false} alt="" />
          ) : (
            <span class="seg__tile seg__tile--empty" key={tile.key} style={{ left: `${tile.x}px` }}></span>
          ),
        )}
        {this.clipWave(seg.id)}
      </div>,
      seg.selected ? <span class="seg__border" key="border"></span> : null,
      /*
       * The one thing on a segment that is not decoration.
       *
       * Drawn INSTEAD of the duration chip, and whether or not the segment is selected, because a
       * clip whose file has gone is not a detail of the selection - it is the reason the stage is
       * black, and the customer has to see it without hunting for it. An empty filmstrip cannot
       * carry that news: grey tiles are also what a strip that has not finished cutting looks like.
       *
       * It is a button because there IS something to do about it. Replacing keeps the segment's
       * length and every edit made to it, so the post survives its missing clip being swapped for
       * the file the customer still has.
       */
      seg.missing ? (
        <button type="button" class="seg__missing" key="missing" aria-label="Replace missing video" onClick={event => this.onReplaceMissing(event, seg.id)}>
          Video missing
        </button>
      ) : seg.selected ? (
        <span class="seg__chip" key="chip">
          {seg.chip}
        </span>
      ) : null,
    ];
  }

  /**
   * Picks a new file for a clip whose own has gone.
   *
   * The tap is stopped here rather than allowed through, because the segment underneath treats a
   * tap as "select me" and the picker would then open behind a selection change. Selecting first is
   * still needed: replacing acts on the selected clip, and the badge can be tapped on a segment
   * that is not the selected one.
   */
  private onReplaceMissing(event: Event, id: string): void {
    event.stopPropagation();
    this.ctx.store.select({ kind: 'clip', id });
    void this.ctx.media.replaceSelectedClip();
  }

  /**
   * Everything under the base track (and the zoom row): the extra video layers first, then a lane
   * for each overlay, the sound and the voiceover. All of it pans up and down with the filmstrip above
   * it, as one column, under the ruler - see `laneY`. There is no cap on how many video layers a post
   * may have, and fifteen rows of 48 px is three times the whole timeline.
   */
  private lanes(compact: boolean, pad: number, rows: TrackRowView[], marks: { on: number; under: number }, reorder: ClipReorderView | null) {
    const layerHandles = this.layerHandles.value;
    const trim = this.trimHandles.value;
    return (
      <div class={{ 'tl__lanes': true, 'tl__lanes--reordering': this.layerReorder.value !== null }} key="lanes" ref={this.keepLanes}>
        {rows.map((row, i) => (
          <div
            class={{
              'tl__track2': true,
              'tl__vrow': true,
              'tl__vrow--source': reorder?.media === 'video' && reorder.fromTrackId === row.id,
              'tl__vrow--drop': marks.on === i + 1,
              'tl__vrow--drop-under': marks.under === i + 1,
            }}
            key={row.id}
            data-vrow={row.id}
          >
            {row.segments.map(seg => (
              <div
                class={{
                  'seg': true,
                  'seg--extra': true,
                  'seg--selected': seg.selected,
                  'seg--ghost': reorder?.media === 'video' && reorder.drop != null && reorder.id === seg.id,
                }}
                key={seg.id}
                data-hit="track-clip"
                data-id={seg.id}
                style={{ left: `${seg.x}px`, width: `${seg.w}px` }}
              >
                {this.segmentInner(seg)}
              </div>
            ))}

            {/* Every layer is trimmed on its own, by the same two handles the base track has. */}
            {trim?.trackId === row.id
              ? [
                  <span class="handle handle--in" key="trim-in" data-hit="clip-in" data-id={trim.id} style={{ left: `${trim.inX}px` }}></span>,
                  <span class="handle handle--out" key="trim-out" data-hit="clip-out" data-id={trim.id} style={{ left: `${trim.outX}px` }}></span>,
                ]
              : null}
          </div>
        ))}

        {/* The tracks, just above the lanes of the layers that follow them. */}
        {compact ? null : this.trackedLanes()}

        {compact
          ? null
          : this.layerLanes.value.map((lane, i) => {
              const shift = this.laneShift(i, 'overlay');
              return (
                <div
                  class={{ 'lane': true, 'lane--lifted': this.layerReorder.value?.id === lane.id }}
                  key={lane.id}
                  data-lane-id={lane.id}
                  style={shift ? { transform: shift } : undefined}
                >
                  <div
                    class={{ 'item': true, 'item--selected': lane.selected, 'item--glyph': lane.w < LANE_GLYPH_ONLY_PX }}
                    data-hit="layer"
                    data-id={lane.id}
                    data-kind={lane.kind}
                    style={{ 'left': `${lane.x}px`, 'width': `${lane.w}px`, '--ramp-in': `${lane.rampInPx}px`, '--ramp-out': `${lane.rampOutPx}px` }}
                  >
                    {/* The layer arriving and leaving, as the zoom bar draws its camera's: a fade at each end. */}
                    <span class="item__ramp item__ramp--in" aria-hidden="true"></span>
                    <span class="item__ramp item__ramp--out" aria-hidden="true"></span>
                    <span class="item__label">{this.laneLabel(lane)}</span>
                  </div>
                  {lane.selected && layerHandles
                    ? [
                        <span class="handle handle--in" key="layer-in" data-hit="layer-start" data-id={layerHandles.id} style={{ left: `${layerHandles.inX}px` }}></span>,
                        <span class="handle handle--out" key="layer-out" data-hit="layer-end" data-id={layerHandles.id} style={{ left: `${layerHandles.outX}px` }}></span>,
                      ]
                    : null}
                </div>
              );
            })}

        {this.showAfxRow.value ? this.afxRows() : null}
        {compact ? null : this.audioLanes.value.map((lane, i) => this.audioRow(lane, i))}
        {compact || (this.audioLanes.value.length && !this.ctx.store.manifest.value.music) ? null : this.musicRow(pad)}
        {this.showVoiceLane.value ? this.voiceRow() : null}
      </div>
    );
  }

  /**
   * A lane's glyph first, then which one it is: a sticker's picture, a photo's thumbnail, its words -
   * and before the words, on a layer that follows a track, a dot in that track's colour, so what
   * follows what reads down the timeline from the track's row to the lanes under it. After the words,
   * on a layer behind the people, two people, and the words say so to a screen reader too.
   */
  private laneLabel(lane: LayerLaneView) {
    const words = (
      <span class="item__text" key="text">
        {lane.label}
      </span>
    );
    const text = lane.behind
      ? [
          words,
          <span class="item__behind" key="behind">
            <ve-icon name="people" aria-hidden="true"></ve-icon>
            <span class="tl__hidden-name">, behind people</span>
          </span>,
        ]
      : words;
    const follow = lane.follow ? <span class="item__follow" key="follow" aria-hidden="true" style={{ background: lane.follow }}></span> : null;
    switch (lane.kind) {
      case 'sticker':
        return [
          laneGlyph(LAYER_GLYPHS.sticker),
          lane.emoji ? (
            <span class="item__emoji" key="emoji">
              {lane.emoji}
            </span>
          ) : lane.image ? (
            <img class="item__sticker" key="sticker" src={lane.image} alt="" draggable={false} />
          ) : null,
          follow,
          text,
        ];
      case 'image':
        return [
          laneGlyph(LAYER_GLYPHS.image),
          lane.image ? <img class="item__thumb" key="thumb" src={lane.image} alt="" draggable={false} decoding="async" /> : null,
          follow,
          text,
        ];
      default:
        return [laneGlyph(LAYER_GLYPHS[lane.kind]), follow, text];
    }
  }

  /**
   * The picture of a sound, inside the bar that carries it. Null while it is still being measured,
   * and for a file this browser could not decode - both of which leave the bar as it was.
   *
   * Sized in real pixels across and in percent down: the `viewBox` is as wide as the slice being
   * drawn and always [WAVE_VIEW_H] tall, and `preserveAspectRatio="none"` stretches that height to
   * whatever the lane is. So the 40 px lane and the 36 px one above an open sheet share one path,
   * with nothing measured and nothing redrawn when a sheet opens.
   *
   * The wrapper is what clips it, and it is needed for two reasons at once: the slice is rounded
   * UP to whole bars, so it can finish a couple of pixels past the item's right edge, and the item
   * is a rounded rectangle whose corners a full-height bar at either end would paint outside of.
   * It cannot simply go on `.item`: an `overflow` there would make the item its own scroll
   * container and `.item__label`, which is sticky, would stop following the scroll.
   *
   * `pointer-events: none` keeps the whole thing out of the way of `[data-hit]`, the way the
   * filmstrip's tiles are.
   */
  private waveSvg(wave: WaveView | null) {
    if (!wave) return null;
    return (
      <span class="item__wave-clip" key="wave" aria-hidden="true">
        <svg class="item__wave" width={wave.w} height="100%" viewBox={`0 0 ${wave.w} ${WAVE_VIEW_H}`} preserveAspectRatio="none" style={{ left: `${wave.x}px` }}>
          <path d={wave.d}></path>
        </svg>
      </span>
    );
  }

  private audioRow(lane: AudioLaneView, index: number) {
    const lift = this.clipReorder.value;
    const audioLift = lift?.media === 'audio' ? lift : null;
    const drop = audioLift?.drop ? (audioLift.drop.kind === 'new' ? { ...audioLift.drop, index: audioLift.drop.index + 1 } : audioLift.drop) : this.audioDrop.value;
    const on = drop?.kind === 'track' && drop.trackId === lane.id;
    const before = drop?.kind === 'new' && drop.index === index;
    const waves = this.audioWaves.value;
    return (
      <div
        class={{
          'lane': true,
          'lane--audio-source': audioLift?.fromTrackId === lane.id,
          'tl__vrow--drop': audioLift !== null && on,
          'tl__vrow--drop-under': audioLift?.drop?.kind === 'new' && audioLift.drop.index === index,
          'lane--audio-drop': audioLift === null && on,
          'lane--audio-new-before': audioLift === null && before,
          'lane--audio-new-after': audioLift === null && drop?.kind === 'new' && drop.index === this.audioLanes.value.length && index === this.audioLanes.value.length - 1,
        }}
        key={`audio-${lane.id}`}
        data-arow={lane.id}
      >
        {lane.clips.map(clip => {
          const handles = clip.selected ? edgeHandles(clip.x, clip.w) : null;
          return [
            <div
              class={{
                'item': true,
                'item--music': true,
                'item--selected': clip.selected,
                'item--glyph': clip.w < LANE_GLYPH_ONLY_PX,
                'item--ghost': audioLift?.drop != null && audioLift.id === clip.id,
              }}
              key={clip.id}
              data-hit="audio"
              data-id={clip.id}
              style={{ left: `${clip.x}px`, width: `${clip.w}px` }}
            >
              {this.waveSvg(waves.get(clip.id) ?? null)}
              <span class="item__label">
                {laneGlyph('musical-note')}
                <span class="item__text" key="text">
                  {clip.label}
                </span>
              </span>
            </div>,
            handles ? <span class="handle handle--in" key={`${clip.id}-in`} data-hit="audio-start" data-id={clip.id} style={{ left: `${handles.inX}px` }}></span> : null,
            handles ? <span class="handle handle--out" key={`${clip.id}-out`} data-hit="audio-end" data-id={clip.id} style={{ left: `${handles.outX}px` }}></span> : null,
          ];
        })}
      </div>
    );
  }

  private applyAudio(drag: AudioDrag): void {
    const store = this.ctx.store;
    const pps = store.pps.value;
    const total = store.totalMs.value;
    const deltaMs = this.dragDeltaMs(drag, pps);
    const targets = [...drag.targets, this.centreMs(pps)];
    if (drag.mode === 'start') {
      store.previewAudioClip(drag.id, musicStartTrim(drag.music0, this.snapEdge(drag, drag.music0.startMs + deltaMs, targets, pps), total));
    } else if (drag.mode === 'end') {
      store.previewAudioClip(drag.id, musicEndTrim(drag.music0, this.snapEdge(drag, drag.end0 + deltaMs, targets, pps), total));
    } else {
      drag.atMs = Math.max(0, this.snapEdge(drag, drag.music0.startMs + deltaMs, targets, pps));
      const drop = this.audioDropTarget(drag.y, drag.fromTrackId);
      store.previewMoveAudio(drag.id, drag.atMs);
      if (!sameAudioDrop(this.audioDrop.value, drop)) {
        this.audioDrop.value = drop;
        store.haptic('selection');
      }
      drag.drop = drop;
    }
  }

  private startAudioDrag(base: DragBase, id: string, mode: AudioDrag['mode']): void {
    const store = this.ctx.store;
    const track = (store.manifest.value.audioTracks ?? []).find(track => track.clips.some(clip => clip.id === id));
    const clip = track?.clips.find(clip => clip.id === id);
    if (!track || !clip) return;
    store.pause();
    store.beginGesture();
    this.beginDrag({
      ...base,
      kind: 'audio',
      mode,
      id,
      fromTrackId: track.id,
      music0: clip,
      end0: musicWindow(clip, store.totalMs.value).endMs,
      targets: this.snapTargets(),
      drop: null,
      atMs: clip.startMs,
    });
  }

  private audioDropTarget(y: number, fromTrackId: string): AudioDrag['drop'] {
    const view = this.contentEl?.getBoundingClientRect();
    const lanes = this.lanesEl?.getBoundingClientRect();
    const rows = [...(this.lanesEl?.querySelectorAll<HTMLElement>('[data-arow]') ?? [])];
    // On the lanes as they are on screen: under the filmstrip wherever the pan has put it, and
    // inside the timeline.
    if (!view || !lanes || !rows.length || y < Math.max(view.top, lanes.top) || y > view.bottom) return null;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const rect = row.getBoundingClientRect();
      if (y < rect.top) return { kind: 'new', index: i };
      if (y <= rect.bottom) {
        const trackId = row.dataset['arow'];
        return trackId && trackId !== fromTrackId ? { kind: 'track', trackId } : null;
      }
    }
    return { kind: 'new', index: rows.length };
  }

  private musicRow(pad: number) {
    const music = this.musicLane.value;
    const handles = this.musicHandles.value;
    return (
      <div class="lane" key="music-lane" data-row="music">
        {music ? (
          [
            <div
              class={{ 'item': true, 'item--music': true, 'item--selected': music.selected, 'item--glyph': music.w < LANE_GLYPH_ONLY_PX }}
              key="music"
              data-hit="music"
              style={{ left: `${music.x}px`, width: `${music.w}px` }}
            >
              {this.waveSvg(this.musicWave.value)}
              <span class="item__label">
                {laneGlyph('musical-note')}
                <span class="item__text" key="text">
                  {music.label}
                </span>
              </span>
            </div>,
            handles ? <span class="handle handle--in" key="music-in" data-hit="music-start" style={{ left: `${handles.inX}px` }}></span> : null,
            handles ? <span class="handle handle--out" key="music-out" data-hit="music-end" style={{ left: `${handles.outX}px` }}></span> : null,
          ]
        ) : (
          <button
            type="button"
            class="item item--add-sound"
            key="add-sound"
            data-hit="add-sound"
            style={{ left: `${pad}px`, width: `${this.addSoundWidth.value}px` }}
            onClick={this.onAddSoundClick}
          >
            <span class="item__label">
              <ve-icon name="musical-note"></ve-icon>
              <span class="item__text">Add sound</span>
            </span>
          </button>
        )}
      </div>
    );
  }

  private voiceRow() {
    // Where the bar starts only. Its width follows the playhead and is not the render's to draw.
    const recordingX = this.recordingX.value;
    const waves = this.voiceWaves.value;
    return (
      <div class="lane" key="voice-lane" data-row="voice">
        {this.voiceLane.value.map(take => (
          <div
            class={{ 'item': true, 'item--voice': true, 'item--selected': take.selected, 'item--glyph': take.w < LANE_GLYPH_ONLY_PX }}
            key={take.id}
            data-hit="voice"
            data-id={take.id}
            style={{ left: `${take.x}px`, width: `${take.w}px` }}
            // An image, named. A label on a div with no role is not a name ARIA allows, and Android's
            // WebView dropped it: the take reached the tree with no name, so TalkBack said nothing
            // and editor-voiceover.yaml could not tap "Voiceover". An image's label is its content
            // description on Android and its label in VoiceOver. Not a button, although a finger
            // selects it: that tap comes through the pointer path by `data-hit` and the take has no
            // click of its own, so a screen reader's double tap on a "button" would do nothing.
            role="img"
            aria-label="Voiceover"
          >
            {this.waveSvg(waves.get(take.id) ?? null)}
            <span class="item__label">{laneGlyph('mic')}</span>
          </div>
        ))}
        {recordingX !== null ? (
          <div class="item item--recording" key="recording" ref={this.keepRecording} style={{ left: `${recordingX}px` }}>
            <span class="item__label">{laneGlyph('mic')}</span>
          </div>
        ) : null}
      </div>
    );
  }

  private reorderRail(reorder: ClipReorderView) {
    return (
      <div
        class="tl__reorder"
        key="reorder"
        ref={this.keepReorder}
        aria-hidden="true"
        style={{
          '--size': `${reorder.size}px`,
          '--rail-top': `${reorder.railTop}px`,
          '--ox': `${reorder.ox0}px`,
          '--lx': `${reorder.lx0}px`,
          '--ly': `${reorder.ly0}px`,
        }}
      >
        <div class="tl__reorder-rail" key="rail">
          {this.reorderSlots.value.map(thumb => (
            <div class={{ 'rtile': true, 'rtile--audio': reorder.media === 'audio' }} key={thumb.id} style={{ transform: `translateX(${thumb.x}px)` }}>
              {this.reorderTile(thumb)}
            </div>
          ))}
        </div>
        <div class={{ 'rtile': true, 'rtile--lifted': true, 'rtile--audio': reorder.media === 'audio' }} key="lifted">
          {this.reorderTile(reorder.thumbs.find(thumb => thumb.id === reorder.id))}
        </div>
      </div>
    );
  }

  private reorderTile(thumb: ClipReorderView['thumbs'][number] | undefined) {
    if (!thumb) return null;
    if (thumb.url) return <img src={thumb.url} alt="" draggable={false} decoding="async" />;
    if (!thumb.label) return null;
    return [
      thumb.wave ? (
        <svg class="rtile__wave" viewBox={`0 0 ${thumb.wave.w} ${WAVE_VIEW_H}`} preserveAspectRatio="none">
          <path d={thumb.wave.d}></path>
        </svg>
      ) : null,
      <ve-icon name="musical-note"></ve-icon>,
      <span class="rtile__label">{thumb.label}</span>,
    ];
  }

  private addButton() {
    return (
      <button type="button" class="tl__add" key="add" aria-haspopup="menu" aria-expanded={String(this.ctx.store.timelineAddMenuOpen.value)} onClick={this.toggleAddMenu}>
        <ve-icon name="add"></ve-icon>
        {/*
          Named by its own words, not an `aria-label`: beside `aria-haspopup` a label is not the name
          on Android's WebView, and "Add to timeline" is what TalkBack reads and the flows tap. See
          `.sheet__hidden-name` in sheet-common.css.
        */}
        <span class="tl__hidden-name">Add to timeline</span>
      </button>
    );
  }

  private addMenu() {
    return (
      <div class="tl__add-menu" key="add-menu" role="menu" aria-label="Add to timeline" onKeyDown={this.onAddMenuKey}>
        <button type="button" role="menuitem" disabled={!this.ctx.store.canAddClip.value} onClick={this.addVideo}>
          Video
        </button>
        <button type="button" role="menuitem" onClick={this.addAudio}>
          Audio
        </button>
      </div>
    );
  }
}

/**
 * Which cursor a drag takes, or null while none is running.
 *
 * An edge being pulled is the resize arrows; everything else - carrying a layer to another time,
 * lifting a segment, scrolling the lanes, pulling the whole timeline along - is the closed hand,
 * because all of them are the same act of having hold of something.
 */
type DragCursor = 'move' | 'resize' | null;

function dragCursor(drag: TimelineDrag): DragCursor {
  if (drag.kind === 'trim' || drag.kind === 'end') return 'resize';
  // A layer's and a sound's two edge modes trim; the third moves the whole window.
  if ((drag.kind === 'layer' || drag.kind === 'zoom' || drag.kind === 'afx' || drag.kind === 'music' || drag.kind === 'audio') && (drag.mode === 'start' || drag.mode === 'end'))
    return 'resize';
  return 'move';
}

/**
 * Which video row a live drop is pointing at, both counted from the base track at 0: `on` is a row
 * the segment would land on, `under` a row a new layer would open beneath. -1 is neither.
 */
function dropMarks(drop: ClipDropTarget | null, rows: readonly TrackRowView[]): { on: number; under: number } {
  if (!drop) return { on: -1, under: -1 };
  if (drop.kind === 'new') return { on: -1, under: drop.index };
  if (drop.kind === 'base') return { on: 0, under: -1 };
  const i = rows.findIndex(row => row.id === drop.trackId);
  return { on: i < 0 ? -1 : i + 1, under: -1 };
}

/** Whether two drop targets name the same landing place, `null` (the segment's own row) included. */
function sameDrop(a: ClipDropTarget | null, b: ClipDropTarget | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'track' && b.kind === 'track') return a.trackId === b.trackId;
  if (a.kind === 'new' && b.kind === 'new') return a.index === b.index;
  return true;
}

function sameAudioDrop(a: AudioDrag['drop'], b: AudioDrag['drop']): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === 'track' && b.kind === 'track' ? a.trackId === b.trackId : a.kind === 'new' && b.kind === 'new' && a.index === b.index;
}

/** The tile at the head of a lane that says what kind of thing it carries (see [LAYER_GLYPHS]). */
function laneGlyph(name: EditorIconName) {
  return (
    <span class="item__kind" key="kind" data-glyph={name}>
      <ve-icon name={name}></ve-icon>
    </span>
  );
}

/**
 * The kit's track colours, for a host that has not declared `--ve-track-*` itself: the values in
 * `ve-tokens.css`, which every colour in this component falls back to the same way.
 */
const TRACK_HUE_FALLBACKS: readonly string[] = ['#a6ff2e', '#4dd8ff', '#ff6bd6', '#c77dff', '#6b8cff', '#5cffc8'];

/** Track colour `hue` as the CSS value a track's row, its strip and its followers' dots are drawn in. */
function trackHue(hue: number): string {
  const index = Number.isInteger(hue) && hue >= 0 && hue < TRACK_HUES ? hue : 0;
  return `var(--ve-track-${index}, ${TRACK_HUE_FALLBACKS[index] ?? TRACK_HUE_FALLBACKS[0]})`;
}

/**
 * The name and the colour a new track lands with: the lowest "Track N" no track of the post is called -
 * "Face N" for a run that follows a face - and the colour the fewest of them are drawn in, the first
 * such. The store's own choice when a run lands, made here too so the row a run fills in is the row it
 * lands as - the same name, in the same colour - rather than a placeholder that changes under the
 * customer's eyes as the track arrives.
 */
function nextTrackLook(tracks: readonly EditTrack[], face = false): { name: string; hue: number } {
  return { name: nextTrackName(tracks, face ? 'Face' : 'Track'), hue: nextTrackHue(tracks) };
}

/** A number for each path a track has had, by the path's sample times: see [TrackedRowView.version]. */
const pathVersions = new WeakMap<readonly number[], number>();
let pathCount = 0;

function pathVersion(track: EditTrack): number {
  let version = pathVersions.get(track.atMs);
  if (version === undefined) {
    version = ++pathCount;
    pathVersions.set(track.atMs, version);
  }
  return version;
}

/**
 * Each track's strips, by the stretch of its footage they are drawn over.
 *
 * Made once per track rather than on every change to the post, because the store's `trackRows` is
 * rebuilt on each of those - a sticker pinched on the stage among them - and a strip is a stop pair
 * for every change of health along the track, which for a tracker in two minds is a long string. The
 * track object is the key: the manifest replaces a track to change it. A trim gives the stretch new
 * ends on every frame, so a track's strips are let go of in a batch once there are [STRIPS_KEPT] of
 * them, rather than kept for every frame of every trim.
 */
const stripCache = new WeakMap<EditTrack, Map<string, string | null>>();
const STRIPS_KEPT = 32;

function stripOf(track: EditTrack, health: readonly TrackHealthSpan[], fromMs: number, toMs: number): string | null {
  let byStretch = stripCache.get(track);
  if (!byStretch) {
    byStretch = new Map();
    stripCache.set(track, byStretch);
  }
  const key = `${fromMs}/${toMs}`;
  const kept = byStretch.get(key);
  if (kept !== undefined) return kept;
  if (byStretch.size >= STRIPS_KEPT) byStretch.clear();
  const strip = healthGradient(healthRuns(health, fromMs, toMs));
  byStretch.set(key, strip);
  return strip;
}

/** Each track's spots to check, once per track object, for [stripOf]'s reason. */
const spotCache = new WeakMap<EditTrack, readonly WeakSpot[]>();

function spotsOf(track: EditTrack): readonly WeakSpot[] {
  let spots = spotCache.get(track);
  if (!spots) {
    spots = weakSpots(track);
    spotCache.set(track, spots);
  }
  return spots;
}

/** Places the two edge handles of an item spanning `x` to `x + w` in content px. */
function edgeHandles(x: number, w: number): EdgeHandlesView {
  // The white bar stands 16 px into the start handle's 44 px box and 14 px into the end one's, so
  // these are the box positions that put each bar exactly against its edge of the item.
  return { inX: x - 30, outX: x + w - 14 };
}

/**
 * How far the timeline's rows are panned, as the transform that draws it. Nothing at all at the top
 * rather than a translate of 0: any transform makes the column a stacking context, and the transition
 * dot being dressed would sink under the playhead inside it (see `.tl__trans--open`).
 */
function panTransform(y: number): string {
  return y > 0 ? `translate3d(0, ${-y}px, 0)` : '';
}

/**
 * Pans the add button's layer with the rows, and cuts it off at the foot of the ruler as the rows
 * are: the layer is above the playhead and the ruler is not, so the button cannot pass under it. The
 * cut is in the layer's own, panned, coordinates, which is why it grows by the pan.
 */
function panAddLayer(layer: HTMLElement, y: number): void {
  layer.style.transform = panTransform(y);
  layer.style.clipPath = y > 0 ? `inset(calc(var(--ruler-h) + ${y}px) 0 0 0)` : '';
}

/** Which of the two rows at the head of the column this is - the base track or the zoom row - if either. */
function headRow(row: HTMLElement): 'base' | 'zoom' | null {
  if (row.dataset['vrow'] === 'base') return 'base';
  return row.dataset['row'] === 'zoom' ? 'zoom' : null;
}

function selectionKey(selection: EditorSelection | null): string {
  if (!selection) return '';
  return 'id' in selection ? `${selection.kind}:${selection.id}` : selection.kind;
}

/** Element-wise, for the comparisons the array computeds are built with. */
function sameList<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): boolean {
  return a.length === b.length && a.every((item, i) => same(item, b[i]));
}

function sameTiles(a: readonly FilmTile[], b: readonly FilmTile[]): boolean {
  return sameList(a, b, (x, y) => x.key === y.key && x.x === y.x && x.url === y.url);
}
