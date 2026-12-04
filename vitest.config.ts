import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

import { defineVitestConfig } from '@stencil/vitest/config';
import { playwright } from '@vitest/browser-playwright';

/**
 * MediaPipe's files AS THEY WERE PUBLISHED, at `/published/tasks-vision/`, for the browser tests of a page
 * that fetches them to keep (`faces.cmp.test.ts`). The test server already serves `node_modules`, but it
 * rewrites every script it serves, and a kept file is held to its SHA-256: a rewritten runtime is, rightly,
 * not the file it should be. Nor can a test stand in for the fetch itself, which is made on a worker's
 * thread where nothing of the test's reaches. So the bytes are handed over untouched, ahead of the server's
 * own handling.
 */
const PUBLISHED = { prefix: '/published/tasks-vision', dir: join(__dirname, 'node_modules', '@mediapipe', 'tasks-vision') };
const PUBLISHED_TYPES: Record<string, string> = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const publishedFiles = {
  name: 'published-files',
  configureServer(server: {
    middlewares: { use(path: string, handle: (request: { url?: string }, response: import('node:http').ServerResponse, next: () => void) => void): void };
  }) {
    server.middlewares.use(PUBLISHED.prefix, (request, response, next) => {
      const file = normalize(join(PUBLISHED.dir, decodeURIComponent((request.url ?? '/').split('?')[0]!)));
      if (!file.startsWith(PUBLISHED.dir + sep)) return next();
      try {
        const size = statSync(file).size;
        response.writeHead(200, { 'content-type': PUBLISHED_TYPES[extname(file)] ?? 'application/octet-stream', 'content-length': size, 'cache-control': 'no-store' });
        createReadStream(file).pipe(response);
      } catch {
        response.writeHead(404);
        response.end();
      }
    });
  },
};

/*
 * Two projects, because the editor needs both kinds of test and they cannot share a runner. The
 * `stencil` environment is a mock DOM and is where pure logic belongs. The browser project is a
 * real Chromium and is the only place a component that measures layout, drives two <video>
 * elements or reads a pointer can be trusted.
 *
 * `stencil test` is not used and must not be: that runner is deprecated as of 4.43 and is removed
 * in Stencil 5.
 */
export default defineVitestConfig({
  stencilConfig: './stencil.config.ts',
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          /*
           * `build/` as well as `src/`, for the one unit test that reads the components rather than
           * running them: it needs `node:fs` and the TypeScript compiler, and `src/tsconfig.json` is
           * the program Stencil compiles the editor with, where neither belongs.
           */
          include: ['src/**/*.unit.test.{ts,tsx}', 'build/**/*.unit.test.ts'],
          environment: 'stencil',
        },
      },
      {
        plugins: [publishedFiles],
        test: {
          name: 'browser',
          include: ['src/**/*.cmp.test.{ts,tsx}'],
          setupFiles: ['./vitest-setup.ts'],
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
});
