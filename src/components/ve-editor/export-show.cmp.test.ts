import { afterEach, describe, expect, it } from 'vitest';

import { EDITOR_ICON_VIEW_BOX, EDITOR_ICONS } from '../../icons/icons';
import { exportIsland } from './export-island';
import { ExportShow, type ShowOptions } from './export-show';
import { DRIP_COLOURS, DRIP_STARTS, type DripKind, exportLayout, type ExportLayout, itemHanging, type Rgb } from './export-show-model';
import { bakeIcon, ICON_SIZE } from './export-show-paint';

/*
 * The show drawn on a real canvas on a clock the test holds, so each moment is drawn exactly and its
 * pixels read back: what is on the canvas, not what the model says should be.
 */

const SIZE = { width: 390, height: 844 };
const mounted: HTMLElement[] = [];

afterEach(() => {
  for (const each of mounted.splice(0)) each.remove();
});

interface Stage {
  readonly show: ExportShow;
  readonly screen: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly layout: ExportLayout;
  /** Draws every frame from where the last call stopped up to `t`, as the browser's loop would. */
  readonly to: (t: number) => void;
}

function stage(options: ShowOptions = {}): Stage {
  const screen = document.createElement('div');
  Object.assign(screen.style, { position: 'fixed', left: '0', top: '0', width: `${SIZE.width}px`, height: `${SIZE.height}px`, fontFamily: 'sans-serif' });
  const canvas = document.createElement('canvas');
  screen.append(canvas);
  document.body.append(screen);
  mounted.push(screen);
  let now = 0;
  const show = new ExportShow({ screen, canvas }, { title: 'Exporting your video', hint: 'Keep the app open' }, { ...options, clock: () => now });
  show.start(true);
  // Worked out as the show works it out, for where to look.
  const rect = screen.getBoundingClientRect();
  const island = exportIsland({ left: rect.left, top: rect.top, width: rect.width, viewportWidth: window.innerWidth, safeTop: 0, platform: 'web' });
  const layout = exportLayout(rect.width, rect.height, island);
  let drawn = -16;
  const to = (t: number) => {
    for (let at = drawn + 16; at <= t; at += 16) {
      now = at;
      show.frame(at);
      drawn = at;
    }
  };
  return { show, screen, canvas, layout, to };
}

/** The most opaque pixel in a box of the canvas, the box in CSS pixels: 0 where nothing is drawn. */
function mostOpaque(canvas: HTMLCanvasElement, x: number, y: number, width: number, height: number): number {
  const scale = canvas.width / SIZE.width;
  const data = canvas.getContext('2d')!.getImageData(Math.round(x * scale), Math.round(y * scale), Math.round(width * scale), Math.round(height * scale)).data;
  let most = 0;
  for (let i = 3; i < data.length; i += 4) most = Math.max(most, data[i]);
  return most;
}

/** Whether any pixel down the middle of the drop hanging under the island is (close to) `colour`. */
function hangsIn(canvas: HTMLCanvasElement, layout: ExportLayout, colour: Rgb): boolean {
  const scale = canvas.width / SIZE.width;
  const data = canvas.getContext('2d')!.getImageData(Math.round(layout.dropX * scale), Math.round(layout.dropTop * scale), 1, Math.round(16 * scale)).data;
  for (let i = 0; i < data.length; i += 4) {
    const away = Math.hypot(data[i] - colour[0], data[i + 1] - colour[1], data[i + 2] - colour[2]);
    if (data[i + 3] > 200 && away < 12) return true;
  }
  return false;
}

/** The kinds whose icons the show has baked so far, in the order it baked them. */
const baked = (show: ExportShow) => [...(show as unknown as { icons: Map<DripKind, unknown> }).icons.keys()];

/** Waits, a tick at a time, until `check` holds or `ms` have gone. */
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!check() && performance.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
}

/** The happy icon's picture, as the show loads it. */
async function happyIcon(): Promise<HTMLImageElement> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${EDITOR_ICON_VIEW_BOX}" fill="#fff" style="color:#fff">${EDITOR_ICONS.happy}</svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  return image;
}

/** Where the figure is drawn, its baseline 157.5 under the ring's middle: the box round it. */
const figureBox = (layout: ExportLayout) => [layout.ringX - 60, layout.ringY + 157.5 - 26, 120, 30] as const;
/** Where the title is drawn, its baseline 116.5 under the ring's middle. */
const titleBox = (layout: ExportLayout) => [layout.ringX - 120, layout.ringY + 116.5 - 16, 240, 20] as const;

describe('the export show, drawn', () => {
  it('rolls the figure to nothing as a cancel folds the ring, its sign with it, leaving no 0% behind', () => {
    const { show, canvas, layout, to } = stage();
    show.setProgress(0.4);
    to(3000);
    expect(mostOpaque(canvas, ...figureBox(layout))).toBeGreaterThan(200);

    void show.cancel();
    // Past the figure's turn to go (133 ms in) and its roll (100 ms), while the words are still fading.
    to(3000 + 260);
    expect(mostOpaque(canvas, ...titleBox(layout))).toBeGreaterThan(20);
    expect(mostOpaque(canvas, ...figureBox(layout))).toBeLessThan(8);
  });

  it('leaves the words and the Cancel button down when the render is called off before they have come up', () => {
    const { show, screen, canvas, layout, to } = stage();
    to(500);
    expect(screen.style.getPropertyValue('--ve-export-cancel')).toBe('0');

    // Android's Back, which calls a render off at any moment.
    void show.cancel();
    to(500 + 150);
    expect(mostOpaque(canvas, ...titleBox(layout))).toBeLessThan(8);
    expect(Number(screen.style.getPropertyValue('--ve-export-cancel'))).toBe(0);
  });

  it("draws at the screen's own density, and at CSS pixels for the light show", () => {
    const own = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => 2 });
    try {
      const whole = stage().canvas;
      const light = stage({ maxScale: 1 }).canvas;
      expect([whole.width, whole.height]).toEqual([SIZE.width * 2, SIZE.height * 2]);
      expect([light.width, light.height]).toEqual([SIZE.width, SIZE.height]);
    } finally {
      if (own) Object.defineProperty(window, 'devicePixelRatio', own);
      else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
    }
  });

  it("drips what the post has: its clips when it has nothing else, and the post's own first drop when it is all there", () => {
    const hangingAt = DRIP_STARTS[0] + 133;
    expect(itemHanging(133)).not.toBeNull();

    const clips = stage({ order: ['clip'] });
    clips.to(hangingAt);
    expect(hangsIn(clips.canvas, clips.layout, DRIP_COLOURS.clip)).toBe(true);
    expect(hangsIn(clips.canvas, clips.layout, DRIP_COLOURS.sound)).toBe(false);

    const all = stage();
    all.to(hangingAt);
    expect(hangsIn(all.canvas, all.layout, DRIP_COLOURS.sound)).toBe(true);
    expect(hangsIn(all.canvas, all.layout, DRIP_COLOURS.clip)).toBe(false);
  });

  it("bakes the post's icons as soon as they load, in its order, before a drop has needed one", async () => {
    // Not a frame drawn: the first drop is a second and more away.
    const { show } = stage({ order: ['sticker', 'text'] });
    await until(() => baked(show).length === 2);
    expect(baked(show)).toEqual(['sticker', 'text']);
  });

  it('bakes nothing ahead for a still show, which drops nothing', async () => {
    const { show } = stage({ reducedMotion: true, order: ['sticker'] });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(baked(show)).toEqual([]);
  });

  it("bakes an icon white, with its drop's colour glowing round it and nothing in its corners", async () => {
    const scale = 2;
    const icon = bakeIcon(await happyIcon(), DRIP_COLOURS.sticker, scale)!;
    const { canvas } = icon;
    expect(canvas.width).toBe(Math.ceil(icon.width * scale));
    const pixel = (x: number, y: number) => Array.from(canvas.getContext('2d')!.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data);
    // The smiley fills 32 to 480 of its 512: its face between the eyes, and 1.5 px above its top edge.
    const box = (icon.width - ICON_SIZE) / 2;
    const middle = icon.width / 2;
    const top = box + (ICON_SIZE * 32) / 512;
    const [r, g, b, a] = pixel(middle, middle - 4);
    expect(a).toBeGreaterThan(240);
    expect(Math.min(r, g, b)).toBeGreaterThan(200);
    const [gr, gg, gb, ga] = pixel(middle, top - 1.5);
    expect(ga).toBeGreaterThan(30);
    expect(ga).toBeLessThan(250);
    expect(gb).toBeGreaterThan(gr + 60);
    expect(gg).toBeGreaterThan(gr);
    expect(pixel(1, 1)[3]).toBe(0);
  });
});
