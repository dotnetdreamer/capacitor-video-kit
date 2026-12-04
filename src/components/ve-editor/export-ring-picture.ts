import { compileLayerMotion, isNeutralMotion, overlayMotionAt, overlayWireWindow, type ComposeOverlayMotion, type EditOverlay } from '../../editor';
import type { EditorStore } from '../../state/editor-store';
import type { OverlayBitmap } from '../../state/editor.types';

/**
 * The post as the export screen's ring shows it: the preview's own picture, with every layer that is
 * on screen at that moment drawn over it, where its motion has it.
 *
 * The preview's picture holds the video layers only. Its text, stickers, photos and effects are
 * elements of their own laid over it - and they stand still while the post plays out of sight
 * ([EditorStore.heldAtMs]) - so here they are put back the way the render puts them: the bitmaps the
 * preview shows ([EditorStore.bitmaps]), which are the ones the render places, at the numbers
 * [toComposeSpec] sends, drawn as the web render's `Painter.paintOverlay` draws them - a layer that
 * follows somebody following them, by the same [compileLayerMotion].
 *
 * Two things the render does are left to the render, at the ring's size: a layer put behind the people
 * in the picture is drawn over them here, as there is no matte to put it behind, and a layer on a flat
 * surface is drawn upright where its motion has it, not in its perspective.
 */
export class RingPicture {
  /** What the ring draws: the size of the preview's picture, so a layer's fractions land as they do there. */
  readonly canvas = document.createElement('canvas');
  /** Each bitmap decoded once, by the key it was drawn for. */
  private readonly images = new Map<string, HTMLImageElement>();
  /** Each layer's motion, compiled once: the post does not change while it is being built. */
  private readonly motions = new WeakMap<EditOverlay, ComposeOverlayMotion | null>();

  constructor(
    private readonly store: EditorStore,
    private readonly picture: HTMLCanvasElement,
  ) {}

  /** Every bitmap the post has, decoded, so a still drawn after this has all of its layers on it. */
  async ready(): Promise<void> {
    const bitmaps = [...this.store.bitmaps.peek().values()];
    await Promise.all(bitmaps.map(bitmap => this.image(bitmap).decode().catch(() => undefined)));
  }

  /** Draws the post as it is at `ms`, on the output timeline, into [canvas]. */
  draw(ms: number): void {
    const picture = this.picture;
    const canvas = this.canvas;
    if (!(picture.width > 0) || !(picture.height > 0)) return;
    if (canvas.width !== picture.width) canvas.width = picture.width;
    if (canvas.height !== picture.height) canvas.height = picture.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(picture, 0, 0);

    const totalMs = Math.round(this.store.totalMs.peek());
    const bitmaps = this.store.bitmaps.peek();
    // Manifest order is drawing order, as it is in the render.
    for (const overlay of this.store.manifest.peek().overlays) {
      // Left out of the render, and so out of here: an empty text layer is only a placeholder in the
      // editor, and a layer that starts at the very end is never on screen.
      if (overlay.kind === 'text' && overlay.text.trim().length === 0) continue;
      if (overlay.startMs >= totalMs - 1) continue;
      const window = overlayWireWindow(overlay, totalMs);
      if (ms < window.startMs || ms >= window.endMs) continue;
      const bitmap = bitmaps.get(overlay.id);
      if (!bitmap || !(bitmap.frameW > 0) || !(bitmap.frameH > 0)) continue;
      const image = this.image(bitmap);
      // Still decoding: on from the next frame it is ready on.
      if (!image.complete || !(image.naturalWidth > 0)) continue;
      this.drawLayer(ctx, overlay, bitmap, image, window, ms);
    }
  }

  /**
   * One layer, exactly as `Painter.paintOverlay` and `paintMovingOverlay` place it: its centre, turned
   * by its angle, at its size - with its motion's numbers folded in, the centre moved, the turn added,
   * the size and the opacity multiplied. The bitmap's size is a fraction of the frame it was drawn
   * for, which is what lets it land on a picture of any pixel size.
   */
  private drawLayer(ctx: CanvasRenderingContext2D, overlay: EditOverlay, bitmap: OverlayBitmap, image: HTMLImageElement, window: { startMs: number; endMs: number }, ms: number): void {
    let motion = this.motions.get(overlay);
    if (motion === undefined) {
      motion = compileLayerMotion(overlay, this.store.trackScene.peek(), window);
      this.motions.set(overlay, motion);
    }
    const sample = overlayMotionAt(motion, ms);
    const moving = sample && !isNeutralMotion(sample) ? sample : null;
    // An effect covers the frame: its bitmap is the whole picture, so it is never moved or turned.
    const fullFrame = overlay.kind === 'effect';
    const width = ctx.canvas.width;
    const height = ctx.canvas.height;
    const grow = moving?.scale ?? 1;
    const w = (bitmap.wPx / bitmap.frameW) * width * grow;
    const h = (bitmap.hPx / bitmap.frameH) * height * grow;
    const alpha = Math.min(1, Math.max(0, overlay.opacity)) * (moving?.opacity ?? 1);
    if (!(alpha > 0) || !(w > 0) || !(h > 0)) return;
    ctx.save();
    ctx.globalAlpha = Math.min(1, alpha);
    ctx.translate(((fullFrame ? 0.5 : overlay.cx) + (moving?.x ?? 0)) * width, ((fullFrame ? 0.5 : overlay.cy) + (moving?.y ?? 0)) * height);
    // Clockwise for a positive angle in the canvas's own y-down space, which is what `rotationDeg` means.
    const degrees = (fullFrame ? 0 : overlay.rotationDeg) + (moving?.rotation ?? 0);
    if (degrees !== 0) ctx.rotate((degrees * Math.PI) / 180);
    ctx.drawImage(image, -w / 2, -h / 2, w, h);
    ctx.restore();
  }

  private image(bitmap: OverlayBitmap): HTMLImageElement {
    let image = this.images.get(bitmap.key);
    if (!image) {
      image = new Image();
      image.src = bitmap.png;
      this.images.set(bitmap.key, image);
    }
    return image;
  }
}
