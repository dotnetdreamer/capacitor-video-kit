import { EDITOR_ICON_VIEW_BOX, EDITOR_ICONS, type EditorIconName } from '../../icons/icons';
import { exportIsland, type CutoutBox } from './export-island';
import {
  ARC,
  type Ball,
  bead,
  CANCEL,
  clamp01,
  cometHead,
  DIM,
  DISC_R,
  DONE,
  DRIP_COLOURS,
  DRIP_EVERY,
  DRIP_EVERY_FULL,
  DRIP_ORDER,
  DRIP_STARTS,
  type DripKind,
  type ExportLayout,
  exportLayout,
  FIRST_LANDS,
  FIRST_LETS_GO,
  firstDrop,
  homeSize,
  itemHanging,
  itemIcon,
  itemLands,
  itemLetsGo,
  LIME,
  type Rgb,
  ringFront,
  ringParts,
  ringRadius,
  SPLAT,
  SPLASH_FROM,
  SPLASH_LIFE,
  splashes,
  smoothstep,
  TARGET_R,
  targetShows,
  TRACK_R,
  wordsShow,
} from './export-show-model';
import {
  type BakedIcon,
  bakeIcon,
  paintBall,
  paintBead,
  paintComet,
  paintDiscEdge,
  paintFlood,
  paintHangingUnder,
  paintIcon,
  paintPicture,
  paintFront,
  paintRing,
  paintSplash,
  paintSplashes,
  paintTick,
} from './export-show-paint';

/**
 * The export screen's show: the light round the island, the drop that becomes the ring, the
 * timeline dripping into it while the video is built, and the way it ends, done or called off.
 *
 * It draws on one canvas from one clock, and everything it draws is worked out from the time alone
 * ([export-show-model]), so `frame(now)` draws the same picture for the same moment whether the
 * browser's loop called it or a test did. The words are drawn too, on their baselines, which is how
 * they were measured; the page has them as a progress bar for a screen reader, and the Cancel
 * button is a real button the show only fades.
 */

export interface ShowParts {
  /** The screen: the box the show fills, and where its CSS variables go. */
  readonly screen: HTMLElement;
  readonly canvas: HTMLCanvasElement;
}

export interface ShowWords {
  readonly title: string;
  readonly hint: string;
}

export interface ShowOptions {
  readonly reducedMotion?: boolean;
  readonly clock?: () => number;
  /** See [ExportShow.setCutouts]. */
  readonly cutouts?: readonly CutoutBox[];
  /**
   * The kinds the timeline's drops come in, in order, played round again from the start: the post's
   * own ([dripOrder]). The post's whole order, [DRIP_ORDER], when not given or empty.
   */
  readonly order?: readonly DripKind[];
  /**
   * The most device pixels the canvas draws per CSS pixel: 3 when not given. 1 is the light show's
   * ([wantsLightShow]): on a screen at twice CSS pixels, a canvas a quarter the size, its lines and
   * words a little softer.
   */
  readonly maxScale?: number;
}

const ICON_OF: Readonly<Record<DripKind, EditorIconName>> = {
  sound: 'musical-note',
  overlay: 'copy-outline',
  text: 'text',
  sticker: 'happy',
  effect: 'sparkles',
  transition: 'transition',
  clip: 'videocam-outline',
};

interface Drip {
  readonly kind: DripKind;
  /** When its drop starts to hang, on the show's clock. */
  readonly start: number;
  /** Started once the figure was at 100%, so it hangs longer ([ITEM_HOLD_FULL]). */
  readonly full: boolean;
  /** Its place in the timeline: every other one throws its splash the other way. */
  readonly index: number;
}

/** When a timeline drop's icon reaches the ring, on the show's clock. */
function lands(drip: Drip): number {
  return drip.start + itemLands(drip.full);
}
/** When the ring is open and settled; nothing ends before then. */
const RING_OPEN = 2233;
/** When everything the intro does is over, its ripple included. */
const SETTLED = 2600;
/** How long a digit takes to roll over (#385 to #388). */
const ROLL = 100;

type Phase =
  | { readonly kind: 'run' }
  | { readonly kind: 'done'; readonly from: number; readonly resolve: () => void; resolved: boolean }
  | { readonly kind: 'cancel'; readonly from: number; readonly snapshot: Snapshot; readonly resolve: () => void; resolved: boolean };

/** What was on the screen when Cancel was pressed, for the pieces that fly home. */
interface Snapshot {
  readonly ring: number;
  readonly kinds: readonly DripKind[];
  readonly drop: Ball | null;
  /**
   * How far the words and the Cancel button had come up ([wordsShow]): a Back pressed before they
   * have fades them from there, not from full.
   */
  readonly words: { readonly alpha: number; readonly lift: number; readonly cancel: number };
}

interface Roll {
  digit: string;
  from: string | null;
  at: number;
}

export class ExportShow {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly clock: () => number;
  private readonly still: boolean;
  private t0 = 0;
  private loop = 0;
  private layout: ExportLayout | null = null;
  private scale = 1;
  private reported = 0;
  private shown = 0;
  private lastNow = 0;
  private fullAt: number | null = null;
  /** When the render first said it was at 100%: drops started from then hang longer. */
  private reportedFullAt: number | null = null;
  private drips: Drip[] = [];
  private nextDrip = DRIP_STARTS[0];
  private dripCount = 0;
  private readonly icons = new Map<DripKind, BakedIcon>();
  private iconImages = new Map<DripKind, HTMLImageElement>();
  private picture: CanvasImageSource | null = null;
  private pictureSize: { width: number; height: number } | null = null;
  /** Brings a picture that changes up to date; see [setPicture]. */
  private refreshPicture: (() => void) | null = null;
  /** Whether [refreshPicture] has run for the frame being drawn. */
  private pictureFresh = false;
  private phase: Phase = { kind: 'run' };
  private rolls: Roll[] = [];
  /** When the figure rolled to nothing, on a cancel; null while it shows. */
  private figureGoneAt: number | null = null;
  private readonly order: readonly DripKind[];
  private readonly maxScale: number;
  private font = 'system-ui, -apple-system, sans-serif';
  private accent: Rgb = LIME;
  private arc: Rgb = ARC;
  private destroyed = false;
  private written = new Map<string, string>();
  /** What the platform says is cut out of the screen; see [setCutouts]. */
  private cutouts: readonly CutoutBox[];

  constructor(
    private readonly parts: ShowParts,
    private readonly words: ShowWords,
    options: ShowOptions = {},
  ) {
    this.ctx = parts.canvas.getContext('2d');
    this.clock = options.clock ?? (() => performance.now());
    this.still = !!options.reducedMotion;
    this.cutouts = options.cutouts ?? [];
    this.order = options.order?.length ? options.order : DRIP_ORDER;
    this.maxScale = Math.max(1, options.maxScale ?? 3);
  }

  /**
   * The boxes the platform says the screen has no pixels in, from the viewport's top left: the
   * phone's camera, which the light then runs round instead of a stand-in ([exportIsland]). A
   * measurement that arrives mid show moves the light, as a new safe area does.
   */
  setCutouts(cutouts: readonly CutoutBox[]): void {
    this.cutouts = cutouts;
    if (this.layout) this.measure();
  }

  /**
   * Starts the show from its first dark frame, now. `manual` leaves the drawing to whoever calls
   * [frame], which is how a test draws exact moments.
   */
  start(manual = false): void {
    this.t0 = this.clock();
    this.lastNow = this.t0;
    this.measure();
    this.loadIcons();
    if (manual) return;
    // The first frame now, before the browser paints the screen: the post's light is round the
    // island in the very first dark frame, never a frame behind it.
    this.frame(this.t0);
    const tick = () => {
      if (this.destroyed) return;
      this.frame(this.clock());
      this.loop = requestAnimationFrame(tick);
    };
    this.loop = requestAnimationFrame(tick);
  }

  /**
   * The picture in the ring: a still of the post, or a canvas that changes as the post plays, which is
   * drawn again every frame - `refresh`, given, is called once on each frame the picture is drawn
   * on, before it is, to bring it up to date. Given no size, it is read off the canvas as each frame
   * is drawn.
   */
  setPicture(picture: HTMLCanvasElement | CanvasImageSource, size?: { width: number; height: number } | null, refresh?: () => void): void {
    this.picture = picture;
    this.pictureSize = size ?? null;
    this.refreshPicture = refresh ?? null;
  }

  /** The picture as it is on this frame: brought up to date the first time a frame asks for it. */
  private pictureNow(): CanvasImageSource | null {
    if (!this.pictureFresh && this.refreshPicture) this.refreshPicture();
    this.pictureFresh = true;
    return this.picture;
  }

  /** How big the picture is now: as given, or as the canvas it is at this moment. */
  private pictureSizeNow(): { width: number; height: number } | null {
    if (this.pictureSize) return this.pictureSize;
    const picture = this.picture as { width?: unknown; height?: unknown } | null;
    return picture && typeof picture.width === 'number' && typeof picture.height === 'number' ? { width: picture.width, height: picture.height } : null;
  }

  setProgress(progress: number): void {
    this.reported = Math.max(this.reported, clamp01(progress));
  }

  /** The video is done: once what is falling has landed, the ring floods and ticks; resolves at the hand-over. */
  complete(): Promise<void> {
    if (this.phase.kind !== 'run') return Promise.resolve();
    const now = this.clock() - this.t0;
    const falling = this.drips.reduce((last, drip) => Math.max(last, lands(drip)), 0);
    const from = this.still ? now : Math.max(now, falling > 0 ? falling + DONE.settle : 0, RING_OPEN);
    this.reported = 1;
    return new Promise(resolve => {
      this.phase = { kind: 'done', from, resolve, resolved: false };
    });
  }

  /** Called off: folds, bursts, flies home and lifts. Resolves once the editor is in view again. */
  cancel(): Promise<void> {
    if (this.phase.kind !== 'run') return Promise.resolve();
    const now = this.clock() - this.t0;
    const drop = firstDrop(this.layoutNow(), now);
    const landed = this.dripCount;
    const kinds: DripKind[] = [];
    for (let i = Math.max(0, landed - 8); i < landed; i++) kinds.push(this.order[i % this.order.length]);
    const snapshot: Snapshot = {
      ring: now >= SPLAT.from ? ringRadius(now) : 0,
      kinds,
      drop: drop?.kind === 'ball' ? drop.ball : null,
      words: wordsShow(this.still ? Math.max(now, SETTLED) : now),
    };
    return new Promise(resolve => {
      this.phase = { kind: 'cancel', from: this.still ? now - CANCEL.fold - CANCEL.burst - CANCEL.home - CANCEL.glow : now, snapshot, resolve, resolved: false };
    });
  }

  destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.loop);
  }

  /** Where the ticked disc is, in the viewport, for the host's next screen to start from. */
  handOver(): { x: number; y: number; radius: number; colour: string } | null {
    if (!this.layout) return null;
    const rect = this.parts.screen.getBoundingClientRect();
    const [r, g, b] = this.accent;
    return { x: rect.left + this.layout.ringX, y: rect.top + this.layout.ringY, radius: DISC_R, colour: `rgb(${r}, ${g}, ${b})` };
  }

  /** Measures the box again, as after a turn of the phone. */
  measure(): void {
    const screen = this.parts.screen;
    const rect = screen.getBoundingClientRect();
    const style = getComputedStyle(screen);
    const safeTop = parseFloat(style.paddingTop) || 0;
    const platform = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.() ?? 'web';
    const island = exportIsland({ left: rect.left, top: rect.top, width: rect.width, viewportWidth: window.innerWidth, safeTop, platform, cutouts: this.cutouts });
    this.layout = exportLayout(rect.width, rect.height, island);
    this.scale = Math.min(this.maxScale, Math.max(1, window.devicePixelRatio || 1));
    const canvas = this.parts.canvas;
    const w = Math.round(rect.width * this.scale);
    const h = Math.round(rect.height * this.scale);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    this.font = style.fontFamily || this.font;
    // One colour for the whole show where the host gives one; the post's lime and its arc otherwise.
    const accent = readColour(style.getPropertyValue('--ve-export-accent'));
    this.accent = accent ?? LIME;
    this.arc = accent ?? ARC;
    this.write('--ve-export-ring-y', `${this.layout.ringY}px`);
  }

  private layoutNow(): ExportLayout {
    if (!this.layout) this.measure();
    return this.layout!;
  }

  /** Draws the moment `now`, on the clock the show was started on. */
  frame(now: number): void {
    const ctx = this.ctx;
    const layout = this.layoutNow();
    if (!ctx) return;
    this.pictureFresh = false;
    const t = now - this.t0;
    const dt = Math.max(0, now - this.lastNow);
    this.lastNow = now;
    this.ease(t, dt);
    this.spawn(t);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.parts.canvas.width, this.parts.canvas.height);
    ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);

    if (this.phase.kind === 'cancel') this.drawCancel(ctx, layout, t, this.phase);
    else this.drawRun(ctx, layout, t);
  }

  /* ------------------------------------------------------------------------------- running */

  private ease(t: number, dt: number): void {
    // The arc and the figure follow the render smoothly rather than in its jumps.
    const target = this.phase.kind === 'done' ? 1 : this.reported;
    this.shown += (target - this.shown) * (1 - Math.exp(-dt / 140));
    if (target - this.shown < 0.0005) this.shown = target;
    if (this.shown >= 1 && this.fullAt === null) this.fullAt = t;
    if (this.reported >= 1 && this.reportedFullAt === null) this.reportedFullAt = t;
  }

  private spawn(t: number): void {
    if (this.still) return;
    while (this.phase.kind === 'run' && t >= this.nextDrip) {
      const start = this.nextDrip;
      // Hung longer once the render has said it is at 100%, as the post's last three were.
      const hangsLonger = this.reportedFullAt !== null && this.reportedFullAt <= start;
      this.drips.push({ kind: this.order[this.dripCount % this.order.length], start, full: hangsLonger, index: this.dripCount });
      this.dripCount++;
      const full = this.fullAt !== null && this.fullAt <= start;
      this.nextDrip = full ? start + DRIP_EVERY_FULL : (DRIP_STARTS[this.dripCount] ?? start + DRIP_EVERY);
    }
    // Kept until its splash is over.
    this.drips = this.drips.filter(drip => t < lands(drip) + SPLASH_FROM + SPLASH_LIFE);
  }

  private drawRun(ctx: CanvasRenderingContext2D, layout: ExportLayout, t: number): void {
    const done = this.phase.kind === 'done' ? this.phase : null;
    const since = done ? t - done.from : -1;
    // Less motion asked for: the ring is open from the start, its ripple long gone, the words up.
    const intro = this.still ? Math.max(t, SETTLED) : t;

    // The light round the island, filling the whole edge once the video is done.
    const fill = since >= 0 ? smoothstep(0, DONE.fill, since) : 0;
    if (!this.still || fill > 0) paintComet(ctx, layout.comet, cometHead(t), fill, 1, this.accent);

    // The first drop, the target it falls on, and the ring it opens into.
    const ring = ringRadius(intro);
    if (ring <= 0) {
      const shows = targetShows(intro);
      if (shows.disc > 0) paintPicture(ctx, null, null, layout.ringX, layout.ringY, TARGET_R * shows.disc);
      if (shows.picture > 0) paintPicture(ctx, this.pictureNow(), this.pictureSizeNow(), layout.ringX, layout.ringY, TARGET_R, shows.picture);
    }
    if (!this.still) this.drawFirstDrop(ctx, layout, t);
    if (ring > 0) {
      const disc = ring * (DISC_R / TRACK_R);
      paintPicture(ctx, this.pictureNow(), this.pictureSizeNow(), layout.ringX, layout.ringY, disc);
      paintDiscEdge(ctx, layout.ringX, layout.ringY, disc, 1, this.accent);
      paintSplashes(ctx, layout.ringX, layout.ringY, disc, splashes(intro), this.accent);
      const parts = ringParts(intro);
      paintRing(ctx, layout.ringX, layout.ringY, ring, this.shown, parts.track, parts.arc, this.arc);
      const front = ringFront(intro);
      if (front) paintFront(ctx, layout.ringX, layout.ringY, front.r, front.alpha, this.accent);
    }

    // The timeline's drops, and their icons falling into the ring.
    for (const drip of this.drips) this.drawDrip(ctx, layout, t - drip.start, drip);

    if (since >= 0) paintFlood(ctx, layout.ringX, layout.ringY, clamp01((since - DONE.floodFrom) / DONE.flood), this.accent);
    // Each icon's landing, over the flood as well: the last one's plays on as the disc fills.
    for (const drip of this.drips) {
      paintSplash(ctx, layout.ringX, layout.ringY, t - lands(drip) - SPLASH_FROM, drip.index % 2 === 1, DRIP_COLOURS[drip.kind]);
    }

    if (since >= 0) {
      paintTick(ctx, layout.ringX, layout.ringY, clamp01((since - DONE.tickFrom) / DONE.tick));
      if (since >= DONE.handOver && !done!.resolved) {
        done!.resolved = true;
        done!.resolve();
      }
    }

    const shown = wordsShow(intro);
    this.drawWords(ctx, layout, t, shown.alpha, shown.lift);
    this.write('--ve-export-cancel', String(shown.cancel));
    this.write('--ve-export-veil', String(DIM));
  }

  private drawFirstDrop(ctx: CanvasRenderingContext2D, layout: ExportLayout, t: number): void {
    const drop = firstDrop(layout, t);
    if (drop?.kind === 'hanging') paintHangingUnder(ctx, layout.comet, layout.dropX, layout.dropTop, drop.shape, this.accent);
    else if (drop?.kind === 'ball' && t < SPLAT.from) paintBall(ctx, drop.ball, this.accent);
    // Flattened across the target for a frame or two as it lands.
    if (t >= SPLAT.from && t < SPLAT.to) {
      const u = (t - SPLAT.from) / (SPLAT.to - SPLAT.from);
      paintBall(ctx, { x: layout.ringX, y: layout.ringY, rx: SPLAT.rx * (0.7 + 0.3 * u), ry: SPLAT.ry }, this.accent, 1 - u * 0.3);
    }
    const left = bead(layout, t - FIRST_LETS_GO, 1);
    if (left && t < FIRST_LANDS) paintBead(ctx, left, this.accent);
  }

  private drawDrip(ctx: CanvasRenderingContext2D, layout: ExportLayout, t: number, drip: Drip): void {
    const colour = DRIP_COLOURS[drip.kind];
    const hanging = itemHanging(t, drip.full, layout.dropScale);
    if (hanging) paintHangingUnder(ctx, layout.comet, layout.dropX, layout.dropTop, hanging, colour);
    const left = bead(layout, t - itemLetsGo(drip.full), 0.8);
    if (left) paintBead(ctx, left, colour);
    const icon = itemIcon(layout, t, drip.full);
    if (icon) paintIcon(ctx, this.iconFor(drip.kind), icon.x, icon.y, icon.sx, icon.sy);
  }

  /* ----------------------------------------------------------------------------- the words */

  private drawWords(ctx: CanvasRenderingContext2D, layout: ExportLayout, t: number, alpha: number, lift: number): void {
    if (alpha <= 0) return;
    const x = layout.ringX;
    const y = layout.ringY + lift;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.globalAlpha = alpha;
    ctx.fillStyle = '#fff';
    ctx.font = `600 16px ${this.font}`;
    ctx.fillText(this.words.title, x, y + 116.5);
    this.drawFigure(ctx, x, y + 157.5, t);
    ctx.font = `400 13px ${this.font}`;
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.fillText(this.words.hint, x, y + 185.8);
    ctx.restore();
  }

  /**
   * The figure, its digits rolling up as they change: the old one rises and fades, the new one
   * comes up from under it (SwiftUI's numeric text, which the post uses).
   */
  private drawFigure(ctx: CanvasRenderingContext2D, x: number, baseline: number, t: number): void {
    const value = this.phase.kind === 'cancel' ? this.cancelFigure(t) : Math.floor(this.shown * 100 + 1e-6);
    // Rolled to nothing: each digit goes up and out as one does on a change, and nothing follows it.
    if (value === null && this.figureGoneAt === null) this.figureGoneAt = t;
    const digits = value === null ? this.rolls.map(() => '') : String(value).split('');
    while (this.rolls.length < digits.length) this.rolls.unshift({ digit: '', from: null, at: -Infinity });
    while (this.rolls.length > digits.length) this.rolls.shift();
    digits.forEach((digit, i) => {
      const roll = this.rolls[i];
      if (roll.digit !== digit) {
        roll.from = roll.digit || null;
        roll.digit = digit;
        roll.at = t;
      }
    });
    ctx.font = `700 27px ${this.font}`;
    ctx.textAlign = 'left';
    const figure = ctx.measureText('0').width;
    const percent = ctx.measureText('%').width;
    const width = figure * digits.length + percent;
    let left = x - width / 2;
    const rise = 27 * 0.45;
    for (const roll of this.rolls) {
      // Less motion asked for: a digit changes where it stands.
      const u = this.still ? 1 : clamp01((t - roll.at) / ROLL);
      const base = ctx.globalAlpha;
      if (u < 1 && roll.from) {
        ctx.globalAlpha = base * (1 - u);
        ctx.fillText(roll.from, left, baseline - rise * u);
      }
      ctx.globalAlpha = base * (u < 1 ? u : 1);
      ctx.fillText(roll.digit, left, baseline + rise * (1 - u));
      ctx.globalAlpha = base;
      left += figure;
    }
    // The sign goes up and out with the digits.
    const gone = this.figureGoneAt === null ? 0 : this.still ? 1 : clamp01((t - this.figureGoneAt) / ROLL);
    if (gone < 1) {
      const base = ctx.globalAlpha;
      ctx.globalAlpha = base * (1 - gone);
      ctx.fillText('%', left, baseline - rise * gone);
      ctx.globalAlpha = base;
    }
    ctx.textAlign = 'center';
  }

  /* ------------------------------------------------------------------------------ cancel */

  /** The figure during a cancel: as it was for the ring's held frame, then nothing (null). */
  private cancelFigure(t: number): number | null {
    const phase = this.phase;
    if (phase.kind !== 'cancel') return null;
    return t - phase.from < CANCEL.fold + 33 ? Math.floor(this.shown * 100) : null;
  }

  private drawCancel(ctx: CanvasRenderingContext2D, layout: ExportLayout, t: number, phase: Extract<Phase, { kind: 'cancel' }>): void {
    const s = t - phase.from;
    const { fold, burst, home, glow, lift } = CANCEL;
    const burstAt = fold;
    const homeAt = fold + burst;
    const glowAt = homeAt + home;
    const liftAt = glowAt + glow;
    const end = liftAt + lift;
    const snap = phase.snapshot;
    const cx = layout.ringX;
    const cy = layout.ringY;
    const veil = s < liftAt ? 1 : 1 - clamp01((s - liftAt) / lift);

    // The light keeps running until the pieces are home, then lights the whole edge, then goes.
    const fill = s < glowAt ? 0 : smoothstep(glowAt, glowAt + 120, s);
    paintComet(ctx, layout.comet, cometHead(t), fill, veil, this.accent);

    // The ring holds a frame (#203), then folds: the picture shrinks into a ball of lime (#204, #205).
    if (snap.ring > 0 && s < burstAt + 33) {
      const u = smoothstep(33, fold, s);
      const disc = snap.ring * (DISC_R / TRACK_R) * (1 - u) + CANCEL_BALL * u;
      paintPicture(ctx, this.pictureNow(), this.pictureSizeNow(), cx, cy, disc, 1 - u);
      paintBall(ctx, { x: cx, y: cy, rx: disc, ry: disc }, this.accent, u);
      paintRing(ctx, cx, cy, snap.ring - (snap.ring - 50) * u, this.shown, 1 - u, 1 - clamp01((s - 33) / 100), this.arc);
    }

    // Lime thrown off as it folds, drifting out and fading.
    if (snap.ring > 0 && s >= 67 && s < homeAt) {
      const u = clamp01((s - 67) / (homeAt - 67));
      for (const [dx, dy, r] of CANCEL_SPRAY) {
        paintBall(ctx, { x: cx + dx * (1 + 0.25 * u), y: cy + dy * (1 + 0.25 * u), rx: r, ry: r }, this.accent, 1 - u * u);
      }
    }

    // The ball stays, a little left of the middle, and goes home with the rest.
    if (snap.ring > 0 && s >= fold && s < glowAt) {
      const away = clamp01((s - homeAt - 30) / (home - 30));
      const k = 1 - (1 - away) * (1 - away);
      const bx = cx - 19 * clamp01((s - fold) / 100);
      const x = bx + (layout.dropX - bx) * k;
      const y = cy + (layout.dropTop + 6 - cy) * k;
      const r = CANCEL_BALL * homeSize(k, layout.dropScale);
      const stretch = 1 + 0.35 * Math.sin(Math.PI * away);
      paintBall(ctx, { x, y, rx: r / Math.sqrt(stretch), ry: r * stretch }, this.accent);
    }

    // What fell in comes back out, one after another (#206 to #210), and flies home in the same
    // order (#214 to #222): what left first gets back first.
    if (s >= burstAt && s < glowAt) {
      snap.kinds.forEach((kind, i) => {
        const [px, py] = CANCEL_PLACES[i % CANCEL_PLACES.length];
        const outAt = burstAt + 20 * i;
        if (s < outAt) return;
        const out = 1 - Math.pow(1 - clamp01((s - outAt) / 100), 3);
        const pop = 0.55 + 0.45 * clamp01((s - outAt) / 67);
        const leaves = homeAt + 25 * i;
        const back = clamp01((s - leaves) / (home - 25 * snap.kinds.length));
        const k = 1 - (1 - back) * (1 - back);
        const bx = cx + px * out;
        const by = cy + py * out;
        const x = bx + (layout.dropX - bx) * k;
        const y = by + (layout.dropTop + 6 - by) * k;
        const size = pop * homeSize(k, layout.dropScale);
        if (back < 1) paintIcon(ctx, this.iconFor(kind), x, y, size, size);
      });
    } else if (snap.drop && s < glowAt) {
      // A drop still falling when Cancel was pressed goes straight back up. It is already the size
      // the camera leaves room for, so it shrinks only as much as a full-size one would.
      const k = 1 - Math.pow(1 - clamp01(s / glowAt), 2);
      const size = homeSize(k, 1);
      paintBall(ctx, { x: snap.drop.x, y: snap.drop.y + (layout.dropTop + 6 - snap.drop.y) * k, rx: snap.drop.rx * size, ry: snap.drop.ry * size }, this.accent);
    }

    // What flew home hangs under the island a moment and is taken back in (#223 to #231).
    if (s >= glowAt && s < end) {
      const u = clamp01((s - glowAt) / (glow + lift));
      const kind = snap.kinds[snap.kinds.length - 1];
      const colour = kind ? DRIP_COLOURS[kind] : this.accent;
      const width = 17 * (1 - u * 0.5) * layout.dropScale;
      paintHangingUnder(ctx, layout.comet, layout.dropX, layout.dropTop, { width, depth: 12 * (1 - u * 0.7) * layout.dropScale, neck: width }, colour, veil);
    }

    // The words go, the figure rolls to nothing, the button fades after them: each from as far up
    // as it had come when Cancel was pressed.
    const words = snap.words.alpha * (1 - clamp01((s - 133) / 167));
    if (words > 0) this.drawWords(ctx, layout, t, words, snap.words.lift);
    this.write('--ve-export-cancel', String(snap.words.cancel * (1 - clamp01((s - 300) / 100))));
    this.write('--ve-export-veil', String(DIM * veil));

    if (s >= end && !phase.resolved) {
      phase.resolved = true;
      phase.resolve();
    }
  }

  /** The colour of the last drop to have fallen into the ring, for what it leaves behind. */
  /* ------------------------------------------------------------------------------- icons */

  /**
   * The icons of the kinds this post's drops come in; no others are ever drawn. Each is baked as
   * soon as it has loaded, one to a task, while the first drop is still forming. Baked when a drop
   * first needed it, the bake held that drop's frame: 26-35 ms on a Galaxy A13 even in memory
   * ([bakeIcon]), where a frame has 16.
   */
  private loadIcons(): void {
    let ahead = Promise.resolve();
    for (const kind of new Set(this.order)) {
      if (this.iconImages.has(kind)) continue;
      const markup = EDITOR_ICONS[ICON_OF[kind]] ?? '';
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${EDITOR_ICON_VIEW_BOX}" fill="#fff" style="color:#fff">${markup}</svg>`;
      const image = new Image();
      image.decoding = 'async';
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      this.iconImages.set(kind, image);
      // A still show drops nothing, so it never draws an icon.
      if (!this.still) ahead = ahead.then(() => this.bakeAhead(kind, image));
    }
  }

  /** Bakes one icon once its picture has loaded, in a task of its own. */
  private async bakeAhead(kind: DripKind, image: HTMLImageElement): Promise<void> {
    try {
      await image.decode();
      await new Promise(resolve => setTimeout(resolve));
      if (!this.destroyed) this.iconFor(kind);
    } catch {
      // One that does not load is drawn as none, as before; one that fails to bake is tried again when a drop needs it.
    }
  }

  private iconFor(kind: DripKind): BakedIcon | undefined {
    const baked = this.icons.get(kind);
    if (baked) return baked;
    const image = this.iconImages.get(kind);
    if (!image || !image.complete || image.naturalWidth === 0) return undefined;
    const icon = bakeIcon(image, DRIP_COLOURS[kind], this.scale);
    if (icon) this.icons.set(kind, icon);
    return icon ?? undefined;
  }

  /** Sets a variable on the screen only when it changes, so a still frame writes nothing. */
  private write(name: string, value: string): void {
    if (this.written.get(name) === value) return;
    this.written.set(name, value);
    this.parts.screen.style.setProperty(name, value);
  }
}

/** How big the lime ball the ring folds into is (#205). */
const CANCEL_BALL = 16;

/** Where what fell in lands as it comes back out (#210), from the ring's middle, in the order it comes out. */
const CANCEL_PLACES: readonly (readonly [number, number])[] = [
  [-27, -16],
  [10, 6],
  [26, -31],
  [26, -7],
  [-40, 40],
  [-40, 26],
  [51, -18],
  [0, -42],
];

/** The lime thrown off as the ring folds (#204 to #212). */
const CANCEL_SPRAY: readonly (readonly [number, number, number])[] = [
  [-52, -30, 2.2],
  [48, -40, 1.8],
  [60, 6, 1.6],
  [-58, 14, 2.0],
  [-30, 52, 1.6],
  [34, 46, 2.2],
  [6, -62, 1.8],
  [-40, -54, 1.4],
  [62, 34, 1.4],
  [-8, 64, 1.8],
];

/** A CSS colour as three numbers, by asking a canvas to read it; null for anything it cannot. */
function readColour(value: string): Rgb | null {
  const text = value.trim();
  if (!text) return null;
  const probe = document.createElement('canvas').getContext('2d');
  if (!probe) return null;
  probe.fillStyle = '#000';
  probe.fillStyle = text;
  const read = probe.fillStyle;
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(read);
  if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)];
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(read);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}
