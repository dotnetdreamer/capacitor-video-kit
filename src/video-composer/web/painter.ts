import { isIdentityView, type CameraView } from '../../editor/camera';
import { isNeutralMotion, type OverlayMotionSample } from '../../editor/motion';
import type { TransitionLook } from '../../editor/transitions';
import { isStillPicture } from '../../web-runtime/picture';
import type { ComposeRect, ComposeTransition } from '../definitions';

import { cameraAffine } from './camera-draw';
import { offsetVector, toGlColumnMajor, type ColorMatrix } from './color-matrix';
import { Cutout2d } from './cutout-2d';
import { CutoutGl, type CutoutDraw } from './cutout-gl';
import { INTERPOLATE_FRAMES4_GLSL, INTERPOLATE_FRAMES_GLSL, interpolateFrames2d } from './frame-interpolation';
import { Focus2d } from './focus-2d';
import { FocusGl, type FocusDraw } from './focus-gl';
import { FULL_FRAME, drawRects, sourceWindow, type Frame, type Framing } from './geometry';
import { Matte2d, MatteGl, drawUnder2d, drawsSomething, type MatteDraw } from './matte-pass';
import { FlowEstimator, type FlowResult } from './optical-flow-gl';
import { QuadGl, drawQuad2d, type QuadDraw } from './quad-layers';
import { Transition2d } from './transition-2d';
import { TransitionGl } from './transition-gl';

/**
 * Where a frame is actually assembled: video layers first, overlays on top.
 *
 * Two canvases, and the split is the whole design. A WebGL2 canvas draws the video, because the one
 * thing a 2D canvas cannot do is the colour matrix - `ctx.filter` takes CSS filter functions, not a
 * 4x5 matrix, and the two disagree exactly where this package cannot afford them to. A 2D canvas
 * then takes that picture and puts the overlays on it, because rotating a bitmap about its centre
 * at a given opacity is three lines there and a vertex buffer in GL. One `drawImage` between them
 * is a GPU-side copy of one frame.
 *
 * The colour matrix is applied to the SAMPLED TEXEL and to nothing else, which is the rule both
 * native engines follow and the reason it is written out here: a filter with a tint or a fade,
 * applied to the finished frame instead, colours the black bars of every clip that is not 9:16 -
 * brown bars under "Golden", grey ones under a fade - which the customer never asked for. Bars are
 * the cleared background and they stay black.
 *
 * A browser with no WebGL2 falls back to drawing the video with the 2D canvas and the CSS filter
 * string the editor's own preview uses. That path is honest about what it is: it matches the
 * PREVIEW exactly and the native render very nearly, because CSS clamps after each operation while
 * a folded matrix clamps once at the end. It exists so a render is possible at all on a browser
 * that has an encoder and no GL, and `usesGpu` says which path a frame came from.
 *
 * A TRANSITION between two base clips is one more kind of item in the same list, in the base
 * track's place: a [TransitionDraw] carrying the two clips as the ordinary layers each would be
 * drawn as on its own, and the look of the moment between them. Each side is drawn WHOLE by the
 * same code that draws any layer - into a frame of its own rather than onto the canvas - and the
 * two frames are then moved, softened and mixed by `transition-gl.ts`, which is the drawing contract
 * in `ComposeTransition` and nothing else. A frame with no transition in it never reaches any of
 * that: the loop below is the loop it always was, and nothing is allocated for transitions until a
 * post first asks for one.
 *
 * A clip SLOWED below 1x can arrive with two source frames rather than one - [LayerDraw.tween] - and
 * its picture is then made from both where the source is sampled, by the one step in
 * `frame-interpolation.ts`, before anything else happens to it. Everything after that read is the
 * layer's ordinary path, so the synthesised frame is cropped, fitted, placed, turned, graded and seen
 * through the camera exactly as a recorded one, on either side of a transition as well as on its
 * own. A layer with one frame - every clip at 1x or faster, every picture - never touches any of it.
 *
 * On the GPU that step follows the MOTION between the two frames, which `optical-flow-gl.ts` works out
 * once per pair and the painter keeps for as long as frames are drawn from that pair: before a frame
 * with a slowed layer in it is drawn, every pair it needs that has no flow yet gets one (see
 * [PainterOptions.interpolation]). Only a pair of two held pictures - bitmaps, or frames copied by
 * [Painter.copyFrame], which cannot change - has its flow kept; a pair whose B is a playing `<video>`
 * is drawn as the cross-fade.
 */

/** How the painter is to draw. */
export interface PainterOptions {
  /**
   * How a slowed clip's missing frames are made on the GPU: `flow`, motion-compensated (see
   * `frame-interpolation.ts`), or `blend`, phase 1's cross-fade. Absent is `flow`, which is what every
   * export draws; the preview says which it can afford. A GPU that cannot run the flow - no half-float
   * render targets - draws the blend whatever this says, and the 2D fallback always does.
   */
  interpolation?: 'flow' | 'blend';
  /**
   * Leaves a PLAYING `<video>`'s texture as it is when the element is still showing the frame the
   * texture was last filled with, rather than uploading the same picture again. For the preview,
   * which paints every animation frame whatever the footage does: at 60 paints a second, a 30 fps
   * clip - or any clip slowed down - shows each of its frames for two paints or more, and every
   * upload of a phone's video frame into WebGL is a copy the GPU is short of time for (2.4 ms of the
   * page's own thread each on a Galaxy A13, 2026-09-28). The frame is told apart by its media
   * timestamp, which `new VideoFrame(video)` reads for 0.25 ms without copying it.
   *
   * Off by default: the export seeks its elements to every frame it draws, so it never paints one
   * twice. The preview turns it off on WebKit, where reading the frame of a playing element can wait
   * on it (see `PreviewCanvas`).
   */
  skipUnchangedVideo?: boolean;
}

/**
 * How many pairs' flows are kept at once. A pair is let go of as soon as either of its frames is
 * (see [Painter.forget]), so this is only a backstop against a caller that never says: the export
 * draws at most a base clip, a transition's tail and a few layers slowed at once, and each is on one
 * pair at a time.
 */
const MAX_KEPT_FLOWS = 8;

/** A pair's flow, kept while frames are drawn from it. */
interface KeptFlow {
  a: LayerSource;
  b: LayerSource;
  result: FlowResult;
}

/**
 * One transition, in the base track's place in [Painter.paintLayers]: the outgoing and incoming base
 * clips as the plain layers each would be drawn as on its own - destination the whole frame, framing
 * its clip's fit, crop and rectangle, turned by its rectangle's angle - and the look at this moment.
 *
 * A side that is null has no frame to give yet, a `<video>` still loading, and is drawn as ABSENT:
 * transparent, so the outgoing side leaves black and the incoming side leaves the outgoing one.
 */
export interface TransitionDraw {
  kind: 'transition';
  from: LayerDraw | null;
  to: LayerDraw | null;
  /** `lookAt(curves, progress)`: what every channel is at this moment. */
  look: TransitionLook;
  transition: Pick<ComposeTransition, 'mask' | 'fromTint' | 'toTint'>;
}

export function isTransitionDraw(draw: LayerDraw | TransitionDraw): draw is TransitionDraw {
  return (draw as Partial<TransitionDraw>).kind === 'transition';
}

/**
 * One frame of a playing `<video>`, copied into a texture of the painter's own as it was presented:
 * the frames the live preview holds of a slowed clip (see `presented-frames.ts`). Made by
 * [Painter.copyFrame] and let go of with [Painter.releaseFrame].
 *
 * WHY NOT A BITMAP. The preview held `createImageBitmap(video)` copies first, and in a WKWebView both
 * halves of that are read-backs out of the GPU process. Measured on the iOS 26.5 simulator
 * (2026-09-27), 1080x1920 footage slowed to 0.4x: 37-150 ms per `createImageBitmap`, about a second
 * for the first one on an element, and 57-67 ms to upload each bitmap - slow motion drawn at 8-15
 * fps, the page frozen for a second as each slowed clip began, and the music seeked after a video
 * clock that kept stalling. Uploading the ELEMENT is WebKit's fast path (about 1.5 ms there), so the
 * copy is made on the GPU instead: the element uploaded once per presented frame, into a texture kept
 * for as long as that frame is held.
 *
 * Only the painter that made one can draw it, and only while its context lives: a context that is
 * lost or given back takes the texture with it. [Painter.canDraw] says which.
 */
export class GpuFrame {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
}

/**
 * What a layer can be drawn from. Narrower than `CanvasImageSource` on purpose: `texImage2D` will
 * not take an `SVGImageElement`, so a type that admitted one would compile here and fail at the one
 * line that uploads a frame. A [GpuFrame] is the one member that is not an image at all: it is drawn
 * from the texture it already is, and the 2D path, which has no textures, draws nothing for one.
 */
export type LayerSource = HTMLVideoElement | HTMLCanvasElement | ImageBitmap | GpuFrame;

/** Released copies kept for the next one, per painter: two held frames and one being made, plus one. */
const MAX_SPARE_COPIES = 4;

/** How far past the output's longer side a layer's frame is focused at most: see [Painter.focusWork]. */
const FOCUS_WORK_SCALE = 1.5;

export interface LayerDraw {
  /** Whatever the frame reader is holding - a `<video>` the renderer has already seeked. */
  source: LayerSource;
  sourceWidth: number;
  sourceHeight: number;
  /** The clip's crop and fit. An extra track's `rect` has already become `dest`, not this. */
  framing: Framing;
  /** Where on the OUTPUT frame this layer's own frame lands. The base track's is the whole frame. */
  dest: ComposeRect;
  /** 0..1 over the whole layer. */
  opacity: number;
  /**
   * CLOCKWISE degrees about the PLACEMENT RECTANGLE's centre, in OUTPUT PIXELS - the contract
   * `ComposePlacement` states, and the same units and sense `OverlayDraw.rotationDeg` already had.
   *
   * The pivot is the rectangle's centre and not the destination's, and the difference is real: an
   * extra layer's rectangle BECAME its `dest` when the plan was built, so the two coincide, while a
   * base-track clip keeps its rectangle inside `framing` and is drawn into a destination that is
   * the whole frame. One formula covers both - see [pivotOf] - because a rectangle read out of the
   * framing is expressed in the destination's own coordinates either way.
   *
   * Absent or 0 is upright, and an upright layer takes exactly the path it took before this field
   * existed: no transform on the 2D canvas, an identity turn in the shader.
   */
  rotationDeg?: number;
  /**
   * The CAMERA at this frame - the zoom a customer put on the timeline, `cameraAt(camera, t)` - or
   * absent for none. See `ComposeCamera` for the contract and `camera-draw.ts` for why it rides on
   * each layer rather than on the painter.
   *
   * Applied LAST, after the layer's placement, fit, crop and turn, as one uniform scale about a
   * point in OUTPUT PIXELS ([cameraAffine]). Because it is a similarity it commutes with the turn,
   * so nothing the layer's layout computes - its source window, its bounds, its pivot, the integer
   * rounding of its frame - changes under a zoom, and the SOURCE is still what is sampled: a 1080p
   * recording zoomed 2x into a 720p post reads real source pixels, not an enlarged 720p frame.
   *
   * On a transition side it acts INSIDE the side, which is exactly where this puts it: the side's
   * frame is drawn through it, and the transition then moves and mixes that frame as it always did.
   *
   * Absent, null, or a view that moves nothing is no camera, and takes exactly the path this layer
   * took before the field existed: an identity camera uniform in the shader (`x * 1.0 + 0.0` is exact
   * in IEEE arithmetic, so the frame is the same to the bit) and no transform on the 2D canvas.
   */
  camera?: CameraView | null;
  /**
   * A frame SYNTHESISED between two source frames, for a clip slowed below 1x: `source` above is
   * frame A, the last one at or before this instant, and this is frame B, the one after it, with how
   * far from A towards B the instant is. See `slow-motion.ts` for which frames and why, and
   * `frame-interpolation.ts` for the one step that mixes them.
   *
   * The two are mixed where the SOURCE is sampled - before the colour matrix, and through the very
   * crop, fit, rectangle, turn and camera the layer would be drawn with from A alone - so a
   * synthesised frame is placed and graded exactly as a recorded one. B has to be a frame of the
   * same picture as A, at the same size: the two are read in the one texture coordinate space, A a
   * step back along the pair's motion and B a step forward (at A's own coordinate, for the cross-fade).
   *
   * Absent, null, or a weight of 0 is no second frame, and takes exactly the path every layer took
   * before this field existed - the one texture read, the same bits. Every clip at 1x or faster and
   * every picture is drawn like that, always.
   */
  tween?: FrameTween | null;
  /**
   * The clip's FOCUS at this frame - which of its subjects are sharp and what becomes of the rest,
   * `ComposeFocus` read at the frame's source time - or absent for none. See `focus-gl.ts`.
   *
   * Applied FIRST, to the source itself, before anything else here reads it: the picture the layer is
   * cropped, fitted, placed, turned, graded and seen through the camera from is the focused one, as
   * the contract orders. A synthesised frame's two frames are both focused, B with its own
   * [FrameTween.focus] where it has one and with this one where it does not.
   *
   * Absent, null, or a focus with no blur, no grey and no dark takes exactly the path every layer took
   * before this field existed, the source's own texture and the same bits.
   */
  focus?: FocusDraw | null;
  /**
   * The clip's CUTOUT at this frame - its background taken away, `ComposeCutout` read at the frame's
   * source time - or absent for none. See `cutout-gl.ts`.
   *
   * Applied after the focus, to the source, as the focus is: what the layer is cropped, fitted, placed,
   * turned and seen through the camera from is the cut-out picture, already GRADED - the contract puts
   * the cutout after the grade - so a layer with one is drawn with no grade of its own, and its alpha
   * lets what is under it show. A synthesised frame's two frames are both cut out, B with its own
   * [FrameTween.cutout] where it has one and with this one where it does not.
   *
   * Absent or null takes exactly the path every layer took before this field existed.
   */
  cutout?: CutoutDraw | null;
}

/** Frame B of a synthesised frame, and how far towards it: see [LayerDraw.tween]. */
export interface FrameTween {
  source: LayerSource;
  /** 0..1: 0 is frame A alone, 1 is this frame alone. */
  weight: number;
  /** Frame B's own focus, at its own source time; absent is the layer's. See [LayerDraw.focus]. */
  focus?: FocusDraw | null;
  /** Frame B's own cutout, at its own source time; absent is the layer's. See [LayerDraw.cutout]. */
  cutout?: CutoutDraw | null;
}

export interface OverlayDraw {
  bitmap: CanvasImageSource;
  cx: number;
  cy: number;
  wPx: number;
  hPx: number;
  rotationDeg: number;
  opacity: number;
  /**
   * Where the layer's motion has it at this frame - `overlayMotionAt(motion, t)` - or absent for a
   * layer at rest. See `ComposeOverlayMotion` for the contract: the offsets are added to the centre
   * in fractions of the frame, the size multiplies `wPx`/`hPx` about that centre, the turn is added
   * to `rotationDeg`, and the opacity multiplies the layer's own.
   *
   * Absent, null, or a sample that moves nothing is the path every overlay took before layers moved,
   * the very same three canvas calls, so a still frame is the same to the bit.
   */
  motion?: OverlayMotionSample | null;
}

/** The whole output frame, for a base-track layer that is not placed anywhere in particular. */
export const WHOLE_FRAME: ComposeRect = { x: 0, y: 0, w: 1, h: 1 };

const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
uniform vec4 u_dest;
uniform vec4 u_window;
uniform vec2 u_frame;
uniform vec2 u_pivot;
// cos and sin of the layer's angle, so the shader takes no trigonometry per vertex. (1, 0) is upright.
uniform vec2 u_turn;
// The camera as (scale, tx, ty) in output pixels: a pixel p of the layer as placed lands at
// p * scale + (tx, ty). (1, 0, 0) is no camera.
uniform vec3 u_camera;
out vec2 v_uv;
out vec2 v_out;
void main() {
  // a_pos runs 0..1 over the layer's own frame. The destination puts that frame on the output, and
  // the window says which part of the source the same corner stands for.
  vec2 outUV = u_dest.xy + a_pos * u_dest.zw;
  // Handed on BEFORE the turn, so the fragment shader cuts the layer in the rectangle's own frame:
  // cover clips to the rectangle, and the rectangle turns with the picture inside it.
  v_out = outUV;
  // Turned in OUTPUT PIXELS and nowhere else. Normalised space is stretched by the frame, so a
  // square window turned 45 degrees there comes out a rhombus on a post that is not square - which
  // is exactly what ComposePlacement says an engine must not do.
  vec2 px = outUV * u_frame;
  vec2 d = px - u_pivot;
  // y is DOWN here, as it is on a canvas, so this is the clockwise turn rotationDeg means with no
  // sign to flip - the same rotation paintOverlay gets from ctx.rotate().
  px = u_pivot + vec2(d.x * u_turn.x - d.y * u_turn.y, d.x * u_turn.y + d.y * u_turn.x);
  // The camera, AFTER the turn: a uniform scale about a point commutes with a turn about the pivot,
  // so this is the turned layer seen through the camera. v_out and v_uv above are left as they were,
  // which keeps the cover clip in the layer's own frame and the crop test in the source's - and
  // since every corner of the quad goes through it, the texture is still read straight from the
  // SOURCE, which is what keeps a zoom sharp.
  px = px * u_camera.x + u_camera.yz;
  vec2 ndc = px / u_frame;
  gl_Position = vec4(ndc.x * 2.0 - 1.0, 1.0 - ndc.y * 2.0, 0.0, 1.0);
  v_uv = u_window.xy + a_pos * u_window.zw;
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec2 v_out;
uniform sampler2D u_tex;
// Frame B of a synthesised frame, and how far towards it; see LayerDraw.tween. u_tween is 0 for
// every layer that has no second frame, and such a layer never reads u_texNext.
uniform sampler2D u_texNext;
uniform float u_tween;
uniform vec4 u_clip;
uniform vec4 u_kept;
uniform mat3 u_matrix;
uniform vec3 u_offset;
uniform float u_opacity;
// The canvas colour a letterbox bar is: black, until a post gives the canvas a colour.
uniform vec3 u_bars;
// The frame is a cutout's (see cutout-gl.ts): premultiplied, already graded, with an alpha of its own.
// False for every other layer, which takes the path it always took.
uniform bool u_premul;
out vec4 fragColor;
${INTERPOLATE_FRAMES_GLSL}
${INTERPOLATE_FRAMES4_GLSL}
void main() {
  // Outside the layer's own RECTANGLE there is no layer. It matters for a base-track clip, whose
  // rectangle sits inside a destination that is the whole frame: fitted cover, its picture is
  // larger than the rectangle it was put in, and every engine cuts it there.
  if (v_out.x < u_clip.x || v_out.y < u_clip.y || v_out.x > u_clip.x + u_clip.z || v_out.y > u_clip.y + u_clip.w) discard;
  // Outside the KEPT part of the source is a letterbox bar: a piece of the output that stands for
  // no piece of the picture. It is the canvas - black unless the post coloured it - and the colour
  // matrix never touches it.
  //
  // u_kept is the clip's crop, and the whole frame for a clip with none. The source's own edges are
  // not the bound: the window goes on mapping past the rectangle the kept picture lands on, and
  // what lies just outside it is the part of the source the customer cropped away - which a test
  // against 0..1 drew into the bars.
  vec4 picture = vec4(u_bars, 1.0);
  if (v_uv.x >= u_kept.x && v_uv.x <= u_kept.x + u_kept.z && v_uv.y >= u_kept.y && v_uv.y <= u_kept.y + u_kept.w) {
    // The picture at this instant: the one frame, or - for a slowed clip - a frame made from the two
    // either side of it, read at the SAME coordinate so everything above and below applies to it as
    // it would to a recorded one. The test is on a uniform, so every pixel of a layer takes the same
    // side of it, and the side a layer with no second frame takes is the one read it always made.
    if (u_premul) {
      // A cutout's frame: premultiplied, its own alpha letting what is under the layer show, and its
      // colour already through the grade. Two of them are mixed as they are, which is their mix.
      picture = u_tween > 0.0 ? interpolateFrames4(u_tex, u_texNext, v_uv, u_tween) : texture(u_tex, v_uv);
    } else {
      vec3 texel = u_tween > 0.0 ? interpolateFrames(u_tex, u_texNext, v_uv, u_tween) : texture(u_tex, v_uv).rgb;
      picture = vec4(clamp(u_matrix * texel + u_offset, 0.0, 1.0), 1.0);
    }
  }
  // Premultiplied, which is what the blend function below expects.
  fragColor = picture * u_opacity;
}`;

/** No layer on a surface: one empty list for every frame with none. */
const NO_QUADS: readonly QuadDraw[] = [];

/**
 * What a frame draws between its video and its ordinary overlays, in this order, as every engine draws it: the
 * layers BEHIND the people, each through its quad - a flat one's corners where its pose puts them (`flatCorners`)
 * - then the people put back over them, the frame's video again through the matte, then the layers on a surface
 * that are not behind anybody. The people are put back only on a frame where a layer behind them draws something.
 */
export interface Underlay {
  behind: readonly QuadDraw[];
  /** The matte at this frame; null puts nobody back. */
  matte: MatteDraw | null;
  quads: readonly QuadDraw[];
}

const IDENTITY_GL = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const ZERO_OFFSET = new Float32Array([0, 0, 0]);

function isUnderlay(under: readonly QuadDraw[] | Underlay): under is Underlay {
  return !Array.isArray(under);
}

export class Painter {
  /** Not readonly only for [resize]. */
  private output: Frame;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private gl: WebGL2RenderingContext | null = null;
  private glCanvas: HTMLCanvasElement | null = null;
  private program: WebGLProgram | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  /** Where the quad's corners are bound, which the transition programs are linked to read too. */
  private position = 0;
  private readonly textures = new Map<LayerSource, WebGLTexture>();
  /**
   * The frame each playing video's texture was last filled with: the element's source and the
   * frame's media timestamp. Keyed by the TEXTURE, so a texture made afresh - after [forget], a lost
   * context - has no entry and is always filled. See [PainterOptions.skipUnchangedVideo].
   */
  private readonly videoFrames = new WeakMap<WebGLTexture, VideoStamp>();
  private readonly skipUnchangedVideo: boolean;
  /** Built the first time a frame has a transition in it, and never for a post that has none. */
  private transitionGl: TransitionGl | null = null;
  private transition2d: Transition2d | null = null;
  /** Built the first time a layer has a focus, and never for a post that has none; null once a context refused it. */
  private focusGl: FocusGl | null | undefined = undefined;
  /** Built the first time a frame has a layer on a surface, and never for a post that has none; null once a context refused it. */
  private quadGl: QuadGl | null | undefined = undefined;
  /** Built the first time a frame puts people back over a layer, and never for a post with none; null once a context refused it. */
  private matteGl: MatteGl | null | undefined = undefined;
  private matte2d: Matte2d | null = null;
  private focus2d: Focus2d | null = null;
  /** Built the first time a layer has a cutout, and never for a post that has none; null once a context refused it. */
  private cutoutGl: CutoutGl | null | undefined = undefined;
  private cutout2d: Cutout2d | null = null;
  /** Where the 2D fallback makes a synthesised frame; built the first time it needs one. */
  private tweenSurface: HTMLCanvasElement | null = null;
  /** Textures of released [GpuFrame]s, for the next copy; see [copyFrame]. */
  private spareTextures: WebGLTexture[] = [];
  /** The 2D path's copies: every canvas [copyFrame] made, and the released ones kept for the next. */
  private readonly canvasCopies = new WeakSet<HTMLCanvasElement>();
  private spareCanvases: HTMLCanvasElement[] = [];
  private readonly interpolation: 'flow' | 'blend';
  /** Built the first time a pair needs a flow; null once this context has been found unable to run one. */
  private flowEstimator: FlowEstimator | null | undefined = undefined;
  /** The pairs whose flow is kept, oldest first. */
  private readonly flows: KeptFlow[] = [];
  private matrix: ColorMatrix | null = null;
  /** The CSS filter the 2D fallback draws with; `none` when there is no colour work. */
  private cssFilter = 'none';
  private cssTints: string[] = [];
  /** The canvas colour, 0..1 RGB; see [setBackground]. */
  private background: [number, number, number] = [0, 0, 0];

  /**
   * @param onto a canvas that is already ON SCREEN to assemble the frame in, for the editor's live
   *   preview. The render passes none and gets one of its own, which it hands to the encoder; the
   *   preview passes the element in its own DOM, so the finished frame IS the picture the customer
   *   is looking at rather than something copied onto it thirty times a second.
   * @param options see [PainterOptions].
   */
  constructor(output: Frame, onto?: HTMLCanvasElement, options: PainterOptions = {}) {
    this.output = output;
    this.interpolation = options.interpolation ?? 'flow';
    this.skipUnchangedVideo = options.skipUnchangedVideo ?? false;
    this.canvas = onto ?? createCanvas(output.width, output.height);
    this.canvas.width = output.width;
    this.canvas.height = output.height;
    const ctx = this.canvas.getContext('2d', { alpha: false, willReadFrequently: false });
    if (!ctx) throw new Error('this browser would not give the renderer a 2D canvas');
    this.ctx = ctx;

    const glCanvas = createCanvas(output.width, output.height);
    const gl = glCanvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      // The frame is read back after every draw, so the buffer has to survive the draw call.
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    const built = gl ? buildProgram(gl) : null;
    if (gl && built) {
      this.gl = gl;
      this.glCanvas = glCanvas;
      this.program = built.program;
      this.uniforms = built.uniforms;
      this.position = built.position;
    } else {
      // A context with no program is one this painter will never draw with, and it still counts
      // against the handful a page may hold, so it is handed back rather than left to the collector.
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }

  /** Whether frames go through the shader, which is the path that agrees with the native engines. */
  get usesGpu(): boolean {
    return this.gl !== null;
  }

  /**
   * Assembles frames at a new size from now on, keeping everything a size does not touch: the GL
   * context, the layer program, every source's texture and the transition programs. Building a new
   * painter instead costs a context, a program compile and - on the first transition after - two
   * more programs linked, which is a visible hitch on the paused frame the customer is looking at
   * every time a sheet or the keyboard resizes the preview. Nothing a paint draws with depends on
   * what the painter was built at: the viewport, `u_frame` and every other uniform are set on every
   * paint, so a resized painter draws exactly what a new one of that size would.
   *
   * Assigning a size clears both canvases, exactly as building a new painter onto the same canvas
   * did. The transitions' frame targets are sized from the frame, so they go and are made again at
   * the new size the first time each is asked for.
   *
   * False, with nothing changed, when there is no live GPU context to keep: a painter that has
   * fallen back to 2D, or whose context was lost while nothing was painting. The caller builds a new
   * painter then, which is what brings the GPU back - and it is exactly what a resize did before.
   */
  resize(output: Frame): boolean {
    const gl = this.gl;
    const glCanvas = this.glCanvas;
    if (!gl || !glCanvas || gl.isContextLost()) return false;
    this.output = output;
    this.canvas.width = output.width;
    this.canvas.height = output.height;
    glCanvas.width = output.width;
    glCanvas.height = output.height;
    this.transitionGl?.resize(output);
    // Never built while the GPU path is up, but its frames are sized from the output if it were.
    this.transition2d?.dispose();
    this.transition2d = null;
    this.focus2d?.dispose();
    this.focus2d = null;
    this.cutout2d?.dispose();
    this.cutout2d = null;
    return true;
  }

  /** The finished frame, for the encoder and for the poster. */
  get frame(): HTMLCanvasElement {
    return this.canvas;
  }

  /**
   * The colour work for this render, set once. The CSS form is kept beside the matrix for the
   * fallback path; both come from the same ordered op list, so the two cannot drift.
   */
  setColour(matrix: ColorMatrix | null, css: { filter: string; tints: string[] }): void {
    // The flows kept were found in the picture as graded (see `optical-flow.ts`, the luma pass), so a
    // new grade makes them flows of another picture.
    if (matrix !== this.matrix) this.dropFlows();
    this.matrix = matrix;
    this.cssFilter = css.filter;
    this.cssTints = css.tints;
  }

  /**
   * The canvas, 0..1 RGB - `ComposeSpec.background` - painted wherever this painter used to paint
   * black under the video: the frame before the first layer, a layer's letterbox bars, and the
   * backdrop of each transition side. Black until somebody says otherwise, which is the frame every
   * painter drew before the canvas had a colour. Never graded: no picture is underneath it.
   */
  setBackground(rgb: readonly [number, number, number]): void {
    this.background = [rgb[0], rgb[1], rgb[2]];
    this.transition2d?.setBackground(this.background);
  }

  /** What [setBackground] last set, as a CSS colour for the 2D path's fills. */
  private backgroundCss(): string {
    const [r, g, b] = this.background;
    return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
  }

  /**
   * Everything before the overlays: black, then each video layer bottom to top. A [TransitionDraw]
   * stands where the base track's layer would, and paints the whole frame - the outgoing clip over
   * black and the incoming one over that - with the layers after it drawn over the result.
   *
   * Then what goes between the video and every other layer ([Underlay]): the layers behind the people, the
   * people put back over them, and the layers ON a flat surface (`quad-layers.ts`), in perspective - over the
   * video and under every other layer, which [paintOverlay] draws after. A list is the layers on surfaces
   * alone. None is the frame every painter drew before layers went on surfaces, by the very same calls.
   */
  paintLayers(layers: ReadonlyArray<LayerDraw | TransitionDraw>, under: readonly QuadDraw[] | Underlay = NO_QUADS): void {
    const underlay: Underlay = isUnderlay(under) ? under : { behind: NO_QUADS, matte: null, quads: under };
    const quads = underlay.quads;
    const plain = underlay.behind.length === 0;
    const gl = this.gl;
    if (gl && this.glCanvas && this.program) {
      // A LOST context - the GPU reclaimed while the page was in the background, or the browser
      // dropping its oldest context for a newer one - draws nothing and throws nothing, so without
      // this check the frame below would be the last one the context drew, over and over: a preview
      // frozen on one picture, and a web render encoding that picture to the end of the post.
      if (!gl.isContextLost() && this.paintLayersGl(gl, layers)) {
        // In the GL pass where it can be, so they are sampled through their homography; on the 2D canvas otherwise.
        const onGpu = plain ? quads.length === 0 || this.paintQuadsGl(gl, quads) : this.paintUnderGl(gl, underlay);
        this.ctx.globalAlpha = 1;
        this.ctx.globalCompositeOperation = 'source-over';
        this.ctx.filter = 'none';
        this.ctx.drawImage(this.glCanvas, 0, 0);
        if (!onGpu) {
          if (plain) for (const quad of quads) drawQuad2d(this.ctx, quad, this.output);
          else this.paintUnder2d(underlay);
        }
        return;
      }
      // Lost, or the shader refused a source and said so once: every frame after this one takes the
      // 2D path straight away rather than failing the same way thirty times a second. A context that
      // is still alive is handed back first, for the reason [dispose] gives.
      if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
      this.dropGl();
    }
    this.paintLayers2d(layers);
    if (plain) for (const quad of quads) drawQuad2d(this.ctx, quad, this.output);
    else this.paintUnder2d(underlay);
  }

  /**
   * The layers behind the people, the people over them and the layers on surfaces, in the GL pass, into the canvas's
   * own framebuffer, which holds the video. Everything that could refuse - a program, a bitmap's upload - is asked
   * before anything is drawn, so a false leaves the video as it was for the 2D canvas to draw all of it over.
   */
  private paintUnderGl(gl: WebGL2RenderingContext, underlay: Underlay): boolean {
    if (this.quadGl === undefined) this.quadGl = QuadGl.build(gl);
    const quads = this.quadGl;
    if (!quads || !quads.prepare(underlay.behind) || !quads.prepare(underlay.quads)) return false;
    const putBack = underlay.matte !== null && underlay.behind.some(quad => drawsSomething(quad, this.output));
    if (putBack && this.matteGl === undefined) this.matteGl = MatteGl.build(gl, this.position);
    const matte = putBack ? this.matteGl : null;
    if (putBack && !matte) return false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // The video kept before anything goes over it: it is what the people are put back from.
    matte?.keep(this.output);
    quads.draw(underlay.behind, this.output);
    if (matte && underlay.matte) matte.draw(underlay.matte, this.output);
    if (underlay.quads.length > 0) quads.draw(underlay.quads, this.output);
    // The layer program is the one every other paint assumes is in use.
    gl.useProgram(this.program);
    return true;
  }

  /** [paintUnderGl] on the 2D canvas, over the video it holds: a browser with no WebGL2, or a context that refused. */
  private paintUnder2d(underlay: Underlay): void {
    const putBack = underlay.matte !== null && underlay.behind.some(quad => drawsSomething(quad, this.output));
    const matte = putBack ? (this.matte2d ??= new Matte2d()) : null;
    matte?.keep(this.ctx, this.output);
    for (const quad of underlay.behind) drawUnder2d(this.ctx, quad, this.output);
    if (matte && underlay.matte) matte.draw(this.ctx, underlay.matte, this.output);
    for (const quad of underlay.quads) drawQuad2d(this.ctx, quad, this.output);
  }

  /** The layers on a surface through the GL quad program, into the canvas's own framebuffer; false where it will not draw them. */
  private paintQuadsGl(gl: WebGL2RenderingContext, quads: readonly QuadDraw[]): boolean {
    if (this.quadGl === undefined) this.quadGl = QuadGl.build(gl);
    if (!this.quadGl) return false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const drawn = this.quadGl.draw(quads, this.output);
    // The layer program is the one every other paint assumes is in use.
    gl.useProgram(this.program);
    return drawn;
  }

  /** Lets go of a layer-on-a-surface's texture, once its window has closed and its bitmap with it. */
  forgetQuad(bitmap: QuadDraw['bitmap']): void {
    this.quadGl?.forget(bitmap);
  }

  /** One overlay, centred, rotated clockwise and blended - the same three lines in both paths. */
  paintOverlay(overlay: OverlayDraw): void {
    const motion = overlay.motion && !isNeutralMotion(overlay.motion) ? overlay.motion : null;
    if (motion) {
      this.paintMovingOverlay(overlay, motion);
      return;
    }
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = overlay.opacity;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.translate(overlay.cx * this.output.width, overlay.cy * this.output.height);
    // A canvas turns clockwise for a positive angle in its own y-down space, which is exactly what
    // `rotationDeg` means, so there is no sign to flip here. The GL engines flip it; this does not.
    if (overlay.rotationDeg !== 0) ctx.rotate((overlay.rotationDeg * Math.PI) / 180);
    ctx.drawImage(overlay.bitmap, -overlay.wPx / 2, -overlay.hPx / 2, overlay.wPx, overlay.hPx);
    ctx.restore();
  }

  /**
   * One overlay where its motion has it: the same three lines with the motion's numbers folded into
   * them - the centre moved, the turn added, the size and the opacity multiplied - which is the
   * static layer's own transform and so needs no second idea of where a layer's centre is. A layer
   * the motion has shrunk to nothing or faded out is simply not drawn.
   */
  private paintMovingOverlay(overlay: OverlayDraw, motion: OverlayMotionSample): void {
    const alpha = overlay.opacity * motion.opacity;
    const w = overlay.wPx * motion.scale;
    const h = overlay.hPx * motion.scale;
    if (!(alpha > 0) || !(w > 0) || !(h > 0)) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = Math.min(1, alpha);
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.translate((overlay.cx + motion.x) * this.output.width, (overlay.cy + motion.y) * this.output.height);
    const degrees = overlay.rotationDeg + motion.rotation;
    if (degrees !== 0) ctx.rotate((degrees * Math.PI) / 180);
    ctx.drawImage(overlay.bitmap, -w / 2, -h / 2, w, h);
    ctx.restore();
  }

  /**
   * A copy of the picture `video` shows at this moment, for a caller that has to hold on to a frame
   * of an element that is PLAYING - it cannot be seeked back to - and draw it again later: a
   * [GpuFrame] on the GPU path, a canvas on the 2D path, or null when neither can be had (no picture
   * yet, a context that has gone, or a WebView that will not let the page read the element).
   *
   * The copy is taken as this is called. Each is kept until [releaseFrame], whose texture or canvas
   * then goes to the next copy, so a slowed clip copying ten frames a second allocates nothing
   * after its first few.
   */
  copyFrame(video: HTMLVideoElement): GpuFrame | HTMLCanvasElement | null {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!(width > 0) || !(height > 0)) return null;
    const gl = this.gl;
    if (gl && this.program) {
      if (gl.isContextLost()) return null;
      // Unit 0, where every paint binds its layer's texture afresh, so nothing a paint relies on is
      // disturbed by a copy made between two of them.
      gl.activeTexture(gl.TEXTURE0);
      // Any spare will do: `texImage2D` gives it storage of the frame's own size.
      const texture = this.spareTextures.pop() ?? this.newTexture(gl);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      } catch {
        // The one refusal there is, a cross-origin element (see [upload]). No copy, and the element
        // is drawn as it is - which the shader will refuse too, and say so, on the next paint.
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.deleteTexture(texture);
        return null;
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
      const frame = new GpuFrame(width, height);
      this.textures.set(frame, texture);
      return frame;
    }
    const canvas = this.spareCanvases.pop() ?? createCanvas(width, height);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(video, 0, 0, width, height);
    this.canvasCopies.add(canvas);
    return canvas;
  }

  /**
   * Lets go of a copy [copyFrame] made. Anything else - a copy another painter made, one already let
   * go of - is ignored, so a caller that outlived a painter can hand back what it holds regardless.
   */
  releaseFrame(copy: LayerSource): void {
    if (copy instanceof GpuFrame) {
      const texture = this.textures.get(copy);
      if (!texture) return;
      this.dropFlowsOf(copy);
      this.textures.delete(copy);
      if (this.spareTextures.length < MAX_SPARE_COPIES) this.spareTextures.push(texture);
      else this.gl?.deleteTexture(texture);
      return;
    }
    if (typeof HTMLCanvasElement !== 'undefined' && copy instanceof HTMLCanvasElement && this.canvasCopies.has(copy)) {
      this.canvasCopies.delete(copy);
      if (this.spareCanvases.length < MAX_SPARE_COPIES) this.spareCanvases.push(copy);
      else {
        copy.width = 0;
        copy.height = 0;
      }
    }
  }

  /**
   * Whether this painter can draw `source` as things stand. Always, for everything but a [GpuFrame],
   * which only the painter that made it can draw, and only while the texture it is still lives.
   */
  canDraw(source: LayerSource): boolean {
    if (!(source instanceof GpuFrame)) return true;
    return this.gl !== null && !this.gl.isContextLost() && this.textures.has(source);
  }

  /** A [GpuFrame] this painter holds no texture for. */
  private isGone(source: LayerSource): boolean {
    return source instanceof GpuFrame && !this.textures.has(source);
  }

  /**
   * Lets go of the texture `source` was uploaded into, for a source that will not be drawn again.
   *
   * [textureFor] keeps one texture per source object for as long as the painter lives, which suits
   * the preview: its `<video>` elements are made once and re-pointed, so there are only ever a
   * handful. The web render is the other kind of caller. It opens a new element for every file a
   * layer moves on to, and another for every transition's tail, so without this each of them left a
   * frame-sized texture on the GPU until the render ended - a real share of a phone's GPU memory on a
   * post of a dozen clips, and roughly twice that with transitions between them.
   *
   * A source drawn again afterwards simply gets a new texture. The 2D path holds none, and a context
   * that has been lost or given back has already taken every texture with it.
   */
  forget(source: LayerSource): void {
    this.dropFlowsOf(source);
    const texture = this.textures.get(source);
    if (!texture) return;
    this.textures.delete(source);
    this.gl?.deleteTexture(texture);
  }

  /**
   * Frees the textures the layers were uploaded into, and hands the GL context itself back.
   *
   * The context matters as much as the textures where a painter is not a one-off: a browser keeps
   * only a handful of live WebGL contexts per page and drops the oldest when a new one is made, so
   * a preview that builds a painter every time its stage changes size would quietly kill the
   * context of the one it is still drawing with.
   */
  dispose(): void {
    // The 2D path's frames first, because they are held whether or not there is a context: a
    // painter that fell back to 2D mid-post would otherwise keep four frame-sized canvases alive.
    this.transition2d?.dispose();
    this.transition2d = null;
    this.focus2d?.dispose();
    this.focus2d = null;
    this.cutout2d?.dispose();
    this.cutout2d = null;
    this.matte2d?.dispose();
    this.matte2d = null;
    if (this.tweenSurface) {
      this.tweenSurface.width = 0;
      this.tweenSurface.height = 0;
      this.tweenSurface = null;
    }
    for (const canvas of this.spareCanvases) {
      canvas.width = 0;
      canvas.height = 0;
    }
    this.spareCanvases = [];
    const gl = this.gl;
    if (!gl) return;
    for (const texture of this.textures.values()) gl.deleteTexture(texture);
    for (const spare of this.spareTextures) gl.deleteTexture(spare);
    this.textures.clear();
    this.transitionGl?.dispose();
    this.transitionGl = null;
    this.focusGl?.dispose();
    this.focusGl = undefined;
    this.cutoutGl?.dispose();
    this.cutoutGl = undefined;
    this.quadGl?.dispose();
    this.quadGl = undefined;
    this.matteGl?.dispose();
    this.matteGl = undefined;
    this.flowEstimator?.dispose();
    this.flowEstimator = undefined;
    this.flows.length = 0;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.dropGl();
  }

  /** Forgets the GL path, for a context that has been given back or has refused a frame. */
  private dropGl(): void {
    this.gl = null;
    this.glCanvas = null;
    this.program = null;
    this.uniforms = {};
    this.textures.clear();
    this.spareTextures = [];
    this.transitionGl = null;
    this.focusGl = undefined;
    this.cutoutGl = undefined;
    this.quadGl = undefined;
    this.matteGl = undefined;
    // Its textures went with the context; the 2D path draws the cross-fade and needs none of it.
    this.flowEstimator = undefined;
    this.flows.length = 0;
  }

  /* ------------------------------------------------------------------------------------------ */

  /** Returns false when this browser would not let the shader have a frame; see the catch below. */
  private paintLayersGl(gl: WebGL2RenderingContext, layers: ReadonlyArray<LayerDraw | TransitionDraw>): boolean {
    // Before anything is drawn, because the flow passes draw into targets of their own and leave the
    // viewport, the program and the framebuffer to be set again below.
    this.prepareFlows(gl, layers);
    gl.viewport(0, 0, this.output.width, this.output.height);
    // The canvas under every layer: black, until a post gives it a colour.
    gl.clearColor(this.background[0], this.background[1], this.background[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    // Premultiplied source over: the fragment shader already multiplied by the layer's opacity.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.program);

    const matrix = this.matrix;
    gl.uniformMatrix3fv(this.uniforms['u_matrix'] ?? null, false, matrix ? toGlColumnMajor(matrix) : IDENTITY_GL);
    gl.uniform3fv(this.uniforms['u_offset'] ?? null, matrix ? offsetVector(matrix) : ZERO_OFFSET);

    for (const layer of layers) {
      if (isTransitionDraw(layer)) {
        if (!this.paintTransitionGl(gl, layer)) {
          gl.disable(gl.BLEND);
          return false;
        }
        continue;
      }
      if (!this.drawLayerGl(gl, layer)) return false;
    }
    gl.disable(gl.BLEND);
    return true;
  }

  /**
   * One layer through the layer program, into whatever framebuffer is bound: the canvas's own for
   * an ordinary layer, a side's frame for one half of a transition. False when the browser would
   * not let the shader have the frame.
   */
  private drawLayerGl(gl: WebGL2RenderingContext, layer: LayerDraw): boolean {
    if (layer.sourceWidth <= 0 || layer.sourceHeight <= 0) return true;
    const frame: Frame = {
      width: Math.max(1, Math.round(layer.dest.w * this.output.width)),
      height: Math.max(1, Math.round(layer.dest.h * this.output.height)),
    };
    const window = sourceWindow(layer.framing, frame, layer.sourceWidth, layer.sourceHeight);

    // A held copy whose texture has gone - let go of, or made by a painter before this one - is not
    // a picture this painter has. It is left out of this frame rather than taken for a source the
    // shader refused, which would send every frame after it down the 2D path.
    if (this.isGone(layer.source)) return true;
    if (!this.upload(gl, layer.source)) {
      gl.disable(gl.BLEND);
      return false;
    }
    // Frame B of a synthesised frame goes on unit 1, where only the shader's interpolation reads it.
    // A layer with none leaves unit 1 empty - which is also what keeps a draw into a transition
    // side's target from ever finding that target's own texture bound for sampling - and sets a
    // weight of 0, which never reads it. A B that has gone is no B: A is drawn alone.
    const active = activeTween(layer);
    const tween = active && !this.isGone(active.source) ? active : null;
    if (tween) {
      gl.activeTexture(gl.TEXTURE1);
      const uploaded = this.upload(gl, tween.source);
      if (!uploaded) gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      if (!uploaded) {
        gl.disable(gl.BLEND);
        return false;
      }
    }
    // The focused picture in place of each frame, on the unit it was uploaded to, before anything
    // reads it. The flow below was found between the frames as recorded, and they move the same way
    // focused, so it serves either. False only where the focus programs would not build.
    if (!this.focusLayerGl(gl, layer, tween)) {
      gl.disable(gl.BLEND);
      return false;
    }
    // And the cut-out picture in place of that, made from the focused one where there is a focus.
    // Null only where the cutout programs would not build: the frame goes to the 2D path, which cuts
    // out too.
    const cut = this.cutoutLayerGl(gl, layer, tween);
    if (cut === null) {
      gl.disable(gl.BLEND);
      return false;
    }
    // The pair's motion on units 2 and 3, where only the interpolation reads it - worked out before the
    // frame began (see prepareFlows). A pair without it is drawn as the cross-fade.
    const flow = tween ? this.keptFlow(layer.source, tween.source) : null;
    if (flow) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, flow.flow);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, flow.visibility);
      gl.activeTexture(gl.TEXTURE0);
    }

    const bounds = boundsOf(layer);
    const kept = layer.framing.crop ?? FULL_FRAME;
    const pivot = this.pivotOf(layer);
    const radians = ((layer.rotationDeg ?? 0) * Math.PI) / 180;
    gl.uniform4f(this.uniforms['u_clip'] ?? null, bounds.x, bounds.y, bounds.w, bounds.h);
    gl.uniform4f(this.uniforms['u_kept'] ?? null, kept.x, kept.y, kept.w, kept.h);
    gl.uniform4f(this.uniforms['u_dest'] ?? null, layer.dest.x, layer.dest.y, layer.dest.w, layer.dest.h);
    gl.uniform4f(this.uniforms['u_window'] ?? null, window.x, window.y, window.w, window.h);
    gl.uniform2f(this.uniforms['u_frame'] ?? null, this.output.width, this.output.height);
    gl.uniform2f(this.uniforms['u_pivot'] ?? null, pivot.x, pivot.y);
    gl.uniform2f(this.uniforms['u_turn'] ?? null, Math.cos(radians), Math.sin(radians));
    // Set on EVERY layer, identity included: the program's uniforms outlive the draw, so a layer
    // with no camera drawn after one with a zoom would otherwise inherit it.
    const camera = layer.camera && !isIdentityView(layer.camera) ? cameraAffine(layer.camera, this.output) : null;
    gl.uniform3f(this.uniforms['u_camera'] ?? null, camera ? camera.scale : 1, camera ? camera.tx : 0, camera ? camera.ty : 0);
    gl.uniform1f(this.uniforms['u_opacity'] ?? null, layer.opacity);
    gl.uniform3f(this.uniforms['u_bars'] ?? null, this.background[0], this.background[1], this.background[2]);
    // Set on every layer for the camera's reason.
    gl.uniform1i(this.uniforms['u_premul'] ?? null, cut ? 1 : 0);
    // Set on every layer for the camera's reason: a layer with no second frame drawn after one with
    // a second frame would otherwise inherit its weight.
    gl.uniform1f(this.uniforms['u_tween'] ?? null, tween ? tween.weight : 0);
    gl.uniform1f(this.uniforms['u_flowOn'] ?? null, flow ? 1 : 0);
    if (flow) gl.uniform2f(this.uniforms['u_flowSize'] ?? null, flow.width, flow.height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (tween) {
      // Unbound again for unit 1's reason: nothing a later draw renders into may be left bound.
      for (const unit of flow ? [gl.TEXTURE3, gl.TEXTURE2, gl.TEXTURE1] : [gl.TEXTURE1]) {
        gl.activeTexture(unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      gl.activeTexture(gl.TEXTURE0);
    }
    return true;
  }

  /**
   * Binds the FOCUSED picture of the layer's frame on unit 0, and of frame B on unit 1 for a
   * synthesised frame, where the layer has a focus that changes anything; see [LayerDraw.focus]. The
   * frames' own textures are already uploaded and bound there, and stay what a layer with no focus
   * is drawn from. False where the focus programs would not build, which the caller answers as it
   * answers a source the shader refused: the frame goes to the 2D path, which draws a focus too.
   */
  private focusLayerGl(gl: WebGL2RenderingContext, layer: LayerDraw, tween: FrameTween | null): boolean {
    const focusA = activeFocus(layer.focus);
    const focusB = tween ? activeFocus(tween.focus === undefined ? layer.focus : tween.focus) : null;
    if (!focusA && !focusB) return true;
    const focus = this.focusGl === undefined ? (this.focusGl = FocusGl.create(gl, this.position)) : this.focusGl;
    if (!focus) return false;
    const work = this.focusWork(layer.sourceWidth, layer.sourceHeight);
    const textureA = this.textures.get(layer.source);
    if (focusA && textureA) {
      const focused = focus.apply(textureA, layer.sourceWidth, layer.sourceHeight, focusA, work, 'a');
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, focused);
    }
    const textureB = tween ? this.textures.get(tween.source) : undefined;
    if (focusB && textureB) {
      const focused = focus.apply(textureB, layer.sourceWidth, layer.sourceHeight, focusB, work, 'b');
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, focused);
      gl.activeTexture(gl.TEXTURE0);
    }
    // apply() leaves unit 0 active and its own texture on it after a pass; put back the one the draw
    // reads when only frame B was focused.
    if (!focusA && textureA) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textureA);
    }
    return true;
  }

  /**
   * Binds the CUT-OUT picture of the layer's frame on unit 0, and of frame B on unit 1 for a
   * synthesised frame, where the layer has a cutout; see [LayerDraw.cutout]. What is cut out is what is
   * bound there already - the focused picture, or the frame's own - and what replaces it is graded and
   * premultiplied, which the layer program is told with `u_premul`.
   *
   * True when it cut something out, false for a layer with no cutout, which is left exactly as it was;
   * null where the cutout programs would not build, which the caller answers as it answers a source
   * the shader refused. Both frames of a pair are cut out whenever either has a cutout - they are the
   * one clip's - because the layer program takes both as graded once one is.
   */
  private cutoutLayerGl(gl: WebGL2RenderingContext, layer: LayerDraw, tween: FrameTween | null): boolean | null {
    const ownA = layer.cutout ?? null;
    const ownB = tween ? (tween.cutout === undefined ? ownA : tween.cutout) : null;
    const lookA = ownA ?? ownB;
    if (!lookA) return false;
    const cutout = this.cutoutGl === undefined ? (this.cutoutGl = CutoutGl.create(gl, this.position)) : this.cutoutGl;
    if (!cutout) return null;
    const work = this.focusWork(layer.sourceWidth, layer.sourceHeight);
    const matrix = this.matrix;
    const grade = { matrix: matrix ? toGlColumnMajor(matrix) : IDENTITY_GL, offset: matrix ? offsetVector(matrix) : ZERO_OFFSET };
    gl.activeTexture(gl.TEXTURE1);
    const boundB = tween ? (gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null) : null;
    gl.activeTexture(gl.TEXTURE0);
    const boundA = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
    const cutB = boundB ? cutout.apply(boundB, ownB ?? lookA, grade, work, 'b') : null;
    const cutA = boundA ? cutout.apply(boundA, lookA, grade, work, 'a') : null;
    if (cutB) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, cutB);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, cutA ?? boundA);
    return true;
  }

  /**
   * The size a layer's frame is focused at: the source's own, or smaller where the source is larger
   * than this painter ever draws it - one and a half times the output's longer side, which is room for
   * a crop or a zoom into it before the focused picture softens. A 4K clip in a preview a few hundred
   * pixels wide is focused at a fraction of its pixels, for the same picture on screen.
   */
  private focusWork(sourceWidth: number, sourceHeight: number): Frame {
    const cap = Math.max(this.output.width, this.output.height) * FOCUS_WORK_SCALE;
    const scale = Math.min(1, cap / Math.max(sourceWidth, sourceHeight));
    return { width: Math.max(1, Math.round(sourceWidth * scale)), height: Math.max(1, Math.round(sourceHeight * scale)) };
  }

  /**
   * Works out the motion of every pair this frame draws from that has none yet - a slowed layer, or a
   * transition side, whose two frames are both held pictures - so that [drawLayerGl] finds it waiting.
   * A pair is worked out once and then kept (see [forget]), so at 0.3x this runs on one output frame in
   * three or four.
   *
   * Nothing is done for a painter told to blend, for a pair whose B is a `<video>` still standing in
   * for its copy (the preview's first moments on a new frame: the element's picture is about to move
   * on, and a flow of it would be of the wrong frame), or on a GPU found unable to run the flow.
   */
  private prepareFlows(gl: WebGL2RenderingContext, layers: ReadonlyArray<LayerDraw | TransitionDraw>): void {
    if (this.interpolation !== 'flow' || this.flowEstimator === null) return;
    for (const draw of layers) {
      // An incoming side at no alpha is not drawn (see paintTransitionGl), so it needs no flow yet.
      for (const layer of isTransitionDraw(draw) ? [draw.from, draw.look.alpha > 0 ? draw.to : null] : [draw]) {
        const tween = layer ? activeTween(layer) : null;
        if (!layer || !tween) continue;
        const a = layer.source;
        const b = tween.source;
        if (!isHeldPicture(a) || !isHeldPicture(b) || a.width !== b.width || a.height !== b.height) continue;
        if (this.keptFlow(a, b)) continue;
        const estimator = this.flowEstimator ?? (this.flowEstimator = FlowEstimator.create(gl, this.position));
        if (!estimator) return;
        // Uploaded here rather than in the draw, which finds them already uploaded: a held picture is
        // uploaded once.
        const uploadedA = this.upload(gl, a);
        const uploadedB = uploadedA && this.upload(gl, b);
        gl.bindTexture(gl.TEXTURE_2D, null);
        const textureA = this.textures.get(a);
        const textureB = this.textures.get(b);
        if (!uploadedB || !textureA || !textureB) continue;
        const matrix = this.matrix;
        const grade = { matrix: matrix ? toGlColumnMajor(matrix) : IDENTITY_GL, offset: matrix ? offsetVector(matrix) : ZERO_OFFSET };
        const result = estimator.estimate(textureA, textureB, a.width, a.height, grade);
        if (!result) continue;
        this.flows.push({ a, b, result });
        while (this.flows.length > MAX_KEPT_FLOWS) estimator.release(this.flows.shift()!.result);
      }
    }
  }

  /** Lets go of the flow of every pair with `source` in it, which will not be drawn from again. */
  private dropFlowsOf(source: LayerSource): void {
    for (let i = this.flows.length - 1; i >= 0; i--) {
      const kept = this.flows[i]!;
      if (kept.a !== source && kept.b !== source) continue;
      this.flows.splice(i, 1);
      this.flowEstimator?.release(kept.result);
    }
  }

  /** Lets go of every kept flow. */
  private dropFlows(): void {
    for (const kept of this.flows) this.flowEstimator?.release(kept.result);
    this.flows.length = 0;
  }

  /** The kept flow of the pair `a` to `b`, if it has one. */
  private keptFlow(a: LayerSource, b: LayerSource): FlowResult | null {
    for (const kept of this.flows) if (kept.a === a && kept.b === b) return kept.result;
    return null;
  }

  /**
   * Binds `source`'s texture to the ACTIVE unit with the source's current picture in it. False when
   * the browser would not let the shader have it.
   */
  private upload(gl: WebGL2RenderingContext, source: LayerSource): boolean {
    // A copy made by [copyFrame] IS its texture: there is nothing to upload, and nothing to bind once
    // it has gone (see [drawLayerGl], which never lets one that has gone get this far).
    if (source instanceof GpuFrame) {
      const texture = this.textures.get(source);
      gl.bindTexture(gl.TEXTURE_2D, texture ?? null);
      return texture !== undefined;
    }
    // A bitmap cannot change once it is made - a picture on the timeline, decoded once, or one frame
    // of a slowed clip held for the frames made from it - and nor can the canvas a picture was decoded
    // onto (see `isStillPicture`), so either is uploaded the first time it is drawn and never again.
    // Anything else is re-uploaded below.
    const still = isStill(source);
    const uploaded = still && this.textures.has(source);
    const texture = this.textureFor(gl, source);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // A playing video still on the frame its texture holds keeps it; see [PainterOptions.skipUnchangedVideo].
    // Read BEFORE the upload, so the frame recorded is never newer than the one uploaded: a frame that
    // moves on in between is simply uploaded again next paint.
    const stamp = this.skipUnchangedVideo && !still ? playingFrameStamp(source) : null;
    if (stamp) {
      const held = this.videoFrames.get(texture);
      if (held && held.src === stamp.src && held.timestamp === stamp.timestamp) return true;
    }
    try {
      // Re-uploaded every frame because the source is a `<video>` whose picture has moved on; the
      // texture object itself is kept, which is what saves the allocation.
      if (!uploaded) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      if (stamp) this.videoFrames.set(texture, stamp);
      else this.videoFrames.delete(texture);
    } catch {
      this.videoFrames.delete(texture);
      // Not uploaded after all, so a bitmap must not be taken for one that was on its next frame.
      if (still) this.textures.delete(source);
      // A cross-origin `<video>` does not merely TAINT a GL texture the way it taints a 2D
      // canvas: `texImage2D` throws a SecurityError outright. Every source this package loads is
      // same-origin (a blob, or the host's own file scheme), so this is the editor being pointed
      // at a remote URL by a host that may - and the honest answer is the picture drawn without a
      // shader rather than no picture at all.
      return false;
    }
    return true;
  }

  /**
   * A transition, over the whole frame. Each present side is drawn by [drawLayerGl] into a frame of
   * its own that starts opaque black - so its picture is framed and graded exactly as it would be
   * with no transition, and its bars are black and part of it - and `TransitionGl` then blurs and
   * mixes the two onto the canvas. False, as for a layer, when a side's frame could not be had; the
   * whole frame then goes to the 2D path, which draws transitions too.
   *
   * Leaves the layer program in use, blending on and the canvas's framebuffer bound, which is what
   * every layer drawn over the transition expects to find.
   */
  private paintTransitionGl(gl: WebGL2RenderingContext, draw: TransitionDraw): boolean {
    const gpu = this.transitionGl ?? (this.transitionGl = TransitionGl.create(gl, this.output, this.position));
    if (!gpu) return false;
    // Every transition, rather than once: a colour is three numbers, and a side is laid on it.
    gpu.setBackground(this.background);
    const hasFrom = hasPicture(draw.from);
    // An incoming side at no alpha covers nothing anywhere - its coverage is alpha times the mask -
    // so it is left out rather than uploaded, drawn and blurred to be multiplied by nought. Half of a
    // zoom and the first third of a blur are frames like that.
    const hasTo = hasPicture(draw.to) && draw.look.alpha > 0;

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    for (const [side, layer] of [
      ['from', hasFrom ? draw.from : null],
      ['to', hasTo ? draw.to : null],
    ] as const) {
      if (!layer) continue;
      gpu.beginSide(side);
      if (!this.drawLayerGl(gl, layer)) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return false;
      }
    }
    gpu.composite(draw, hasFrom, hasTo);

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    return true;
  }

  /**
   * The point a layer TURNS ABOUT, in output pixels: the centre of the rectangle its picture is
   * placed in, which is what `ComposePlacement` names and what the preview's gestures move.
   *
   * One formula for both kinds of layer. An extra track's rectangle became its `dest` when the plan
   * was built and was taken off the clip, so the framing has none and this is the destination's own
   * centre. A base-track clip keeps its rectangle in the framing and is drawn into a destination
   * that is the whole frame, so the rectangle - which is in fractions of that destination - is put
   * back through it here. Turning about the DESTINATION's centre instead would swing a base clip
   * around the middle of the frame rather than around itself.
   */
  private pivotOf(layer: LayerDraw): { x: number; y: number } {
    const bounds = boundsOf(layer);
    return {
      x: (bounds.x + bounds.w / 2) * this.output.width,
      y: (bounds.y + bounds.h / 2) * this.output.height,
    };
  }

  /**
   * The same frame without a shader.
   *
   * `ctx.filter` carries the colour work as CSS, which is what the preview already draws with, and
   * the tints go on afterwards as translucent fills clipped to the picture - CSS has no filter
   * function for a tint, which is exactly why `resolveFilterOps` moves every tint to the end of the
   * list in the first place.
   */
  private paintLayers2d(layers: ReadonlyArray<LayerDraw | TransitionDraw>): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = this.backgroundCss();
    ctx.fillRect(0, 0, this.output.width, this.output.height);
    ctx.restore();

    for (const layer of layers) {
      if (isTransitionDraw(layer)) {
        // Each side is drawn whole by the very routine below, into a frame of its own, so the
        // fallback's transition is framed and coloured exactly as its fallback layers are.
        const transition = this.transition2d ?? (this.transition2d = new Transition2d(this.output));
        transition.setBackground(this.background);
        transition.paint(ctx, layer, (into, side) => this.drawLayer2d(into, side));
        continue;
      }
      this.drawLayer2d(ctx, layer);
    }
  }

  /** One layer onto a 2D context the size of the output: the painter's own, or a transition side's. */
  private drawLayer2d(ctx: CanvasRenderingContext2D, layer: LayerDraw): void {
    if (layer.sourceWidth <= 0 || layer.sourceHeight <= 0) return;
    const frame: Frame = {
      width: Math.max(1, Math.round(layer.dest.w * this.output.width)),
      height: Math.max(1, Math.round(layer.dest.h * this.output.height)),
    };
    const window = sourceWindow(layer.framing, frame, layer.sourceWidth, layer.sourceHeight);
    const rects = drawRects(window, frame, layer.sourceWidth, layer.sourceHeight, layer.framing.crop);

    const originX = layer.dest.x * this.output.width;
    const originY = layer.dest.y * this.output.height;
    // Where this layer is allowed to paint: its own rectangle, which for an extra layer IS the
    // destination and for a base-track clip is a rectangle inside it. In output pixels.
    const bounds = boundsOf(layer);
    const clipX = bounds.x * this.output.width;
    const clipY = bounds.y * this.output.height;
    const clipW = Math.max(1, bounds.w * this.output.width);
    const clipH = Math.max(1, bounds.h * this.output.height);

    ctx.save();
    // The camera goes on FIRST, so it acts last: a canvas applies the transforms composed onto it in
    // reverse, which makes this `camera * turn` - the layer turned and then seen through the camera,
    // the shader's order. `transform` and not `setTransform`, because a transition side is drawn
    // here onto a surface of its own and the camera composes with whatever that surface holds.
    // Everything below - the clip, the black, the picture, the tints - goes through it, and
    // `drawImage` samples the SOURCE through the whole transform, so the fallback stays sharp too.
    // No camera, no transform: the fallback's old path exactly.
    if (layer.camera && !isIdentityView(layer.camera)) {
      const camera = cameraAffine(layer.camera, this.output);
      ctx.transform(camera.scale, 0, 0, camera.scale, camera.tx, camera.ty);
    }
    // Before the clip and before the draw, so the rectangle is cut in the layer's OWN turned
    // frame - which is what `cover` clipping to a turned rectangle means, and what the GL path
    // gets for free by turning the quad it samples through.
    const radians = ((layer.rotationDeg ?? 0) * Math.PI) / 180;
    if (radians !== 0) {
      const pivot = this.pivotOf(layer);
      ctx.translate(pivot.x, pivot.y);
      ctx.rotate(radians);
      ctx.translate(-pivot.x, -pivot.y);
    }
    ctx.beginPath();
    ctx.rect(clipX, clipY, clipW, clipH);
    ctx.clip();
    // A layer's own frame is black first, so its letterbox bars cover whatever is under them
    // exactly as they do natively rather than letting it show through. Unconditional, because the
    // GL path above is: its shader paints every sample that falls outside the source black at the
    // layer's opacity, whatever size the rectangle is. The test this replaces was `dest.w < 1 ||
    // dest.h < 1` - a layer smaller than the output - which stopped being a proxy for anything
    // the moment a rectangle could be larger than the output or hang off its edge, and would have
    // made a layer's bars turn transparent as a pinch took it through the frame's own size.
    ctx.globalAlpha = layer.opacity;
    // The canvas colour, as the GL path's bars are; black for a post that has none. Round a cut-out
    // picture and not under it, where the GL path's shader paints none either: what is under the
    // layer shows through its cutout.
    ctx.fillStyle = this.backgroundCss();
    if (layer.cutout && rects) {
      ctx.beginPath();
      ctx.rect(clipX, clipY, clipW, clipH);
      ctx.rect(originX + rects.dx, originY + rects.dy, rects.dw, rects.dh);
      ctx.fill('evenodd');
    } else {
      ctx.fillRect(clipX, clipY, clipW, clipH);
    }
    // A [GpuFrame] is a texture, which this path has no way to draw: its layer keeps its black. The
    // preview asks [canDraw] before it hands one over, so only a frame in which the GPU gave up part
    // way through can meet one here, and the next frame is drawn from the element instead.
    const source = drawable2d(layer.source);
    if (rects && source) {
      // A synthesised frame is made first, whole and at the source's own size, and then drawn from
      // exactly as a recorded frame would be - the same rectangles, the same filter, the same tints.
      const tween = activeTween(layer);
      const frameB = tween ? drawable2d(tween.source) : null;
      const recorded = tween && frameB ? this.interpolated2d(source, frameB, tween.weight, layer.sourceWidth, layer.sourceHeight) : source;
      // Focused after the in-between frame is made rather than before, the contract's other order,
      // which costs the fallback one focus a frame instead of two.
      const focus = activeFocus(layer.focus);
      const work = focus ? this.focusWork(layer.sourceWidth, layer.sourceHeight) : null;
      const picture = focus && work ? (this.focus2d ?? (this.focus2d = new Focus2d())).apply(recorded, layer.sourceWidth, layer.sourceHeight, focus, work) : recorded;
      // The focused picture is at its working size, so the part of the source the layer shows is read
      // off it at that scale.
      // Cut out from the focused picture, graded on the way in (see Cutout2d), so it is drawn with no
      // filter and no tints of its own. A picture whose pixels cannot be read is drawn as it is.
      const cutout = layer.cutout ?? null;
      const cut = cutout ? (this.cutout2d ?? (this.cutout2d = new Cutout2d())).apply(picture, cutout, this.focusWork(layer.sourceWidth, layer.sourceHeight), this.cssFilter, this.cssTints) : null;
      const drawn = cut ?? picture;
      const k = cut ? cut.width / layer.sourceWidth : picture === recorded || !work ? 1 : work.width / layer.sourceWidth;
      ctx.globalAlpha = layer.opacity;
      ctx.filter = cut ? 'none' : this.cssFilter;
      ctx.drawImage(drawn, rects.sx * k, rects.sy * k, rects.sw * k, rects.sh * k, originX + rects.dx, originY + rects.dy, rects.dw, rects.dh);
      ctx.filter = 'none';
      for (const tint of cut ? [] : this.cssTints) {
        ctx.globalAlpha = layer.opacity;
        ctx.fillStyle = tint;
        ctx.fillRect(originX + rects.dx, originY + rects.dy, rects.dw, rects.dh);
      }
    }
    ctx.restore();
  }

  /**
   * The fallback's synthesised frame: A and B mixed by `interpolateFrames2d` onto a surface the size
   * of the source, which is made the first time a slowed clip is drawn without a GPU and kept -
   * resized only when a source of another size comes along. One surface is enough: a layer is drawn
   * from it completely before the next layer, or the other side of a transition, is made in it.
   */
  private interpolated2d(frameA: CanvasImageSource, frameB: CanvasImageSource, weight: number, width: number, height: number): HTMLCanvasElement {
    const surface = this.tweenSurface ?? (this.tweenSurface = createCanvas(width, height));
    if (surface.width !== width || surface.height !== height) {
      surface.width = width;
      surface.height = height;
    }
    const ctx = surface.getContext('2d');
    if (ctx) interpolateFrames2d(ctx, frameA, frameB, weight, width, height);
    return surface;
  }

  private textureFor(gl: WebGL2RenderingContext, source: LayerSource): WebGLTexture {
    const existing = this.textures.get(source);
    if (existing) return existing;
    if (isStill(source)) this.sweepClosedBitmaps(gl);
    const texture = this.newTexture(gl);
    this.textures.set(source, texture);
    return texture;
  }

  /** A texture set up the way every layer's is, left bound to the active unit. */
  private newTexture(gl: WebGL2RenderingContext): WebGLTexture {
    const texture = gl.createTexture();
    if (!texture) throw new Error('the GPU would not allocate a texture for the render');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // CLAMP_TO_EDGE is belt and braces - the shader already refuses to sample outside the source -
    // and LINEAR is what makes a scaled clip look scaled rather than blocky.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return texture;
  }

  /**
   * Lets go of the texture of every picture that has since been let go of.
   *
   * A picture on the timeline is a bitmap, or the canvas it was decoded onto, and a new one is a new
   * texture; the old one's owner closes or empties it when it moves on (`releasePicture`), and
   * nothing else would ever tell the painter. Either then reports a size of 0, which is how it is
   * found. Run only when a new picture arrives, so it costs a walk of a few entries per picture
   * change and nothing per frame.
   */
  private sweepClosedBitmaps(gl: WebGL2RenderingContext): void {
    for (const [source, texture] of this.textures) {
      if (isReleased(source)) {
        gl.deleteTexture(texture);
        this.textures.delete(source);
      }
    }
    // And the flow of any pair with a closed frame in it, which can never be drawn again.
    for (let i = this.flows.length - 1; i >= 0; i--) {
      const kept = this.flows[i]!;
      if (!isReleased(kept.a) && !isReleased(kept.b)) continue;
      this.flows.splice(i, 1);
      this.flowEstimator?.release(kept.result);
    }
  }
}

/**
 * The part of the OUTPUT a layer may paint on, in fractions of it: the rectangle its picture was
 * placed in.
 *
 * One formula for both kinds of layer, which is the point. An extra layer's rectangle BECAME its
 * `dest` when the plan was built and was taken off the clip, so the framing has none and this is
 * simply the destination. A base-track clip keeps its rectangle in the framing and is drawn into a
 * destination that is the whole frame, so the rectangle - in fractions of that destination - is put
 * back through it here.
 *
 * It is the layer's clip AND the point it turns about, and those have to be the same rectangle:
 * `ComposePlacement` says `fit` is measured in the upright rectangle and the fitted picture is
 * turned as one piece, with `cover` still clipping to the rectangle in the rectangle's own turned
 * frame. Without the clip a base clip fitted `cover` paints its overflow across the whole frame,
 * because the only edge the sampler knows about is the SOURCE's.
 */
function boundsOf(layer: LayerDraw): ComposeRect {
  const rect = layer.framing.rect;
  if (!rect) return layer.dest;
  return {
    x: layer.dest.x + rect.x * layer.dest.w,
    y: layer.dest.y + rect.y * layer.dest.h,
    w: rect.w * layer.dest.w,
    h: rect.h * layer.dest.h,
  };
}

/**
 * A layer's second frame when there is one worth drawing: a weight above nothing. A weight past 1 is
 * held at 1, which is frame B alone. Null - the one-frame path - for everything else.
 */
function activeTween(layer: LayerDraw): FrameTween | null {
  const tween = layer.tween;
  if (!tween || !(tween.weight > 0)) return null;
  return tween.weight > 1 ? { source: tween.source, weight: 1 } : tween;
}

/** A focus worth drawing: one that softens, greys or darkens something. Null - the old path - otherwise. */
function activeFocus(focus: FocusDraw | null | undefined): FocusDraw | null {
  return focus && (focus.blur > 0 || focus.mono > 0 || focus.dim > 0) ? focus : null;
}

/**
 * Whether a transition side has a picture to draw. A side with none is ABSENT - transparent over
 * whatever is under it - rather than a black frame, which is what drawing a source with no size
 * into a frame cleared to black would otherwise have made it.
 */
function hasPicture(layer: LayerDraw | null): layer is LayerDraw {
  return layer !== null && layer.sourceWidth > 0 && layer.sourceHeight > 0;
}

/**
 * Whether a source is a picture that cannot change - a bitmap or a decoded picture's canvas, not yet
 * let go of, or a [GpuFrame] - and so one whose flow can be worked out once and kept. One let go of
 * reports a size of nothing.
 */
function isHeldPicture(source: LayerSource): source is ImageBitmap | HTMLCanvasElement | GpuFrame {
  if (source instanceof GpuFrame) return true;
  return isStill(source) && source.width > 0 && source.height > 0;
}

/** A picture that cannot change once made: a bitmap, or the canvas a picture was decoded onto. */
function isStill(source: LayerSource): source is ImageBitmap | HTMLCanvasElement {
  return (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) || isStillPicture(source);
}

/** A still its owner has let go of - closed, or emptied - which reports a size of nothing. */
function isReleased(source: LayerSource): boolean {
  return isStill(source) && source.width === 0 && source.height === 0;
}

/** What the 2D path can draw `source` as: itself, or nothing for a [GpuFrame], which is a texture. */
function drawable2d(source: LayerSource): CanvasImageSource | null {
  return source instanceof GpuFrame ? null : source;
}

/** Which frame a video's texture holds: see [PainterOptions.skipUnchangedVideo]. */
interface VideoStamp {
  src: string;
  timestamp: number;
}

/**
 * The frame a PLAYING `<video>` is showing, as its source and the frame's media timestamp; null for
 * anything else - a picture, a copy, a paused or seeking element, one with no frame yet, a browser
 * with no `VideoFrame` - which is then uploaded as it always was. Paused, the preview only paints when
 * something has moved, so there is nothing to save there, and a paused element is the one case where
 * a frame could come back to a timestamp its texture was last filled near.
 */
function playingFrameStamp(source: LayerSource): VideoStamp | null {
  if (typeof HTMLVideoElement === 'undefined' || !(source instanceof HTMLVideoElement)) return null;
  if (typeof VideoFrame !== 'function' || source.paused || source.seeking || source.readyState < 2) return null;
  let frame: VideoFrame;
  try {
    frame = new VideoFrame(source);
  } catch {
    return null;
  }
  try {
    return { src: source.currentSrc, timestamp: frame.timestamp };
  } finally {
    frame.close();
  }
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * Compiles the one program, or null for a context that would not give it - which is treated as "no
 * GL here" rather than as a failure, because the 2D path renders the same video.
 */
function buildProgram(gl: WebGL2RenderingContext): { program: WebGLProgram; uniforms: Record<string, WebGLUniformLocation | null>; position: number } | null {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  if (!vertex || !fragment) return null;

  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  gl.useProgram(program);
  // One quad, uploaded once. Every layer is the same four corners with different uniforms.
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'a_pos');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.uniform1i(gl.getUniformLocation(program, 'u_tex'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'u_texNext'), 1);
  // A slowed pair's motion, from `optical-flow-gl.ts`: see INTERPOLATE_FRAMES_GLSL.
  gl.uniform1i(gl.getUniformLocation(program, 'u_flow'), 2);
  gl.uniform1i(gl.getUniformLocation(program, 'u_visibility'), 3);
  gl.activeTexture(gl.TEXTURE0);

  return {
    program,
    position,
    uniforms: {
      u_dest: gl.getUniformLocation(program, 'u_dest'),
      u_window: gl.getUniformLocation(program, 'u_window'),
      u_frame: gl.getUniformLocation(program, 'u_frame'),
      u_pivot: gl.getUniformLocation(program, 'u_pivot'),
      u_clip: gl.getUniformLocation(program, 'u_clip'),
      u_kept: gl.getUniformLocation(program, 'u_kept'),
      u_turn: gl.getUniformLocation(program, 'u_turn'),
      u_camera: gl.getUniformLocation(program, 'u_camera'),
      u_matrix: gl.getUniformLocation(program, 'u_matrix'),
      u_offset: gl.getUniformLocation(program, 'u_offset'),
      u_opacity: gl.getUniformLocation(program, 'u_opacity'),
      u_bars: gl.getUniformLocation(program, 'u_bars'),
      u_tween: gl.getUniformLocation(program, 'u_tween'),
      u_premul: gl.getUniformLocation(program, 'u_premul'),
      u_flowOn: gl.getUniformLocation(program, 'u_flowOn'),
      u_flowSize: gl.getUniformLocation(program, 'u_flowSize'),
    },
  };
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}
