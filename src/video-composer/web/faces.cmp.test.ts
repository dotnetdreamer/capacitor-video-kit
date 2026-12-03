import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LumaFrame } from '../../editor/object-tracker';
import { dropKeptExcept, hasKept } from '../../web-runtime/kept-files';

import { FACE_MODEL, FACE_RUNTIME, faceFilesNeeded } from './face-files';
import { configureWebFaces, loadFaceFinder, prepareFaceFinder } from './faces';
import { configureWebLabeling, type WebLabelingFiles } from './labels';

/*
 * The face finder, for real: MediaPipe's runtime and BlazeFace loaded in Chromium. Whether the model
 * finds a face in a grey rectangle is not the point - there is none - so these hold the two ways the
 * finder's files reach a page. SERVED beside it, as a website's are; and, for a page that is served
 * nothing, as a phone app's is, FETCHED from somewhere else, checked, KEPT, and loaded from the device.
 */

/** Where the test server has MediaPipe and the model. */
const LABELING: WebLabelingFiles = {
  runtimeUrl: '/node_modules/@mediapipe/tasks-vision/vision_bundle.mjs',
  wasmBaseUrl: '/node_modules/@mediapipe/tasks-vision/wasm',
  modelUrl: '/web-assets/labeling/efficientnet_lite0.tflite',
};
const MODEL = '/web-assets/labeling/blaze_face_short_range.tflite';

/** A page nobody serves the files to: what a phone app's WebView is. */
const NOT_SERVED: WebLabelingFiles = { runtimeUrl: '/nowhere/vision_bundle.mjs', wasmBaseUrl: '/nowhere/wasm', modelUrl: '/nowhere/model.tflite' };

/**
 * Somewhere else that has them, laid out as MediaPipe publishes them and byte for byte as it published them:
 * a route the test server answers with the files untouched (`vitest.config.ts` says why it has to).
 */
const ELSEWHERE = { runtimeBaseUrl: '/published/tasks-vision', modelUrl: MODEL };

/**
 * A file that is there and is not a script: it answers a HEAD, and will not load as MediaPipe's runtime. On
 * the route that hands bytes over untouched, and NOT one the test server reads as source: asked to load
 * `web-assets/labeling/README.md` as a module, the server failed to make sense of it and told every page it
 * had open, and each put an error overlay over itself. Whatever test was running in another file at that
 * moment had the overlay over what it was about to press or look for, which is how tests of sheets and
 * handles that had nothing to do with this one failed in a full run and passed alone.
 */
const NOT_A_RUNTIME = '/published/tasks-vision/package.json';

const needed = faceFilesNeeded();
const allFour = [needed.runtime.sha256, needed.loader.sha256, needed.wasm.sha256, needed.model.sha256];

/** A grey frame with nobody in it. */
function frame(): LumaFrame {
  return { width: 160, height: 240, data: new Uint8Array(160 * 240).fill(120) };
}

beforeEach(() => dropKeptExcept([]));
afterAll(async () => {
  await dropKeptExcept([]);
  configureWebLabeling(LABELING);
  configureWebFaces({ modelUrl: MODEL, fetchFrom: null });
});

describe('the face finder', () => {
  it('loads from the files a host serves beside its page, and keeps nothing', async () => {
    configureWebLabeling(LABELING);
    configureWebFaces({ modelUrl: MODEL, fetchFrom: ELSEWHERE });
    // Served, so there is nothing to fetch: true at once, and nothing written to the device.
    expect(await prepareFaceFinder()).toBe(true);
    expect(await hasKept(allFour)).toBe(false);
    const finder = await loadFaceFinder();
    expect(finder).not.toBeNull();
    expect(finder!.find(frame(), { cx: 80, cy: 120, side: 160 })).toEqual([]);
  });

  it('is not taken for served by a page that is served the model and nothing to run it on, which fetches the lot', async () => {
    // What an app that carries the kit's `labeling/` folder has: the models, and none of MediaPipe.
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: MODEL, fetchFrom: ELSEWHERE });
    expect(await prepareFaceFinder()).toBe(true);
    // Fetched and kept, not waved through: the model alone would have loaded nothing.
    expect(await hasKept(allFour)).toBe(true);
    const finder = await loadFaceFinder();
    expect(finder).not.toBeNull();
    expect(finder!.find(frame(), { cx: 80, cy: 120, side: 160 })).toEqual([]);
  });

  it('is not ready where only the model is served and nothing may be fetched', async () => {
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: MODEL, fetchFrom: null });
    expect(await prepareFaceFinder()).toBe(false);
    expect(await loadFaceFinder()).toBeNull();
  });

  it('fetches its files when the served ones turn out not to load, for a host that asked for them', async () => {
    // Every file answers, and the runtime is not MediaPipe: served as far as headers go, and no use.
    configureWebLabeling({ ...LABELING, runtimeUrl: NOT_A_RUNTIME });
    configureWebFaces({ modelUrl: MODEL, fetchFrom: ELSEWHERE });
    expect(await prepareFaceFinder()).toBe(true);
    expect(await hasKept(allFour)).toBe(false);
    // The load fails, and sets the fetch off behind it.
    expect(await loadFaceFinder()).toBeNull();
    await vi.waitFor(async () => expect(await hasKept(allFour)).toBe(true), { timeout: 20_000, interval: 100 });
    // An ask a moment after the last file lands may still be answered by the load that failed; the next is not.
    await vi.waitFor(async () => expect(await loadFaceFinder()).not.toBeNull(), { timeout: 5000, interval: 50 });
  });

  it('fetches its files when the served ones fail to load while the page is still being asked whether it serves them', async () => {
    // Every file answers its headers, and the runtime is not MediaPipe - with the headers held back until
    // the load has failed, which is the order a slow host and a quick failure come in.
    let asked = 0;
    let answer!: () => void;
    const held = new Promise<void>(resolve => (answer = resolve));
    const real = fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'HEAD') {
        asked++;
        await held;
      }
      return real(input, init);
    });
    try {
      configureWebLabeling({ ...LABELING, runtimeUrl: NOT_A_RUNTIME });
      configureWebFaces({ modelUrl: MODEL, fetchFrom: ELSEWHERE });
      const ready = prepareFaceFinder();
      await vi.waitFor(() => expect(asked).toBe(4), { timeout: 5000, interval: 20 });
      // Asked for while those four are still out: the served files fail to load.
      expect(await loadFaceFinder()).toBeNull();
      answer();
      // Served as far as headers go, and known by now to be no use: fetched and kept before this says ready.
      expect(await ready).toBe(true);
      expect(await hasKept(allFour)).toBe(true);
      await vi.waitFor(async () => expect(await loadFaceFinder()).not.toBeNull(), { timeout: 5000, interval: 50 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is one finder for every copy of the kit on a page, told where its files are through any of them', async () => {
    // The package's root, its `/ui` entry and its standalone elements each bundle this module, so a page can
    // hold three of it: a host tells one where the files are, and the editor's own defaults ask another.
    const copy = './faces.ts?another-copy';
    const other = (await import(/* @vite-ignore */ copy)) as typeof import('./faces');
    expect(other.loadFaceFinder).not.toBe(loadFaceFinder);

    configureWebLabeling(LABELING);
    configureWebFaces({ modelUrl: MODEL, fetchFrom: null });
    expect(await prepareFaceFinder()).toBe(true);
    const finder = await loadFaceFinder();
    expect(finder).not.toBeNull();
    // The same finder to the other copy, not a second one loaded beside it.
    expect(await other.loadFaceFinder()).toBe(finder);

    // And what the other copy is told, this one goes by: the model is no longer where it is served.
    other.configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite' });
    expect(await prepareFaceFinder()).toBe(false);
    expect(await loadFaceFinder()).toBeNull();
  });

  it('does not take a page that answers every path with itself for one that serves the files', async () => {
    // A single-page app's host: any path it does not know is answered with the app's own page.
    const real = fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (init?.method === 'HEAD' && url.includes('/nowhere/')) return new Response(null, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      return real(input, init);
    });
    try {
      configureWebLabeling(NOT_SERVED);
      configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite', fetchFrom: null });
      expect(await prepareFaceFinder()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is null, without a throw, for a page that is served nothing and is told to fetch nothing', async () => {
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite', fetchFrom: null });
    expect(await prepareFaceFinder()).toBe(false);
    expect(await loadFaceFinder()).toBeNull();
  });

  it('is fetched, kept, and loaded from the device by a page that is served nothing', async () => {
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite', fetchFrom: ELSEWHERE });
    expect(await loadFaceFinder()).toBeNull();

    expect(await prepareFaceFinder()).toBe(true);
    expect(await hasKept(allFour)).toBe(true);

    // The ask that answered null a moment ago is not the answer any more: the files have arrived.
    const finder = await loadFaceFinder();
    expect(finder).not.toBeNull();
    expect(finder!.find(frame(), { cx: 80, cy: 120, side: 160 })).toEqual([]);
  });

  it('is loaded from the device again with nowhere left to fetch from: a launch with no network', async () => {
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite', fetchFrom: ELSEWHERE });
    expect(await prepareFaceFinder()).toBe(true);

    // The next launch, offline: the same page, told of a source that answers nothing.
    configureWebFaces({ fetchFrom: { runtimeBaseUrl: '/nowhere', modelUrl: '/nowhere/blaze_face_short_range.tflite' } });
    expect(await prepareFaceFinder()).toBe(true);
    expect(await loadFaceFinder()).not.toBeNull();
  });

  it('keeps nothing from a source that serves something other than the files the kit was built against', async () => {
    configureWebLabeling(NOT_SERVED);
    // The right runtime, and another model under the face model's name.
    configureWebFaces({
      modelUrl: '/nowhere/blaze_face_short_range.tflite',
      fetchFrom: { runtimeBaseUrl: ELSEWHERE.runtimeBaseUrl, modelUrl: '/web-assets/labeling/selfie_segmenter.tflite' },
    });
    expect(await prepareFaceFinder()).toBe(false);
    expect(await hasKept([FACE_MODEL.sha256])).toBe(false);
    expect(await hasKept(allFour)).toBe(false);
    expect(await loadFaceFinder()).toBeNull();
    // What did arrive whole is kept: the next try fetches only what is still missing.
    expect(await hasKept([FACE_RUNTIME.sha256])).toBe(true);
  });

  it('goes and gets its files by itself on a phone whose app never asked for them, and has them the next time', async () => {
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite', fetchFrom: ELSEWHERE });
    const page = globalThis as { Capacitor?: unknown };
    page.Capacitor = { isNativePlatform: () => true };
    try {
      // The first sticker picked up: no finder yet, and the fetch it sets off.
      expect(await loadFaceFinder()).toBeNull();
      await vi.waitFor(async () => expect(await hasKept(allFour)).toBe(true), { timeout: 20_000, interval: 100 });
      await vi.waitFor(async () => expect(await loadFaceFinder()).not.toBeNull(), { timeout: 5000, interval: 50 });
    } finally {
      delete page.Capacitor;
    }
  });

  it('fetches nothing by itself in a browser, where a host that wants faces serves the files or asks', async () => {
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite', fetchFrom: ELSEWHERE });
    expect(await loadFaceFinder()).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(await hasKept([FACE_RUNTIME.sha256])).toBe(false);
  });

  it('takes the URL of a folder laid out as `labeling/` is for where to fetch from', async () => {
    configureWebLabeling(NOT_SERVED);
    configureWebFaces({ modelUrl: '/nowhere/blaze_face_short_range.tflite', fetchFrom: '/nowhere/labeling/' });
    // Nothing is there, so nothing is kept - but it was asked for by the folder's layout, and said so plainly.
    expect(await prepareFaceFinder()).toBe(false);
    expect(await hasKept(allFour)).toBe(false);
  });
});
