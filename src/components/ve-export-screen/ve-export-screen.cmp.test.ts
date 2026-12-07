import { signal } from '@preact/signals-core';
import { afterEach, describe, expect, it } from 'vitest';

import type { EditorContext } from '../../bridge/editor-context';
import { reconcileManifest } from '../../editor';
import type { EditorCutout, EditorInsets, ExportHandOver } from '../../host/host.types';

/*
 * The screen a host puts over its own while it builds a video outside the editor, over a stand-in
 * editing core: the post's manifest, a playhead and the player's three calls, and the host's
 * platform. The show is ExportShow's, on a real canvas, and `export-show.cmp.test.ts` covers what it
 * draws; this is what the element does around it for the host - the ring's playing and the playhead
 * it gives back, Cancel, the ending's hand-over, the light show and the safe area.
 */

type StencilElement = HTMLElement & { componentOnReady?: () => Promise<unknown> };

interface ScreenElement extends StencilElement {
  ctx: EditorContext;
  progress: number;
  complete(): Promise<ExportHandOver | null>;
  cancel(): Promise<void>;
}

interface Platform {
  measureInsets?: () => Promise<EditorInsets>;
  measureCutouts?: () => Promise<readonly EditorCutout[]>;
  measureMemory?: () => Promise<number | null>;
}

/** Where the playhead is when the screen opens, which it must be back at once the screen is done with. */
const LEFT_AT = 1234;

function core(platform: Platform = {}) {
  const calls: string[] = [];
  const store = {
    manifest: signal(reconcileManifest(undefined, ['a'], new Map([['a', 4000]]))),
    playheadMs: signal(LEFT_AT),
    heldAtMs: signal<number | null>(null),
    totalMs: signal(4000),
    playing: signal(false),
    hasPlayer: true,
    bitmaps: signal(new Map()),
    host: { platform: { measureInsets: null, measureCutouts: null, measureMemory: null, ...platform } },
    seek(ms: number) {
      calls.push(`seek ${ms}`);
      store.playheadMs.value = ms;
    },
    play() {
      calls.push('play');
      store.playing.value = true;
    },
    pause() {
      calls.push('pause');
      store.playing.value = false;
    },
  };
  return { ctx: { store, media: {} } as unknown as EditorContext, store, calls };
}

const mounted: HTMLElement[] = [];

afterEach(() => {
  for (const each of mounted.splice(0)) each.remove();
});

async function screen(ctx: EditorContext, progress = 0): Promise<ScreenElement> {
  const el = document.createElement('ve-export-screen') as ScreenElement;
  // Set before the element is in the document, as a host's framework binding sets them.
  Object.assign(el, { ctx, progress });
  document.body.append(el);
  mounted.push(el);
  await el.componentOnReady?.();
  return el;
}

const part = <T extends Element = HTMLElement>(el: HTMLElement, selector: string) => el.shadowRoot!.querySelector<T>(selector)!;

/** Waits, a tick at a time, until `check` holds or `ms` have gone. */
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 16));
  }
}

describe('ve-export-screen', () => {
  it('covers the viewport, starts the show, and reads the progress out as it climbs', async () => {
    const { ctx } = core();
    const el = await screen(ctx, 0.25);
    const canvas = part<HTMLCanvasElement>(el, 'canvas');
    await until(() => canvas.width > 0);

    expect(el.getBoundingClientRect()).toMatchObject({ top: 0, left: 0, width: window.innerWidth, height: window.innerHeight });
    expect(part(el, '[role="progressbar"]').getAttribute('aria-valuenow')).toBe('25');
    el.progress = 0.6;
    await until(() => part(el, '[role="progressbar"]').getAttribute('aria-valuenow') === '60');
  });

  it('plays the post in the ring from the top, and gives the playhead back once called off', async () => {
    const { ctx, store, calls } = core();
    const el = await screen(ctx);
    await until(() => store.heldAtMs.value !== null);
    expect(store.heldAtMs.value).toBe(LEFT_AT);
    expect(calls).toEqual(['seek 0', 'play']);

    let asked = 0;
    el.addEventListener('veExportCancel', () => asked++);
    part<HTMLButtonElement>(el, '.cancel').click();
    expect(asked).toBe(1);
    // Saying so is all Cancel does: the ring plays on until the host has stopped its render.
    expect(store.heldAtMs.value).toBe(LEFT_AT);

    await el.cancel();
    expect(store.heldAtMs.value).toBeNull();
    expect(calls.slice(-2)).toEqual(['pause', `seek ${LEFT_AT}`]);
    // Ended: nothing calls it off or finishes it now.
    part<HTMLButtonElement>(el, '.cancel').click();
    expect(asked).toBe(1);
    await expect(el.complete()).resolves.toBeNull();
  });

  it('hands over from the ticked disc once the video is done, and gives the playhead back', async () => {
    const { ctx, store } = core();
    const el = await screen(ctx, 0.4);
    await until(() => store.heldAtMs.value !== null);

    const handOver = await el.complete();
    expect(handOver).toMatchObject({ radius: expect.any(Number), colour: expect.stringMatching(/^rgb\(/) });
    expect(handOver!.x).toBeGreaterThan(0);
    expect(handOver!.x).toBeLessThan(window.innerWidth);
    expect(handOver!.y).toBeGreaterThan(0);
    expect(handOver!.y).toBeLessThan(window.innerHeight);
    expect(store.heldAtMs.value).toBeNull();
    expect(store.playheadMs.value).toBe(LEFT_AT);

    let asked = 0;
    el.addEventListener('veExportCancel', () => asked++);
    part<HTMLButtonElement>(el, '.cancel').click();
    expect(asked).toBe(0);
  }, 10_000);

  it('gives the playhead back when the host takes it away mid show, as on a failure', async () => {
    const { ctx, store, calls } = core();
    const el = await screen(ctx);
    await until(() => store.heldAtMs.value !== null);

    el.remove();
    expect(store.heldAtMs.value).toBeNull();
    expect(calls.slice(-2)).toEqual(['pause', `seek ${LEFT_AT}`]);
  });

  it('takes its safe area from the host, rounded up', async () => {
    const { ctx } = core({ measureInsets: async () => ({ top: 31.2, bottom: 20 }) });
    const el = await screen(ctx);
    await until(() => el.style.getPropertyValue('--ve-safe-top') !== '');

    expect(el.style.getPropertyValue('--ve-safe-top')).toBe('32px');
    expect(getComputedStyle(part(el, '.screen')).paddingTop).toBe('32px');
    expect(getComputedStyle(part(el, '.screen')).paddingBottom).toBe('20px');
  });

  /* Last: the device's memory is asked once a page, so the answer here is the one every later screen would get. */
  it('keeps a still in the ring on a device short of memory', async () => {
    const { ctx, store, calls } = core({ measureMemory: async () => 2 * 1024 ** 3 });
    const el = await screen(ctx);
    const canvas = part<HTMLCanvasElement>(el, 'canvas');
    await until(() => canvas.width > 0);

    expect(store.heldAtMs.value).toBeNull();
    expect(calls).toEqual([]);
  });
});
