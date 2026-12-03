import type * as TasksVision from '@mediapipe/tasks-vision';

import type { FaceFinder, FaceRegion, FoundFace } from '../../editor/face-follow';
import type { LumaFrame } from '../../editor/object-tracker';
import { debugWarn } from '../../host/debug';
import { hasKept } from '../../web-runtime/kept-files';

import { PUBLIC_FACE_FILES, faceFilesIn, faceFilesNeeded, keepFaceFiles, keptFaceFiles, type FaceFilesSource } from './face-files';
import { absolute, afterLoads, download, importTasksVision, messageOf, streamOf, webLabelingFiles } from './labels';

/**
 * The face finder the Track tool follows a face with ([FaceFinder], `face-follow.ts`): MediaPipe's
 * BlazeFace, the short-range model, run in the page.
 *
 * In the page and not in a native engine because tracking is: a run decodes its frames here and follows
 * them here, on every platform, so the finder has to be where the frames are. That is a WebView on a
 * phone, so there are two ways its files reach it:
 *
 *  - SERVED beside the page, the way the browser's other recognisers are (see `labels.ts`): MediaPipe's
 *    runtime and WebAssembly from the files the host serves for those, and the model, 230 KB, from beside
 *    them ([configureWebFaces]). What a website does.
 *  - KEPT on the device (`face-files.ts`): fetched once, in the background, and from then on loaded from
 *    the device with or without a network. What a phone app does, which carries none of it - an app calls
 *    [prepareFaceFinder] as it launches, and a phone that never did fetches them the first time a face is
 *    looked for and has them the next.
 *
 * Kept files are tried first and served ones after. With neither the finder is null, and the Track tool
 * follows a face the way it follows anything else, by its box.
 *
 * SERVED means all of it: the runtime, the WebAssembly this WebView takes and the model. A page that is
 * served the model and nothing to run it on - an app that carries the kit's `labeling/` folder, which has
 * the models and not MediaPipe - is not served the finder, and fetches it. And served files that turn out
 * not to load are fetched instead by a page that may: a phone's, or one whose host asked for them.
 *
 * The model was made for a phone held at arm's length: it sees 128 pixels a side and finds a face that
 * fills a good part of them. So it is never shown a frame. It is shown a square of one, round where the
 * face is thought to be ([FaceFinder.find]), cut from the run's own grey frames - a face reads nearly as
 * well in grey, and a run then has nothing to keep per frame but what it kept already.
 *
 * On the CPU, for the reason the classifier is: it takes a few milliseconds a look there, and MediaPipe's
 * GPU path is the one that fails on a WebView. MediaPipe still takes every picture in through a WebGL
 * context, so a browser without WebGL has no finder.
 */

/** Where the finder's files are. */
export interface WebFacesFiles {
  /** The model where it is SERVED beside the page: `web-assets/labeling/blaze_face_short_range.tflite` as the kit ships it. */
  modelUrl: string;
  /**
   * Where a page that is not served the files FETCHES them from, to keep: the public copies MediaPipe's own
   * documentation uses ([PUBLIC_FACE_FILES]) unless a host names its own, as a source or as the URL of a
   * folder laid out like `labeling/`. Whatever the source, only the exact files the kit was built against
   * are kept (`face-files.ts`). Null fetches nothing: the finder then exists only where its files are served.
   */
  fetchFrom: FaceFilesSource | string | null;
}

/** What the finder's loading and fetching have come to. One for the page: see [state]. */
interface FacesState {
  /** Where the files are ([configureWebFaces]). */
  files: WebFacesFiles;
  /** The finder, loaded or loading: null before the first ask, and after a load that failed. */
  finder: Promise<FaceFinder | null> | null;
  /** Until when a load that failed is the answer. */
  failedUntil: number;
  /** The fetch under way, so asking twice fetches once. */
  fetching: Promise<boolean> | null;
  /** Whether the page is served the finder's files, once it has been asked, and the places that was asked of: null until then. */
  served: { places: string; answer: Promise<boolean> } | null;
  /** The served files would not load into a finder: not taken for served again until a host says where they are. */
  servedFailed: boolean;
  /** Whether a host has asked for the files ([prepareFaceFinder]): a page whose host did may fetch them when the served ones fail. */
  asked: boolean;
  /** Whether a fetch that failed is waiting for the network to come back. */
  waitingForNetwork: boolean;
}

/**
 * The name the page's one [FacesState] is kept under. Another number for another shape of it, so two
 * versions of the kit on one page each keep their own.
 */
const SHARED = Symbol.for('capacitor-video-kit.faces.1');

/**
 * Everything this module remembers, held on the page itself and not in the module: ONE for the page,
 * whichever copy of the module is asked.
 *
 * The package carries this module three times over - in its root entry, in `/ui`, and in the standalone
 * elements the framework wrappers render - and a page can hold all three. A host tells one of them where
 * the files are, or to go and fetch them, and the editor loads the finder through another: its own
 * defaults', or the media host's the app handed it. With the state in each module, the copy that was told
 * was not the copy that was asked, and what a host configured did nothing. So every copy reads and writes
 * the same one, found by a registered symbol, and there is one finder on the page however it is reached.
 *
 * What is NOT shared is where MediaPipe's served runtime is (`configureWebLabeling`, which only the root
 * exports): the copy that loads the finder reads its own.
 */
const state: FacesState = ((globalThis as unknown as Record<symbol, FacesState | undefined>)[SHARED] ??= {
  files: { modelUrl: 'labeling/blaze_face_short_range.tflite', fetchFrom: PUBLIC_FACE_FILES },
  finder: null,
  failedUntil: 0,
  fetching: null,
  served: null,
  servedFailed: false,
  asked: false,
  waitingForNetwork: false,
});

/**
 * Tells the Track tool where the face finder's files are, when the model is not at the default
 * `labeling/blaze_face_short_range.tflite` beside the page, or a phone is to fetch them from somewhere
 * other than the public copies. MediaPipe's served runtime and WebAssembly are the ones
 * `configureWebLabeling` points at. Takes effect the next time a finder is loaded, or its files fetched:
 * call it before [prepareFaceFinder], not after. Told to any copy of the kit on the page - its root, `/ui` -
 * it is told to all of them ([state]).
 */
export function configureWebFaces(next: Partial<WebFacesFiles>): void {
  state.files = { ...state.files, ...next };
  state.finder = null;
  state.failedUntil = 0;
  state.served = null;
  state.servedFailed = false;
  // Asked of the old places, not of these: a host that wants them had from the new ones asks again.
  state.asked = false;
}

/** The square the model is shown, in pixels a side: its own input, so MediaPipe scales nothing. */
const LOOK_SIZE = 128;

/** The least sure a face is handed back at. What it is worth is the caller's to say. */
const MIN_SCORE = 0.5;

/** How long a load that failed is the answer before one is tried again: the classifier's wait, for its reason. */
const FAILED_LOAD_KEPT_MS = 60_000;

/**
 * Has the face finder's files on this device as soon as they can be: for an app to call once, as it
 * launches, so the finder is there by the time somebody puts a sticker on a face.
 *
 * A page that is served all of them has nothing to do and resolves true at once. Any other - a phone app -
 * fetches the four it runs on from [WebFacesFiles.fetchFrom], three to four megabytes on the wire, checks
 * each is byte for byte the file the kit was built against, and keeps them; a file already kept is not
 * fetched again, so every launch after the first costs a look in the device's storage and nothing else.
 *
 * Nothing waits on it. The fetching, the checking and the keeping are done on a thread of their own
 * (`kept-files.ts`), never on the page's - where no such thread can be made nothing is fetched, and this
 * resolves false - and the finder is only loaded, which takes memory and does hold the page a moment, when
 * a face is first looked for. Resolves true once the files are on the device or served, false when they
 * could not be had (no network, nowhere to keep them, no thread to fetch them on, told not to fetch), and
 * never rejects: a host calls it and forgets it. True says the files are there, not that this WebView will
 * run them, which is known when the finder is first loaded. A fetch that failed is tried again by the next
 * call, and by itself the moment the phone is back on a network.
 */
export function prepareFaceFinder(): Promise<boolean> {
  state.asked = true;
  return haveFaceFiles();
}

/** [prepareFaceFinder], for whoever needs the files had: the host that asked, or a load that found none. */
function haveFaceFiles(): Promise<boolean> {
  if (state.fetching) return state.fetching;
  const from = state.files.fetchFrom;
  const promise = (async (): Promise<boolean> => {
    if (await faceFilesKept()) return true;
    // Served files that have failed to load are not ones the finder will run on - and they can fail while
    // the page is still being asked whether it serves them, a load that fails faster than four headers
    // answer. So that is looked at again once the page has answered: whoever the load's failure sent here
    // was handed this same pass, and it is this pass that then has to go and fetch.
    if (!state.servedFailed && (await filesServed()) && !state.servedFailed) return true;
    if (!from) return false;
    await keepFaceFiles(typeof from === 'string' ? faceFilesIn(from) : from);
    // A finder asked for before its files had arrived answered null: the next ask finds them.
    state.finder = null;
    state.failedUntil = 0;
    return true;
  })()
    .catch((error: unknown) => {
      debugWarn("[video-kit] the face finder's files were not fetched:", messageOf(error));
      againOnceOnline();
      return false;
    })
    .finally(() => {
      if (state.fetching === promise) state.fetching = null;
    });
  state.fetching = promise;
  return promise;
}

/** Whether the four files this WebView runs the finder on are kept on the device. */
async function faceFilesKept(): Promise<boolean> {
  const needed = faceFilesNeeded();
  return hasKept([needed.runtime.sha256, needed.loader.sha256, needed.wasm.sha256, needed.model.sha256]);
}

/**
 * Whether the page is served everything the finder runs on - MediaPipe's runtime, the WebAssembly build
 * this WebView takes, and the model - asked once for each set of places: what tells a website, which is,
 * from a phone app, which is not and has to fetch them. Only their headers are asked for.
 */
function filesServed(): Promise<boolean> {
  const labeling = webLabelingFiles();
  const needed = faceFilesNeeded();
  const wasm = absolute(labeling.wasmBaseUrl).replace(/\/+$/, '');
  const name = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
  const urls = [absolute(labeling.runtimeUrl), `${wasm}/${name(needed.loader.path)}`, `${wasm}/${name(needed.wasm.path)}`, absolute(state.files.modelUrl)];
  const places = urls.join(' ');
  if (state.served?.places === places) return state.served.answer;
  const asking = { places, answer: Promise.resolve(false) };
  asking.answer = (async (): Promise<boolean> => {
    const there = await Promise.all(urls.map(isServed));
    // No answer at all - a page offline for a moment - is not "not served": asked again the next time.
    if (there.includes(null) && state.served === asking) state.served = null;
    return there.every(one => one === true);
  })();
  state.served = asking;
  return asking.answer;
}

/** Whether `url` is a file the page is served, or null when nothing answered at all. */
async function isServed(url: string): Promise<boolean | null> {
  try {
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    // A host that answers every path it does not know with its own page answers this one too, and that is not the file.
    return response.ok && !(response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html');
  } catch {
    return null;
  }
}

/** Fetches the files again the moment the phone is back on a network, once. */
function againOnceOnline(): void {
  if (state.waitingForNetwork || typeof addEventListener !== 'function') return;
  state.waitingForNetwork = true;
  addEventListener(
    'online',
    () => {
      state.waitingForNetwork = false;
      void haveFaceFiles();
    },
    { once: true },
  );
}

/** Whether the page is a Capacitor app's on a phone, which nothing serves MediaPipe to. */
function onAPhone(): boolean {
  const capacitor = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return capacitor?.isNativePlatform?.() === true;
}

/**
 * The face finder, loaded once per page at the first call, or null where it will not load: no
 * WebAssembly, no WebGL, its files neither kept on the device nor served. Never rejects. A load that
 * failed is the answer for a minute, so a drag on every sticker does not ask for a missing model again
 * each time - but files that arrive meanwhile ([prepareFaceFinder]) are found by the very next ask.
 *
 * On a phone that has no files yet this is also what goes and gets them, for an app that never called
 * [prepareFaceFinder]: this ask answers null, and a later one finds them kept. The same for a page whose
 * host did call it and was answered that the files are served, when they then would not load.
 */
export function loadFaceFinder(): Promise<FaceFinder | null> {
  if (state.finder) return state.finder;
  if (performance.now() < state.failedUntil) return Promise.resolve(null);
  const promise = afterLoads(() => load()).catch((error: unknown) => {
    if (state.finder === promise) {
      state.finder = null;
      state.failedUntil = performance.now() + FAILED_LOAD_KEPT_MS;
    }
    debugWarn('[video-kit] no face finder:', messageOf(error));
    // Fetched instead, by a page that may: a phone's, which nothing serves them to, or one whose host asked for them.
    if (onAPhone() || state.asked) void haveFaceFiles();
    return null;
  });
  state.finder = promise;
  return promise;
}

async function load(): Promise<FaceFinder> {
  if (typeof WebAssembly !== 'object') throw new Error('this browser has no WebAssembly');
  if (typeof document === 'undefined' || typeof ImageData !== 'function') throw new Error('there is no page to run it in');
  // The document's own canvas: left to choose, MediaPipe takes an OffscreenCanvas, which on iOS 16 has no WebGL.
  const canvas = document.createElement('canvas');
  const options = { canvas, runningMode: 'IMAGE', minDetectionConfidence: MIN_SCORE } as const;
  const kept = await keptFaceFiles();
  let detector: TasksVision.FaceDetector | null = null;
  let why: unknown = null;
  if (kept) {
    try {
      detector = await detectorFromKept(kept, options);
    } catch (error) {
      // Kept and still not loading - a page that may not run a `blob:` script: the served ones are tried.
      why = error;
    }
  }
  if (!detector) {
    try {
      detector = await detectorFromServed(options);
    } catch (error) {
      // Served files that will not load are as good as not served: whoever may fetch them, does.
      state.servedFailed = true;
      throw why ?? error;
    }
  }
  const look = new ImageData(LOOK_SIZE, LOOK_SIZE);
  // Created is not working: without WebGL MediaPipe makes the detector and throws at every picture.
  try {
    detector.detect(look);
  } catch (error) {
    try {
      detector.close();
    } catch {
      // Nothing more to let go of.
    }
    throw new Error(`it will not run in this browser: ${messageOf(error)}`);
  }
  let broken = false;
  canvas.addEventListener('webglcontextlost', () => {
    broken = true;
    state.finder = null;
  });
  return {
    find(frame: LumaFrame, region: FaceRegion): FoundFace[] {
      if (broken || !(region.side > 0)) return [];
      shown(frame, region, look);
      let result: TasksVision.FaceDetectorResult;
      try {
        result = detector.detect(look);
      } catch {
        // A detector that throws once throws at every picture after: let go, and the next run loads another.
        broken = true;
        state.finder = null;
        return [];
      }
      return facesOf(result, region);
    },
  };
}

type DetectorOptions = Pick<TasksVision.FaceDetectorOptions, 'canvas' | 'runningMode' | 'minDetectionConfidence'>;

/** The detector from the files a host serves beside its page. */
async function detectorFromServed(options: DetectorOptions): Promise<TasksVision.FaceDetector> {
  const labeling = webLabelingFiles();
  // Beside the runtime rather than after it, as the classifier's model is.
  const model = download(absolute(state.files.modelUrl));
  model.catch(() => undefined);
  const { FilesetResolver, FaceDetector } = await importTasksVision(labeling);
  const fileset = await FilesetResolver.forVisionTasks(absolute(labeling.wasmBaseUrl).replace(/\/+$/, ''));
  return FaceDetector.createFromOptions(fileset, { ...options, baseOptions: { modelAssetBuffer: streamOf(model), delegate: 'CPU' } });
}

/**
 * The detector from the files kept on the device, each handed to MediaPipe as a `blob:` URL of its own
 * type - a module to import, a script to run, WebAssembly to compile - which is all MediaPipe asks of a
 * URL. The URLs are let go once the detector is made: it has read them, and each holds its file in memory
 * until then.
 */
async function detectorFromKept(kept: NonNullable<Awaited<ReturnType<typeof keptFaceFiles>>>, options: DetectorOptions): Promise<TasksVision.FaceDetector> {
  const runtime = URL.createObjectURL(kept.runtime);
  const loader = URL.createObjectURL(kept.loader);
  const wasm = URL.createObjectURL(kept.wasm);
  try {
    const { FaceDetector } = await importTasksVision({ ...webLabelingFiles(), runtimeUrl: runtime });
    const model = new Uint8Array(await kept.model.arrayBuffer());
    return await FaceDetector.createFromOptions({ wasmLoaderPath: loader, wasmBinaryPath: wasm }, { ...options, baseOptions: { modelAssetBuffer: model, delegate: 'CPU' } });
  } finally {
    for (const url of [runtime, loader, wasm]) URL.revokeObjectURL(url);
  }
}

/**
 * The square `region` of `frame` drawn into `look` as grey, each of its pixels read between the frame's
 * four nearest. Black where the square hangs off the frame.
 */
function shown(frame: LumaFrame, region: FaceRegion, look: ImageData): void {
  const { width: W, height: H, data } = frame;
  const out = look.data;
  const size = look.width;
  const k = region.side / size;
  const left = region.cx - region.side / 2 - 0.5;
  const top = region.cy - region.side / 2 - 0.5;
  for (let j = 0, o = 0; j < size; j++) {
    const sy = top + (j + 0.5) * k;
    const y0 = Math.floor(sy);
    const fy = sy - y0;
    const rowIn = y0 >= 0 && y0 + 1 < H;
    for (let i = 0; i < size; i++, o += 4) {
      const sx = left + (i + 0.5) * k;
      const x0 = Math.floor(sx);
      let v = 0;
      if (rowIn && x0 >= 0 && x0 + 1 < W) {
        const fx = sx - x0;
        const p = y0 * W + x0;
        v = (data[p]! * (1 - fx) + data[p + 1]! * fx) * (1 - fy) + (data[p + W]! * (1 - fx) + data[p + W + 1]! * fx) * fy;
      } else if (sx > -1 && sy > -1 && sx < W && sy < H) {
        // The frame's last row or column, which has no neighbour to read between.
        v = data[Math.min(H - 1, Math.max(0, y0)) * W + Math.min(W - 1, Math.max(0, x0))]!;
      }
      out[o] = v;
      out[o + 1] = v;
      out[o + 2] = v;
      out[o + 3] = 255;
    }
  }
}

/** MediaPipe's answer in the frame's own pixels: its boxes are in the square's, its points fractions of it. */
function facesOf(result: TasksVision.FaceDetectorResult, region: FaceRegion): FoundFace[] {
  const k = region.side / LOOK_SIZE;
  const left = region.cx - region.side / 2;
  const top = region.cy - region.side / 2;
  const out: FoundFace[] = [];
  for (const detection of result.detections) {
    const box = detection.boundingBox;
    if (!box || !(box.width > 0) || !(box.height > 0)) continue;
    const face: FoundFace = {
      cx: left + (box.originX + box.width / 2) * k,
      cy: top + (box.originY + box.height / 2) * k,
      w: box.width * k,
      h: box.height * k,
      score: detection.categories[0]?.score ?? 0,
    };
    // The model's first two points are the eyes, the face's own right one first: on the picture's left.
    const [right, other] = detection.keypoints ?? [];
    if (right && other) {
      face.eyes = [
        { x: left + right.x * region.side, y: top + right.y * region.side },
        { x: left + other.x * region.side, y: top + other.y * region.side },
      ];
    }
    out.push(face);
  }
  return out;
}
