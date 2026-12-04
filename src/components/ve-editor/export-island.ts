/**
 * Where the export screen's drops come out of: the phone's Dynamic Island where it has one, the
 * phone's own camera - a hole in the screen, or a notch hanging from its top edge - where Android
 * says where that is, and an island the size of the iPhone's where neither is known. On the
 * screen's near-black the hardware is never seen, only the light that runs round its edge.
 *
 * The stand-in goes UNDER whatever the device has at the top of its screen - a notch, a camera in a
 * hole, a status bar - and never over it: an iPhone with a notch, an iPhone with a Home button, an
 * iPad, an Android phone that says nothing and a browser each put something else there, or
 * nothing, and the light would otherwise run behind a notch or through the clock. Below the safe
 * area it is clear of all of them.
 *
 * All in CSS pixels of the export screen's box, which on a phone is the whole screen.
 */

export interface Pill {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * A box the platform says the screen has no pixels in, from the viewport's top left: Android's
 * bounding box for a camera's hole or notch (`EditorCutout`).
 */
export interface CutoutBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What the light runs round. */
export type IslandKind =
  /** An iPhone's Dynamic Island, where iOS draws it. */
  | 'island'
  /** A camera in a hole in the screen, which the light rings. */
  | 'hole'
  /** A camera in a notch from the top edge down, which the light runs round and off the edge. */
  | 'notch'
  /** Nothing known: a light the island's size, under the safe area. */
  | 'stand-in';

export interface Island extends Pill {
  readonly kind: IslandKind;
}

export interface IslandView {
  /** The box the export screen covers, from the viewport's left and top. */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  /** The viewport's width, which the hardware island is centred in. */
  readonly viewportWidth: number;
  /** `--ve-safe-top` as it resolved, in pixels. */
  readonly safeTop: number;
  /** `Capacitor.getPlatform()`, or `web` where there is no Capacitor. */
  readonly platform: string;
  /**
   * What the platform says is cut out of the screen, from the viewport's top left: the boxes the
   * WebView is laid out under. Absent or empty, there is nothing known to run round.
   */
  readonly cutouts?: readonly CutoutBox[];
}

/**
 * A notched iPhone reports 50 or less at the top; every iPhone with a Dynamic Island reports 59 or
 * more. Nothing else tells a page there is an island.
 */
const ISLAND_SAFE_TOP = 51;

/**
 * Where iOS draws the island, read off the screen of each simulator in Xcode 26.6 for the instant
 * camera, its soft edge included: on the phones that report 59 at the top (iPhone 15 Pro and 16)
 * and on the ones that report more (iPhone 16 Pro, 17, 17 Pro and 17 Pro Max at 62, Air at 68).
 * `above` is how far its top is above the end of the safe area. The phone in the post the show is
 * copied from measures 124.4 by 37.5 with its top at 11.0, which is the first row's 59.
 */
const ISLANDS = [
  { fromSafeTop: 60, width: 125.51, height: 36.84, above: 48.09 },
  { fromSafeTop: ISLAND_SAFE_TOP, width: 125.16, height: 36.84, above: 47.75 },
] as const;

/**
 * The island of a device without one: the post's island, as far down as the post has it, and then
 * below the safe area by `below` - where a device has a notch, a camera or a status bar, the safe
 * area ends under it.
 */
const STAND_IN = { width: 125.16, height: 36.84, top: 11.25, below: 8 } as const;

/**
 * A camera further than this off the middle keeps the stand-in: the drops fall straight down into
 * a ring in the middle of the screen, and from a hole in a corner they would miss it.
 */
const CAMERA_OFF_MIDDLE = 8;
/** A cutout lower than this is not a camera at the top of the screen. */
const CAMERA_TOP_BAND = 80;
/** A cutout starting this close to the top of the screen is a box from its edge down. */
const NOTCH_FROM = 1;
/**
 * A box from the top edge is a notch only when it is at least this many times as wide as it is
 * deep. A waterdrop's is 1.8 to 2.7: a Redmi 9A's 50 by 27.5, a Galaxy A13's 61.2 by 23.1. A punch
 * hole can be given as a box from the edge as well, and that one is no wider than it is deep, give
 * or take a tenth: a phone that names a box for apps to keep clear of
 * (`config_mainBuiltInDisplayCutoutRectApproximation`, which Android reports instead of the hole
 * wherever a phone has one) draws it from the edge down to as far below the hole as the hole is
 * below the edge - 87 by 119 px round a Fairphone 5's 87 px hole, 145 by 136 round a Pixel 7's 68,
 * 73 by 130 round a moto g's 73, in their LineageOS device trees.
 */
const NOTCH_WIDE = 1.5;
/**
 * How far out from a camera's cutout its light runs: the island made of it is the cutout's own edge
 * (a hole's bounding box, a notch's from the top edge down), so the light's line is a little clear
 * of it all the way round, a ring round a hole rather than an oval.
 */
const CAMERA_GAP = 1.5;

/** The island, in the box's own pixels. */
export function exportIsland(view: IslandView): Island {
  const centre = view.width / 2;
  if (view.platform === 'ios' && view.width <= 500) {
    const island = ISLANDS.find(each => view.safeTop >= each.fromSafeTop);
    if (island) {
      return {
        kind: 'island',
        // The hardware is centred on the SCREEN; the box is the whole screen on a phone, and where
        // it is not, its own offset takes the island back into it.
        x: (view.viewportWidth - island.width) / 2 - view.left,
        y: view.safeTop - island.above - view.top,
        width: island.width,
        height: island.height,
      };
    }
  }
  const camera = cameraIsland(view);
  if (camera) return camera;
  // The safe area is the box's own padding, so it is measured from the box's top.
  const y = Math.max(STAND_IN.top, view.safeTop + STAND_IN.below);
  return { kind: 'stand-in', x: centre - STAND_IN.width / 2, y, width: STAND_IN.width, height: STAND_IN.height };
}

/**
 * The phone's own camera, where the platform says where it is and it is one the drops can fall
 * from: at the top of the screen and in the middle of it.
 *
 * A hole is its box, which the light rings - a circle round a round hole, a pill round a long one.
 * The plugin gives the hole itself where Android gives it the cutout's outline, which it can from
 * Android 12. Where only a box arrives, on any version, a phone that names one for apps gives a box
 * from the top edge down past the hole (see [NOTCH_WIDE]). Nothing here knows which it was handed,
 * so the rule goes by the box alone: the hole is in the middle of such a box on every phone whose
 * numbers are given there, and no wider than it, and the light rings the largest circle it holds.
 *
 * A notch is the bottom half of a pill as far above the top edge as the notch is below it: the half
 * on the screen is the notch's outline, and the light runs round it and off the edge, behind the
 * camera, and back. A platform that says only where the notch's box is (Android does, for most
 * waterdrops) gets the outline of the box, its corners rounded as far as the notch is deep.
 */
function cameraIsland(view: IslandView): Island | null {
  for (const box of view.cutouts ?? []) {
    if (!(box.width > 0 && box.height > 0)) continue;
    const x = box.x - view.left;
    const y = box.y - view.top;
    if (y > CAMERA_TOP_BAND || y + box.height <= 0) continue;
    if (Math.abs(x + box.width / 2 - view.width / 2) > CAMERA_OFF_MIDDLE) continue;
    if (box.y > NOTCH_FROM) return { kind: 'hole', x, y, width: box.width, height: box.height };
    if (box.width >= box.height * NOTCH_WIDE) return { kind: 'notch', x, y: y - box.height, width: box.width, height: box.height * 2 };
    const size = Math.min(box.width, box.height);
    return { kind: 'hole', x: x + (box.width - size) / 2, y: y + (box.height - size) / 2, width: size, height: size };
  }
  return null;
}

/**
 * The line the light runs along. Round the island: its edge, a point wider and nearly two taller,
 * its middle half a point lower, measured off the post's stroke at its brightest across all four
 * sides (127.2 by 40.4 round a 125.2 by 36.8 island); the stand-in is drawn the same. Round a
 * camera's own hole or notch: [CAMERA_GAP] clear of it all the way round.
 */
export function cometPill(island: Pill & { readonly kind?: IslandKind }): Pill {
  if (island.kind === 'hole' || island.kind === 'notch') {
    return {
      x: island.x - CAMERA_GAP,
      y: island.y - CAMERA_GAP,
      width: island.width + 2 * CAMERA_GAP,
      height: island.height + 2 * CAMERA_GAP,
    };
  }
  return {
    x: island.x - 1.0,
    y: island.y - 1.8 + 0.47,
    width: island.width + 2.0,
    height: island.height + 3.6,
  };
}

/**
 * How far above a pill's lowest point its edge is, `dx` either side of its middle: nothing along its
 * flat underside, and up to the middle of its round end past it. A drop wider than the flat
 * underside - any drop under a camera's hole or a waterdrop's round bottom - takes its top from
 * this, so it sits on the light instead of hanging in the air under its lowest point.
 */
export function pillLift(pill: Pill, dx: number): number {
  const r = Math.min(pill.width, pill.height) / 2;
  const out = Math.abs(dx) - (pill.width / 2 - r);
  if (out <= 0) return 0;
  if (out >= r) return r;
  return r - Math.sqrt(r * r - out * out);
}
