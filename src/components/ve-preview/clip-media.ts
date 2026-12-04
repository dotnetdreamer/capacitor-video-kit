import { PICTURE_SOURCE_MS } from '../../editor';
import { debugWarn } from '../../host/debug';
import type { LayerSource } from '../../video-composer/web/painter';
import type { DecodedPicture } from '../../web-runtime/picture';
import { SEEK_EPSILON_S } from './preview-media';
import { PreviewPictures, type PictureHold } from './preview-pictures';

/**
 * What one layer of the preview plays a clip on: its `<video>` element for a video, or a picture held
 * on a clock for a picture.
 *
 * WHY ONE OBJECT FOR BOTH. Everything in the preview is built on the `<video>` element. The base
 * track's two elements take turns being the CLOCK - the thing the playhead is read off - and the
 * SPARE, parked on the next clip so a cut costs no load; a transition's outgoing side is the spare
 * playing its tail; every extra layer has an element of its own that follows the clock; and the
 * compositor draws whatever those elements are showing. A picture on the timeline has to take part
 * in every one of those - be the clock through its own segment, sit on the spare ahead of its cut,
 * be the tail of a transition out of it - and teaching each of them a second kind of thing would be
 * teaching the whole player twice.
 *
 * So a picture is made to BE a clip on the same terms: [StillPicture] has a `currentTime` that runs
 * off the wall clock while it plays and stands still while it is paused, fires `seeked` after a seek
 * and `loadedmetadata` once it has decoded, and reports the picture's size as `videoWidth` and
 * `videoHeight`. The player seeks it, starts it, swaps it and reads the time off it exactly as it
 * does a video, and the schedule of cuts and transitions carries on as written.
 *
 * This object is the slot both of them live in. It answers with whichever is LIVE and forwards only
 * the live one's events, so the player and the compositor hold one thing per layer and never see the
 * switch. [showPicture] is the switch, and it is thrown by whoever points the slot at a new source,
 * immediately before the `src` - the one moment it is known which kind is coming.
 *
 * Only the members the preview reads are here. It is not an `HTMLVideoElement` and does not pretend
 * to be one to anything else.
 */

/**
 * The events that are forwarded, which is every one the preview listens for. An event outside this
 * list is not an event anything here waits on, and forwarding it would only cost a dispatch.
 */
const FORWARDED = [
  'loadedmetadata',
  'loadeddata',
  'canplay',
  'canplaythrough',
  'play',
  'playing',
  'pause',
  'seeking',
  'seeked',
  'ended',
  'timeupdate',
  'error',
  'resize',
  'ratechange',
] as const;

/** `readyState` values, spelled as the media element spells them. */
const HAVE_NOTHING = 0;
const HAVE_ENOUGH_DATA = 4;

/** How often a running picture says `timeupdate`, which is what a `<video>` does about as often. */
const TIMEUPDATE_MS = 250;

/**
 * How long a paused element is given, once a seek has landed, to say the frame it was sent to is out
 * before it is sent there again ([ClipMedia.owe]). On the iOS 26.5 simulator the frame of a seek that
 * was going to be shown was out 15 to 30 ms after the seek was made.
 */
const SHOWN_WAIT_MS = 250;

/** How long a seek is given to say it has landed before the same wait starts without it. */
const SEEK_LANDS_MS = 1000;

/** How many times a paused element is taken a frame off and back to where its clock already is, at the most. */
const SHOWN_ASKS = 3;

/** How far off it is taken on the way: about a frame of ordinary footage, so the picture all but stands still. */
const SHOWN_NUDGE_S = 0.04;

/**
 * How long before the moment an element was sent to the frame it says it has shown may have begun, and
 * still be the frame of that moment: as long as a frame of slow footage lasts, since a seek shows the
 * frame that is on at that moment and that frame began before it.
 */
const SHOWN_BEHIND_S = 0.15;

/** How far a clock may round a moment and still mean it. */
const SHOWN_ROUND_S = 0.001;

/**
 * Whether the frame an element says it has shown, which began at moment `at` of its footage, is the frame
 * of `seconds`, where it was sent. `first` is the first moment the element has footage for, and `from`
 * where it was taken on the way, for one that has just been taken a frame off and brought back
 * ([ClipMedia.owe]).
 *
 * A frame that is on at a moment began at or before it, and no frame that began after it is that moment's
 * frame - not by a few milliseconds either. One that began just after can still be on its way out from
 * where the element was a moment ago: the frame after the one asked for, where the element was sent back
 * a frame, and above all the frame it was taken off to and brought back from, which is the neighbour of
 * the one owed. Taken for the answer, each left the screen a frame out and the element not asked again -
 * the last of them 16 ms into footage of 30 frames a second, where the frame owed begins at nought and
 * the one a frame further on at 33 ms, inside the 20 ms a frame used to be allowed to be early by. Chromium
 * says of every paused seek the moment its frame BEGAN (1200 ms for a seek to 1233, nought for one to 16),
 * so nothing is given up by holding a frame to it but the rounding of a clock.
 *
 * The one frame that begins after the moment asked for and is still its frame is the first the footage
 * has, asked for from before it: nothing begins sooner. It is known by beginning WHERE the footage does,
 * and not by beginning no later than that. `first` is where the first stretch the element has loaded
 * begins, which is where its footage begins only at the start of the file: so only where that is a little
 * after nought. Further in, it is a stretch loaded for a seek into the middle, or what is left once the
 * start has been let go of, and the frames before it are there all the same. Taken for the footage's
 * first moment wherever it lay just past the moment asked for, it let through any frame that began
 * between the two - the neighbour of the frame owed, at 1233 ms with the stretch beginning at 1250, and at
 * 16 ms with it beginning at 50, the very frame the rule above keeps out.
 *
 * Taken back instead of further on, as it is at the end of the footage, the frame it was taken to began
 * by then, and the one owed after it wherever the two are not one frame.
 */
function isFrameOf(at: number, seconds: number, first: number, from: number | undefined): boolean {
  if (at > seconds + SHOWN_ROUND_S) {
    // Began after the moment asked for: its frame only as the first the footage has.
    if (!(first > seconds && first <= SHOWN_BEHIND_S && Math.abs(at - first) <= SHOWN_ROUND_S)) return false;
  } else if (at < seconds - SHOWN_BEHIND_S) return false;
  return from === undefined || from > seconds || at > from + SHOWN_ROUND_S;
}

/**
 * How lately the compositor has to have drawn from a slot for the slot to count as on screen. A paused
 * preview draws when something changes and not on a clock, so this is a good deal longer than a frame.
 */
const ON_SCREEN_MS = 1000;

/**
 * A picture that plays like a clip: a still frame and a clock.
 *
 * The clock is the whole of it. `currentTime` is an anchor - where it was put - plus the wall time
 * since it was started, at the rate it was asked for; pausing folds the elapsed time into the anchor.
 * Its duration is the picture's whole source, [PICTURE_SOURCE_MS], so it never runs out under a
 * segment that is trimmed out of the middle of it (see `EditClip.image`).
 */
export class StillPicture extends EventTarget {
  /** The picture, once decoded: upright, and no bigger than the preview can show. */
  bitmap: ImageBitmap | HTMLCanvasElement | null = null;
  /** This picture's claim on [pictures], from its load until the next load or [clear]. */
  private held: PictureHold | null = null;
  videoWidth = 0;
  videoHeight = 0;
  readyState = HAVE_NOTHING;
  error: { code: number; message: string } | null = null;
  seeking = false;
  paused = true;
  /** Written by the player like a video's, and meaningless here: a picture has no sound. */
  muted = false;
  volume = 1;
  preservesPitch = true;
  readonly duration = PICTURE_SOURCE_MS / 1000;

  private url = '';
  private rate = 1;
  private anchorSeconds = 0;
  private anchorWallMs = 0;
  /** Bumped by every load and every seek, so one that is superseded says nothing when it lands. */
  private loadToken = 0;
  private seekToken = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;

  /**
   * Where the picture comes from: the preview's [PreviewPictures], shared with every other slot, so a
   * photo on screen in two places is decoded and uploaded once. One of its own, which keeps nothing
   * it is not holding, for a picture made on its own - the unit tests'.
   */
  constructor(private readonly pictures: PreviewPictures = new PreviewPictures(undefined, { keptBytes: 0 })) {
    super();
  }

  get src(): string {
    return this.url;
  }

  set src(url: string) {
    this.url = url;
  }

  get currentTime(): number {
    if (this.paused) return this.anchorSeconds;
    const elapsed = ((performance.now() - this.anchorWallMs) / 1000) * this.rate;
    return Math.min(this.duration, this.anchorSeconds + elapsed);
  }

  /**
   * A seek is instant - there is nothing to decode - but it is still ANSWERED like one, with
   * `seeked` a task later: the player arms its seek before it writes the time and waits for the
   * event, exactly as it does for a video, and an answer that arrived inside the write would land
   * before the player had finished asking.
   */
  set currentTime(seconds: number) {
    this.anchorSeconds = Math.min(this.duration, Math.max(0, Number.isFinite(seconds) ? seconds : 0));
    this.anchorWallMs = performance.now();
    this.seeking = true;
    const token = ++this.seekToken;
    this.fire('seeking');
    setTimeout(() => {
      if (token !== this.seekToken) return;
      this.seeking = false;
      this.fire('seeked');
      this.fire('timeupdate');
    }, 0);
  }

  get playbackRate(): number {
    return this.rate;
  }

  set playbackRate(rate: number) {
    if (!(rate > 0) || rate === this.rate) return;
    // The time run so far is folded in at the OLD rate before the new one applies.
    this.anchorSeconds = this.currentTime;
    this.anchorWallMs = performance.now();
    this.rate = rate;
    this.fire('ratechange');
  }

  get ended(): boolean {
    return this.currentTime >= this.duration;
  }

  /**
   * Decodes [src]; `loadedmetadata` and the rest follow once it has, or `error` if it cannot be.
   *
   * A picture another slot has already decoded, or one kept from a moment ago, is taken at once: it
   * is drawable from the next frame, which is the whole point of sharing it - a layer opening on it
   * is on screen from the first frame of its window. The events still come a turn later, as they
   * would for a decode, so whoever asked has finished asking before the answer lands.
   */
  load(): void {
    const token = ++this.loadToken;
    this.releaseBitmap();
    this.readyState = HAVE_NOTHING;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.error = null;
    const url = this.url;
    if (!url) return;
    const held = this.pictures.hold(url);
    this.held = held;
    const decoded = held.picture;
    if (decoded) {
      this.take(decoded);
      queueMicrotask(() => {
        if (token === this.loadToken) this.announce();
      });
      return;
    }
    held.ready.then(
      picture => {
        if (token !== this.loadToken) return;
        this.take(picture);
        this.announce();
      },
      (error: unknown) => {
        if (token !== this.loadToken) return;
        debugWarn('[ve-preview] picture could not be decoded', url, error);
        this.error = { code: 4, message: error instanceof Error ? error.message : String(error) };
        this.fire('error');
      },
    );
  }

  play(): Promise<void> {
    if (!this.paused) return Promise.resolve();
    this.anchorWallMs = performance.now();
    this.paused = false;
    this.fire('play');
    if (this.readyState >= HAVE_ENOUGH_DATA) this.fire('playing');
    this.ticker = setInterval(() => this.tick(), TIMEUPDATE_MS);
    return Promise.resolve();
  }

  pause(): void {
    if (this.paused) return;
    this.anchorSeconds = this.currentTime;
    this.paused = true;
    this.stopTicker();
    this.fire('pause');
  }

  /** `poster` and the rest mean nothing to a picture; `src` is the one attribute that does. */
  setAttribute(): void {
    /* Nothing to set. */
  }

  removeAttribute(name: string): void {
    if (name === 'src') this.url = '';
  }

  /** Let go of everything: stopped, no picture, nothing pending. Nothing is announced for it. */
  clear(): void {
    this.loadToken += 1;
    this.seekToken += 1;
    this.stopTicker();
    this.paused = true;
    this.seeking = false;
    this.anchorSeconds = 0;
    this.url = '';
    this.readyState = HAVE_NOTHING;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.error = null;
    this.releaseBitmap();
  }

  private tick(): void {
    if (this.paused) return;
    this.fire('timeupdate');
    if (this.ended) {
      this.anchorSeconds = this.duration;
      this.paused = true;
      this.stopTicker();
      this.fire('pause');
      this.fire('ended');
    }
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** The decoded picture, drawable from now on. */
  private take(picture: DecodedPicture): void {
    this.bitmap = picture.bitmap;
    this.videoWidth = picture.width;
    this.videoHeight = picture.height;
    this.readyState = HAVE_ENOUGH_DATA;
  }

  /** What a `<video>` says as its first frame arrives, in the order it says it. */
  private announce(): void {
    this.fire('loadedmetadata');
    this.fire('resize');
    this.fire('loadeddata');
    this.fire('canplay');
    this.fire('canplaythrough');
    if (!this.paused) this.fire('playing');
  }

  /** Gives the picture back to [pictures], which keeps it for the next slot or lets it go. */
  private releaseBitmap(): void {
    this.bitmap = null;
    this.held?.release();
    this.held = null;
  }

  private fire(type: string): void {
    this.dispatchEvent(new Event(type));
  }
}

/** One layer's media: its `<video>` element, and the picture that takes its place for a picture. */
export class ClipMedia extends EventTarget {
  readonly still: StillPicture;
  /** Which of the two is live: the picture, or the element. */
  private picture = false;
  private readonly unlisten: Array<() => void> = [];

  /**
   * The frame the element's last seek is still owed, and how to stop waiting for it; see [owe]. `late` is
   * the asking that was put off because nobody was drawing from the slot, kept for when somebody does.
   */
  private owed: { off: () => void; late?: () => void; drawn?: boolean } | null = null;

  /** Where the element was sent that it is still owed the frame of, while it is ([owed]): what a seek made meanwhile is told. */
  private owedAt: number | null = null;

  /**
   * Where it was sent before that, each time it was sent on while the frame of the place before had still
   * not come. Any of those frames may yet come out, late, and not only the last of them ([owe]). Emptied
   * with [owedAt]: when a frame is taken for the one owed, which says everything before it is done with,
   * and when the wait is given up.
   */
  private owedBefore: readonly number[] = [];

  /**
   * Set while the element is a frame off where it was sent, on its way there and back ([owe]): `seconds`
   * where it was sent, which is where it is SAID to be meanwhile; `to` where it has been taken; `asked` how
   * many times that makes; `before` where it had been sent earlier and never shown the frame of
   * ([owedBefore]). Null the rest of the time, when the element is where it reads.
   *
   * Nobody outside is to see the frame off. The player asks where an element is before it sends it
   * anywhere, and sends it nowhere that it already is. Told the frame off, it took a scrub to that very
   * place for done - and the way back then took the element, and the picture, to where the older seek had
   * sent it, under a playhead that had moved on. So the place read is the place it was sent
   * ([currentTime]), and anything that sends it anywhere meanwhile calls the way back off and is obeyed.
   */
  private away: { seconds: number; to: number; asked: number; before: readonly number[] } | null = null;

  /** When the compositor last drew from this slot; see [shown]. */
  private drawnAt = Number.NEGATIVE_INFINITY;

  /** `pictures` is the preview's, shared by every slot; see [StillPicture]. */
  constructor(
    readonly element: HTMLVideoElement,
    pictures?: PreviewPictures,
  ) {
    super();
    this.still = new StillPicture(pictures);
    for (const type of FORWARDED) {
      this.forward(element, type, () => !this.picture);
      this.forward(this.still, type, () => this.picture);
    }
  }

  /** Whether the slot is showing a picture now rather than its video element. */
  get isPicture(): boolean {
    return this.picture;
  }

  /**
   * Makes the picture or the element the live one, from the next `src` on.
   *
   * The one going quiet gives up what it holds: an element pointed away from a video hands its
   * decoder back - which is the scarcest thing a phone has, and the whole reason the preview keeps
   * so few elements - and a picture that stops being one lets its bitmap go. Neither says anything
   * about it, because nothing is listening to the one that is not live.
   */
  showPicture(picture: boolean): void {
    if (picture === this.picture) return;
    this.picture = picture;
    this.forgive();
    if (picture) {
      this.element.pause();
      this.element.removeAttribute('src');
      this.element.load();
    } else {
      this.still.clear();
    }
  }

  /** What the compositor draws: the element itself, or the picture once it has decoded. */
  get drawable(): LayerSource | null {
    return this.picture ? this.still.bitmap : this.element;
  }

  /**
   * [drawable], as the compositor takes it to draw a frame: which says the slot is on screen. A frame its
   * last seek is still owed, and that nobody was there to ask for when the wait ran out, is asked for now
   * ([owe]) - a turn later, so that nothing moves the element in the middle of the draw.
   */
  shown(): LayerSource | null {
    this.drawnAt = performance.now();
    const owed = this.owed;
    if (owed) {
      // Drawn from since the seek was made: on screen for this seek, however long the asking takes to come.
      owed.drawn = true;
      const late = owed.late;
      if (late) {
        delete owed.late;
        setTimeout(late, 0);
      }
    }
    return this.drawable;
  }

  get src(): string {
    return this.picture ? this.still.src : this.element.src;
  }

  set src(url: string) {
    this.forgive();
    if (this.picture) this.still.src = url;
    else this.element.src = url;
  }

  load(): void {
    this.forgive();
    if (this.picture) this.still.load();
    else this.element.load();
  }

  play(): Promise<void> {
    // Playing, an element shows its frames as they come: none is owed. One that was a frame off on its way
    // back is put back first, since where it was sent is where it is to play from.
    this.putBack();
    return this.picture ? this.still.play() : this.element.play();
  }

  pause(): void {
    if (this.picture) this.still.pause();
    else this.element.pause();
  }

  /** Where it is, as far as anybody outside is concerned: where it was sent, while it is a frame off that on its way back ([away]). */
  get currentTime(): number {
    return !this.picture && this.away ? this.away.seconds : this.live.currentTime;
  }

  set currentTime(seconds: number) {
    const away = this.picture ? null : this.away;
    if (away) {
      // Sent somewhere while it is a frame off: the newer word is the one kept. The way back is called off
      // and the element sent where it is now asked to be - even where that is where it happens to stand,
      // which it does only as a step on the way back. Asked to be where it was already said to be, that IS
      // the way back, made now, and counted as one.
      this.forgive();
      this.element.currentTime = seconds;
      if (Math.abs(away.seconds - seconds) > SEEK_EPSILON_S) this.owe(seconds, 0, undefined, [...away.before, away.seconds]);
      else this.owe(seconds, away.asked + 1, away.to, away.before);
      return;
    }
    const was = this.live.currentTime;
    // The frames of where it was sent before, where they have still not come: any may yet, after this.
    const pending = this.picture || this.owedAt === null ? [] : [...this.owedBefore, this.owedAt];
    this.live.currentTime = seconds;
    // A write that leaves the clock where it is has no new frame to show, and none is waited for: the
    // player makes such writes on purpose, and each would be asked again for a frame that cannot come.
    // Whatever the write before it is still owed, it still is.
    if (!this.picture && Math.abs(was - seconds) > SEEK_EPSILON_S) this.owe(seconds, 0, undefined, pending);
  }

  /**
   * The frame a seek of the element is owed, waited for, and asked for again where it does not come.
   *
   * A paused element sent somewhere says `seeked` and reads the new time, and that is all the preview
   * had to go on. On WebKit it is not the whole of it: now and then the clock moves and the picture does
   * not. The element goes on showing the frame it was paused on, to the screen and to `drawImage` alike,
   * for as long as it is left alone. Measured on the iOS 26.5 simulator, with the editor's own player: of
   * eight paused seeks one was left like that, and it was exactly the one after which the element's
   * frame callback never came; after the other seven it came within 15 to 30 ms. It was found in the
   * packaged app, where a track that had just landed played back once and went back to the frame it was
   * drawn on: the playhead said 00:00, the sticker and the track's box were drawn where the face is at
   * 00:00, and the picture under them was the last frame played - the next shot.
   *
   * So the frame callback is the element's word that the frame is out, and a paused seek is not over
   * until it has come - for THAT frame: the callback says which moment of the footage it showed, and in
   * the packaged app the one that came 15 ms after a seek back to the start was the frame two and a half
   * seconds in, the last one played, still on its way out. Taken for the answer, it left the screen on
   * that frame for good; one of somewhere else is waited past. Where it comes only after `seeked`,
   * whoever draws on `seeked` has drawn the frame before it, and is told once more. Where it has not
   * come [SHOWN_WAIT_MS] after the seek landed, the element is taken a frame off and back, [SHOWN_ASKS]
   * times at the most: what a scrub does, which is what put the picture right by hand - in the packaged
   * app, and six times in six with the editor's own player before any of this was here. Writing the SAME
   * time again is not enough: an element left stale stayed stale through five such writes, which WebKit
   * can answer without putting a frame out at all. Nothing is asked of an element that is playing, that
   * has since been moved, that is on a page nobody can see (no frame comes out of one), or that has no
   * frame callback to ask: those draw as they always did. And nothing is asked of a slot the compositor
   * is not drawing from ([shown]) until it does: a layer made ready ahead of its window is paused on its
   * opening frame with nobody looking, an element nobody looks at need not say a frame is out (desktop
   * WebKit's does not), and taking it off its frame would be the seek its start is spared.
   *
   * In Safari, asking for the callback as the seek is made is most of the cure by itself, as it is for
   * a source's first frame ([PreviewCanvas.followStart]): without it a seek made half a second after a
   * pause was left stale three times in three, and with it one paused seek in sixty had to be taken off
   * and back. The packaged app needs the rest more often. With a callback of any frame taken for the
   * answer, its screen was left on the frame last played after four play-backs of nine. And in the three
   * play-backs whose frames were written down as they came, the frame gone back to did not come out by
   * itself: in one it had not come twenty seconds on, and in two it came 14 and 19 ms after the element
   * had been taken off and put back.
   *
   * Two things the way off and back must never do, and did. It must not outlast a newer seek: while the
   * element is off, it is said to be where it was sent, and whatever sends it anywhere calls the way back
   * off ([away]). And the frame it was taken off to must not be taken for the frame owed once it is back:
   * `from` is where it was taken, and which frame is the one owed is told by it ([isFrameOf]).
   */
  private owe(seconds: number, asked: number, from?: number, before: readonly number[] = []): void {
    this.forgive();
    const element = this.element as HTMLVideoElement & FrameAware;
    if (typeof element.requestVideoFrameCallback !== 'function' || !element.currentSrc) return;
    this.owedAt = seconds;
    this.owedBefore = before;
    // Sent further on while the frame of where it was sent before had still not come: that frame can
    // come out now, late, and it began by where the element was - so by here too, and inside what a
    // frame of here is held to. It is the frame of here only where no other begins in between, which
    // nothing says. So one that began by the earlier place is not taken on this first asking; the frame
    // that is, or the way off and back, answers instead. In Safari on the iOS 26.5 simulator, a scrub
    // 40 ms on, made while the frame of nought was still owed, was answered by the frame of nought 20 ms
    // later, and the frame that begins at 33 ms never came.
    //
    // By ANY earlier place, not the last alone. Sent to one second, back to half a second and on to a
    // little past one, with no frame out all the while, the frame of one second is the late one, and it
    // began after the place before this - which was all that was remembered - and inside what a frame of
    // here is held to. So every place whose frame has not come is carried along, through the way off and
    // back as well, until a frame is taken for the one owed.
    let stale: number | undefined;
    if (from === undefined) {
      // The latest of them this place is further on than: what began by that one began by the others too.
      for (const place of before) if (seconds > place + SEEK_EPSILON_S && (stale === undefined || place > stale)) stale = place;
    }
    let landed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => {
      if (this.owed !== owed) return;
      // Nobody is drawing from it: asked when somebody does, and the frame is still waited for meanwhile.
      // One that has been drawn from since this seek was made is on screen, whenever that was: a paused
      // preview draws once as the seek lands and not again, and a page that is busy runs this late. Held
      // to how lately it was drawn, a wait that ran three quarters of a second late found a slot nobody had
      // drawn from "lately", put the asking off until the next draw - and no draw came, with the picture
      // left on the frame last played.
      if (!owed.drawn && performance.now() - this.drawnAt > ON_SCREEN_MS) {
        owed.late = ask;
        return;
      }
      this.forgive();
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (asked >= SHOWN_ASKS || this.picture || !element.paused || hidden) return;
      if (Math.abs(element.currentTime - seconds) > SEEK_EPSILON_S) return;
      // A frame off - back from the end, where there is no frame further on - and back once that has landed.
      const end = element.duration > 0 ? element.duration : Infinity;
      const to = Math.max(0, seconds + SHOWN_NUDGE_S < end ? seconds + SHOWN_NUDGE_S : seconds - SHOWN_NUDGE_S);
      // Footage too short to have a frame off in either direction.
      if (Math.abs(to - seconds) <= SEEK_EPSILON_S) return;
      let wait: ReturnType<typeof setTimeout> | undefined;
      const back = (): void => {
        if (this.owed !== trip) return;
        this.forgive();
        if (this.picture || !element.paused) return;
        element.currentTime = seconds;
        this.owe(seconds, asked + 1, to, before);
      };
      const trip = {
        off: (): void => {
          clearTimeout(wait);
          element.removeEventListener('seeked', back);
        },
      };
      element.addEventListener('seeked', back);
      wait = setTimeout(back, SEEK_LANDS_MS);
      this.owed = trip;
      // Said to be where it was sent for as long as it is off it ([away]).
      this.away = { seconds, to, asked, before };
      element.currentTime = to;
    };
    const onLanded = (): void => {
      if (landed) return;
      landed = true;
      clearTimeout(timer);
      timer = setTimeout(ask, SHOWN_WAIT_MS);
    };
    let frame = 0;
    const watch = (): void => {
      frame = element.requestVideoFrameCallback!((_now, shown) => {
        if (this.owed !== owed) return;
        // A frame, but of somewhere else: the last one it played, still on its way out as the seek was
        // made. Taken for the answer, that is the picture the screen was left on. The one owed is still owed.
        const at = shown?.mediaTime;
        if (
          typeof at === 'number' &&
          (!isFrameOf(at, seconds, element.buffered?.length ? element.buffered.start(0) : 0, from) || (stale !== undefined && at <= stale + SHOWN_ROUND_S))
        ) {
          watch();
          return;
        }
        this.forgive();
        // Out only after the seek said it had landed: what was drawn on `seeked` was the frame before it.
        if (landed) this.dispatchEvent(new Event('seeked'));
      });
    };
    watch();
    element.addEventListener('seeked', onLanded);
    timer = setTimeout(onLanded, SEEK_LANDS_MS);
    const owed: { off: () => void; late?: () => void; drawn?: boolean } = {
      off: (): void => {
        clearTimeout(timer);
        element.removeEventListener('seeked', onLanded);
        element.cancelVideoFrameCallback?.(frame);
      },
    };
    this.owed = owed;
  }

  /**
   * Stops waiting for the frame a seek was owed: another seek, a play or another source has overtaken it.
   * An element that was a frame off on its way back is left where it stands - whoever overtook it says
   * where it goes next, or [putBack] is what was wanted.
   */
  private forgive(): void {
    this.owed?.off();
    this.owed = null;
    this.owedAt = null;
    this.owedBefore = [];
    this.away = null;
  }

  /** [forgive], for what goes on using the element where it is said to be: one that was a frame off is put back there first. */
  private putBack(): void {
    const away = this.picture ? null : this.away;
    this.forgive();
    if (away) this.element.currentTime = away.seconds;
  }

  get playbackRate(): number {
    return this.live.playbackRate;
  }

  set playbackRate(rate: number) {
    this.live.playbackRate = rate;
  }

  get muted(): boolean {
    return this.live.muted;
  }

  set muted(muted: boolean) {
    this.live.muted = muted;
  }

  get volume(): number {
    return this.live.volume;
  }

  set volume(volume: number) {
    this.live.volume = volume;
  }

  get preservesPitch(): boolean {
    return this.picture ? this.still.preservesPitch : ((this.element as PitchAware).preservesPitch ?? true);
  }

  set preservesPitch(keep: boolean) {
    if (this.picture) this.still.preservesPitch = keep;
    else (this.element as PitchAware).preservesPitch = keep;
  }

  get paused(): boolean {
    return this.live.paused;
  }

  get ended(): boolean {
    return this.live.ended;
  }

  get seeking(): boolean {
    return this.live.seeking;
  }

  get readyState(): number {
    return this.live.readyState;
  }

  get videoWidth(): number {
    return this.live.videoWidth;
  }

  get videoHeight(): number {
    return this.live.videoHeight;
  }

  get duration(): number {
    return this.live.duration;
  }

  get error(): { code: number; message: string } | MediaError | null {
    return this.live.error;
  }

  /** `poster` is the element's alone: it is what a paused `<video>` shows, and a picture shows itself. */
  setAttribute(name: string, value: string): void {
    this.element.setAttribute(name, value);
  }

  /** Removing `src` strips BOTH, which is how a slot is emptied on the way out. */
  removeAttribute(name: string): void {
    if (name === 'src') this.forgive();
    this.element.removeAttribute(name);
    this.still.removeAttribute(name);
  }

  /** Stops forwarding and lets the picture go. The element is the component's, and stays. */
  dispose(): void {
    this.putBack();
    for (const off of this.unlisten) off();
    this.unlisten.length = 0;
    this.still.clear();
  }

  private get live(): HTMLVideoElement | StillPicture {
    return this.picture ? this.still : this.element;
  }

  private forward(source: EventTarget, type: string, live: () => boolean): void {
    const handler = () => {
      if (live()) this.dispatchEvent(new Event(type));
    };
    source.addEventListener(type, handler);
    this.unlisten.push(() => source.removeEventListener(type, handler));
  }
}

interface PitchAware {
  preservesPitch?: boolean;
}

/** The element's own word that a frame has been shown, and of which moment of its footage, where it has one. */
interface FrameAware {
  requestVideoFrameCallback?: (done: (now: number, shown?: { mediaTime?: number }) => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
}
