import { resolveFilterOps, type EditManifest } from '../../editor/edit-manifest';
import { cometPill, type IslandKind, type Pill } from './export-island';

/**
 * The export screen's show, as numbers: where everything is at any moment, worked out from the
 * moment alone so a frame can be drawn, or tested, for any time at all.
 *
 * Copied frame by frame from the post it was asked to match (a 30 fps recording of a 393 by 852
 * point iPhone; its second export is the timing reference, because the first one's recording drops
 * 145 ms at the first drop). Times are milliseconds since the screen went dark, lengths are CSS
 * pixels, which on an iPhone are its points. The frame a number was read off is given where it is
 * not obvious, as `#n`, counted in that recording.
 */

export type Rgb = readonly [number, number, number];

export const LIME: Rgb = [92, 221, 27];
/** The progress arc, a shade under the drop's lime. */
export const ARC: Rgb = [92, 200, 38];
/** The ring the arc runs on. */
export const TRACK: Rgb = [32, 39, 33];
/** How much of the editor the screen hides: everything under it is 8% as bright. Constant. */
export const DIM = 0.92;

/* ------------------------------------------------------------------------------- layout */

export interface ExportLayout {
  readonly width: number;
  readonly height: number;
  readonly island: Pill;
  /** The line the light runs round. */
  readonly comet: Pill;
  /** Where every drop hangs from: the middle of the light's lower line, 2.3 under the island. */
  readonly dropX: number;
  readonly dropTop: number;
  /**
   * How big the drops are against the post's: 1 under an island, a stand-in or a notch, less under
   * a camera's hole whose ring is narrower than they are ([dropScale]).
   */
  readonly dropScale: number;
  readonly ringX: number;
  readonly ringY: number;
}

/** The ring's track and arc (both on this radius), the picture inside it, the target it opens from. */
export const TRACK_R = 76.2;
export const TRACK_WIDTH = 3.7;
export const ARC_WIDTH = 4.4;
export const DISC_R = 68.4;
export const TARGET_R = 8.5;

/** The post's ring is 331.2 down a screen 852 tall; a taller or shorter screen keeps the proportion. */
const RING_DOWN = 331.2 / 852;

export function exportLayout(width: number, height: number, island: Pill & { readonly kind?: IslandKind }): ExportLayout {
  const comet = cometPill(island);
  const dropTop = comet.y + comet.height;
  return {
    width,
    height,
    island,
    comet,
    dropX: island.x + island.width / 2,
    dropTop,
    dropScale: dropScale(comet),
    ringX: width / 2,
    // Never so high that the drop would land before it has fallen clear of the island.
    ringY: Math.max(height * RING_DOWN, dropTop + FIRST_REST_DEPTH + TRACK_R + 40),
  };
}

/* -------------------------------------------------------------------------------- comet */

/** Where the head is in the first dark frame, clockwise from twelve, in both of the post's runs. */
const COMET_START = 85;
/** 256.0 a second in one run, 255.8 in the other, each over hundreds of frames. A lap is 1.406 s. */
const COMET_SPEED = 0.256;
/** White at the head, lime by this far behind it. */
const COMET_WHITE = 32;
/** Gone by this far behind, fading as ((155 - b) / 123) ^ 1.3: measured to within a few percent. */
const COMET_TAIL = 155;

/**
 * The light that runs round the island, as the angle of its head about the island's middle,
 * clockwise from twelve. It turns at a steady angle rather than a steady speed along the edge,
 * which is why it crawls along the long sides and whips round the ends: an angular gradient
 * turning about the middle, which is what the post's frames fit to within a few degrees.
 */
export function cometHead(t: number): number {
  return COMET_START + COMET_SPEED * t;
}

export interface Light {
  /** How much of the colour is white rather than lime. */
  readonly white: number;
  readonly alpha: number;
}

const DARK: Light = { white: 0, alpha: 0 };

/**
 * How a point `behind` degrees behind the head is lit. `fill` lights the whole edge, lime and
 * steady, as the post does once the video is done (#707 to #712) and again as a cancel ends.
 */
export function cometLight(behind: number, fill = 0): Light {
  const b = ((behind % 360) + 360) % 360;
  // The tail reaches round to the head again, and once it nearly has, the whole edge comes up.
  const tail = COMET_TAIL + (360 - COMET_TAIL) * Math.min(1, fill * 1.15);
  let alpha = 0;
  if (b < COMET_WHITE) alpha = 1;
  else if (b < tail) alpha = Math.pow((tail - b) / (tail - COMET_WHITE), 1.3);
  alpha = alpha + (1 - alpha) * smoothstep(0.7, 1, fill);
  if (alpha <= 0) return DARK;
  return { white: (1 - smoothstep(0, COMET_WHITE, b)) * (1 - fill), alpha };
}

/* -------------------------------------------------------------------------------- drops */

/**
 * A drop still hanging from the island, as the three things the post's frames give: how wide it
 * is at its widest, how far below the island it reaches, and how wide it is where it leaves the
 * island. A neck narrower than the drop is what makes it a pear about to fall.
 */
export interface Hanging {
  readonly width: number;
  readonly depth: number;
  readonly neck: number;
}

type Key = readonly [time: number, width: number, depth: number, neck: number];

/**
 * The first drop, the lime one the ring is made of, every frame of it from #271 to #299 in the
 * post's second run. It swells fast to a cup as wide as the island is tall, hangs there nearly
 * still for a third of a second, then stretches into a pear and lets go.
 */
const FIRST: readonly Key[] = [
  [250, 0, 0, 0],
  [300, 14.7, 3.4, 14.7],
  [333, 16.2, 3.8, 16.2],
  [367, 19.9, 5.2, 19.9],
  [400, 23.5, 7.1, 23.5],
  [433, 28.0, 10.0, 28.0],
  [467, 29.4, 11.8, 29.4],
  [533, 31.6, 14.0, 31.6],
  [600, 32.4, 16.3, 32.4],
  [733, 33.0, 16.6, 33.0],
  [867, 32.4, 18.1, 32.4],
  [1000, 29.4, 20.7, 29.4],
  [1067, 28.0, 22.9, 28.0],
  [1133, 26.5, 27.3, 23.5],
  [1167, 26.5, 31.7, 19.1],
  [1233, 25.8, 34.0, 16.2],
];

/** The widest any drop gets: the first one's U. */
const WIDEST_DROP = Math.max(...FIRST.map(key => key[1]));
/**
 * How far up a round underside a drop's sides may reach: 50 degrees either side of its lowest point.
 * Any higher and the drop is no longer hanging from the light but holding it, like an egg cup.
 */
const DROP_REACH = Math.sin((50 * Math.PI) / 180);

/**
 * How big the drops are under `comet`, against the post's. Under an island, a stand-in or a notch,
 * whose undersides have room for the widest of them, 1. Under a camera's hole, whose ring can be
 * narrower than the first drop (23 px round a 20 px hole, against a drop 33 wide), as much smaller
 * as keeps the widest one's sides on the ring's lower part. Everything a drop becomes is scaled with
 * it, the ball, the bead and the icon, so that nothing jumps in size as it lets go.
 */
function dropScale(comet: Pill): number {
  const r = Math.min(comet.width, comet.height) / 2;
  const room = Math.max(0, comet.width / 2 - r) + r * DROP_REACH;
  return Math.min(1, (2 * room) / WIDEST_DROP);
}

function scaledHanging(shape: Hanging, scale: number): Hanging {
  if (scale === 1) return shape;
  return { width: shape.width * scale, depth: shape.depth * scale, neck: shape.neck * scale };
}

/** When the first drop lets go; the ball it becomes, and where its fall starts from rest. */
export const FIRST_LETS_GO = 1250;
const FIRST_BALL_R = 14.3;
/** How far below the light's line the ball's middle is when it starts to fall: 68.1 down on that phone. */
const FIRST_REST_DEPTH = 17.7;
/** Fitted to the fall's 17 frames, none more than 4.6 px out: from rest at 1225, 1428 pt/s² there. */
const FIRST_REST = 1225;
/** When it lands on the target: the same time on every phone, whatever the distance. */
export const FIRST_LANDS = 1832;

/**
 * Each of the timeline's drops: a cup in a tenth of a second, a U, then the pear (the blue drop
 * #424 to #434 in the post). Smaller than the first, and quicker.
 */
const ITEM: readonly Key[] = [
  [0, 8.0, 1.0, 8.0],
  [33, 19.9, 5.2, 19.9],
  [67, 22.8, 9.6, 22.8],
  [100, 22.8, 11.5, 22.8],
  [133, 22.8, 11.8, 22.8],
  [167, 22.8, 12.4, 22.8],
  [200, 22.8, 13.7, 22.8],
  [233, 20.6, 14.4, 20.6],
  [267, 19.1, 18.1, 19.1],
  [300, 17.7, 20.3, 16.2],
  [333, 17.7, 24.7, 11.0],
];
/** When a timeline drop turns into its icon, and how long that icon takes to reach the ring. */
export const ITEM_LETS_GO = 367;
export const ITEM_FALL = 500;
/**
 * How much longer a drop started once the figure is at 100% holds its U before it pears and lets
 * go: the post's last three hang 600 ms, not 367 (#631 to #649, #651 to #670, #674 to #691), and fall
 * as fast as the rest. The last of them lands as the island starts to light (#707).
 */
export const ITEM_HOLD_FULL = 233;
/** Where in its hang the hold comes: on the U, before it starts to pear. */
const ITEM_HOLD_AT = 167;

/** When a timeline drop lets go of its icon, from starting to hang. */
export function itemLetsGo(full: boolean): number {
  return ITEM_LETS_GO + (full ? ITEM_HOLD_FULL : 0);
}

/** When a timeline drop's icon reaches the ring's middle, from starting to hang. */
export function itemLands(full: boolean): number {
  return itemLetsGo(full) + ITEM_FALL;
}
/** The icon's middle, below the light's line, as it appears where its drop was (#435). */
const ITEM_ICON_DEPTH = 21.8;

function hanging(keys: readonly Key[], t: number): Hanging | null {
  if (t < keys[0][0]) return null;
  const last = keys[keys.length - 1];
  if (t >= last[0]) return { width: last[1], depth: last[2], neck: last[3] };
  let i = 0;
  while (keys[i + 1][0] <= t) i++;
  const [t0, w0, d0, n0] = keys[i];
  const [t1, w1, d1, n1] = keys[i + 1];
  const u = (t - t0) / (t1 - t0);
  return { width: w0 + (w1 - w0) * u, depth: d0 + (d1 - d0) * u, neck: n0 + (n1 - n0) * u };
}

export interface Ball {
  /** The middle, in the box. */
  readonly x: number;
  readonly y: number;
  readonly rx: number;
  readonly ry: number;
}

export type FirstDrop = { readonly kind: 'hanging'; readonly shape: Hanging } | { readonly kind: 'ball'; readonly ball: Ball } | null;

/**
 * The first drop at `t`: hanging, then falling as a ball onto the target, which it reaches at
 * [FIRST_LANDS]. The ball is taller than wide for a frame as it lets go (#301), then stretches in
 * proportion to its speed, 34 by 48 px just before it lands (#317).
 */
export function firstDrop(layout: ExportLayout, t: number): FirstDrop {
  const scale = layout.dropScale;
  if (t < FIRST_LETS_GO) {
    const shape = hanging(FIRST, t);
    return shape && shape.width > 0 ? { kind: 'hanging', shape: scaledHanging(shape, scale) } : null;
  }
  if (t > FIRST_LANDS + 68) return null;
  const top = layout.dropTop + FIRST_REST_DEPTH * scale;
  const fall = Math.max(1, layout.ringY - top);
  const s = Math.min(t, FIRST_LANDS) - FIRST_REST;
  const span = FIRST_LANDS - FIRST_REST;
  const y = top + fall * (s / span) * (s / span);
  // Speed as a share of the speed it lands at.
  const speed = Math.min(1, s / span);
  const after = t - FIRST_LETS_GO;
  const wobble = 0.13 * Math.exp(-(((after - 50) / 20) ** 2));
  const stretch = 1 + 0.22 * speed * speed + wobble;
  return {
    kind: 'ball',
    ball: { x: layout.dropX, y, rx: (FIRST_BALL_R * scale) / Math.pow(stretch, 0.7), ry: FIRST_BALL_R * scale * stretch },
  };
}

/**
 * A timeline drop at `t` since it started, or null once it has let go (see [itemIcon]). `full`: started
 * once the figure was at 100%, so it holds its U [ITEM_HOLD_FULL] longer. `scale`: the layout's
 * [ExportLayout.dropScale].
 */
export function itemHanging(t: number, full = false, scale = 1): Hanging | null {
  const own = full ? (t < ITEM_HOLD_AT ? t : t < ITEM_HOLD_AT + ITEM_HOLD_FULL ? ITEM_HOLD_AT : t - ITEM_HOLD_FULL) : t;
  if (own >= ITEM_LETS_GO) return null;
  const shape = hanging(ITEM, own);
  return shape && shape.width > 0 ? scaledHanging(shape, scale) : null;
}

export interface Falling {
  readonly x: number;
  readonly y: number;
  /** Squashed wide as it comes off the drop (#435), round two frames later. */
  readonly sx: number;
  readonly sy: number;
}

/**
 * A timeline drop's icon at `t` since its drop started, from letting go to reaching the ring - and
 * sitting in its middle until its splat takes its place ([SPLASH_FROM]), as the post's does (#707).
 * Out of a drop made smaller ([ExportLayout.dropScale]) it starts as much smaller, and grows to its
 * own size on the way down.
 */
export function itemIcon(layout: ExportLayout, t: number, full = false): Falling | null {
  const s = t - itemLetsGo(full);
  if (s < 0 || s >= ITEM_FALL + SPLASH_FROM) return null;
  const top = layout.dropTop + ITEM_ICON_DEPTH * layout.dropScale;
  const u = Math.min(1, s / ITEM_FALL);
  const squash = s < 67 ? 1 - s / 67 : 0;
  const size = layout.dropScale + (1 - layout.dropScale) * u;
  return { x: layout.dropX, y: top + (layout.ringY - top) * u * u, sx: (1 + 0.25 * squash) * size, sy: (1 - 0.28 * squash) * size };
}

export interface Bead {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly alpha: number;
}

/**
 * The little drop left behind when one lets go: it beads under the island, hangs a moment and
 * follows the rest down, fading (#301 to #305 for the first drop). `since` is time since letting go.
 */
export function bead(layout: ExportLayout, since: number, scale = 1): Bead | null {
  if (since < 17 || since > 450) return null;
  const grow = Math.min(1, (since - 17) / 33);
  const fall = Math.max(0, since - 117) / 1000;
  const y = layout.dropTop + 2.3 + 1.5 * Math.min(1, (since - 50) / 67) + 200 * fall + 714 * fall * fall;
  const alpha = since < 200 ? 1 : 1 - (since - 200) / 250;
  return { x: layout.dropX, y, r: 1.8 * scale * layout.dropScale * grow, alpha };
}

/* ------------------------------------------------------------------------------- target */

/** The target's dark disc (#264), then the picture in it fading up (#266 to #277). */
export function targetShows(t: number): { disc: number; picture: number } {
  const disc = t < 50 ? 0 : Math.min(1, (t - 50) / 33);
  let picture = 0;
  if (t >= 133) picture = t < 233 ? ((t - 133) / 100) * 0.2 : Math.min(1, 0.72 + ((t - 233) / 267) * 0.28);
  return { disc, picture };
}

/* --------------------------------------------------------------------------------- ring */

/** The splat (#319): the ball flattened across the target, between its landing and the ring. */
export const SPLAT = { from: 1880, to: 1933, rx: 25.7, ry: 6 } as const;

/** The ring is drawn from here: before it, the splat. */
export const RING_FROM = 1920;

/**
 * How far out the ring has opened: from the splat at 1900 to the track at 2133 (#320 to #326 read
 * 33, 44, 51.5, 56, 67.7, 71.8, 77.6). The picture grows with it and stops there.
 */
export function ringRadius(t: number): number {
  if (t < RING_FROM) return 0;
  if (t < 2133) {
    const u = (t - 1900) / 233;
    return 22 + 54.2 * (1 - Math.pow(1 - u, 1.5));
  }
  return TRACK_R;
}

/**
 * The lime ring that opened does not stop at the track: it runs on out, slowing and dimming, as a
 * ripple (#327 to #337: 82.1, 85.4, 88.7, 91.6, 93.1, 94.6, 95.3, 96.8, 97.1, 97.5).
 */
export function ringFront(t: number): { r: number; alpha: number } | null {
  if (t < RING_FROM) return null;
  if (t < 2133) return { r: ringRadius(t) + 1.4 * ((t - 1900) / 233), alpha: 1 };
  if (t > 2533) return null;
  const s = t - 2133;
  return { r: 77.6 + 21 * (1 - Math.exp(-s / 125)), alpha: Math.min(1, 0.6 * Math.exp(-(s - 34) / 190)) * (1 - Math.max(0, (t - 2467) / 66)) };
}

/** The progress arc comes up on the ring as it settles; the grey track behind it after (#325 to #330). */
export function ringParts(t: number): { arc: number; track: number } {
  return { arc: clamp01((t - 2067) / 66), track: clamp01((t - 2150) / 100) };
}

/** Lime splashes across the picture as it opens (#320 to #324). */
export function splashes(t: number): number {
  if (t < 1900 || t > 2100) return 0;
  return 1 - (t - 1900) / 200;
}

/** The words under the ring: up 5 px as they fade in (#320 to #328), the Cancel button after (#326 to #333). */
export function wordsShow(t: number): { alpha: number; lift: number; cancel: number } {
  const alpha = cssEase(clamp01((t - 1925) / 270));
  const cancel = clamp01((t - 2110) / 200);
  return { alpha, lift: 5 * (1 - alpha), cancel };
}

/* ------------------------------------------------------------------------- the timeline */

/**
 * What a timeline drop stands for. The first six are the post's; `clip` is the footage itself, for
 * a post with none of the others on it ([dripOrder]).
 */
export type DripKind = 'sound' | 'overlay' | 'text' | 'sticker' | 'effect' | 'transition' | 'clip';

/**
 * The colour each kind of drop hangs in, read off the post's drops at their biggest. The post has
 * no clip drop: its colour is the one hue the others leave out, as strong as they are.
 */
export const DRIP_COLOURS: Readonly<Record<DripKind, Rgb>> = {
  sound: [50, 156, 143],
  overlay: [86, 157, 114],
  text: [205, 128, 46],
  sticker: [64, 131, 189],
  effect: [106, 92, 171],
  transition: [72, 178, 22],
  clip: [190, 76, 104],
};

/**
 * The order the post's drops come in: the same nine in both of its runs, 27 in the longer one.
 * Played round again from the start, which is what a longer export would need.
 */
export const DRIP_ORDER: readonly DripKind[] = [
  'sound',
  'overlay',
  'text',
  'sticker',
  'effect',
  'sticker',
  'text',
  'transition',
  'sticker',
  'effect',
  'sticker',
  'text',
  'sticker',
  'transition',
  'sticker',
  'text',
  'effect',
  'overlay',
  'sticker',
  'text',
  'sticker',
  'effect',
  'transition',
  'sticker',
  'text',
  'sticker',
  'effect',
];

/**
 * The kinds of drop a post has something on its timeline for, so the drops say what went into it: a
 * post with no sound drips no note, and one with no words no "Aa".
 *
 * - sound: music, a sound lane, a sound effect or a voiceover. A clip's own sound is the footage's,
 *   not something put on the timeline, and drips nothing.
 * - overlay: a video layer over the base, or a picture laid over it.
 * - text and sticker: those overlays.
 * - effect: an effect overlay, a zoom, or a filter or Adjust slider that changes the picture.
 * - transition: a cut between two clips that has one. The first clip of a row has nothing before it,
 *   so a transition it carries never plays, and is not counted.
 */
export function postDripKinds(manifest: EditManifest): ReadonlySet<DripKind> {
  const kinds = new Set<DripKind>();
  const overlays = manifest.overlays;
  const sounds = (manifest.audioTracks ?? []).some(track => track.clips.length > 0) || (manifest.audioEffects ?? []).length > 0;
  if (manifest.music || sounds || manifest.voiceovers.length > 0) kinds.add('sound');
  if (manifest.videoTracks.some(track => track.clips.length > 0) || overlays.some(overlay => overlay.kind === 'image')) kinds.add('overlay');
  if (overlays.some(overlay => overlay.kind === 'text')) kinds.add('text');
  if (overlays.some(overlay => overlay.kind === 'sticker')) kinds.add('sticker');
  if (overlays.some(overlay => overlay.kind === 'effect') || manifest.zooms.length > 0 || resolveFilterOps(manifest).length > 0) kinds.add('effect');
  const rows = [manifest.clips, ...manifest.videoTracks.map(track => track.clips)];
  if (rows.some(clips => clips.slice(1).some(clip => clip.transitionIn))) kinds.add('transition');
  return kinds;
}

/**
 * The order a post's drops come in: [DRIP_ORDER] with only the kinds it has, which keeps the post's
 * own rhythm between them. A post with none of them drips its clips.
 */
export function dripOrder(kinds: ReadonlySet<DripKind>): readonly DripKind[] {
  const order = DRIP_ORDER.filter(kind => kinds.has(kind));
  return order.length > 0 ? order : ['clip'];
}

/**
 * When each of the post's timeline drops starts to hang, its first frame under the island: not
 * evenly, because the post's own timer was not (gaps of 366 to 534 ms). Played as it played; after
 * the last, one every 433 ms, which is the post's average, or every 720 once the figure is at 100%,
 * as the post's last two are.
 */
export const DRIP_STARTS: readonly number[] = [
  1933, 2433, 2800, 3267, 3633, 4100, 4533, 4933, 5400, 5867, 6233, 6700, 7100, 7533, 7933, 8400, 8900, 9300, 9700, 10167, 10567, 10967, 11400, 11833, 12300, 13000, 13733,
];
export const DRIP_EVERY = 433;
export const DRIP_EVERY_FULL = 720;

/* ------------------------------------------------------------------- a drop landing in the ring */

/**
 * What a timeline drop's icon does as it reaches the ring's middle: for a frame it is a splat across
 * the middle in its drop's colour, then a ring of that colour runs out to just inside the disc and
 * goes, and eight drops of it are thrown up and out and fall. Read off the post's third, fourth and
 * last drops (#373, #386 and #708), the last over the flood, where every pixel of it can be measured.
 * All of it on the splat's clock, which starts this long after the icon arrives.
 */
export const SPLASH_FROM = 17;
/** From the splat to the last of its drops being gone (#389, #725). */
export const SPLASH_LIFE = 567;

/**
 * The splat: flat across the middle for a frame - 48 by 19 px in the post, 460 px of it, a squashed
 * spindle rather than a full ellipse - then a faint streak for two more.
 */
export const ITEM_SPLAT = { rx: 17.7, ry: 4.5, hold: 33, fade: 67, streak: 0.45 } as const;

/**
 * The ring that runs out from the splat: [ms, radius, strength]. The radius from #373 and #386 over
 * the video and #708 over the flood (within 2 px of each other); the strength from the flood, where
 * it can be read: near full, down to under half by the seventh frame, held there, then gone.
 */
const RIPPLE: readonly (readonly [number, number, number])[] = [
  [33, 18.4, 0.9],
  [67, 28.3, 0.95],
  [100, 34.0, 0.9],
  [133, 39.4, 0.77],
  [167, 46.2, 0.6],
  [200, 49.7, 0.52],
  [233, 54.3, 0.47],
  [267, 56.9, 0.45],
  [300, 59.2, 0.45],
  [333, 59.6, 0.45],
  [367, 59.6, 0],
];
/** The ring's line: about 3 px across at half strength in the post. */
export const RIPPLE_WIDTH = 2;

/** The ring that runs out, `since` the splat, or null before and after it. */
export function ripple(since: number): { r: number; alpha: number } | null {
  if (since < RIPPLE[0][0] || since >= RIPPLE[RIPPLE.length - 1][0]) return null;
  let i = 0;
  while (RIPPLE[i + 1][0] <= since) i++;
  const [t0, r0, a0] = RIPPLE[i];
  const [t1, r1, a1] = RIPPLE[i + 1];
  const u = (since - t0) / (t1 - t0);
  return { r: r0 + (r1 - r0) * u, alpha: a0 + (a1 - a0) * u };
}

/**
 * The eight drops a landing throws: launch velocity [x, y] in pt/s, y down, and radius. The last
 * landing's eight, over the flood (#712 to #724), each fitted on its own to slow by [DOT_DRAG] and fall
 * by [DOT_GRAVITY] from where the splat was, a frame after it, to 1.4 px over 71 positions. The
 * third and fourth landings over the video fit the same two numbers to 1.2 px. Every other landing
 * throws them the other way.
 */
const SPLASH_DOTS: readonly (readonly [number, number, number])[] = [
  [-51, -256, 1.5],
  [-94, -241, 1.8],
  [-3, -193, 2.9],
  [-84, -191, 2.7],
  [105, -182, 2.3],
  [-58, -130, 2.5],
  [49, -131, 1.55],
  [139, -96, 2.1],
];
/** Thrown a frame after the splat, from just above the middle. */
const DOT_FROM = 33;
const DOT_RISE = -2.9;
/** How quickly they slow (s) and how hard they fall (pt/s²). */
const DOT_DRAG = 1.1;
const DOT_GRAVITY = 927;
/** Whole until then, gone at [SPLASH_LIFE]. */
const DOT_FADE = 433;

export interface SplashDot {
  /** From the ring's middle. */
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly alpha: number;
}

/** The thrown drops `since` the splat, from the ring's middle; `mirrored` throws them the other way. */
export function splashDots(since: number, mirrored: boolean): SplashDot[] {
  if (since < DOT_FROM || since >= SPLASH_LIFE) return [];
  const t = (since - DOT_FROM) / 1000;
  const slowed = DOT_DRAG * (1 - Math.exp(-t / DOT_DRAG));
  const alpha = since < DOT_FADE ? 1 : 1 - (since - DOT_FADE) / (SPLASH_LIFE - DOT_FADE);
  return SPLASH_DOTS.map(([vx, vy, r]) => ({
    x: (mirrored ? -vx : vx) * slowed,
    y: DOT_RISE + DOT_GRAVITY * DOT_DRAG * t + (vy - DOT_GRAVITY * DOT_DRAG) * slowed,
    r,
    alpha,
  }));
}

/** The splat `since` it lands: its strength, whole for a frame and then a fading streak, or 0 when gone. */
export function splatShows(since: number): number {
  if (since < 0) return 0;
  if (since < ITEM_SPLAT.hold) return 1;
  const u = (since - ITEM_SPLAT.hold) / ITEM_SPLAT.fade;
  return u >= 1 ? 0 : ITEM_SPLAT.streak * (1 - u);
}

/* ---------------------------------------------------------------------------------- end */

/**
 * The video is done, from the frame the island's edge starts to fill (#707): it is all lit by #712,
 * the disc floods from #709 to #712, the tick draws from #713 to #720, and the post's next page
 * takes over at #754. It starts `settle` after the last icon to fall has landed - as it lands: the
 * post's last reaches the middle on #707 too, and its splash plays on over the flood.
 */
export const DONE = { settle: 0, fill: 150, floodFrom: 50, flood: 117, tickFrom: 200, tick: 233, handOver: 1567 } as const;

/** Called off: the ring folds (#202 to #205), bursts (#206 to #214), flies home (#215 to #222), the island glows (#223 to #230), the screen lifts (#231 to #233). */
export const CANCEL = { fold: 100, burst: 300, home: 270, glow: 270, lift: 100 } as const;

/**
 * How big a piece flying home on a cancel is, as a share of its size as it set off, `k` of the way
 * there (0 to 1): 0.4 of it under the island, and that times [ExportLayout.dropScale] under a
 * camera with less room, so it arrives in proportion to the drop it is taken back into.
 */
export function homeSize(k: number, dropScale: number): number {
  return 1 - (1 - 0.4 * dropScale) * k;
}

/* -------------------------------------------------------------------------- the light show */

/**
 * Below this much memory in all, the export screen's show is the light one: the post held still in
 * its ring rather than played, and the canvas drawn at CSS pixels rather than the screen's own.
 *
 * Measured on a Redmi 9A, 1.8 GB as Android counts it. The whole show added about 54 MB of graphics
 * memory to the app (34 MB of it the canvas at twice CSS pixels, most of the rest the post playing),
 * and beside the encoder Android killed the app for memory a few seconds into its exports. The light
 * one adds about 14 MB, and its exports finished. A Galaxy A13 (2.7 GB counted) exports with the
 * whole show.
 */
export const LIGHT_SHOW_BELOW_BYTES = 2.5 * 1024 ** 3;

/** Whether a device with `totalBytes` of memory in all gets the light show. Unknown (null, 0) does not. */
export function wantsLightShow(totalBytes: number | null | undefined): boolean {
  return typeof totalBytes === 'number' && totalBytes > 0 && totalBytes < LIGHT_SHOW_BELOW_BYTES;
}

/* -------------------------------------------------------------------------------- helpers */

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const u = clamp01((x - edge0) / (edge1 - edge0));
  return u * u * (3 - 2 * u);
}

/** CSS's `ease`, cubic-bezier(0.25, 0.1, 0.25, 1), solved for x by Newton's method. */
export function cssEase(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const ax = 3 * 0.25 - 3 * 0.25 + 1; // 1
  const bx = 3 * 0.25 - 6 * 0.25; // -0.75
  const cx = 3 * 0.25; // 0.75
  const ay = 3 * 0.1 - 3 * 1 + 1; // -1.7
  const by = 3 * 1 - 6 * 0.1; // 2.4
  const cy = 3 * 0.1; // 0.3
  let u = x;
  for (let i = 0; i < 8; i++) {
    const fx = ((ax * u + bx) * u + cx) * u - x;
    const dx = (3 * ax * u + 2 * bx) * u + cx;
    if (Math.abs(fx) < 1e-6 || dx === 0) break;
    u -= fx / dx;
  }
  return ((ay * u + by) * u + cy) * u;
}

export function rgba(c: Rgb, alpha: number): string {
  return `rgba(${c[0]},${c[1]},${c[2]},${alpha})`;
}

export function mix(a: Rgb, b: Rgb, u: number): Rgb {
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
}
