import type { Signal } from '@preact/signals-core';

import {
  MAX_SCALE,
  MIN_SCALE,
  clamp,
  findClip,
  isOverlayVisibleAt,
  trackStretches,
  trackedThingAt,
  type ClipFramingPatch,
  type EditOverlay,
  type EditPlacement,
  type EditRect,
  type EditTrack,
  type TrackScene,
} from '../../editor';
import {
  MIN_CLIP_RECT,
  MIN_CROP,
  cropStageBox,
  cropWindowBox,
  orWhole,
  pictureBox,
  placeClipRect,
  resizeCrop,
  scaleClipRect,
  scaleRect,
  slideRect,
  sourceFrameBox,
  type CropSide,
  type FrameBox,
} from '../../state/clip-framing';
import { quadMiddle } from '../../editor/homography';
import { isSurfaceTrack, surfaceQuadAt } from '../../editor/surface';
import type { CoalesceKey, EditorStore, TrackFaceBox } from '../../state/editor-store';
import type { OverlayBitmap, TrackAim } from '../../state/editor.types';
import { ZOOM_CORNER_CURSORS, moveZoomArea, pinchZoomArea, resizeZoomArea, zoomCornerAt, type ZoomAreaView, type ZoomCorner } from './zoom-area';

/** Further than this and a press is a drag, not a tap. */
const TAP_SLOP_PX = 8;
/** Longer than this and a press is not a tap either. */
const TAP_MS = 300;
/** A layer's centre snaps to the frame's centre line within this distance. */
const SNAP_PX = 6;
/** A rotation snaps to a quarter turn within this many degrees. */
const SNAP_DEG = 4;
/** A layer smaller than a fingertip is still grabbed by one: its hit box never shrinks below this. */
const MIN_HIT_PX = 44;
/** How far outside the layer's corner a handle's centre sits - `.pv__handle--*`'s offset plus half itself. */
const HANDLE_INSET_PX = 4;
/** Half of the circle a handle DRAWS (`.pv__handle` is 24px), as opposed to the finger target around it. */
const HANDLE_CIRCLE_PX = 12;
/**
 * How close to the edge of the area a handle may be drawn in its centre may sit: half of its 44px
 * finger target, so the whole target stays inside. That area is the preview's own box, not the
 * frame's - the chrome of a layer at the frame's edge is meant to hang over the black beside it -
 * but everything below the preview belongs to the shell's transport row, which paints after us and
 * therefore WINS any touch the chrome bleeds onto. A sticker dragged to the bottom of the frame put
 * its corner handle on the Play button; at full size it put it on Redo.
 */
const HANDLE_EDGE_PX = 22;

/**
 * How close to an edge of the crop window a finger has to land to take hold of THAT EDGE rather
 * than the picture behind it.
 *
 * A fingertip, near enough, and it has to be: the band is the whole target, there is no drawn
 * handle bigger than it, and a customer aiming at the edge of a small window must not pan the
 * picture instead. Anything landing outside every band pans, which is what the whole window did
 * before the edges could be taken hold of at all.
 */
const CROP_EDGE_GRAB_PX = 24;

/** How close to a corner of the Track sheet's box a finger has to land to size the box by that corner. */
const AIM_CORNER_PX = 28;

/** Where the Track sheet's box is taken hold of: moved whole, or by one corner with the opposite one held. */
export type AimGrip = 'move' | 'tl' | 'tr' | 'br' | 'bl';

const AIM_CURSORS: Readonly<Record<Exclude<AimGrip, 'move'>, string>> = { tl: 'nwse-resize', br: 'nwse-resize', tr: 'nesw-resize', bl: 'nesw-resize' };

/**
 * The grip a point on the frame (`px`, `py`, pixels from its top-left) takes of the Track sheet's box: a
 * corner within [AIM_CORNER_PX], the box itself inside it, or null off it - where a touch moves the box
 * to the finger instead.
 *
 * Inside the box a corner takes only a finger nearer it than the box's middle. A box smaller than two
 * corner targets would otherwise be all corners, with nowhere left to take hold of it and move it.
 */
export function aimGripAt(aim: TrackAim, px: number, py: number, frameWidth: number, frameHeight: number): AimGrip | null {
  const x0 = (aim.cx - aim.w / 2) * frameWidth;
  const x1 = (aim.cx + aim.w / 2) * frameWidth;
  const y0 = (aim.cy - aim.h / 2) * frameHeight;
  const y1 = (aim.cy + aim.h / 2) * frameHeight;
  const inside = px >= x0 && px <= x1 && py >= y0 && py <= y1;
  const middle = inside ? Math.hypot(px - aim.cx * frameWidth, py - aim.cy * frameHeight) : Infinity;
  const corners: [Exclude<AimGrip, 'move'>, number, number][] = [
    ['tl', x0, y0],
    ['tr', x1, y0],
    ['br', x1, y1],
    ['bl', x0, y1],
  ];
  let nearest: Exclude<AimGrip, 'move'> | null = null;
  let best = AIM_CORNER_PX;
  for (const [grip, x, y] of corners) {
    const d = Math.hypot(px - x, py - y);
    if (d <= best && d < middle) {
      best = d;
      nearest = grip;
    }
  }
  if (nearest) return nearest;
  return inside ? 'move' : null;
}

/**
 * The size a pinch that began at `scale0` asks for, its fingers `stretch` times as far apart as they
 * started: held to MIN_SCALE..MAX_SCALE - widened to take in `scale0`, where a track had already drawn
 * the layer past them, so taking hold of it never makes it jump.
 */
export function pinchedScale(scale0: number, stretch: number): number {
  return clamp(scale0 * stretch, Math.min(MIN_SCALE, scale0), Math.max(MAX_SCALE, scale0));
}

/**
 * The box `aim0` with its `grip` carried by (`dx`, `dy`), fractions of the frame: moved whole, or the
 * one corner pulled with the opposite corner held where it is. A corner pulled past the opposite one
 * gives a box the right way round rather than one turned inside out.
 */
export function gripAim(aim0: TrackAim, grip: AimGrip, dx: number, dy: number): TrackAim {
  if (grip === 'move') return { ...aim0, cx: aim0.cx + dx, cy: aim0.cy + dy };
  let x0 = aim0.cx - aim0.w / 2;
  let x1 = aim0.cx + aim0.w / 2;
  let y0 = aim0.cy - aim0.h / 2;
  let y1 = aim0.cy + aim0.h / 2;
  if (grip === 'tl' || grip === 'bl') x0 += dx;
  else x1 += dx;
  if (grip === 'tl' || grip === 'tr') y0 += dy;
  else y1 += dy;
  const left = Math.min(x0, x1);
  const right = Math.max(x0, x1);
  const top = Math.min(y0, y1);
  const bottom = Math.max(y0, y1);
  return { cx: (left + right) / 2, cy: (top + bottom) / 2, w: right - left, h: bottom - top };
}

/** Where four corners on a flat surface are taken hold of: one corner (0 to 3, a picture's order), or the whole quad from inside it. */
export type SurfaceGrip = 0 | 1 | 2 | 3 | 'move';

/**
 * The grip a point on the frame (`px`, `py`, pixels from its top-left) takes of four corners (fractions of
 * the frame, x0, y0, ...): the nearest corner within [AIM_CORNER_PX] - and nearer than the quad's middle, so a
 * small quad still has somewhere to be moved by - the quad itself from anywhere inside it, or null off it.
 */
export function surfaceGripAt(corners: readonly number[], px: number, py: number, frameWidth: number, frameHeight: number): SurfaceGrip | null {
  const points = [0, 1, 2, 3].map(k => ({ x: corners[2 * k]! * frameWidth, y: corners[2 * k + 1]! * frameHeight }));
  let sign = 0;
  let inside = true;
  for (let k = 0; k < 4; k++) {
    const a = points[k]!;
    const b = points[(k + 1) % 4]!;
    const s = Math.sign((b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x));
    if (s !== 0 && sign !== 0 && s !== sign) inside = false;
    if (s !== 0) sign = s;
  }
  const mid = quadMiddle(points.flatMap(p => [p.x, p.y])) ?? points[0]!;
  const middle = inside ? Math.hypot(px - mid.x, py - mid.y) : Infinity;
  let grip: SurfaceGrip | null = null;
  let best = AIM_CORNER_PX;
  points.forEach((p, k) => {
    const d = Math.hypot(px - p.x, py - p.y);
    if (d <= best && d < middle) {
      best = d;
      grip = k as SurfaceGrip;
    }
  });
  if (grip !== null) return grip;
  return inside ? 'move' : null;
}

/**
 * Four corners `corners0` with `grip` carried by (`dx`, `dy`), fractions of the frame: the one corner moved,
 * held to the frame - or all four, as far as the frame lets the quad go without changing its shape.
 */
export function gripSurface(corners0: readonly number[], grip: SurfaceGrip, dx: number, dy: number): number[] {
  const out = corners0.slice();
  if (grip !== 'move') {
    out[2 * grip] = clamp(corners0[2 * grip]! + dx, 0, 1);
    out[2 * grip + 1] = clamp(corners0[2 * grip + 1]! + dy, 0, 1);
    return out;
  }
  const xs = [corners0[0]!, corners0[2]!, corners0[4]!, corners0[6]!];
  const ys = [corners0[1]!, corners0[3]!, corners0[5]!, corners0[7]!];
  // A quad already past an edge may still be brought back from it, never taken further.
  const mx = clamp(dx, Math.min(0, -Math.min(...xs)), Math.max(0, 1 - Math.max(...xs)));
  const my = clamp(dy, Math.min(0, -Math.min(...ys)), Math.max(0, 1 - Math.max(...ys)));
  for (let k = 0; k < 4; k++) {
    out[2 * k] = corners0[2 * k]! + mx;
    out[2 * k + 1] = corners0[2 * k + 1]! + my;
  }
  return out;
}

/** Four corners grown or shrunk by `factor` about their middle: a pinch on the quad. */
export function scaleSurface(corners0: readonly number[], factor: number): number[] {
  const mid = quadMiddle(corners0) ?? { x: (corners0[0]! + corners0[4]!) / 2, y: (corners0[1]! + corners0[5]!) / 2 };
  return corners0.map((v, k) => (k % 2 === 0 ? mid.x + (v - mid.x) * factor : mid.y + (v - mid.y) * factor));
}

/** Where the selection chrome may be drawn, in frame pixels - so negative left/top, past the frame. */
export interface ChromeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Mirrors `.pv__trash` in the stylesheet: its size and its distance from the frame's bottom edge. */
export const TRASH_SIZE_PX = 48;
export const TRASH_BOTTOM_PX = 20;
/** Generous on purpose: letting go of a layer "near" the bin should throw it away. */
const TRASH_HIT_RADIUS_PX = 40;

/**
 * How far round a thing's box a finger still lets a layer go on it, as a fraction of the frame's shorter
 * side: the thing is under the finger, and often under the layer being dragged as well.
 */
const DROP_PAD = 0.08;

/**
 * A track a layer being dragged can be dropped on, to be pinned to it: its thing as it is on screen at the
 * playhead, in fractions of the frame - the four corners of its box, the box they fit in, and its middle.
 */
export interface DropTarget {
  /** The track's id - or, for a face nothing follows yet, the face's own ([TrackFaceBox.id]). */
  trackId: string;
  name: string;
  /** [EditTrack.hue], which it is drawn in. */
  hue: number;
  /**
   * A face nothing follows yet: letting go on it follows it, and pins the layer to the track that makes,
   * where letting go on a track only pins. Absent for a track.
   */
  face?: true;
  corners: { x: number; y: number }[];
  left: number;
  top: number;
  right: number;
  bottom: number;
  cx: number;
  cy: number;
}

/** Nothing to drop on: one empty list for every drag with nothing, rather than one each. */
export const NO_TARGETS: readonly DropTarget[] = [];

/**
 * What a layer can be dropped on at output instant `atMs`: every track whose thing is on screen then - its
 * footage playing there, inside the stretch it was followed over - but `following`, the track the layer
 * follows already. In the order the tracks were made.
 *
 * The stretch is asked first because [trackedThingAt] answers outside it too: before and after its footage
 * plays it holds the thing where the nearer end left it, which would light up a box over a picture that is
 * not on screen.
 */
export function dropTargets(tracks: readonly EditTrack[], scene: TrackScene, atMs: number, following: string | null): DropTarget[] {
  const out: DropTarget[] = [];
  for (const track of tracks) {
    if (track.id === following) continue;
    if (!trackStretches(track, scene.manifest).some(stretch => atMs >= stretch.startMs && atMs <= stretch.endMs)) continue;
    // A surface is lit up as its own quad, not the box round it.
    const quad = isSurfaceTrack(track) ? surfaceQuadAt(track, null, scene, atMs) : null;
    const middle = quad ? quadMiddle(quad.corners) : null;
    const thing = quad && middle ? { corners: [0, 1, 2, 3].map(k => ({ x: quad.corners[2 * k]!, y: quad.corners[2 * k + 1]! })), cx: middle.x, cy: middle.y } : trackedThingAt(track, scene, atMs);
    if (!thing) continue;
    const xs = thing.corners.map(c => c.x);
    const ys = thing.corners.map(c => c.y);
    out.push({
      trackId: track.id,
      name: track.name,
      hue: track.hue,
      corners: thing.corners,
      left: Math.min(...xs),
      top: Math.min(...ys),
      right: Math.max(...xs),
      bottom: Math.max(...ys),
      cx: thing.cx,
      cy: thing.cy,
    });
  }
  return out;
}

/**
 * The target a finger at (`x`, `y`) - fractions of the frame, `aspect` its width over its height - lets a
 * layer go on: one whose box the finger is inside, padded by [DROP_PAD] all round so a thing smaller than a
 * fingertip can still be hit, and of two that overlap there the one whose middle is nearer. Null off every one.
 */
export function dropTargetAt(targets: readonly DropTarget[], x: number, y: number, aspect: number): DropTarget | null {
  const k = aspect > 0 ? aspect : 1;
  // The shorter side as fractions of the width and of the height, so the pad is as wide as it is tall.
  const padX = DROP_PAD * Math.min(1, 1 / k);
  const padY = DROP_PAD * Math.min(1, k);
  let best: DropTarget | null = null;
  let nearest = Infinity;
  for (const target of targets) {
    if (x < target.left - padX || x > target.right + padX || y < target.top - padY || y > target.bottom + padY) continue;
    // In heights of the frame, so a step across weighs what a step down does.
    const d = Math.hypot((x - target.cx) * k, y - target.cy);
    if (d < nearest) {
      nearest = d;
      best = target;
    }
  }
  return best;
}

/**
 * The faces a layer being dragged can be dropped on to follow them ([EditorStore.trackFaces]), as things to
 * drop on: each a box with "Face" over it, in `hue` - the colour the track it makes will be drawn in.
 */
export function faceTargets(faces: readonly TrackFaceBox[], hue: number): DropTarget[] {
  return faces.map(face => {
    const left = face.cx - face.w / 2;
    const right = face.cx + face.w / 2;
    const top = face.cy - face.h / 2;
    const bottom = face.cy + face.h / 2;
    return {
      trackId: face.id,
      name: 'Face',
      hue,
      face: true as const,
      corners: [
        { x: left, y: top },
        { x: right, y: top },
        { x: right, y: bottom },
        { x: left, y: bottom },
      ],
      left,
      top,
      right,
      bottom,
      cx: face.cx,
      cy: face.cy,
    };
  });
}

/** What the preview draws while a layer is being moved or turned. */
export interface SnapGuides {
  /** The vertical centre line: the layer is centred left to right. */
  x: boolean;
  /** The horizontal centre line. */
  y: boolean;
  /** A line through the layer's centre along its snapped angle. */
  rotation: { cx: number; cy: number; deg: number } | null;
}

export const NO_GUIDES: SnapGuides = { x: false, y: false, rotation: null };

/** The gesture's feedback, owned by the component so its template can read it. */
export interface GestureUi {
  /** A LAYER is being dragged, which is what puts the bin on screen. */
  dragging: Signal<boolean>;
  /** Anything is being dragged, a clip included, which is what takes the selection chrome off. */
  moving: Signal<boolean>;
  trashHot: Signal<boolean>;
  guides: Signal<SnapGuides>;
  /**
   * What the layer being dragged can be dropped on to pin it to a track, worked out as the drag starts (see
   * [dropTargets]). Empty the rest of the time, a clip's drag included.
   */
  trackTargets: Signal<readonly DropTarget[]>;
  /** The track whose thing the finger is over, which letting go pins the layer to; null off every one. */
  trackHot: Signal<string | null>;
  /**
   * A tap on the frame while the Focus sheet is open, at (`fx`, `fy`) - 0..1 of the frame - which the
   * preview answers with the subject under it. The sheet owns the frame then: nothing is selected,
   * moved or played by a touch on it.
   */
  focusTap?: (fx: number, fy: number) => void;
}

/** A layer's size on the frame, independent of how big the frame happens to be on screen. */
export interface LayerBox {
  /** Width as a fraction of the frame's width. */
  widthFrac: number;
  /** Width / height. */
  aspect: number;
}

/**
 * How big a layer's bitmap is drawn. `wPx` is its width on the OUTPUT frame, so a fraction of the
 * output width is a fraction of the preview frame too. While a pinch runs ahead of the redraw the
 * bitmap is the one drawn at an older scale, and is stretched by the ratio until the sharp one lands.
 */
export function layerBox(overlay: EditOverlay, bitmap: OverlayBitmap, outputWidth: number): LayerBox | null {
  if (!(bitmap.wPx > 0) || !(bitmap.hPx > 0) || !(outputWidth > 0)) return null;
  const drawnAt = bitmap.scale > 0 ? bitmap.scale : overlay.scale;
  return {
    widthFrac: (bitmap.wPx / outputWidth) * (overlay.scale / drawnAt),
    aspect: bitmap.wPx / bitmap.hPx,
  };
}

/** The CSS a layer (and its selection box) is placed with around its centre. */
export function layerTransform(rotationDeg: number): string {
  return `translate(-50%, -50%) rotate(${rotationDeg}deg)`;
}

/**
 * Anything on the frame the fingers can take hold of: a layer, or the video of the selected clip.
 *
 * The gestures below were written for layers and are kept generic over this instead of being
 * copied for clips, because a clip wants the same TikTok behaviour to the pixel - the same tap
 * slop, the same drag threshold, the same two-finger pinch anywhere on the frame, the same snap to
 * the centre lines. What differs is only where the box comes from and where the patch goes, and
 * that is what `kind` decides: a layer's box is its bitmap and its patch is `cx`/`cy`/`scale`, a
 * clip's box is its `rect` on the frame (or the whole frame, when it has none) and its patch is a
 * rectangle. Everything between the finger and those two points is shared.
 */
export interface Transformable {
  id: string;
  kind: 'overlay' | 'clip';
  /** Its centre on the frame, 0..1, top-left origin. */
  cx: number;
  cy: number;
  /** Its box: width as a fraction of the frame's, and its width / height as drawn. */
  widthFrac: number;
  aspect: number;
  /** Clockwise, as CSS means it, for a layer and for a clip alike. */
  rotationDeg: number;
  /** A second tap opens it for typing. Only a text layer does. */
  isText: boolean;
}

/** The part of a [Transformable] the hit tests and the handles measure. */
function boxOf(target: Transformable): LayerBox {
  return { widthFrac: target.widthFrac, aspect: target.aspect };
}

/** The selection box's three corner buttons, as `data-handle` names them in the template. */
export type SelectionHandle = 'delete' | 'edit' | 'transform';

/**
 * Whether a point on the frame (pixels from its top-left) falls on a layer's rotated box. The point
 * is turned back by the layer's rotation so the test is a plain rectangle.
 */
export function hitsLayer(px: number, py: number, frameWidth: number, frameHeight: number, overlay: Pick<EditOverlay, 'cx' | 'cy' | 'rotationDeg'>, box: LayerBox): boolean {
  return withinHitBox(toLayerSpace(px, py, frameWidth, frameHeight, overlay), box, frameWidth);
}

/** Where a handle is drawn, and how far that is from the corner it belongs to. */
export interface HandleSpot {
  /** Its centre on the frame, in pixels from the frame's top-left. */
  x: number;
  y: number;
  /** The same displacement in the LAYER's own turned frame, which is where the template applies it. */
  shiftX: number;
  shiftY: number;
}

/**
 * Where a handle actually sits. Its home is 4px outside its corner of the layer's box, turned with
 * the layer - but a corner past the area the chrome may use would put the handle over the shell's
 * controls (see [HANDLE_EDGE_PX]), so the centre is held inside `bounds` and the handle slides in
 * along with it. `shiftX`/`shiftY` are how far it moved, measured in the layer's own turned frame,
 * because that is the space the handle's CSS transform lives in.
 */
export function handleSpot(
  handle: SelectionHandle,
  overlay: Pick<EditOverlay, 'cx' | 'cy' | 'rotationDeg'>,
  box: LayerBox,
  frameWidth: number,
  frameHeight: number,
  bounds: ChromeBounds = { left: 0, top: 0, right: frameWidth, bottom: frameHeight },
): HandleSpot {
  const width = box.widthFrac * frameWidth;
  const height = width / box.aspect;
  // The handles turn with the layer, so their homes are constants in the layer's own frame.
  const local = {
    x: (handle === 'delete' ? -1 : 1) * (width / 2 + HANDLE_INSET_PX),
    y: (handle === 'transform' ? 1 : -1) * (height / 2 + HANDLE_INSET_PX),
  };
  const rad = (overlay.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const home = {
    x: overlay.cx * frameWidth + local.x * cos - local.y * sin,
    y: overlay.cy * frameHeight + local.x * sin + local.y * cos,
  };
  // Sideways only the drawn circle has to stay inside: what it is being kept out of is the black
  // beside the video, which is empty for a good 35px before the shell's circles start, so a finger
  // target hanging a little way into it still finds the handle. Up and down the shell's own rows
  // begin at once, and the whole target has to be clear of them.
  const held = {
    x: clampInside(home.x, bounds.left, bounds.right, HANDLE_CIRCLE_PX),
    y: clampInside(home.y, bounds.top, bounds.bottom, HANDLE_EDGE_PX),
  };
  const dx = held.x - home.x;
  const dy = held.y - home.y;
  return { x: held.x, y: held.y, shiftX: dx * cos + dy * sin, shiftY: -dx * sin + dy * cos };
}

/**
 * Whether a press that landed on a handle's button really belongs to the LAYER under it. A handle
 * draws a 24px circle but takes a 44px finger target around it, and on a small layer that target
 * covers the artwork itself - so a tap meant to pick up a 40px sticker deleted it, and a drag from
 * its middle resized it. A point inside the layer's hit box is the layer's; only the circle a handle
 * actually draws, which on a small layer does reach over the artwork, wins it back - and it is that
 * DRAWN circle wherever it ended up, so a handle held inside the stage takes its claim with it.
 */
export function pressBelongsToLayer(
  px: number,
  py: number,
  frameWidth: number,
  frameHeight: number,
  overlay: Pick<EditOverlay, 'cx' | 'cy' | 'rotationDeg'>,
  box: LayerBox,
  handle: SelectionHandle,
  bounds?: ChromeBounds,
): boolean {
  const spot = handleSpot(handle, overlay, box, frameWidth, frameHeight, bounds);
  if (distance({ x: px, y: py }, spot) <= HANDLE_CIRCLE_PX) return false;
  return withinHitBox(toLayerSpace(px, py, frameWidth, frameHeight, overlay), box, frameWidth);
}

/** An area too narrow to hold the handle (it never is on a phone) leaves only its middle. */
function clampInside(value: number, low: number, high: number, pad: number): number {
  const min = low + pad;
  const max = high - pad;
  return min >= max ? (low + high) / 2 : clamp(value, min, max);
}

export function snapToCentre(value: number, sizePx: number): { value: number; snapped: boolean } {
  return Math.abs(value - 0.5) * sizePx <= SNAP_PX ? { value: 0.5, snapped: true } : { value, snapped: false };
}

export function snapRotation(deg: number): { value: number; snapped: boolean } {
  const quarter = Math.round(deg / 90) * 90;
  return Math.abs(deg - quarter) <= SNAP_DEG ? { value: quarter, snapped: true } : { value: deg, snapped: false };
}

/** The shortest turn from `from` to `to`, in degrees, so a twist across +-180 does not flip. */
export function angleDelta(to: number, from: number): number {
  let delta = (to - from) % 360;
  if (delta > 180) delta -= 360;
  if (delta <= -180) delta += 360;
  return delta;
}

type TransformPatch = Partial<Record<'cx' | 'cy' | 'scale' | 'rotationDeg', number>>;

/** A change waiting for the next frame, and who it belongs to. */
type Pending =
  | { kind: 'overlay'; id: string; patch: TransformPatch }
  | { kind: 'clip'; id: string; patch: ClipFramingPatch }
  /** `key` folds every write of one touch into one undo step; see [ZoomGesture]. */
  | { kind: 'zoom'; id: string; patch: ZoomAreaView; key: CoalesceKey };

/**
 * What the fingers are doing to a zoom's AREA while the zoom sheet is open on it.
 *
 * Kept apart from [Gesture] on purpose. The zoom tool owns the whole frame the way the crop sheet
 * does - nothing under the box can be picked up while it is open - and none of the layer machinery
 * (the bin, the handles, the tap that plays, the snap to centre) means anything to it, so a state of
 * its own is shorter and cannot leak a layer's rule into it.
 *
 * Like every other gesture it is measured from where it STARTED: `view0` is the zoom as the fingers
 * landed and every frame is `view0` plus how far they have come, so a long drag cannot accumulate
 * rounding. `key` is the store's coalesce key for this touch - one per touch, so a drag and the pinch
 * it turns into are one undo step, and the NEXT drag is a step of its own. The store hands it out
 * ([EditorStore.coalesceKey]) because these gestures go with the preview whenever it leaves the page,
 * and a count kept here started again at the same number in the next preview, whose first touch then
 * folded into the undo step of the last one made before it.
 */
type ZoomGesture =
  /** One finger: the box's body moves the area, a corner resizes it with the opposite corner held. */
  | {
      kind: 'one';
      pointerId: number;
      id: string;
      key: CoalesceKey;
      x0: number;
      y0: number;
      view0: ZoomAreaView;
      corner: ZoomCorner | null;
      moved: boolean;
    }
  /** Two fingers anywhere on the frame: the box grows and shrinks with them. */
  | { kind: 'pinch'; id: string; key: CoalesceKey; view0: ZoomAreaView; dist0: number }
  /** Finished, or given up on, while fingers are still down. */
  | { kind: 'spent' };

/**
 * What the fingers are doing to the Track sheet's box. A state of its own for the zoom area's reason:
 * the box owns the frame while the sheet is open, and none of the layer machinery means anything to it.
 * Measured from where it started, like every gesture here.
 */
type TrackGesture =
  /**
   * One finger: the box moved, or sized by a corner. Its body lifted again inside the tap slop, while a box
   * is being aimed (`aiming`, read as the finger lands), is a tap on what is in the box: see [trackUp].
   */
  | { kind: 'one'; pointerId: number; x0: number; y0: number; t0: number; aim0: TrackAim; grip: AimGrip; aiming: boolean; moved: boolean }
  /**
   * One finger off the box, not yet a tap or a drag: lifted, or moved past the slop, it puts the box on
   * itself. Until then the box stays where it is, because a second finger may join and make it a pinch.
   */
  | { kind: 'place'; pointerId: number; x0: number; y0: number; t0: number; aiming: boolean }
  /** Two fingers anywhere on the frame: the box grows and shrinks with them about its middle. */
  | { kind: 'pinch'; aim0: TrackAim; dist0: number }
  /** One finger on four corners on a flat surface: one corner dragged, or the whole quad. */
  | { kind: 'surface'; pointerId: number; x0: number; y0: number; corners0: readonly number[]; grip: SurfaceGrip }
  /** Two fingers while four corners are put down: the quad grows and shrinks about its middle. */
  | { kind: 'surfacePinch'; corners0: readonly number[]; dist0: number }
  /** Finished, given up on, or a run going, while fingers are still down. */
  | { kind: 'spent' };

/**
 * What a clip gesture is doing. `rect` moves and sizes the video's rectangle ON the frame; `crop`
 * leaves the rectangle alone and moves the source UNDER it, which is what the crop sheet is for.
 * Which one is running is decided by whether that sheet is open, so one set of fingers never has
 * to mean two things at once.
 */
type ClipMode = 'rect' | 'crop';

/**
 * A clip held by the fingers, measured once when they land.
 *
 * The rectangle and the crop are snapshots for the same reason the overlay drag keeps `cx0`/`cy0`:
 * every frame of the gesture is computed from where it STARTED plus how far the fingers have come,
 * so a rounding error cannot accumulate across a long drag. `source` is where the whole source
 * frame sat at that moment, which is the ruler a crop pan is measured against - and it stays true
 * for the length of the pan because a pan does not change the crop's size.
 */
interface ClipGrip {
  id: string;
  mode: ClipMode;
  rect0: EditPlacement;
  crop0: EditRect;
  /** The angle the fingers landed on, so a twist adds to it rather than starting from upright. */
  rot0: number;
  source: FrameBox;
  /**
   * Which edge or corner of the crop window the fingers landed on, or null for the picture itself.
   *
   * Set only while the crop sheet is open, and it is what separates the tool's two gestures: a
   * finger on the window's edge CROPS that side, a finger anywhere else PANS the source under the
   * window. Read once as the fingers land, like everything else here, so a drag cannot wander from
   * one to the other halfway through.
   */
  side: CropSide | null;
}

interface Point {
  x: number;
  y: number;
}

type Gesture =
  /** A finger down on empty frame: a tap toggles play or clears the selection. */
  | { kind: 'tap-empty'; x0: number; y0: number; t0: number }
  /** A finger down while the Focus sheet owns the frame: a tap picks the subject under it. */
  | { kind: 'focus-tap'; x0: number; y0: number; t0: number }
  /**
   * A finger down on a layer that has not moved yet: a tap, or the start of a drag. `pointerId` is
   * the finger that owns it - a second finger that cannot pinch (an effect layer, a layer that has
   * left the screen) must not move the layer, nor end the gesture by lifting.
   */
  | {
      kind: 'press';
      pointerId: number;
      id: string;
      /** What lifting the finger without moving it means; see [onUp]. */
      tap: 'text' | 'empty' | 'none';
      x0: number;
      y0: number;
      t0: number;
      cx0: number;
      cy0: number;
      /** Set for a clip, null for a layer. */
      grip: ClipGrip | null;
    }
  | {
      kind: 'drag';
      pointerId: number;
      id: string;
      x0: number;
      y0: number;
      cx0: number;
      cy0: number;
      grip: ClipGrip | null;
      /** What the layer can be dropped on to pin it to a track, worked out once as it was picked up; none for a clip. */
      targets: readonly DropTarget[];
      /** Whether the faces on the picture are offered to it as well ([EditorStore.offersFaces]): they land as they are found. */
      faces: boolean;
    }
  /** Scale and rotation, from two fingers or from the corner handle's one. */
  | {
      kind: 'twist';
      source: 'pinch' | 'handle';
      id: string;
      /** Set for a clip, null for a layer. A clip is zoomed but never turned. */
      grip: ClipGrip | null;
      scale0: number;
      rot0: number;
      dist0: number;
      lastAngle: number;
      turned: number;
      /** Set once the fingers have turned the layer on purpose, beyond the snap distance. */
      twisted: boolean;
      centre: Point;
    }
  /** Finished (or given up on) while fingers are still down; waits for them all to lift. */
  | { kind: 'spent' };

/**
 * Moving, scaling and turning layers with the fingers, the way TikTok's preview does: press a layer
 * and drag it (with a bin to drop it in), pinch and twist anywhere on the frame for the selected
 * one, or use its corner handle one-handed.
 *
 * Every continuous gesture is ONE undo step: `beginGesture` when it starts, `previewOverlay` as it
 * moves, `endGesture` when it lifts. Pointer events fire faster than the screen refreshes, so the
 * manifest is written at most once a frame. Everything the listeners change is a signal, so a frame
 * of a drag repaints the pieces of the screen that read it and nothing else.
 */
export class OverlayGestures {
  private readonly pointers = new Map<number, Point>();
  /**
   * A lone finger resting on the delete or edit handle. It is left to the button - lifted, it is a
   * tap and the button's click does the work - but it is remembered, because a second finger joining
   * it makes the two a pinch.
   */
  private buttonPointer: { id: number; point: Point } | null = null;
  private gesture: Gesture | null = null;
  /** The zoom tool's gesture, while it has one; see [ZoomGesture]. Never set alongside [gesture]. */
  private zoomGesture: ZoomGesture | null = null;
  /** The Track sheet's box under the fingers, while it has them; see [TrackGesture]. */
  private trackGesture: TrackGesture | null = null;
  private pending: Pending | null = null;
  private frameRequest = 0;
  /** Set when a press on a handle was taken back by the layer under it; see [handleAt]. */
  private swallowClick = false;
  /** The cursor last written to the stage, so a mouse resting still costs no style writes. */
  private cursor = '';
  private destroyed = false;
  private readonly unlisten: Array<() => void> = [];

  /**
   * @param stage the frame's own box, plus the selection chrome that is allowed to draw outside it.
   *   Its rectangle IS the frame's, so a point measured from it is a point on the frame.
   */
  constructor(
    private readonly store: EditorStore,
    private readonly stage: HTMLElement,
    private readonly ui: GestureUi,
  ) {
    /*
     * Each of the four asks the cursor again once the gesture state has moved on, because all four
     * can change what the mouse is over without the mouse itself having moved: pressing takes hold
     * of something, releasing lets go of it, and a layer dropped under a still mouse leaves it over
     * something new. Left to `pointermove` alone the hand stayed closed after the button came up,
     * until the mouse was nudged.
     */
    this.listen('pointerdown', e => {
      this.onDown(e as PointerEvent);
      this.updateCursor(e as PointerEvent);
    });
    this.listen('pointermove', e => {
      this.onMove(e as PointerEvent);
      this.updateCursor(e as PointerEvent);
    });
    this.listen('pointerup', e => {
      this.onUp(e as PointerEvent);
      this.updateCursor(e as PointerEvent);
    });
    this.listen('pointercancel', e => {
      this.onUp(e as PointerEvent);
      this.updateCursor(e as PointerEvent);
    });
    // The mouse has left the picture, so whatever it was over is no longer under it.
    this.listen('pointerleave', () => this.setCursor(''));
    // On the way DOWN, so it can be stopped before it reaches the handle's own click handler.
    this.listen('click', e => this.onClick(e), true);
    // A long press on the video would otherwise open the WebView's image/video context menu.
    this.listen('contextmenu', e => e.preventDefault());
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const off of this.unlisten) off();
    this.setCursor('');
    const gesture = this.gesture;
    if (gesture?.kind === 'drag' || gesture?.kind === 'twist') {
      this.flush();
      this.store.endGesture(gestureLabel(gesture));
    }
    // The bin and the things to drop on go with the drag: a preview put back on the page would draw them still up.
    if (gesture?.kind === 'drag') this.clearDrag();
    if (this.zoomGesture) this.flush();
    this.zoomGesture = null;
    this.trackGesture = null;
    if (this.frameRequest) cancelAnimationFrame(this.frameRequest);
    this.gesture = null;
  }

  /* ========================================================================================= */
  /* Pointer events                                                                            */
  /* ========================================================================================= */

  private onDown(e: PointerEvent): void {
    // While the text sheet is open the preview is only something to look at: a stray touch must not
    // move, select or delete anything behind the keyboard.
    if (this.destroyed || this.store.textEdit.value) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    this.swallowClick = false;
    // The zoom sheet's area editor owns the frame, before any handle or layer is asked; see [zoomDown].
    if (this.zoomGesture || this.zoomTool()) {
      this.zoomDown(e);
      return;
    }
    // So does the Track sheet's box; see [trackDown].
    if (this.trackGesture || this.trackTool()) {
      this.trackDown(e);
      return;
    }
    // So does the Focus sheet: one finger taps a subject, and nothing else on the frame moves.
    if (this.store.panel.value === 'focus') {
      e.preventDefault();
      if (e.isPrimary && this.pointers.size > 0) this.abandon();
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.gesture = this.pointers.size === 1 ? { kind: 'focus-tap', x0: e.clientX, y0: e.clientY, t0: performance.now() } : { kind: 'spent' };
      return;
    }
    const handle = this.handleAt(e);
    // The delete and edit handles are buttons, and a tap on one is their own click's business. Only
    // a FIRST finger, though: the handles sit on the layer's corners, right where the fingers go to
    // pinch a small sticker, and a finger that lands on one while another is down (or that another
    // joins, below) is half of a pinch - left out, the other finger dragged the layer instead.
    if ((handle === 'delete' || handle === 'edit') && this.pointers.size === 0) {
      if (e.isPrimary) this.buttonPointer = { id: e.pointerId, point: { x: e.clientX, y: e.clientY } };
      return;
    }

    e.preventDefault();
    // A new first finger while fingers are still on record means an up event went missing (the
    // WebView lost the pointer). Whatever that touch was doing is finished here rather than left open.
    if (e.isPrimary && this.pointers.size > 0) this.abandon();
    try {
      this.stage.setPointerCapture(e.pointerId);
    } catch {
      // A pointer that is already gone cannot be captured; its up event still arrives.
    }
    const resting = this.buttonPointer;
    this.buttonPointer = null;
    if (resting && !e.isPrimary && resting.id !== e.pointerId && this.pointers.size === 0) {
      // A second finger beside one resting on a handle: the pair is a pinch from the start. (A new
      // PRIMARY finger would mean the resting one lifted unseen.) The resting finger's own events
      // keep arriving - a touch stays with the element it went down on, which is inside the stage.
      this.pointers.set(resting.id, resting.point);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.beginPinch();
      return;
    }
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 1) this.beginOne(e, handle === 'transform');
    else if (this.pointers.size === 2) this.beginPinch();
  }

  private onMove(e: PointerEvent): void {
    if (this.zoomGesture) {
      this.zoomMove(e);
      return;
    }
    if (this.trackGesture) {
      this.trackMove(e);
      return;
    }
    if (this.buttonPointer?.id === e.pointerId) {
      this.buttonPointer.point = { x: e.clientX, y: e.clientY };
      return;
    }
    const point = this.pointers.get(e.pointerId);
    const gesture = this.gesture;
    if (!point || !gesture) return;
    point.x = e.clientX;
    point.y = e.clientY;

    switch (gesture.kind) {
      case 'tap-empty':
      case 'focus-tap':
        if (distance(point, { x: gesture.x0, y: gesture.y0 }) > TAP_SLOP_PX) this.gesture = { kind: 'spent' };
        return;
      case 'press': {
        if (gesture.pointerId !== e.pointerId) return;
        if (distance(point, { x: gesture.x0, y: gesture.y0 }) <= TAP_SLOP_PX) return;
        this.store.beginGesture();
        // Both hide their own chrome, which is what `moving` says. Only a LAYER puts the bin on
        // screen: there is none for a clip (see [endDrag]), and a segment is not a thing that can
        // be thrown away by a gesture whose whole point was to move it. A clip's playback stops
        // here rather than on the press, so that a plain tap can still toggle it.
        this.set(this.ui.moving, true);
        if (gesture.grip) this.pausePlayback();
        else this.set(this.ui.dragging, true);
        // A layer lights up the things it can be dropped on to pin it, worked out once; see [dropTargetsFor].
        const targets = gesture.grip ? NO_TARGETS : this.dropTargetsFor(gesture.id);
        this.set(this.ui.trackTargets, targets);
        // And the faces on the picture, which take a moment to find: the store has them once it has.
        const faces = !gesture.grip && !this.trackTool() && this.store.offersFaces(gesture.id);
        if (faces) this.store.lookForFaces();
        const drag: Gesture = {
          kind: 'drag',
          pointerId: gesture.pointerId,
          id: gesture.id,
          x0: gesture.x0,
          y0: gesture.y0,
          cx0: gesture.cx0,
          cy0: gesture.cy0,
          grip: gesture.grip,
          targets,
          faces,
        };
        this.gesture = drag;
        this.moveDrag(drag, point);
        return;
      }
      case 'drag':
        if (gesture.pointerId !== e.pointerId) return;
        this.moveDrag(gesture, point);
        return;
      case 'twist':
        this.moveTwist(gesture);
        return;
      case 'spent':
        return;
    }
  }

  private onUp(e: PointerEvent): void {
    if (this.zoomGesture) {
      this.zoomUp(e);
      return;
    }
    if (this.trackGesture) {
      this.trackUp(e);
      return;
    }
    if (this.buttonPointer?.id === e.pointerId) this.buttonPointer = null;
    if (!this.pointers.delete(e.pointerId)) return;
    const cancelled = e.type === 'pointercancel';
    const gesture = this.gesture;

    switch (gesture?.kind) {
      case 'tap-empty':
        if (!cancelled && performance.now() - gesture.t0 < TAP_MS) this.tapEmpty();
        this.gesture = { kind: 'spent' };
        break;
      case 'focus-tap': {
        if (!cancelled && performance.now() - gesture.t0 < TAP_MS) {
          const rect = this.stage.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) this.ui.focusTap?.((e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
        }
        this.gesture = { kind: 'spent' };
        break;
      }
      case 'press':
        // Another finger lifting leaves the press to the finger that owns it.
        if (gesture.pointerId !== e.pointerId) break;
        if (!cancelled && performance.now() - gesture.t0 < TAP_MS) {
          // The first tap on a layer selects it (done on press); a tap on a text that was already
          // selected opens it for typing, as TikTok does. A tap on the video is a tap on the frame
          // however the clip is framed - the selected clip covering it must not cost the customer
          // the tap that plays and pauses.
          if (gesture.tap === 'text') this.store.startEditText(gesture.id);
          else if (gesture.tap === 'empty') this.tapEmpty();
        }
        this.gesture = { kind: 'spent' };
        break;
      case 'drag':
        if (gesture.pointerId !== e.pointerId) break;
        this.endDrag(gesture, cancelled);
        break;
      case 'twist':
        if (gesture.source === 'handle' || this.pointers.size < 2) this.endTwist();
        break;
      default:
        break;
    }
    if (this.pointers.size === 0) this.gesture = null;
  }

  /* ========================================================================================= */
  /* Starting                                                                                  */
  /* ========================================================================================= */

  private beginOne(e: PointerEvent, onTransformHandle: boolean): void {
    const rect = this.stage.getBoundingClientRect();
    const now = performance.now();

    if (onTransformHandle) {
      const selected = this.store.selectedOverlay.value;
      const overlay = selected ? this.store.shownOverlay(selected) : null;
      // With no layer selected the corner belongs to the CLIP, and drives the same `twist` the two
      // fingers drive - one finger swung about the rectangle's centre instead of two spread across
      // it. Everything downstream is shared: `moveTwist` sends a gesture carrying a grip to
      // `twistClip`, so the corner resizes and turns a video by the arithmetic that already exists.
      const grip = overlay ? null : this.selectedClipGrip();
      const spot = overlay
        ? overlay.kind === 'effect'
          ? null
          : { cx: overlay.cx, cy: overlay.cy }
        : grip
          ? { cx: grip.rect0.x + grip.rect0.w / 2, cy: grip.rect0.y + grip.rect0.h / 2 }
          : null;
      if (spot) {
        const centre = { x: rect.left + spot.cx * rect.width, y: rect.top + spot.cy * rect.height };
        const point = { x: e.clientX, y: e.clientY };
        this.pausePlayback();
        this.store.beginGesture();
        this.gesture = {
          kind: 'twist',
          source: 'handle',
          id: grip ? grip.id : overlay!.id,
          grip,
          scale0: overlay?.scale ?? 1,
          rot0: overlay?.rotationDeg ?? 0,
          dist0: Math.max(1, distance(point, centre)),
          lastAngle: angleOf(centre, point),
          turned: 0,
          twisted: false,
          centre,
        };
        return;
      }
    }

    // The crop sheet owns the frame while it is open: every touch pans or zooms the picture inside
    // its window, and nothing else on the frame can be picked up or selected out from under it.
    const cropping = this.cropGrip({ x: e.clientX - rect.left, y: e.clientY - rect.top }, rect);
    if (cropping) {
      this.gesture = {
        kind: 'press',
        pointerId: e.pointerId,
        id: cropping.id,
        tap: 'none',
        x0: e.clientX,
        y0: e.clientY,
        t0: now,
        cx0: 0,
        cy0: 0,
        grip: cropping,
      };
      return;
    }

    const hit = this.hitTest(e.clientX - rect.left, e.clientY - rect.top, rect);
    if (!hit) {
      this.gesture = { kind: 'tap-empty', x0: e.clientX, y0: e.clientY, t0: now };
      return;
    }

    if (hit.kind === 'clip') {
      const grip = this.clipGrip(hit.id, 'rect');
      if (!grip) {
        this.gesture = { kind: 'tap-empty', x0: e.clientX, y0: e.clientY, t0: now };
        return;
      }
      /*
       * Touching a video selects the segment it belongs to, the way every other editor does - and
       * the only way to reach a picture-in-picture layer without hunting for its row in the
       * timeline. The hit test above already picked the frontmost one under the finger.
       *
       * Selecting is ALL it does. `tap: 'none'` leaves a second touch on a segment that is already
       * selected inert, so a finger resting on the frame in the middle of an edit cannot put the
       * selection down or set the post playing; play and pause belong to the transport's button,
       * which is on screen the whole time. That is also why nothing is paused here - a drag pauses
       * when it becomes a drag, and a tap stays a tap.
       */
      if (!this.store.isSelected({ kind: 'clip', id: hit.id })) this.store.select({ kind: 'clip', id: hit.id });
      this.gesture = {
        kind: 'press',
        pointerId: e.pointerId,
        id: hit.id,
        tap: 'none',
        x0: e.clientX,
        y0: e.clientY,
        t0: now,
        cx0: hit.cx,
        cy0: hit.cy,
        grip,
      };
      return;
    }

    const wasSelected = this.store.isSelected({ kind: 'overlay', id: hit.id });
    if (this.store.playing.value) this.store.pause();
    // Re-selecting the selected layer would close a sheet that is open for it (opacity, say).
    if (!wasSelected) this.store.select({ kind: 'overlay', id: hit.id });
    this.gesture = {
      kind: 'press',
      pointerId: e.pointerId,
      id: hit.id,
      tap: wasSelected && hit.isText ? 'text' : 'none',
      x0: e.clientX,
      y0: e.clientY,
      t0: now,
      cx0: hit.cx,
      cy0: hit.cy,
      grip: null,
    };
  }

  /**
   * A second finger: the selected layer - or, with none selected, the clip the fingers may frame -
   * is pinched and twisted wherever the fingers are. No gesture yet means the first finger was
   * resting on a handle button.
   *
   * The grip is measured HERE rather than carried over from a drag that is already running, because
   * the drag has been moving the thing since it started and the pinch has to scale from where it is
   * now, not from where the finger first landed.
   */
  private beginPinch(): void {
    const gesture = this.gesture;
    if (gesture?.kind === 'twist' || gesture?.kind === 'spent') return;
    // A drag in progress lands its last position first; the pinch continues the same undo step.
    if (gesture?.kind === 'drag') this.flush();

    const pair = this.firstTwo();
    // The crop sheet's zoom comes first: while it is open the fingers are always the crop's, even
    // if a layer happens to be selected behind it.
    const grip = this.cropGrip() ?? (this.store.selectedOverlay.value ? null : this.selectedClipGrip());
    const selected = grip ? null : this.store.selectedOverlay.value;
    const overlay = selected ? this.store.shownOverlay(selected) : null;
    const pinchable = grip ? true : !!overlay && overlay.kind !== 'effect' && this.isShown(overlay);
    if (!pair || !pinchable) {
      // Nothing to pinch. A drag carries on with its finger; anything else is no longer a tap.
      if (gesture?.kind !== 'drag') this.gesture = { kind: 'spent' };
      return;
    }

    if (gesture?.kind === 'drag') {
      this.clearDrag();
    } else {
      this.store.beginGesture();
      this.pausePlayback();
    }
    const [a, b] = pair;
    this.gesture = {
      kind: 'twist',
      source: 'pinch',
      id: grip ? grip.id : overlay!.id,
      grip,
      scale0: overlay?.scale ?? 1,
      rot0: overlay?.rotationDeg ?? 0,
      dist0: Math.max(1, distance(a, b)),
      lastAngle: angleOf(a, b),
      turned: 0,
      twisted: false,
      centre: { x: 0, y: 0 },
    };
  }

  /* ========================================================================================= */
  /* Moving                                                                                    */
  /* ========================================================================================= */

  private moveDrag(gesture: Extract<Gesture, { kind: 'drag' }>, point: Point): void {
    // Read again rather than kept from the press: selecting the layer closes whatever sheet was open,
    // which resizes the stage under the finger. A rect from before that put the layer - and the bin
    // the drag aims at - on the frame as it used to be.
    const rect = this.stage.getBoundingClientRect();
    if (gesture.grip) {
      this.moveClipDrag(gesture.grip, gesture, point, rect);
      return;
    }
    const bin = {
      x: rect.left + rect.width / 2,
      y: rect.bottom - TRASH_BOTTOM_PX - TRASH_SIZE_PX / 2,
    };
    const overBin = distance(point, bin) <= TRASH_HIT_RADIUS_PX;
    if (overBin && !this.ui.trashHot.value) this.store.haptic('medium');
    this.set(this.ui.trashHot, overBin);

    // The FINGER says which thing the layer is let go on, not the layer's middle: a big sticker held by its
    // edge covers things its middle is nowhere near, and what the customer points at is under the finger.
    const cx = gesture.cx0 + (point.x - gesture.x0) / rect.width;
    const cy = gesture.cy0 + (point.y - gesture.y0) / rect.height;
    // A FACE is the other way about: what goes on a face is put there by its own middle, wherever on it the
    // finger happens to hold it, so the layer's middle says which face. A track's thing under the finger wins.
    const hot = overBin
      ? null
      : ((gesture.targets.length === 0
          ? null
          : dropTargetAt(gesture.targets, (point.x - rect.left) / rect.width, (point.y - rect.top) / rect.height, rect.width / rect.height)?.trackId) ??
        (gesture.faces ? this.store.trackFaceAt(cx, cy)?.id : null) ??
        null);
    if (hot && hot !== this.ui.trackHot.value) this.store.haptic('selection');
    this.set(this.ui.trackHot, hot);

    // Over a thing to pin to, the layer goes exactly where the finger takes it: snapped to the middle line
    // out of sight of its guide, it would be pinned somewhere other than where it was let go.
    const x = hot ? { value: cx, snapped: false } : snapToCentre(cx, rect.width);
    const y = hot ? { value: cy, snapped: false } : snapToCentre(cy, rect.height);
    // Over the bin, or over a thing to pin to, the guides would only be noise.
    this.setGuides(overBin || hot ? NO_GUIDES : { x: x.snapped, y: y.snapped, rotation: null });
    this.queue({ kind: 'overlay', id: gesture.id, patch: { cx: round(x.value, 4), cy: round(y.value, 4) } });
  }

  /**
   * Dragging the video itself. Which way that goes depends on what is being dragged: the clip's
   * rectangle follows the finger across the frame, while a crop's window stays where it is and the
   * SOURCE slides under it - the customer is moving the picture, so the part of it that is kept
   * moves the other way. `source` is the whole source frame's box at the start of the drag, which
   * turns a distance on screen into a distance across the source.
   */
  private moveClipDrag(grip: ClipGrip, gesture: Extract<Gesture, { kind: 'drag' }>, point: Point, rect: DOMRect): void {
    const dx = (point.x - gesture.x0) / rect.width;
    const dy = (point.y - gesture.y0) / rect.height;
    if (grip.mode === 'crop') {
      // An edge of the window: that side of the crop follows the finger and the other three stay
      // where they are. The distance is turned into a distance across the SOURCE by the box the
      // whole source frame occupied when the fingers landed, exactly as the pan below is.
      if (grip.side) {
        const crop = resizeCrop(grip.crop0, grip.side, dx / grip.source.w, dy / grip.source.h);
        this.queue({ kind: 'clip', id: grip.id, patch: { crop } });
        return;
      }
      const crop = slideRect(grip.crop0, grip.crop0.x - dx / grip.source.w, grip.crop0.y - dy / grip.source.h);
      this.queue({ kind: 'clip', id: grip.id, patch: { crop } });
      return;
    }
    const x = snapToCentre(gesture.cx0 + dx, rect.width);
    const y = snapToCentre(gesture.cy0 + dy, rect.height);
    this.setGuides({ x: x.snapped, y: y.snapped, rotation: null });
    // The angle the fingers landed on travels with the drag. Nothing else on the patch carries it -
    // a rectangle written without one is a rectangle put back upright - so a customer who turned a
    // video and then moved it would have watched it straighten as it went.
    const placed = placeClipRect(x.value, y.value, grip.rect0.w, grip.rect0.h, grip.rot0);
    this.queue({ kind: 'clip', id: grip.id, patch: { rect: placed } });
  }

  private moveTwist(gesture: Extract<Gesture, { kind: 'twist' }>): void {
    let dist: number;
    let angle: number;
    if (gesture.source === 'pinch') {
      const pair = this.firstTwo();
      if (!pair) return;
      dist = distance(pair[0], pair[1]);
      angle = angleOf(pair[0], pair[1]);
    } else {
      const point = this.pointers.values().next().value;
      if (!point) return;
      dist = distance(gesture.centre, point);
      angle = angleOf(gesture.centre, point);
    }
    // Accumulated a little at a time, so turning past half a revolution keeps going the same way.
    gesture.turned += angleDelta(angle, gesture.lastAngle);
    gesture.lastAngle = angle;

    if (gesture.grip) {
      this.twistClip(gesture.grip, dist / gesture.dist0, gesture.turned);
      return;
    }

    const found = this.store.manifest.value.overlays.find(o => o.id === gesture.id);
    if (!found) {
      this.endTwist();
      return;
    }
    const overlay = this.store.shownOverlay(found);
    const scale = pinchedScale(gesture.scale0, dist / gesture.dist0);
    const rotation = snapRotation(gesture.rot0 + gesture.turned);
    if (Math.abs(gesture.turned) > SNAP_DEG) gesture.twisted = true;
    // An upright layer is already "on" a quarter turn. Only a twist that actually turned it, or a
    // snap that moved it off where it started, earns the guide and the tick - not a plain resize.
    const showSnap = rotation.snapped && (gesture.twisted || rotation.value !== gesture.rot0);
    this.setGuides({
      x: false,
      y: false,
      rotation: showSnap ? { cx: overlay.cx, cy: overlay.cy, deg: rotation.value } : null,
    });
    this.queue({ kind: 'overlay', id: gesture.id, patch: { scale: round(scale, 3), rotationDeg: round(rotation.value, 1) } });
  }

  /**
   * Two fingers on a clip. Spreading them makes the picture bigger, which means a BIGGER rectangle
   * on the frame and a SMALLER window on the source - the same fingers, the opposite arithmetic,
   * which is why the mode is decided once when the fingers land and never re-read mid-pinch.
   *
   * Turning the fingers turns the video, the same way it turns a layer and through the same
   * `snapRotation`, which is what answers the objection this method used to carry: a pinch that
   * wobbles a degree off the axis snaps back to it rather than posting a video a degree crooked.
   * Only a twist that passed the snap threshold, or one that moved the clip off the angle it
   * started at, earns the guide - a plain resize must not draw one.
   *
   * The CROP mode is never turned. Turning the window sampled out of the source is a different
   * operation on different pixels, and no engine implements one, which is why the contract puts
   * the angle on the placement rectangle and not on a crop.
   */
  private twistClip(grip: ClipGrip, factor: number, turned: number): void {
    if (grip.mode === 'crop') {
      this.setGuides(NO_GUIDES);
      this.queue({ kind: 'clip', id: grip.id, patch: { crop: scaleRect(grip.crop0, 1 / factor, MIN_CROP) } });
      return;
    }
    const rotation = snapRotation(grip.rot0 + turned);
    const rect = scaleClipRect(grip.rect0, factor, MIN_CLIP_RECT, rotation.value);
    const showSnap = rotation.snapped && (Math.abs(turned) > SNAP_DEG || rotation.value !== grip.rot0);
    this.setGuides({
      x: false,
      y: false,
      rotation: showSnap ? { cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2, deg: rotation.value } : null,
    });
    this.queue({ kind: 'clip', id: grip.id, patch: { rect } });
  }

  /* ========================================================================================= */
  /* Ending                                                                                    */
  /* ========================================================================================= */

  private endDrag(gesture: Extract<Gesture, { kind: 'drag' }>, cancelled: boolean): void {
    this.flush();
    // No bin for a clip. Dragging the video to the bottom of the frame is how a customer puts it
    // there, and a timeline segment is deleted from the timeline or the clip row - not by a gesture
    // whose whole point was to move it.
    if (gesture.grip) {
      this.set(this.ui.moving, false);
      this.setGuides(NO_GUIDES);
      this.gesture = { kind: 'spent' };
      this.store.endGesture(gestureLabel(gesture));
      return;
    }
    const intoBin = this.ui.trashHot.value && !cancelled;
    // Read before the feedback is cleared, which forgets it: the track whose thing the finger let go over.
    const pinTo = intoBin || cancelled ? null : this.ui.trackHot.value;
    const onFace = pinTo !== null && gesture.faces && this.store.trackFaces.value.some(face => face.id === pinTo);
    this.clearDrag();
    this.gesture = { kind: 'spent' };
    if (intoBin) {
      // The move is thrown away with the layer, so the undo step is "Delete", not "Move".
      this.store.cancelGesture();
      this.store.deleteOverlay(gesture.id);
    } else if (pinTo && onFace) {
      // Let go on a face: followed from here, the layer pinned to it once the run lands.
      this.store.dropOnFace(gesture.id, pinTo);
    } else if (pinTo) {
      // Pinned where it was let go. The store ends the gesture, so the move and the pin are one undo step.
      this.store.dropOnTrack(gesture.id, pinTo);
    } else {
      this.store.endGesture('Move');
      // No face lit under it - too small to have been, or still being looked for: looked at once more, at the layer.
      if (gesture.faces && !cancelled) void this.store.followFaceUnder(gesture.id);
    }
    // The faces were this drag's. A run started on one has them no longer; nor has a look still reading.
    if (gesture.faces && this.store.panel.value !== 'track') this.store.forgetFaces();
  }

  /* ========================================================================================= */
  /* The zoom area                                                                             */
  /* ========================================================================================= */

  /**
   * The zoom being edited, when the zoom sheet is open on one: the frame then belongs to its area
   * box. Null otherwise, which is almost always, and then nothing here runs.
   */
  private zoomTool(): (ZoomAreaView & { id: string }) | null {
    if (this.store.panel.value !== 'zoom') return null;
    return this.store.selectedZoom.value ?? null;
  }

  /**
   * A finger landing while the area editor owns the frame.
   *
   * While the camera is LIVE the box is not on screen - playing, or paused on the zoomed result after
   * a scrub (see [EditorStore.zoomView]) - so the first touch only pauses and brings the unzoomed
   * frame and the box back, and is used up: a finger must never edit a box the customer could not see
   * where it landed.
   */
  private zoomDown(e: PointerEvent): void {
    e.preventDefault();
    // A layer gesture still open when the sheet took the frame (its up event lost) is ended properly -
    // its undo step closed - before the fingers are counted again for the box.
    if (this.gesture) this.abandon();
    if (e.isPrimary && this.pointers.size > 0) this.endZoomTouch();
    try {
      this.stage.setPointerCapture(e.pointerId);
    } catch {
      // A pointer that is already gone cannot be captured; its up event still arrives.
    }
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const zoom = this.zoomTool();
    if (!zoom || this.store.cameraLive.value) {
      if (this.store.playing.value) this.pausePlayback();
      this.store.showZoomArea();
      this.zoomGesture = { kind: 'spent' };
      return;
    }
    const previous = this.zoomGesture;
    const key = previous && previous.kind !== 'spent' ? previous.key : this.store.coalesceKey('zoom-area');
    if (this.pointers.size === 1) {
      const rect = this.stage.getBoundingClientRect();
      const view0 = { cx: zoom.cx, cy: zoom.cy, scale: zoom.scale };
      this.zoomGesture = {
        kind: 'one',
        pointerId: e.pointerId,
        id: zoom.id,
        key,
        x0: e.clientX,
        y0: e.clientY,
        view0,
        corner: zoomCornerAt(view0, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height),
        moved: false,
      };
      return;
    }
    const pair = this.firstTwo();
    if (this.pointers.size === 2 && pair) {
      // A drag turning into a pinch lands its last position first, so the pinch starts from the box
      // the customer is looking at rather than jumping back to where the drag began.
      this.flush();
      const now = this.zoomTool() ?? zoom;
      this.zoomGesture = {
        kind: 'pinch',
        id: now.id,
        key,
        view0: { cx: now.cx, cy: now.cy, scale: now.scale },
        dist0: Math.max(1, distance(pair[0], pair[1])),
      };
      return;
    }
    // A third finger means nothing to a box.
    this.flush();
    this.zoomGesture = { kind: 'spent' };
  }

  private zoomMove(e: PointerEvent): void {
    const point = this.pointers.get(e.pointerId);
    const gesture = this.zoomGesture;
    if (!point || !gesture) return;
    point.x = e.clientX;
    point.y = e.clientY;
    if (gesture.kind === 'one') {
      if (gesture.pointerId !== e.pointerId) return;
      if (!gesture.moved && distance(point, { x: gesture.x0, y: gesture.y0 }) <= TAP_SLOP_PX) return;
      gesture.moved = true;
      const rect = this.stage.getBoundingClientRect();
      if (!(rect.width > 0) || !(rect.height > 0)) return;
      // Plain frame fractions: the camera is off while the area is being edited, so a pixel on the
      // stage is a pixel of the unzoomed frame the box is drawn on.
      const dx = (e.clientX - gesture.x0) / rect.width;
      const dy = (e.clientY - gesture.y0) / rect.height;
      const view = gesture.corner ? resizeZoomArea(gesture.view0, gesture.corner, dx, dy) : moveZoomArea(gesture.view0, dx, dy);
      this.queue({ kind: 'zoom', id: gesture.id, patch: view, key: gesture.key });
      return;
    }
    if (gesture.kind === 'pinch') {
      const pair = this.firstTwo();
      if (!pair) return;
      const view = pinchZoomArea(gesture.view0, distance(pair[0], pair[1]) / gesture.dist0);
      this.queue({ kind: 'zoom', id: gesture.id, patch: view, key: gesture.key });
    }
  }

  private zoomUp(e: PointerEvent): void {
    if (!this.pointers.delete(e.pointerId)) return;
    const gesture = this.zoomGesture;
    // A pinch that loses a finger is over: carried on by the one left, the box would jump to wherever
    // that finger is relative to where the DRAG would have started.
    if (gesture?.kind === 'pinch' || (gesture?.kind === 'one' && gesture.pointerId === e.pointerId)) {
      this.flush();
      this.zoomGesture = { kind: 'spent' };
    }
    if (this.pointers.size === 0) this.endZoomTouch();
  }

  /** Lands whatever is waiting and forgets the touch, the fingers' bookkeeping with it. */
  private endZoomTouch(): void {
    this.flush();
    this.pointers.clear();
    this.zoomGesture = null;
  }

  /** The mouse's cursor while the area editor owns the frame, or null when it does not. */
  private zoomCursor(e: PointerEvent): string | null {
    const gesture = this.zoomGesture;
    if (gesture) {
      if (gesture.kind === 'one') return gesture.corner ? ZOOM_CORNER_CURSORS[gesture.corner] : 'move';
      return gesture.kind === 'pinch' ? 'move' : '';
    }
    const zoom = this.zoomTool();
    if (!zoom) return null;
    if (this.store.playing.value) return '';
    const rect = this.stage.getBoundingClientRect();
    const corner = zoomCornerAt(zoom, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
    return corner ? ZOOM_CORNER_CURSORS[corner] : 'move';
  }

  /* ========================================================================================= */
  /* The Track sheet's box                                                                     */
  /* ========================================================================================= */

  /**
   * Whether the Track sheet is open, which gives the frame to its box - on a layer or on no layer at all: a
   * track opened from its own row, or a new one from the main row's Track tool.
   */
  private trackTool(): boolean {
    return this.store.panel.value === 'track';
  }

  /**
   * A finger landing while the Track sheet owns the frame. On the box it takes hold of it - a corner to
   * size it, anywhere else to move it; off the box, a drag puts the box on the finger and carries it on. A
   * TAP while a box is being aimed - a new track's, or a track's being fixed - fits the box round whatever
   * the finger is on, on the box or off it; on a track's own box, before any fix, a tap off the box puts
   * the box there instead, which starts one. Not on landing: a finger landing off the box may be the first
   * of a pinch, and a second finger pinches the box's size where the box is. While a run is going the box
   * is the run's, and while the sheet asks which track to follow there is no box: a finger changes nothing.
   */
  private trackDown(e: PointerEvent): void {
    e.preventDefault();
    if (this.gesture) this.abandon();
    if (e.isPrimary && this.pointers.size > 0) this.endTrackTouch();
    try {
      this.stage.setPointerCapture(e.pointerId);
    } catch {
      // A pointer that is already gone cannot be captured; its up event still arrives.
    }
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const rect = this.stage.getBoundingClientRect();
    if (this.store.trackRun.value || this.store.trackChoosing.value || !(rect.width > 0) || !(rect.height > 0)) {
      this.trackGesture = { kind: 'spent' };
      return;
    }
    // The frame held first: the box is read against the frame under the finger, and a playback carrying
    // on underneath would leave it on one the next run does not start from.
    this.store.holdTrackFrame();
    // Four corners on a flat surface own the frame instead, a surface track's own among them.
    if (this.store.surfaceAiming.value) {
      this.surfaceDown(e, rect);
      return;
    }
    if (this.pointers.size === 1) {
      const shown = this.store.shownAim();
      const grip = shown ? aimGripAt(shown, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height) : null;
      const t0 = performance.now();
      const aiming = !this.store.trackShown.value || this.store.trackAimMoved.value;
      this.trackGesture =
        shown && grip
          ? { kind: 'one', pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, t0, aim0: shown, grip, aiming, moved: false }
          : { kind: 'place', pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, t0, aiming };
      return;
    }
    const pair = this.firstTwo();
    const aim = this.store.shownAim();
    this.trackGesture = this.pointers.size === 2 && pair && aim ? { kind: 'pinch', aim0: aim, dist0: Math.max(1, distance(pair[0], pair[1])) } : { kind: 'spent' };
  }

  private trackMove(e: PointerEvent): void {
    const point = this.pointers.get(e.pointerId);
    const gesture = this.trackGesture;
    if (!point || !gesture) return;
    point.x = e.clientX;
    point.y = e.clientY;
    const rect = this.stage.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return;
    if (gesture.kind === 'surface') {
      if (gesture.pointerId !== e.pointerId) return;
      this.store.setSurfaceAim(gripSurface(gesture.corners0, gesture.grip, (e.clientX - gesture.x0) / rect.width, (e.clientY - gesture.y0) / rect.height));
      return;
    }
    if (gesture.kind === 'surfacePinch') {
      const pair = this.firstTwo();
      if (pair) this.store.setSurfaceAim(scaleSurface(gesture.corners0, distance(pair[0], pair[1]) / gesture.dist0));
      return;
    }
    if (gesture.kind === 'place') {
      if (gesture.pointerId !== e.pointerId || distance(point, { x: gesture.x0, y: gesture.y0 }) <= TAP_SLOP_PX) return;
      // A drag: the box goes where the finger landed, and from there on it is carried like any box.
      const aim = this.placeAim(gesture.x0, gesture.y0, rect);
      this.trackGesture = aim
        ? { kind: 'one', pointerId: e.pointerId, x0: gesture.x0, y0: gesture.y0, t0: gesture.t0, aim0: aim, grip: 'move', aiming: gesture.aiming, moved: true }
        : { kind: 'spent' };
      if (aim) this.store.setTrackAim(gripAim(aim, 'move', (e.clientX - gesture.x0) / rect.width, (e.clientY - gesture.y0) / rect.height));
      return;
    }
    if (gesture.kind === 'one') {
      if (gesture.pointerId !== e.pointerId) return;
      // Carried from the first pixel, as ever - a box nudged a few pixels is a box placed - but a finger that
      // has not left the slop can still lift as a tap.
      if (!gesture.moved && distance(point, { x: gesture.x0, y: gesture.y0 }) > TAP_SLOP_PX) gesture.moved = true;
      this.store.setTrackAim(gripAim(gesture.aim0, gesture.grip, (e.clientX - gesture.x0) / rect.width, (e.clientY - gesture.y0) / rect.height));
      return;
    }
    if (gesture.kind === 'pinch') {
      const pair = this.firstTwo();
      if (!pair) return;
      const factor = distance(pair[0], pair[1]) / gesture.dist0;
      this.store.setTrackAim({ ...gesture.aim0, w: gesture.aim0.w * factor, h: gesture.aim0.h * factor });
    }
  }

  private trackUp(e: PointerEvent): void {
    if (!this.pointers.delete(e.pointerId)) return;
    const gesture = this.trackGesture;
    // A finger lifted without having moved: off the box it puts the box on it, and quickly enough to be a
    // tap while a box is being aimed - anywhere but a corner, which only sizes - it fits the box round what
    // it landed on. One the system took back is neither.
    const own = (gesture?.kind === 'place' || gesture?.kind === 'one') && gesture.pointerId === e.pointerId && e.type !== 'pointercancel';
    if (own && (gesture.kind === 'place' || (gesture.grip === 'move' && !gesture.moved))) {
      const rect = this.stage.getBoundingClientRect();
      const tapped = gesture.aiming && performance.now() - gesture.t0 < TAP_MS;
      if (rect.width > 0 && rect.height > 0) {
        if (tapped) this.tapAim(gesture.x0, gesture.y0, rect);
        else if (gesture.kind === 'place') this.placeAim(gesture.x0, gesture.y0, rect);
      }
    }
    // A pinch that loses a finger is over, as the zoom area's is, rather than turning into a jumpy drag.
    if (gesture?.kind === 'pinch' || ((gesture?.kind === 'one' || gesture?.kind === 'place') && gesture.pointerId === e.pointerId)) this.trackGesture = { kind: 'spent' };
    if (gesture?.kind === 'surfacePinch' || (gesture?.kind === 'surface' && gesture.pointerId === e.pointerId)) this.trackGesture = { kind: 'spent' };
    if (this.pointers.size === 0) this.endTrackTouch();
  }

  /**
   * A tap at (`x`, `y`) on the screen while a box is being aimed: on a face that is lit up the box goes round
   * the face, on a person the people finder has lit up round them - the face first, since it is on the
   * person - and anywhere else it is fitted round whatever is there ([EditorStore.fitTrackAimAt]), which also
   * says when it has locked on.
   */
  private tapAim(x: number, y: number, rect: DOMRect): void {
    const point = { x: (x - rect.left) / rect.width, y: (y - rect.top) / rect.height };
    const face = this.store.trackFaceAt(point.x, point.y, true);
    if (face) {
      this.store.aimTrackAtFace(face, point);
      return;
    }
    const person = this.store.trackPersonAt(point);
    if (person) this.store.aimTrackAtPerson(person, point);
    else void this.store.fitTrackAimAt(point);
  }

  /**
   * A finger landing while four corners own the frame: on a corner it takes that corner, inside the quad the
   * whole of it, and two fingers pinch its size. Off the quad nothing moves - a surface is put down by its
   * corners, and a stray touch beside it must not drag one across the frame. On a surface track's own quad
   * this starts tracking it again ([EditorStore.setSurfaceAim]).
   */
  private surfaceDown(e: PointerEvent, rect: DOMRect): void {
    const corners = this.store.shownSurfaceAim();
    if (this.pointers.size === 1) {
      const grip = corners ? surfaceGripAt(corners, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height) : null;
      this.trackGesture = corners && grip !== null ? { kind: 'surface', pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, corners0: corners, grip } : { kind: 'spent' };
      if (grip !== null && grip !== 'move') this.store.haptic('selection');
      return;
    }
    const pair = this.firstTwo();
    this.trackGesture = this.pointers.size === 2 && pair && corners ? { kind: 'surfacePinch', corners0: corners, dist0: Math.max(1, distance(pair[0], pair[1])) } : { kind: 'spent' };
  }

  /** The box put with its middle at (`x`, `y`) on the screen, its size kept: a drag off it, a press held too long to be a tap, a tap on a track's own box. */
  private placeAim(x: number, y: number, rect: DOMRect): TrackAim | null {
    const size = this.store.shownAim() ?? { w: 0.3, h: 0.3 * this.store.frameAspect.value };
    this.store.setTrackAim({ cx: (x - rect.left) / rect.width, cy: (y - rect.top) / rect.height, w: size.w, h: size.h });
    this.store.haptic('selection');
    return this.store.trackAim.value;
  }

  private endTrackTouch(): void {
    this.pointers.clear();
    this.trackGesture = null;
  }

  /** The mouse's cursor while the Track sheet owns the frame, or null when it does not. */
  private trackCursor(e: PointerEvent): string | null {
    if (!this.trackTool()) return null;
    if (this.store.trackRun.value || this.store.trackChoosing.value) return '';
    const gesture = this.trackGesture;
    if (gesture?.kind === 'surface') return gesture.grip === 'move' ? 'move' : 'grabbing';
    if (gesture?.kind === 'surfacePinch') return 'move';
    if (this.store.surfaceAiming.value) {
      const corners = this.store.shownSurfaceAim();
      const rect = this.stage.getBoundingClientRect();
      const grip = corners ? surfaceGripAt(corners, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height) : null;
      return grip === null ? '' : grip === 'move' ? 'move' : 'grab';
    }
    if (gesture?.kind === 'one') return gesture.grip === 'move' ? 'move' : AIM_CURSORS[gesture.grip];
    if (gesture?.kind === 'pinch') return 'move';
    if (gesture?.kind === 'place') return 'crosshair';
    const aim = this.store.shownAim();
    const rect = this.stage.getBoundingClientRect();
    const grip = aim ? aimGripAt(aim, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height) : null;
    if (!grip) return 'crosshair';
    return grip === 'move' ? 'move' : AIM_CURSORS[grip];
  }

  private abandon(): void {
    const gesture = this.gesture;
    if (gesture?.kind === 'drag') this.endDrag(gesture, true);
    else if (gesture?.kind === 'twist') this.endTwist();
    this.pointers.clear();
    this.gesture = null;
  }

  private endTwist(): void {
    const gesture = this.gesture;
    this.flush();
    this.setGuides(NO_GUIDES);
    this.gesture = { kind: 'spent' };
    this.store.endGesture(gesture?.kind === 'twist' ? gestureLabel(gesture) : 'Transform');
  }

  /* ========================================================================================= */
  /* Helpers                                                                                   */
  /* ========================================================================================= */

  /**
   * The handle a press is on - or null when the press landed on a handle's oversized finger target
   * but inside the layer that handle belongs to, which takes it back (see [pressBelongsToLayer]).
   * The button's own click would still follow such a press, so it is swallowed on the way down.
   */
  /* ========================================================================================= */
  /* The cursor                                                                                */
  /* ========================================================================================= */

  /**
   * What the mouse is told it can take hold of, worked out from the SAME hit test a press uses.
   *
   * This cannot be a CSS rule, which is why it is here: the frame takes every pointer event on the
   * picture - each layer inside it is `pointer-events: none` - so the one element a rule could name
   * covers the whole video, most of which usually holds nothing. A cursor declared there would
   * promise a grip on empty picture. The hit test is what actually knows, and running the same one
   * means the hand can never appear anywhere a press would not in fact grab something.
   *
   * Only a mouse gets this far. A finger has no cursor to show, and every `pointermove` it sends is
   * a gesture that is already under way.
   */
  private updateCursor(e: PointerEvent): void {
    if (e.pointerType !== 'mouse') return;
    this.setCursor(this.cursorFor(e));
  }

  private cursorFor(e: PointerEvent): string {
    const zoomCursor = this.zoomCursor(e);
    if (zoomCursor !== null) return zoomCursor;
    const trackCursor = this.trackCursor(e);
    if (trackCursor !== null) return trackCursor;
    const gesture = this.gesture;
    if (gesture) {
      // The corner handle scales and turns, so it keeps the resize arrows for the whole drag rather
      // than becoming a hand halfway through it.
      if (gesture.kind === 'twist' && gesture.source === 'handle') return 'nwse-resize';
      // Anything with hold of something is the closed hand, wherever the mouse has carried it to -
      // including well off the layer, which is exactly where a cursor read off the element under
      // the pointer would have gone back to an arrow and read as the drag having been dropped.
      if (gesture.kind === 'press' || gesture.kind === 'drag' || gesture.kind === 'twist') return 'grabbing';
      // A press on empty frame, or a gesture that has given up: nothing is held.
      return '';
    }

    // The three corner buttons draw their own cursors in CSS, so ours has to get out of their way.
    // `handleOf` rather than `handleAt`, which decides who a press belongs to and has a side effect.
    if (handleOf(e.target)) return '';

    const rect = this.stage.getBoundingClientRect();
    const point = { x: e.clientX - rect.left, y: e.clientY - rect.top };

    // While the crop sheet is open the frame is the crop tool's: an edge of the window resizes that
    // side, and everywhere else pans the picture under it. Nothing else on the frame can be picked
    // up at all, so every point really is a grip of one kind or the other.
    const cropping = this.cropGrip(point, rect);
    if (cropping) return cropping.side ? CROP_CURSORS[cropping.side] : 'grab';

    return this.hitTest(point.x, point.y, rect) ? 'grab' : '';
  }

  private setCursor(cursor: string): void {
    if (cursor === this.cursor) return;
    this.cursor = cursor;
    this.stage.style.cursor = cursor;
  }

  private handleAt(e: PointerEvent): SelectionHandle | null {
    const handle = handleOf(e.target);
    if (!handle) return null;
    const selected = this.store.selectedOverlay.value;
    const overlay = selected ? this.store.shownOverlay(selected) : null;
    const bitmap = overlay ? this.store.bitmaps.value.get(overlay.id) : undefined;
    const box = overlay && bitmap ? layerBox(overlay, bitmap, this.store.outputWidth.value) : null;
    if (!overlay || !box) return handle;
    const rect = this.stage.getBoundingClientRect();
    const mine = pressBelongsToLayer(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height, overlay, box, handle, chromeBounds(this.stage, rect));
    if (!mine) return handle;
    this.swallowClick = true;
    return null;
  }

  private onClick(e: Event): void {
    if (!this.swallowClick) return;
    this.swallowClick = false;
    e.stopPropagation();
    e.preventDefault();
  }

  /**
   * The top-most thing under a point on the frame: a layer, or - under all of them - the video the
   * point lands on. Effects cover the whole frame and are not grabbed.
   *
   * The videos come last because every layer is drawn over them and a layer's artwork must stay
   * grabbable where it lies on top of one. Among THEMSELVES they answer top down, so the picture a
   * customer can actually see at the point is the one that takes the touch - which is the whole of
   * what makes a split screen or a picture in picture reachable without going to the timeline.
   */
  private hitTest(px: number, py: number, rect: DOMRect): Transformable | null {
    const overlays = this.store.manifest.value.overlays;
    for (let i = overlays.length - 1; i >= 0; i--) {
      // Where it is drawn now: a tracked layer is taken hold of where it has followed its thing to.
      const overlay = this.store.shownOverlay(overlays[i]);
      if (overlay.kind === 'effect' || !this.isShown(overlay)) continue;
      const bitmap = this.store.bitmaps.value.get(overlay.id);
      const box = bitmap ? layerBox(overlay, bitmap, this.store.outputWidth.value) : null;
      if (box && hitsLayer(px, py, rect.width, rect.height, overlay, box)) {
        return {
          id: overlay.id,
          kind: 'overlay',
          cx: overlay.cx,
          cy: overlay.cy,
          widthFrac: box.widthFrac,
          aspect: box.aspect,
          rotationDeg: overlay.rotationDeg,
          isText: overlay.kind === 'text',
        };
      }
    }
    // Every video under the playhead, top down. `previewLayers` is the list the canvas draws, in
    // drawing order, so walking it backwards asks the frontmost picture first and can never hand
    // back a segment that is not on screen at this instant.
    const layers = this.store.previewLayers.value;
    for (let i = layers.length - 1; i >= 0; i--) {
      const target = this.clipTargetOf(layers[i].clipId, layers[i].rect);
      if (hitsLayer(px, py, rect.width, rect.height, target, boxOf(target))) return target;
    }
    // A segment selected from the timeline while the playhead sits somewhere else is on none of the
    // layers above, and its rectangle still has to answer the fingers that are already on it.
    const clip = this.clipTarget();
    if (clip && hitsLayer(px, py, rect.width, rect.height, clip, boxOf(clip))) return clip;
    return null;
  }

  /** The selected clip as something the fingers can move: the rectangle it is drawn in. */
  private clipTarget(): Transformable | null {
    const clip = this.store.selectedClip.value;
    return clip ? this.clipTargetOf(clip.id, clip.rect ?? null) : null;
  }

  /**
   * A clip's rectangle on the frame as something the fingers can move. `placement` is the segment's
   * own [EditClip.rect], and null is the whole frame standing upright - which is what a post nobody
   * has laid out still is, and why the base track answers for every point on the frame.
   */
  private clipTargetOf(id: string, placement: EditPlacement | null): Transformable {
    const rect = orWhole(placement);
    return {
      id,
      kind: 'clip',
      cx: rect.x + rect.w / 2,
      cy: rect.y + rect.h / 2,
      widthFrac: rect.w,
      aspect: (rect.w / rect.h) * this.store.frameAspect.value,
      rotationDeg: rect.rotationDeg ?? 0,
      isText: false,
    };
  }

  /**
   * The crop sheet's clip, gripped for a pan, a zoom or an edge - or null when that sheet is shut.
   *
   * `at` is where the finger landed, in the frame's own pixels, and is what decides which of the
   * three it is. A pinch has no single point and passes none, which is right: two fingers zoom the
   * window wherever they land.
   */
  private cropGrip(at?: Point, rect?: DOMRect): ClipGrip | null {
    if (this.store.panel.value !== 'crop') return null;
    const clip = this.store.cropClip.value;
    if (!clip) return null;
    const grip = this.clipGrip(clip.id, 'crop');
    if (!grip || !at || !rect) return grip;
    return { ...grip, side: cropSideAt(grip, at, rect) };
  }

  private selectedClipGrip(): ClipGrip | null {
    const clip = this.store.selectedClip.value;
    return clip ? this.clipGrip(clip.id, 'rect') : null;
  }

  /**
   * Everything a clip gesture needs, read off the manifest as the fingers land. The picture's box
   * comes from the same arithmetic the render uses, so a pan measured against it moves the crop by
   * exactly as much of the source as the customer saw go past.
   */
  private clipGrip(id: string, mode: ClipMode): ClipGrip | null {
    const clip = findClip(this.store.manifest.value, id);
    if (!clip) return null;
    const crop0 = orWhole(clip.crop);
    const rect0 = orWhole(clip.rect);
    const aspect = this.store.sourceAspect.value;
    const frameAspect = this.store.frameAspect.value;
    /*
     * Where the whole source sits on screen, which is the ruler every crop gesture is measured
     * against: a finger that moves a tenth of this box has moved the crop a tenth of the way across
     * the source.
     *
     * While the crop sheet is open that is the STAGE the preview draws the source on, and it stays
     * put for the whole gesture because nothing a crop changes goes into it. Outside the sheet
     * there is no stage - the preview is showing the finished post - so it is where the whole
     * source frame WOULD sit at the crop's own scale, which is the box this has always used.
     */
    const source = mode === 'crop' ? cropStageBox(aspect, rect0, frameAspect) : sourceFrameBox(pictureBox(aspect, crop0, rect0, this.store.clipFit(clip), frameAspect), crop0);
    // The angle is read once, here, for the same reason the mode is: a twist adds to where the
    // fingers landed, so re-reading it mid-pinch would compound the turn on every frame.
    return { id, mode, rect0, crop0, rot0: clip.rect?.rotationDeg ?? 0, source, side: null };
  }

  /** A tap on nothing: it puts the selection down, or plays and pauses when there is none. */
  private tapEmpty(): void {
    if (this.store.selection.value) this.store.select(null);
    else this.store.togglePlay();
  }

  /** On screen right now: inside its time window, and drawn. */
  private isShown(overlay: EditOverlay): boolean {
    return isOverlayVisibleAt(overlay, this.store.playheadMs.value, this.store.totalMs.value) && this.store.bitmaps.value.has(overlay.id);
  }

  private pausePlayback(): void {
    if (this.store.playing.value) this.store.pause();
  }

  /**
   * What layer `id`, picked up off the frame, can be dropped on to pin it to a track: every track whose thing
   * is on screen at the playhead and there to be seen ([EditorStore.trackThingSeen]) but the one it follows
   * already. Worked out once, as the drag starts, because nothing it depends on moves until the layer is let
   * go - the press paused the post, and the drag moves the layer alone. None for an effect, which follows
   * nothing, and none while the Track sheet has the frame.
   */
  private dropTargetsFor(id: string): readonly DropTarget[] {
    const store = this.store;
    const tracks = store.tracks.value;
    if (tracks.length === 0 || this.trackTool()) return NO_TARGETS;
    const overlay = store.manifest.value.overlays.find(o => o.id === id);
    if (!overlay || overlay.kind === 'effect') return NO_TARGETS;
    const seen = tracks.filter(track => store.trackThingSeen(track));
    const targets = dropTargets(seen, store.trackScene.value, store.playheadMs.value, overlay.follow?.trackId ?? null);
    return targets.length > 0 ? targets : NO_TARGETS;
  }

  /** A layer's drag over, its feedback goes: the bin, the guides, and the things to drop on. */
  private clearDrag(): void {
    this.set(this.ui.dragging, false);
    this.set(this.ui.moving, false);
    this.set(this.ui.trashHot, false);
    this.setGuides(NO_GUIDES);
    this.set(this.ui.trackHot, null);
    this.set(this.ui.trackTargets, NO_TARGETS);
  }

  /** Writes the target at most once a frame, however fast the pointer events come. */
  private queue(next: Pending): void {
    const prev = this.pending;
    // Merged only into a patch for the same thing: a gesture that changed target mid-flight (a
    // drag that became a pinch on something else) must not carry the old fields across.
    this.pending = prev && prev.kind === next.kind && prev.id === next.id ? ({ ...next, patch: { ...prev.patch, ...next.patch } } as Pending) : next;
    if (this.frameRequest) return;
    this.frameRequest = requestAnimationFrame(() => {
      this.frameRequest = 0;
      this.flush();
    });
  }

  private flush(): void {
    if (this.frameRequest) {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
    }
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    if (pending.kind === 'overlay') this.store.previewOverlay(pending.id, pending.patch);
    else if (pending.kind === 'zoom') this.store.updateZoom(pending.id, pending.patch, { coalesce: pending.key });
    else this.store.previewClipFraming(pending.id, pending.patch);
  }

  /** Updates the guides, with one tick of the haptic each time a line snaps on. */
  private setGuides(next: SnapGuides): void {
    const prev = this.ui.guides.value;
    const same =
      prev.x === next.x && prev.y === next.y && prev.rotation?.deg === next.rotation?.deg && prev.rotation?.cx === next.rotation?.cx && prev.rotation?.cy === next.rotation?.cy;
    if (same) return;
    if ((next.x && !prev.x) || (next.y && !prev.y) || (next.rotation && !prev.rotation)) {
      this.store.haptic('selection');
    }
    this.ui.guides.value = next;
  }

  private set<T>(sig: Signal<T>, value: T): void {
    if (sig.value !== value) sig.value = value;
  }

  private firstTwo(): [Point, Point] | null {
    const it = this.pointers.values();
    const a = it.next().value;
    const b = it.next().value;
    return a && b ? [a, b] : null;
  }

  private listen(type: string, handler: (e: Event) => void, capture = false): void {
    this.stage.addEventListener(type, handler, capture);
    this.unlisten.push(() => this.stage.removeEventListener(type, handler, capture));
  }
}

/**
 * The area the selection chrome may be drawn in, measured from the frame's top-left.
 *
 * Sideways it is the frame itself. The black beside the video looks empty, but the shell floats its
 * Back and Next circles in it, and they paint after the preview: a layer scaled up put its duplicate
 * handle on Next, where a tap meant to copy a sticker rendered the edit and left the editor.
 *
 * Up and down it is the preview's whole box, which is taller than the frame. Nothing is drawn in the
 * band above or below the video, so a layer at the frame's edge keeps its handles out there, clear of
 * its own artwork - but the band ends where the shell's transport row begins, so no handle can land
 * on Play, Undo or Redo either.
 */
export function chromeBounds(stage: HTMLElement, rect: DOMRect): ChromeBounds {
  const host = stage.parentElement?.getBoundingClientRect();
  if (!host) return { left: 0, top: 0, right: rect.width, bottom: rect.height };
  return {
    left: 0,
    top: host.top - rect.top,
    right: rect.width,
    bottom: host.bottom - rect.top,
  };
}

/**
 * What one continuous gesture is called in the undo list. A clip says what it actually did to the
 * video, because "Move" and "Transform" are the language of layers and a customer looking for the
 * crop they just undid would not find it under either.
 */
function gestureLabel(gesture: Extract<Gesture, { kind: 'drag' | 'twist' }>): string {
  if (gesture.grip) return gesture.grip.mode === 'crop' ? 'Crop' : 'Reframe';
  return gesture.kind === 'drag' ? 'Move' : 'Transform';
}

/** What the mouse is told an edge of the crop window will do. */
const CROP_CURSORS: Record<CropSide, string> = {
  top: 'ns-resize',
  bottom: 'ns-resize',
  left: 'ew-resize',
  right: 'ew-resize',
  topLeft: 'nwse-resize',
  bottomRight: 'nwse-resize',
  topRight: 'nesw-resize',
  bottomLeft: 'nesw-resize',
};

/**
 * Which edge or corner of the crop window a finger landed on, or null for the picture inside it.
 *
 * The window is worked out from the grip rather than measured off the DOM, so this and the drag
 * that follows are reading one set of numbers: `source` is where the whole source frame sat when
 * the fingers landed, and the crop is the part of it that is kept, so the window is simply the one
 * inside the other.
 *
 * A CORNER wins over the two edges that meet at it, because a finger in the corner of a small
 * window is inside both bands and a customer aiming at a corner means the corner. Beyond a band's
 * width outside the window nothing is grabbed - a finger well off the window pans, as all of it
 * used to - and the bands are clamped to a third of the window so a small one cannot become all
 * edge with nothing left to pan by.
 */
function cropSideAt(grip: ClipGrip, at: Point, rect: DOMRect): CropSide | null {
  // The same box the sheet draws its window at, from the same function, so what a finger grabs and
  // what it can see are one rectangle.
  const box = cropWindowBox(grip.source, grip.crop0);
  const left = box.x * rect.width;
  const top = box.y * rect.height;
  const width = box.w * rect.width;
  const height = box.h * rect.height;
  const right = left + width;
  const bottom = top + height;

  const bandX = Math.min(CROP_EDGE_GRAB_PX, width / 3);
  const bandY = Math.min(CROP_EDGE_GRAB_PX, height / 3);

  // Outside the window by more than a band: the fingers are on the picture, not on its edge.
  if (at.x < left - bandX || at.x > right + bandX || at.y < top - bandY || at.y > bottom + bandY) return null;

  const onLeft = Math.abs(at.x - left) <= bandX;
  const onRight = Math.abs(at.x - right) <= bandX;
  const onTop = Math.abs(at.y - top) <= bandY;
  const onBottom = Math.abs(at.y - bottom) <= bandY;

  if (onTop && onLeft) return 'topLeft';
  if (onTop && onRight) return 'topRight';
  if (onBottom && onLeft) return 'bottomLeft';
  if (onBottom && onRight) return 'bottomRight';
  if (onTop) return 'top';
  if (onBottom) return 'bottom';
  if (onLeft) return 'left';
  if (onRight) return 'right';
  return null;
}

function handleOf(target: EventTarget | null): SelectionHandle | null {
  if (!(target instanceof Element)) return null;
  const name = target.closest('[data-handle]')?.getAttribute('data-handle');
  return name === 'delete' || name === 'edit' || name === 'transform' ? name : null;
}

/**
 * A point on the frame (pixels from its top-left) in the LAYER's own frame: measured from its
 * centre and turned back by its rotation, so every test against it is a plain rectangle.
 */
function toLayerSpace(px: number, py: number, frameWidth: number, frameHeight: number, overlay: Pick<EditOverlay, 'cx' | 'cy' | 'rotationDeg'>): Point {
  const dx = px - overlay.cx * frameWidth;
  const dy = py - overlay.cy * frameHeight;
  const rad = (overlay.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
}

/** A layer smaller than a fingertip keeps a fingertip's worth of hit box, centred on it. */
function withinHitBox(local: Point, box: LayerBox, frameWidth: number): boolean {
  const width = box.widthFrac * frameWidth;
  const height = width / box.aspect;
  return Math.abs(local.x) <= Math.max(width, MIN_HIT_PX) / 2 && Math.abs(local.y) <= Math.max(height, MIN_HIT_PX) / 2;
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** Clockwise from the positive x axis, in degrees - the direction CSS `rotate()` turns. */
function angleOf(from: Point, to: Point): number {
  return (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
}

function round(value: number, places: number): number {
  const k = 10 ** places;
  return Math.round(value * k) / k;
}
