/**
 * Files the page fetches once and keeps on the device: what a phone needs to run and its app does not
 * carry. The face finder's runtime and model are the first of them (`video-composer/web/faces.ts`) - twelve
 * megabytes nobody wants in an app's download, fetched in the background after it has launched instead.
 *
 * A file is kept by WHAT IT IS, not by where it came from: its key is its SHA-256, and nothing is written
 * that does not hash to the key it was asked for under. So a file is never half there, a host may serve
 * it from anywhere, and bytes a network or a CDN got wrong are thrown away rather than run.
 *
 * In a database of its own, not the kit's (`idb.ts`): adding a store there would be a version bump every
 * open tab of an older page blocks, and these files are nothing to do with a render or an upload.
 *
 * THE FETCHING AND THE READING ARE DONE ON A THREAD OF THEIR OWN. Nothing about a fetch waits on the page,
 * but twelve megabytes are copied three times on their way to the device - out of the network, into the
 * hash, into the database - and on the page's own thread each copy is a frame or ten the screen does not
 * draw: a third of a second in one piece, measured, on a phone-speed CPU, at the very moment an app is
 * launching. So [keepFile] and [readKept] are asked of a worker, and the page is handed a finished answer -
 * a file read comes back as a Blob, which is a handle and copies nothing.
 *
 * The worker is made from [keeper]'s own text, since no worker FILE survives a host app's build (the
 * tracker's has the same trouble, `scripts/build-tracker-worker.mjs`). That is why everything a kept file
 * needs is written inside that one function and reaches for nothing outside it: its text has to be a whole
 * program.
 *
 * Where no worker can be made - a content policy that refuses a `blob:` script, a WebView without one - or
 * it stops, NOTHING IS FETCHED: [keepFile] rejects, and the page goes without the file. Fetching it on the
 * page's own thread instead would be the very stall the worker is there to prevent, at the worst moment
 * for it. A file that IS kept is still read there, on the page's thread: that is one read of something
 * already on the device, by a page that is about to use it.
 */

/** A file to keep: where to fetch it, and the SHA-256 it has to have, as lowercase hex. */
export interface KeptFile {
  url: string;
  sha256: string;
}

/**
 * Everything that is done to a kept file, in one function that uses nothing but what a page and a worker
 * both have. NOTHING OUTSIDE IT MAY BE NAMED INSIDE IT - not a constant of this module, not an import: its
 * text is the worker's whole script.
 */
function keeper() {
  const DB_NAME = 'capacitor-video-kit.kept';
  const STORE = 'files';
  /** How much is hashed before the thread is handed back, where the hashing is done by hand. */
  const SLICE = 1 << 17;

  let opening: Promise<IDBDatabase | null> | null = null;

  /** The database, or null where there is none to open: a private window, an opaque origin, no IndexedDB at all. */
  function database(): Promise<IDBDatabase | null> {
    if (opening) return opening;
    const attempt = new Promise<IDBDatabase | null>(resolve => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      let open: IDBOpenDBRequest;
      try {
        open = indexedDB.open(DB_NAME, 1);
      } catch {
        resolve(null);
        return;
      }
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => resolve(null);
      open.onblocked = () => resolve(null);
    });
    opening = attempt;
    // One that would not open is tried again by the next call: storage refused for a moment is not refused for good.
    void attempt.then(db => {
      if (!db && opening === attempt) opening = null;
    });
    return attempt;
  }

  function ask<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(STORE, mode);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const asked = run(transaction.objectStore(STORE));
      asked.onerror = () => reject(asked.error ?? new Error('indexeddb request failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('indexeddb transaction aborted'));
      // Settled when the write is on disk, not when it was asked for: a file reported kept is one a reload finds.
      if (mode === 'readonly') asked.onsuccess = () => resolve(asked.result as T);
      else transaction.oncomplete = () => resolve(asked.result as T);
    });
  }

  /** Whether every one of `hashes` is kept. False where nothing can be kept at all. */
  async function has(hashes: readonly string[]): Promise<boolean> {
    const db = await database();
    if (!db) return false;
    try {
      const keys = new Set(await ask<IDBValidKey[]>(db, 'readonly', store => store.getAllKeys()));
      return hashes.every(hash => keys.has(hash));
    } catch {
      return false;
    }
  }

  /** The kept file with this hash as a Blob of `type`, or null when it is not kept. */
  async function read(sha256: string, type: string): Promise<Blob | null> {
    const db = await database();
    if (!db) return null;
    try {
      // Bytes, not a Blob, are what is stored: a Blob in IndexedDB is the one thing old WebKit got wrong.
      const record = await ask<{ bytes?: unknown } | undefined>(db, 'readonly', store => store.get(sha256));
      return record?.bytes instanceof ArrayBuffer ? new Blob([record.bytes], { type }) : null;
    } catch {
      return null;
    }
  }

  /**
   * Fetches the file at `url` and keeps it under `sha256`, unless it is kept already. Rejects when it could
   * not be fetched, was not the file asked for, or would not be written - and writes nothing then.
   */
  async function keep(url: string, sha256: string): Promise<void> {
    if (await has([sha256])) return;
    const db = await database();
    if (!db) throw new Error('this page has nowhere to keep a file');
    // Not through the browser's own cache: the file is about to be kept here, and need not be kept twice.
    const response = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const bytes = await response.arrayBuffer();
    if ((await sha256Hex(bytes)) !== sha256) throw new Error(`${url} is not the file it should be`);
    await ask(db, 'readwrite', store => store.put({ bytes, at: Date.now() }, sha256));
  }

  /** Forgets every kept file but those of `wanted`. */
  async function drop(wanted: readonly string[]): Promise<void> {
    const db = await database();
    if (!db) return;
    try {
      const keys = await ask<IDBValidKey[]>(db, 'readonly', store => store.getAllKeys());
      for (const key of keys) if (typeof key !== 'string' || !wanted.includes(key)) await ask(db, 'readwrite', store => store.delete(key));
    } catch {
      // What would not be forgotten is a few megabytes still on the device, and nothing anybody is waiting on.
    }
  }

  /** The SHA-256 of `bytes` as lowercase hex: the platform's where there is one, worked out here where there is not. */
  async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
    const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
    const digest = subtle ? new Uint8Array(await subtle.digest('SHA-256', bytes)) : await sha256Slowly(new Uint8Array(bytes));
    let hex = '';
    for (const byte of digest) hex += (byte < 16 ? '0' : '') + byte.toString(16);
    return hex;
  }

  /**
   * SHA-256 by hand, for a WebView with no `crypto.subtle` - a page served over plain http has none: the
   * plain algorithm, [SLICE] bytes at a time with the thread handed back in between, so that where this
   * does have to run on the page's own thread twelve megabytes of it never hold the screen.
   */
  async function sha256Slowly(data: Uint8Array): Promise<Uint8Array> {
    const k = new Uint32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
      0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
      0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
      0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]);
    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    const block = (bytes: Uint8Array, at: number): void => {
      for (let i = 0; i < 16; i++) w[i] = (bytes[at + 4 * i]! << 24) | (bytes[at + 4 * i + 1]! << 16) | (bytes[at + 4 * i + 2]! << 8) | bytes[at + 4 * i + 3]!;
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15]!;
        const y = w[i - 2]!;
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
      }
      let a = h[0]!;
      let b = h[1]!;
      let c = h[2]!;
      let d = h[3]!;
      let e = h[4]!;
      let f = h[5]!;
      let g = h[6]!;
      let last = h[7]!;
      for (let i = 0; i < 64; i++) {
        const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const t1 = (last + s1 + ((e & f) ^ (~e & g)) + k[i]! + w[i]!) | 0;
        const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        last = g;
        g = f;
        f = e;
        e = (d + t1) | 0;
        d = c;
        c = b;
        b = a;
        a = (t1 + t2) | 0;
      }
      h[0] = (h[0]! + a) | 0;
      h[1] = (h[1]! + b) | 0;
      h[2] = (h[2]! + c) | 0;
      h[3] = (h[3]! + d) | 0;
      h[4] = (h[4]! + e) | 0;
      h[5] = (h[5]! + f) | 0;
      h[6] = (h[6]! + g) | 0;
      h[7] = (h[7]! + last) | 0;
    };

    const whole = data.length - (data.length % 64);
    for (let at = 0; at < whole; at += 64) {
      block(data, at);
      if (at > 0 && at % SLICE === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    // What is left, the one bit that ends the message, and its length in bits: one block more, or two.
    const rest = data.length - whole;
    const tail = new Uint8Array(rest + 9 > 64 ? 128 : 64);
    tail.set(data.subarray(whole));
    tail[rest] = 0x80;
    const bits = data.length * 8;
    const view = new DataView(tail.buffer);
    view.setUint32(tail.length - 8, Math.floor(bits / 0x100000000));
    view.setUint32(tail.length - 4, bits >>> 0);
    for (let at = 0; at < tail.length; at += 64) block(tail, at);

    const out = new Uint8Array(32);
    const result = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) result.setUint32(4 * i, h[i]!);
    return out;
  }

  return { has, read, keep, drop, sha256Hex, sha256Slowly };
}

/** The same, on the page's own thread: for what is too small to be worth a thread, and where there is no other. */
const here = keeper();

/** What the two heavy jobs answer with. */
interface Heavy {
  keep: void;
  read: Blob | null;
}

/** The worker's side of the conversation: [keeper] asked by message, and a word once it is up. */
const WORKER_GLUE = `
const api = (KEEPER)();
self.onmessage = event => {
  const { id, op, args } = event.data;
  Promise.resolve()
    .then(() => api[op](...args))
    .then(
      value => self.postMessage({ id, value }),
      error => self.postMessage({ id, error: String((error && error.message) || error) }),
    );
};
self.postMessage({ up: true });
`;

/** How long a new worker has to say it is up before it is given up on. */
const UP_WITHIN_MS = 3000;

/**
 * How much longer it is then listened for. A page too busy to run a timer for three seconds - an app
 * launching - was too busy to hear the worker as well, and its word is already waiting to be heard.
 */
const UP_GRACE_MS = 250;

/** How long a worker that stopped is done without before another is tried: one that never started is not tried again. */
const DOWN_FOR_MS = 60_000;

/** How long the worker is kept with nothing asked of it: a launch fetches four files, and then it is not needed. */
const IDLE_MS = 5000;

/** The worker stopped, or never started: a read it held is done on the page's thread instead, and a fetch is not done. */
class WorkerDown extends Error {}

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

let worker: Worker | null = null;
let workerUrl: string | null = null;
/** No worker can be made on this page: asked once, not at every file. */
let noWorker = false;
/** A worker stopped: none is made again before this, on `performance.now()`'s clock. */
let downUntil = 0;
let up: Promise<void> | null = null;
let asked = 0;
const waiting = new Map<number, Waiting>();
let idle: ReturnType<typeof setTimeout> | undefined;

/** Where the last heavy job ran: a worker's thread or the page's own. For a test, and for a host that wants to know. */
let ranOn: 'worker' | 'page' | null = null;
export function keptFilesThread(): 'worker' | 'page' | null {
  return ranOn;
}

function letWorkerGo(): void {
  clearTimeout(idle);
  worker?.terminate();
  worker = null;
  up = null;
  if (workerUrl) URL.revokeObjectURL(workerUrl);
  workerUrl = null;
}

/** The worker is no use any more: everything it held is handed back, and another is not made for a while. */
function workerDown(reason: string): void {
  downUntil = performance.now() + DOWN_FOR_MS;
  const held = [...waiting.values()];
  waiting.clear();
  letWorkerGo();
  for (const job of held) job.reject(new WorkerDown(reason));
}

/** The worker, started if it is not running, or null where none can be made. */
function background(): Promise<void> | null {
  if (noWorker || typeof Worker !== 'function' || typeof URL?.createObjectURL !== 'function') return null;
  if (up) return up;
  if (performance.now() < downUntil) return null;
  try {
    workerUrl = URL.createObjectURL(new Blob([WORKER_GLUE.replace('KEEPER', keeper.toString())], { type: 'text/javascript' }));
    const made = new Worker(workerUrl);
    worker = made;
    up = new Promise<void>((resolve, reject) => {
      let said = false;
      let late = setTimeout(() => {
        late = setTimeout(() => {
          if (said) return;
          reject(new WorkerDown('the worker did not start'));
          if (worker === made) workerDown('the worker did not start');
        }, UP_GRACE_MS);
      }, UP_WITHIN_MS);
      made.onmessage = event => {
        const data = event.data as { up?: true; id?: number; value?: unknown; error?: string };
        if (data.up) {
          said = true;
          clearTimeout(late);
          resolve();
          return;
        }
        const job = data.id === undefined ? undefined : waiting.get(data.id);
        if (!job || data.id === undefined) return;
        waiting.delete(data.id);
        if (data.error !== undefined) job.reject(new Error(data.error));
        else job.resolve(data.value);
      };
      made.onerror = event => {
        // The page carries on without it, so this is not an error for the page to report.
        event.preventDefault();
        clearTimeout(late);
        reject(new WorkerDown('the worker failed'));
        if (worker === made) workerDown('the worker failed');
      };
    });
    // Met where it is awaited, below; this only keeps a failure that lands first from reading as unhandled.
    up.catch(() => undefined);
    return up;
  } catch {
    noWorker = true;
    letWorkerGo();
    return null;
  }
}

/**
 * One of the heavy jobs, on the worker. With no worker a read is done here, on the page's thread, and a
 * fetch is not done at all: megabytes copied on the page's thread are frames the screen does not draw.
 */
async function heavy<K extends keyof Heavy>(op: K, args: unknown[]): Promise<Heavy[K]> {
  const run = here[op] as (...list: unknown[]) => Promise<Heavy[K]>;
  const started = background();
  if (started) {
    try {
      await started;
      clearTimeout(idle);
      const answer = await new Promise<unknown>((resolve, reject) => {
        const id = ++asked;
        waiting.set(id, { resolve, reject });
        worker!.postMessage({ id, op, args });
      });
      ranOn = 'worker';
      return answer as Heavy[K];
    } catch (error) {
      // The job's own failure - not fetched, not the file it should be - is the answer. Only a worker that is gone is not.
      if (!(error instanceof WorkerDown)) throw error;
    } finally {
      if (waiting.size === 0 && worker) {
        clearTimeout(idle);
        idle = setTimeout(() => {
          if (waiting.size === 0) letWorkerGo();
        }, IDLE_MS);
      }
    }
  }
  if (op === 'keep') throw new Error('this page has no thread of its own to fetch a file on');
  ranOn = 'page';
  return run(...args);
}

/** Whether every one of `hashes` is kept. False where nothing can be kept at all. */
export function hasKept(hashes: readonly string[]): Promise<boolean> {
  return here.has(hashes);
}

/** The kept file with this hash as a Blob of `type`, or null when it is not kept. */
export function readKept(sha256: string, type: string): Promise<Blob | null> {
  return heavy('read', [sha256, type]);
}

/**
 * Fetches `file` and keeps it, unless it is kept already. Resolves once it is on the device; rejects when
 * it could not be fetched, was not the file asked for, or would not be written - and writes nothing then.
 * Always on a thread of its own: rejects, having fetched nothing, on a page where none can be made.
 */
export async function keepFile(file: KeptFile): Promise<void> {
  // Kept already: nothing to fetch, and no thread needed to say so.
  if (await here.has([file.sha256])) return;
  // Made whole here: a worker made from a `blob:` has nothing to read a relative URL against.
  const url = typeof document === 'undefined' ? file.url : new URL(file.url, document.baseURI).href;
  return heavy('keep', [url, file.sha256]);
}

/** Forgets every kept file but those of `keep`: what an older version of the kit kept and this one has no use for. */
export function dropKeptExcept(keep: readonly string[]): Promise<void> {
  return here.drop(keep);
}

/** The SHA-256 of `bytes` as lowercase hex. */
export function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  return here.sha256Hex(bytes);
}

/** SHA-256 worked out by hand, a slice at a time: what [sha256Hex] falls back on. Exported to be held to the real thing. */
export function sha256Slowly(data: Uint8Array): Promise<Uint8Array> {
  return here.sha256Slowly(data);
}
