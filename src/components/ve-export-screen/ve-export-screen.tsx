import { Component, Element, Event, type EventEmitter, Host, Listen, Method, Prop, Watch } from '@stencil/core';
import { effect } from '@preact/signals-core';

import type { EditorContext } from '../../bridge/editor-context';
import { debugWarn } from '../../host/debug';
import type { EditorCutout, EditorInsets, ExportHandOver } from '../../host/host.types';
import { RingPicture } from '../ve-editor/export-ring-picture';
import { ExportShow } from '../ve-editor/export-show';
import { dripOrder, postDripKinds, wantsLightShow } from '../ve-editor/export-show-model';

/**
 * The editor's export screen for a video built outside `ve-editor`: a template studio whose Make
 * video renders the post it plays, say. The same show the editor's Next opens - the light round the
 * phone's own camera, the drop that becomes the ring, the post's timeline dripping into it as the
 * figure climbs, Cancel, and the ticked disc it ends on - drawn by the same [ExportShow], with the
 * post playing in the ring as the editor's does ([RingPicture]).
 *
 * The host runs the render and says how far it has got ([progress]). It places this element over
 * its own screen as the render starts and takes it away once it is over:
 *
 * - done: [complete] floods and ticks the ring and resolves at the hand-over with where the disc
 *   is, which a host whose next screen shows the video passes on as `VideoEditorResult.handOver`;
 * - called off: Cancel emits [veExportCancel] and nothing else. The host stops its render and calls
 *   [cancel], which folds the screen away and resolves once its own screen is in view again;
 * - failed: the host takes the element away at once, as the editor takes its screen away for the
 *   question it asks.
 *
 * The post plays in the ring from the top, round again, with nothing heard, while the host's own
 * preview stands still where it was ([EditorStore.heldAtMs]); the playhead goes back where it was
 * once the screen is done with. Less motion asked for, or a device short of memory
 * ([wantsLightShow]), keeps a still in the ring instead.
 */
@Component({
  tag: 've-export-screen',
  styleUrl: 've-export-screen.css',
  shadow: true,
})
export class VeExportScreen {
  @Element() el!: HTMLElement;

  /** The editing core whose post is being built: what drips, what the ring plays, and the host's platform. */
  @Prop() ctx!: EditorContext;

  /** The preview the post plays in under the screen, whose picture the ring shows. None leaves the ring dark. */
  @Prop() preview?: HTMLVePreviewElement;

  /** How far the video is built, 0..1. */
  @Prop() progress = 0;

  /** Cancel was pressed. The host stops its render and calls [cancel], which folds the screen away. */
  @Event() veExportCancel!: EventEmitter<void>;

  private show?: ExportShow;
  private screen?: HTMLElement;
  private canvas?: HTMLCanvasElement;
  private words?: HTMLElement;
  /** Set once the screen has started to end, done or called off: nothing calls it off after that. */
  private ending = false;
  private gone = false;
  private lightShow = false;
  private cutouts: readonly EditorCutout[] = [];
  /** The post playing in the ring; see [playInRing]. */
  private ringPlay: { readonly from: number; readonly stop: () => void; readonly late: boolean } | null = null;

  @Watch('progress')
  onProgress(progress: number): void {
    this.show?.setProgress(progress);
  }

  @Listen('resize', { target: 'window' })
  onResize(): void {
    this.show?.measure();
    void this.measureInsets();
    void this.measureCutouts();
  }

  async componentDidLoad(): Promise<void> {
    this.words?.focus({ preventScroll: true });
    // Asked first, and quickly: the light show is a choice the show is built with ([wantsLightShow]).
    await Promise.race([this.measureMemory(), new Promise(resolve => setTimeout(resolve, MEMORY_WAIT_MS))]);
    if (this.gone) return;
    void this.measureInsets();
    this.playInRing();
    this.startShow();
  }

  disconnectedCallback(): void {
    this.gone = true;
    this.show?.destroy();
    this.show = undefined;
    this.stopRingPlay();
  }

  /**
   * The video is done: once what is falling has landed, the ring floods and ticks, and this resolves
   * at the hand-over with where the ticked disc is in the viewport. Null when the screen drew nothing
   * to hand over from, or was already ending.
   */
  @Method()
  async complete(): Promise<ExportHandOver | null> {
    if (this.ending || !this.show) return null;
    this.ending = true;
    const show = this.show;
    await show.complete();
    if (this.gone) return null;
    const handOver = show.handOver();
    this.stopRingPlay();
    return handOver;
  }

  /**
   * Called off: the ring folds, bursts and flies home, and the screen lifts. Resolves once the host's
   * own screen is in view again, which is when the host takes the element away. Nothing once the
   * screen has started to end.
   */
  @Method()
  async cancel(): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    // The post plays on in the ring as it folds, and stops once the screen has lifted.
    await this.show?.cancel();
    this.stopRingPlay();
  }

  private readonly keepScreen = (el?: HTMLElement) => {
    this.screen = el;
  };
  private readonly keepCanvas = (el?: HTMLElement) => {
    this.canvas = el as HTMLCanvasElement | undefined;
  };
  private readonly keepWords = (el?: HTMLElement) => {
    this.words = el;
  };

  private readonly onCancelTap = (): void => {
    if (!this.ending) this.veExportCancel.emit();
  };

  private startShow(): void {
    if (this.show || !this.screen || !this.canvas) return;
    const show = new ExportShow(
      { screen: this.screen, canvas: this.canvas },
      { title: EXPORT_TITLE, hint: EXPORT_HINT },
      // The drops are what the post has on its timeline, so a post with no music drips no note.
      {
        reducedMotion: reducedMotion(),
        cutouts: this.cutouts,
        order: dripOrder(postDripKinds(this.ctx.store.manifest.peek())),
        ...(this.lightShow ? { maxScale: 1 } : {}),
      },
    );
    this.show = show;
    show.setProgress(this.progress);
    show.start();
    // Asked as the show starts: an answer that differs from the stand-in moves the light within the first frames.
    void this.measureCutouts();
    void this.pictureForRing(show);
  }

  /**
   * Plays the post for the ring: from the top, in silence, and round again whenever it reaches the
   * end, while the host's preview is held where it was ([EditorStore.heldAtMs]). A still instead for
   * less motion and for the light show.
   */
  private playInRing(): void {
    if (this.ringPlay || reducedMotion() || this.lightShow) return;
    const store = this.ctx.store;
    const from = store.playheadMs.value;
    store.heldAtMs.value = from;
    store.seek(0);
    store.play();
    const stop = effect(() => {
      if (store.playing.value || !this.ringPlay) return;
      // Stopped at the end, not paused part way (a clip still loading pauses it too).
      if (store.playheadMs.peek() < store.totalMs.peek() - 250) return;
      queueMicrotask(() => {
        if (this.ringPlay && !store.playing.peek()) store.play();
      });
    });
    this.ringPlay = { from, stop, late: !store.hasPlayer };
  }

  /** Stops the ring's playing and puts the playhead back where it was, and lets the host's preview go. */
  private stopRingPlay(): void {
    const ring = this.ringPlay;
    if (!ring) return;
    this.ringPlay = null;
    ring.stop();
    const store = this.ctx.store;
    store.pause();
    store.seek(ring.from);
    store.heldAtMs.value = null;
  }

  /**
   * The ring's picture: the preview's own canvas with the post's layers put back on it, drawn again
   * on every frame while the post plays for the ring, or once as a still. A preview still setting
   * itself up is waited for, a frame at a time, about as long as the ring takes to open.
   */
  private async pictureForRing(show: ExportShow): Promise<void> {
    const until = performance.now() + RING_PICTURE_WAIT_MS;
    let picture = await this.preview?.picture().catch(() => null);
    while (!picture && this.show === show && performance.now() < until) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      picture = await this.preview?.picture().catch(() => null);
    }
    if (!picture || this.show !== show || !(picture.width > 0) || !(picture.height > 0)) return;
    const store = this.ctx.store;
    const post = new RingPicture(store, picture);
    const ring = this.ringPlay;
    if (ring) {
      show.setPicture(post.canvas, null, () => post.draw(store.playheadMs.peek()));
      if (ring.late && !store.playing.peek()) store.play();
      return;
    }
    await post.ready();
    if (this.show !== show) return;
    post.draw(store.playheadMs.peek());
    show.setPicture(post.canvas, { width: post.canvas.width, height: post.canvas.height });
  }

  /** What the bars cover, as the editor measures it, for the island and the Cancel button. */
  private async measureInsets(): Promise<void> {
    const measure = this.ctx.store.host.platform.measureInsets;
    if (!measure) return;
    try {
      const insets: EditorInsets = await measure();
      if (this.gone) return;
      this.el.style.setProperty('--ve-safe-top', `${Math.ceil(Math.max(0, insets.top))}px`);
      this.el.style.setProperty('--ve-safe-bottom', `${Math.ceil(Math.max(0, insets.bottom))}px`);
      this.show?.measure();
    } catch (error) {
      debugWarn('[ve-export-screen] measureInsets failed', error);
    }
  }

  /** Where the phone's camera is cut out of the screen, for the light to run round ([ExportShow.setCutouts]). */
  private async measureCutouts(): Promise<void> {
    const measure = this.ctx.store.host.platform.measureCutouts;
    if (!measure) return;
    try {
      const cutouts = await measure();
      if (this.gone) return;
      this.cutouts = Array.isArray(cutouts) ? cutouts : [];
      this.show?.setCutouts(this.cutouts);
    } catch (error) {
      debugWarn('[ve-export-screen] measureCutouts failed', error);
    }
  }

  /** Whether the device is short of memory for the whole show ([wantsLightShow]). Answered once a page. */
  private async measureMemory(): Promise<void> {
    const measure = this.ctx.store.host.platform.measureMemory;
    if (!measure) return;
    try {
      memoryAnswer ??= measure();
      this.lightShow = wantsLightShow(await memoryAnswer);
    } catch (error) {
      memoryAnswer = undefined;
      debugWarn('[ve-export-screen] measureMemory failed', error);
    }
  }

  render() {
    const percent = Math.round(Math.min(1, Math.max(0, this.progress || 0)) * 100);
    return (
      <Host>
        <div class="screen" ref={this.keepScreen}>
          <canvas class="show" aria-hidden="true" ref={this.keepCanvas}></canvas>

          {/* The show draws the words and the figure; this is the same progress for a screen reader. */}
          <div
            class="words"
            tabindex="-1"
            role="progressbar"
            aria-label={EXPORT_TITLE}
            aria-describedby="hint"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={String(percent)}
            ref={this.keepWords}
          >
            <p id="hint" class="hint">
              {EXPORT_HINT}
            </p>
          </div>

          <button type="button" class="cancel" onClick={this.onCancelTap}>
            Cancel
          </button>
        </div>
      </Host>
    );
  }
}

/** The editor's own words, so a video built here reads as one built there. */
const EXPORT_TITLE = 'Exporting video...';
const EXPORT_HINT = 'Stay on this screen until your video is ready';

/** How long the ring waits for a preview still setting itself up to have a picture: about as long as it takes to open. */
const RING_PICTURE_WAIT_MS = 2500;

/** How long the show waits on the memory answer before starting as the whole show. */
const MEMORY_WAIT_MS = 400;

/** The device's memory, asked once a page: it does not change while the page lives. */
let memoryAnswer: Promise<number | null> | undefined;

/** Whether the customer has asked for less motion: the ring then plays nothing. */
function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}
