import { describe, expect, it } from 'vitest';

import { exportIsland } from './export-island';
import {
  cometHead,
  cometLight,
  cssEase,
  DISC_R,
  DONE,
  DRIP_ORDER,
  DRIP_STARTS,
  exportLayout,
  FIRST_LANDS,
  firstDrop,
  itemHanging,
  itemIcon,
  itemLands,
  itemLetsGo,
  ITEM_FALL,
  ITEM_LETS_GO,
  ripple,
  ringFront,
  ringRadius,
  SPLASH_FROM,
  SPLASH_LIFE,
  splashDots,
  splatShows,
  TRACK_R,
} from './export-show-model';

/** The post's pixels a point: its phone is 534 px across for 393 pt. */
const PX = 534 / 393;

/**
 * The show's numbers against the post they were read off: a 393 by 852 iPhone whose safe area is
 * 59 at the top, recorded at 30 fps. Each expectation is a measurement of that recording, with the
 * slack the measurement had.
 */
const PHONE = { left: 0, top: 0, width: 393, viewportWidth: 393, safeTop: 59, platform: 'ios' };
const island = exportIsland(PHONE);
const layout = exportLayout(393, 852, island);

describe('exportIsland', () => {
  it('finds the island where iOS draws it on a phone that reports 59', () => {
    expect(island.width).toBeCloseTo(125.16, 2);
    expect(island.height).toBeCloseTo(36.84, 2);
    expect(island.x).toBeCloseTo((393 - 125.16) / 2, 2);
    expect(island.y).toBeCloseTo(11.25, 2);
  });

  it('finds it lower on the phones that report more', () => {
    const pro = exportIsland({ ...PHONE, width: 402, viewportWidth: 402, safeTop: 62 });
    expect(pro.y).toBeCloseTo(62 - 48.09, 2);
    expect(pro.width).toBeCloseTo(125.51, 2);
  });

  it('puts one of the same size under the top of the screen everywhere else, clear of what is there', () => {
    for (const [other, y] of [
      // A notched iPhone: under the notch, which the safe area ends below.
      [{ ...PHONE, width: 390, viewportWidth: 390, safeTop: 47 }, 55],
      // An iPhone with a Home button, under its status bar.
      [{ ...PHONE, width: 375, viewportWidth: 375, safeTop: 20 }, 28],
      // An iPad: too wide to be a phone with an island whatever it reports.
      [{ ...PHONE, width: 820, viewportWidth: 820, safeTop: 24 }, 32],
      [{ ...PHONE, width: 1024, viewportWidth: 1024, safeTop: 64 }, 72],
      // Android phones, whatever their camera and status bar: under the status bar.
      [{ ...PHONE, width: 412, viewportWidth: 412, platform: 'android', safeTop: 24 }, 32],
      [{ ...PHONE, width: 412, viewportWidth: 412, platform: 'android', safeTop: 40 }, 48],
      // Even an Android phone reporting what an island iPhone does: Android has none.
      [{ ...PHONE, platform: 'android', safeTop: 59 }, 67],
    ] as const) {
      const stand = exportIsland(other);
      expect(stand.y).toBeCloseTo(y, 2);
      expect(stand.y).toBeGreaterThanOrEqual(other.safeTop);
      expect(stand.width).toBeCloseTo(125.16, 2);
      expect(stand.x + stand.width / 2).toBeCloseTo(other.width / 2, 2);
    }
  });

  it("keeps the post's place in a browser with nothing at the top", () => {
    const web = exportIsland({ ...PHONE, platform: 'web', safeTop: 0 });
    expect(web.y).toBeCloseTo(11.25, 2);
    expect(web.x).toBeCloseTo((393 - 125.16) / 2, 2);
  });

  it('hangs the drops lower by as much on a phone without an island, and keeps the ring where it was', () => {
    const notched = exportLayout(390, 844, exportIsland({ ...PHONE, width: 390, viewportWidth: 390, safeTop: 47 }));
    expect(notched.dropTop).toBeGreaterThan(47 + 8 + 36);
    expect(notched.ringY).toBeCloseTo(exportLayout(390, 844, island).ringY, 6);
  });
});

describe('exportLayout', () => {
  it('hangs the drops from the light, and puts the ring where the post has it', () => {
    // The light's lower line is 164.4 px down the recording, 50.3 points.
    expect(layout.dropTop).toBeCloseTo(50.36, 1);
    expect(layout.dropX).toBeCloseTo(196.5, 1);
    expect(layout.ringY).toBeCloseTo(331.2, 1);
  });
});

describe('the light round the island', () => {
  it('starts at 85 degrees and turns at 256 a second', () => {
    expect(cometHead(0)).toBe(85);
    expect(cometHead(1000)).toBeCloseTo(341, 6);
    // One lap in 1.406 s, which both of the post's runs give.
    expect(cometHead(1406.25) - cometHead(0)).toBeCloseTo(360, 6);
  });

  it('is white at the head, lime a third of the way round the tail, and gone past 155', () => {
    expect(cometLight(0).white).toBeCloseTo(1, 6);
    expect(cometLight(0).alpha).toBe(1);
    expect(cometLight(40).white).toBe(0);
    // Measured as green 105 of 221 at 86 behind, and 24 of 221 at 136.
    expect(cometLight(86).alpha).toBeCloseTo(105 / 221, 1);
    expect(cometLight(136).alpha).toBeCloseTo(24 / 221, 1);
    expect(cometLight(160).alpha).toBe(0);
    // Dark just ahead of the head: the gradient's hard edge.
    expect(cometLight(-1).alpha).toBe(0);
  });

  it('lights the whole edge, lime and steady, once filled', () => {
    for (const behind of [0, 90, 180, 300]) {
      expect(cometLight(behind, 1).alpha).toBe(1);
      expect(cometLight(behind, 1).white).toBe(0);
    }
  });
});

describe('the first drop', () => {
  it('has not started before a quarter of a second', () => {
    expect(firstDrop(layout, 200)).toBeNull();
  });

  it('hangs as a cup as wide as the island is tall, then as a pear', () => {
    const cup = firstDrop(layout, 733);
    expect(cup?.kind).toBe('hanging');
    if (cup?.kind === 'hanging') {
      expect(cup.shape.width).toBeCloseTo(33.0, 1);
      expect(cup.shape.depth).toBeCloseTo(16.6, 1);
    }
    const pear = firstDrop(layout, 1233);
    if (pear?.kind === 'hanging') expect(pear.shape.neck).toBeLessThan(pear.shape.width);
  });

  it('falls from rest and lands on the ring at 1832 ms, on any screen', () => {
    for (const height of [852, 932, 667]) {
      const tall = exportLayout(393, height, island);
      const landing = firstDrop(tall, FIRST_LANDS);
      expect(landing?.kind).toBe('ball');
      if (landing?.kind === 'ball') expect(landing.ball.y).toBeCloseTo(tall.ringY, 6);
    }
    // Speeding up all the way: each 100 ms covers more ground than the one before.
    const at = (t: number) => {
      const drop = firstDrop(layout, t);
      return drop?.kind === 'ball' ? drop.ball.y : NaN;
    };
    expect(at(1500) - at(1400)).toBeGreaterThan(at(1400) - at(1300));
    expect(at(1800) - at(1700)).toBeGreaterThan(at(1500) - at(1400));
  });
});

describe('the ring', () => {
  it('opens from the splat to the track, as the post measures it', () => {
    expect(ringRadius(1900)).toBe(0);
    // #320: 33.1 points.
    expect(ringRadius(1933)).toBeCloseTo(33.1, 0);
    expect(ringRadius(2133)).toBe(TRACK_R);
    expect(ringRadius(5000)).toBe(TRACK_R);
  });

  it('sends its lime edge on out as a ripple that fades away', () => {
    // #327 and #330: 82.1 and 91.6 points, each read to the recording's pixel, 0.74 of a point.
    expect(Math.abs(ringFront(2167)!.r - 82.1)).toBeLessThan(0.75);
    expect(Math.abs(ringFront(2267)!.r - 91.6)).toBeLessThan(0.75);
    expect(ringFront(2467)!.alpha).toBeLessThan(ringFront(2267)!.alpha);
    expect(ringFront(2600)).toBeNull();
  });
});

describe('the timeline drops', () => {
  it("come in the order both of the post's runs start with", () => {
    expect(DRIP_ORDER.slice(0, 9)).toEqual(['sound', 'overlay', 'text', 'sticker', 'effect', 'sticker', 'text', 'transition', 'sticker']);
  });

  it('let go as an icon that reaches the middle of the ring half a second later', () => {
    expect(itemIcon(layout, ITEM_LETS_GO - 1)).toBeNull();
    const out = itemIcon(layout, ITEM_LETS_GO);
    expect(out!.sx).toBeGreaterThan(1);
    expect(itemIcon(layout, ITEM_LETS_GO + ITEM_FALL)!.y).toBeCloseTo(layout.ringY, 6);
    // In the middle until its splat takes its place.
    expect(itemIcon(layout, ITEM_LETS_GO + ITEM_FALL + SPLASH_FROM - 1)!.y).toBeCloseTo(layout.ringY, 6);
    expect(itemIcon(layout, ITEM_LETS_GO + ITEM_FALL + SPLASH_FROM)).toBeNull();
  });
});

describe('a drop landing in the ring', () => {
  it('splats for a frame, then leaves a fading streak for two', () => {
    expect(splatShows(-1)).toBe(0);
    expect(splatShows(0)).toBe(1);
    expect(splatShows(32)).toBe(1);
    expect(splatShows(34)).toBeLessThan(0.5);
    expect(splatShows(100)).toBe(0);
  });

  it('sends a ring out from the splat that is where the post had it on every frame it was read', () => {
    // [frames after the splat, radius in the post's pixels]: the mean of #373, #386 and #708.
    const read: [number, number][] = [[1, 25], [2, 38.5], [3, 46.3], [4, 53.5], [5, 62.8], [6, 67.5], [7, 73.8], [8, 77.3], [9, 80.5], [10, 81]];
    for (const [frame, px] of read) expect(Math.abs(ripple(frame * (1000 / 30))!.r * PX - px)).toBeLessThan(1.5);
    // Inside the disc to the last, and gone on the eleventh frame.
    expect(ripple(10 * (1000 / 30))!.r).toBeLessThan(DISC_R);
    expect(ripple(11 * (1000 / 30))?.alpha ?? 0).toBeLessThan(0.01);
    expect(ripple(367)).toBeNull();
    expect(ripple(20)).toBeNull();
  });

  it('fades the ring to under half by the seventh frame, as it reads over the flood', () => {
    expect(ripple(100)!.alpha).toBeGreaterThan(0.85);
    expect(ripple(133)!.alpha).toBeCloseTo(0.77, 2);
    expect(ripple(233)!.alpha).toBeLessThan(0.5);
    expect(ripple(333)!.alpha).toBeGreaterThan(0.4);
  });

  it('throws eight drops up and out that fall again, where the last landing threw them', () => {
    expect(splashDots(32, false)).toEqual([]);
    // #716, the ninth frame after the splat: the eight read over the flood, in the post's pixels from the middle.
    const at = splashDots(9 * (1000 / 30), false).map(dot => [dot.x * PX, dot.y * PX]);
    const read = [[-17, -44], [-30, -40], [-1, -25], [-27, -23], [34, -20], [-19, -4], [16, -4], [45, 8]];
    expect(at).toHaveLength(8);
    at.forEach(([x, y], i) => {
      expect(Math.abs(x - read[i][0])).toBeLessThan(3);
      expect(Math.abs(y - read[i][1])).toBeLessThan(3);
    });
  });

  it('throws every other landing the other way, and is gone when the post has it gone', () => {
    const one = splashDots(200, false);
    const other = splashDots(200, true);
    other.forEach((dot, i) => {
      expect(dot.x).toBeCloseTo(-one[i].x, 9);
      expect(dot.y).toBeCloseTo(one[i].y, 9);
    });
    expect(splashDots(400, false).every(dot => dot.alpha === 1)).toBe(true);
    expect(splashDots(500, false).every(dot => dot.alpha > 0 && dot.alpha < 1)).toBe(true);
    expect(splashDots(SPLASH_LIFE, false)).toEqual([]);
  });
});

describe('the drops once the figure is at 100%', () => {
  it('hold their U longer and let go at 600 ms, as the post\'s last three did', () => {
    expect(itemLetsGo(false)).toBe(ITEM_LETS_GO);
    expect(itemLetsGo(true)).toBe(600);
    // The same U through the hold, and still hanging where an ordinary drop has let go.
    expect(itemHanging(300, true)).toEqual(itemHanging(167, false));
    expect(itemHanging(ITEM_LETS_GO + 10, true)).not.toBeNull();
    expect(itemHanging(600, true)).toBeNull();
    expect(itemIcon(layout, 599, true)).toBeNull();
    expect(itemIcon(layout, itemLands(true), true)!.y).toBeCloseTo(layout.ringY, 6);
  });

  it("land the post's last drop on the frame its island starts to light, which is when the finish starts", () => {
    // Started at 13733 ms (#674), at 100%: in the middle at 14833 (#707).
    const last = DRIP_STARTS[DRIP_STARTS.length - 1] + itemLands(true);
    expect(Math.round(last / (1000 / 30)) + 262).toBe(707);
    expect(DONE.settle).toBe(0);
  });
});

describe('cssEase', () => {
  it('is the CSS ease curve', () => {
    expect(cssEase(0)).toBe(0);
    expect(cssEase(1)).toBe(1);
    expect(cssEase(0.5)).toBeCloseTo(0.8024, 3);
  });
});
