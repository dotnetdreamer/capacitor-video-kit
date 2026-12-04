/**
 * Where the export screen's drops come out of: the phone's Dynamic Island where it has one, and an
 * island of the same size where it has not. On the screen's near-black that one is never seen, only
 * the light that runs round its edge, so every device gets the same show.
 *
 * The one without an island goes UNDER whatever the device has at the top of its screen - a notch,
 * a camera in a hole, a status bar - and never over it: an iPhone with a notch, an iPhone with a Home
 * button, an iPad, an Android phone and a browser each put something else there, or nothing, and
 * the light would otherwise run behind a notch or through the clock. Below the safe area it is clear
 * of all of them.
 *
 * All in CSS pixels of the export screen's box, which on a phone is the whole screen.
 */

export interface Pill {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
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

/** The island, in the box's own pixels. */
export function exportIsland(view: IslandView): Pill {
  const centre = view.width / 2;
  if (view.platform === 'ios' && view.width <= 500) {
    const island = ISLANDS.find(each => view.safeTop >= each.fromSafeTop);
    if (island) {
      return {
        // The hardware is centred on the SCREEN; the box is the whole screen on a phone, and where
        // it is not, its own offset takes the island back into it.
        x: (view.viewportWidth - island.width) / 2 - view.left,
        y: view.safeTop - island.above - view.top,
        width: island.width,
        height: island.height,
      };
    }
  }
  // The safe area is the box's own padding, so it is measured from the box's top.
  const y = Math.max(STAND_IN.top, view.safeTop + STAND_IN.below);
  return { x: centre - STAND_IN.width / 2, y, width: STAND_IN.width, height: STAND_IN.height };
}

/**
 * The line the light runs along: the island's edge, a point wider and nearly two taller, its middle
 * half a point lower. Measured off the post's stroke at its brightest, across all four sides: 127.2
 * by 40.4 round a 125.2 by 36.8 island.
 */
export function cometPill(island: Pill): Pill {
  return {
    x: island.x - 1.0,
    y: island.y - 1.8 + 0.47,
    width: island.width + 2.0,
    height: island.height + 3.6,
  };
}
