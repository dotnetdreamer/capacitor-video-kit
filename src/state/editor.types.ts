import type { EditClip, FindMatteResult, FindSubjectsResult, ImageOverlay, MatteStage, MatteTrack, RasterisedOverlay, SubjectTrack } from '../editor';

/** What the customer has picked on the timeline or the preview. At most one thing at a time. */
export type EditorSelection =
  | { kind: 'clip'; id: string }
  | { kind: 'overlay'; id: string }
  | { kind: 'music' }
  | { kind: 'audio'; id: string }
  | { kind: 'voice'; id: string }
  | { kind: 'zoom'; id: string }
  | { kind: 'audioEffect'; id: string }
  | { kind: 'track'; id: string };

/**
 * The sheets that can slide up over the timeline and the toolbar. One at a time; opening one closes
 * whatever was open.
 */
export type EditorPanel =
  | 'text'
  | 'stickers'
  | 'effects'
  | 'filters'
  | 'adjust'
  | 'crop'
  | 'layout'
  | 'speed'
  | 'volume'
  | 'opacity'
  | 'voiceover'
  | 'sound'
  | 'quality'
  | 'transition'
  | 'zoom'
  | 'animation'
  | 'background'
  | 'audioEffects'
  | 'focus'
  | 'slip'
  | 'cutout'
  | 'track';

/**
 * What the bottom row shows when nothing more specific applies. `root` is the main tool list; the
 * others are the second-level rows a tool opens before anything is selected (TikTok's "Text" row
 * with Add text / Captions, for instance).
 */
export type ToolbarMode = 'root' | 'text';

/**
 * What a volume sheet is adjusting. The clips' own sound has no level of its own - the timeline's
 * speaker and the voiceover sheet turn it on and off - so it is not one of these.
 */
export type VolumeTarget = { kind: 'clip'; id: string } | { kind: 'music' } | { kind: 'audio'; id: string } | { kind: 'voice'; id: string };

/** The sound the Sound sheet's next pick goes in place of, while a Replace tile has it open. */
export type SoundReplaceTarget = { kind: 'music' } | { kind: 'audio'; id: string };

/**
 * What a video source's own sound is filed under in `store.waveforms`.
 *
 * Prefixed, because that map is keyed by audio URI and a source is named by the host's key. The
 * two namespaces have no reason to agree and every reason not to collide.
 */
export function clipWaveKey(sourceKey: string): string {
  return `clip:${sourceKey}`;
}

/**
 * What the preview plays in the place of everything heard under audio effect layers: the post's sound
 * over the layers' windows and the tail they ring on for, put through them by the render's own
 * arithmetic, as a file this page made (`EditorMedia` makes them; [EditorStore.audioEffectCopies]).
 */
export interface AudioEffectCopy {
  /** A `blob:` URL of the file. */
  url: string;
  /** Where on the post the file's first moment is heard: the first layer's start. */
  startMs: number;
  /** Where the file ends on the post: past the last layer, by as much of the tails as the preview plays. */
  endMs: number;
  /**
   * Everything that went into the file but the layers' own effects, sliders and Slow: the sound under
   * them, and where the layers are. A copy whose sound is what the post's is now is the one to play
   * while a slider's new copy is made; one whose sound is not plays nowhere.
   */
  soundKey: string;
  /** The effects, sliders and Slow it was made with. */
  effectKey: string;
}

/** Frames cut from one source clip for the filmstrip, one every `stepMs` of SOURCE time. */
export interface Filmstrip {
  stepMs: number;
  /** WebView-loadable URLs, index `i` being the frame at `i * stepMs`. */
  urls: string[];
}

/** A layer's bitmap as the preview shows it and the render will place it. */
export interface OverlayBitmap extends RasterisedOverlay {
  /** [overlayRasterKey] the bitmap was drawn for; a different key means it is stale. */
  key: string;
  /**
   * The layer's `scale` when it was drawn. While a pinch changes the scale faster than bitmaps can
   * be redrawn, the preview stretches the old bitmap by `overlay.scale / bitmap.scale` so the layer
   * follows the fingers, and swaps in the sharp one when it lands.
   */
  scale: number;
  /**
   * The frame (`RasterContext.output`) the bitmap was drawn against. Not implied by `key`: an
   * effect's key leaves the frame out, so the effect on screen can have been drawn for a frame the
   * post has since left. A render only places this bitmap, rather than drawing its own, when the
   * frame is the render's.
   */
  frameW: number;
  frameH: number;
  /**
   * A cut-out photo as it is without its cutout, background and all: what the preview shows while
   * Compare is held ([EditorStore.cutoutCompare]). The preview's alone, never handed to a render.
   */
  whole?: RasterisedOverlay;
}

/**
 * The preview's transport, as the rest of the editor sees it. The preview component owns the media
 * elements and implements this; everything else asks the store, which forwards here.
 */
export interface EditorPlayer {
  /** Moves the playhead. Keeps playing if it was playing. */
  seek(outputMs: number): void;
  play(): void;
  pause(): void;
}

/**
 * How far a source's subjects have got, as `EditorMedia` writes it into [EditorStore.subjectTracks]
 * and the Focus sheet and the preview read it:
 *
 *  - `finding`: the host is looking, `progress` of the way through the footage;
 *  - `ready`: the host's answer, with its track read and ready to draw a focus from;
 *  - `none`: nothing to draw one from - `unsupported`, a platform with nothing to look with, or
 *    `failed`, a search that went wrong. A source a stopped search left is not filed at all, so the
 *    next look at it asks again.
 */
export type SubjectTrackState =
  | { status: 'finding'; progress: number }
  | { status: 'ready'; result: FindSubjectsResult; track: SubjectTrack }
  | { status: 'none'; reason: 'unsupported' | 'failed' };

/**
 * How far a source's matte has got, as `EditorMedia` writes it into [EditorStore.mattes] and the
 * Cutout sheet, the preview and the rasteriser read it - a subject track's states, and a stage:
 *
 *  - `finding`: the host is getting its engine ready (`preparing`, the first time on a phone) or
 *    looking (`looking`), `progress` of the way through the stage;
 *  - `ready`: the host's answer, with its track read and ready to draw a cutout from;
 *  - `none`: nothing to draw one from - `unsupported`, a platform with nothing to look with, or
 *    `failed`, a search that went wrong. A stopped search is not filed at all, so the next look asks
 *    again.
 */
export type MatteState =
  | { status: 'finding'; stage: MatteStage; progress: number }
  | { status: 'ready'; result: FindMatteResult; track: MatteTrack }
  | { status: 'none'; reason: 'unsupported' | 'failed' };

/** What the Cutout sheet is about: a segment on the timeline, or a photo layer. */
export type CutoutSubject = { kind: 'clip'; clip: EditClip } | { kind: 'overlay'; overlay: ImageOverlay };

/**
 * The Track sheet's box on the frame: what the next run follows. Its middle in 0..1 of the frame, and
 * its size as fractions of the frame's width and of its height, so a square box is `w * width ===
 * h * height`.
 */
export interface TrackAim {
  cx: number;
  cy: number;
  w: number;
  h: number;
}

/** A tracking run under way, as the sheet and the preview show it. */
export interface TrackRunView {
  /** The track being fixed; null for a run that makes a new one. */
  trackId: string | null;
  /** The layer a new track is pinned to once it lands; null from the main row's Track tool, and for a fix. */
  overlayId: string | null;
  clipId: string;
  clipKey: string;
  /** The output instant the box was drawn at: the frame the run starts from, and the one it is shown over. */
  outputMs: number;
  /** A new track, or a fix of the one shown. */
  mode: 'new' | 'fix';
  /**
   * The run is following a face, and the track it lands as is named for one: so the row a run fills in
   * is named as the row it becomes. Said from the start by a run a sticker let go on a face began, and
   * by any other once its first frame has found the face. Absent is anything else.
   */
  face?: boolean;
  /**
   * 0..1, in whole percent, so the sheet repaints only when the number it shows changes. The frame
   * being read is [EditorStore.trackLive], which changes every frame and only the preview reads.
   */
  progress: number;
}
