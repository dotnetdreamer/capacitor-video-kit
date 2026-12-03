import { cameraAt, type CameraView } from '../../editor/camera';
import type { ComposeCamera } from '../../video-composer/definitions';
import type { EditOutput } from '../../editor/edit-manifest';
import { drawsNothing, layoutRectAt, type LayoutMotions } from '../../editor/layout-motion';
import { compileTransition, lookAt, transitionPreset, type CompiledTransition } from '../../editor/transitions';
import { DEFAULT_FRAME_ASPECT, cropStageBox, orWhole } from '../../state/clip-framing';
import { fold, isIdentity, type ColorMatrix } from '../../video-composer/web/color-matrix';
import { PREVIEW_INTERPOLATION } from '../../video-composer/web/frame-interpolation';
import { pictureDest } from '../../video-composer/web/geometry';
import { Painter, WHOLE_FRAME, type LayerDraw, type LayerSource, type TransitionDraw } from '../../video-composer/web/painter';
import { findClip } from '../../editor';
import type { PreviewVideoLayer } from '../../state/editor-store';
import type { EditorStore } from '../../state/editor-store';
import { ClipMedia } from './clip-media';
import { onPageShown } from './preview-media';
import { PresentedFrames } from './presented-frames';

/**
 * The preview's picture: every video layer composited into ONE canvas by the browser renderer's own
 * `Painter`.
 *
 * The preview used to be a stack of positioned `<video>` elements with CSS doing the placement, the
 * rotation, the colour and the opacity. That could never blend - a blend mode, a transition between
 * two layers, a per-layer effect are all impossible while the compositor is the browser's - and,
 * worse, it was a SECOND implementation of the render contract that agreed with the first only by
 * inspection. This one is not an implementation of anything: it hands the same layers to the same
 * compositor the export uses, so the two cannot drift, and what the customer looks at is literally
 * what `web/render.ts` will draw for the same manifest.
 *
 * The `<video>` elements stay exactly where they were, one per extra video track and two for the
 * base track, still seeked by `PreviewPlayer` and `FollowerVideo`. They are simply invisible now -
 * sources rather than picture. The base track is read from the player as one [BaseShot] a frame,
 * and inside a transition it is painted as the two clips it is, mixed by the painter's own
 * transition drawing, which is the export's.
 * They are NOT `display: none`: some WebViews stop decoding a video that is not laid out, and a
 * source that has stopped decoding is a black layer.
 *
 * Everything that is not picture stays in the DOM above this canvas: the selection box and its
 * handles, the snap guides, the bin, the crop window, the text placeholder, the REC pill, and the
 * layer bitmaps themselves. They need hit testing, or they are chrome, or both.
 *
 * A clip slowed below 1x is the one place the preview draws something other than what an element
 * shows: while it plays, its layer is drawn between the frame its element showed last and the one it
 * shows now, so slow motion glides at the screen's rate the way the export draws it rather than
 * stepping at the footage's rate times the speed. See [PresentedFrames] for how, and for the one
 * source frame it runs behind to do it. The in-between frame is the CROSS-FADE here, where the export
 * follows the motion: the flow costs a phone's GPU more per pair of frames than the preview has per
 * displayed frame - see [PREVIEW_INTERPOLATION] for the measurement.
 */

/** The most device pixels a preview is worth. A 4K post composited at 4K for a 400px box is waste. */
const MAX_PIXEL_RATIO = 2;

/** How long a cutout's reveal takes: the background giving way while a light runs round the subject. */
const CUTOUT_REVEAL_MS = 900;

/**
 * How long the OTHER layers are held back for one that is between sources, before the frame is
 * drawn without it.
 *
 * Only ever reached when some layers are ready and one is not: a frame with nothing in it is never
 * painted over a post that should be showing something, however long the wait has run. That is the
 * rule in [PreviewCanvas.draw], and this is only the bound on how long a clip change may hold its
 * neighbours still so the frame does not tear in half.
 */
const WAIT_FOR_LAYER_MS = 2000;

/**
 * How long a transition's OUTGOING side is waited for, when the incoming side has a frame and it has
 * not, before the frame is painted without it.
 *
 * Paused or scrubbed into a transition, both base elements are seeked at once and land within a
 * seek of each other. Painting the first to land on its own would flash the incoming clip over black
 * on the way to the blended frame, so the frame is held for about one seek. Past that the incoming
 * side is painted alone - the outgoing clip may be a file that will never load - and a transition is
 * never frozen for the two seconds [WAIT_FOR_LAYER_MS] allows a layer.
 */
const TAIL_WAIT_MS = 600;

/**
 * The longest an element playing a new source is left undrawn while it has not shown a frame of it,
 * from the first frame drawn while it plays; see [PreviewCanvas.framed]. Only a WebView whose frame
 * callbacks never come waits this long.
 */
const FIRST_FRAME_WAIT_MS = 1200;

/**
 * After the page comes back from being hidden, on WebKit, a paused canvas draws again this often for as
 * long as an element it draws from has not shown a frame of what it holds; see [PreviewCanvas.revived].
 */
const REVIVE_REDRAW_MS = 250;
/** ...until this long after the last event any of those elements fired, which ends a reload... */
const REVIVE_QUIET_MS = 3000;
/** ...and never for longer than this after the page came back. */
const REVIVE_MAX_MS = 15_000;

let appleWebKit: boolean | null = null;

/**
 * Whether this is Apple's WebKit - Safari, and every WebView on iOS - where reading the first frame
 * of a playing source blocks the page; see [PreviewCanvas.framed]. Asked once.
 */
function waitsForFirstFrame(): boolean {
  if (appleWebKit === null) appleWebKit = typeof navigator !== 'undefined' && /^Apple/.test(navigator.vendor ?? '');
  return appleWebKit;
}

let blink: boolean | null = null;

/**
 * Whether `new VideoFrame(video)` on a PLAYING element names the frame it shows right now, which is
 * what the painter's `skipUnchangedVideo` tells frames apart by: Chromium's engine - Chrome, Edge and
 * every Android WebView, the phones the saving is for. Not Firefox, whose frame of a playing element
 * keeps one timestamp for about a second at a time, so a texture would be held on one picture that
 * long; not WebKit, where reading a playing element's frame can wait on it (see [framed]). Asked once.
 */
function readsPlayingFrames(): boolean {
  // `Chrome/` is in every Chromium engine's name - Chrome, HeadlessChrome, Edge, an Android WebView -
  // and in no other: Chrome on iOS, which is WebKit, calls itself `CriOS`.
  if (blink === null) blink = typeof navigator !== 'undefined' && /Chrome\/\d/.test(navigator.userAgent ?? '') && !waitsForFirstFrame();
  return blink;
}

/**
 * How long after Play the compositor may still spend a frame warming a transition up; see
 * [PreviewCanvas.warmUp]. The elements' own clocks stand still for about this long after a start,
 * so a frame spent here is a frame nobody sees go by.
 */
const WARM_AFTER_PLAY_MS = 250;
/** The most transitions warmed in one frame, so a post dressed with a dozen kinds does not stall one frame by all of them. */
const WARM_PER_FRAME = 3;

/**
 * What a layer is drawn from: the slot a track plays on (see [ClipMedia]), which is its `<video>`
 * element or a picture. A bare element is taken too, which is what the unit tests hand over.
 */
export type PreviewSource = ClipMedia | HTMLVideoElement;

/** What one video track contributes: the element the compositor draws it from. */
interface Source {
  video: PreviewSource;
}

/**
 * The base track at one instant, as ONE reading: the clip under the playhead and the element
 * showing it, and inside a transition the outgoing clip, its element, and how far through the
 * transition the clock is. See [PreviewPlayer.baseShot], which is where it is read.
 *
 * One reading rather than three questions, because the player swaps its two base elements' roles at
 * every cut and every transition, in an animation-frame callback of its own that runs before or
 * after this one in no fixed order. Asked separately, a swap landing between two of the answers
 * would pair one clip's framing with the other clip's picture for a frame - a flash exactly at the
 * cut the two elements exist to make seamless.
 */
export interface BaseShot {
  /**
   * The output instant the shot was read at: the clock's, not the playhead's. The zoom camera is
   * read at this same instant, so the picture and the camera over it come from ONE reading and a
   * zoom cannot run a tick ahead of, or behind, the frame it magnifies. Absent in a hand-built shot,
   * which is what the unit tests make; the canvas then falls back to the attached clock.
   */
  atMs?: number;
  /** The base clip under the playhead - inside a transition, the INCOMING one - as a layer. */
  layer: PreviewVideoLayer;
  /** The element showing it, or null while that element has no frame to give. */
  video: PreviewSource | null;
  /** Its element could not load the clip, so there is nothing worth waiting for. */
  lost: boolean;
  transition: BaseTransitionShot | null;
}

/** The outgoing side of a transition in a [BaseShot]. */
export interface BaseTransitionShot {
  /** The outgoing clip's tail, framed exactly as a base layer is: its own fit, crop, rectangle and angle. */
  layer: PreviewVideoLayer;
  /** The element playing the tail, or null while it has no frame to give. */
  video: PreviewSource | null;
  /** Its element could not load the clip, so there is nothing worth waiting for. */
  lost: boolean;
  /** 0..1 through the transition, read off the clock element at this instant. */
  progress: number;
  compiled: CompiledTransition;
}

/**
 * What is drawn for a layer made from `video`: the layer as made, or - for a slowed clip - the layer
 * drawn between two of its frames. See [PreviewCanvas.slowMotion].
 */
export type SlowMotion = (layer: PreviewVideoLayer, video: PreviewSource, draw: LayerDraw) => LayerDraw;

/** Every layer as it was made: no slow motion anywhere. */
const asMade: SlowMotion = (_layer, _video, draw) => draw;

/** `readyState >= HAVE_CURRENT_DATA`: the element has a frame that `drawImage` can take. */
const HAVE_CURRENT_DATA = 2;

/** The element events that can change what an element shows; see [PreviewCanvas.listenTo]. */
const FRAME_EVENTS = ['loadeddata', 'canplay', 'seeked', 'playing', 'resize', 'timeupdate'] as const;

export class PreviewCanvas {
  private painter: Painter | null = null;
  /** The size the painter was built at, so a resize that changes nothing rebuilds nothing. */
  private width = 0;
  private height = 0;

  /**
   * One entry per EXTRA video track, keyed the way [PreviewVideoLayer.trackId] is. The base track is
   * the [baseFeed]'s once one is attached; a null key here is only ever the base of a canvas that
   * was handed a single element instead, which is what the unit tests build.
   */
  private readonly sources = new Map<string | null, Source>();
  private readonly listeners = new Map<PreviewSource, () => void>();
  /**
   * Per element, on WebKit: the source it holds, whether it has shown a frame of it yet, and since
   * when it has been waiting to; see [framed].
   */
  private readonly starts = new WeakMap<HTMLVideoElement, { src: string; shown: boolean; since: number }>();
  /**
   * Where the base track is read from: the player's [BaseShot], a whole reading at a time. Its two
   * elements are listened to like any other source, because a seek landing on either one is a frame
   * that has changed with nothing in the store moving.
   */
  private baseFeed: (() => BaseShot | null) | null = null;
  private baseElements: PreviewSource[] = [];
  /**
   * The output instant for a frame with no base shot to read it off - the tail past the base track,
   * a post with no clips - so the camera keeps running off the player's clock there too. See
   * [PreviewPlayer.instantMs]. Null only on a canvas built without a player, and then the playhead.
   */
  private clock: (() => number) | null = null;

  private rafId = 0;
  private pending = false;
  private playing = false;
  private destroyed = false;
  /** When the current wait for a layer started, or 0 when nothing is being waited for. */
  private waitingSince = 0;
  /** When the current wait for a transition's outgoing side started; see [TAIL_WAIT_MS]. */
  private tailSince = 0;
  /** The redraw that ends a wait nothing else will end: a paused canvas only draws when told to. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The transitions this painter has drawn at least once; see [warmUp]. A new or resized painter starts cold. */
  private warmed = new Set<string>();
  private playingSince = 0;
  /** The last op list folded into a matrix, and what it folded to. A fold a frame is a fold wasted:
      the list comes off a computed, so an unchanged filter is the very same array. */
  private folded: { ops: unknown; matrix: ColorMatrix | null } | null = null;
  /**
   * The frame before the one each slowed element shows, so a slowed clip is drawn moving between
   * frames rather than stepping from one to the next; see [PresentedFrames]. The copies are the
   * painter's own - textures on the GPU path - made and handed back through it.
   */
  private readonly presented = new PresentedFrames({
    copy: video => this.painter?.copyFrame(video) ?? null,
    release: copy => this.painter?.releaseFrame(copy),
  });

  /**
   * When the page last came back from being hidden, while the paused redraws that follow it are still
   * going, and 0 once they have stopped; when the elements drawn from last fired an event in that time;
   * and the next of those redraws. See [revived].
   */
  private shownAt = 0;
  private eventAt = 0;
  private reviveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Only on WebKit, which is the engine that takes a hidden page's pictures away; see [revived]. */
  private readonly offShown = waitsForFirstFrame() ? onPageShown(() => this.revived()) : null;

  constructor(
    private readonly store: EditorStore,
    private readonly canvas: HTMLCanvasElement,
  ) {}

  /**
   * Told the output instant of every frame this canvas paints, the moment it is painted: what draws something of
   * its own FROM the picture - the people put back over the layers behind them (`MatteCanvas`) - in step with it,
   * so the two are never a frame apart. Not told of a frame the canvas kept rather than painted. Null for nothing.
   */
  onPaint: ((atMs: number) => void) | null = null;

  /**
   * Hands over one track's element, or takes it back with null.
   *
   * Called from the render, as the elements come and go, exactly as the player's own followers are
   * attached. Nothing happens for an element that is already the one attached, which is what makes
   * it safe to call from every render.
   */
  attach(trackId: string | null, video: PreviewSource | null): void {
    const current = this.sources.get(trackId);
    if (current?.video === video) return;
    if (current) this.release(current.video);
    if (!video) {
      this.sources.delete(trackId);
      this.request();
      return;
    }
    this.sources.set(trackId, { video });
    this.listenTo(video);
    this.request();
  }

  /**
   * Hands over the base track: the reading it is drawn from, and the two elements that reading can
   * name, which are listened to exactly as a track's element is. Once, from the component's set-up;
   * the elements live as long as the component does.
   */
  attachBase(feed: () => BaseShot | null, elements: readonly PreviewSource[], clock?: () => number): void {
    for (const video of this.baseElements) this.release(video);
    this.baseFeed = feed;
    this.clock = clock ?? null;
    this.baseElements = [...elements];
    for (const video of this.baseElements) this.listenTo(video);
    this.request();
  }

  /**
   * Every one of these is a moment an element's picture has changed with nothing in the store
   * moving: a source landing, a seek settling, a decoder waking up. While playing the frame loop is
   * already drawing, and a redraw asked for twice in a frame only happens once.
   */
  private listenTo(video: PreviewSource): void {
    const onFrame = () => {
      this.request();
      this.heardFrom();
    };
    for (const type of FRAME_EVENTS) video.addEventListener(type, onFrame);
    // On WebKit each source is followed from the moment it is put on until it has shown a frame;
    // see [framed]. Every load is a source put on, the same file loaded again included; see
    // [followStart].
    const element = video instanceof ClipMedia ? video.element : video;
    const onSource = () => {
      this.followStart(element, true);
      this.heardFrom();
    };
    // Asked to play again before a frame came: the wait is timed afresh from the first draw.
    const onPlay = () => {
      const start = this.starts.get(element);
      if (start && !start.shown) start.since = Number.NaN;
    };
    if (waitsForFirstFrame()) {
      element.addEventListener('loadstart', onSource);
      element.addEventListener('play', onPlay);
      // A source already on - the player can point an element before the canvas is handed it.
      if (element.currentSrc) this.followStart(element);
    }
    this.listeners.set(video, () => {
      for (const type of FRAME_EVENTS) video.removeEventListener(type, onFrame);
      element.removeEventListener('loadstart', onSource);
      element.removeEventListener('play', onPlay);
    });
  }

  /**
   * Follows `element`'s current source until it has shown a frame, which its frame callback says.
   * Asking for the callback is also what has WebKit set up the output a frame is read from, so asked
   * as the source goes on, that is under way long before anything draws from it.
   *
   * `loaded` is a load that has just started - `loadstart` - and it is followed afresh even when it is
   * the file the element had already: a load is a new player on WebKit, with no output and no frame,
   * whatever the URL. That is exactly the load [PreviewPlayer.revive] makes to give a paused element
   * its picture back after a picker has hidden the page, and taken for the source already followed,
   * it was the one load with no frame callback asked for: nothing set the output up, the first draw
   * after it landed asked for the output itself and got an EMPTY frame - WebKit reports HAVE_ENOUGH_DATA
   * at `seeked` and hands `drawImage` nothing for about a second more (iOS 26.5 simulator, 2026-09-29)
   * - and nothing drew again once the frame was there. The stage stayed black until Play, every time
   * a sound was taken from a video: the extraction slows that reload by half a second, so it lands
   * after the sound sheet has closed and the resize has cleared the canvas. Followed afresh, the
   * callback both sets the output up as the load starts and asks for the redraw once the frame is out.
   * Asked the first time an element is handed over, `loaded` is false and a source already followed
   * is left as it is.
   */
  private followStart(element: HTMLVideoElement, loaded = false): void {
    const src = element.currentSrc;
    if (!loaded && this.starts.get(element)?.src === src) return;
    // `since` is when a draw first found it playing without a frame; see [framed].
    const start = { src, shown: false, since: Number.NaN };
    this.starts.set(element, start);
    if (!src || typeof element.requestVideoFrameCallback !== 'function') return;
    element.requestVideoFrameCallback(() => {
      start.shown = true;
      this.request();
    });
  }

  /**
   * Whether a frame can be read out of `video` without the browser blocking the page to wait for one.
   *
   * WebKit reads a frame out of an element through an output it sets up the first time one is asked
   * for, and when the element is PLAYING a source it has not shown a frame of yet, it waits for that
   * output's first frame on the page's own thread - for up to a second, and the whole second when
   * the frame is stuck behind the wait itself. Measured on the iOS 26.5 simulator (2026-09-27): the
   * first frame the template studio drew as its stage started spent 1011-1022 ms in `texImage2D` on
   * every open, with the page frozen and the music let run a second ahead of the picture - and its
   * `playing` event had come before it, so that is no guide. What is, is the element's frame callback,
   * which WebKit calls once a frame has come out of that output. So there, an element playing a
   * source is drawn once it has shown a frame of it, and until then the canvas keeps what it last
   * drew, as it does for any layer that is not ready. [FIRST_FRAME_WAIT_MS] bounds the wait.
   *
   * Nowhere else: Chromium reads a playing element's frame without waiting on it, and never calls the
   * frame callback of these elements at all - they are laid out one pixel wide and invisible - so
   * waiting for it held every cut for the whole bound. A picture and a paused element are drawn
   * exactly as before everywhere.
   */
  private framed(video: PreviewSource, now: number): boolean {
    const element = video instanceof ClipMedia ? (video.isPicture ? null : video.element) : video;
    if (!element || element.paused) return true;
    const start = this.starts.get(element);
    if (!start || start.shown || start.src !== element.currentSrc) return true;
    // Timed from the first draw that finds it playing, not from the load: a source put on well
    // before it is played would otherwise have run the bound out by the time it was.
    if (Number.isNaN(start.since)) start.since = now;
    return now - start.since >= FIRST_FRAME_WAIT_MS;
  }

  /**
   * The canvas's size on screen, in CSS pixels, which is the only thing the painter is sized from.
   *
   * Everything a layer carries is a FRACTION, so the compositing resolution is free to be the
   * screen's rather than the post's: a 4K post drawn into a 400px box is composited at 400px times
   * the device's pixel ratio, capped, and looks identical.
   */
  resize(cssWidth: number, cssHeight: number): void {
    if (this.destroyed || !(cssWidth > 0) || !(cssHeight > 0)) return;
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
    const width = Math.max(2, Math.round(cssWidth * ratio));
    const height = Math.max(2, Math.round(cssHeight * ratio));
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    // The same painter at the new size where it can be: its context, its programs and its textures
    // outlive a size, and a new painter on every sheet opening and closing was a new context and a
    // shader compile on the paused frame the customer was looking at - see [Painter.resize]. One
    // with no live GPU context to keep is built again, which is what brings a lost GPU back, and the
    // old one gives its GL context back first rather than wait to be collected, or a few sheet
    // openings use up every context the page is allowed.
    if (!this.painter?.resize({ width, height })) {
      // The frames held for slowed clips are the old painter's textures, which go with it: they are
      // handed back first, and the next frames presented are copied by the new one.
      this.presented.destroy();
      this.painter?.dispose();
      // Each frame of a playing clip uploaded once rather than on every paint that shows it, where the
      // engine can say which frame that is; see [readsPlayingFrames].
      this.painter = new Painter({ width, height }, this.canvas, {
        interpolation: PREVIEW_INTERPOLATION,
        skipUnchangedVideo: readsPlayingFrames(),
      });
    }
    // Cold again either way. The programs survive a resize but the transitions' frame targets do
    // not, and warming is what makes them at the new size on a paused frame rather than on the first
    // frame of a transition the customer is watching.
    this.warmed = new Set();
    this.request();
  }

  /** While playing, a frame per animation frame; stopped, only when something says it has moved. */
  setPlaying(playing: boolean): void {
    if (this.playing === playing) return;
    this.playing = playing;
    if (playing) this.playingSince = performance.now();
    if (playing) this.startLoop();
    else this.stopLoop();
    this.request();
  }

  /** Draws on the next animation frame. Asking twice before it runs still draws once. */
  request(): void {
    if (this.destroyed || this.pending || this.playing) return;
    this.pending = true;
    requestAnimationFrame(time => {
      this.pending = false;
      this.draw(time);
    });
  }

  /**
   * The page has come back from being hidden: a picker, a call, the home button. A paused canvas then
   * draws again every [REVIVE_REDRAW_MS] until every element it draws from has shown a frame of what
   * it holds - which its frame callback says; see [followStart] - or until [REVIVE_QUIET_MS] after the
   * last event any of them fired, or [REVIVE_MAX_MS] after the page came back.
   *
   * [PreviewPlayer.revive] loads the paused elements again, because a hidden page's paused elements
   * have their pictures taken away, and WebKit gives a reloaded element's first frame no event of its
   * own: it reports HAVE_ENOUGH_DATA and fires `seeked`, `loadeddata` and `canplay` while `drawImage`
   * still gets nothing from it, and the frame itself turns up about a second later with nothing said
   * (measured in the app's WebView on the iOS 26.5 simulator, 2026-09-29). A canvas that only draws
   * when an element says something drew black at those events, and nothing asked it to draw again:
   * the stage stayed black until Play. The frame callback [followStart] asks for on every load is what
   * says the frame is out, and these redraws are for a WebView that does not call it for a paused
   * element. A redraw that finds no frame yet paints no worse than the black that is there already,
   * and a paused canvas is a handful of draws a second for a few seconds, once per return to the page.
   */
  private revived(): void {
    if (this.destroyed) return;
    const now = performance.now();
    this.shownAt = now;
    this.eventAt = now;
    this.request();
    this.keepRedrawing();
  }

  /** An element drawn from has fired an event, which keeps [revived]'s redraws going a while longer. */
  private heardFrom(): void {
    if (!this.shownAt) return;
    this.eventAt = performance.now();
    this.keepRedrawing();
  }

  private keepRedrawing(): void {
    if (this.reviveTimer || this.destroyed) return;
    this.reviveTimer = setTimeout(() => {
      this.reviveTimer = null;
      if (this.destroyed || !this.shownAt) return;
      const now = performance.now();
      if (now - this.shownAt > REVIVE_MAX_MS || now - this.eventAt > REVIVE_QUIET_MS || !this.awaitingFrame()) {
        this.shownAt = 0;
        return;
      }
      this.request();
      this.keepRedrawing();
    }, REVIVE_REDRAW_MS);
  }

  /**
   * Whether any element the canvas draws from holds a source it has not shown a frame of yet, which
   * its frame callback says; see [followStart]. An element with nothing on it, and a picture, have no
   * frame to wait for.
   */
  private awaitingFrame(): boolean {
    const videos = [...this.baseElements, ...[...this.sources.values()].map(source => source.video)];
    return videos.some(video => {
      const element = video instanceof ClipMedia ? (video.isPicture ? null : video.element) : video;
      if (!element?.currentSrc) return false;
      const start = this.starts.get(element);
      return !start || start.src !== element.currentSrc || !start.shown;
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.stopLoop();
    this.offShown?.();
    if (this.reviveTimer) clearTimeout(this.reviveTimer);
    this.reviveTimer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const source of this.sources.values()) this.release(source.video);
    this.sources.clear();
    for (const video of this.baseElements) this.release(video);
    this.baseElements = [];
    this.baseFeed = null;
    this.presented.destroy();
    this.painter?.dispose();
    this.painter = null;
  }

  /* ========================================================================================= */

  /**
   * One composited frame: the colour work, then every layer bottom to top.
   *
   * A layer whose element has no frame to give is the whole reason this can decline to paint at
   * all, and the rule it follows is one line long: NEVER clear the canvas because a layer is
   * missing. Only a post with genuinely nothing on screen is painted black.
   *
   * That is what the per-element hold canvases used to buy with a bitmap copy per clip change, and
   * it is free here - a canvas keeps whatever was last drawn into it. Getting it wrong is not
   * subtle: a `<video>` pointed at a new file has no frame for as long as the load takes, so every
   * source change and every first play would flash black exactly where the holds used to hold.
   *
   * The base track is read from the player as one [BaseShot] - which clip, which element, and inside
   * a transition which other clip and how far through - and painted as a [TransitionDraw] in the
   * base track's place whenever the shot has a transition in it. Every other layer is drawn over it
   * exactly as it is over any frame.
   */
  private draw(now: number = performance.now()): void {
    if (this.destroyed) return;
    const painter = this.painter;
    if (!painter) return;

    // The crop sheet draws its segment as a TOOL rather than as the post - see [layerDraw] - and
    // with no transition either: the tool is about one clip's own picture, and the window drawn over
    // it would be a lie about a frame that was half somebody else's.
    const cropOpen = this.store.panel.value === 'crop';
    // The segment the crop sheet is open on. Null whenever that sheet is shut, which is almost always.
    const cropping = cropOpen ? (this.store.cropClip.value?.id ?? null) : null;
    const frameAspect = this.store.frameAspect.value;
    // Every layer made below - the base, a transition's two sides, each extra track - in focus where
    // its clip has one, after its slow motion, whose two frames are then both focused.
    const moving = this.slowMotion(now, cropping);
    // And cut out where its clip has a cutout, after its focus, as the contract orders them.
    const slowed: SlowMotion = (layer, video, draw) => this.cut(layer, video, this.focused(layer, video, moving(layer, video, draw)), now);

    const draws: (LayerDraw | TransitionDraw)[] = [];
    // How many layers the POST says are on screen, whether or not their elements can supply one.
    let onScreen = 0;
    let missing = false;

    // ONE reading of the base track per frame; see [BaseShot].
    const feed = this.baseFeed;
    const framed = feed ? this.framedShot(feed(), now) : null;
    // The instant this frame is OF: the shot's own reading, or the player's clock where there is no
    // shot. Everything that moves with time is read here - the arrangements' rectangles below and the
    // camera at the end - so a split cannot open a tick ahead of the picture it is opening around.
    const atMs = framed?.atMs ?? this.clock?.() ?? this.store.playheadMs.value;
    // Off - every clip where it rests - for the crop sheet's tool view, which is about one clip's own
    // picture and frames it on a stage that must not move under the finger.
    const motions = cropOpen ? NO_LAYOUT_MOTIONS : this.store.layoutMotions.value;
    const output = this.store.output.value;
    // A base too thin to show at this instant is simply not on screen, rather than a layer to wait for.
    const shot = framed && motions.size > 0 ? movedShot(framed, motions, atMs, output) : framed;
    if (shot) {
      onScreen += 1;
      const base = baseDraw(shot, frameAspect, cropOpen, cropping, slowed);
      if (base.tailComing) {
        // Hold the frame - bounded - rather than flash the incoming side over black on its way to
        // the blended frame; see [TAIL_WAIT_MS].
        const now = performance.now();
        if (this.tailSince === 0) this.tailSince = now;
        const left = TAIL_WAIT_MS - (now - this.tailSince);
        if (left > 0) {
          this.retryIn(left);
          return;
        }
      } else {
        this.tailSince = 0;
      }
      if (base.draw) draws.push(base.draw);
      else missing = true;
    } else {
      this.tailSince = 0;
    }

    for (const layer of orderedLayers(this.store.previewLayers.value)) {
      // The base is the shot's whenever there is a feed, and never also the store's: the store's is
      // the playhead's, which is written a tick behind the clock the shot is read off.
      if (feed && layer.trackId === null) continue;
      const source = this.sources.get(layer.trackId);
      if (!source) continue;
      // Where its arrangement has it at this instant - sliding in, growing out of an edge - or as it
      // rests. Too thin to show, nothing of it is on screen, and there is nothing to wait for either.
      const placed = motions.size > 0 ? movedLayer(layer, motions, atMs, output) : layer;
      if (!placed) continue;
      onScreen += 1;
      const video = source.video;
      if (video.readyState < HAVE_CURRENT_DATA || !(video.videoWidth > 0) || !(video.videoHeight > 0) || !this.framed(video, now)) {
        missing = true;
        continue;
      }
      draws.push(slowed(placed, video, layerDraw(placed, video, frameAspect, cropping === placed.clipId)));
    }

    // Nothing to draw, over a post that should be showing something: KEEP what is on the canvas.
    // Whatever was last composited is a far better picture of the post than black, and black is
    // precisely what this replaced the hold canvases to avoid. It is checked before the wait below
    // and without a bound on purpose - there is no length of wait after which a black frame is the
    // better answer, and the post having nothing on screen at all is the case just past this.
    if (draws.length === 0 && onScreen > 0) return;

    if (missing) {
      const now = performance.now();
      if (this.waitingSince === 0) this.waitingSince = now;
      // SOME of the layers are ready and one is not. Its neighbours are held with it for as long as
      // a load and a seek could honestly take, so a clip change does not tear the frame in half;
      // past that the rest of the post is drawn without it rather than freezing over a layer that
      // may never come.
      if (now - this.waitingSince < WAIT_FOR_LAYER_MS) return;
    } else {
      this.waitingSince = 0;
    }

    // The zoom camera, read at the SAME instant the base picture was: the shot's own reading, or the
    // player's clock where there is no shot. Off - the whole frame - whenever the store says the
    // camera is not live: the crop sheet's tool view, and a zoom's area being drawn in its sheet, whose
    // box is drawn over the unzoomed frame it is chosen from. A scrub in that sheet turns it back on
    // (see [EditorStore.zoomView]). See [cameraDraws].
    const camera = previewCamera(this.store.cameraLive.value, this.store.camera.value, atMs);

    painter.setColour(this.colour(), this.store.previewCss.value);
    // The canvas the post is painted on, exactly as the render paints it; black for a post with none.
    painter.setBackground(this.store.backgroundRgb.value);
    // Warmed with the picture unzoomed: a warm-up frame is thrown away, and it only has to build the
    // transition's programs and targets, which a camera does not change.
    const side = draws[0] ? warmSide(draws[0]) : null;
    if (side) this.warmUp(painter, side);
    painter.paintLayers(cameraDraws(draws, camera));
    this.onPaint?.(atMs);
  }

  /**
   * Draws every transition on the post once, where nobody can see it, before it is ever drawn where
   * somebody can.
   *
   * The painter builds a transition's programs and frame targets the first time a frame has that
   * transition in it, which is the first frame of its window - and compiling shaders and allocating
   * frame-sized textures is a frame's work, dropped at exactly the moment the customer is watching the
   * join they chose. Measured in a headless browser it was a 76 ms frame on a first pass through a
   * dissolve and 43 ms on the second; a phone's GPU compiles faster and still misses a frame.
   *
   * So it is paid where it is free: on a paused frame, or in the first moments of a play, which the
   * elements' own start stall already stands still through. The frame drawn is thrown away - the
   * real one is painted over it in the same task, so the browser never shows it - and each kind is
   * drawn with the current picture on both sides at its poster moment, where every channel it has is
   * moving and so every program it will need is built.
   */
  private warmUp(painter: Painter, side: LayerDraw): void {
    if (this.playing && performance.now() - this.playingSince > WARM_AFTER_PLAY_MS) return;
    let budget = WARM_PER_FRAME;
    for (const slot of this.store.slots.value) {
      const kind = slot.transitionInMs > 0 ? slot.clip.transitionIn?.kind : undefined;
      if (!kind || this.warmed.has(kind)) continue;
      const compiled = compileTransition(kind);
      if (!compiled) continue;
      this.warmed.add(kind);
      const look = lookAt(compiled.curves, transitionPreset(kind)?.posterAt ?? 0.5);
      painter.paintLayers([{ kind: 'transition', from: side, to: side, look, transition: compiled }]);
      if (--budget === 0) return;
    }
  }

  /**
   * What makes a slowed clip's layer move between its frames, for one composited frame at `now`: a
   * layer of a video clip slower than 1x comes back drawn from the frame its element showed before
   * the one it shows now, towards that one - see [PresentedFrames], and [LayerDraw.tween] for how the
   * painter draws it. Every other layer, and a slowed one with no pair to give yet, comes back as it
   * was: the very object.
   *
   * Only while the element is PLAYING: paused, the element's own frame is the exact frame the
   * playhead is on, and that is what is drawn. Never on the segment the crop tool is open on, which
   * is drawn as a tool.
   */
  private slowMotion(now: number, cropping: string | null): SlowMotion {
    return (layer, video, draw) => {
      if (cropping !== null && cropping === layer.clipId) return draw;
      const element = video instanceof ClipMedia ? (video.isPicture ? null : video.element) : video;
      if (!element) return draw;
      const speed = findClip(this.store.manifest.value, layer.clipId)?.speed ?? 1;
      if (!(speed < 1)) return draw;
      const pair = this.presented.tween(element, now);
      // A copy the painter can no longer draw - its context lost since it was made - is no pair.
      const painter = this.painter;
      if (!pair || !painter?.canDraw(pair.from) || (pair.to && !painter.canDraw(pair.to))) return draw;
      if (!(pair.weight > 0)) return { ...draw, source: pair.from };
      return { ...draw, source: pair.from, tween: { source: pair.to ?? draw.source, weight: pair.weight } };
    };
  }

  /**
   * `draw` with its clip's focus at the frame its element shows, where the clip has a focus with a
   * track ready ([EditorStore.focusFrames]); the very object otherwise. A video's source time is its
   * element's own clock - the frame on screen, which the playhead can run a tick ahead of - and a
   * picture's is how far into its segment the playhead is, the time its keys run on.
   */
  private focused(layer: PreviewVideoLayer, video: PreviewSource, draw: LayerDraw): LayerDraw {
    const frames = this.store.focusFrames.value.get(layer.clipId);
    if (!frames) return draw;
    try {
      return { ...draw, focus: frames.at(this.keyedSourceMs(layer, video)) };
    } catch {
      // A track frame that will not decode: the clip is drawn as it is rather than not at all.
      return draw;
    }
  }

  /**
   * `draw` with its clip's cutout at the frame its element shows, where the clip has a cutout with a
   * matte ready ([EditorStore.cutoutFrames]); the very object otherwise, and while the customer holds
   * Compare ([EditorStore.cutoutCompare]). A cutout whose matte has just arrived is revealed over
   * [CUTOUT_REVEAL_MS] ([EditorStore.cutoutReveals]), and this asks for the next frame until it has
   * been, so the reveal plays with the preview paused, which is how a customer cutting a clip out
   * watches it.
   */
  private cut(layer: PreviewVideoLayer, video: PreviewSource, draw: LayerDraw, now: number): LayerDraw {
    if (this.store.cutoutCompare.value) return draw;
    const frames = this.store.cutoutFrames.value.get(layer.clipId);
    if (!frames) return draw;
    let cutout;
    try {
      cutout = frames.at(this.keyedSourceMs(layer, video));
    } catch {
      // A matte frame that will not decode: the clip is drawn as it is rather than not at all.
      return draw;
    }
    const since = this.store.cutoutReveals.value.get(layer.clipId);
    if (since !== undefined && now - since < CUTOUT_REVEAL_MS) {
      const t = Math.max(0, (now - since) / CUTOUT_REVEAL_MS);
      // Out of the picture slowly, then quickly, then settling: an ease in and out.
      cutout.reveal = t * t * (3 - 2 * t);
      this.request();
    }
    return { ...draw, cutout };
  }

  /**
   * The source time a clip's keys are read at for the frame its element shows: a video's element's
   * own clock - the frame on screen, which the playhead can run a tick ahead of - and a picture's how
   * far into its segment the playhead is, the time its keys run on.
   */
  private keyedSourceMs(layer: PreviewVideoLayer, video: PreviewSource): number {
    const element = video instanceof ClipMedia ? (video.isPicture ? null : video.element) : video;
    const clip = element ? null : findClip(this.store.manifest.value, layer.clipId);
    return element ? element.currentTime * 1000 : layer.sourceMs - (clip?.inMs ?? 0);
  }

  /**
   * The base shot with any element that cannot give a frame yet taken out of it - see [framed] - as
   * though it had not loaded: which is what it is waited for as.
   */
  private framedShot(shot: BaseShot | null, now: number): BaseShot | null {
    if (!shot) return null;
    const video = shot.video && !this.framed(shot.video, now) ? null : shot.video;
    const transition = shot.transition;
    const tail = transition?.video && !this.framed(transition.video, now) ? null : (transition?.video ?? null);
    if (video === shot.video && tail === (transition?.video ?? null)) return shot;
    return { ...shot, video, transition: transition ? { ...transition, video: tail } : null };
  }

  /** One redraw, `ms` from now, for a wait that no element event may come to end. */
  private retryIn(ms: number): void {
    if (this.retryTimer || this.playing) return;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        this.request();
      },
      Math.ceil(ms) + 5,
    );
  }

  /** The post's colour as the shader wants it, folded once per filter rather than once per frame. */
  private colour(): ColorMatrix | null {
    const ops = this.store.filterOps.value;
    if (this.folded?.ops === ops) return this.folded.matrix;
    const folded = ops.length === 0 ? null : fold(ops);
    const matrix = folded && !isIdentity(folded) ? folded : null;
    this.folded = { ops, matrix };
    return matrix;
  }

  private startLoop(): void {
    if (this.rafId) return;
    const tick = (time: number) => {
      this.rafId = requestAnimationFrame(tick);
      this.draw(time);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoop(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
  }

  private release(video: PreviewSource): void {
    this.listeners.get(video)?.();
    this.listeners.delete(video);
  }
}

/* -------------------------------------------------------------------------------------------- */

/**
 * The layers in DRAWING order: the base track first, then every other layer bottom to top.
 *
 * The base first whatever its `z`, which is what `render.ts` does - it draws the base track and
 * then the planned tracks - and what the native engines do. `previewLayers` is already sorted by
 * `z`, so the extras come out in their own order with nothing more to do.
 */
export function orderedLayers(layers: readonly PreviewVideoLayer[]): PreviewVideoLayer[] {
  const base = layers.filter(layer => layer.trackId === null);
  return [...base, ...layers.filter(layer => layer.trackId !== null)];
}

/**
 * One layer as the painter takes it, built the way `render.ts` builds the same layer.
 *
 * The two kinds of layer are shaped differently on purpose, because that is how the RENDER shapes
 * them and the whole point of this file is to hand the compositor what the render would:
 *
 *  - the base track's picture is placed by its `rect` INSIDE a destination that is the whole frame,
 *    so the rectangle stays in the framing and `sourceWindow` folds it in with the crop and the fit;
 *  - an extra layer's rectangle IS its destination - the plan turns it into one and takes it off
 *    the clip - so the framing carries only the crop and the fit. It matters: the painter blacks a
 *    layer's own frame before drawing it, and a layer given the whole frame as its destination
 *    would black the whole frame at the layer's opacity and wipe out everything under it.
 *
 * The angle comes off the rectangle either way and the painter turns the layer about that
 * rectangle's centre, so the two agree there as well.
 *
 * An extra layer's destination is its rectangle NARROWED to the shape its picture actually comes
 * out at - see [pictureDest]. The painter blacks a layer's own frame before drawing into it, which
 * is right for the base track, whose bars are the post's own background with nothing underneath
 * them, and wrong for every layer above it, where the same bars are opaque black over somebody
 * else's video. A destination that is already the picture's shape has no bars in it to be the wrong
 * colour, and the picture lands in exactly the same place either way, because `contain` centres it
 * in the rectangle. A `cover` layer keeps its rectangle whole: it fills it by definition.
 *
 * `cropping` is set for the ONE segment the crop sheet is open on, and it is the exception to
 * everything above: that segment is drawn as the crop TOOL needs it rather than as the post will
 * have it - all of the source, no crop applied, on a stage that does not move while the crop
 * changes. See [cropStageBox]. Without it the tool shows the finished picture, which re-fits itself
 * on every frame of an edge drag, so the edge slides out from under the finger and the window
 * appears to do something else entirely. It is false for every other layer and whenever the sheet
 * is shut, and then the preview is exactly what the render draws.
 */
export function layerDraw(layer: PreviewVideoLayer, video: PreviewSource, frameAspect: number = DEFAULT_FRAME_ASPECT, cropping = false): LayerDraw {
  const rotationDeg = layer.rect?.rotationDeg ?? 0;
  const common = {
    source: drawableOf(video),
    sourceWidth: video.videoWidth,
    sourceHeight: video.videoHeight,
    opacity: layer.opacity,
    rotationDeg,
  };
  if (cropping && video.videoWidth > 0 && video.videoHeight > 0) {
    const stage = cropStageBox(video.videoWidth / video.videoHeight, orWhole(layer.rect), frameAspect);
    // `contain` into a box that already IS the source's shape draws all of it, exactly, with no
    // bars - so the window the sheet draws over this is a plain sub-rectangle of it.
    return { ...common, framing: { fit: 'contain' }, dest: stage };
  }
  if (layer.trackId === null) {
    return {
      ...common,
      framing: { fit: layer.fit, crop: layer.crop ?? undefined, rect: layer.rect ?? undefined },
      dest: WHOLE_FRAME,
    };
  }
  const framing = { fit: layer.fit, crop: layer.crop ?? undefined };
  return {
    ...common,
    framing,
    dest: pictureDest(layer.rect ?? WHOLE_FRAME, framing, frameAspect, video.videoWidth, video.videoHeight),
  };
}

/** No clip moving anywhere: what the crop sheet's tool view draws with. */
const NO_LAYOUT_MOTIONS: LayoutMotions = new Map();

/**
 * A layer where its arrangement has it at output instant `atMs`, read through the one helper the
 * render reads the same keys with: the very same object when nothing moves it - every layer of a
 * post with no animated arrangement - a copy carrying the moving rectangle when something does, and
 * null when that rectangle is too thin to show on `output` at all.
 *
 * The copy is the canvas's alone. [EditorStore.previewLayers] keeps every layer's RESTING rectangle,
 * which is what the selection frame, a tap on the picture and a drag all read: a layer is grabbed and
 * moved where it rests, as an animated sticker is, and the store's layers stay the same objects from
 * one playhead write to the next instead of becoming a new rectangle every tick of a scrub.
 */
export function movedLayer(layer: PreviewVideoLayer, motions: LayoutMotions, atMs: number, output: Pick<EditOutput, 'width' | 'height'>): PreviewVideoLayer | null {
  if (!motions.has(layer.clipId)) return layer;
  const rect = layoutRectAt(motions, { id: layer.clipId, rect: layer.rect ?? undefined }, atMs);
  if (rect && drawsNothing(rect, output.width, output.height)) return null;
  return { ...layer, rect };
}

/**
 * A [BaseShot] where the arrangements have it at `atMs`: both of its clips moved by [movedLayer], or
 * null when the base clip itself is too thin to show. A transition's outgoing side too thin to show is
 * handed over as LOST - nothing is coming for it - so the incoming side is drawn on its own rather
 * than the frame being held for a tail that has nothing to draw.
 */
export function movedShot(shot: BaseShot, motions: LayoutMotions, atMs: number, output: Pick<EditOutput, 'width' | 'height'>): BaseShot | null {
  const layer = movedLayer(shot.layer, motions, atMs, output);
  if (!layer) return null;
  const transition = shot.transition;
  if (!transition) return layer === shot.layer ? shot : { ...shot, layer };
  const from = movedLayer(transition.layer, motions, atMs, output);
  if (layer === shot.layer && from === transition.layer) return shot;
  return {
    ...shot,
    layer,
    transition: from ? { ...transition, layer: from } : { ...transition, video: null, lost: true },
  };
}

/**
 * What the painter draws for a source: the slot's live picture - its `<video>`, or the decoded still -
 * or the element itself for a bare one. A still asked before it has decoded answers with its element,
 * which the caller has already refused for having no frame, so it is never actually drawn.
 */
function drawableOf(video: PreviewSource): LayerSource {
  // Taken through [ClipMedia.shown], which is how the slot knows it is on screen.
  return video instanceof ClipMedia ? (video.shown() ?? video.element) : video;
}

/**
 * The camera the preview draws a frame through: the compiled track read at `atMs`, or null - the
 * whole frame, the old path - whenever the store says the camera is not `live`. It is not live while
 * the crop sheet is open, whose stage and window are worked out on the unzoomed frame, nor while a
 * zoom is being edited paused, whose area box is drawn over the unzoomed frame it is chosen from.
 * Everywhere else - playing, scrubbing, paused with nothing zoom-related open - it is, so what the
 * customer sees is what the export will draw.
 */
export function previewCamera(live: boolean, camera: ComposeCamera | null | undefined, atMs: number): CameraView | null {
  return live ? cameraAt(camera, atMs) : null;
}

/**
 * Every VIDEO layer of a frame seen through the zoom camera: the base, each extra track, and both
 * sides of a transition, each side's whole frame through the camera before the transition's look
 * acts on it in output pixels - the order [ComposeCamera] fixes for every engine.
 *
 * The camera rides on each draw as the painter's own `camera` field rather than being folded into
 * `dest` here, so the painter samples the SOURCE through it and a 3x zoom is drawn from the source's
 * pixels, not from an upscaled frame. Overlays never pass through here: in the preview they are DOM
 * over the canvas and stay put by construction, which is the contract's "overlays are not moved".
 *
 * A null camera hands back the very same array, so a post with no zooms - and every moment between
 * zooms - takes the old path exactly, allocation and all.
 */
export function cameraDraws(draws: (LayerDraw | TransitionDraw)[], camera: CameraView | null): (LayerDraw | TransitionDraw)[] {
  if (!camera) return draws;
  return draws.map(draw => {
    if ('kind' in draw && draw.kind === 'transition') {
      return { ...draw, from: draw.from && { ...draw.from, camera }, to: draw.to && { ...draw.to, camera } };
    }
    return { ...(draw as LayerDraw), camera };
  });
}

/** A real picture to warm a transition up with: the base layer, or either side of a transition. */
function warmSide(draw: LayerDraw | TransitionDraw): LayerDraw | null {
  const layer = 'kind' in draw && draw.kind === 'transition' ? (draw.to ?? draw.from) : (draw as LayerDraw);
  return layer && layer.sourceWidth > 0 && layer.sourceHeight > 0 ? layer : null;
}

/**
 * The base track's draw for one [BaseShot], built the way `render.ts` builds the same frame: a plain
 * layer, or - inside a transition - a [TransitionDraw] in the base track's place, each side the
 * very layer [layerDraw] makes of its clip on its own, and the look read off the compiled curves at
 * the shot's progress.
 *
 * A side with no frame to give is handed over as null, which the painter draws as ABSENT: an
 * outgoing side that is still seeking leaves the incoming one over black, and an incoming side
 * leaves the outgoing one as it was - at its FULL level, the picture jumping back to the clip the
 * transition is leaving.
 *
 * So an incoming side that is on its way is not drawn around at all: the base is simply not ready,
 * exactly as it is outside a transition, and the caller keeps the frame it has. It is the element
 * the clock is, and every seek of it - each step of a scrub through the window, the seek a paused
 * playhead lands with - takes it to HAVE_METADATA until the seek is done: 100 to 450 ms on a phone,
 * and the outgoing side's own seek, which is not waited on, is usually done first. Painted anyway,
 * a scrub through a dissolve flickered back to the outgoing clip at every step. Only an incoming
 * clip that could not be loaded is drawn around, because nothing is coming.
 *
 * `tailComing` says the incoming side is ready and the outgoing one is on its way, which is a frame
 * the caller holds for a moment rather than paints; see [TAIL_WAIT_MS]. `cropOpen` draws the base
 * alone whatever the shot says, as the crop tool needs it.
 *
 * `slowed` is handed every layer made here, both sides of a transition included - the outgoing side
 * is a clip playing like any other, and a slowed one steps like any other - and gives back what is
 * to be drawn for it; see [PreviewCanvas.slowMotion]. Absent, every layer is drawn as it is made.
 */
export function baseDraw(
  shot: BaseShot,
  frameAspect: number,
  cropOpen: boolean,
  cropping: string | null,
  slowed: SlowMotion = asMade,
): { draw: LayerDraw | TransitionDraw | null; tailComing: boolean } {
  const to = shot.video ? slowed(shot.layer, shot.video, layerDraw(shot.layer, shot.video, frameAspect, cropping === shot.layer.clipId)) : null;
  const transition = cropOpen ? null : shot.transition;
  if (!transition) return { draw: to, tailComing: false };
  if (!to && !shot.lost) return { draw: null, tailComing: false };
  const from = transition.video ? slowed(transition.layer, transition.video, layerDraw(transition.layer, transition.video, frameAspect)) : null;
  if (!to && !from) return { draw: null, tailComing: false };
  return {
    draw: {
      kind: 'transition',
      from,
      to,
      look: lookAt(transition.compiled.curves, transition.progress),
      transition: transition.compiled,
    },
    tailComing: !!to && !from && !transition.lost,
  };
}
