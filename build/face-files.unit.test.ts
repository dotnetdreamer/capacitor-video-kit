import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { FACE_MODEL, FACE_RUNTIME, FACE_RUNTIME_VERSION, FACE_WASM, FACE_WASM_PLAIN, PUBLIC_FACE_FILES, faceFilesIn, type FaceFile } from '../src/video-composer/web/face-files';

/**
 * The files a phone fetches for the face finder are the files this package was built and tested against.
 *
 * `src/video-composer/web/face-files.ts` pins each by SHA-256, and a phone keeps nothing that does not hash
 * to its pin. So the pins have to be those of the `@mediapipe/tasks-vision` that is installed, and of the
 * model in `web-assets/labeling`: bump the dependency without them and every phone would fetch the new
 * runtime's files from nowhere - the public copy is asked for by the pinned version - or, pinned to the old
 * version, run a runtime nothing here was tested with.
 *
 * WHEN THIS FAILS after a dependency was bumped: put the installed version in `FACE_RUNTIME_VERSION` and
 * the new hashes and sizes in the file's constants (`shasum -a 256` of each), and check the public copy of
 * that version is the same bytes before shipping it.
 *
 * In `build/` because it reads files with `node:fs`, which the editor's own program has no business with.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MEDIAPIPE = join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision');

function expectPinned(file: FaceFile, folder: string): void {
  const bytes = readFileSync(join(folder, file.path));
  expect(bytes.length, `${file.path} size`).toBe(file.bytes);
  expect(createHash('sha256').update(bytes).digest('hex'), `${file.path} sha256`).toBe(file.sha256);
}

describe("the face finder's files", () => {
  it('are pinned to the MediaPipe that is installed', () => {
    const installed = JSON.parse(readFileSync(join(MEDIAPIPE, 'package.json'), 'utf8')) as { version: string };
    expect(FACE_RUNTIME_VERSION).toBe(installed.version);
    for (const file of [FACE_RUNTIME, FACE_WASM.loader, FACE_WASM.wasm, FACE_WASM_PLAIN.loader, FACE_WASM_PLAIN.wasm]) expectPinned(file, MEDIAPIPE);
  });

  it('pin the model the kit ships', () => {
    expectPinned(FACE_MODEL, join(ROOT, 'web-assets', 'labeling'));
  });

  it('are asked of the public copy by that very version, never by "latest"', () => {
    expect(PUBLIC_FACE_FILES.runtimeBaseUrl).toBe(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${FACE_RUNTIME_VERSION}`);
    expect(PUBLIC_FACE_FILES.modelUrl.startsWith('https://')).toBe(true);
  });

  it("are found in a host's own folder laid out as `labeling/` is", () => {
    expect(faceFilesIn('https://example.test/labeling/')).toEqual({
      runtimeBaseUrl: 'https://example.test/labeling',
      modelUrl: 'https://example.test/labeling/blaze_face_short_range.tflite',
    });
  });
});
