import { dropKeptExcept, hasKept, keepFile, readKept } from '../../web-runtime/kept-files';

/**
 * The files the face finder runs on (`faces.ts`), for a page that is not served them: which they are,
 * exactly, and where a phone fetches them.
 *
 * A browser's page is served MediaPipe's runtime and the model beside it (`docs/media.md`). A phone app is
 * not: twelve megabytes of WebAssembly are not worth every install's download for a tool some people never
 * open. So a phone fetches them once, in the background, and keeps them (`kept-files.ts`) - three to
 * four megabytes on the wire, by how the WebView lets them be compressed - and the finder is there from
 * then on, with or without a network.
 *
 * WHICH files is pinned here, by SHA-256, to the version of `@mediapipe/tasks-vision` this package was
 * built against: what is fetched is run, so nothing is kept that is not byte for byte the file the kit was
 * tested with, whoever serves it. `build/face-files.unit.test.ts` holds these to the installed package, so
 * a dependency bumped without them fails the build rather than a phone.
 */

/** The `@mediapipe/tasks-vision` these hashes are of. */
export const FACE_RUNTIME_VERSION = '1.0.1';

/** One file of the finder's: its path in a folder laid out as MediaPipe publishes it, what it hashes to, and its size. */
export interface FaceFile {
  path: string;
  sha256: string;
  bytes: number;
}

/** MediaPipe's JavaScript. */
export const FACE_RUNTIME: FaceFile = { path: 'vision_bundle.mjs', sha256: 'd885630c297c0b20b1fe86096cb06291c4c8080876f27852e724f24ac603713f', bytes: 155_439 };

/** Its WebAssembly and the script that loads it, for a WebView with SIMD - every one since Chrome 91 and iOS 16.4. */
export const FACE_WASM: { loader: FaceFile; wasm: FaceFile } = {
  loader: { path: 'wasm/vision_wasm_internal.js', sha256: 'e170ee67dd4e16c1a6fcd8840a206687e5a59b22c20e4a902bc445b095454d73', bytes: 323_377 },
  wasm: { path: 'wasm/vision_wasm_internal.wasm', sha256: '8da277a733926eacd0474b8704b36742d6ec3231c57a860c5b889dff8f1df886', bytes: 11_756_954 },
};

/** The same for a WebView without SIMD. Only one of the two pairs is ever fetched. */
export const FACE_WASM_PLAIN: { loader: FaceFile; wasm: FaceFile } = {
  loader: { path: 'wasm/vision_wasm_nosimd_internal.js', sha256: 'e81d715a3d42cc3373602eb2f7aff795d164934db680e32496b65dab537f9658', bytes: 323_180 },
  wasm: { path: 'wasm/vision_wasm_nosimd_internal.wasm', sha256: 'a28483cd42e74e855bf5ebdb6b40d9b66a5b49e35e95020bc97669e6822a3192', bytes: 10_960_242 },
};

/** The model, as the kit ships it in `web-assets/labeling`. */
export const FACE_MODEL: FaceFile = { path: 'blaze_face_short_range.tflite', sha256: 'b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f', bytes: 229_746 };

/** Where the files are fetched from. Both have to answer a page on another origin (`Access-Control-Allow-Origin`). */
export interface FaceFilesSource {
  /** The folder holding `vision_bundle.mjs` and `wasm/`: `@mediapipe/tasks-vision` at [FACE_RUNTIME_VERSION], as it is published. */
  runtimeBaseUrl: string;
  /** The model's own URL. */
  modelUrl: string;
}

/**
 * Where they are fetched from when a host says nothing: the two places MediaPipe's own documentation
 * loads them from. jsDelivr serves the npm package's files as they were published, and Google the model.
 */
export const PUBLIC_FACE_FILES: FaceFilesSource = {
  runtimeBaseUrl: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${FACE_RUNTIME_VERSION}`,
  modelUrl: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
};

/**
 * A folder a host serves the files from itself, laid out as the kit's `labeling/` is in a browser:
 * `vision_bundle.mjs`, `wasm/` and `blaze_face_short_range.tflite` side by side.
 */
export function faceFilesIn(folderUrl: string): FaceFilesSource {
  const base = folderUrl.replace(/\/+$/, '');
  return { runtimeBaseUrl: base, modelUrl: `${base}/${FACE_MODEL.path}` };
}

/** A module of one function that adds two vectors: valid only where WebAssembly has SIMD. */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

/** Whether this WebView runs WebAssembly with SIMD, which says which of the two builds it is to fetch and to run. */
export function hasWasmSimd(): boolean {
  try {
    return typeof WebAssembly === 'object' && WebAssembly.validate(SIMD_PROBE);
  } catch {
    return false;
  }
}

/** The four files this WebView runs the finder on. */
export function faceFilesNeeded(simd = hasWasmSimd()): { runtime: FaceFile; loader: FaceFile; wasm: FaceFile; model: FaceFile } {
  const build = simd ? FACE_WASM : FACE_WASM_PLAIN;
  return { runtime: FACE_RUNTIME, loader: build.loader, wasm: build.wasm, model: FACE_MODEL };
}

/** The four as kept files, ready to be loaded from; null when any of them is not on the device. */
export async function keptFaceFiles(): Promise<{ runtime: Blob; loader: Blob; wasm: Blob; model: Blob } | null> {
  const needed = faceFilesNeeded();
  if (!(await hasKept([needed.runtime.sha256, needed.loader.sha256, needed.wasm.sha256, needed.model.sha256]))) return null;
  const [runtime, loader, wasm, model] = await Promise.all([
    // Each as what it is: the browser imports a module, runs a script and compiles WebAssembly only by its type.
    readKept(needed.runtime.sha256, 'text/javascript'),
    readKept(needed.loader.sha256, 'text/javascript'),
    readKept(needed.wasm.sha256, 'application/wasm'),
    readKept(needed.model.sha256, 'application/octet-stream'),
  ]);
  return runtime && loader && wasm && model ? { runtime, loader, wasm, model } : null;
}

/**
 * Fetches the four from `source` and keeps them, those not kept already. Resolves once all four are on the
 * device, and rejects - once every one of them has been tried - with the first that could not be fetched or
 * was not the file it should be. What an older version of the kit kept is forgotten once this one's are in.
 */
export async function keepFaceFiles(source: FaceFilesSource): Promise<void> {
  const needed = faceFilesNeeded();
  const base = source.runtimeBaseUrl.replace(/\/+$/, '');
  // All four asked for at once and each kept as it lands, so a fetch cut short keeps what did arrive.
  const kept = await Promise.allSettled([
    keepFile({ url: `${base}/${needed.runtime.path}`, sha256: needed.runtime.sha256 }),
    keepFile({ url: `${base}/${needed.loader.path}`, sha256: needed.loader.sha256 }),
    keepFile({ url: `${base}/${needed.wasm.path}`, sha256: needed.wasm.sha256 }),
    keepFile({ url: source.modelUrl, sha256: needed.model.sha256 }),
  ]);
  const failed = kept.find((one): one is PromiseRejectedResult => one.status === 'rejected');
  if (failed) throw failed.reason;
  await dropKeptExcept([needed.runtime.sha256, needed.loader.sha256, needed.wasm.sha256, needed.model.sha256]);
}
