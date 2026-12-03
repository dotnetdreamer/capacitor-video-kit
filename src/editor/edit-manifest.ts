import { MAX_AUDIO_EFFECTS, type FilterOp } from '../video-composer/definitions';
import { normaliseCutout } from './cutout';
import { focusChangesPicture, normaliseFocus } from './focus';
import { normaliseLayoutAnimation } from './layout-animation';
import { normaliseOverlayAnimation } from './motion';
import { MAX_TRACKS, normaliseEditTrack, normaliseOverlayFollow, splitLayerTrack, TRACK_HUES } from './overlay-track';
import { normaliseSoundEffectSettings, soundEffectPreset } from './sound-effects';
import { normaliseTransition, transitionSpans } from './transitions';

/**
 * What a customer did to their clips, in a form that can be put down and picked up again.
 *
 * Framework-free on purpose: an Angular editor, a React one and a plain script can all build and
 * read the same manifest, and all of them hand it to [toComposeSpec] to get something the native
 * composer can render. Clips are referred to by a caller-chosen `clipKey` - the manifest never
 * needs to know what the host's own clip objects look like.
 *
 * Overlays keep what they ARE (text and its style, an emoji, a sticker id, a photo path, an effect
 * id) rather than a rasterised bitmap: a bitmap cannot be edited, and reopening an edit has to bring
 * back something the customer can still change. The PNG is produced when it is needed - for the
 * preview and for the render, by the same rasteriser, which is what keeps the two identical.
 */

export const MANIFEST_VERSION = 21;

/** How a clip's picture is fitted into the rectangle it is drawn in. */
export type EditFit = 'contain' | 'cover';

/**
 * A rectangle in normalised coordinates: TOP-LEFT origin with y pointing down, the same system
 * every overlay's `cx`/`cy` already uses and the one `ComposeRect` puts on the wire.
 *
 * A crop is inside 0..1 and could hardly be anything else - it names a part of a source frame. A
 * placement is not: it says where a picture is drawn on the output, and a video moved to the edge
 * of the canvas hangs over it. [normalisePlacement] holds the one and [normaliseRect] the other.
 */
export interface EditRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Where a clip's picture is drawn: a rectangle that may also be TURNED.
 *
 * `rotationDeg` is the overlay convention and nothing new. Same name, same clockwise degrees CSS
 * `rotate()` means, same place in the order: a layer is positioned, sized, and then turned. Two
 * native engines and the preview already draw a sticker that way, so a video layer that turns the
 * same way is maths all three of them already have.
 *
 * It turns about the rectangle's CENTRE, in OUTPUT PIXELS. The centre is the only origin a drag
 * survives: a corner origin swings the picture around a point that moves with `x` and `y`, so a
 * layer turned and then dragged would land where neither the finger nor the rectangle asked for.
 * Output pixels rather than the 0..1 the rectangle is stored in, because normalised space is
 * stretched by the frame it describes - on a 720x1280 post a square window turned 45 degrees comes
 * out a rhombus if the angle is applied in those coordinates, and the preview turns it in CSS
 * pixels where it does not.
 *
 * The fit is measured BEFORE the turn, in the upright rectangle, and the fitted result is turned as
 * one piece. `contain` and `cover` therefore mean exactly what they mean with no angle at all, and
 * the picture keeps its size while a two-finger gesture spins it. Fitting into the turned
 * rectangle's bounding box instead would make the video swell and shrink as it is turned, which is
 * a thing no customer asked a rotate gesture for. `cover` still clips to the rectangle, in the
 * rectangle's own turned frame.
 *
 * Absent and a whole number of turns are the same upright rectangle, and a rectangle only reaches
 * the wire when it says something (see [isFullFrameRect]), so a clip nobody turned costs nothing.
 *
 * The four numbers may leave the frame. `x` and `y` may be negative and the rectangle may be larger
 * than the frame it is drawn on, up to [MAX_PLACEMENT_SIZE]; all that is held is a strip of it on
 * the frame, [MIN_ON_FRAME] wide. Everything that hangs over an edge is cut off there, by the frame
 * in the preview and by the output frame in all four renderers, which is what makes the canvas free.
 */
export interface EditPlacement extends EditRect {
  /** Clockwise, as CSS means it - the units and the sense of [OverlayCommon.rotationDeg]. */
  rotationDeg?: number;
}

export interface EditClip {
  /**
   * The segment's own id, unique within the manifest. Split and duplicate put two segments over the
   * same source, so `clipKey` alone can no longer tell them apart.
   */
  id: string;
  /** The host's own identifier for the source clip. Several segments may share one. */
  clipKey: string;
  /** Trim, in source milliseconds. */
  inMs: number;
  outMs: number;
  /** 0.25 .. 4. */
  speed: number;
  /** 0..1. */
  volume: number;
  muted: boolean;
  /**
   * The part of the ORIENTED source frame to keep, as a fraction of it. Absent is the whole frame,
   * which is what every manifest written before version 3 meant. Applied BEFORE the fit, so the fit
   * measures the cropped picture and not the original.
   */
  crop?: EditRect;
  /**
   * Where the cropped picture is drawn on the output frame, and at what angle. Absent is the whole
   * frame the right way up, and the fit then letterboxes exactly as it always did. Present, the fit
   * applies WITHIN this rectangle.
   *
   * The angle lives on the rectangle rather than beside it so the two can never be half set: there
   * is nothing to turn a clip about until it is placed, and a layout preset carries an
   * arrangement's tilt in the numbers it already carries its position in, with nothing for any
   * engine to learn. `crop` stays the plain [EditRect] on purpose - turning the part of the SOURCE
   * that is sampled is a different operation on different pixels, and a field honoured in one
   * position and ignored in the other is how two engines start disagreeing.
   */
  rect?: EditPlacement;
  /**
   * This segment's own fit, for a clip placed in a `rect` that wants filling while the rest of the
   * timeline is letterboxed. Absent means the manifest's [EditManifest.fit], which is still what a
   * customer toggles for the whole post and still what a clip added today gets.
   */
  fit?: EditFit;
  /**
   * How this segment takes over from the one before it on the BASE track. Absent is a cut.
   *
   * On the clip AFTER the boundary rather than the one before it, because that is the side a split
   * leaves alone: the left piece of a split keeps its id and with it the transition that brought it
   * in, and the new cut in the middle starts as a cut. Never on the first clip of the base track and
   * never on a layer's clip - the ops take it off both, and [normaliseManifest] drops it there.
   *
   * `durationMs` is what the customer ASKED for. The two clips either side can only hold so much,
   * and [transitionSpan] clamps it when it is read, so a trim dragged short and back again gets the
   * transition back as it was.
   */
  transitionIn?: EditTransition;
  /**
   * The source is a PICTURE rather than a video: one still frame, held for as long as the segment
   * runs. Absent is a video, which is every segment of every manifest written before version 9.
   *
   * A picture has no length of its own, so it is given a source [PICTURE_SOURCE_MS] long and its
   * segment starts in the MIDDLE of it (see [defaultPictureEdit]). That is what lets it be trimmed,
   * cut, joined and duplicated by the very ops a video segment is, with no op learning a second kind
   * of clip: both handles have room to pull the picture longer, and a cut leaves two halves that meet
   * exactly, which is what Join asks of them. The numbers are otherwise meaningless - every engine
   * reads a picture's length off `outMs - inMs` and nothing else.
   *
   * A picture plays at 1x and has no sound. [normaliseManifest] and [setClipSpeed] hold the first,
   * and [toComposeSpec] mutes it on the wire.
   */
  image?: true;
  /**
   * Which of the footage's subjects stay sharp while everything else is softened, greyed or darkened,
   * and when the focus moves from one to another. Absent is the footage as it is, which is every
   * segment of every manifest written before version 19, and absent is what [toComposeSpec] turns
   * into a clip with no `focus` on the wire.
   *
   * On the SEGMENT rather than on the source, because a split of one shot can pull focus in one half
   * and not the other; the subjects it names are the source's, by the ids `findSubjects` gave them, so
   * every segment over one source shares one subject track. Its times are SOURCE times, like the
   * trim, so a trim moves the footage under the changes and not the changes under the footage.
   */
  focus?: EditFocus;
  /**
   * The footage's background taken away: its subject kept and everything else see-through, or filled
   * with a colour. Absent is the footage as it is, which is every segment of every manifest written
   * before version 20, and absent is what [toComposeSpec] turns into a clip with no `cutout` on the
   * wire.
   *
   * On the SEGMENT, as a focus is, so a split can cut one half out and not the other; the matte it is
   * drawn from is the source's, found once by `findMatte` for every segment over it that keeps the
   * same thing.
   */
  cutout?: EditCutout;
}

/**
 * Which subjects a focus keeps sharp: `main`, the footage's strongest subject - the one on screen the
 * most, largest and longest - `all` of them, or the ones the customer picked, by their ids in the
 * footage's subject track (1..255). `main` and `all` are what a template asks for, since it cannot
 * know the footage; an empty list keeps nobody sharp, and softens the whole frame.
 */
export type FocusSubjects = 'all' | 'main' | number[];

/**
 * A clip's focus: see [EditClip.focus]. The three looks are 0..1 each, 0 being none: [blur] softens
 * what is out of focus (1 is a sigma of `FOCUS_MAX_SIGMA` of the footage's shorter side), [mono] takes
 * its colour away - the "colour pop" of a subject kept in colour on a grey world - and [dim] darkens
 * it, to black at 1.
 */
export interface EditFocus {
  subjects: FocusSubjects;
  blur: number;
  /** Absent is 0, and 0 is never stored. */
  mono?: number;
  /** Absent is 0, and 0 is never stored. */
  dim?: number;
  /** The subjects are what is softened, and everything else is kept sharp: a face hidden. */
  invert?: true;
  /**
   * Later choices of subjects, each pulling focus from the one before it: sorted by [EditFocusChange.atMs],
   * one per instant, at most `MAX_FOCUS_CHANGES`. Absent is the one choice for the whole segment.
   */
  changes?: EditFocusChange[];
}

/** A pull of focus: at source time [atMs] the focus starts moving to [subjects], and arrives [pullMs] later. */
export interface EditFocusChange {
  /** SOURCE ms of the clip's file, like [EditClip.inMs]. */
  atMs: number;
  subjects: FocusSubjects;
  /** Source ms the pull takes; absent is `DEFAULT_FOCUS_PULL_MS`, 0 a cut. */
  pullMs?: number;
}

/**
 * A background taken away: see [EditClip.cutout] and [ImageOverlay.cutout]. Every key is optional and
 * none is stored that says nothing, so a new cutout is `{}` - whatever stands out kept, the rest
 * see-through, the edge as the matte's refinement leaves it.
 */
export interface EditCutout {
  /** Only people are kept. Absent keeps whatever stands out of the picture: people, pets, things. */
  target?: 'people';
  /** How soft the edge is, 0..1. Absent is 0, and 0 is never stored. */
  soft?: number;
  /** Where the edge sits, -1..1: below 0 in towards the subject, above 0 out. Absent is 0, never stored. */
  shift?: number;
  /**
   * `#rrggbb` behind the subject, on a clip. Absent is see-through: the layers under the clip show, or
   * the canvas does under a base clip. A photo layer takes no fill, which would make it a card again.
   */
  fill?: string;
  /** A line round the subject: a sticker cut out of a photo. Absent is none. */
  outline?: EditCutoutOutline;
  /** A soft shadow under the subject, on a photo layer: it lifts a sticker off the video. A clip takes none. */
  shadow?: true;
}

/** A cutout's outline: `#rrggbb`, and how wide, 0..1 of the widest (`MAX_CUTOUT_OUTLINE`). */
export interface EditCutoutOutline {
  color: string;
  width: number;
}

/** A transition between two base clips: which one, and how long the customer asked for it to run. */
export interface EditTransition {
  /** An id from [TRANSITIONS]. */
  kind: string;
  durationMs: number;
}

/**
 * Another layer of video, so several clips can be on screen at once - split screen, picture in
 * picture, and any collage in between. Its clips are a flat SEQUENCE exactly like
 * [EditManifest.clips]: they play one after another and never overlap EACH OTHER. Overlap happens
 * BETWEEN tracks and nowhere else, because a track is what each engine can actually hold - one
 * `EditedMediaItemSequence` on Android, one `AVMutableCompositionTrack` on iOS, both of them
 * non-overlapping by definition.
 *
 * Where a layer sits on the frame is not a property of the track: it is each clip's own
 * [EditClip.rect], which version 3 already renders and which version 5 can also turn. A layout
 * preset is therefore nothing more than rectangles written onto the clips of the tracks.
 */
export interface EditVideoTrack {
  /** Unique within the manifest, and echoed back by the native engines on a failure. */
  id: string;
  /** Never empty: a track with nothing on it is dropped rather than carried around. */
  clips: EditClip[];
  /**
   * Where this track's first clip lands on the OUTPUT timeline. The base track always starts at 0
   * and its length is the length of the post, so a track running past the base is cut and one
   * ending early leaves the base showing underneath.
   */
  startMs: number;
  /** Higher draws later, so on top. The base track is 0 and a track added today gets 1. */
  z: number;
  /** 0..1 over the whole track. 1 is the picture as it is. */
  opacity: number;
  /**
   * How the arrangement OPENS when this layer comes on screen and CLOSES when it goes: the base is
   * let out to the whole frame while the layer is off it, and squeezed back into its own rectangle
   * as the layer arrives. Absent is an arrangement that holds for the whole post - the base in its
   * rectangle from the first frame to the last - which is every layer of every manifest written
   * before version 13, and absent is what [toComposeSpec] turns into clips with no `rectMotion`.
   *
   * On the TRACK rather than on its clips, because it is a property of the arrangement and of when
   * the layer is on screen, and neither belongs to one clip: a layer cut in two still opens once and
   * closes once, and a trim, a split or a Swap has nothing here to carry along. The keys every clip
   * is drawn with are compiled from this, the clips' own rectangles and the layer's place on the
   * timeline whenever the post is drawn (`compileLayoutMotions`).
   */
  layoutAnimation?: LayoutAnimation;
}

/**
 * How a layer's arrangement opens and closes: an id from [LAYOUT_ANIMATIONS], and how long the opening
 * takes - and the closing, which is the same move run backwards. The length is what the customer
 * ASKED for; a layer too short for both is squeezed in proportion when it is compiled, the transition
 * precedent, so a layer trimmed short and dragged back gets its moves back as they were.
 */
export interface LayoutAnimation {
  id: string;
  durationMs: number;
}

export type TextAlign = 'left' | 'center' | 'right';

/**
 * How a text's colour is used. `plate` and `plateSoft` paint the colour BEHIND the text (solid and
 * translucent) and pick black or white for the letters; the others paint the letters.
 */
export type TextEffect = 'none' | 'plate' | 'plateSoft' | 'outline' | 'shadow';

/** What every layer on the video shares. */
export interface OverlayCommon {
  id: string;
  /** Centre, 0..1, top-left origin - the same coordinates the composer takes. */
  cx: number;
  cy: number;
  /** Multiplies the kind's base size (see [OVERLAY_BASE]). Baked into the bitmap, never scaled natively. */
  scale: number;
  /** Clockwise, as CSS means it. */
  rotationDeg: number;
  /** 0..1. For an effect this is its strength. */
  opacity: number;
  /** Output-timeline window. `endMs` of 0 means "until the end". */
  startMs: number;
  endMs: number;
  /**
   * How a layer arrives, leaves, and moves while it is on screen. Absent is a cut in, a cut out, and
   * still - every layer of every manifest written before version 11 - and absent is what
   * [toComposeSpec] turns into a layer with no `motion` on the wire, byte for byte the spec it was.
   *
   * Every kind takes one. An EFFECT covers the frame and never moves, so it honours only what a
   * preset does to its opacity: a leak that pops in fades in, and one that breathes breathes.
   */
  animation?: OverlayAnimation;
  /**
   * The track the layer is pinned to, and moves with: a name over a runner, a heart on a dog. Absent is
   * a layer that stays where it was put, which is every layer of every manifest written before version
   * 20, and absent is what [toComposeSpec] turns into a layer whose `motion` is its animation alone.
   *
   * Never on an effect, which covers the frame. With one, `cx`, `cy`, `scale` and `rotationDeg` are
   * where the layer was drawn at the follow's [TrackPin] - the last place the customer put it, its size
   * there `scale` times the pin's [TrackPin.grow] - and the track's path says where it goes from there; a
   * build that does not know tracks draws it still, at that place.
   */
  follow?: OverlayFollow;
  /**
   * The layer is drawn BEHIND the people in the picture: a title the dancers pass in front of. Absent is a
   * layer over the picture, which is every layer of every manifest written before it existed, and absent is
   * what [toComposeSpec] turns into a layer with no `behind` on the wire, byte for byte the spec it was.
   *
   * Never on an effect, which covers the frame. Where the people are comes from Focus's people finder
   * ([EditorMediaHost.findSubjects]) on the footage under the layer, and the render is handed it as the
   * post's matte (`people-matte.ts`); an engine that cannot draw one draws the layer on top, as before.
   */
  behind?: true;
}

/**
 * How a layer follows a track ([EditManifest.tracks]): which one, where it sits against the thing, and
 * whether it grows and turns with it. Any number of layers may follow one track, each in its own way.
 */
export interface OverlayFollow {
  /** The [EditTrack.id] followed. */
  trackId: string;
  /** Where the layer sits against the thing. */
  pin: TrackPin;
  /** The layer grows and shrinks with the thing. Absent keeps it its own size. */
  scaleWith?: true;
  /** The layer turns with the thing. Absent keeps it at its own angle. */
  turnWith?: true;
  /**
   * The layer is drawn ON the track's flat surface ([EditTrack.corners]), in perspective: a photo on a
   * phone's screen, a name on a sign. Its rectangle is kept in the surface's own plane, fixed where the
   * layer is drawn at the [pin] - its `cx`, `cy`, `scale` and `rotationDeg` there are against the surface as
   * it would look seen square on - and every instant's quad is that rectangle through the surface's
   * homography then. A photo on a surface is cut to the surface's shape. Absent, or on a track with no
   * corners, is a layer that follows the thing flat, as every follow did before. A build that does not
   * know surfaces draws the layer flat over the surface, moving with it.
   */
  onSurface?: true;
}

/**
 * Something in the footage, followed: a layer of its own on the timeline, which text, stickers and photos
 * are pinned to ([OverlayFollow]). Its path is where the thing's middle was in every frame the tracker
 * read, how big it was and how far it had turned, and how sure the tracker was of each.
 *
 * Kept in the footage's own terms - SOURCE milliseconds of the file, fractions of its oriented frame -
 * rather than in the post's, so whatever follows stays on the thing however the clip is later trimmed,
 * cut, slowed, cropped, laid out or zoomed into: each of those moves the footage, and the path moves with
 * it. Every segment over the same file shares the path, so a cut through the middle of a tracked clip
 * leaves its followers following across the cut.
 *
 * The path is the tracker's answer - carried along where the thing was hidden - smoothed only when it is
 * drawn ([smooth]), so the smoothing can be changed without tracking again.
 */
export interface EditTrack {
  /** Unique among the post's tracks; what a follow names. */
  id: string;
  /** What the customer calls it: "Track 1" until it is renamed. */
  name: string;
  /** Which of the track colours (`0 .. TRACK_HUES - 1`) its row, its box and its followers' marks are drawn in. */
  hue: number;
  /** The segment the thing was found in: an [EditClip.id] on any video layer. */
  clipId: string;
  /** That segment's source, by the host's key. */
  clipKey: string;
  /** The oriented source's width over its height: the shape the fractions below are fractions of. */
  aspect: number;
  /** The thing's box where [scale] is 1, as fractions of the source's width and height. */
  box: { w: number; h: number };
  /** SOURCE ms of the file, strictly increasing: one per frame the tracker read. */
  atMs: number[];
  /** Where the thing's middle was, 0..1 of the oriented source's width and height, top-left origin. */
  x: number[];
  y: number[];
  /** How big it was against the frame the box was drawn on. */
  scale: number[];
  /** How far it had turned, clockwise degrees against that frame, unwrapped. */
  turn: number[];
  /**
   * Where the tracker could not see the thing, as SOURCE ms pairs `[from, to, from, to, ...]`: the path
   * there is where the thing was carried along to, from how it was moving when it was last seen. Absent
   * is seen throughout.
   */
  lost?: number[];
  /**
   * How sure the tracker was of each sample, 0..100, one per [atMs]: under `UNSURE_BELOW` the timeline
   * draws the stretch amber, a spot to check. Absent is sure throughout, which is every track from before
   * version 21.
   */
  sure?: number[];
  /** How much the path is smoothed when it is drawn, 0..1. Absent is `DEFAULT_TRACK_SMOOTH`. */
  smooth?: number;
  /**
   * Where the path was mended - tracked again from a frame where it had slipped - in time order. Absent
   * is a path from one run.
   */
  seams?: TrackSeam[];
  /**
   * A look the track puts on its own footage, following the thing: the thing blurred, or everything but the
   * thing dimmed or greyed. Absent is none. Drawn by the same Focus engine a segment's own [EditClip.focus]
   * uses, from a mask made off the track, so a segment with a Focus of its own shows that instead.
   */
  look?: TrackLook;
  /**
   * A FLAT SURFACE's four corners at every sample, eight numbers each - x0, y0, x1, y1, x2, y2, x3, y3 for
   * its top-left, top-right, bottom-right and bottom-left - as fractions of the oriented source, aligned with
   * [atMs] exactly as [sure] is. The surface's middle, size and turn are [x], [y], [scale] and [turn] as for
   * any track, so whatever follows it flat still does. Absent is a track of a thing, not a surface. A
   * surface is tracked again whole rather than mended: a mend drops its corners.
   */
  corners?: number[];
}

/** The kinds of [TrackLook], in the order the tools offer them. */
export const TRACK_LOOKS = ['blur', 'spotlight', 'pop'] as const;

/**
 * A look that follows a track ([EditTrack.look]). `blur` softens the thing itself - a face or a number plate
 * hidden; `spotlight` dims everything but the thing; `pop` greys everything but the thing, which keeps its
 * colour. [amount] is how strong, 0..1, never 0 (no look is no key).
 */
export interface TrackLook {
  kind: (typeof TRACK_LOOKS)[number];
  amount: number;
}

/**
 * A mend in a path. From [atMs] on, the samples are a later run's; before it, the earlier one's - and the
 * earlier part is smoothed with [then], the samples that followed it before the mend, never with the
 * later run's. So a mend moves nothing before it, at any smoothing: what is drawn there is what was.
 */
export interface TrackSeam {
  /** SOURCE ms of the later run's first sample. */
  atMs: number;
  /**
   * The path as it went on from [atMs] before the mend, as far as smoothing reaches (`3 * MAX_SMOOTH_MS`),
   * channel for channel as the track's own. Empty where the earlier path ended there.
   */
  then: { atMs: number[]; x: number[]; y: number[]; scale: number[]; turn: number[] };
}

/**
 * A following layer against the thing: at SOURCE time [atMs], the layer's centre was ([dx], [dy]) from the
 * thing's middle, in fractions of the source's width and height, and the layer's own `rotationDeg` and
 * `scale` - times [grow] - are what it was drawn at then. Elsewhere that offset grows and turns with the
 * thing when the layer does.
 */
export interface TrackPin {
  atMs: number;
  dx: number;
  dy: number;
  /**
   * How much bigger than its own `scale` the layer was drawn at [atMs]: where growing with the thing had
   * drawn it past the sizes a customer can pick (`MIN_SCALE`..`MAX_SCALE`), which its own `scale` is held
   * to. Absent is 1.
   */
  grow?: number;
}

/**
 * The moves of one layer, each an id from [OVERLAY_ANIMATIONS] and each optional. The ids are
 * stored, so they are permanent; an id this version does not know is dropped when it is read
 * ([normaliseOverlayAnimation]) rather than kept for an engine that could not draw it.
 *
 * The durations are what the customer ASKED for, the transition precedent: a window too short for
 * the in and the out together squeezes both in proportion when the layer is compiled, so a layer
 * trimmed short and dragged back gets its moves back as they were. The loop runs from the end of the
 * in to the start of the out, its phase starting where the in ends.
 */
export interface OverlayAnimation {
  in?: OverlayMove;
  out?: OverlayMove;
  loop?: OverlayLoop;
}

/** How a layer arrives or leaves: an id from `OVERLAY_ANIMATIONS.in` or `.out`, and how long it takes. */
export interface OverlayMove {
  id: string;
  durationMs: number;
}

/** How a layer moves while it is on screen: an id from `OVERLAY_ANIMATIONS.loop`, and one cycle's length. */
export interface OverlayLoop {
  id: string;
  periodMs: number;
}

export interface TextOverlay extends OverlayCommon {
  kind: 'text';
  /** Raw, with `\n` for the line breaks the customer typed. Wrapping is the rasteriser's job. */
  text: string;
  /** A text style id from the host's style registry (font, weight, glow...). */
  styleId: string;
  color: string;
  effect: TextEffect;
  align: TextAlign;
}

export interface StickerOverlay extends OverlayCommon {
  kind: 'sticker';
  /** Exactly one of the two. An emoji is drawn with the device's own emoji font. */
  emoji: string | null;
  /** A sticker from the host's bundled pack, resolved to a URL by the rasteriser's context. */
  assetId: string | null;
}

export interface ImageOverlay extends OverlayCommon {
  kind: 'image';
  /** `file://` or `content://` of the picked photo. */
  uri: string;
  fileName: string;
  /** Natural width / height, so a layout never has to wait for the photo to decode. */
  aspect: number;
  /**
   * The photo's background taken away, drawn into the layer's own bitmap - which is why it renders the
   * same on every platform: the native side only ever places a PNG, and this one has transparent parts.
   * Absent is the photo as it is, every layer of every manifest written before version 20. A layer
   * keeps no `fill`.
   */
  cutout?: EditCutout;
}

/**
 * A full-frame look (vignette, film frame, grain...) for a window of the video. It is a bitmap like
 * every other layer, which is what lets it render natively with no shader of its own. Position,
 * scale and rotation are fixed at the frame; `opacity` is its strength.
 */
export interface EffectOverlay extends OverlayCommon {
  kind: 'effect';
  effectId: string;
}

export type EditOverlay = TextOverlay | StickerOverlay | ImageOverlay | EffectOverlay;
export type OverlayKind = EditOverlay['kind'];

export interface EditMusic {
  uri: string;
  fileName: string;
  /** Length of the whole track, 0 when it could not be read. */
  sourceDurationMs: number;
  /** The section of the track that is used. `outMs` of 0 means "to the end of the track". */
  inMs: number;
  /**
   * The end of the section, or 0 for "to the end of the track". One that is not 0 lies at least
   * [MIN_LAYER_MS] after `inMs`: [normaliseManifest] clears a shorter one to 0, and `patchMusic`
   * refuses a change that would leave one.
   */
  outMs: number;
  /** Where the track starts on the OUTPUT timeline. */
  startMs: number;
  /**
   * Where the sound stops on the OUTPUT timeline. 0 means "until the end" - the end of the video for
   * a looping track, the end of the section for one that plays once, whichever comes first. One that
   * is not 0 lies at least [MIN_LAYER_MS] after `startMs`: [normaliseManifest] clears a shorter one
   * to 0, and `patchMusic` refuses a change that would leave one.
   */
  endMs: number;
  volume: number;
  /** Repeat the section until the video ends, or until `endMs` when it is set. */
  loop: boolean;
  /** Signed elapsed time into the repeated section at the first output frame; may span multiple loops. */
  phaseMs?: number;
  /**
   * Up from silence at the start of the sound. Absent is no fade in, which is every sound added
   * before there was one - and every template's score, which comes in on the beat.
   */
  fadeInMs?: number;
  /** Down to silence at the end of what is heard. */
  fadeOutMs: number;
  /**
   * How fast the section plays, [MIN_SPEED]..[MAX_SPEED], at its own pitch: a video clip's
   * [EditClip.speed], for a sound. Absent is 1x, which is every sound of every manifest written before
   * version 15, and absent is what [toComposeSpec] turns into a sound with no `speed` on the wire.
   *
   * It is the SECTION that is sped up. `inMs`, `outMs` and `phaseMs` are still places in the file, so
   * one pass of the section lasts `(outMs - inMs) / speed` of the post; `startMs`, `endMs` and both
   * fades are on the output timeline and mean what they always did. Never stored as 1:
   * [normaliseManifest] and `patchMusic` take the key off instead.
   */
  speed?: number;
}

/**
 * An audio effect layer: for `startMs`..`endMs` of the post, everything heard - every clip's own
 * sound, every sound on every lane, every voiceover - goes through [effect] together, and nothing
 * outside it does but the tail its steps leave ringing ([ComposeAudioEffect]). It is a layer like the
 * picture's effects: it belongs to the time it covers, not to a sound, so many sounds are mixed
 * through one megaphone by being put under it, and one is kept out of it by moving or shortening it.
 *
 * On the OUTPUT timeline, like the zooms: no clip or sound op moves one, and only cutting the post
 * shortens one. Layers STACK as the picture's do: [EditManifest.audioEffects] runs bottom to top, and
 * where two cover the same moment the upper one works on what the lower one made - five slow + reverbs
 * over one line play it five times slower and roomier. Any number may cover a moment.
 */
export interface EditAudioEffect {
  id: string;
  startMs: number;
  /** Where it ends, at least [MIN_LAYER_MS] after `startMs`. Never "until the end": a layer has a length. */
  endMs: number;
  /** An id from [SOUND_EFFECTS]. A layer whose id this version does not know is dropped when read. */
  effect: string;
  /**
   * Where the customer left the effect's sliders, by [SoundEffectControl.key] on its 0..100 scale: a
   * harder megaphone, a bigger room. Only a slider moved off its default has a value, and a layer with
   * none has no key; a value its effect has no slider for is dropped when it is read
   * ([normaliseSoundEffectSettings]).
   */
  effectSettings?: Record<string, number>;
  /**
   * How slow an effect that slows ([SoundEffectPreset.speed], slow + reverb) plays what it covers:
   * from the layer's start, lower as well as slower, as a record does. Absent is the effect's own
   * default; never stored for an effect that does not slow, nor at its default.
   */
  speed?: number;
}

/** One independently placed sound on an audio lane. Its timing is on the output timeline. */
export interface EditAudioClip extends EditMusic {
  id: string;
}

/** Sounds on one lane never overlap; sounds on different lanes may play together. */
export interface EditAudioTrack {
  id: string;
  clips: EditAudioClip[];
}

export interface EditVoiceover {
  id: string;
  uri: string;
  /** Where the take starts on the OUTPUT timeline. Takes never overlap. */
  startMs: number;
  durationMs: number;
  volume: number;
}

/**
 * How a zoom's camera moves between the whole frame and its area. Each is an easing curve over the
 * ramp; how LONG each ramp takes is [EditZoom.rampMs] and [EditZoom.rampOutMs], and a ramp of 0 is
 * an instant cut. One ease serves both ramps.
 *  - `smooth`: eases out of rest and into the area (ease-in-out) - the default, the Screen Studio feel.
 *  - `snappy`: leaves at once and settles gently, like a critically damped spring.
 *  - `steady`: one constant speed.
 */
export type ZoomEase = 'smooth' | 'snappy' | 'steady';

/**
 * A zoom: for `startMs..endMs` of the OUTPUT timeline the camera closes in on an area of the frame and
 * comes back out. The camera moves the VIDEO picture only - text, stickers, photos and effects stay
 * where they were put (see [ComposeCamera]).
 *
 * The area is not stored as a rectangle: it always has the output's own aspect, so it is exactly a
 * centre and a magnification - `scale` 2 shows half the width and half the height of the frame,
 * centred on (`cx`, `cy`). That keeps it right when the output changes shape, and a centre too near
 * an edge is held so the area stays on the frame.
 *
 * The ramps run INSIDE the window: the camera starts moving in at `startMs`, reaches the area
 * `rampMs` later, holds, and starts moving out `rampOutMs` before `endMs`, where it is back to the
 * whole frame. The ramps are what the customer ASKED for; a window too short for both squeezes them
 * in proportion when it is read (the transition precedent), so a zoom trimmed short and dragged back
 * gets its ramps back as they were.
 *
 * The two ramps are what let a template move a camera the way an editor does, with no new kind of
 * move: a push-in that holds to the cut is `rampMs` of the whole window and `rampOutMs` of 0, a
 * pull-out is the other way round, and a punch on a beat is a short snappy `rampMs` with no ramp out.
 *
 * Zooms never overlap - there is one camera. Two that touch or nearly touch PAN from one area to the
 * next rather than zooming out and in again, unless either says [chain] `false`.
 */
export interface EditZoom {
  id: string;
  /** Output-timeline window. */
  startMs: number;
  endMs: number;
  /** Centre of the area, 0..1 of the output frame, top-left origin. */
  cx: number;
  cy: number;
  /**
   * Magnification, [MIN_STORED_ZOOM_SCALE]..[MAX_ZOOM_SCALE]. The editor makes [MIN_ZOOM_SCALE] and up;
   * a template's gentle push keeps a smaller number.
   */
  scale: number;
  /** How long the camera takes to move in, and again to move out when [rampOutMs] is absent. 0 is instant. */
  rampMs: number;
  /**
   * How long the camera takes to move back out, when that differs from the move in. Absent is
   * `rampMs`, which is every zoom written before this existed and every zoom the editor adds: the
   * sheet offers one ramp, and a zoom whose ramps differ comes from a template or an agent. 0 is a
   * cut back to the whole frame at `endMs`.
   */
  rampOutMs?: number;
  ease: ZoomEase;
  /**
   * `false` keeps this zoom apart from its neighbours: it never pans to or from the zoom before or
   * after it, however close they are, and where two such zooms touch the camera goes out and in
   * again - a STEP, when neither has a ramp at the boundary. That is a template's cut: each clip gets
   * its own push-in, where a pan would have dragged the first clip's area across the second clip.
   * Absent (and `true`, which is never stored) is the automatic pan of [ZOOM_CHAIN_GAP_MS].
   *
   * `'in'` and `'out'` keep ONE side: an `'in'` zoom pans from the zoom before it and never on to the
   * one after, an `'out'` zoom the other way round. That is a template's stair of punches inside one
   * shot - 1.06, 1.12, 1.18 on three beats - where each step has to grow from the last rather than
   * dropping to the whole frame and climbing again, while the shot's first and last step still keep
   * apart from the shots either side. Two neighbours pan only when the first lets go of its after
   * side and the second of its before side.
   */
  chain?: boolean | 'in' | 'out';
  /**
   * The track this zoom follows, and how close: the camera keeps the thing in frame for the whole
   * window instead of holding one area, and the ramps move between the whole frame and wherever the
   * thing is. Absent is a zoom on one area, which is every zoom written before this existed.
   *
   * `cx`, `cy` and `scale` stay meaningful beside it: they are what the zoom plays where it cannot
   * follow - its track taken off the post, or a build that does not know following - so they hold a
   * still view of the thing that stands on its own. See [ZoomFollow].
   */
  follow?: ZoomFollow;
}

/**
 * How close a following zoom ([EditZoom.follow]) frames its thing, in the order the zoom sheet offers
 * them:
 *  - `fill`: just close enough to hide the bars of a picture that does not fill the frame, so a wide
 *    shot in a tall post becomes a tall window panning across it. The whole frame where the picture
 *    already fills it.
 *  - `mid`: the thing's box about 45% of the frame's height.
 *  - `close`: about 70%.
 * Neither of the last two goes wider than `fill` or past [MAX_ZOOM_SCALE].
 */
export type ZoomFraming = 'fill' | 'mid' | 'close';

/** Every [ZoomFraming], in the order the zoom sheet offers them. The first is what an unknown one is read as. */
export const ZOOM_FRAMINGS: readonly ZoomFraming[] = ['fill', 'mid', 'close'];

/** A zoom following a track ([EditZoom.follow]). */
export interface ZoomFollow {
  /** The [EditTrack.id] followed. A track the post does not have is a zoom that holds its own area. */
  trackId: string;
  framing: ZoomFraming;
  /**
   * The least level the camera frames its thing at, over 1 and at most [MAX_ZOOM_SCALE]: a punch-in that
   * follows. Every framing is held at least this close - `fill` too, which on a picture that fills its
   * frame is otherwise the whole frame and no camera at all - so a template's shot of somebody who already
   * fills it still leans in and moves with them, where a framing alone would stand still. Absent is each
   * framing's own level, which is every follow the editor makes: the zoom sheet offers the framings and
   * nothing under them, and picking one there writes a follow without this, since a level the sheet cannot
   * show would make its framings mean something other than they say.
   */
  minScale?: number;
  /**
   * The most the camera closes in on its thing, over 1: a framing that would frame it closer stops here. A thing
   * taken for far smaller than it is - a stray "person" a few cells high that a segmenter found in a van - would
   * otherwise send `close` to [MAX_ZOOM_SCALE], where phone footage is mush. Never under [minScale]: a cap below
   * the floor is raised to it, which holds the camera at the floor, the one level both allow. And never under the
   * level that fills the frame with the picture, which always wins, so no bar ever shows for it. Absent is each
   * framing's own level, and picking a framing in the zoom sheet drops it, as it does [minScale].
   */
  maxScale?: number;
}

/** Every [ZoomEase], in the order a picker offers them; the first is the default. */
export const ZOOM_EASES: readonly ZoomEase[] = ['smooth', 'snappy', 'steady'];

/**
 * The least a zoom magnifies. Below about a tenth the move reads as a wobble rather than a zoom, and
 * a zoom at exactly 1 would be a window on the timeline that does nothing a customer can see.
 */
export const MIN_ZOOM_SCALE = 1.1;
/**
 * The least a zoom a manifest KEEPS magnifies, far under [MIN_ZOOM_SCALE]. A template's Ken Burns on a
 * one-beat photo is a push from 1 to 1.04: a drift the eye reads as life in a still, which is exactly
 * the move [MIN_ZOOM_SCALE] rules out for a zoom a customer draws. Held at 1.10 when the editor opened
 * the edit, every gentle push would become a lurch the template never asked for. The zoom sheet still
 * offers [MIN_ZOOM_SCALE] and up; a template's smaller zoom keeps its own number until it is changed.
 */
export const MIN_STORED_ZOOM_SCALE = 1.01;
/**
 * The most the editor offers. A 1080p screen recording at 4x is already showing a quarter of its
 * pixels at full size; past that a recording goes soft however sharply it is sampled. The wire
 * allows more ([MAX_CAMERA_SCALE]) so a later editor can offer it without a new spec.
 */
export const MAX_ZOOM_SCALE = 4;
export const DEFAULT_ZOOM_SCALE = 2;
/**
 * The shortest zoom the editor makes: time for a ramp in and out that the eye can follow. The zoom
 * tool and a drag on the timeline hold a customer's zoom to it.
 */
export const MIN_ZOOM_MS = 500;
/**
 * The shortest zoom a manifest KEEPS, far under [MIN_ZOOM_MS]: a template punches in on a single beat,
 * which at 160 BPM is a 375 ms window, and on half a beat for a stutter. A punch is a 90 ms ramp in
 * and a cut back out, so it needs none of the time a customer's two eased ramps do.
 */
export const MIN_STORED_ZOOM_MS = 200;
/** How long a zoom added at the playhead lasts - long enough to read what it closes in on. */
export const DEFAULT_ZOOM_MS = 3000;
export const DEFAULT_ZOOM_RAMP_MS = 700;
/** The longest ramp the zoom sheet's slider offers: past two seconds a customer's zoom is a drift. */
export const MAX_ZOOM_RAMP_MS = 2000;
/**
 * The longest ramp a zoom may STORE, either way. Far past the slider, because a template's push-in
 * runs the whole of its clip's window, and a four-second clip held to [MAX_ZOOM_RAMP_MS] would stop
 * moving half way and sit still until the cut. A ramp is squeezed into its window when it is read,
 * so this only keeps a number from being absurd; [compileCamera] holds the key count however long
 * the moves are.
 */
export const MAX_STORED_ZOOM_RAMP_MS = 60_000;
/**
 * A ceiling on absurdity rather than a memory cap: a zoom costs no bitmap, so it does NOT count
 * toward [MAX_LAYERS]. It also bounds the compiled camera well under [MAX_CAMERA_KEYS].
 */
export const MAX_ZOOMS = 50;
/**
 * Two zooms closer than this PAN from one area to the next instead of zooming out and straight back
 * in. Zooming out for half a second only to zoom in again is the seasick move every screen-recording
 * tool learned to avoid; a gap this short is almost always one thought, split.
 */
export const ZOOM_CHAIN_GAP_MS = 1000;

/**
 * The part of a zoom's window the post actually plays, or `null` when none of it does - a zoom past
 * the post's end, or one that magnifies nothing. Zooms are KEPT when the post is shortened beneath
 * them and hidden here, the overlay rule, so pulling the end back out (or an undo) brings them back.
 *
 * The ONE predicate behind whether a zoom is visible: [isUntouched], the compiled camera and the
 * timeline all read it, so the fast path can never post a raw file whose zoom the render would show.
 */
export function zoomWindow(zoom: EditZoom, totalMs: number): { startMs: number; endMs: number } | null {
  if (!(zoom.scale > 1)) return null;
  const startMs = Math.max(0, zoom.startMs);
  const endMs = Math.min(zoom.endMs, totalMs);
  if (!(startMs < totalMs - 1) || !(endMs > startMs)) return null;
  return { startMs, endMs };
}

/** Each -1..1 with 0 as "untouched", except `fade` which is 0..1. */
export interface EditAdjust {
  brightness: number;
  contrast: number;
  saturation: number;
  warmth: number;
  /** Negative is green, positive is magenta. */
  tint: number;
  fade: number;
}

export interface EditManifest {
  version: typeof MANIFEST_VERSION;
  /**
   * The BASE track. It always starts at 0 and its length is the length of the post: everything in
   * [EditManifest.videoTracks] is cut to it.
   */
  clips: EditClip[];
  /**
   * Extra video layers over `clips`, at most [MAX_VIDEO_TRACKS] - 1 of them, bottom to top by `z`.
   * Empty is the whole of what every manifest written before version 4 could say, and empty is
   * what [toComposeSpec] turns back into a spec with no `tracks` key at all - which is what lets
   * every engine keep the single-sequence path it takes today.
   *
   * An array rather than an optional key, unlike a clip's crop: there is no wire fast path to
   * protect here (the emptiness is tested when the spec is built, once) and every reader would
   * otherwise have to write `?? []` around a list that is conceptually always there.
   */
  videoTracks: EditVideoTrack[];
  /**
   * How long the post runs when that is MORE than the base track, in output ms. 0 is "as long as the
   * base track", which is what every manifest written before version 6 meant and what a post nobody
   * has pulled the end of still means.
   *
   * The base track used to be the whole answer, and that made the timeline as long as the footage on
   * its bottom row: a layer could be placed anywhere the base already reached and nowhere else. A
   * customer wanting a second video to play AFTER the first had nothing to drag it onto. So the post
   * gets a length of its own, and past the base track's last frame the picture is BLACK - which is
   * exactly what every engine already draws in the gaps a layer leaves, so there is no new kind of
   * frame here, only a new place to find one.
   *
   * Never shorter than the base track: the base is the spine of the post and a length that cut it
   * off would be a trim nobody asked for, made by dragging something else. [setPostDuration] holds
   * that floor, and the readers below take the larger of the two rather than trusting the number.
   */
  durationMs: number;
  /** Id from [FILTER_PRESETS]. */
  filterId: string;
  /** 0..1, how far the preset is applied. */
  filterIntensity: number;
  adjust: EditAdjust;
  /** The whole post's fit, and the default for a segment that carries no [EditClip.fit] of its own. */
  fit: EditFit;
  /** Mutes every clip's own sound without touching music or voiceover. */
  originalMuted: boolean;
  /** Bottom to top: a later layer is drawn over an earlier one, in the preview and in the render. */
  overlays: EditOverlay[];
  /**
   * The things in the footage the Track tool has followed, in the order they were made: layers of their
   * own, which overlays follow by [OverlayFollow.trackId]. They draw nothing themselves. Absent is none,
   * which is every manifest written before version 21 and every post nobody has tracked in, and what
   * [toComposeSpec] never reads: a following layer goes on the wire as its motion keys. At most `MAX_TRACKS`.
   */
  tracks?: EditTrack[];
  music: EditMusic | null;
  /** Absent in older drafts, which continue to use the single `music` field. */
  audioTracks?: EditAudioTrack[];
  /**
   * The audio effect layers, bottom to top: a later layer works on what the ones before it made, where
   * they cover the same moment, as a later picture layer is drawn over an earlier one. Absent is none,
   * which is every manifest written before version 18 and every post nobody has put one on, and what
   * [toComposeSpec] turns into no `effects` on the wire. Like [audioTracks], optional so a post without
   * any is stored exactly as before.
   */
  audioEffects?: EditAudioEffect[];
  /** Sorted by `startMs`, never overlapping. */
  voiceovers: EditVoiceover[];
  /**
   * Where the camera closes in on part of the picture, on the OUTPUT timeline like the overlays - a
   * clip trimmed earlier in the post slides its footage under a zoom exactly as it does under text.
   * Sorted by `startMs` and never overlapping, because there is one camera; two may touch, and then
   * the camera pans between them.
   *
   * Always present, like [videoTracks]. Empty is every manifest written before version 10, and empty
   * is what [toComposeSpec] turns back into a spec with no `camera` key at all.
   */
  zooms: EditZoom[];
  /**
   * The frame the post is rendered at, and the frame every fraction here is a fraction OF.
   *
   * Always present, like [videoTracks] and for the same reason: every reader needs it, an absent
   * one would have to be defaulted at each of them, and a post that carries [DEFAULT_OUTPUT]
   * explicitly is the post that was always being made. A manifest written before version 7 has no
   * `output` key and [normaliseManifest] gives it that same default, so it reopens unchanged.
   */
  output: EditOutput;
  /**
   * The colour of the canvas, `#rrggbb`: what shows wherever no video picture is drawn - around a
   * video placed smaller than the frame, in a clip's letterbox bars, past the end of the base track.
   * It is what turns two videos placed with room around them into the cards on a page every
   * screenshot-style post is.
   *
   * Absent is black, which is every manifest written before version 13 and every post nobody has
   * coloured - and absent is what [toComposeSpec] turns into no `background` key at all. Optional
   * rather than always present like [output] for that reason: black is the frame every engine has
   * always drawn, so a post that carries none is exactly the post that was always being made.
   */
  background?: string;
}

/** One canvas colour a picker offers: the colour, and the name a screen reader says for it. */
export interface BackgroundColor {
  colour: string;
  label: string;
}

/**
 * The canvas colours a picker offers, in its order: black first, because it is where every post
 * starts, then the light and dark neutrals a screenshot-style post is laid on, then the text
 * palette's colours. Any `#rrggbb` is a valid [EditManifest.background]; these are the ones offered.
 */
export const BACKGROUND_COLORS: readonly BackgroundColor[] = Object.freeze([
  { colour: '#000000', label: 'Black' },
  { colour: '#ffffff', label: 'White' },
  { colour: '#f2f2f7', label: 'Light grey' },
  { colour: '#d1d1d6', label: 'Silver' },
  { colour: '#8e8e93', label: 'Grey' },
  { colour: '#1c1c1e', label: 'Charcoal' },
  { colour: '#f5e6c8', label: 'Cream' },
  { colour: '#ffd23f', label: 'Yellow' },
  { colour: '#ff8a3d', label: 'Orange' },
  { colour: '#ff3b5c', label: 'Red' },
  { colour: '#ff5cc8', label: 'Pink' },
  { colour: '#9b5cff', label: 'Purple' },
  { colour: '#3d6bff', label: 'Blue' },
  { colour: '#3dc2ff', label: 'Sky blue' },
  { colour: '#2ee6a6', label: 'Mint' },
  { colour: '#a6ff2e', label: 'Lime' },
  { colour: '#0b8e87', label: 'Teal' },
  { colour: '#4b1b5a', label: 'Plum' },
]);

/**
 * A stored canvas colour as [EditManifest.background] keeps one: `#rrggbb` in lower case, or
 * `undefined` for black and for anything that is not a colour - the absent key, so a post coloured
 * black and back is the post it was before, down to its keys.
 */
export function normaliseBackground(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) return undefined;
  const colour = value.toLowerCase();
  return colour === '#000000' ? undefined : colour;
}

/** A `#rrggbb` colour as the wire carries one: three 0..1 channels. */
export function backgroundRgb(colour: string): [number, number, number] {
  const channel = (at: number): number => round4(parseInt(colour.slice(at, at + 2), 16) / 255);
  return [channel(1), channel(3), channel(5)];
}

/* -------------------------------------------------------------------------------------------- */

/**
 * The shape and size of the finished post.
 *
 * It is the frame every fraction in this manifest is a fraction OF: a clip's rectangle, a layer's
 * centre, a crop. Changing it therefore changes what the whole post means, which is why it lives
 * here beside them rather than being handed to the render at the end.
 */
export interface EditOutput {
  width: number;
  height: number;
  fps: number;
}

/** 720x1280 at 30 fps - portrait, and what a vertical feed plays. */
export const DEFAULT_OUTPUT: EditOutput = { width: 720, height: 1280, fps: 30 };

/** Which way up the post is. Nothing else: a frame is one of these two shapes. */
export type OutputAspect = '9:16' | '16:9';

/**
 * A resolution, named by its SHORT side.
 *
 * The short side and not the long one, because the same choice has to name a portrait frame and a
 * landscape one: `1080p` is 1080x1920 standing up and 1920x1080 lying down, and a ladder written in
 * long sides would have to be read backwards for one of the two.
 */
export interface OutputQuality {
  id: string;
  label: string;
  /** The frame's shorter side in pixels. Even, as every H.264 encoder requires. */
  shortSide: number;
}

/**
 * What a customer may choose, smallest first.
 *
 * Whether a given platform can actually ENCODE each of them is a different question, asked of the
 * composer rather than assumed here: a phone from four years ago refuses 4K, a browser without an
 * H.264 encoder refuses everything above what its fallback can manage, and the sheet greys out what
 * comes back unsupported instead of offering a choice that would fail at the last step.
 */
export const OUTPUT_QUALITIES: readonly OutputQuality[] = [
  { id: '720p', label: '720P', shortSide: 720 },
  { id: '1080p', label: '1080P', shortSide: 1080 },
  { id: '2.7k', label: '2.7K', shortSide: 1520 },
  { id: '4k', label: '4K', shortSide: 2160 },
];

/** The frame rates on offer. 60 is smoother and twice the bitrate for the same picture. */
export const OUTPUT_FPS = [30, 60] as const;

/** The frame those three choices come to. */
export function outputFor(aspect: OutputAspect, qualityId: string, fps: number): EditOutput {
  const quality = OUTPUT_QUALITIES.find(one => one.id === qualityId) ?? OUTPUT_QUALITIES[0];
  const short = quality.shortSide;
  // 16:9 of a 1080 short side is 1920, and both sides stay even because 16/9 of any multiple of 9
  // is a whole number and these are all multiples of 8.
  const long = Math.round((short * 16) / 9 / 2) * 2;
  const upright = aspect === '9:16';
  return { width: upright ? short : long, height: upright ? long : short, fps: nearestFps(fps) };
}

/** Which way up a frame is. A square one counts as upright, as the default is. */
export function aspectOf(output: EditOutput): OutputAspect {
  return output.width > output.height ? '16:9' : '9:16';
}

/** The quality a frame is on, by its short side, or the nearest one below it. */
export function qualityOf(output: EditOutput): OutputQuality {
  const short = Math.min(output.width, output.height);
  let best = OUTPUT_QUALITIES[0];
  for (const quality of OUTPUT_QUALITIES) {
    if (quality.shortSide <= short + 1) best = quality;
  }
  return best;
}

function nearestFps(fps: number): number {
  return OUTPUT_FPS.reduce((best, one) => (Math.abs(one - fps) < Math.abs(best - fps) ? one : best), OUTPUT_FPS[0]);
}

/** A frame read off a stored post or a host's props, held to something an engine can encode. */
export function normaliseOutput(value: unknown): EditOutput {
  if (!value || typeof value !== 'object') return { ...DEFAULT_OUTPUT };
  const raw = value as Record<string, unknown>;
  // Even sides, because H.264 refuses an odd one and the failure comes at the end of the render.
  const width = evenWithin(num(raw['width'], DEFAULT_OUTPUT.width));
  const height = evenWithin(num(raw['height'], DEFAULT_OUTPUT.height));
  return { width, height, fps: nearestFps(num(raw['fps'], DEFAULT_OUTPUT.fps)) };
}

/** The sides a frame may have: not zero, not larger than the tallest rung of the ladder, and even. */
function evenWithin(value: number): number {
  const longest = Math.round((OUTPUT_QUALITIES[OUTPUT_QUALITIES.length - 1].shortSide * 16) / 9);
  return Math.round(clamp(value, 16, longest) / 2) * 2;
}

/**
 * The size of each layer kind at `scale` 1, as fractions of the OUTPUT width. The rasteriser draws
 * at `base * scale`, and the preview sizes the resulting bitmap by `wPx / DEFAULT_OUTPUT.width` of
 * its own width - so both agree without either knowing the other's pixel density.
 */
export const OVERLAY_BASE = {
  /** Font size of a text layer. */
  textFont: 0.065,
  /** Widest a line of text may run before it wraps, at scale 1. */
  textWrap: 0.86,
  /** Glyph size of an emoji. */
  emoji: 0.2,
  /** Width of a bundled sticker. */
  sticker: 0.34,
  /** Width of a photo. */
  image: 0.5,
} as const;

/** Every layer kind together. More than this and a mid-range phone runs out of bitmap memory. */
export const MAX_LAYERS = 30;

/**
 * How many video layers a post may hold, the BASE TRACK INCLUDED - so sixteen is the base and
 * fifteen more. How many pictures belong on the frame is the customer's to decide, and this number
 * is not an opinion about it.
 *
 * It used to be a playback budget, and that was the wrong place for one. The EXPORT composites
 * offline: nothing there is racing a frame deadline, a layer that costs more only makes the render
 * take longer, and neither engine has a structural reason to stop at two. What the LIVE PREVIEW can
 * decode at once is a real limit, but it is a different number in a different place. It belongs to
 * the preview, which is where a dropped frame is actually felt and which is free to show a still
 * for a layer it cannot play while the render still draws every one of them.
 *
 * A ceiling stays because the parsers need one to refuse with. A spec asking for hundreds of layers
 * is a caller bug, and it has to come back as a sentence naming the limit rather than as an
 * out-of-memory kill with nothing in the log to read. Sixteen is where absurdity starts rather than
 * where a phone starts to struggle: a collage a person builds by hand on a phone screen does not
 * reach it, and a spec past it was not built by a person.
 */
export const MAX_VIDEO_TRACKS = 16;

/**
 * The longest a post may run, tail and all: half an hour.
 *
 * A ceiling on absurdity rather than an opinion about length, like [MAX_VIDEO_TRACKS]. The end of
 * the timeline is dragged, and a drag with nothing to stop it can be carried for as long as a finger
 * holds at the edge of the screen - so there has to be a number, and it has to be one no post a
 * person builds by hand on a phone will ever reach.
 */
export const MAX_POST_MS = 30 * 60 * 1000;

/** The shortest a clip segment may become. */
export const MIN_CLIP_MS = 200;

/** The shortest a layer, a music section or a voiceover may become. */
export const MIN_LAYER_MS = 100;

/**
 * How long a sound's fade in or fade out is when the volume sheet's switch turns it on, and the fade
 * out a newly added sound starts with. A second: long enough to hear as a fade rather than a soft
 * edge, short enough not to bury the first beat of a short post.
 */
export const MUSIC_FADE_MS = 1000;
/** The shortest and longest the volume sheet's fade slider sets, and its step. */
export const MIN_MUSIC_FADE_MS = 100;
export const MAX_MUSIC_FADE_MS = 10_000;
export const MUSIC_FADE_STEP_MS = 100;

export const MIN_SCALE = 0.2;
export const MAX_SCALE = 6;

/**
 * The smallest a crop or a placement rectangle may become, as a fraction of the frame. This is a
 * degeneracy floor and not a matter of taste - a zero-width rectangle is a black frame, and the
 * native parsers reject `w <= 0` outright - so a crop tool wanting to stop the customer zooming
 * past the source's real resolution has to impose its own, tighter, limit on top.
 */
export const MIN_RECT_SIZE = 0.01;

/**
 * The largest a clip's placement rectangle may be, as a multiple of the frame.
 *
 * A placement is free of the frame's edges (see [normalisePlacement]), so its size has to stop
 * somewhere or a pinch could ask for a rectangle a thousand frames wide. Two is what the renderers
 * can take rather than a matter of taste: a clip on an extra video layer is drawn into a texture of
 * its rectangle's own size, and twice a 1080x1920 output is 2160x3840, still inside the 4096 every
 * GL implementation this package runs on guarantees. A crop has no such cap and needs none - there
 * is nothing outside a source frame to sample.
 */
export const MAX_PLACEMENT_SIZE = 2;

/**
 * How much of a clip's placement rectangle has to stay ON the frame, as a fraction of it.
 *
 * The only limit left on where a video may be put. A customer pushing one off an edge is framing
 * the shot - a strip of it along the bottom, a corner of it behind a caption - so the rule has to
 * let them go on until almost nothing of it is left, and stop only where the video would be gone
 * altogether: a rectangle with no part of it on the frame is invisible in the preview, invisible in
 * the render, and impossible to get a finger back onto.
 *
 * A twelfth of the frame is roughly 60px across a 720 wide output and 105 down a 1280 tall one,
 * which is a strip a thumb can still find. A rectangle SMALLER than this keeps all of itself on the
 * frame instead, because a video a twentieth of the frame wide cannot leave a twelfth of itself
 * behind.
 */
export const MIN_ON_FRAME = 1 / 12;

/**
 * How far a placement of this size may run in one axis: from `min` (pushed off the near edge) to
 * `max` (pushed off the far one), as the rectangle's own leading edge.
 *
 * One function for both axes and for all four of the places that enforce this - the manifest, the
 * gesture that writes it, and the three parsers that read it off the wire - because the same post
 * has to be the same picture on every engine.
 */
export function placementRange(size: number): { min: number; max: number } {
  const kept = Math.min(size, MIN_ON_FRAME);
  return { min: kept - size, max: 1 - kept };
}

/**
 * How close to the edges of the frame still counts as the whole frame. One unit of the four-decimal
 * rounding a rectangle is stored at, so a crop box dragged back into the corners collapses to
 * "absent" rather than sitting one ten-thousandth off it and costing every engine its fast path.
 */
const FULL_FRAME_EPSILON = 1e-4;

export const SPEED_CHIPS = [0.5, 1, 1.5, 2, 3] as const;
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 4;

/**
 * A speed as the manifest stores it: held to [MIN_SPEED]..[MAX_SPEED] and rounded to the hundredth the
 * Speed sheet's slider moves in. Anything that is not a number is 1x. One function for a clip and a
 * sound, so the two can never come to store the same speed differently.
 */
export function normaliseSpeed(speed: number): number {
  return Number.isFinite(speed) ? Math.round(clamp(speed, MIN_SPEED, MAX_SPEED) * 100) / 100 : 1;
}

export const TEXT_COLORS = [
  '#ffffff',
  '#000000',
  '#ff3b5c',
  '#ff8a3d',
  '#ffd23f',
  '#a6ff2e',
  '#2ee6a6',
  '#3dc2ff',
  '#3d6bff',
  '#9b5cff',
  '#ff5cc8',
  '#f5e6c8',
  '#8e8e93',
  '#0b8e87',
  '#4b1b5a',
];

/**
 * A ceiling one particular host happens to have, kept only because an app may want the number.
 *
 * Nothing here applies it on its own. A render size is the host's policy and not this package's:
 * one app posts to a server with a 100MB limit and offers 720p and 1080p, another builds 4K for a
 * different purpose entirely, and a bitrate quietly held down to somebody else's ceiling would make
 * the second app's 4K a bigger, softer 1080p. A host with this limit says so as
 * [EditorOutputOptions.maxBytes], which the quality sheet warns against and every render engine
 * holds the file to; a host that says nothing gets no ceiling.
 */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/**
 * A size ceiling as every part of the package reads one: whole bytes, or null for none.
 *
 * Rounded down, as `ComposeSpecParser` reads it on iOS and Android, which changes no answer for a
 * ceiling of a byte or more - a file is a whole number of bytes, and past 1000.7 exactly when past
 * 1000 - and keeps the `too_large` message the same on all three. Anything that does not round down
 * to at least one byte - absent, not a number, not finite, zero, negative, or a fraction under one -
 * is no ceiling rather than a zero, which would fail every render and mark every rung of the quality
 * sheet. So the test is made on the rounded number: made before rounding, `0.5` would pass as
 * positive and come out a ceiling of 0.
 *
 * Read in one place because the host's options (and through them the quality sheet), [toComposeSpec]
 * and the web engine all read it, and a rule written out in each of them is a rule that drifts.
 */
export function byteCeiling(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const bytes = Math.floor(value);
  return bytes > 0 ? bytes : null;
}

/**
 * Enough bitrate to make a frame of THIS size look like the source, and nothing to do with how big
 * the resulting file is. A host that has a size limit expresses it by the rungs of the ladder it
 * offers and by [EditorOutputOptions.maxBytes], both of which it can explain to its customer; a
 * bitrate secretly reduced to fit somebody's upload endpoint is one nobody can see and everybody
 * blames the encoder for.
 */
export function videoBitrateFor(output: EditOutput = DEFAULT_OUTPUT): number {
  return Math.max(1_200_000, idealBitrate(output));
}

/**
 * Bits per pixel per frame: what H.264 needs to keep a frame of THIS size looking like the source.
 *
 * A rate is a property of the frame and not a number that can be fixed once. 4 Mbps is generous at
 * 720x1280 and is a smear at 4K, which is the whole reason this exists: the old ceiling was a
 * constant, and offering a customer 4K while handing the encoder a 720p budget would have given
 * them a bigger, softer video and called it higher quality.
 *
 * A twelfth of a bit per pixel is around the knee of the curve for H.264 at these sizes: 2.3 Mbps
 * at 720x1280/30, 5.2 at 1080x1920/30, 41 at 4K/60.
 */
const BITS_PER_PIXEL = 1 / 12;

function idealBitrate(output: EditOutput): number {
  const pixels = Math.max(1, output.width * output.height);
  return Math.round(pixels * Math.max(1, output.fps) * BITS_PER_PIXEL);
}

/**
 * Roughly how big the finished file will be, for the sheet to show before anyone commits to it.
 *
 * Video plus the 128 kbps of audio every spec carries, which is small enough at these rates to be
 * noise and large enough on a long post to be worth not pretending about. It is an estimate in the
 * honest sense: a still shot comes out well under it and a handheld one in a busy room comes close,
 * because that is what a bitrate MEANS to an encoder that is allowed to spend less.
 */
export function estimatedBytes(totalMs: number, output: EditOutput): number {
  const seconds = Math.max(0, totalMs / 1000);
  const bits = (videoBitrateFor(output) + 128_000) * seconds;
  return Math.round(bits / 8);
}

/* -------------------------------------------------------------------------------------------- */
/* Colour                                                                                         */
/* -------------------------------------------------------------------------------------------- */

export type FilterCategory = 'trending' | 'film' | 'food' | 'portrait' | 'landscape' | 'vintage' | 'mono';

export interface FilterPreset {
  id: string;
  label: string;
  category: FilterCategory;
  ops: FilterOp[];
}

export const FILTER_CATEGORIES: { id: FilterCategory; label: string }[] = [
  { id: 'trending', label: 'Trending' },
  { id: 'film', label: 'Film' },
  { id: 'food', label: 'Food' },
  { id: 'portrait', label: 'Portrait' },
  { id: 'landscape', label: 'Landscape' },
  { id: 'vintage', label: 'Vintage' },
  { id: 'mono', label: 'B&W' },
];

/**
 * Every preset is CSS Filter Effects maths. That is what lets a preview drawn by the WebView with
 * `filter:` and the frames the native encoder writes agree without anyone tuning one against the
 * other - both read the same numbers. Tints always come last in a preset, for the reason given on
 * [resolveFilterOps].
 */
export const FILTER_PRESETS: FilterPreset[] = [
  { id: 'none', label: 'Original', category: 'trending', ops: [] },
  {
    id: 'crisp',
    label: 'Crisp',
    category: 'trending',
    ops: [
      { op: 'contrast', amount: 1.1 },
      { op: 'saturate', amount: 1.1 },
    ],
  },
  {
    id: 'vivid',
    label: 'Vivid',
    category: 'trending',
    ops: [
      { op: 'saturate', amount: 1.4 },
      { op: 'contrast', amount: 1.12 },
    ],
  },
  {
    id: 'warm',
    label: 'Warm',
    category: 'trending',
    ops: [
      { op: 'saturate', amount: 1.15 },
      { op: 'brightness', amount: 1.03 },
      { op: 'tint', rgb: [255, 168, 72], alpha: 0.1 },
    ],
  },
  {
    id: 'golden',
    label: 'Golden',
    category: 'trending',
    ops: [
      { op: 'saturate', amount: 1.25 },
      { op: 'contrast', amount: 1.05 },
      { op: 'tint', rgb: [255, 186, 66], alpha: 0.18 },
    ],
  },
  {
    id: 'cool',
    label: 'Cool',
    category: 'trending',
    ops: [
      { op: 'saturate', amount: 1.05 },
      { op: 'tint', rgb: [72, 148, 255], alpha: 0.12 },
    ],
  },
  {
    id: 'fade',
    label: 'Fade',
    category: 'trending',
    ops: [
      { op: 'contrast', amount: 0.85 },
      { op: 'brightness', amount: 1.08 },
      { op: 'saturate', amount: 0.85 },
    ],
  },
  /*
   * The looks a template grades with. A colour matrix is linear, so it cannot tone shadows and
   * highlights apart the way a grading suite does - but it has two handles that differ between them:
   * a tint lifts every channel by a fixed amount, which shows most in the shadows, and sepia gains
   * red more than blue, which shows most in the highlights. Set against each other they give the
   * cool shadows and warm light of a graded film without a shader of its own, and every engine
   * already folds both.
   */
  {
    id: 'y2k',
    label: 'Y2K',
    category: 'trending',
    ops: [
      // A compact digital camera with its flash on: bright, punchy and a little cold.
      { op: 'brightness', amount: 1.05 },
      { op: 'contrast', amount: 1.1 },
      { op: 'saturate', amount: 1.18 },
      { op: 'tint', rgb: [150, 172, 255], alpha: 0.07 },
    ],
  },
  {
    id: 'cyber',
    label: 'Cyber',
    category: 'trending',
    ops: [
      // Reds turned toward magenta and blues toward cyan by a small hue turn, then shadows lifted
      // violet: neon signs in the rain, without pushing a face purple.
      { op: 'contrast', amount: 1.12 },
      { op: 'saturate', amount: 1.22 },
      { op: 'hueRotate', degrees: -10 },
      { op: 'brightness', amount: 0.98 },
      { op: 'tint', rgb: [96, 36, 176], alpha: 0.08 },
    ],
  },
  {
    id: 'cinematic',
    label: 'Cinematic',
    category: 'film',
    ops: [
      // Teal shadows and warm light: sepia warms what is bright, the teal tint cools what is dark.
      { op: 'contrast', amount: 1.12 },
      { op: 'saturate', amount: 0.92 },
      { op: 'sepia', amount: 0.28 },
      { op: 'brightness', amount: 1.02 },
      { op: 'tint', rgb: [0, 84, 150], alpha: 0.11 },
    ],
  },
  {
    id: 'moody',
    label: 'Moody',
    category: 'film',
    ops: [
      // Muted and a little dark, with the blacks lifted to slate so it reads as matte, not murky.
      { op: 'saturate', amount: 0.72 },
      { op: 'brightness', amount: 0.96 },
      { op: 'tint', rgb: [40, 58, 70], alpha: 0.15 },
    ],
  },
  {
    id: 'kodak',
    label: 'Kodak',
    category: 'film',
    ops: [
      // A warm consumer stock: golden skin, rich warm colour, soft contrast.
      { op: 'sepia', amount: 0.12 },
      { op: 'saturate', amount: 1.14 },
      { op: 'contrast', amount: 1.04 },
      { op: 'brightness', amount: 1.03 },
      { op: 'tint', rgb: [255, 186, 116], alpha: 0.06 },
    ],
  },
  {
    id: 'fuji',
    label: 'Fuji',
    category: 'film',
    ops: [
      // The cooler stock: greens toward cyan, reds toward orange, and a mint cast in the shadows.
      { op: 'hueRotate', degrees: 6 },
      { op: 'saturate', amount: 1.06 },
      { op: 'contrast', amount: 1.05 },
      { op: 'brightness', amount: 1.03 },
      { op: 'tint', rgb: [80, 176, 156], alpha: 0.06 },
    ],
  },
  {
    id: 'tasty',
    label: 'Tasty',
    category: 'food',
    ops: [
      { op: 'saturate', amount: 1.3 },
      { op: 'contrast', amount: 1.08 },
      { op: 'tint', rgb: [255, 150, 60], alpha: 0.06 },
    ],
  },
  {
    id: 'fresh',
    label: 'Fresh',
    category: 'food',
    ops: [
      { op: 'saturate', amount: 1.2 },
      { op: 'brightness', amount: 1.05 },
      { op: 'tint', rgb: [140, 255, 170], alpha: 0.05 },
    ],
  },
  {
    id: 'bakery',
    label: 'Bakery',
    category: 'food',
    ops: [
      { op: 'sepia', amount: 0.2 },
      { op: 'saturate', amount: 1.15 },
      { op: 'brightness', amount: 1.05 },
    ],
  },
  {
    id: 'espresso',
    label: 'Espresso',
    category: 'food',
    ops: [
      { op: 'contrast', amount: 1.15 },
      { op: 'saturate', amount: 0.9 },
      { op: 'sepia', amount: 0.25 },
      { op: 'brightness', amount: 0.95 },
    ],
  },
  {
    id: 'pure',
    label: 'Pure',
    category: 'portrait',
    ops: [
      { op: 'brightness', amount: 1.06 },
      { op: 'contrast', amount: 0.95 },
      { op: 'saturate', amount: 0.95 },
    ],
  },
  {
    id: 'glow',
    label: 'Glow',
    category: 'portrait',
    ops: [
      { op: 'brightness', amount: 1.08 },
      { op: 'saturate', amount: 1.05 },
      { op: 'tint', rgb: [255, 200, 200], alpha: 0.06 },
    ],
  },
  {
    id: 'peach',
    label: 'Peach',
    category: 'portrait',
    ops: [
      { op: 'saturate', amount: 1.05 },
      { op: 'tint', rgb: [255, 170, 140], alpha: 0.1 },
    ],
  },
  {
    id: 'sunrise',
    label: 'Sunrise',
    category: 'landscape',
    ops: [
      { op: 'saturate', amount: 1.2 },
      { op: 'tint', rgb: [255, 140, 90], alpha: 0.12 },
    ],
  },
  {
    id: 'ocean',
    label: 'Ocean',
    category: 'landscape',
    ops: [
      { op: 'saturate', amount: 1.1 },
      { op: 'hueRotate', degrees: -8 },
      { op: 'tint', rgb: [60, 160, 255], alpha: 0.1 },
    ],
  },
  {
    id: 'forest',
    label: 'Forest',
    category: 'landscape',
    ops: [
      { op: 'saturate', amount: 1.15 },
      { op: 'hueRotate', degrees: 8 },
      { op: 'contrast', amount: 1.05 },
    ],
  },
  {
    id: 'dusk',
    label: 'Dusk',
    category: 'landscape',
    ops: [
      // The last of the light: a little darker, and a rose-violet cast over a warm sky.
      { op: 'brightness', amount: 0.96 },
      { op: 'contrast', amount: 1.05 },
      { op: 'saturate', amount: 1.1 },
      { op: 'hueRotate', degrees: -5 },
      { op: 'tint', rgb: [210, 96, 150], alpha: 0.09 },
    ],
  },
  {
    id: 'retro',
    label: 'Retro',
    category: 'vintage',
    ops: [
      { op: 'sepia', amount: 0.35 },
      { op: 'contrast', amount: 0.95 },
      { op: 'brightness', amount: 1.05 },
      { op: 'tint', rgb: [255, 210, 150], alpha: 0.08 },
    ],
  },
  {
    id: 'polaroid',
    label: 'Polaroid',
    category: 'vintage',
    ops: [
      { op: 'contrast', amount: 0.9 },
      { op: 'brightness', amount: 1.1 },
      { op: 'saturate', amount: 0.8 },
      { op: 'tint', rgb: [255, 240, 200], alpha: 0.08 },
    ],
  },
  {
    id: 'seventies',
    label: '1970',
    category: 'vintage',
    ops: [
      { op: 'sepia', amount: 0.5 },
      { op: 'saturate', amount: 1.2 },
      { op: 'hueRotate', degrees: -10 },
    ],
  },
  {
    id: 'sepia',
    label: 'Sepia',
    category: 'vintage',
    ops: [
      // An old print's brown, with a touch of contrast back so it is not a flat wash.
      { op: 'sepia', amount: 0.88 },
      { op: 'contrast', amount: 1.06 },
      { op: 'brightness', amount: 1.03 },
    ],
  },
  {
    id: 'mono',
    label: 'Mono',
    category: 'mono',
    ops: [
      { op: 'grayscale', amount: 1 },
      { op: 'contrast', amount: 1.08 },
    ],
  },
  {
    id: 'noir',
    label: 'Noir',
    category: 'mono',
    ops: [
      { op: 'grayscale', amount: 1 },
      { op: 'contrast', amount: 1.35 },
      { op: 'brightness', amount: 0.92 },
    ],
  },
  {
    id: 'silver',
    label: 'Silver',
    category: 'mono',
    ops: [
      { op: 'grayscale', amount: 1 },
      { op: 'brightness', amount: 1.1 },
      { op: 'contrast', amount: 0.9 },
    ],
  },
];

export interface AdjustSlider {
  id: keyof EditAdjust;
  label: string;
  /** -1 for the two-sided sliders, 0 for `fade`. */
  min: -1 | 0;
}

export const ADJUST_SLIDERS: AdjustSlider[] = [
  { id: 'brightness', label: 'Brightness', min: -1 },
  { id: 'contrast', label: 'Contrast', min: -1 },
  { id: 'saturation', label: 'Saturation', min: -1 },
  { id: 'warmth', label: 'Warmth', min: -1 },
  { id: 'tint', label: 'Tint', min: -1 },
  { id: 'fade', label: 'Fade', min: 0 },
];

export function neutralAdjust(): EditAdjust {
  return { brightness: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0, fade: 0 };
}

export function filterPreset(id: string): FilterPreset {
  return FILTER_PRESETS.find(preset => preset.id === id) ?? FILTER_PRESETS[0];
}

/**
 * A preset's ops pulled toward identity. `k` of 1 is the preset as designed and 0 is no change:
 * multiplicative amounts move toward 1, the "how much" ops toward 0, angles toward 0 degrees and a
 * tint toward transparent.
 */
export function scaleOps(ops: FilterOp[], k: number): FilterOp[] {
  const t = clamp(k, 0, 1);
  if (t === 1) return ops;
  return ops.map((op): FilterOp => {
    switch (op.op) {
      case 'brightness':
      case 'contrast':
      case 'saturate':
        return { op: op.op, amount: round4(1 + (op.amount - 1) * t) };
      case 'sepia':
      case 'grayscale':
        return { op: op.op, amount: round4(op.amount * t) };
      case 'hueRotate':
        return { op: 'hueRotate', degrees: round4(op.degrees * t) };
      case 'tint':
        return { op: 'tint', rgb: op.rgb, alpha: round4(op.alpha * t) };
    }
  });
}

/** The Adjust sliders as CSS maths. Neutral sliders contribute nothing at all. */
export function adjustOps(adjust: EditAdjust): FilterOp[] {
  const ops: FilterOp[] = [];
  const a = { ...neutralAdjust(), ...adjust };
  if (a.brightness) ops.push({ op: 'brightness', amount: round4(1 + 0.4 * a.brightness) });
  if (a.contrast) ops.push({ op: 'contrast', amount: round4(1 + 0.4 * a.contrast) });
  if (a.saturation) ops.push({ op: 'saturate', amount: round4(1 + 0.6 * a.saturation) });
  if (a.fade > 0) {
    ops.push({ op: 'contrast', amount: round4(1 - 0.3 * a.fade) });
    ops.push({ op: 'saturate', amount: round4(1 - 0.15 * a.fade) });
  }
  if (a.warmth > 0) ops.push({ op: 'tint', rgb: [255, 160, 60], alpha: round4(0.14 * a.warmth) });
  if (a.warmth < 0) ops.push({ op: 'tint', rgb: [60, 140, 255], alpha: round4(0.14 * -a.warmth) });
  if (a.tint > 0) ops.push({ op: 'tint', rgb: [255, 60, 220], alpha: round4(0.1 * a.tint) });
  if (a.tint < 0) ops.push({ op: 'tint', rgb: [60, 230, 90], alpha: round4(0.1 * -a.tint) });
  return ops;
}

/**
 * The whole colour pipeline the render runs: the preset at its intensity, then the Adjust sliders.
 *
 * Tints are moved to the end. The preview can only draw a tint as a translucent layer ON TOP of a
 * CSS-filtered video, so every tint lands after every other op there whatever order the list says;
 * putting them last here is what makes the native render do the same thing.
 */
export function resolveFilterOps(manifest: Pick<EditManifest, 'filterId' | 'filterIntensity' | 'adjust'>): FilterOp[] {
  const all = [...scaleOps(filterPreset(manifest.filterId).ops, manifest.filterIntensity ?? 1), ...adjustOps(manifest.adjust ?? neutralAdjust())].filter(op => !isIdentityOp(op));
  return [...all.filter(op => op.op !== 'tint'), ...all.filter(op => op.op === 'tint')];
}

/**
 * The browser's reading of a filter stack, for a live preview: a CSS `filter` string plus the tints,
 * which CSS has no filter function for and a host draws as translucent layers on top, in order.
 * `tint` is the last of them, for callers that only ever had one.
 */
export function cssFor(ops: FilterOp[]): { filter: string; tints: string[]; tint: string | null } {
  const parts: string[] = [];
  const tints: string[] = [];
  for (const op of ops) {
    switch (op.op) {
      case 'brightness':
        parts.push(`brightness(${op.amount})`);
        break;
      case 'contrast':
        parts.push(`contrast(${op.amount})`);
        break;
      case 'saturate':
        parts.push(`saturate(${op.amount})`);
        break;
      case 'sepia':
        parts.push(`sepia(${op.amount})`);
        break;
      case 'grayscale':
        parts.push(`grayscale(${op.amount})`);
        break;
      case 'hueRotate':
        parts.push(`hue-rotate(${op.degrees}deg)`);
        break;
      case 'tint':
        tints.push(`rgba(${op.rgb[0]}, ${op.rgb[1]}, ${op.rgb[2]}, ${op.alpha})`);
        break;
    }
  }
  return { filter: parts.join(' ') || 'none', tints, tint: tints[tints.length - 1] ?? null };
}

function isIdentityOp(op: FilterOp): boolean {
  switch (op.op) {
    case 'brightness':
    case 'contrast':
    case 'saturate':
      return op.amount === 1;
    case 'sepia':
    case 'grayscale':
      return op.amount === 0;
    case 'hueRotate':
      return op.degrees === 0;
    case 'tint':
      return op.alpha === 0;
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Framing                                                                                        */
/* -------------------------------------------------------------------------------------------- */

/**
 * A crop or placement rectangle brought inside the frame, or `undefined` for anything that is not
 * one. Absence is carried through deliberately: "no crop" has to stay a missing field all the way
 * to the wire, because every engine tests for exactly that to keep doing what it did before crops
 * existed, and a full-frame rectangle substituted in as a default would quietly cost that.
 *
 * The size the customer asked for is what is kept: a rectangle pushed off an edge slides back in
 * rather than being squashed against it. Squashing is the other reading of "clamp so `x + w <= 1`",
 * and it turns a crop dragged all the way to the right edge into a zero-width one - a black frame,
 * and a shape the native parsers refuse.
 *
 * Four numbers and nothing else, so this stays the reader for a crop. A placement's angle comes
 * back from [normalisePlacement] instead, because nothing turns the part of a source that is kept.
 */
export function normaliseRect(value: unknown): EditRect | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  // Rounded before the corner is clamped against it, not after: rounding a corner up once the room
  // for it had already been worked out could push `x + w` a ten-thousandth past 1 and hand the
  // native parsers a rectangle they would have to clamp all over again.
  const w = round4(clamp(num(raw['w'], 1), MIN_RECT_SIZE, 1));
  const h = round4(clamp(num(raw['h'], 1), MIN_RECT_SIZE, 1));
  return {
    x: Math.min(round4(clamp(num(raw['x'], 0), 0, 1)), round4(1 - w)),
    y: Math.min(round4(clamp(num(raw['y'], 0), 0, 1)), round4(1 - h)),
    w,
    h,
  };
}

/**
 * A placement rectangle with its angle kept, or `undefined` for anything that is not one.
 *
 * A placement is FREE of the frame, and that is the whole difference between it and a crop. A crop
 * names a part of a source and there is nothing outside a source to name, so [normaliseRect] holds
 * one inside the unit square; a placement says where a picture is DRAWN, and a customer who pushes
 * a video off the side of the canvas means the part that hangs over to be cut off by the frame -
 * the arrangement every phone editor is built on. So `x` and `y` may be negative, `x + w` may pass
 * 1, and the size may run to [MAX_PLACEMENT_SIZE] of the frame.
 *
 * What is held instead is a STRIP of it on the frame, [MIN_ON_FRAME] wide, and nothing else. That
 * is the whole of the limit: a customer can push a video until only that strip of it is showing,
 * which is what framing a shot along an edge actually asks for. It stops there because a rectangle
 * with no part of it on the frame is invisible in the preview, invisible in the render, and
 * impossible to get a finger back onto.
 *
 * The angle is NOT wrapped into a single turn. An overlay's is not either, a gesture spun twice
 * round keeps its total that way, and every engine reduces the angle itself the moment it takes a
 * sine of it. An upright angle is dropped rather than stored as 0, so a rectangle turned and put
 * back is the rectangle it was before anybody touched it, down to its keys.
 */
export function normalisePlacement(value: unknown): EditPlacement | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const w = round4(clamp(num(raw['w'], 1), MIN_RECT_SIZE, MAX_PLACEMENT_SIZE));
  const h = round4(clamp(num(raw['h'], 1), MIN_RECT_SIZE, MAX_PLACEMENT_SIZE));
  // The corner is rounded BEFORE it is held, never after: rounded once the room for it had already
  // been worked out, it could land a ten-thousandth past the bound and hand the native parsers a
  // placement they would have to hold all over again - the trap [normaliseRect] steps around too.
  const across = placementRange(w);
  const down = placementRange(h);
  const rect: EditPlacement = {
    x: clamp(round4(num(raw['x'], 0)), across.min, across.max),
    y: clamp(round4(num(raw['y'], 0)), down.min, down.max),
    w,
    h,
  };
  const deg = round4(num(raw['rotationDeg'], 0));
  return deg % 360 === 0 ? rect : { ...rect, rotationDeg: deg };
}

/** Whether two frames are the same frame. */
export function sameOutput(a: EditOutput, b: EditOutput): boolean {
  return a.width === b.width && a.height === b.height && a.fps === b.fps;
}

/** A rectangle's angle in clockwise degrees, with an absent one counting as upright. */
export function rectRotationDeg(rect: EditPlacement | null | undefined): number {
  return rect?.rotationDeg ?? 0;
}

/**
 * Whether a rectangle stands exactly as it was drawn. Any whole number of turns does, which is why
 * this is a question rather than a comparison against 0.
 */
export function isUprightRect(rect: EditPlacement | null | undefined): boolean {
  return rectRotationDeg(rect) % 360 === 0;
}

/**
 * Whether a rectangle covers the whole frame, which is the same thing as not having one. Absent
 * answers true, so a caller can ask this one question instead of two.
 *
 * A TURNED rectangle never does, whatever its four numbers say: the whole frame at an angle shows
 * black in the corners, which is a picture the customer asked for and not an absence.
 */
export function isFullFrameRect(rect: EditPlacement | null | undefined): boolean {
  if (!rect) return true;
  if (!isUprightRect(rect)) return false;
  // Each of the four against the frame's own number in BOTH directions. A crop can only ever be
  // smaller than the frame and inside it, so one-sided tests read the same for one - but a
  // placement may hang off an edge and may be larger than the frame, and `x <= 0` alone would
  // call a video pushed half off the left side "the whole frame" and throw its rectangle away.
  return (
    Math.abs(rect.x) <= FULL_FRAME_EPSILON && Math.abs(rect.y) <= FULL_FRAME_EPSILON && Math.abs(rect.w - 1) <= FULL_FRAME_EPSILON && Math.abs(rect.h - 1) <= FULL_FRAME_EPSILON
  );
}

/** Whether two rectangles say the same thing, with absent and full-frame counting as the same. */
export function sameRect(a: EditPlacement | null | undefined, b: EditPlacement | null | undefined): boolean {
  if (isFullFrameRect(a) && isFullFrameRect(b)) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && rectRotationDeg(a) === rectRotationDeg(b);
}

/**
 * Whether a segment is framed at all - cropped, placed in a rectangle, turned in one, or fitted
 * differently from the rest of the post. A whole-frame crop or upright whole-frame rectangle is
 * not: it renders exactly as no crop does, [toComposeSpec] leaves it off the wire for that reason,
 * and [isUntouched] has to agree or a customer who opened the crop tool and changed nothing would
 * pay for a re-encode.
 */
export function isClipFramed(clip: EditClip, manifestFit: EditFit = 'contain'): boolean {
  if (!isFullFrameRect(clip.crop)) return true;
  if (!isFullFrameRect(clip.rect)) return true;
  return clip.fit !== undefined && clip.fit !== manifestFit;
}

/* -------------------------------------------------------------------------------------------- */
/* Construction                                                                                   */
/* -------------------------------------------------------------------------------------------- */

export function defaultClipEdit(clipKey: string, durationMs: number, id: string = clipKey): EditClip {
  return {
    id,
    clipKey,
    inMs: 0,
    outMs: Math.max(100, Math.round(durationMs)),
    speed: 1,
    volume: 1,
    muted: false,
  };
}

/**
 * How long a picture is held when it lands on the timeline. Three seconds is what every phone
 * editor gives a photo: long enough to be seen, short enough that a run of them reads as a
 * slideshow rather than a wait.
 */
export const PICTURE_CLIP_MS = 3000;

/**
 * The "source" a picture is given, which is how far either of its handles can be pulled.
 *
 * Twice the longest post, with the segment starting in the middle of it, so that a picture can be
 * pulled out to the length of a whole post from EITHER end and no trim ever meets the source's own
 * edge. A picture's segment is placed there rather than at 0 because the left handle of a segment
 * at 0 can only ever shorten it, and a customer pulling a photo's left edge expects it to grow.
 */
export const PICTURE_SOURCE_MS = 2 * MAX_POST_MS;

/** Where a picture's segment starts in its source: the middle, so both handles have room. */
const PICTURE_IN_MS = MAX_POST_MS;

/** A picture segment running `lengthMs`, trimmed out of the middle of its source. */
export function defaultPictureEdit(clipKey: string, id: string = clipKey, lengthMs: number = PICTURE_CLIP_MS): EditClip {
  return {
    id,
    clipKey,
    inMs: PICTURE_IN_MS,
    outMs: PICTURE_IN_MS + Math.max(MIN_CLIP_MS, Math.round(lengthMs)),
    speed: 1,
    volume: 1,
    muted: false,
    image: true,
  };
}

export function emptyManifest(): EditManifest {
  return {
    version: MANIFEST_VERSION,
    clips: [],
    videoTracks: [],
    durationMs: 0,
    filterId: 'none',
    filterIntensity: 1,
    adjust: neutralAdjust(),
    /*
     * A clip FILLS the frame it is put in, and a shape that does not match is cropped rather than
     * bordered. It is what every editor a customer has used does - open one, add a clip, and the
     * picture is edge to edge - and the reason is the same in all of them: black bars are not a
     * decision anybody makes, they are what happens when nobody does, and a post is a thing to be
     * watched rather than a document to be preserved whole. `Fit` on the tool row puts the bars
     * back for the customer who wants all of the picture, which is a choice they can see.
     *
     * It is the whole post's fit, and so the default for every clip that carries none of its own:
     * a second clip of another shape added later fills the frame exactly as the first one did.
     */
    fit: 'cover',
    originalMuted: false,
    overlays: [],
    music: null,
    voiceovers: [],
    zooms: [],
    output: { ...DEFAULT_OUTPUT },
  };
}

/**
 * Brings any manifest this package has ever written up to the current shape, filling what an older
 * one did not have. Version 1 had one voiceover, no segment ids, text-only overlays sized by
 * `fontScale`, and no filter intensity or Adjust.
 *
 * Version 2 to version 3 adds nothing at all, on purpose: a version-2 manifest simply has no crop,
 * no placement rectangle and no per-segment fit, and absence is exactly what the renderer did
 * before those existed. Nothing is defaulted in on its behalf - a whole-frame crop written into
 * every clip would be the same picture but a different spec, and every engine would lose the fast
 * path it takes when the fields are missing. A version-2 manifest reopened today renders frame for
 * frame as it did.
 *
 * Version 3 to version 4 adds nothing either, for the same reason: a version-3 manifest simply has
 * no second video track, and an empty `videoTracks` is the whole of what one video layer ever
 * meant. The migration is the empty array, and [toComposeSpec] turns that back into a spec with no
 * `tracks` key - byte for byte the spec version 3 produced.
 *
 * Version 4 to version 5 adds nothing for the third time: a version-4 manifest simply has no angle
 * on any placement rectangle, and absent is upright, which is the only thing a rectangle could be
 * before. A `rotationDeg` of 0 is not written onto anything. It would be the same picture, a
 * different spec, and the end of the byte-for-byte guarantee that lets a single untouched clip be
 * posted without a re-encode.
 *
 * Version 7 to version 8 adds transitions between base clips, and nothing is written into an older
 * manifest for them: a version-7 manifest simply has no `transitionIn` on any clip, and absent is a
 * cut, which is all a boundary could be before.
 *
 * Version 8 to version 9 adds pictures on the timeline, and again nothing is written into an older
 * manifest: a version-8 manifest has no `image` on any segment, and absent is a video, which is all
 * a segment could be before.
 *
 * Version 9 to version 10 adds zooms, and nothing is written into an older manifest: a version-9
 * manifest has no `zooms`, which reads as `[]`, and an empty list is what [toComposeSpec] turns into a
 * spec with no `camera` key - byte for byte the spec version 9 produced. The bump itself matters: this
 * function rebuilds only the keys it knows, so an OLDER build reading a version-10 draft drops its
 * zooms, and the version is the only thing that says so.
 *
 * Version 10 to version 11 adds a layer's [OverlayCommon.animation], and nothing is written into an
 * older manifest: a version-10 layer has no `animation`, which is a cut in, a cut out and still, and
 * [toComposeSpec] sends it with no `motion` - byte for byte the spec version 10 produced. Bumped for
 * the reason version 10 was: an older build reading a version-11 draft drops every layer's moves.
 *
 * Version 11 to version 12 adds the music's [EditMusic.endMs], read as 0 from an older manifest:
 * "until the end", which is where every sound stopped before - byte for byte the spec version 11
 * produced. Bumped because an older build reading a version-12 draft plays a stopped sound to the end.
 *
 * Version 12 to version 13 adds a layer's [EditVideoTrack.layoutAnimation] and the post's
 * [EditManifest.background], and nothing is written into an older manifest: a version-12 layer has
 * no animation, which is an arrangement that holds for the whole post, and a version-12 post has no
 * background, which is black - and [toComposeSpec] sends neither, byte for byte the spec version 12
 * produced. Bumped because an older build reading a version-13 draft holds every split still and
 * paints a coloured canvas black.
 *
 * Version 13 to version 14 adds independent audio lanes. Older drafts have no `audioTracks` key;
 * their `music` stays as it was and continues to produce the original render specification.
 *
 * Version 14 to version 15 adds a sound's [EditMusic.speed], and nothing is written into an older
 * manifest: a version-14 sound has no `speed`, which is 1x, and [toComposeSpec] sends it with none -
 * byte for byte the spec version 14 produced. Bumped because an older build reading a version-15 draft
 * plays a sped-up sound at 1x, and runs a slowed one over whatever follows it on its lane.
 *
 * Version 15 to version 16 adds a sound's `effect`, and nothing is written into an older
 * manifest: a version-15 sound has no `effect`, which is the sound as it is, and [toComposeSpec] sends
 * it with none - byte for byte the spec version 15 produced. Bumped because an older build reading a
 * version-16 draft plays a megaphone's word in the speaker's own voice.
 *
 * Version 16 to version 17 adds a sound's `effectSettings` and the slow + reverb effect,
 * and nothing is written into an older manifest: a version-16 sound has no settings, which is its
 * effect at its defaults, and [toComposeSpec] sends exactly the steps version 16 sent. Bumped because
 * an older build reading a version-17 draft plays a slowed + reverb song at its slow speed with its
 * pitch kept and no room, and a megaphone at whatever its sliders were as one at their middles.
 *
 * Version 17 to version 18 moves the effects off the sounds and onto layers of their own
 * ([EditManifest.audioEffects]), which put everything heard in their window through them. A sound
 * saved with an `effect` is read as a layer over where it was heard, with its sliders; a slow +
 * reverb sound goes back to 1x and its speed becomes the layer's Slow, so the layer plays all of it
 * from its start as the sound played before ([soundEffectLayers]). What else is under such a layer
 * now goes through it too, which is the point of a layer. The layers stack, bottom to top, so two
 * sounds that had effects at the same time keep both, each layer over both sounds. Bumped because an
 * older build reading a version-18 draft drops every layer.
 *
 * Version 18 to version 19 adds a segment's [EditClip.focus], and nothing is written into an older
 * manifest: a version-18 segment has no `focus`, which is the footage as it is, and [toComposeSpec]
 * sends it with none - byte for byte the spec version 18 produced. Bumped because an older build
 * reading a version-19 draft shows every focused clip sharp from edge to edge.
 *
 * Version 19 to version 20 adds a segment's [EditClip.cutout] and a photo layer's
 * [ImageOverlay.cutout], and nothing is written into an older manifest: a version-19 segment or photo
 * has none, which is the footage as it is. Bumped because an older build reading a version-20 draft
 * shows every cut-out clip and photo with its background back.
 *
 * Version 20 to version 21 adds tracks, each a layer of its own: [EditManifest.tracks], followed by any
 * number of layers through [OverlayCommon.follow]. Nothing is written into an older manifest: a layer
 * of one has no `follow`, which is a layer that stays where it was put, and [toComposeSpec] sends it
 * with the motion it always had. Bumped because an older build reading a version-21 draft finds no track
 * on any layer and leaves every one of them standing where it was last put.
 *
 * Builds of the tracking work from before it met the cutout wrote "20" as well, for a layer that carried
 * a `track` of its own, and none of them was released. Such a layer is read all the same, whatever
 * version its manifest says: its `track` becomes a track of the post's ("Track 1", "Track 2", in layer
 * order) that the layer follows, pinned exactly as it was, so the draft plays back unchanged.
 */
export function normaliseManifest(input: unknown): EditManifest {
  const raw = (input ?? {}) as Record<string, any>;
  const base = emptyManifest();

  // One set of ids for the WHOLE manifest, base track and extra tracks together. Every op that
  // takes a clip takes its id and nothing else, so two clips sharing one id on different layers
  // would be two clips a customer could never tell apart or address separately.
  const usedIds = new Set<string>();
  const clips: EditClip[] = readClips(raw['clips'], usedIds, true);

  // A track with no clips is dropped rather than kept: it renders nothing, the native parsers
  // reject it outright, and an empty lane in the timeline is a thing a customer cannot get rid of.
  // The cap counts the base track, so only MAX_VIDEO_TRACKS - 1 of these survive.
  const videoTracks: EditVideoTrack[] = (Array.isArray(raw['videoTracks']) ? raw['videoTracks'] : [])
    .map((t: any, i: number): EditVideoTrack => {
      const track: EditVideoTrack = {
        id: typeof t?.id === 'string' && t.id ? t.id : `vt-${i}`,
        clips: readClips(t?.clips, usedIds, false),
        startMs: Math.max(0, Math.round(num(t?.startMs, 0))),
        z: Math.max(0, Math.round(num(t?.z, i + 1))),
        opacity: clamp(num(t?.opacity, 1), 0, 1),
      };
      // Assigned rather than listed, like a layer's animation: a track that holds still carries no
      // key, and a setting whose move this version does not know reads as none.
      const layoutAnimation = normaliseLayoutAnimation(t?.layoutAnimation);
      if (layoutAnimation) track.layoutAnimation = layoutAnimation;
      return track;
    })
    .filter((track: EditVideoTrack) => track.clips.length > 0)
    .slice(0, MAX_VIDEO_TRACKS - 1);

  // Tracks before the layers that follow them, since a version-20 layer's own track becomes one of these.
  const tracks: EditTrack[] = [];
  const trackIds = new Set<string>();
  for (const value of Array.isArray(raw['tracks']) ? raw['tracks'] : []) {
    const track = normaliseEditTrack(value);
    if (!track || trackIds.has(track.id) || tracks.length >= MAX_TRACKS) continue;
    trackIds.add(track.id);
    tracks.push(track);
  }
  const followOf = (o: any): OverlayFollow | undefined => {
    const follow = normaliseOverlayFollow(o.follow);
    if (follow) return follow;
    if (!o.track || tracks.length >= MAX_TRACKS) return undefined;
    let id = `trk-${String(o.id)}`;
    for (let k = 2; trackIds.has(id); k++) id = `trk-${String(o.id)}-${k}`;
    const split = splitLayerTrack(o.track, id, `Track ${tracks.length + 1}`, tracks.length % TRACK_HUES);
    if (!split) return undefined;
    trackIds.add(id);
    tracks.push(split.track);
    return split.follow;
  };

  const overlays: EditOverlay[] = Array.isArray(raw['overlays'])
    ? raw['overlays'].map((o: any): EditOverlay => {
        const common: OverlayCommon = {
          id: String(o.id),
          cx: num(o.cx, 0.5),
          cy: num(o.cy, 0.5),
          scale: clamp(typeof o.scale === 'number' ? o.scale : typeof o.fontScale === 'number' ? o.fontScale / OVERLAY_BASE.textFont : 1, MIN_SCALE, MAX_SCALE),
          rotationDeg: num(o.rotationDeg, 0),
          opacity: clamp(num(o.opacity, 1), 0, 1),
          startMs: Math.max(0, num(o.startMs, 0)),
          endMs: Math.max(0, num(o.endMs, 0)),
        };
        // Assigned rather than listed, like a clip's crop: a layer with no animation carries no key,
        // and an animation whose every move this version does not know reads as none.
        const animation = normaliseOverlayAnimation(o.animation);
        if (animation) common.animation = animation;
        // The same for following a track, which an effect - covering the frame - never does.
        const follow = o.kind === 'effect' ? undefined : followOf(o);
        if (follow) common.follow = follow;
        // And for standing behind the people, by the same rule: only a real `true`, and never an effect.
        if (o.behind === true && o.kind !== 'effect') common.behind = true;
        switch (o.kind) {
          case 'sticker':
            return { ...common, kind: 'sticker', emoji: o.emoji ?? null, assetId: o.assetId ?? null };
          case 'image': {
            const image: ImageOverlay = { ...common, kind: 'image', uri: String(o.uri), fileName: String(o.fileName ?? ''), aspect: num(o.aspect, 1) };
            // A layer's fill would make it a card again: it is a clip's look only.
            const cutout = normaliseCutout(o.cutout);
            if (cutout) {
              delete cutout.fill;
              image.cutout = cutout;
            }
            return image;
          }
          case 'effect':
            return { ...common, kind: 'effect', effectId: String(o.effectId) };
          default: {
            // Version 1 drew its letters on a dark translucent plate when it had a background. A
            // plate now takes the colour and picks the letters itself, so the nearest look is a
            // dark soft plate - the letters come out white.
            const v1Plate = !o.effect && !!o.background;
            const effect: TextEffect = o.effect ?? (v1Plate ? 'plateSoft' : 'shadow');
            return {
              ...common,
              kind: 'text',
              text: String(o.text ?? ''),
              styleId: String(o.styleId ?? 'classic'),
              color: v1Plate ? '#000000' : String(o.color ?? '#ffffff'),
              effect,
              align: o.align ?? 'center',
            };
          }
        }
      })
    : [];

  const voiceovers: EditVoiceover[] = Array.isArray(raw['voiceovers'])
    ? raw['voiceovers'].map((v: any, i: number) => ({
        id: String(v.id ?? `vo-${i}`),
        uri: String(v.uri),
        startMs: Math.max(0, num(v.startMs, 0)),
        durationMs: Math.max(0, num(v.durationMs, 0)),
        volume: clamp(num(v.volume, 1), 0, 1),
      }))
    : raw['voice']
      ? [
          {
            id: 'vo-0',
            uri: String(raw['voice'].uri),
            startMs: Math.max(0, num(raw['voice'].startMs, 0)),
            durationMs: Math.max(0, num(raw['voice'].durationMs, 0)),
            volume: clamp(num(raw['voice'].volume, 1), 0, 1),
          },
        ]
      : [];

  // Assigned only when there is one, below, so a post with the old black canvas has no key at all.
  const background = normaliseBackground(raw['background']);

  /*
   * An end that is not 0 - the section's `outMs`, the stop's `endMs` - lies at least MIN_LAYER_MS
   * past its start, in the whole milliseconds `patchMusic` measures in, or it is read as 0: "to the
   * end of the track" for a section, "until the end" for a stop. `patchMusic` refuses every change to
   * a sound that breaks that rule by handing the manifest back as it was, and every control on the
   * music goes through it - the volume, both fades, Loop, Start here, the drag - so a draft that
   * broke it opened with a sound nobody could hear and no way to change it but the one handle that
   * happened to be a trim. Such drafts exist: `setMusic` holds no rule, and an older build of the MCP
   * server's op took a stop before the start without a word. Cleared rather than pushed out to the
   * shortest length, because a stop before its start says nothing about where the sound was meant to
   * stop, and "until the end" is where every sound stopped before there were stops.
   */
  const endAfter = (startMs: number, endMs: number): number => (endMs > 0 && Math.round(endMs) - Math.round(startMs) < MIN_LAYER_MS ? 0 : endMs);
  // A version-16 or 17 sound's own effect, which becomes a layer once the post's length is known.
  const soundEffects: { heard: EditMusic; effect: string; effectSettings?: Record<string, number> }[] = [];
  const readMusic = (m: any): EditMusic => {
    const musicInMs = Math.max(0, num(m.inMs, 0));
    const musicStartMs = Math.max(0, num(m.startMs, 0));
    const speed = normaliseSpeed(num(m.speed, 1));
    const sound: EditMusic = {
      uri: String(m.uri),
      fileName: String(m.fileName ?? 'Music'),
      sourceDurationMs: Math.max(0, num(m.sourceDurationMs, 0)),
      inMs: musicInMs,
      outMs: endAfter(musicInMs, Math.max(0, num(m.outMs, 0))),
      startMs: musicStartMs,
      endMs: endAfter(musicStartMs, Math.max(0, num(m.endMs, 0))),
      volume: clamp(num(m.volume, 0.6), 0, 1),
      loop: m.loop ?? true,
      ...(num(m.phaseMs, 0) !== 0 ? { phaseMs: Math.round(num(m.phaseMs, 0)) } : {}),
      // Only when there is one, so a sound saved before fades in existed reads back as it was.
      ...(num(m.fadeInMs, 0) > 0 ? { fadeInMs: num(m.fadeInMs, 0) } : {}),
      fadeOutMs: Math.max(0, num(m.fadeOutMs, 400)),
      // The same rule, for a sound played at its own speed.
      ...(speed !== 1 ? { speed } : {}),
    };
    const effect = soundEffectPreset(m.effect);
    if (!effect) return sound;
    soundEffects.push({ heard: sound, effect: effect.id, effectSettings: normaliseSoundEffectSettings(effect.id, m.effectSettings) });
    // Slow + reverb's slowness was the sound's speed played as a record. The layer takes it over and
    // plays from the sound's start for as long as it was heard, so the sound goes back to 1x.
    if (!effect.speed) return sound;
    const { speed: _slowness, ...atItsOwnSpeed } = sound;
    return atItsOwnSpeed;
  };
  const music: EditMusic | null = raw['music'] ? readMusic(raw['music']) : null;

  // Audio rows are optional so a draft from before them still writes precisely the old shape. A
  // damaged row with overlapping clips is spread across new rows instead of losing either sound.
  const audioTracks: EditAudioTrack[] = [];
  const audioIds = new Set<string>();
  const audioTrackIds = new Set<string>();
  const uniqueAudioId = (asked: unknown, fallback: string, used: Set<string>): string => {
    const base = typeof asked === 'string' && asked ? asked : fallback;
    let id = base;
    for (let suffix = 1; used.has(id); suffix++) id = `${base}-${suffix}`;
    used.add(id);
    return id;
  };
  const audioEnd = (clip: EditAudioClip): number => {
    const out = clip.outMs > 0 ? clip.outMs : clip.sourceDurationMs;
    const section = Math.max(0, out - clip.inMs);
    // The section is in the file and the lane is on the post, so a sped-up one takes less of it.
    const natural = clip.loop || section === 0 ? Number.POSITIVE_INFINITY : clip.startMs + Math.max(0, section - (clip.phaseMs ?? 0)) / (clip.speed ?? 1);
    return clip.endMs > 0 ? Math.min(clip.endMs, natural) : natural;
  };
  if (Array.isArray(raw['audioTracks'])) {
    for (const [rowIndex, row] of raw['audioTracks'].entries()) {
      const clips: EditAudioClip[] = (Array.isArray(row?.clips) ? row.clips : [])
        .filter((clip: any) => clip && typeof clip.uri === 'string' && clip.uri.length > 0)
        .map(
          (clip: any, index: number): EditAudioClip => ({
            ...readMusic(clip),
            id: uniqueAudioId(clip.id, `audio-${rowIndex}-${index}`, audioIds),
          }),
        )
        .sort((a: EditAudioClip, b: EditAudioClip) => a.startMs - b.startMs);
      if (clips.length === 0) continue;
      const id = uniqueAudioId(row?.id, `at-${rowIndex}`, audioTrackIds);
      const kept: EditAudioClip[] = [];
      for (const clip of clips) {
        if (kept.length > 0 && clip.startMs < audioEnd(kept[kept.length - 1]!)) {
          audioTracks.push({ id: uniqueAudioId(`${id}-overflow`, `${id}-overflow`, audioTrackIds), clips: [clip] });
        } else {
          kept.push(clip);
        }
      }
      if (kept.length > 0) audioTracks.push({ id, clips: kept });
    }
  }

  const audioEffects = normaliseAudioEffectLayers([
    ...(Array.isArray(raw['audioEffects']) ? raw['audioEffects'] : []),
    ...soundEffectLayers(soundEffects, totalDurationMs({ clips, videoTracks, durationMs: Math.max(0, num(raw['durationMs'], 0)) })),
  ]);

  return {
    version: MANIFEST_VERSION,
    clips,
    videoTracks,
    // Not clamped to the clips here: a stored tail shorter than the base track is simply a tail
    // nobody can see, and `totalDurationMs` takes the larger of the two anyway. Clamping would need
    // the sequence sum computed twice on every read of every stored edit to change nothing.
    durationMs: Math.max(0, Math.round(num(raw['durationMs'], 0))),
    filterId: typeof raw['filterId'] === 'string' ? raw['filterId'] : base.filterId,
    filterIntensity: clamp(num(raw['filterIntensity'], 1), 0, 1),
    adjust: { ...neutralAdjust(), ...(raw['adjust'] ?? {}) },
    /*
     * What was STORED, and `contain` for a manifest that stored nothing - which is not what a new
     * edit opens on any more. A manifest with no `fit` is one written before the field existed,
     * and every one of those rendered contained; defaulting it to today's `cover` would re-crop a
     * saved draft on the way back in, which is the byte-for-byte promise the migration notes above
     * make, broken silently and on somebody's finished work.
     */
    fit: raw['fit'] === 'cover' ? 'cover' : 'contain',
    originalMuted: !!raw['originalMuted'],
    // A follow of a track the post does not have is a layer that stands where it was put.
    overlays: overlays.map(overlay => (overlay.follow && !trackIds.has(overlay.follow.trackId) ? withoutFollow(overlay) : overlay)),
    ...(tracks.length > 0 ? { tracks } : {}),
    music,
    ...(audioTracks.length > 0 ? { audioTracks } : {}),
    ...(audioEffects.length > 0 ? { audioEffects } : {}),
    voiceovers: voiceovers.sort((a, b) => a.startMs - b.startMs),
    zooms: normaliseZooms(raw['zooms']),
    // Absent is [DEFAULT_OUTPUT], which is the frame every manifest written before version 7 was
    // rendered at - so one of those reopens at the size it was always going to be, and its
    // fractions go on meaning what they meant.
    output: normaliseOutput(raw['output']),
    ...(background ? { background } : {}),
  };
}

function withoutFollow<T extends EditOverlay>(overlay: T): T {
  const { follow: _follow, ...rest } = overlay;
  return rest as T;
}

/**
 * Brings a saved manifest back in line with the host's clip list, which may have changed in the
 * meantime: clips added since are appended, segments of clips removed are dropped, and the order
 * the manifest remembers wins.
 *
 * @param clipKeys the host's clips, in their own order.
 * @param durations source duration per clip key, for trimming new clips to their full length.
 * @param pictures the keys among `clipKeys` whose source is a picture, which arrive as a picture
 *   segment of [PICTURE_CLIP_MS] rather than a video trimmed to its whole length.
 */
export function reconcileManifest(
  manifest: EditManifest | undefined,
  clipKeys: string[],
  durations: ReadonlyMap<string, number>,
  pictures: ReadonlySet<string> = new Set(),
): EditManifest {
  const current = manifest ? normaliseManifest(manifest) : emptyManifest();
  const known = new Set(clipKeys);
  const kept = current.clips.filter(edit => known.has(edit.clipKey));

  // Extra layers are reconciled but never grown: a source the host has added belongs on the base
  // timeline, where the customer put every other one, and silently appending it to a picture-in-
  // picture layer would drop a clip on top of their video without anybody asking for it. A layer
  // left with nothing goes, because an empty track is not a state the manifest holds.
  const videoTracks = current.videoTracks.map(track => ({ ...track, clips: track.clips.filter(edit => known.has(edit.clipKey)) })).filter(track => track.clips.length > 0);

  // Both what the extra layers are holding and what the base is holding count here, which is why
  // they are reconciled first. A source that is ONLY on a layer is already in the post, so leaving
  // it out of `seen` would read it as a source the host had just added and drop a second copy of
  // it onto the base timeline, underneath the picture in picture the customer built with it. And an
  // appended clip landing on an id a layer already holds would make the pair indistinguishable,
  // because every op takes a clip id and stops at the first clip that answers to it.
  const seen = new Set(kept.map(edit => edit.clipKey));
  const usedIds = new Set(kept.map(edit => edit.id));
  for (const track of videoTracks) {
    for (const edit of track.clips) {
      seen.add(edit.clipKey);
      usedIds.add(edit.id);
    }
  }
  const added = clipKeys
    .filter(key => !seen.has(key))
    .map(key => {
      let id = key;
      while (usedIds.has(id)) id = `${id}~`;
      usedIds.add(id);
      return pictures.has(key) ? defaultPictureEdit(key, id) : defaultClipEdit(key, durations.get(key) ?? 0, id);
    });

  return { ...current, clips: withoutLeadingTransition([...kept, ...added]), videoTracks };
}

/**
 * How long a SEQUENCE of segments runs, after every trim and speed change - and, on the base track,
 * less every transition's overlap, because the incoming clip of a transition starts under the end
 * of the outgoing one. A layer's clips carry no transitions, so a layer is the plain sum it always was.
 */
export function clipsDurationMs(clips: readonly EditClip[]): number {
  const sum = clips.reduce((total, clip) => total + Math.max(0, clip.outMs - clip.inMs) / (clip.speed || 1), 0);
  if (!clips.some(clip => clip.transitionIn)) return sum;
  return transitionSpans(clips).reduce((total, span) => total - span.ms, sum);
}

/**
 * The same clips with the first one's [EditClip.transitionIn] taken off - there is nothing before
 * the first clip for it to come in from. The same array when there was nothing to take off, so an
 * op that did not touch a transition still hands back the objects it was given.
 */
export function withoutLeadingTransition(clips: EditClip[]): EditClip[] {
  const first = clips[0];
  if (!first?.transitionIn) return clips;
  const bare = { ...first };
  delete bare.transitionIn;
  return [bare, ...clips.slice(1)];
}

/**
 * How long the post's own CONTENT runs: the base track, and every layer measured from where that
 * layer starts.
 *
 * The base track alone was the answer, and it was the wrong one the moment a layer could outlast
 * it. Splitting a video and carrying the second half onto a layer of its own is the plainest way
 * there: the base loses that half, so the post got SHORTER, and the half now sitting on the layer
 * began exactly where the post had just stopped - drawn nowhere, played never, and cut out of the
 * export, while the timeline went on showing it. A post is as long as the things on it.
 *
 * A caller measuring ONE track passes `{ clips }` on its own and gets the sequence sum, which is
 * what a track's length has always been.
 */
export function contentDurationMs(manifest: Pick<EditManifest, 'clips'> & Partial<Pick<EditManifest, 'videoTracks'>>): number {
  let longest = clipsDurationMs(manifest.clips);
  for (const track of manifest.videoTracks ?? []) {
    // From where the layer STARTS, because `startMs` delays it rather than seeking into it - so a
    // two second clip on a layer that begins at ten seconds ends at twelve, not at two.
    longest = Math.max(longest, Math.max(0, track.startMs) + clipsDurationMs(track.clips));
  }
  return longest;
}

/**
 * How long the finished video runs: everything the post holds, or the tail a customer has pulled
 * past all of it.
 *
 * Takes the larger of the two rather than trusting [EditManifest.durationMs], so a manifest built
 * by hand, or one whose content has grown since the end was last dragged, cannot ask for an output
 * that cuts its own footage off.
 */
export function totalDurationMs(manifest: Pick<EditManifest, 'clips'> & Partial<Pick<EditManifest, 'videoTracks'>> & Partial<Pick<EditManifest, 'durationMs'>>): number {
  return Math.max(contentDurationMs(manifest), Math.max(0, manifest.durationMs ?? 0));
}

/**
 * Each source clip once, in the order it first appears - the base track first, then every extra
 * video layer. This is the list of sources the post actually uploads and the list [toComposeSpec]
 * needs a file for, so a layer's footage has to be in it or a split screen would be posted with
 * half of itself missing.
 */
export function uniqueClipKeys(manifest: Pick<EditManifest, 'clips' | 'videoTracks'>): string[] {
  const keys = manifest.clips.map(clip => clip.clipKey);
  for (const track of manifest.videoTracks) keys.push(...track.clips.map(clip => clip.clipKey));
  return [...new Set(keys)];
}

/**
 * Whether anything was actually changed. A single clip left exactly as it was can be posted as it
 * is rather than re-encoded, which is faster and kinder to the picture.
 *
 * `sourceAspect` is that clip's own oriented width / height, which the post's `cover` fit makes the
 * difference between a picture that is identical to the file and one that is cropped out of it.
 * Left out, it is unknown, and an unknown shape is never posted untouched.
 */
export function isUntouched(manifest: EditManifest, durations: ReadonlyMap<string, number>, sourceAspect = 0): boolean {
  if (manifest.clips.length !== 1) return false;
  // A picture is not a video, however little was done to it: there is no file on disk to post
  // instead, only the render that turns the still into one.
  if (manifest.clips[0].image) return false;
  // A frame that is not this package's own is a render by itself. Posting the file on disk instead
  // would hand back the shape and the size THAT happens to be, which is the one thing a customer
  // who chose a frame said it was not.
  if (!sameOutput(manifest.output, DEFAULT_OUTPUT)) return false;
  // A second layer is two pictures at once, which no single file on disk is, however little was
  // done to the clip underneath it.
  if (manifest.videoTracks.length > 0) return false;
  if (resolveFilterOps(manifest).length > 0) return false;
  if (manifest.originalMuted) return false;
  /*
   * `cover` is what a new edit opens on, and on a clip already the frame's shape it does nothing
   * whatsoever - which is the ordinary case and the one this fast path exists for. On any other
   * shape it crops, and the file on disk is the picture UNcropped: posting it would hand back more
   * than the customer was shown, which is the one direction this shortcut must never fail in.
   * `contain` is the other way round - the file is the picture without the bars around it - and
   * that has always been thought a fair trade.
   *
   * The shape comes from the source itself, measured off the video element; 0 is "not known yet",
   * and an unknown shape answers the safe way, which is to render.
   */
  if (manifest.fit === 'cover' && !fillsFrame(sourceAspect, manifest.output)) return false;
  // A coloured canvas shows in a `contain` clip's bars, which the file on disk does not have at all.
  // On a clip that fills the frame it shows nowhere, and the file is the picture exactly.
  if (manifest.background && manifest.fit === 'contain' && !fillsFrame(sourceAspect, manifest.output)) return false;
  if (manifest.overlays.length > 0) return false;
  // A track's look changes the picture as a Focus does - a face blurred is the one edit that must never be
  // posted as the file on disk. A track with no look draws nothing, and changes nothing.
  if (manifest.tracks?.some(track => track.look)) return false;
  if (manifest.music || manifest.audioTracks?.some(track => track.clips.length > 0) || manifest.voiceovers.length > 0) return false;
  // [zoomWindow] is the same test the compiled camera makes, so a zoom the render would show is
  // never lost by posting the file as it is - and one parked past the end costs no re-encode.
  const totalMs = totalDurationMs(manifest);
  if ((manifest.zooms ?? []).some(zoom => zoomWindow(zoom, totalMs))) return false;
  // A layer over the clip's own sound changes it, as a zoom changes its picture.
  if ((manifest.audioEffects ?? []).some(layer => audioEffectWindow(layer, totalMs))) return false;
  return manifest.clips.every(clip => {
    const source = durations.get(clip.clipKey) ?? 0;
    const untrimmed = clip.inMs === 0 && (source === 0 || Math.abs(clip.outMs - source) <= 100);
    // A cropped or reframed clip is a different picture from the file on disk, however little else
    // was done to it, so it has to go through the renderer rather than be posted as it is - and so is
    // one whose world has been softened around its subject.
    return untrimmed && clip.speed === 1 && clip.volume === 1 && !clip.muted && !isClipFramed(clip, manifest.fit) && !focusChangesPicture(clip.focus) && !clip.cutout;
  });
}

/**
 * Whether a source of this shape already fills a frame of that one, so that `cover` has nothing to
 * crop off it. The tolerance is there because neither number is exact: a 1082x1920 clip - a width
 * rounded up to the even one an encoder insists on - is the same picture as a 1080x1920 one to
 * every eye, and `cover` would scale it by a fifth of a percent and take a pixel off each side.
 */
function fillsFrame(sourceAspect: number, output: EditOutput): boolean {
  if (!(sourceAspect > 0)) return false;
  const frame = output.width / output.height;
  return Math.abs(sourceAspect - frame) <= frame * 0.005;
}

/* -------------------------------------------------------------------------------------------- */

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The four decimals a stored rectangle and a resolved filter amount are both held at. */
export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * One zoom's look held to what the editor offers: the scale FIRST, because the range the centre may
 * take depends on it (`0.5 / scale .. 1 - 0.5 / scale`, the area kept on the frame), then the centre
 * slid back in rather than squashed, each ramp to 0..[MAX_STORED_ZOOM_RAMP_MS] and an unknown ease to
 * the default - falling back keeps the customer's area, dropping the zoom would throw it away.
 *
 * Rounded BEFORE the clamp, and clamped to bounds themselves rounded INWARD to the same four decimals,
 * so the result is both on the frame and a fixed point: normalising it again changes nothing. A bound
 * like `1 - 0.5 / 3` is not a four-decimal number, and clamping to it exactly made the next pass round
 * the centre again - a patch that changed nothing came back as a change, and an undo step with it.
 * The window is left as it is: where a zoom may sit depends on its neighbours, which only the list knows.
 *
 * `rampOutMs` is kept only when it is a number, and `chain` only when it is `false`, `'in'` or `'out'`:
 * an absent key is the old zoom exactly, and a `chain: true` would be a second way of writing the
 * default that a patch comparing fields would read as a change. `follow` is kept when it names a track
 * ([normaliseZoomFollow]), whether or not the post has that track: the zoom then holds its own area.
 */
export function normaliseZoom(zoom: EditZoom): EditZoom {
  const scale = clamp(round4(num(zoom.scale, DEFAULT_ZOOM_SCALE)), MIN_STORED_ZOOM_SCALE, MAX_ZOOM_SCALE);
  const lo = Math.ceil((0.5 / scale) * 10_000 - 1e-6) / 10_000;
  const hi = 1 - lo;
  const out: EditZoom = {
    id: zoom.id,
    startMs: Math.max(0, Math.round(num(zoom.startMs, 0))),
    endMs: Math.max(0, Math.round(num(zoom.endMs, 0))),
    cx: round4(clamp(round4(num(zoom.cx, 0.5)), lo, hi)),
    cy: round4(clamp(round4(num(zoom.cy, 0.5)), lo, hi)),
    scale,
    rampMs: Math.round(clamp(num(zoom.rampMs, DEFAULT_ZOOM_RAMP_MS), 0, MAX_STORED_ZOOM_RAMP_MS)),
    ease: ZOOM_EASES.includes(zoom.ease) ? zoom.ease : ZOOM_EASES[0],
  };
  // Assigned rather than listed, so a zoom that has neither keeps neither (see [readClips]).
  if (typeof zoom.rampOutMs === 'number' && Number.isFinite(zoom.rampOutMs)) {
    out.rampOutMs = Math.round(clamp(zoom.rampOutMs, 0, MAX_STORED_ZOOM_RAMP_MS));
  }
  if (zoom.chain === false || zoom.chain === 'in' || zoom.chain === 'out') out.chain = zoom.chain;
  const follow = normaliseZoomFollow(zoom.follow);
  if (follow) out.follow = follow;
  return out;
}

/**
 * A zoom's follow as the model keeps it, or undefined for none: a track named by a string that is not
 * empty, and a framing this version knows. An unknown framing is read as `fill`, the widest, rather
 * than dropped, so the zoom still follows its thing. `minScale` and `maxScale` are each kept only when
 * they are a finite number over 1 at four decimals, as a zoom's own scale is, held to [MAX_ZOOM_SCALE]:
 * 1 or under says nothing a framing does not, which is the key absent. A `maxScale` under the `minScale`
 * is raised to it. The very object comes back when it is already in shape, so a patch that did not touch
 * it is no change at all (the fields are compared by identity).
 */
export function normaliseZoomFollow(value: unknown): ZoomFollow | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const trackId = raw['trackId'];
  if (typeof trackId !== 'string' || !trackId) return undefined;
  const known = ZOOM_FRAMINGS.find(framing => framing === raw['framing']);
  const minScale = followLevel(raw['minScale']);
  const most = followLevel(raw['maxScale']);
  const maxScale = most !== undefined && minScale !== undefined ? Math.max(most, minScale) : most;
  const keys = 2 + (minScale === undefined ? 0 : 1) + (maxScale === undefined ? 0 : 1);
  if (known && Object.keys(raw).length === keys && raw['minScale'] === minScale && raw['maxScale'] === maxScale) return value as ZoomFollow;
  const follow: ZoomFollow = { trackId, framing: known ?? ZOOM_FRAMINGS[0] };
  if (minScale !== undefined) follow.minScale = minScale;
  if (maxScale !== undefined) follow.maxScale = maxScale;
  return follow;
}

/** [ZoomFollow.minScale] or [ZoomFollow.maxScale] as the model keeps it, or undefined for none. */
function followLevel(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const level = round4(value);
  return level > 1 ? Math.min(MAX_ZOOM_SCALE, level) : undefined;
}

/** Whether two follows are the same track at the same framing, floor and cap; two absent ones are. */
export function sameZoomFollow(a: ZoomFollow | undefined, b: ZoomFollow | undefined): boolean {
  return a === b || (!!a && !!b && a.trackId === b.trackId && a.framing === b.framing && a.minScale === b.minScale && a.maxScale === b.maxScale);
}

/**
 * Stored zooms made into the list [EditManifest.zooms] promises: sorted, one camera's worth. Anything
 * that is not an object is dropped, ids are made unique (the clip `~` idiom), and an overlap is
 * resolved by starting the later zoom where the earlier one ends - dropping it if what is left is
 * under [MIN_STORED_ZOOM_MS]. Voiceovers are only sorted; zooms go further because two engines reading two
 * overlapping cameras could disagree about which one wins, and the camera must be one function of
 * time. Not cut to the post's length, for the reason `durationMs` is not: a zoom past the end is
 * hidden when read ([zoomWindow]) and comes back when the end does.
 */
function normaliseZooms(value: unknown): EditZoom[] {
  if (!Array.isArray(value)) return [];
  const used = new Set<string>();
  const read: EditZoom[] = [];
  value.forEach((raw: any, i: number) => {
    if (!raw || typeof raw !== 'object') return;
    if (!Number.isFinite(raw.startMs) || !Number.isFinite(raw.endMs)) return;
    let id = typeof raw.id === 'string' && raw.id ? raw.id : `zoom-${i}`;
    while (used.has(id)) id = `${id}~`;
    used.add(id);
    read.push(normaliseZoom({ ...raw, id }));
  });
  read.sort((a, b) => a.startMs - b.startMs);
  const out: EditZoom[] = [];
  for (const zoom of read) {
    const prev = out[out.length - 1];
    const startMs = prev ? Math.max(zoom.startMs, prev.endMs) : zoom.startMs;
    if (zoom.endMs - startMs < MIN_STORED_ZOOM_MS) continue;
    out.push(startMs === zoom.startMs ? zoom : { ...zoom, startMs });
    if (out.length === MAX_ZOOMS) break;
  }
  return out;
}

/**
 * One audio effect layer as a manifest keeps it, or null for one it cannot keep: an effect this
 * version does not know (dropped, as a transition it does not know is: no engine could play it), or a
 * window under [MIN_LAYER_MS]. Times in whole milliseconds, the sliders and the Slow as each is
 * stored. Where it may sit among the others is [normaliseAudioEffectLayers]'s, which knows them.
 */
export function normaliseAudioEffect(value: unknown, fallbackId: string): EditAudioEffect | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const preset = soundEffectPreset(raw['effect']);
  if (!preset) return null;
  const startMs = Math.max(0, Math.round(num(raw['startMs'], 0)));
  const endMs = Math.round(num(raw['endMs'], 0));
  if (endMs - startMs < MIN_LAYER_MS) return null;
  const effectSettings = normaliseSoundEffectSettings(preset.id, raw['effectSettings']);
  const speed = normaliseAudioEffectSpeed(preset.id, raw['speed']);
  return {
    id: typeof raw['id'] === 'string' && raw['id'] ? raw['id'] : fallbackId,
    startMs,
    endMs,
    effect: preset.id,
    ...(effectSettings ? { effectSettings } : {}),
    ...(speed !== undefined ? { speed } : {}),
  };
}

/**
 * A layer's Slow as a manifest keeps it ([EditAudioEffect.speed]): held to its effect's range, in
 * hundredths as the slider moves it, or `undefined` - the absent key - at the effect's default, for a
 * value that is not a number, and for an effect that does not slow.
 */
export function normaliseAudioEffectSpeed(effectId: unknown, value: unknown): number | undefined {
  const slow = soundEffectPreset(effectId)?.speed;
  if (!slow || typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const speed = Math.round(clamp(value, slow.min, slow.max) * 100) / 100;
  return speed === slow.default ? undefined : speed;
}

/** How slow a layer plays what it covers: its own Slow, its effect's default, or 1 for one that does not slow. */
export function audioEffectSpeed(layer: Pick<EditAudioEffect, 'effect' | 'speed'>): number {
  const slow = soundEffectPreset(layer.effect)?.speed;
  return slow ? (normaliseAudioEffectSpeed(layer.effect, layer.speed) ?? slow.default) : 1;
}

/**
 * Stored layers made into the list [EditManifest.audioEffects] promises: in the order they were stored,
 * which is the stack, bottom to top, and at most [MAX_AUDIO_EFFECTS] - the bottom ones, as the editor
 * never lets a post have more. Ids are made unique (the clip `~` idiom). Layers that cover the same
 * moment are left to: that is the stack. Not cut to the post's length, for the zooms' reason: a layer
 * past the end is not heard ([audioEffectWindow]) and comes back when the end does.
 */
export function normaliseAudioEffectLayers(value: readonly unknown[]): EditAudioEffect[] {
  const used = new Set<string>();
  const out: EditAudioEffect[] = [];
  value.forEach((raw, i) => {
    if (out.length === MAX_AUDIO_EFFECTS) return;
    const layer = normaliseAudioEffect(raw, `afx-${i}`);
    if (!layer) return;
    let id = layer.id;
    while (used.has(id)) id = `${id}~`;
    used.add(id);
    out.push(id === layer.id ? layer : { ...layer, id });
  });
  return out;
}

/**
 * The part of a layer the post plays, or `null` when none of it does - one past the end, kept and not
 * heard, as a zoom is ([zoomWindow]). The one test [isUntouched] and the wire both make.
 */
export function audioEffectWindow(layer: Pick<EditAudioEffect, 'startMs' | 'endMs'>, totalMs: number): { startMs: number; endMs: number } | null {
  const startMs = Math.max(0, layer.startMs);
  const endMs = Math.min(layer.endMs, totalMs);
  if (!(startMs < totalMs - 1) || !(endMs > startMs)) return null;
  return { startMs, endMs };
}

/**
 * Version 17's effects on sounds as layers of their own: each over where its sound was heard, with
 * its sliders, and slow + reverb with the sound's speed as its Slow - [normaliseManifest] puts the
 * sound back to 1x, and the layer playing from its start at that speed for that long plays all of it,
 * as the sound played before. What else is under the layer now goes through it too.
 */
function soundEffectLayers(sounds: readonly { heard: EditMusic; effect: string; effectSettings?: Record<string, number> }[], totalMs: number): EditAudioEffect[] {
  return sounds.map(({ heard, effect, effectSettings }, i) => {
    const { startMs, endMs } = heardWindow(heard, totalMs);
    const speed = soundEffectPreset(effect)?.speed ? normaliseAudioEffectSpeed(effect, heard.speed ?? 1) : undefined;
    return {
      id: `afx-sound-${i}`,
      startMs,
      endMs,
      effect,
      ...(effectSettings ? { effectSettings } : {}),
      ...(speed !== undefined ? { speed } : {}),
    };
  });
}

/** Where a sound is heard on the post: `musicWindow`'s rule, which this module cannot import from the ops. */
function heardWindow(sound: EditMusic, totalMs: number): { startMs: number; endMs: number } {
  const out = sound.outMs > 0 ? sound.outMs : sound.sourceDurationMs;
  const section = out > 0 ? Math.max(0, out - sound.inMs) : 0;
  const phase = section > 0 ? ((Math.round(sound.phaseMs ?? 0) % section) + section) % section : 0;
  const startMs = Math.min(sound.startMs, totalMs);
  const stopMs = sound.endMs > 0 ? Math.min(sound.endMs, totalMs) : totalMs;
  const endMs = sound.loop || section === 0 ? stopMs : Math.min(stopMs, sound.startMs + (section - phase) / (sound.speed ?? 1));
  return { startMs, endMs: Math.max(startMs, endMs) };
}

/** A stored fit, or `undefined` for anything else - including the absence that means "the post's". */
function readFit(value: unknown): EditFit | undefined {
  return value === 'cover' || value === 'contain' ? value : undefined;
}

/**
 * A stored list of segments, brought up to the current shape. Shared by the base track and every
 * extra video track so the two can never drift: a clip on the second layer is the same kind of
 * thing as a clip on the first, carrying the same trim, speed, sound and framing, and the ONLY
 * difference between the layers is which rectangle of the frame their clips are drawn in.
 *
 * `usedIds` is threaded through rather than owned here because ids are unique across the whole
 * manifest, not within one track.
 *
 * `base` is the one difference the two kinds of track have: only the base track has transitions,
 * and never on its first clip. A transition whose id this version does not know is dropped rather
 * than kept, so no engine is ever handed a kind it cannot draw.
 */
function readClips(value: unknown, usedIds: Set<string>, base: boolean): EditClip[] {
  if (!Array.isArray(value)) return [];
  return value.map((c: any, index: number) => {
    let id = typeof c?.id === 'string' && c.id ? c.id : String(c?.clipKey);
    while (usedIds.has(id)) id = `${id}~`;
    usedIds.add(id);
    const clip: EditClip = {
      id,
      clipKey: String(c?.clipKey),
      inMs: num(c?.inMs, 0),
      outMs: num(c?.outMs, 100),
      speed: clamp(num(c?.speed, 1), MIN_SPEED, MAX_SPEED),
      volume: clamp(num(c?.volume, 1), 0, 1),
      muted: !!c?.muted,
    };
    // Assigned rather than listed, so a clip that has none of these keeps none of them: an
    // `undefined` under the key is still a key, and it would survive a round trip through a
    // structured clone and read as "framed" to anything checking with `in`.
    const crop = normaliseRect(c?.crop);
    if (crop) clip.crop = crop;
    const rect = normalisePlacement(c?.rect);
    if (rect) clip.rect = rect;
    const fit = readFit(c?.fit);
    if (fit) clip.fit = fit;
    const transition = base && index > 0 ? normaliseTransition(c?.transitionIn) : null;
    if (transition) clip.transitionIn = transition;
    // A picture plays at 1x whatever was stored: a still sped up is only a shorter still, and a
    // speed on one would be a length nobody can see the source of.
    if (c?.image === true) {
      clip.image = true;
      clip.speed = 1;
    }
    const focus = normaliseFocus(c?.focus);
    if (focus) clip.focus = focus;
    // A shadow is a photo layer's look, and a clip has none.
    const cutout = normaliseCutout(c?.cutout);
    if (cutout) {
      delete cutout.shadow;
      clip.cutout = cutout;
    }
    return clip;
  });
}
