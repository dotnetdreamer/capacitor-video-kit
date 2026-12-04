import { pillLift, type Pill } from './export-island';
import {
  ARC,
  ARC_WIDTH,
  type Ball,
  type Bead,
  cometLight,
  DISC_R,
  type Hanging,
  ITEM_SPLAT,
  LIME,
  mix,
  rgba,
  type Rgb,
  ripple,
  RIPPLE_WIDTH,
  splashDots,
  splatShows,
  TRACK,
  TRACK_WIDTH,
} from './export-show-model';

/**
 * Drawing the export screen's show onto one canvas, a frame at a time, from what the model says is
 * where. Nothing here keeps state between frames: the controller clears the canvas and calls these
 * in order, back to front.
 */

type Ctx = CanvasRenderingContext2D;

const WHITE: Rgb = [255, 255, 255];
/** The ring of light round the island: its line, and the faint glow either side of it. */
const COMET_WIDTH = 2;
const HALO_WIDTH = 5.5;
const HALO_ALPHA = 0.14;

function pillPath(ctx: Ctx, pill: Pill): void {
  ctx.beginPath();
  pillOutline(ctx, pill);
}

/**
 * A pill's outline, added to the path being built. Lying down, as an island is; standing up, as a
 * notch deeper than half its width is once it is doubled above the top edge, with its round ends at
 * the top and bottom.
 */
function pillOutline(ctx: Ctx, pill: Pill): void {
  const r = Math.min(pill.height, pill.width) / 2;
  if (pill.height > pill.width) {
    const cx = pill.x + r;
    const top = pill.y + r;
    const bottom = pill.y + pill.height - r;
    ctx.moveTo(pill.x + pill.width, top);
    ctx.lineTo(pill.x + pill.width, bottom);
    ctx.arc(cx, bottom, r, 0, Math.PI);
    ctx.lineTo(pill.x, top);
    ctx.arc(cx, top, r, Math.PI, 2 * Math.PI);
    ctx.closePath();
    return;
  }
  const left = pill.x + r;
  const right = pill.x + pill.width - r;
  const mid = pill.y + pill.height / 2;
  ctx.moveTo(left, pill.y);
  ctx.lineTo(right, pill.y);
  ctx.arc(right, mid, r, -Math.PI / 2, Math.PI / 2);
  ctx.lineTo(left, pill.y + pill.height);
  ctx.arc(left, mid, r, Math.PI / 2, (3 * Math.PI) / 2);
  ctx.closePath();
}

/** Clockwise from twelve, in degrees, as canvas radians (which start at three). */
function rad(deg: number): number {
  return ((deg - 90) * Math.PI) / 180;
}

/**
 * The light round the island. A conic gradient about the island's middle IS the thing being
 * copied, an angular gradient turning at a steady angle, and it is one stroke; a browser without
 * one (Safari before 16.1) gets the same light from short lengths of line, bunched by brightness.
 */
export function paintComet(ctx: Ctx, pill: Pill, head: number, fill: number, alpha: number, accent: Rgb = LIME): void {
  if (alpha <= 0) return;
  const cx = pill.x + pill.width / 2;
  const cy = pill.y + pill.height / 2;
  ctx.save();
  if (typeof ctx.createConicGradient === 'function') {
    // Clockwise from the head: dark ahead of it, round to the tail's end, up to white at the head.
    const gradient = ctx.createConicGradient(rad(head), cx, cy);
    for (let step = 0; step <= 72; step++) {
      const behind = 360 - step * 5;
      const light = cometLight(behind === 360 ? 359.999 : behind, fill);
      const colour = mix(accent, WHITE, light.white);
      gradient.addColorStop(step / 72, rgba(colour, light.alpha));
    }
    // The head itself, then dark at once ahead of it.
    gradient.addColorStop(0, rgba(accent, 0));
    pillPath(ctx, pill);
    ctx.strokeStyle = gradient;
    ctx.globalAlpha = alpha * HALO_ALPHA;
    ctx.lineWidth = HALO_WIDTH;
    ctx.stroke();
    ctx.globalAlpha = alpha;
    ctx.lineWidth = COMET_WIDTH;
    ctx.stroke();
  } else {
    paintCometInPieces(ctx, pill, head, fill, alpha, cx, cy, accent);
  }
  ctx.restore();
}

function paintCometInPieces(ctx: Ctx, pill: Pill, head: number, fill: number, alpha: number, cx: number, cy: number, accent: Rgb): void {
  const r = pill.height / 2;
  const half = pill.width / 2 - r;
  const around = 4 * half + 2 * Math.PI * r;
  const step = 2;
  const point = (s: number): [number, number] => {
    const a1 = half;
    const a2 = a1 + Math.PI * r;
    const a3 = a2 + 2 * half;
    const a4 = a3 + Math.PI * r;
    const u = ((s % around) + around) % around;
    if (u < a1) return [cx + u, cy - r];
    if (u < a2) {
      const t = (u - a1) / r;
      return [cx + half + r * Math.sin(t), cy - r * Math.cos(t)];
    }
    if (u < a3) return [cx + half - (u - a2), cy + r];
    if (u < a4) {
      const t = (u - a3) / r;
      return [cx - half - r * Math.sin(t), cy + r * Math.cos(t)];
    }
    return [cx - half + (u - a4), cy - r];
  };
  ctx.lineCap = 'butt';
  for (const [width, share] of [
    [HALO_WIDTH, HALO_ALPHA],
    [COMET_WIDTH, 1],
  ] as const) {
    ctx.lineWidth = width;
    for (let s = 0; s < around; s += step) {
      const [x0, y0] = point(s);
      const [x1, y1] = point(s + step + 0.5);
      let angle = (Math.atan2((x0 + x1) / 2 - cx, -((y0 + y1) / 2 - cy)) * 180) / Math.PI;
      if (angle < 0) angle += 360;
      const light = cometLight(head - angle, fill);
      if (light.alpha <= 0.004) continue;
      ctx.strokeStyle = rgba(mix(accent, WHITE, light.white), light.alpha * alpha * share);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
  }
}

/**
 * A drop still hanging from the island at (x, top). Three shapes, one after the other as the drop
 * grows: a cap of a circle while it is shallower than it is wide, a U whose sides come straight
 * down from the island, and a pear whose neck narrows into the round part.
 */
export function paintHanging(ctx: Ctx, x: number, top: number, shape: Hanging, colour: Rgb, alpha = 1): void {
  const { width, depth, neck } = shape;
  if (width <= 0.2 || depth <= 0.2) return;
  const h = width / 2;
  ctx.save();
  ctx.fillStyle = rgba(colour, alpha);
  ctx.beginPath();
  if (depth <= h) {
    // A cap: the circle through both ends of the opening and the bottom.
    const r = (h * h + depth * depth) / (2 * depth);
    const cy = top + depth - r;
    const from = Math.asin(Math.min(1, (top - cy) / r));
    ctx.moveTo(x - h, top);
    ctx.arc(x, cy, r, Math.PI - from, from, true);
    ctx.closePath();
  } else {
    const r = h;
    const cy = top + depth - r;
    const n = Math.min(neck / 2, r);
    if (n >= r - 0.05) {
      // A U: straight down, round the bottom, straight up.
      ctx.moveTo(x - r, top);
      ctx.lineTo(x - r, cy);
      ctx.arc(x, cy, r, Math.PI, 0, true);
      ctx.lineTo(x + r, top);
      ctx.closePath();
    } else {
      // A pear: the neck leaves the island straight down and runs into the circle along the
      // circle's own tangent, meeting it `beta` above its middle; the narrower the neck, the
      // higher up the circle that is.
      const beta = Math.min(1.2, (1 - n / r) * 1.1);
      const sin = Math.sin(beta);
      const cos = Math.cos(beta);
      const meetX = r * cos;
      const meetY = cy - r * sin;
      const reach = Math.max(0.5, (meetY - top) * 0.5);
      ctx.moveTo(x - n, top);
      ctx.bezierCurveTo(x - n, top + reach, x - meetX + reach * sin, meetY - reach * cos, x - meetX, meetY);
      // Round the bottom, from the left meeting point to the right one.
      ctx.arc(x, cy, r, Math.PI + beta, -beta, true);
      ctx.bezierCurveTo(x + meetX - reach * sin, meetY - reach * cos, x + n, top + reach, x + n, top);
      ctx.closePath();
    }
  }
  ctx.fill();
  ctx.restore();
}

/**
 * A drop hanging from the light at (x, top), where `comet` is the light's line. Under a flat
 * underside - the island's, the stand-in's - this is [paintHanging] exactly. Under a round one - a
 * camera's hole, the bottom of a waterdrop notch - the drop is drawn from as high as the line is at
 * its sides and cut off where the inside of the line begins, so it sits on the light all the way
 * across rather than hanging in the air under the light's lowest point.
 */
export function paintHangingUnder(ctx: Ctx, comet: Pill, x: number, top: number, shape: Hanging, colour: Rgb, alpha = 1): void {
  const lift = pillLift(comet, shape.width / 2);
  if (lift <= 0.05) {
    paintHanging(ctx, x, top, shape, colour, alpha);
    return;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(comet.x - 1000, comet.y - 1000, comet.width + 2000, comet.height + 2000);
  pillOutline(ctx, comet);
  ctx.clip('evenodd');
  paintHanging(ctx, x, top - lift, { ...shape, depth: shape.depth + lift }, colour, alpha);
  ctx.restore();
}

export function paintBall(ctx: Ctx, ball: Ball, colour: Rgb, alpha = 1): void {
  ctx.save();
  ctx.fillStyle = rgba(colour, alpha);
  ctx.beginPath();
  ctx.ellipse(ball.x, ball.y, Math.max(0.1, ball.rx), Math.max(0.1, ball.ry), 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function paintBead(ctx: Ctx, bead: Bead, colour: Rgb): void {
  if (bead.r <= 0.05 || bead.alpha <= 0) return;
  paintBall(ctx, { x: bead.x, y: bead.y, rx: bead.r, ry: bead.r }, colour, bead.alpha);
}

/** The picture, as it covers a circle of radius r at (x, y). */
export function paintPicture(ctx: Ctx, picture: CanvasImageSource | null, size: { width: number; height: number } | null, x: number, y: number, r: number, alpha = 1): void {
  if (r <= 0 || alpha <= 0) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = '#000';
  ctx.fill();
  if (picture && size && size.width > 0 && size.height > 0) {
    const scale = Math.max((2 * r) / size.width, (2 * r) / size.height);
    const w = size.width * scale;
    const h = size.height * scale;
    ctx.drawImage(picture, x - w / 2, y - h / 2, w, h);
  }
  ctx.restore();
}

/** The ring: its grey track and the arc of progress on it, each as far shown as asked. */
export function paintRing(ctx: Ctx, x: number, y: number, r: number, progress: number, track: number, arcShown: number, arc: Rgb = ARC): void {
  if (r <= 0) return;
  ctx.save();
  if (track > 0) {
    ctx.lineWidth = TRACK_WIDTH;
    ctx.strokeStyle = rgba(TRACK, track);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  const sweep = Math.max(0, Math.min(1, progress)) * Math.PI * 2;
  if (sweep > 0.001 && arcShown > 0) {
    ctx.lineWidth = ARC_WIDTH;
    ctx.lineCap = 'round';
    ctx.strokeStyle = rgba(arc, arcShown);
    ctx.beginPath();
    ctx.arc(x, y, r, -Math.PI / 2, -Math.PI / 2 + sweep);
    ctx.stroke();
  }
  ctx.restore();
}

/** The lime ring the drop opens into, and the ripple it becomes. */
export function paintFront(ctx: Ctx, x: number, y: number, r: number, alpha: number, accent: Rgb = LIME): void {
  if (r <= 0 || alpha <= 0) return;
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = rgba(accent, alpha);
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/** The soft lime edge of the picture inside the ring. */
export function paintDiscEdge(ctx: Ctx, x: number, y: number, r: number, alpha: number, accent: Rgb = LIME): void {
  if (r <= 0 || alpha <= 0) return;
  ctx.save();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = rgba(accent, 0.35 * alpha);
  ctx.beginPath();
  ctx.arc(x, y, r - 0.75, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/** Lime thrown across the picture as the ring opens: a few blobs about its middle, shrinking. */
export function paintSplashes(ctx: Ctx, x: number, y: number, r: number, amount: number, accent: Rgb = LIME): void {
  if (amount <= 0 || r <= 0) return;
  ctx.save();
  ctx.fillStyle = rgba(accent, 0.85 * amount);
  const blobs = [
    [-0.18, -0.42, 0.13],
    [0.12, -0.5, 0.1],
    [0.3, -0.3, 0.08],
    [-0.38, -0.12, 0.07],
    [0.05, -0.22, 0.09],
    [0.36, 0.05, 0.06],
  ];
  for (const [bx, by, br] of blobs) {
    ctx.beginPath();
    ctx.arc(x + bx * r, y + by * r, br * r * (0.5 + 0.5 * amount), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** An icon made ready by [bakeIcon], centred on (x, y), squashed by sx and sy. */
export function paintIcon(ctx: Ctx, icon: BakedIcon | undefined, x: number, y: number, sx: number, sy: number, alpha = 1): void {
  if (!icon || alpha <= 0) return;
  const w = icon.width * sx;
  const h = icon.height * sy;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.drawImage(icon.canvas, x - w / 2, y - h / 2, w, h);
  ctx.restore();
}

export interface BakedIcon {
  readonly canvas: HTMLCanvasElement;
  /** Its size in CSS pixels, glow included. */
  readonly width: number;
  readonly height: number;
}

/**
 * How big an icon's box is (its glyph fills seven eighths of it: the post's "Aa" is 26.5 wide, its
 * smiley 23.5), and how far its glow reaches.
 */
export const ICON_SIZE = 27;
const ICON_GLOW = 12;

/**
 * An icon in white with a glow of its drop's colour round it, drawn once onto a canvas of its own
 * so a frame only has to place it: a shadow blurred every frame is the expensive way round.
 *
 * Drawn wholly in memory ([blank]) and handed to a canvas the page draws from only once it is done.
 * On the canvases the browser chose, the bake waited on the GPU, behind everything else it had
 * queued: on a Galaxy A13 (Android 12's WebView) it took 105-147 ms with the phone idle and
 * 186-253 ms mid render, the frame where the first drop's icon came out, its trace showing a
 * 41 ms read back of pixels. In memory it takes 26-35 ms either way (2026-12-04). As seen over the
 * dark screen, the two differ by half a level on average, mostly along the glyph's anti-aliased edge.
 */
export function bakeIcon(image: CanvasImageSource, glow: Rgb, scale: number): BakedIcon | null {
  const pad = ICON_GLOW * 1.6;
  const size = ICON_SIZE + pad * 2;
  const px = Math.ceil(size * scale);

  // The glyph alone, white, and the same shape in the glow's colour.
  const glyph = blank(px);
  const tint = blank(px);
  const g = glyph.getContext('2d');
  const t = tint.getContext('2d');
  const baked = blank(px);
  const o = baked.getContext('2d');
  if (!g || !t || !o) return null;
  g.drawImage(image, pad * scale, pad * scale, ICON_SIZE * scale, ICON_SIZE * scale);
  t.drawImage(glyph, 0, 0);
  t.globalCompositeOperation = 'source-in';
  t.fillStyle = rgba(glow, 1);
  t.fillRect(0, 0, px, px);

  /*
   * The glow: that coloured shape blurred, three widths of it, under the glyph. Not a canvas
   * shadow: WebKit casts a drawn SVG image's shadow off its whole rectangle, which put a solid
   * square of colour behind every icon on an iPhone. Halving an image and scaling it back up is a
   * blur every engine draws alike, and in memory it reads nothing back from the GPU.
   */
  for (const [reach, alpha] of [
    [11, 0.75],
    [6, 0.85],
    [3, 0.9],
  ] as const) {
    o.globalAlpha = alpha;
    o.drawImage(blurred(tint, Math.max(1, Math.round(Math.log2(reach * scale)))), 0, 0);
  }
  o.globalAlpha = 1;
  o.drawImage(glyph, 0, 0);
  // The glow runs over the glyph in the post too: its "Aa" is cream, its smiley a pale blue.
  o.globalCompositeOperation = 'source-atop';
  o.fillStyle = rgba(glow, 0.14);
  o.fillRect(0, 0, px, px);

  // Handed over once, so every frame draws the icon from a canvas the browser placed, as before.
  const out = document.createElement('canvas');
  out.width = px;
  out.height = px;
  const placed = out.getContext('2d');
  if (!placed) return null;
  placed.drawImage(baked, 0, 0);
  return { canvas: out, width: size, height: size };
}

/** A canvas kept in memory, never put on the GPU; see [bakeIcon]. */
function blank(width: number, height = width): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  // Asked for first, so every later getContext('2d') on it is this one.
  canvas.getContext('2d', { willReadFrequently: true });
  return canvas;
}

/** `source` halved `levels` times and doubled back up: a soft blur about 2^levels pixels wide. */
function blurred(source: HTMLCanvasElement, levels: number): HTMLCanvasElement {
  const steps: HTMLCanvasElement[] = [source];
  for (let i = 0; i < levels; i++) {
    const from = steps[steps.length - 1];
    const step = blank(Math.ceil(from.width / 2), Math.ceil(from.height / 2));
    step.getContext('2d')?.drawImage(from, 0, 0, step.width, step.height);
    steps.push(step);
  }
  let current = steps[steps.length - 1];
  for (let i = steps.length - 2; i >= 0; i--) {
    const up = blank(steps[i].width, steps[i].height);
    up.getContext('2d')?.drawImage(current, 0, 0, up.width, up.height);
    current = up;
  }
  return current;
}

/**
 * The lime flooding the picture from its middle once the video is done, see-through at first and
 * quick out of the middle: 60% of the way at a third of its time, 85% at two thirds (#710, #711).
 */
export function paintFlood(ctx: Ctx, x: number, y: number, share: number, accent: Rgb = LIME): void {
  if (share <= 0) return;
  const out = 1 - (1 - share) * (1 - share);
  ctx.save();
  ctx.fillStyle = rgba(accent, 0.72 + 0.28 * share);
  ctx.beginPath();
  ctx.arc(x, y, DISC_R * out, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** The flooded disc's thin grey circle, and the dots of the last thing to fall in. */
/**
 * A timeline drop landing in the ring at (`x`, `y`), `since` its splat: the splat, the ring that
 * runs out from it and the drops it throws, all in its drop's colour. `mirrored` throws them the
 * other way. Over the picture, and over the flood once the video is done.
 */
export function paintSplash(ctx: Ctx, x: number, y: number, since: number, mirrored: boolean, colour: Rgb): void {
  const splat = splatShows(since);
  const wave = ripple(since);
  const dots = splashDots(since, mirrored);
  if (splat <= 0 && !wave && dots.length === 0) return;
  ctx.save();
  if (splat > 0) {
    ctx.fillStyle = rgba(colour, splat);
    ctx.beginPath();
    ctx.ellipse(x, y, ITEM_SPLAT.rx, ITEM_SPLAT.ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  if (wave && wave.alpha > 0) {
    ctx.lineWidth = RIPPLE_WIDTH;
    ctx.strokeStyle = rgba(colour, wave.alpha);
    ctx.beginPath();
    ctx.arc(x, y, wave.r, 0, Math.PI * 2);
    ctx.stroke();
  }
  for (const dot of dots) {
    if (!(dot.alpha > 0)) continue;
    ctx.fillStyle = rgba(colour, dot.alpha);
    ctx.beginPath();
    ctx.arc(x + dot.x, y + dot.y, dot.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/**
 * The tick on the flooded disc, drawn short stroke first, then the long one, at an even pace
 * (#713 to #720). Points read off #740, from the disc's middle; 5.9 thick.
 */
const TICK = [
  [-17.3, 2.2],
  [-3.7, 13.6],
  [18.8, -12.5],
] as const;

export function paintTick(ctx: Ctx, x: number, y: number, share: number): void {
  if (share <= 0) return;
  const [a, b, c] = TICK;
  const first = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const second = Math.hypot(c[0] - b[0], c[1] - b[1]);
  let length = share * (first + second);
  ctx.save();
  ctx.lineWidth = 5.9;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#030603';
  ctx.beginPath();
  ctx.moveTo(x + a[0], y + a[1]);
  const u1 = Math.min(1, length / first);
  ctx.lineTo(x + a[0] + (b[0] - a[0]) * u1, y + a[1] + (b[1] - a[1]) * u1);
  length -= first;
  if (length > 0) {
    const u2 = Math.min(1, length / second);
    ctx.lineTo(x + b[0] + (c[0] - b[0]) * u2, y + b[1] + (c[1] - b[1]) * u2);
  }
  ctx.stroke();
  ctx.restore();
}
