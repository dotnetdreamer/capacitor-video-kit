import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultClipEdit, emptyManifest, type EditManifest } from '../../editor';
import { resolveEditorHost } from '../../host/defaults';
import { EditorStore } from '../../state/editor-store';
import { ClipMedia, StillPicture } from './clip-media';
import { PreviewPictures } from './preview-pictures';
import { PreviewPlayer } from './preview-player';

/*
 * A picture has to play like a clip for the preview's player to hold it at all - be the clock
 * through its own segment, sit ready on the spare before its cut, be the outgoing side of a
 * transition. Everything the player reads off a `<video>` is pinned here against a real decode in a
 * real browser: the size once it has loaded, a clock that runs while it plays and stands still while
 * it is paused, a seek answered the way a video answers one, and a slot that speaks for whichever of
 * its two it is showing.
 */

const made: string[] = [];

async function pictureUrl(width = 64, height = 48, colour = '#f00'): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, width, height);
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  const url = URL.createObjectURL(blob!);
  made.push(url);
  return url;
}

function next(target: EventTarget, type: string, ms = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type}`)), ms);
    target.addEventListener(
      type,
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

afterEach(() => {
  for (const url of made.splice(0)) URL.revokeObjectURL(url);
});

describe('StillPicture', () => {
  it('says it has loaded, at the picture size, once it has decoded', async () => {
    const still = new StillPicture();
    still.src = await pictureUrl(64, 48);
    const loaded = next(still, 'loadedmetadata');
    still.load();
    expect(still.readyState).toBe(0);
    await loaded;

    expect([still.videoWidth, still.videoHeight]).toEqual([64, 48]);
    expect(still.readyState).toBe(4);
    expect(still.bitmap).not.toBeNull();
    still.clear();
  });

  it('answers a file that is not a picture with an error, as a video that will not open does', async () => {
    const still = new StillPicture();
    still.src = URL.createObjectURL(new Blob(['not a picture'], { type: 'image/png' }));
    made.push(still.src);
    const failed = next(still, 'error');
    still.load();
    await failed;
    expect(still.error).not.toBeNull();
    expect(still.bitmap).toBeNull();
  });

  it('runs a clock while it plays, stands still while paused, and at the rate it is given', async () => {
    const still = new StillPicture();
    still.currentTime = 10;
    await next(still, 'seeked');

    await wait(60);
    expect(still.currentTime).toBe(10);

    await still.play();
    await wait(200);
    const played = still.currentTime - 10;
    expect(played).toBeGreaterThan(0.15);
    expect(played).toBeLessThan(0.6);

    still.pause();
    const pausedAt = still.currentTime;
    await wait(80);
    expect(still.currentTime).toBe(pausedAt);

    still.playbackRate = 2;
    await still.play();
    await wait(200);
    expect(still.currentTime - pausedAt).toBeGreaterThan(0.3);
    still.clear();
  });

  it('answers a seek a task later, never inside the write, as the player expects of a video', async () => {
    const still = new StillPicture();
    let answered = false;
    still.addEventListener('seeked', () => (answered = true));
    still.currentTime = 5;
    expect(still.seeking).toBe(true);
    expect(answered).toBe(false);
    await next(still, 'seeked');
    expect(still.seeking).toBe(false);
    expect(still.currentTime).toBe(5);
  });

  /*
   * Two slots on one photo - the base track and a split's half opening on what it just showed - draw
   * the one picture the preview decoded, so the half is on screen from the first frame of its slide
   * rather than after a decode and an upload of its own.
   */
  it('shows a picture another slot has decoded at once, and still says so a turn later', async () => {
    const pictures = new PreviewPictures();
    const url = await pictureUrl(64, 48);
    const first = new StillPicture(pictures);
    first.src = url;
    const loaded = next(first, 'loadedmetadata');
    first.load();
    await loaded;

    const second = new StillPicture(pictures);
    second.src = url;
    let heard = false;
    second.addEventListener('loadedmetadata', () => (heard = true));
    second.load();
    expect(second.bitmap).toBe(first.bitmap);
    expect([second.readyState, second.videoWidth, second.videoHeight]).toEqual([4, 64, 48]);
    expect(heard).toBe(false);
    await wait(0);
    expect(heard).toBe(true);
    pictures.destroy();
  });

  it('gives its picture back rather than closing it under another slot', async () => {
    const pictures = new PreviewPictures(undefined, { keptBytes: 0 });
    const url = await pictureUrl(64, 48);
    const [first, second] = [new StillPicture(pictures), new StillPicture(pictures)];
    for (const still of [first, second]) {
      still.src = url;
      const loaded = next(still, 'loadedmetadata');
      still.load();
      await loaded;
    }
    const shared = first.bitmap!;

    first.clear();
    expect(shared.width).toBe(64);
    expect(second.bitmap).toBe(shared);
    second.clear();
    // Nobody holds it and nothing is kept: let go, so the painter drops its texture too.
    expect(shared.width).toBe(0);
  });
});

describe('ClipMedia', () => {
  function slot(): { media: ClipMedia; element: HTMLVideoElement } {
    const element = document.createElement('video');
    element.muted = true;
    return { media: new ClipMedia(element), element };
  }

  it('speaks for its video element until it is told to show a picture', async () => {
    const { media, element } = slot();
    expect(media.isPicture).toBe(false);
    expect(media.drawable).toBe(element);

    media.showPicture(true);
    media.src = await pictureUrl(30, 20);
    const loaded = next(media, 'loadedmetadata');
    media.load();
    await loaded;

    expect([media.videoWidth, media.videoHeight]).toEqual([30, 20]);
    expect(media.drawable).toBe(media.still.bitmap);
    // The element was stripped on the way, which is what hands a phone's decoder back.
    expect(element.getAttribute('src')).toBeNull();
    media.dispose();
  });

  it('forwards only the live one of its two', async () => {
    const { media, element } = slot();
    media.showPicture(true);
    let heard = 0;
    media.addEventListener('pause', () => (heard += 1));

    element.dispatchEvent(new Event('pause'));
    expect(heard).toBe(0);

    media.still.dispatchEvent(new Event('pause'));
    expect(heard).toBe(1);
    media.dispose();
  });

  it('lets the picture go when it goes back to being a video', async () => {
    const { media } = slot();
    media.showPicture(true);
    media.src = await pictureUrl();
    const loaded = next(media, 'loadedmetadata');
    media.load();
    await loaded;
    const bitmap = media.still.bitmap as ImageBitmap;

    media.showPicture(false);
    expect(media.still.bitmap).toBeNull();
    // A closed bitmap reports no size, which is how the painter knows to drop its texture.
    expect(bitmap.width).toBe(0);
    media.dispose();
  });
});

/*
 * A paused seek, and the frame it is owed. WebKit sometimes moves a paused element's clock to where it was
 * sent and goes on showing the frame it had: the element then never says a frame is out. The element here
 * is made up, so that it can be one that does not say.
 */

class FakeVideo extends EventTarget {
  paused = true;
  seeking = false;
  ended = false;
  error = null;
  readyState = 4;
  currentSrc = 'blob:clip';
  src = 'blob:clip';
  duration = 60;
  playbackRate = 1;
  muted = false;
  volume = 1;
  preservesPitch = true;
  videoWidth = 720;
  videoHeight = 1280;
  /** The first moment it has footage for: nought, unless a test says its footage begins later. */
  begins = 0;
  get buffered(): { length: number; start: (index: number) => number } {
    return { length: 1, start: () => this.begins };
  }
  /** Every time the clock was written, in order. */
  seeks: number[] = [];
  private at = 0;
  private asked = new Map<number, (now: number, shown: { mediaTime: number }) => void>();
  private ids = 0;
  get currentTime(): number {
    return this.at;
  }
  set currentTime(seconds: number) {
    this.at = seconds;
    this.seeks.push(seconds);
  }
  requestVideoFrameCallback(done: (now: number, shown: { mediaTime: number }) => void): number {
    this.asked.set(++this.ids, done);
    return this.ids;
  }
  cancelVideoFrameCallback(id: number): void {
    this.asked.delete(id);
  }
  /** The seek says it has landed. */
  land(): void {
    this.dispatchEvent(new Event('seeked'));
  }
  /** A frame comes out - the one the clock is on, or the one of `seconds` - and whoever asked to be told is. */
  show(seconds = this.at): void {
    const waiting = [...this.asked.values()];
    this.asked.clear();
    for (const done of waiting) done(0, { mediaTime: seconds });
  }
  get waiting(): number {
    return this.asked.size;
  }
  pause(): void {
    this.paused = true;
  }
  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }
  load(): void {}
  setAttribute(): void {}
  removeAttribute(): void {}
}

describe('ClipMedia, a paused seek and its frame', () => {
  let video: FakeVideo;
  let media: ClipMedia;
  let landed: number;
  /** Whether the slot is on screen: drawn from whenever a seek lands. */
  let drawing: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    video = new FakeVideo();
    media = new ClipMedia(video as unknown as HTMLVideoElement);
    landed = 0;
    media.addEventListener('seeked', () => {
      landed++;
      // As the compositor does: a landed seek is drawn.
      if (drawing) media.shown();
    });
    drawing = true;
  });

  afterEach(() => {
    media.dispose();
    vi.useRealTimers();
  });

  it('takes a paused element a frame off and back when it never says the frame is out, and stops when it does', () => {
    media.currentTime = 1.5;
    expect(video.seeks).toEqual([1.5]);
    video.land();
    expect(landed).toBe(1);
    // A while later and no frame: the clock is there, the picture is not. Off a frame, as a scrub goes...
    vi.advanceTimersByTime(400);
    expect(video.seeks).toEqual([1.5, 1.54]);
    // ...and back once that has landed.
    video.land();
    expect(video.seeks).toEqual([1.5, 1.54, 1.5]);
    video.land();
    vi.advanceTimersByTime(400);
    expect(video.seeks).toEqual([1.5, 1.54, 1.5, 1.54]);
    video.land();
    expect(video.seeks).toEqual([1.5, 1.54, 1.5, 1.54, 1.5]);
    // This time the frame comes out, after the seek has said it landed: whoever draws on a landed seek is told once more.
    video.land();
    const told = landed;
    video.show();
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([1.5, 1.54, 1.5, 1.54, 1.5]);
  });

  it('takes it off and back no more than a few times, where the element will not say at all, and back from the end of its footage', () => {
    media.currentTime = 2;
    for (let i = 0; i < 30; i++) {
      video.land();
      vi.advanceTimersByTime(1000);
    }
    // Three times there and back, and it ends where it was sent.
    expect(video.seeks).toEqual([2, 2.04, 2, 2.04, 2, 2.04, 2]);

    // At the last moment of its footage there is no frame further on: the one before it.
    const short = new FakeVideo();
    short.duration = 4;
    const last = new ClipMedia(short as unknown as HTMLVideoElement);
    last.currentTime = 3.99;
    short.land();
    last.shown();
    vi.advanceTimersByTime(400);
    expect(short.seeks.map(seconds => +seconds.toFixed(2))).toEqual([3.99, 3.95]);
    last.dispose();
  });

  it('does not take a frame of where the element was for the frame of where it was sent', () => {
    // Played to two and a half seconds, paused, and sent back to the start: the last frame it played is
    // still on its way out, and is what it says it has shown.
    video.currentTime = 2.5;
    video.seeks.length = 0;
    media.currentTime = 0;
    video.show(2.5);
    video.land();
    // Not the frame of the start: still owed, and still asked after.
    expect(video.waiting).toBe(1);
    vi.advanceTimersByTime(400);
    expect(video.seeks).toEqual([0, 0.04]);
    video.land();
    expect(video.seeks).toEqual([0, 0.04, 0]);
    // The frame it was taken off to is not it either...
    video.show(0.04);
    expect(video.waiting).toBe(1);
    // ...and the frame of the start is, a hair early or late as a clock is.
    video.land();
    const told = landed;
    video.show(0.001);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0, 0.04, 0]);

    // A frame that began a little before the moment asked for is the frame on at that moment.
    media.currentTime = 1.5;
    video.show(1.4667);
    video.land();
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0, 0.04, 0, 1.5]);
  });

  it('leaves a slot nobody is drawing from on the frame it was sent to, and asks once somebody is', () => {
    // A layer made ready ahead of its window: paused on its opening frame, with nobody looking.
    drawing = false;
    media.currentTime = 1;
    video.land();
    vi.advanceTimersByTime(5000);
    // Not taken off its frame, however long the element says nothing.
    expect(video.seeks).toEqual([1]);
    // Its window opens paused: drawn from, and still owed its frame.
    media.shown();
    vi.advanceTimersByTime(10);
    expect(video.seeks).toEqual([1, 1.04]);
    video.land();
    expect(video.seeks).toEqual([1, 1.04, 1]);
    video.land();
    video.show();
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([1, 1.04, 1]);
  });

  it('takes it off and back all the same where the wait runs late, once the slot has been drawn from since it was sent', () => {
    media.currentTime = 1;
    // Landed, and drawn as a landed seek is: once, and not again while nothing changes.
    video.land();
    // A page kept busy: by the time the wait is over, that draw is two seconds old.
    const clock = performance.now.bind(performance);
    const late = vi.spyOn(performance, 'now').mockImplementation(() => clock() + 2000);
    vi.advanceTimersByTime(400);
    late.mockRestore();
    expect(video.seeks).toEqual([1, 1.04]);
    video.land();
    expect(video.seeks).toEqual([1, 1.04, 1]);
  });

  it('asks nothing again of an element that said its frame was out', () => {
    media.currentTime = 0.5;
    // Out before the seek says it has landed: nobody has drawn yet, and nobody is told twice.
    video.show();
    video.land();
    expect(landed).toBe(1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0.5]);
  });

  it('waits for no frame after a write that leaves the clock where it is, and still for the one before it', () => {
    // Where it already is: nothing new to show, and nothing asked.
    media.currentTime = 0;
    video.land();
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0]);

    // Sent somewhere, and then written there again as the player does on purpose: one frame is owed, not two.
    media.currentTime = 2.5;
    video.land();
    media.currentTime = 2.5;
    video.land();
    expect(video.waiting).toBe(1);
    vi.advanceTimersByTime(300);
    // The first is still owed, and is asked for once the wait is up.
    expect(video.seeks).toEqual([0, 2.5, 2.5, 2.54]);
    video.land();
    video.land();
    video.show();
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0, 2.5, 2.5, 2.54, 2.5]);
  });

  it('lets go of what one seek was owed when another is made, and when the element plays', () => {
    media.currentTime = 1;
    video.land();
    media.currentTime = 3;
    vi.advanceTimersByTime(200);
    expect(video.seeks).toEqual([1, 3]);
    video.land();
    void media.play();
    vi.advanceTimersByTime(5000);
    // Playing, it shows its frames as they come: nothing is asked of it again.
    expect(video.seeks).toEqual([1, 3]);
  });

  /** Sent to `seconds`, landed, and left without a frame until it is taken a frame off: on its way back. */
  function takenOff(seconds: number): void {
    media.currentTime = seconds;
    video.land();
    vi.advanceTimersByTime(400);
  }

  it('is said to be where it was sent while it is a frame off, and keeps a seek made meanwhile to the very place it stands', () => {
    takenOff(2);
    expect(video.seeks).toEqual([2, 2.04]);
    expect(media.currentTime).toBe(2);
    // As the player scrubbed there does: asks where the element is, and sends it nowhere it already is.
    if (Math.abs(media.currentTime - 2.04) > 0.001) media.currentTime = 2.04;
    expect(video.seeks).toEqual([2, 2.04, 2.04]);
    expect(media.currentTime).toBe(2.04);
    // The step off lands: nothing takes the element back to where the older seek sent it.
    video.land();
    vi.advanceTimersByTime(200);
    expect(video.seeks).toEqual([2, 2.04, 2.04]);
    // The frame owed now is the newer place's, and is asked for as any is.
    vi.advanceTimersByTime(200);
    expect(video.seeks).toEqual([2, 2.04, 2.04, 2.08]);
    video.land();
    expect(video.seeks).toEqual([2, 2.04, 2.04, 2.08, 2.04]);
    video.land();
    video.show(2.0333);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([2, 2.04, 2.04, 2.08, 2.04]);
  });

  it('is not taken back to where it was a frame off, once it has been sent somewhere else', () => {
    takenOff(2);
    media.currentTime = 7;
    expect(video.seeks).toEqual([2, 2.04, 7]);
    for (let i = 0; i < 30; i++) {
      video.land();
      vi.advanceTimersByTime(1000);
    }
    // Every write since is about the place it was sent last.
    expect(video.seeks.slice(3).every(seconds => seconds >= 7)).toBe(true);
    expect(media.currentTime).toBe(7);
  });

  it('counts being sent again to where it is said to be, while it is a frame off, as the way back', () => {
    takenOff(2);
    media.currentTime = 2;
    expect(video.seeks).toEqual([2, 2.04, 2]);
    for (let i = 0; i < 30; i++) {
      video.land();
      vi.advanceTimersByTime(1000);
    }
    // Three times off and back in all, as with nobody writing in between.
    expect(video.seeks).toEqual([2, 2.04, 2, 2.04, 2, 2.04, 2]);
  });

  it('puts an element that is a frame off back where it was sent before it plays', () => {
    takenOff(2);
    void media.play();
    expect(video.seeks).toEqual([2, 2.04, 2]);
    expect(video.paused).toBe(false);
    video.land();
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([2, 2.04, 2]);
  });

  it('leaves an element that is a frame off where it was sent, when the slot is let go', () => {
    takenOff(2);
    media.dispose();
    expect(video.seeks).toEqual([2, 2.04, 2]);
    video.land();
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([2, 2.04, 2]);
  });

  it('does not take the frame it was taken on to for the frame of where it was sent, once it is back', () => {
    takenOff(2);
    video.land();
    expect(video.seeks).toEqual([2, 2.04, 2]);
    // The frame of a frame further on, still on its way out: it began after the moment asked for.
    video.show(2.0167);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    // The frame that is on at that moment began before it.
    video.show(1.9833);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([2, 2.04, 2]);
  });

  it('does not take a frame that began after the moment it was sent to, however little after, near the start of its footage', () => {
    // Sixteen milliseconds into footage of thirty frames a second: the frame on then began at nought, and
    // the one a frame further on, where it is taken to be brought back, at 33 ms.
    takenOff(0.016);
    video.land();
    expect(video.seeks.map(seconds => +seconds.toFixed(3))).toEqual([0.016, 0.056, 0.016]);
    // That frame, still on its way out: 17 ms after the moment asked for, and not its frame.
    video.show(0.0333);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    video.show(0);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks.map(seconds => +seconds.toFixed(3))).toEqual([0.016, 0.056, 0.016]);
  });

  it('does not take the frame of where it was a moment ago for the frame of where it is sent, where that one began after', () => {
    // Paused 50 ms in, on the frame that began at 33, and sent back to 16 ms: the frame it leaves is still on its way out.
    video.currentTime = 0.05;
    video.seeks.length = 0;
    media.currentTime = 0.016;
    video.show(0.0333);
    video.land();
    expect(video.waiting).toBe(1);
    const told = landed;
    video.show(0);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0.016]);
  });

  it('does not take the frame an earlier seek was still owed for the frame of a seek made further on meanwhile', () => {
    // Sent to nought, and the frame of nought not out; then sent 40 ms on, where the frame that began at 33 is on.
    video.currentTime = 2;
    video.seeks.length = 0;
    media.currentTime = 0;
    video.land();
    media.currentTime = 0.04;
    // The frame of nought comes out now, late. It began by the earlier place, and is not taken for this one's.
    video.show(0);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    video.show(0.0333);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0, 0.04]);
  });

  it('takes that frame for the seek further on once the element has been taken off and back, where it is still the frame on', () => {
    // The same in slower footage, whose frame at nought is still on 40 ms later: no other frame comes.
    video.currentTime = 2;
    video.seeks.length = 0;
    media.currentTime = 0;
    video.land();
    media.currentTime = 0.04;
    video.show(0);
    expect(video.waiting).toBe(1);
    video.land();
    vi.advanceTimersByTime(400);
    expect(video.seeks.map(seconds => +seconds.toFixed(2))).toEqual([0, 0.04, 0.08]);
    video.land();
    expect(video.seeks.map(seconds => +seconds.toFixed(2))).toEqual([0, 0.04, 0.08, 0.04]);
    video.land();
    const told = landed;
    video.show(0);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks.map(seconds => +seconds.toFixed(2))).toEqual([0, 0.04, 0.08, 0.04]);
  });

  /** Sent a little past one second, where the frame that began at one second is on, then back to half a second, and no frame out for either. */
  function owedTwo(): void {
    video.currentTime = 3;
    video.seeks.length = 0;
    media.currentTime = 1.01;
    video.land();
    media.currentTime = 0.5;
    video.land();
  }

  it('does not take the frame a seek two back was still owed for the frame of a seek made further on, where the seek between went back', () => {
    owedTwo();
    media.currentTime = 1.12;
    // The frame of the first place comes out now, two seeks late. It began after the place before this one
    // and inside what a frame of this one is held to, and it is not this one's all the same.
    video.show(1);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    video.show(1.1);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([1.01, 0.5, 1.12]);
  });

  it('does not take that frame for a seek made while the element is a frame off for the seek between', () => {
    owedTwo();
    // No frame of half a second: a frame off, on the way back...
    vi.advanceTimersByTime(400);
    expect(video.seeks).toEqual([1.01, 0.5, 0.54]);
    // ...when it is sent on.
    media.currentTime = 1.12;
    video.show(1);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    video.show(1.1);
    expect(landed).toBe(told + 1);
  });

  it('does not take that frame for a seek made once the element is back from a frame off, with still no frame out', () => {
    owedTwo();
    vi.advanceTimersByTime(400);
    video.land();
    expect(video.seeks).toEqual([1.01, 0.5, 0.54, 0.5]);
    media.currentTime = 1.12;
    video.show(1);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    video.show(1.1);
    expect(landed).toBe(told + 1);
  });

  it('takes the first frame the footage has for a moment before it, and no frame after that one', () => {
    // Footage that begins 23 ms after its clock's nought, sent to nought: its first frame is what is on.
    video.begins = 0.023;
    video.currentTime = 2;
    video.seeks.length = 0;
    media.currentTime = 0;
    // The second frame, from where it was: not the frame of the start.
    video.show(0.0563);
    expect(video.waiting).toBe(1);
    video.show(0.023);
    video.land();
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([0]);
  });

  it('takes a frame for the first the footage has only where it begins where the footage does', () => {
    // Said to begin 50 ms in, and sent to 16 ms, taken off and back. The frame that began at 33 ms is on its
    // way out from where it was taken to: it began before the footage is said to, so it is not its first.
    video.begins = 0.05;
    takenOff(0.016);
    video.land();
    video.show(0.0333);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    video.show(0.05);
    expect(landed).toBe(told + 1);
  });

  it('does not take a stretch loaded from further in for where the footage begins', () => {
    // Loaded from 1250 ms on - sent into the middle, the start let go of - and sent to 1220 ms, where the
    // frame that began at 1200 is on.
    video.begins = 1.25;
    video.currentTime = 3;
    video.seeks.length = 0;
    media.currentTime = 1.22;
    // The frame a frame further on, on its way out from where the element was: it began after the moment
    // asked for, and before the stretch does, the first of nothing.
    video.show(1.2333);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    video.show(1.2);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([1.22]);
  });

  it('does not take the frame it was taken back to, at the end of its footage, for the frame of where it was sent', () => {
    video.duration = 4;
    takenOff(3.99);
    video.land();
    expect(video.seeks.map(seconds => +seconds.toFixed(2))).toEqual([3.99, 3.95, 3.99]);
    // The frame of a frame before, still on its way out: it began by the place the element was taken to.
    video.show(3.9333);
    expect(video.waiting).toBe(1);
    video.land();
    const told = landed;
    // The one owed began after that.
    video.show(3.9667);
    expect(landed).toBe(told + 1);
    vi.advanceTimersByTime(5000);
    expect(video.seeks.map(seconds => +seconds.toFixed(2))).toEqual([3.99, 3.95, 3.99]);
  });

  it('asks nothing again of an element that has been moved on, or that cannot say when a frame is out', () => {
    media.currentTime = 1;
    video.land();
    // Moved by something else meanwhile.
    video.currentTime = 4;
    vi.advanceTimersByTime(5000);
    expect(video.seeks).toEqual([1, 4]);

    const plain = new FakeVideo();
    (plain as unknown as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback = undefined;
    const other = new ClipMedia(plain as unknown as HTMLVideoElement);
    other.currentTime = 1;
    plain.land();
    vi.advanceTimersByTime(5000);
    expect(plain.seeks).toEqual([1]);
    other.dispose();
  });
});

/*
 * The same, through the player: a scrub is the player asking where its element is and sending it where the
 * playhead has gone, unless it is there already. An element a frame off on its way back said it was a frame
 * off, so a scrub to that very place was taken for done, and the way back then put the element, and the
 * picture, back where the older seek had sent it - under a playhead that had moved on.
 */
describe('PreviewPlayer, a scrub made while its element is a frame off', () => {
  let store: EditorStore;
  let base: FakeVideo;
  let video: ClipMedia;
  let partner: ClipMedia;
  let player: PreviewPlayer;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new EditorStore(resolveEditorHost());
    const m: EditManifest = { ...emptyManifest(), clips: [defaultClipEdit('a', 10_000)] };
    m.output = { width: 720, height: 1280, fps: 30 };
    store.load([{ key: 'a', fileName: 'a.mp4', playbackUrl: 'https://example.test/a.mp4' }], new Map([['a', 10_000]]), m);
    base = new FakeVideo();
    video = new ClipMedia(base as unknown as HTMLVideoElement);
    partner = new ClipMedia(new FakeVideo() as unknown as HTMLVideoElement);
    // As the compositor does: a landed seek is drawn.
    video.addEventListener('seeked', () => video.shown());
    player = new PreviewPlayer(store, { video, partner, music: document.createElement('audio'), voice: document.createElement('audio'), extraLayers: () => [] });
    // The clip put on the element, and the element parked on its first frame.
    player.start();
    base.dispatchEvent(new Event('loadedmetadata'));
    base.land();
    base.show();
  });

  afterEach(() => {
    player.destroy();
    video.dispose();
    partner.dispose();
    vi.useRealTimers();
  });

  it('leaves the element, and so the picture, where the scrub sent it', () => {
    player.seek(2000);
    base.land();
    expect(base.seeks.at(-1)).toBe(2);
    // No frame of there comes out: the element is taken a frame off, to be brought back.
    vi.advanceTimersByTime(400);
    expect(base.seeks.at(-1)).toBe(2.04);
    const before = base.seeks.length;
    // Scrubbed, meanwhile, to the very place the element stands.
    player.seek(2040);
    expect(store.playheadMs.value).toBe(2040);
    for (let i = 0; i < 30; i++) {
      base.land();
      vi.advanceTimersByTime(1000);
    }
    // Sent there by the scrub, and never back to where the seek before it had sent it.
    expect(base.seeks[before]).toBe(2.04);
    expect(base.seeks.slice(before)).not.toContain(2);
    expect(base.currentTime).toBe(2.04);
    expect(store.playheadMs.value).toBe(2040);
  });

  it('brings the element back where nothing has been asked of it meanwhile', () => {
    player.seek(2000);
    base.land();
    vi.advanceTimersByTime(400);
    expect(base.seeks.at(-1)).toBe(2.04);
    base.land();
    expect(base.seeks.at(-1)).toBe(2);
    base.land();
    base.show(1.9833);
    vi.advanceTimersByTime(5000);
    expect(base.currentTime).toBe(2);
    expect(store.playheadMs.value).toBe(2000);
  });
});
