/**
 * `videokit-video-composer` - the native video render engine.
 *
 * The contract is deliberately declarative: JS hands over a fully resolved `ComposeSpec` (every
 * time in milliseconds, every URI already pointing at a file the native side can open) and the
 * platform does ALL of the work - demux, decode, colour, overlays, audio mixing, encode, mux.
 * Nothing is rendered in the WebView, and the render itself moves no media bytes across the bridge.
 * The one input that has to cross first is a `blob:` URL the page holds, which no native engine can
 * open: `withNativeRenderInputs` writes each out through `stageRenderInput` before the render and
 * deletes it after (see **Render inputs a page holds**, below).
 *
 * A file is opened by what it holds, not by what it is called. A render input written with no
 * extension - a blob staged from a type nothing names, or music an older host wrote out as
 * `render-input-<uuid>` - or with the wrong one renders on Android, whose Media3 reads the content,
 * and on iOS, which reads the first bytes and opens the file under a name that says what they are.
 *
 * A `file://` URI is best percent-encoded, as every URI the plugin hands out already is. iOS
 * decodes one that holds a `%` once and takes one that holds none literally, so a raw space, `#` or
 * `?` is part of the file's name there, where Android's `Uri` reads the last two as the start of a
 * fragment and a query. iOS also looks for a path into an app container the app no longer has - the
 * container's id can change across an update or a restore - at the same place in the current one,
 * before anything reports the file missing.
 *
 * Long-running calls do not hold a `PluginCall` open. `compose()` resolves with a `jobId` as soon
 * as the job is registered; the outcome arrives as a `completed` / `failed` event and can always
 * be re-read with `getState({ jobId })`. That is what lets a render survive the Activity being
 * destroyed while a foreground service keeps the process alive.
 *
 * iOS has no such service to offer a render. A backgrounded app is denied the GPU and the encoder,
 * and no background time gives them back, so leaving the app - Home, the lock button, a switch to
 * another app - stops every render there and reports it `interrupted` (see [ComposeFailureCode]).
 * What survives is the job record and its answer, exactly as on Android.
 *
 * The `VideoComposerPlugin` interface itself lives next door in `plugin.ts`, and only because it is
 * the one thing here that names a Capacitor type. This file is reached by `capacitor-video-kit/editor`
 * for `ComposeSpec` and `FilterOp`, and a web host that imports that entry point has no
 * `@capacitor/core` to resolve, so a single `import type` here becomes a TS2307 inside its
 * `node_modules` the moment it compiles without `skipLibCheck`.
 */

/* -------------------------------------------------------------------------------------------- */
/* Compose spec                                                                                   */
/* -------------------------------------------------------------------------------------------- */

/** How a source frame is fitted into the output rectangle when the aspect ratios differ. */
export type ComposeFit = 'contain' | 'cover';

/** A rectangle in normalised coordinates: TOP-LEFT origin, y down - the same system
    ComposeOverlay.cx/cy already uses. A crop is inside 0..1 and a [ComposePlacement] need not be. */
export interface ComposeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Where a clip's picture is drawn: a rectangle that may also be TURNED.
 *
 * `rotationDeg` is `ComposeOverlay.rotationDeg` in every respect that matters to an engine - the
 * same clockwise degrees CSS `rotate()` means, the same sign flip where a platform's frame is y-up,
 * the same position at the end of the placement maths - so a layer turns with the transform each
 * engine already builds for a sticker.
 *
 * It turns about the rectangle's CENTRE, computed in OUTPUT PIXELS. The centre because that is the
 * only origin a drag survives; output pixels because normalised space is stretched by the frame,
 * and an angle applied in 0..1 coordinates shears a square window into a rhombus on a 720x1280
 * post. An engine therefore resolves the rectangle to pixels first and turns it there, which is
 * also what the preview's CSS does.
 *
 * `fit` is measured BEFORE the turn, in the upright rectangle, and the fitted result is turned as
 * one piece. The picture keeps its size while it is turned, `contain` and `cover` mean what they
 * mean with no angle at all, and `cover` still clips to the rectangle in the rectangle's own turned
 * frame. Fitting into the turned rectangle's bounding box instead would make the video swell and
 * shrink as it turns.
 *
 * Absent is upright, and the builder never writes a `rotationDeg` of 0: a missing key is what tells
 * an engine there is no turn to make, exactly as a missing `rect` tells it there is no placement.
 *
 * The four numbers are FINITE and positive, and that is all. A placement is not held inside the
 * frame the way a crop is held inside its source: a picture may be drawn off the edge of the
 * output, because a customer dragging a video half off the canvas is asking for the overhang to be
 * cut off there. Every engine already cuts at the output frame, so this costs none of them a line.
 * What each parser does guarantee is the pair of rules `normalisePlacement` states: a strip of the
 * rectangle `MIN_ON_FRAME` wide is on the frame, and neither side is larger than
 * `MAX_PLACEMENT_SIZE` of it.
 */
export interface ComposePlacement extends ComposeRect {
  /** CLOCKWISE degrees about the rectangle's CENTRE, matching CSS `rotate()`. Absent is upright. */
  rotationDeg?: number;
}

/**
 * A clip's placement rectangle, LOWERED to keys exactly as [ComposeCamera] is: JS compiles the ease of
 * a split opening and closing into straight lines (`compileLayoutMotions` in
 * `src/editor/layout-motion.ts`), and an engine only interpolates between the keys it is handed.
 *
 * READING IT, at output time `t` (ms): exactly the camera's reading. The keys are in [atMs] order,
 * non-decreasing. Before the first key and after the last the end key HOLDS. Between key `i` and
 * `i + 1` each of the four is read by straight-line interpolation,
 * `v = v[i] + (v[i + 1] - v[i]) * (t - atMs[i]) / (atMs[i + 1] - atMs[i])`; two keys at the same time
 * are a STEP, the later one taking effect at that time. The five arrays have the same length, 1 to
 * [MAX_RECT_MOTION_KEYS].
 *
 * DRAWING IT. With the four read at `t`, the clip is drawn exactly as it would be with a static
 * `rect` of those numbers: cropped, fitted into the rectangle, turned by `rect.rotationDeg` about its
 * centre in output pixels, graded. A rectangle with no width or no height draws nothing at that
 * instant. Unlike a static placement the rectangle may leave the frame altogether - a picture sliding
 * in from below starts wholly under the bottom edge - and the output frame cuts it there as it cuts
 * any overhang.
 *
 * Each parser CLAMPS every value - `x` and `y` to -4..4, `w` and `h` to 0..`MAX_PLACEMENT_SIZE` - and
 * REFUSES, as shape errors with the path that broke: a motion that is not an object, a missing array
 * or one that is not an array, one whose length is not `atMs`'s, a key nobody defined, more than
 * [MAX_RECT_MOTION_KEYS] keys, a time that is not a finite number or goes back in time, and a value
 * that is not a finite number. `normaliseRectMotion` states these rules once for the web engine and
 * the tests; the Kotlin and Swift parsers check in the same order: `atMs`, then `x`, `y`, `w` and `h`,
 * then the unknown keys, then the count, then the times, then the values.
 */
export interface ComposeRectMotion {
  /** Output-timeline milliseconds, non-decreasing; equal times are a step (the later key wins). */
  atMs: number[];
  /** The rectangle's left edge, a fraction of the output width. */
  x: number[];
  /** Its top edge, a fraction of the output height, y DOWN. */
  y: number[];
  w: number[];
  h: number[];
}

/**
 * The most keys one clip's [ComposeRectMotion] may carry. A spec with more is rejected rather than
 * truncated. A split opening is a key per 60th of a second of its ease - thirty-odd for a whole open
 * and close - so this only bounds a hand-built spec.
 */
export const MAX_RECT_MOTION_KEYS = 6000;

/**
 * One segment of the output timeline. Split and duplicate are expressed as two entries pointing at
 * the same `uri` with different `inMs`/`outMs`; reorder is simply the array order.
 */
export interface ComposeClip {
  /** Stable key from the edit manifest; echoed back on failures so JS can point at the clip. */
  key: string;
  /** `file://` (usually inside the job folder) or `content://`. */
  uri: string;
  /** Source-relative trim start. */
  inMs: number;
  /**
   * Source-relative trim end; clamped natively to the probed duration.
   *
   * A trim the clamp leaves empty - an in-point at or past the end of the footage, from a file that
   * turned out shorter than the manifest believed - is planned rather than refused: Android and the
   * web floor the clip at a millisecond past its in-point, and iOS holds the footage's last frame
   * for that long, silent. So the post renders with that clip all but gone, rather than failing on
   * it as `unreadable_input`.
   */
  outMs: number;
  /** 0.25..4. Pitch is preserved (D3). */
  speed: number;
  /** 0..1 (D10). */
  volume: number;
  /** Drops this clip's audio entirely, whatever `volume` says. */
  muted: boolean;
  fit: ComposeFit;
  /**
   * The part of the ORIENTED source frame to keep, as a fraction of it. Absent is the whole frame,
   * which is what every spec written before this field meant. Applied BEFORE `fit`, so `fit`
   * measures the cropped picture, not the original.
   */
  crop?: ComposeRect;
  /**
   * Where the cropped picture is drawn on the output frame, and at what angle. Absent is the whole
   * frame the right way up, and `fit` then letterboxes exactly as today. Present, `fit` applies
   * WITHIN this rectangle: the rectangle is the "frame" as far as contain and cover are concerned.
   *
   * The order every engine has to agree on is: orient the source frame, CROP it to `crop`, fit the
   * result into `rect` with `fit`, TURN that fitted rectangle about its own centre by
   * `rect.rotationDeg`, then the colour matrix, then the overlays. Absent crop and absent rect
   * together are exactly the old path, and each engine is expected to take that path unchanged
   * rather than fold the new maths into the old - checked once when the plan is built, never per
   * frame. A `rect` with no `rotationDeg` is the version-3 path in the same way, with no rotation
   * in the transform at all.
   *
   * `crop` is a plain `ComposeRect` and carries no angle. The two fields are the same shape and
   * every parser reads them with one reader, so a `rotationDeg` arriving on a `crop` is to be
   * IGNORED rather than acted on: turning the region sampled out of the source is a different
   * operation on different pixels, and the builder never emits one there.
   */
  rect?: ComposePlacement;
  /**
   * The placement MOVING over output time: a split screen opening when a second video comes in and
   * closing when it goes. Absent is a clip that stands where `rect` puts it for as long as it plays,
   * which is every spec written before this key, and every engine is expected to decide that ONCE,
   * when it builds its plan, so a still clip is placed by exactly the arithmetic it always was.
   *
   * Present, it replaces the four numbers of `rect` at every instant and nothing else: the angle is
   * still `rect.rotationDeg` (absent, upright), and `crop` and `fit` still mean what they mean, the
   * fit measured afresh against the moving rectangle on every frame. `rect` is still sent, as the
   * placement the clip comes to rest in, so an engine that ignores this key draws the arrangement
   * the motion opens into rather than nothing.
   */
  rectMotion?: ComposeRectMotion;
  /**
   * A transition INTO this clip from the one before it on the BASE track. Absent is a cut, and
   * absence is every spec written before this field. It is ignored on the first base clip and on
   * every clip of a [ComposeTrack].
   */
  transitionIn?: ComposeTransition;
  /**
   * `uri` is a PICTURE (JPEG, PNG, WebP, HEIC where the platform decodes it), not a video. Absent
   * is a video, which is every spec written before this field.
   *
   * A picture is one frame held for `outMs - inMs` of output time, oriented by its EXIF data like
   * any photo. It has no sound and no speed: an engine renders it silent at 1x whatever `muted`,
   * `volume` and `speed` say, and never clamps its trim against a probed duration, because a still
   * has none. `toComposeSpec` sends one with `inMs` of 0, speed 1 and `muted` set, so an engine that
   * reads those fields as it would for a video gets the same answer. Crop, fit, `rect` and
   * transitions apply to it exactly as they do to a video frame.
   *
   * Every engine renders one - web, Android and iOS - on the base track, on a layer and as a
   * transition's outgoing side. A file that will not decode as a picture fails the render with
   * `unreadable_input`, naming the first clip that uses it. iOS draws a transparent picture over
   * black, because the H.264 it turns each picture into has no alpha.
   */
  image?: boolean;
  /**
   * Some of the footage's subjects kept sharp and everything else softened: see [ComposeFocus]. Absent
   * is the footage as it is, which is every spec written before this key, and every engine decides
   * that ONCE, when it builds its plan, so a clip with no focus is drawn by exactly the path it always
   * was. Last on the clip, after `image`, in every parser.
   */
  focus?: ComposeFocus;
  /**
   * The footage's background taken away, so that what is under the clip shows where it was - or a
   * colour does: see [ComposeCutout]. Absent is the footage as it is, which is every spec written
   * before this key, and every engine decides that ONCE, when it builds its plan, so a clip with no
   * cutout is drawn by exactly the path it always was. Last on the clip, after `focus`, in every
   * parser.
   */
  cutout?: ComposeCutout;
}

/**
 * Which of a clip's subjects are in focus over its footage, and what happens to everything else -
 * LOWERED, as a camera is: JS resolves which subjects the customer picked, and compiles every change
 * of focus into keys, so an engine only interpolates between numbers it is handed.
 *
 * WHERE THE SUBJECTS COME FROM. [uri] is a subject track: the file `findSubjects` wrote for THIS
 * clip's source (see [SUBJECT_TRACK_MAGIC] for its layout). It holds, for frames of the source at
 * times of its own, a coarse grid over the ORIENTED source frame in which every cell names the
 * subject it falls on (1..255) or the background (0). Subject ids are the track's; a subject the
 * track does not have simply covers no cell.
 *
 * DRAWING IT, for a source frame `C` at SOURCE time `s` (ms), in the oriented source's own pixels
 * (`Ws` x `Hs`), gamma-encoded RGB:
 *
 *   1. The track's frames either side: `i` the last whose time is at or before `s` and `i + 1` the
 *      next, with `w = (s - t[i]) / (t[i + 1] - t[i])`. Before the first frame the first HOLDS, after
 *      the last the last holds, and a track of one frame (a picture's) is that frame at every `s`.
 *   2. Each listed subject's focus at `s`, read off [atMs] exactly as a camera key is read: holding
 *      before the first key and after the last, straight lines between, and two keys at one time a
 *      STEP, the later taking effect at that time. The background and every subject not listed are 0.
 *   3. Each cell's value `m = (1 - w) * f(L[i]) + w * f(L[i + 1])`, with `f` the focus of whichever
 *      subject the cell names in that frame. [invert] makes it `1 - m`.
 *   4. The mask at a pixel: `m` interpolated bilinearly between CELL CENTRES - cell (cx, cy) of a
 *      `W` x `H` grid is centred at ((cx + 0.5) / W, (cy + 0.5) / H) of the frame, the grid's edges
 *      clamped - then eased, `e = m * m * (3 - 2 * m)`. 1 is in focus; 0 is not.
 *   5. What is out of focus, `B`: the frame Gaussian-blurred with sigma `blur * min(Ws, Hs)`, edges
 *      clamped, each pixel WEIGHTED by `1 - e` - `B = G(C * (1 - e)) / G(1 - e)` - so a subject's
 *      colour never bleeds into the softened world around it. Where `G(1 - e)` is below 1/1024 (deep
 *      inside a subject, where `e` keeps the frame anyway) `B` is `C`. A `blur` of 0 is `B = C`.
 *   6. `B = mix(B, Y, mono)`, `Y` its luma `0.2126 R + 0.7152 G + 0.0722 B` on all three channels.
 *   7. `B = B * (1 - dim)`.
 *   8. The frame becomes `mix(B, C, e)`, held to 0..1.
 *
 * WHERE IN THE PIPELINE. It is the FIRST thing done to the oriented source frame, so everything after
 * it treats the focused picture as the footage: the grade, the crop, the fit, the rectangle and its
 * turn, the camera, slow motion and a transition's two sides. A frame a slowed clip makes between two
 * source frames is focused as the footage at the instant it stands for - either each source frame is
 * focused at its own source time before the frame between them is made, or the frame made is focused
 * at its own source time; the two differ by less than a subject moves in a frame. A transition's
 * outgoing side is a clip like any other and carries its own `focus`, its keys still in its source's
 * time.
 *
 * Engines may approximate the Gaussian the way they approximate a transition's - halvings and a few
 * passes - to within what an 8-bit frame shows, and may work at less than the source's size where the
 * frame is drawn smaller than that; the mask, its ease and the weighting may not be approximated.
 *
 * Each parser REFUSES, as shape errors with the path that broke: a focus that is not an object, a
 * [uri] that is not a non-empty string, a missing [atMs] or [subjects] or one that is not an array,
 * an `atMs` with no keys or more than [MAX_FOCUS_KEYS], a time that is not a finite number or goes
 * back in time, a subject that is not an object, an id that is not a whole number 1..255 or names a
 * subject twice, a `focus` that is not an array of `atMs`'s length or holds a value that is not a
 * finite number, and a [blur], [mono] or [dim] that is present and not a finite number. It CLAMPS
 * every focus to 0..1, [blur] to 0..[MAX_FOCUS_BLUR] and [mono] and [dim] to 0..1, and IGNORES keys it
 * does not know. A focus whose blur, mono and dim are all 0 changes nothing and is DROPPED, which is
 * the absent path. A subject track that cannot be read when the render needs it - missing, not a
 * subject track, a frame that does not decode - fails the render as `unreadable_input` naming the
 * clip, exactly as footage that cannot be read does.
 */
export interface ComposeFocus {
  /** The subject track `findSubjects` wrote for this clip's source: `file://` on a phone, `blob:` in a page. */
  uri: string;
  /** SOURCE milliseconds of the clip's file, non-decreasing; equal times are a step (the later key wins). */
  atMs: number[];
  /** How in focus each listed subject is at every key. A subject not listed is out of focus throughout. */
  subjects: ComposeFocusSubject[];
  /** Gaussian sigma of what is out of focus, a fraction of the oriented source frame's shorter side. */
  blur: number;
  /** 0..1, how far what is out of focus is turned grey. Absent is 0. */
  mono?: number;
  /** 0..1, how far what is out of focus is darkened. Absent is 0. */
  dim?: number;
  /** The subjects are what is softened and the rest is kept sharp. Absent is false. */
  invert?: boolean;
}

/** One subject's focus over a clip: its id in the subject track, and 0..1 at each of [ComposeFocus.atMs]. */
export interface ComposeFocusSubject {
  id: number;
  focus: number[];
}

/** The most keys one [ComposeFocus] may carry. A spec with more is rejected rather than truncated. */
export const MAX_FOCUS_KEYS = 2000;

/**
 * The most a [ComposeFocus.blur] may be, a tenth of the source's shorter side: far past anything the
 * editor offers, which only keeps a hand-built spec from asking an engine for a kernel the size of
 * the frame.
 */
export const MAX_FOCUS_BLUR = 0.1;

/**
 * A clip's background taken away: what its subject is, frame by frame, comes from a matte track, and
 * everything else becomes transparent - so the layers under the clip show there, or the canvas does
 * on the base track - or is filled with a colour.
 *
 * WHERE THE SUBJECT COMES FROM. [uri] is a matte track: the file `findMatte` wrote for THIS clip's
 * source (see [MATTE_TRACK_MAGIC] for its layout). It holds, for frames of the source at times of its
 * own, a grid of `W` x `H` cells over the ORIENTED source frame, each cell how sure the segmenter was
 * that it is the subject, 0..255. It is coarse on purpose - a video's is [MATTE_GRID] cells on its
 * longer side - and what puts the edge back on the subject's real outline is the refinement below,
 * which takes it from the frame itself.
 *
 * DRAWING IT, for a frame `C` of the clip at SOURCE time `s` (ms) - the oriented source frame, `Ws` x
 * `Hs`, gamma-encoded RGB, AFTER its focus and its grade (see below) - with the luma of a colour
 * `Y = 0.2126 R + 0.7152 G + 0.0722 B`:
 *
 *   1. The track's frames either side: exactly as [ComposeFocus] step 1 - `i`, `i + 1` and the weight
 *      `w`; the first frame holding before it, the last after it, and one frame (a picture's) at every
 *      `s`.
 *   2. Each cell's `m = ((1 - w) * M[i] + w * M[i + 1]) / 255`.
 *   3. THE GUIDE: each cell's `y`, the mean of the frame's `Y` over the cell's footprint - the
 *      `Ws / W` by `Hs / H` pixels it covers.
 *   4. THE REFINEMENT, a guided filter (He, Sun and Tang) on the grid. With `mean(x)` the mean of `x`
 *      over the `(2R + 1)` by `(2R + 1)` cells centred on a cell, R = [CUTOUT_RADIUS], a cell past the
 *      grid's edge read as the nearest edge cell: `a = (mean(y * m) - mean(y) * mean(m)) /
 *      (mean(y * y) - mean(y)^2 + E)`, E = [CUTOUT_EPSILON], and `b = mean(m) - a * mean(y)`; then
 *      `A = mean(a)` and `B = mean(b)`.
 *   5. AT A PIXEL: `A` and `B` interpolated bilinearly between cell centres, the grid's edges clamped -
 *      exactly as [ComposeFocus] step 4 - and `q = clamp(A * Y + B, 0, 1)` with the pixel's own `Y`.
 *      This is what follows a strand of hair the grid is far too coarse to hold.
 *   6. THE EDGE: `t = 0.5 - 0.25 * shift`, `h = 0.06 + 0.44 * soft`, and the subject's alpha
 *      `a0 = smoothstep(t - h, t + h, q) * a`, `a` the frame's own alpha at the pixel - 1 for footage,
 *      less where a picture has transparent parts, which are never the subject. A [shift] above 0
 *      takes the edge out past the subject and one below 0 in, which trims away a fringe of what was
 *      behind it.
 *   7. THE OUTLINE, when there is one: `D`, the grid's `m` Gaussian-blurred with sigma `S =
 *      outline.width * min(W, H) / 1.55` cells - the outline's width in cells, over the distance at
 *      which a blurred edge falls to 6% - its edges clamped, and read at the pixel as in step 5. The
 *      line's own alpha is `o = smoothstep(0.06 - d, 0.06 + d, D)` with `d = 0.04 / max(1, S)`, and
 *      the subject lies over it: `a1 = a0 + (1 - a0) * o`, and the colour is
 *      `(C * a0 + L * (1 - a0) * o) / a1` where `a1 > 0`, `L` the outline's colour. With no outline
 *      `a1 = a0` and the colour is `C`.
 *   8. THE FILL, when there is one: the colour becomes `mix(F, colour, a1)` and the alpha 1.
 *
 * A picture's own alpha is in `a0` and nowhere after it, so an outline is drawn round what shows of
 * the subject even where it runs over transparent parts, and a fill fills them.
 *
 * What comes out is the clip's frame from then on, its colour STRAIGHT and its alpha the step's, which
 * each engine carries on premultiplied or not, as its own pipeline needs: the crop, the fit, the
 * rectangle and its turn, the camera, and the blend over whatever is under the clip. On the base
 * track that is the canvas, so a base clip's transparent parts are the canvas colour, as its
 * letterbox bars are. A TRANSITION mixes two whole pictures: each side is its clip drawn over the
 * canvas first.
 *
 * WHERE IN THE PIPELINE. After the clip's focus and its grade - so the guide is the graded picture,
 * and a fill and an outline are colours the grade never touches, as a caption's are - and before
 * everything else. A frame a slowed clip makes between two source frames is cut out as the footage at
 * the instant it stands for: either each source frame is cut out at its own source time before the
 * frame between them is made, or the frame made is cut out at its own source time.
 *
 * Engines may take `y` from any average of the pixels round a cell's centre at least half a cell
 * wide, may approximate the box means and the Gaussian as they approximate a focus's blur, and may
 * work at less than the source's size where the frame is drawn smaller than that; the matte's
 * interpolation, the refinement's arithmetic and the edge may not be approximated. Where a GPU cannot
 * hold the refinement's numbers (no float targets) an engine skips steps 3 and 4 and reads `q` as `m`
 * interpolated at the pixel.
 *
 * Each parser REFUSES, as shape errors with the path that broke: a cutout that is not an object, a
 * [uri] that is not a non-empty string, a [soft] or [shift] that is present and not a finite number, a
 * [fill] that is present and not three finite numbers, an [outline] that is present and not an object,
 * or whose `color` is not three finite numbers or whose `width` is not a finite number. It CLAMPS
 * [soft] to 0..1, [shift] to -1..1, every colour channel to 0..1 and an outline's width to
 * 0..[MAX_CUTOUT_OUTLINE], DROPS an outline of width 0, and IGNORES keys it does not know. A matte
 * track that cannot be read when the render needs it - missing, not a matte track, a frame that does
 * not decode - fails the render as `unreadable_input` naming the clip, exactly as footage that cannot
 * be read does.
 */
export interface ComposeCutout {
  /** The matte track `findMatte` wrote for this clip's source: `file://` on a phone, `blob:` in a page. */
  uri: string;
  /** How soft the edge is, 0..1: step 6's `h`. Absent is 0, an edge as crisp as the refinement leaves it. */
  soft?: number;
  /** Where the edge sits, -1..1: below 0 in towards the subject, above 0 out. Absent is 0. */
  shift?: number;
  /** What shows where the background was, 0..1 RGB. Absent is nothing: the clip is transparent there. */
  fill?: [number, number, number];
  /** A line round the subject, the look of a sticker cut out of a photo. Absent is none. */
  outline?: ComposeCutoutOutline;
}

/** A cutout's outline: its colour, and how wide it is. */
export interface ComposeCutoutOutline {
  /** 0..1 RGB. */
  color: [number, number, number];
  /** How far past the subject the line reaches, a fraction of the oriented source's shorter side. */
  width: number;
}

/** The refinement's window: `2 * R + 1` cells across ([ComposeCutout] step 4). */
export const CUTOUT_RADIUS = 2;

/**
 * The refinement's regularisation ([ComposeCutout] step 4), in luma squared. Smaller follows the
 * frame's edges more closely and lets more of its texture into the matte; this is a contrast of about
 * 6% of the luma range, below which an edge in the frame is taken for texture rather than outline.
 */
export const CUTOUT_EPSILON = 0.004;

/** The widest outline, a fraction of the source's shorter side: 43 pixels of 1080p footage. */
export const MAX_CUTOUT_OUTLINE = 0.04;

/**
 * How one base clip gives way to the next.
 *
 * TIMING. The transition overlaps the two clips. The spec is lowered before it gets here, so an
 * engine does no arithmetic for it: the outgoing clip's `outMs` ALREADY stops where this clip
 * starts, and the part it gave up is [from] - a clip in its own right, the outgoing clip's last
 * moments, with every field the outgoing clip has. The base track therefore stays the flat,
 * non-overlapping sequence it has always been, and [from] is drawn UNDER this clip for its own
 * length, `(from.outMs - from.inMs) / from.speed`, starting where this clip starts. An engine that
 * ignores the field renders a cut and a video of exactly the right length.
 *
 * A clip's own `transitionIn` and the next clip's never overlap on the output timeline: each is
 * held to half of either clip, so one extra sequence holds every [from] of a post.
 *
 * DRAWING, at output time `t` of the window: progress `p = clamp((t - start) / length, 0, 1)`, and
 * every curve read at `p` by straight-line interpolation between the two samples either side
 * (`x = p * (n - 1)`, `i = min(floor(x), n - 2)`, `v = c[i] + (c[i + 1] - c[i]) * (x - i)`). Each
 * side is its clip's WHOLE output frame - the picture cropped, fitted, placed, turned and graded
 * exactly as it would be with no transition, over black - and for output pixel `q` (y down):
 *
 *   1. the side samples its frame at `s = C + R(-rotation) * (q - C - (x * W, y * H)) / scale`, with
 *      `C` the frame centre and the turn clockwise in output pixels. Where `s` is outside the frame
 *      the side is transparent;
 *   2. `pixelate > 0` snaps `s` to the centre of its cell, `pixelate * min(W, H)` wide, the cells
 *      laid out from `C`;
 *   3. the colour at `s`, blurred by a Gaussian of sigma `blur * min(W, H)` with the frame's edges
 *      clamped. `split` reads red at `s + (split * W, 0)` and blue at `s - (split * W, 0)`;
 *   4. `rgb = min(rgb * gain, 1)`, then `rgb = mix(rgb, tint colour, tint)`;
 *   5. the outgoing side is drawn over black, and the incoming side over that at an alpha of
 *      `alpha * mask(q, reveal)` - the mask being 1 when there is none.
 *
 * Extra tracks and overlays are then drawn over the result exactly as they are over any frame.
 */
export interface ComposeTransition {
  /**
   * The catalogue id, `dissolve` or `slide-left`. For a failure message and a log line: an engine
   * draws [curves] and [mask] and must never branch on this.
   */
  kind: string;
  /** The outgoing clip's last moments, drawn under this clip while the transition runs. */
  from: ComposeClip;
  /** The shape the incoming side is revealed through. Absent reveals it everywhere at once. */
  mask?: ComposeTransitionMask;
  /** What [ComposeTransitionSideCurves.tint] moves the outgoing side towards, 0..1 RGB. Absent is black. */
  fromTint?: [number, number, number];
  /** The same for the incoming side. */
  toTint?: [number, number, number];
  curves: ComposeTransitionCurves;
}

/**
 * The shape a mask reveals the incoming side through. Each shape measures a pixel `u`, 0..1 across
 * the frame, in output PIXELS; with `fw = clamp(feather, 0.0005, 0.5)` and
 * `r = reveal * (1 + 2 * fw) - fw`, the mask is `1 - smoothstep(r - fw, r + fw, u)`, and `1 - that`
 * when `invert` is set. `d = (cos angleDeg, sin angleDeg)` (y down), `v = q - C`, and
 * `L = |W cos| + |H sin|`:
 *
 *  - `linear`: `dot(v, d) / L + 0.5` - the edge travels along `d`;
 *  - `circle`: `|v| / |(W / 2, H / 2)|`;
 *  - `diamond`: `(|v.x| + |v.y|) / (W / 2 + H / 2)`;
 *  - `clock`: the clockwise turn from twelve o'clock, `atan2(v.x, -v.y) / 2pi`, wrapped into 0..1;
 *  - `blinds`: `fract((dot(v, d) / L + 0.5) * count)`;
 *  - `split`: `|dot(v, d)| / (L / 2)` - two edges opening from the centre line.
 */
export interface ComposeTransitionMask {
  shape: 'linear' | 'circle' | 'diamond' | 'clock' | 'blinds' | 'split';
  /** Default 0. */
  angleDeg?: number;
  /** `blinds` only. Default 1. */
  count?: number;
  /** Softness of the edge in `u` units. Default 0.01. */
  feather?: number;
  /** Default false. */
  invert?: boolean;
}

/**
 * Every channel a transition moves, each sampled at evenly spaced moments of its window, the first
 * at the start and the last at the end. Every curve present has the same length, 2 to 121 samples.
 * A channel that is absent holds its neutral value for the whole window.
 */
export interface ComposeTransitionCurves {
  /** How much of the incoming side is drawn, 0..1. Neutral 1. */
  alpha?: number[];
  /** How far the mask is open, 0..1. Neutral 1. */
  reveal?: number[];
  from?: ComposeTransitionSideCurves;
  to?: ComposeTransitionSideCurves;
}

/** One side's channels. See [ComposeTransition] for the order they are applied in. */
export interface ComposeTransitionSideCurves {
  /** Offset, a fraction of the output width, positive right. Neutral 0. */
  x?: number[];
  /** Offset, a fraction of the output height, positive down. Neutral 0. */
  y?: number[];
  /** Size about the frame centre. Neutral 1. */
  scale?: number[];
  /** Clockwise degrees about the frame centre. Neutral 0. */
  rotation?: number[];
  /** Gaussian sigma, a fraction of the shorter side. Neutral 0. */
  blur?: number[];
  /** Mosaic cell, a fraction of the shorter side. Neutral 0. */
  pixelate?: number[];
  /** Red right and blue left by this fraction of the width. Neutral 0. */
  split?: number[];
  /** Colour multiplier. Neutral 1. */
  gain?: number[];
  /** 0..1 towards the side's tint colour. Neutral 0. */
  tint?: number[];
}

/**
 * One extra layer of video. Its own clips are a flat SEQUENCE, exactly like [ComposeSpec.clips]:
 * they play one after another and never overlap EACH OTHER. Overlap happens BETWEEN tracks, and
 * that is the whole reason tracks exist rather than a start time on the clip - one track maps 1:1
 * onto an `EditedMediaItemSequence` on Android and onto one `AVMutableCompositionTrack` on iOS, and
 * both of those hold items that do not overlap. Packing overlapping clips into sequences would
 * otherwise have to happen inside each engine, where two manifests that look the same to a customer
 * could pack differently and quietly disagree about which clip fixes the output's length.
 *
 * A layer's clips are placed by their own [ComposeClip.rect], which is how split screen, picture in
 * picture and any free arrangement of several videos are all expressed: no new geometry, a layout
 * preset or a drag simply writes rectangles.
 */
export interface ComposeTrack {
  /** Stable id from the manifest; echoed on a failure alongside `clipKey`. */
  id: string;
  /** A flat SEQUENCE like [ComposeSpec.clips]: these never overlap EACH OTHER. */
  clips: ComposeClip[];
  /** Where this track's first clip lands on the OUTPUT timeline. Default 0. */
  startMs?: number;
  /**
   * Higher draws later, on top. The base track is 0. Ties break on array order.
   *
   * Required, and `toComposeSpec` always writes it. A hand-built spec that leaves it out is not
   * refused, and the engines do not fill it in alike: Android and iOS take the track's index in
   * `tracks` plus one, the web takes 0. Where no track has one the two come out the same, every
   * layer in array order above the base; a spec that gives some tracks a `z` and not others can
   * stack differently in a browser.
   */
  z: number;
  /** 0..1 over the whole track. Default 1. */
  opacity?: number;
}

/**
 * The zooms of a post, LOWERED to a camera track so no engine does any easing of its own - the
 * transitions precedent: JS compiles every ramp, ease and pan between neighbouring zooms into keys,
 * and an engine only interpolates between them.
 *
 * WHAT IT MOVES. Every video layer - the base track, every [ComposeTrack], and each side of a
 * transition - and nothing else. Overlays are drawn over the result exactly as they are over any
 * frame, unmoved by the camera: a caption, a sticker and a full-frame effect stay where the customer
 * put them, and move only by their own [ComposeOverlay.motion], which the camera never touches.
 *
 * READING IT, at output time `t` (ms): the keys are in [atMs] order, non-decreasing. Before the first
 * key and after the last the end key HOLDS. Between key `i` and `i + 1` every field is read by
 * straight-line interpolation, `f = f[i] + (f[i + 1] - f[i]) * (t - atMs[i]) / (atMs[i + 1] - atMs[i])`;
 * two keys at the same time are a STEP, the later one taking effect at that time. The four arrays
 * have the same length, 1 to [MAX_CAMERA_KEYS].
 *
 * DRAWING IT. `scale` >= 1 is the magnification and (`cx`, `cy`) is the point of the unzoomed frame,
 * in the 0..1 top-left fractions of the output every other field uses, that is brought to the
 * frame's centre. A point `p` of a video layer as it would be drawn with no camera is drawn at
 *
 *   p' = (0.5, 0.5) + (p - (cx, cy)) * scale
 *
 * per axis in FRACTIONS - which is a uniform scale in output pixels, because the visible area has
 * the output's own aspect. Being a uniform scale about a point, it commutes with a layer's turn: an
 * engine may apply it after a layer's placement, crop, fit and rotation as one more similarity, and
 * must sample the SOURCE through it rather than magnify an output-size picture, so a zoom into a
 * sharp recording stays sharp. For a TRANSITION the camera acts inside each side: each side is its
 * clip's whole frame as seen through the camera, and the transition's own offsets, scale, blur and
 * mask then act in output pixels as they always have.
 *
 * Each parser CLAMPS every key - `scale` to 1..[MAX_CAMERA_SCALE] and each centre to
 * `0.5 / scale .. 1 - 0.5 / scale` - so the visible area is inside the frame. That set is convex, so
 * interpolating between clamped keys never shows anything outside the frame, and no engine needs a
 * second clip for it. A camera whose every key has `scale` at 1 is dropped by the parser, which is
 * the absent path.
 */
export interface ComposeCamera {
  /** Output-timeline milliseconds, non-decreasing. */
  atMs: number[];
  /** Magnification, 1 (the whole frame) .. [MAX_CAMERA_SCALE]. */
  scale: number[];
  /** The point brought to the centre, 0..1 of the output width, left to right. */
  cx: number[];
  /** The same, 0..1 of the output height, top to bottom. */
  cy: number[];
}

/** The most a camera may magnify. The editor offers less; a parser clamps to this. */
export const MAX_CAMERA_SCALE = 8;

/** The most keys a [ComposeCamera] may carry. A spec with more is rejected rather than truncated. */
export const MAX_CAMERA_KEYS = 20000;

export interface ComposeOutput {
  /** Rounded down to an even number natively - H.264 encoders refuse odd dimensions. */
  width: number;
  height: number;
  /**
   * The output frame rate, which the engines do not all read the same way.
   *
   * Android treats it as a MAXIMUM: Media3 decimates a higher-rate source to it and leaves a
   * lower-rate one alone, because nothing in Media3 can raise a rate. The web and iOS render a fixed
   * cadence of one frame every `1 / fps` seconds, drawing for every clip that is not slowed (see
   * below) whatever frame its source has at that moment, so a lower-rate source has its frames
   * repeated: 24p footage in a 60 fps post is a 60 fps file on those two and a 24 fps one on Android.
   * The picture is the same judder a 24p video has on a 60 Hz screen, and H.264 codes a repeated frame
   * for almost nothing.
   *
   * SLOW MOTION IS THE EXCEPTION, on all three engines. A video clip whose `speed` is below 1 would
   * otherwise run at its source rate times its speed - 30 fps footage at 0.3x is nine pictures a
   * second - so every engine SYNTHESISES the frames in between at this rate: each output frame of a
   * slowed clip is made from its two neighbouring source frames, at where the frame falls between
   * them on their real timestamps (`slow-motion.ts`, Android's `SlowMotionCadence`, iOS's
   * `SlowMotion.swift` with the clip's own frames read by `SlowMotionFrames.swift`). The web and iOS do
   * it at this same fixed cadence, so no frame's time moves. An EXPORT follows the motion between the
   * two - optical flow, one algorithm with the same passes and constants in all three engines
   * (`optical-flow.ts`, `OpticalFlow.kt`, and `OpticalFlow.swift` run in Metal by `FlowEstimator.swift`),
   * each pixel taken from each frame part of the way along its path - and falls back to cross-fading
   * the two wherever the flow cannot be trusted (a cut, a flash, motion faster than it can follow, a GPU
   * without half-float targets). The live PREVIEW cross-fades (`frame-interpolation.ts` says why).
   * Only frames inside the clip's own trim are used, its first frame is held from the clip's start and
   * its last to its end, and nothing is mixed across a cut. A clip at 1x or faster, and a picture, is
   * drawn exactly as described above. Nothing on the wire asks for it: `speed` below 1 is the whole of
   * the signal, so a spec from any version of the editor gets it.
   */
  fps: number;
  /**
   * The average rate the video is encoded at, in bits per second. Computed by the flow, never by
   * the editor (D2).
   *
   * Every engine encodes at it, as a variable rate - the encoder spends less on a still shot and
   * more on a busy one - with a key frame at most every second on Android and iOS and every two
   * seconds on the web. The one exception is a retry: an encoder that refuses the request is given
   * one more attempt with settings it picks itself (Android's relaxed encoder, iOS's
   * `AVAssetExportSession` preset), and that file is the encoder's idea of the size, not this one.
   */
  videoBitrate: number;
  /**
   * The AAC rate, in bits per second. An encoder takes a fixed set of rates, so each native engine
   * moves this onto the nearest one it accepts - on iOS that is 64 to 320 kbps for stereo, at
   * 48 kHz - rather than failing the render over it.
   */
  audioBitrate: number;
  /**
   * The most bytes the finished file may have, rounded down to whole bytes. Absent, or anything that
   * does not round down to at least one byte - zero, a negative, a fraction under one, not a finite
   * number - is no ceiling at all, which is what every spec written before this key meant, rather
   * than a ceiling of 0 that would fail every render.
   *
   * It is the HOST's upload limit and not a property of the video, which is why the package sets
   * none of its own: one app posts to a server that refuses a file over 100 MB, and another builds
   * 4K for a different purpose entirely. The editor hands a host's `EditorOutputOptions.maxBytes` to
   * its render as `RenderRequest.maxBytes`, and `toComposeSpec` writes it here when the host passes it
   * on; a host that does not pass it on renders with no ceiling, whatever its quality sheet warned.
   *
   * Every engine holds the file to it the same way. While encoding it watches the output grow and
   * stops the moment it passes the ceiling, deleting what it wrote, rather than spend the rest of the
   * encode on a file the host cannot send. What each one watches is what it can read truthfully:
   * iOS measures the files its `AVAssetWriter` is writing a few times a second (`WriterEngine`);
   * Android adds up the encoded samples its muxer is handed and checks the sum on each progress poll,
   * because Media3's muxer leaves room ahead of the samples that makes the file being written read
   * larger than it will finish (`CountingMuxer`, `SizeCeiling`); and the web counts the packets its
   * encoders hand its muxer, or the recorder's chunks, after every frame, since neither has a file
   * until the end. The finished file is measured once more before `completed`, because a
   * container's index is written last and none of those counts saw it, and because a recorder that
   * hands over its media only when it stops, as Chromium's MP4 one does, is held by that check
   * alone. Either way the render fails `too_large`.
   *
   * Nothing is refused by estimate before the encode starts. The rate above is an average the
   * encoder may spend less than, and a still or dark post often comes in well under a budget the
   * arithmetic says it would break, so the only honest test is the file itself. That includes the
   * one retry an encoder that refused the request is given (see `videoBitrate`): its file is the
   * encoder's idea of the size, and iOS's export session is told the ceiling as its
   * `fileLengthLimit` besides.
   */
  maxBytes?: number;
}

/**
 * A CSS Filter Effects operation, in gamma-encoded sRGB, applied in array order to the whole video.
 * Every engine folds the list into ONE 4x5 colour matrix, which is why the maths has to be the CSS
 * maths and not each platform's idea of "saturation" (D5).
 */
export type FilterOp =
  | { op: 'brightness'; amount: number }
  | { op: 'contrast'; amount: number }
  | { op: 'saturate'; amount: number }
  | { op: 'sepia'; amount: number }
  | { op: 'grayscale'; amount: number }
  | { op: 'hueRotate'; degrees: number }
  | { op: 'tint'; rgb: [number, number, number]; alpha: number };

/**
 * A pre-rasterised bitmap placed on the output frame for a time window. Text, emoji and stickers
 * are all rasterised by the caller at output pixel scale (D4), so the native engines never need
 * fonts, text layout or SVG - they place bitmaps and nothing else.
 */
export interface ComposeOverlay {
  id: string;
  /** `data:image/png;base64,...` at output scale. */
  png: string;
  /** Centre position, 0..1, TOP-LEFT origin with y pointing down (the web's coordinate system). */
  cx: number;
  cy: number;
  /** Size in OUTPUT pixels; the caller has already baked its own scale into the PNG. */
  wPx: number;
  hPx: number;
  /** CLOCKWISE degrees, matching CSS `rotate()`. Engines flip the sign where their frame is y-up. */
  rotationDeg: number;
  /** Visible while `startMs <= t < endMs`, on the OUTPUT timeline. */
  startMs: number;
  endMs: number;
  /**
   * 0..1, applied to the bitmap's ALPHA and never to its colour, once: a white layer at 0.5 over
   * black is mid grey on every engine, which is what the web renderer's `globalAlpha` draws.
   */
  opacity: number;
  /**
   * How the layer MOVES while it is on screen: a pop in, a slide out, a pulse. Absent is a bitmap
   * that cuts on at `startMs`, stands exactly where the fields above put it, and cuts off at `endMs`,
   * which is every spec written before this key - and every engine is expected to decide that ONCE,
   * when it builds its plan, so a still layer is placed by exactly the arithmetic it always was.
   */
  motion?: ComposeOverlayMotion;
  /**
   * The layer pinned onto a flat surface in the footage - a phone's screen, a sign, a wall - and drawn in
   * perspective: per key, where the bitmap's four corners go on the output frame. Absent is a layer placed by
   * the fields above and [motion] alone, which is every spec written before this key. An engine that does not
   * report the `overlayQuad` feature ([CapabilitiesResult.features]) ignores it and draws the layer by
   * [motion], which JS fills with the quad's best fit - its middle, size and turn - so an older build shows
   * the layer flat where the surface is: never nothing, and never a refused render.
   */
  quad?: ComposeOverlayQuad;
  /**
   * The layer is drawn BEHIND the people in the picture, under the post's [ComposeSpec.matte], which puts
   * the people back over it. Absent, or a spec with no matte, is a layer drawn over the picture as always.
   * An engine without the `peopleMatte` feature ignores it and draws the layer on top.
   */
  behind?: boolean;
}

/**
 * Where a layer's bitmap is drawn on a flat surface ([ComposeOverlay.quad]): keys interpolated in straight
 * lines, corner by corner, the end keys held - but unlike [ComposeOverlayMotion] with no steps: [atMs] is
 * STRICTLY increasing, which every parser checks. An instant whose quad is not convex, or has three corners on
 * one line, draws nothing; the layer's alpha is [ComposeOverlay.opacity] times its motion's opacity, and the
 * motion's place, size and turn are not used where the quad is. Corners are fractions of
 * the OUTPUT frame, top-left origin, in the bitmap's own order: its top-left, top-right, bottom-right and
 * bottom-left. Each instant's quad is drawn through the homography that takes the bitmap's rectangle onto
 * it, so the bitmap is foreshortened as the surface is, and its alpha and [ComposeOverlay.opacity] apply as
 * they do to any layer.
 */
export interface ComposeOverlayQuad {
  atMs: number[];
  /** Eight numbers per key: x0, y0, x1, y1, x2, y2, x3, y3. */
  corners: number[];
}

/** The most keys one [ComposeOverlayQuad] carries; a render refuses more. */
export const MAX_OVERLAY_QUAD_KEYS = 6000;

/**
 * The people mask of [ComposeSpec.matte], shaped exactly as a [ComposeFocus] is so every engine reads it with
 * the code it reads a focus with, by the same rules - 1 to 2000 keys among them: which ids of its subject track
 * are people put back in front, each with its level (0..1) keyed in time.
 */
export interface ComposeMatte {
  /** The output-frame subject track (`VKST`): `file://` on a phone, `blob:` in a page, as [ComposeFocus.uri]. */
  uri: string;
  /** OUTPUT ms of the level keys. */
  atMs: number[];
  /** Each id the mask uses, with its level at each key: 1 puts the picture fully back over the layers behind. */
  subjects: { id: number; focus: number[] }[];
}

/** What a build can draw beyond what every build draws ([CapabilitiesResult.features]). */
export const RENDER_FEATURES = ['overlayQuad', 'peopleMatte'] as const;

/** One of [RENDER_FEATURES]. */
export type RenderFeature = (typeof RENDER_FEATURES)[number];

/**
 * A layer's animation, LOWERED to keys exactly as [ComposeCamera] is: JS compiles every preset, ease,
 * spring and loop into straight lines (`compileOverlayMotion` in `src/editor/motion.ts`), and an
 * engine only interpolates between the keys it is handed. Three hand-written copies of a spring would
 * drift apart one release at a time, and the customer would see a different pop in the preview from
 * the one in their export.
 *
 * READING IT, at output time `t` (ms): exactly the camera's reading. The keys are in [atMs] order,
 * non-decreasing. Before the first key and after the last the end key HOLDS. Between key `i` and
 * `i + 1` every channel present is read by straight-line interpolation,
 * `v = v[i] + (v[i + 1] - v[i]) * (t - atMs[i]) / (atMs[i + 1] - atMs[i])`; two keys at the same time
 * are a STEP, the later one taking effect at that time. Every channel present has the length of
 * [atMs], 1 to [MAX_OVERLAY_MOTION_KEYS]; a channel that is absent holds its neutral value. The keys
 * say nothing about visibility: the layer is still drawn exactly while `startMs <= t < endMs`.
 *
 * DRAWING IT. With the channels read at `t`, the layer is drawn as the static layer would be with
 *
 *   centre      = (cx + x, cy + y)             in the 0..1 top-left fractions, y DOWN
 *   size        = (wPx * scale, hPx * scale)   output pixels, about that centre
 *   rotationDeg = rotationDeg + rotation       CLOCKWISE, about that centre, in OUTPUT PIXELS
 *   opacity     = opacity * opacity            applied to the ALPHA, as the static one is
 *
 * which is the static layer's own transform with three numbers added and two multiplied: scale, then
 * turn, then place, so a stretched bitmap is never sheared and `x` and `y` move the layer across the
 * screen whatever it is turned to. Engines whose frame is y-UP flip `y` and the rotation as they
 * already flip `cy` and `rotationDeg`. A frame where the drawn size is 0 or the drawn opacity is 0 has
 * nothing to draw, and an engine may skip the layer there.
 *
 * The PNG may carry more pixels than `wPx x hPx` - a layer that slams in from 1.8x is rasterised at
 * up to 1.5x so its landing is crisp - and every engine already scales the bitmap it decodes to
 * `wPx x hPx` before anything here applies, which is what keeps the numbers above in output pixels.
 *
 * Each parser CLAMPS every value - `x` and `y` to -4..4, `scale` to 0..20, `rotation` to -3600..3600,
 * `opacity` to 0..1 - and reads one that is not a finite number as the channel's neutral value, the
 * camera's rule for a key it cannot read. REFUSED, as shape errors, with the path that broke: a
 * motion that is not an object, `atMs` or a channel that is not an array, a channel whose length is
 * not `atMs`'s, a key nobody defined (a channel an engine silently skipped would be a different
 * animation from the preview's), more than [MAX_OVERLAY_MOTION_KEYS] keys, and a time that is not a
 * finite number or goes back in time. No `atMs`, an empty one, and a motion in which every channel
 * holds its neutral value at every key are ABSENT - the old path - which is also what the builder
 * sends for a layer with no animation. `normaliseOverlayMotion` states these rules once for the web
 * engine and the tests; the Kotlin and Swift parsers check in the same order: `atMs`, then each
 * channel in the order declared below, then the unknown keys, then the count, then the times.
 */
export interface ComposeOverlayMotion {
  /** Output-timeline milliseconds, non-decreasing; equal times are a step (the later key wins). */
  atMs: number[];
  /** Offset of the layer's centre, a fraction of the output WIDTH, positive right. Neutral 0. */
  x?: number[];
  /** The same, a fraction of the output HEIGHT, positive DOWN. Neutral 0. */
  y?: number[];
  /** Size about the layer's centre, multiplying `wPx` and `hPx`. Neutral 1. */
  scale?: number[];
  /** Clockwise degrees ADDED to `rotationDeg`, about the layer's centre. Neutral 0. */
  rotation?: number[];
  /** 0..1, MULTIPLIED into `opacity`. Neutral 1. */
  opacity?: number[];
}

/**
 * The most keys one layer's [ComposeOverlayMotion] may carry. A spec with more is rejected rather
 * than truncated. The compiler writes a key per 60th of a second and coarsens the sampling long
 * before it gets here - a hundred seconds of a looping layer - so every layer of a post fits.
 */
export const MAX_OVERLAY_MOTION_KEYS = 6000;

export interface ComposeMusic {
  uri: string;
  /** Where the track starts on the OUTPUT timeline. */
  startMs: number;
  /** Signed elapsed time into the trimmed section at the first output frame; the engine wraps it at its measured source length. */
  phaseMs?: number;
  /**
   * Trim inside the track itself. An `outMs` past the end of the file is the end of the file, which
   * every engine reads for itself - the file's audio track on iOS, its probe on Android, the samples
   * it decodes on the web, held to the length an MP4's edit list presents - and is how a sound that
   * is not trimmed at its end is sent: the editor sends a number longer than any file rather than
   * the page's own measure of it, which can be short (WebKit reads a 12 s AAC `.m4a` as 11975 ms,
   * and a loop cut there clicks at every seam). A sound Android's probe cannot read is played once
   * there, to the end of its file, since nothing says where its loop would turn.
   *
   * A trim that lies wholly past the end of the file - a replaced sound, a stale duration - is not a
   * failure: every engine renders the post without its music. A file that will not open at all is
   * another matter: it fails the render on Android and iOS, and the web leaves the music out.
   */
  inMs: number;
  outMs: number;
  /**
   * Where the music stops on the OUTPUT timeline, when that is before the end of the video. Absent
   * (or 0): it plays to the end of the video, or once through the trimmed section when it does not
   * loop, whichever comes first. The last repetition is cut there and the fade-out ends there.
   */
  endMs?: number;
  /** 0..1. */
  volume: number;
  /** Repeat the trimmed section until the video ends, or until `endMs`. */
  loop: boolean;
  /**
   * Up from silence where the music starts, `startMs`, linear in amplitude at a slope of
   * `1 / fadeInMs`.
   *
   * Both fades belong to the window the music is HEARD in, `startMs` to where it stops - `endMs`, the
   * end of the video, or the end of a section that plays once, whichever the engine stops it at -
   * and not to any repetition of a loop. The level at an output time `t` is
   *
   *   volume * (fadeInMs > 0 ? clamp((t - startMs) / fadeInMs, 0, 1) : 1)
   *          * (fadeOutMs > 0 ? clamp((stop - t) / fadeOutMs, 0, 1) : 1)
   *
   * on every engine and in the editor's preview (`musicFadeAt`). So a loop's seams play no part: a
   * fade in longer than the section runs on across them, a fade out starts in whichever repetition it
   * has to and reaches silence exactly at the stop however short the last repetition is, and where
   * the two fades overlap the level is their PRODUCT. A fade longer than the music keeps its slope
   * rather than steepening: the music then never reaches its level, or comes in below it.
   */
  fadeInMs: number;
  /** Down to silence where the music stops, linear in amplitude at a slope of `1 / fadeOutMs`: see [fadeInMs]. */
  fadeOutMs: number;
  /**
   * 0.25..4, pitch preserved, as a clip's [ComposeClip.speed] is. Absent is 1, which is every spec
   * written before this key, and the builder never sends 1 - an engine takes the path it always took
   * for a sound with none.
   *
   * It is the TRIMMED SECTION that is sped up: `inMs`, `outMs` and `phaseMs` are still places in the
   * file, so one pass of the section lasts `(outMs - inMs) / speed` of the output, and the first pass
   * `(outMs - inMs - phase) / speed`, the phase wrapped into the section as it always is. `startMs`,
   * `endMs` and both fades are on the OUTPUT timeline and mean exactly what they say above: the passes
   * are laid end to end from `startMs` at their sped-up lengths, the last cut where the music stops,
   * and the fades follow the window it is heard in. Every engine holds a speed outside the range to it.
   */
  speed?: number;
  /**
   * The [speed] played as a record or a tape plays one: the pitch goes with it, so a sound at 0.8 is
   * lower as well as slower, where without this every engine keeps the pitch at any speed (D3). It is
   * what a slowed and reverberant edit of a song is made of (`slowReverb` in
   * `src/editor/sound-effects.ts`). Absent is false, which is every spec written before this key, and
   * the builder never sends it for a sound at 1x, where it changes nothing.
   *
   * Only the samples differ: a pass lasts what [speed] says it lasts either way, so nothing about
   * where a sound is heard moves. Android resamples in Sonic, its speed and its pitch set alike; iOS
   * scales the pass under `AVAudioTimePitchAlgorithm.varispeed` in place of `.spectral`; the web reads
   * the file at the speed through a cubic interpolator. An [effect] runs on what that leaves, as it
   * runs on a stretch.
   */
  varispeed?: boolean;
  /**
   * What the sound is put through on its way into the mix: a megaphone, say. Absent is the sound as
   * it is, which is every spec written before this key, and the builder never sends an effect that
   * does nothing - an engine takes the path it always took for a sound with none.
   *
   * It is applied to the sound as it PLAYS, after a [speed] has stretched it and BEFORE its `volume`
   * and its fades, so a fade takes the treated sound down and a quieter sound is not a less distorted
   * one. See [ComposeSoundEffect] for the arithmetic.
   */
  effect?: ComposeSoundEffect;
}

/**
 * A sound's effect, LOWERED to a few plain steps exactly as a layer's animation is
 * ([ComposeOverlayMotion]): the editor names an effect (`SOUND_EFFECTS` in
 * `src/editor/sound-effects.ts`) and this is what it is made of. An engine runs the steps and knows
 * nothing about megaphones, so a new effect built from them needs no new engine, and three
 * hand-written copies of an effect cannot drift apart one release at a time.
 *
 * RUNNING IT. Every engine works in 64-bit floating point on samples at the rate the sound is
 * processed at, `fs`, as numbers in -1..1 (16-bit PCM read as `v / 32768`). With [mono] the channels
 * of each frame are first replaced by their MEAN, the steps run once on it, and the result goes back
 * to every channel; without it each channel runs the steps with a state of its own, and is the channel
 * numbered `k` from 0 in the frame's order - the folded one is 0. Every state starts at 0 where a pass
 * of the sound starts - an engine may carry it across the seams of a loop instead, as iOS's tap does,
 * which differs only in the few milliseconds a filter takes to settle and in a reverb's tail, which
 * carries over a seam there and starts again from silence elsewhere. The steps run in array order on
 * every sample:
 *
 *   highpass, lowpass, peak - the biquads of the Audio EQ Cookbook (Bristow-Johnson), with
 *     `f = min(hz, 0.45 * fs)`, `w0 = 2 * PI * f / fs`, `alpha = sin(w0) / (2 * q)`:
 *       lowpass   b = [(1 - cos w0) / 2, 1 - cos w0, (1 - cos w0) / 2]   a = [1 + alpha, -2 cos w0, 1 - alpha]
 *       highpass  b = [(1 + cos w0) / 2, -(1 + cos w0), (1 + cos w0) / 2] a = [1 + alpha, -2 cos w0, 1 - alpha]
 *       peak      A = 10^(db / 40)
 *                 b = [1 + alpha * A, -2 cos w0, 1 - alpha * A]           a = [1 + alpha / A, -2 cos w0, 1 - alpha / A]
 *     each divided by `a0` and run in transposed direct form II:
 *       y = b0 * x + z1;  z1 = b1 * x - a1 * y + z2;  z2 = b2 * x - a2 * y
 *   drive - soft clipping, `g = 10^(db / 20)`. Without `followMs`, `y = tanh(g * x)`. With it, the
 *     clipping is measured against the sound's own recent peak, so a quiet recording is driven as
 *     hard as a loud one and comes out as quiet as it went in:
 *       level = |x| > level ? |x| : level * exp(-1000 / (followMs * fs))
 *       e = max(level, 10^(-50 / 20));  y = e * tanh(g * x / e)
 *   gain - `y = 10^(db / 20) * x`.
 *   reverb - a Schroeder-Moorer reverberator on Jezar's Freeverb tunings: eight feedback combs side by
 *     side, then four allpasses one after another. With `n(t) = max(1, floor((t + 23 * k) * fs / 44100 + 0.5))`
 *     - the 23 samples a channel are what make a stereo tail wide - comb `i` delays by `D = n(COMB[i])`
 *     and allpass `j` by `A = n(ALLPASS[j])`:
 *       COMB = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617]    ALLPASS = [556, 441, 341, 225]
 *     Each comb falls 60 dB in `decayMs`, `g = 10^(-3 * D / (fs * decayMs / 1000))`, and takes
 *     `c = sqrt((1 - g * g) / 8)` of the sound, so the tail is about as loud as the sound itself at
 *     any length, below where it is damped; every comb damps alike,
 *     `d = exp(-2 * PI * min(dampHz, 0.45 * fs) / fs)`. Every
 *     buffer and every `f` starts at 0, each `p` at the start of its buffer, and on every sample:
 *       r = 0
 *       each comb, in order:     o = buf[p];  f = (1 - d) * o + d * f;  buf[p] = c * x + g * f;  r = r + o
 *       each allpass, in order:  b = buf[p];  v = r + 0.5 * b;  buf[p] = v;  r = b - 0.5 * v
 *       y = dry * x + wet * r
 *     and each `p` then moves on one, back to the start of its buffer from its end. The allpasses are
 *     true ones, where Freeverb's own lift the tail by some 15 dB on average.
 *   pitch - a phase vocoder that moves the pitch by `P = 2^(semitones / 12)` and, apart from it, the
 *     resonances - what makes a voice a man's or a woman's - by `F = 2^(formant / 12)`. It works a
 *     frame at a time and is `W - 1` samples LATE, some 40 ms: nothing else accounts for that, so a
 *     window of it ([ComposeAudioEffect]) comes in that much after the mix it takes over goes out.
 *     With `H = max(1, floor(fs / 100 + 0.5))` (10 ms), `W = 4 * H`, `N` the least power of two from
 *     `W`, `M = N / 2`, `T = 2 * PI * H / N`, `w(n) = 0.5 - 0.5 * cos(2 * PI * n / W)` and
 *     `R = max(1, floor(100 * N / fs + 0.5))`, sample `t` of the step (from 0) goes into the last `W`
 *     it keeps (0 before the first), and when `t + 1` is a multiple of `H` a frame is made of those:
 *       - Sample `n` of the `W`, oldest first, times `w(n)`, goes to place `n - W / 2` of a transform of
 *         `N`, or `N - W / 2 + n` below `W / 2`, every other place 0, and `X` is its DFT,
 *         `X(k) = sum x(m) e^(-2 PI i k m / N)`, with power `p(k) = Re X(k)^2 + Im X(k)^2`, k = 0..M.
 *       - Its PEAKS are each `k` in `1..M-1` with `p(k) > p(k - 1)`, `p(k) > p(k - 2)`,
 *         `p(k) >= p(k + 1)` and `p(k) >= p(k + 2)`, leaving out a neighbour below 0 or past `M`. A
 *         peak owns the bins from one past the last one's end (1 for the first) to the first quietest
 *         bin strictly between it and the next (`M - 1` for the last).
 *       - The ENVELOPE runs through the peaks no bin within `R` of is louder than and that are at least
 *         `1e-6` of the loudest peak's power (60 dB), in `ln p`: `L(b)`, at a bin `b` that need not be
 *         whole, is the first such peak's `ln p` at or below it, the last's at or above it,
 *         `l0 + t * (l1 - l0)` with `t = (b - k0) / (k1 - k0)` between the two either side of it, and
 *         0 for every `b` when there is no such peak.
 *       - Each peak `k`, in order: `phi = atan2(Im X(k), Re X(k))`, `phi0` the same of the frame
 *         before's `X(k)` (0 for the first frame), `d = phi - phi0 - k * T`,
 *         `d = d - 2 * PI * floor(d / (2 * PI) + 0.5)`, its true bin `b = k + d / T`, its move
 *         `s = floor(b * (P - 1) + 0.5)`, and `j = k + s`; it is dropped when `j < 1` or `j >= M`. Else
 *         `theta = atan2(Im Y0(j), Re Y0(j)) + b * P * T - phi`, `Y0` being the frame before's output
 *         (0 for the first), or `theta = 0` where `Y0(j)` is 0, and
 *         `g = exp(0.5 * (L(j / F) - L(k))) * sqrt(P / F)` held to 0.1..10, and each bin `i` it owns with `i + s`
 *         in `1..M-1` adds `g * (cos theta + i sin theta) * X(i)` to `Y(i + s)`: in parts,
 *         `c = g * cos theta`, `s' = g * sin theta`, `Re += Re X(i) * c - Im X(i) * s'` and
 *         `Im += Re X(i) * s' + Im X(i) * c`. `Y` starts at 0 every frame and stays 0 at 0 and `M`.
 *       - `y(m) = sum Y(k) e^(2 PI i k m / N)` over `k = 0..N-1` with `Y(N - k) = conj Y(k)`, unscaled,
 *         and `y` at sample `n`'s place times `w(n) / (N * 1.5)` is added to output sample `t - W + 1 + n`.
 *     Output sample `t - W + 1` is then whole, and is the step's `y` for sample `t`; the `H - 1` after
 *     it are the next ones'. Both transforms are radix 2 in place, as `fft` in sound-effects.ts:
 *     bit-reversed order first, then stages of width 2, 4 .. N, each butterfly `a`, `b = a + width / 2`
 *     at twiddle `k * N / width` from tables of `cos` and `sin` of `2 * PI * k / N` taken as
 *     `wr = cos`, `wi = -sin` forward and `+sin` back: `xr = Re b * wr - Im b * wi`,
 *     `xi = Re b * wi + Im b * wr`, `b = a - x`, `a = a + x`. At `P = F = 1` the step gives the sound
 *     back `W - 1` samples late, all but what the frames hold at 0 Hz and at `fs / 2`.
 *
 * A filter's two state values are set to 0 together once BOTH are under 1e-20 in size, the drive's
 * level once it is, and a comb's `f` and every value written into a reverb's buffer as it is stored,
 * so a long silence ends in exact silence rather than running on denormal numbers - one value of a
 * filter zeroed alone unbalances the recurrence and holds it just over the line. The result is
 * written back in the stream's own format, held to -1..1.
 *
 * Each parser CLAMPS the numbers - `hz` to 10..20000, `q` to 0.1..10, a peak's `db` to -24..24, a
 * drive's to 0..40 and its `followMs` to 1..10000, a gain's to -40..24, a reverb's `decayMs` to
 * 100..20000, its `dampHz` to 10..20000 and its `wet` and `dry` to 0..1, and a pitch's `semitones`
 * and `formant` to -12..12. REFUSED, as shape errors,
 * with the path that broke: an effect that is not an object, a `mono` that is not a boolean, `ops`
 * that is there and is not an array, more than [MAX_SOUND_OPS] steps, a step that is not an object,
 * an `op` nobody defined, a number a step needs that is missing or not finite (an absent `followMs` is
 * a drive without one), and a key nobody defined on the effect or a step, the alphabetically first
 * when there are several - a step an engine silently skipped would be a different sound from the
 * preview's. No `ops` is no steps, and an effect with no
 * steps and no `mono` is ABSENT. `normaliseSoundEffect` states these rules once for
 * the web engine and the tests; the Kotlin and Swift parsers check in the same order: the effect,
 * `mono`, `ops`, its unknown keys, the count, then each step's `op`, its numbers in the order declared
 * below, and its unknown keys.
 */
export interface ComposeSoundEffect {
  /** Fold the channels into one before the steps, and play the result from every channel. */
  mono?: boolean;
  /** At most [MAX_SOUND_OPS], run in order. */
  ops: SoundOp[];
}

/** One step of a [ComposeSoundEffect]; the arithmetic of each is there. */
export type SoundOp =
  | { op: 'highpass'; hz: number; q: number }
  | { op: 'lowpass'; hz: number; q: number }
  | { op: 'peak'; hz: number; q: number; db: number }
  | { op: 'drive'; db: number; followMs?: number }
  | { op: 'gain'; db: number }
  | { op: 'reverb'; decayMs: number; dampHz: number; wet: number; dry: number }
  | { op: 'pitch'; semitones: number; formant: number };

/** The most steps one effect may carry. A spec with more is refused rather than cut short. */
export const MAX_SOUND_OPS = 16;

export interface ComposeVoiceover {
  uri: string;
  /** Where this take starts on the OUTPUT timeline. */
  startMs: number;
  durationMs: number;
  /** 0..1. */
  volume: number;
}

export interface ComposeAudio {
  /** Mutes every clip's own sound; music and voiceovers are unaffected. */
  originalMuted: boolean;
  /** 0..1, multiplied into each clip's own `volume`. */
  originalVolume: number;
  music: ComposeMusic | null;
  /** Additional audio lanes. Clip start/end times are absolute; lanes and legacy music may mix. */
  musicTracks?: ComposeMusic[][];
  voiceover: ComposeVoiceover[];
  /**
   * Effects over windows of the FINISHED mix: everything heard between a window's `startMs` and
   * `endMs` - every clip's own sound, every sound on every lane, every voiceover - goes through it
   * together, and nothing outside it does but the tail its steps leave ringing. The editor's audio
   * effect layers ([EditAudioEffect]). Absent or empty is no window, which is every spec written
   * before this key, and the builder never sends an empty list: an engine decides once, when it
   * builds its plan, that it has none, and mixes exactly as it always has.
   *
   * In the order they stack, bottom first, whatever their times: windows may cover the same moment,
   * and each runs on what the ones before it in the list left. At most [MAX_AUDIO_EFFECTS]. See
   * [ComposeAudioEffect].
   */
  effects?: ComposeAudioEffect[];
}

/**
 * One window of [ComposeAudio.effects]: for `startMs`..`endMs` of the output the mix is played at
 * [speed] from the window's start, as a record plays a speed, and put through [effect]'s steps.
 *
 * WHERE IT RUNS. On the mix after every sound is in it and it is held to -1..1, at the rate and the
 * channels the engine mixes at (`fs`), each channel `c` on its own: Android on its mixer's output
 * (16-bit, at the first sound's rate, and made stereo first where it is mono, so a room is as wide
 * as on the others), iOS on the 48 kHz stereo mix its audio mix makes, the web on its 48 kHz stereo
 * mix. Frame `n` is the output instant `n / fs`. Windows run one after another, in
 * the order of the list, each on what the ones before it left: where two cover the same frames the
 * later one works on what the earlier one made - the stack, so two slowed 0.8x play that stretch at
 * 0.64x - and a tail ringing on into a later window goes through it too. An engine whose mix would end
 * before the post does keeps it running, silent, to the end of the post while there is a window, so a
 * tail is heard past the last sound.
 *
 * THE ARITHMETIC, for a window with `S = round(startMs * fs / 1000)` and `E = round(endMs * fs / 1000)`
 * (`round` is half up), its input `x` and its output `y`:
 *   - The ramp, `R = min(round([AUDIO_EFFECT_RAMP_MS] * fs / 1000), floor((E - S) / 2))`, takes the
 *     window in and out so neither edge clicks: `g(n) = clamp(min(n - S, E - n) / R, 0, 1)` inside
 *     `S <= n < E`, 1 everywhere inside for `R = 0`, and 0 outside.
 *   - The slowed mix: `w(n) = x(n)` at a [speed] of 1. Otherwise `p = S + (n - S) * speed`,
 *     `k = floor(p)`, `t = p - k`, and the Catmull-Rom cubic through `x(k - 1)`, `x(k)`, `x(k + 1)`,
 *     `x(k + 2)` that `varispeed` reads a sound with:
 *       w = x1 + 0.5 * t * (x2 - x0 + t * (2 * x0 - 5 * x1 + 4 * x2 - x3 + t * (3 * (x1 - x2) + x3 - x0)))
 *     where a frame after `n` reads `x(n)` - nothing reads ahead - and a frame before 0 reads `x(0)`.
 *   - The steps run as [ComposeSoundEffect] says, from a state at 0 at `S`, on `u(n) = g(n) * w(n)`
 *     for `S <= n < E` and on silence after it, for the TAIL: `round(tailMs * fs / 1000)` frames from
 *     `E`, `tailMs` being twice the longest reverb step's `decayMs` - 120 dB down, past anything a
 *     16-bit file carries - and never under [AUDIO_EFFECT_MIN_TAIL_MS] (`audioEffectTailMs`). Then
 *     they stop. With no steps, what they make is `u` itself.
 *   - `y(n) = held((1 - g(n)) * x(n) + steps(u)(n))` from `S` until the tail ends, held to -1..1, and
 *     `y(n) = x(n)` everywhere else.
 * So the window starts exactly where the mix is, comes in over the ramp, and goes back to the mix
 * where the timeline has got to - a slowed window skips what it fell behind - while its steps ring on.
 * An engine keeps what it has not yet read of `x`: a window slowed to `s` holds about
 * `(E - S) * (1 - s)` frames of it by its end.
 *
 * Each parser refuses, with the path that broke, as a shape error: `effects` that is there and is not
 * an array, more than [MAX_AUDIO_EFFECTS] windows, a window that is not an object, a `startMs` or an
 * `endMs` that is missing or not finite, an `endMs` not after its `startMs`, a `speed` that is there
 * and not finite, an [effect] its own rules refuse, and a key nobody defined - the alphabetically
 * first. In that order, a window at a time. Windows that overlap are not refused: they stack. It
 * CLAMPS `startMs` to 0 and up and [speed] to [MIN_AUDIO_EFFECT_SPEED]..1, and drops a window with no
 * steps and a speed of 1, which would change nothing. `normaliseAudioEffectWindows` states these rules
 * once for the web engine and the tests.
 */
export interface ComposeAudioEffect {
  /** Output-timeline milliseconds. */
  startMs: number;
  endMs: number;
  /**
   * [MIN_AUDIO_EFFECT_SPEED]..1: the window plays the mix from its start at this speed, lower as well
   * as slower. Absent is 1, and the builder never sends 1.
   */
  speed?: number;
  /** The steps; absent is none, for a window that only slows. */
  effect?: ComposeSoundEffect;
}

/** The most windows [ComposeAudio.effects] may carry. A spec with more is refused rather than cut short. */
export const MAX_AUDIO_EFFECTS = 50;

/** How long a window takes to come in and to go out; see [ComposeAudioEffect]. */
export const AUDIO_EFFECT_RAMP_MS = 30;

/** The least a window's steps run on after it, long enough for a filter to settle; see [ComposeAudioEffect]. */
export const AUDIO_EFFECT_MIN_TAIL_MS = 500;

/** The slowest a window plays the mix. Its lag is what an engine holds, so this is a memory bound too. */
export const MIN_AUDIO_EFFECT_SPEED = 0.5;

export interface ComposeSpec {
  /** Caller-generated; also the idempotency key - composing twice with one id starts one render. */
  jobId: string;
  /**
   * Selects the job folder the output and any scratch files are written to, the same folder
   * [PrepareJobOptions.batchId] copies the inputs into and [CleanupOptions.batchId] deletes.
   *
   * Refused as `invalid_spec:batchId` when it is empty, `.` or `..`, on every platform. A phone
   * makes a folder name of the id by turning every character outside `[A-Za-z0-9._-]` into `_`
   * and keeping dots, so those three are the only ids that would name the folder every job's
   * folder is in, or the one above it, rather than a folder of their own; the web refuses them too,
   * so that a spec is refused everywhere or nowhere. Any other id is fine, `../x` included, which
   * is the folder `.._x` like any other.
   */
  batchId: string;
  /**
   * The BASE track. It always starts at 0, and its length is the output's length unless
   * [ComposeSpec.durationMs] asks for more: a track in [ComposeSpec.tracks] running past the OUTPUT
   * is CUT, and one ending early leaves whatever is under it showing.
   */
  clips: ComposeClip[];
  /**
   * How long the output runs, when that is MORE than the base track adds up to. Absent, 0, or any
   * value at or below the base track means "as long as the base track", which is what every spec
   * written before this key meant and what a spec carrying no tail still means.
   *
   * Past the base track's last frame the picture is BLACK. That is not a new kind of frame for any
   * engine to learn: it is exactly what each already draws wherever a layer outlasts what is under
   * it, and the only thing this key changes is that there is now somewhere past the base track for
   * such a moment to exist. Everything else measured against the output - a layer's cut, the music,
   * a voiceover, the poster - is measured against this longer number, unchanged in every other way.
   *
   * An engine that does not honour it renders the base track's length, which is a shorter video than
   * was asked for rather than a wrong one.
   */
  durationMs?: number;
  /**
   * Extra video layers drawn over `clips`, bottom to top by `z`. Absent or empty is exactly today,
   * and every engine is expected to decide that ONCE when it builds its plan rather than per frame
   * - the same discipline `crop` and `rect` ask for. At most `MAX_VIDEO_TRACKS` layers including
   * the base, so at most `MAX_VIDEO_TRACKS - 1` entries here; a spec with more is rejected rather
   * than truncated.
   *
   * That cap is not a decoder budget. A render composites offline, where nothing is racing a frame
   * deadline, so an engine has no structural reason to stop at two and is expected to draw every
   * layer it is given. The cap is there so that an absurd spec fails with a sentence a developer
   * can read instead of an out-of-memory kill, and the number a device can actually PLAY at once is
   * the live preview's business, not this contract's.
   *
   * A secondary track's clips contribute audio exactly as base clips do, through their own
   * `volume`/`muted` and the spec-level `originalMuted`/`originalVolume`.
   */
  tracks?: ComposeTrack[];
  /**
   * A camera moving over the VIDEO picture: the zooms a customer placed on the timeline, compiled.
   * Absent is no camera at all, which is every spec written before this key, and every engine is
   * expected to decide that ONCE when it builds its plan - the discipline `crop`, `rect` and `tracks`
   * already ask for - so a post with no zoom renders byte for byte as it always has.
   */
  camera?: ComposeCamera;
  /**
   * Where the people are on the OUTPUT frame, for layers drawn behind them ([ComposeOverlay.behind]): a
   * subject track whose grid is the output frame's - not a source's - and whose times are OUTPUT ms, so an
   * engine reads it with no clip's geometry at all. Each instant: the video is drawn, then the layers behind,
   * then the video again wherever the mask says people are, then every other layer. Absent is no layer behind
   * anyone, which is every spec written before this key. Ignored by an engine without the `peopleMatte`
   * feature, which then draws the layers behind on top like any other.
   */
  matte?: ComposeMatte;
  /**
   * The colour of the canvas, 0..1 RGB: what the output frame is filled with UNDER every video
   * layer. Absent is black, which is every spec written before this key, and every engine is
   * expected to decide that ONCE, when it builds its plan.
   *
   * It is exactly the black each engine already draws, in exactly the places it draws it, and
   * nowhere else:
   *  - the frame under the base track - around a base clip placed smaller than the frame, under a
   *    layer's gaps, and past the base track's last frame;
   *  - a base clip's letterbox bars, which have always been black (a layer is narrowed to its own
   *    picture and has none);
   *  - each side of a transition, which is its clip's whole frame over the background where the
   *    contract says "over black".
   * It is not graded: the filter acts on pictures, and the background is no picture's - the rule
   * the bars have always had.
   *
   * Each parser reads exactly three finite numbers and clamps each to 0..1, and refuses anything
   * else that is there - not an array, the wrong count, a value that is not a finite number - as
   * `invalid_spec:background`. JSON null is absent.
   */
  background?: [number, number, number];
  output: ComposeOutput;
  /** Ordered; empty means "no colour work at all". */
  filter: FilterOp[];
  overlays: ComposeOverlay[];
  audio: ComposeAudio;
  /** Output-timeline time the poster frame is cut at. */
  posterAtMs: number;
}

/* -------------------------------------------------------------------------------------------- */
/* Results, state and failures                                                                    */
/* -------------------------------------------------------------------------------------------- */

export interface ComposeResult {
  jobId: string;
  /** `file://` path of the finished MP4, inside the job folder. */
  uri: string;
  /** `file://` path of the poster JPEG, or `''` when no frame could be cut. */
  posterUri: string;
  durationMs: number;
  /** DISPLAY dimensions: the rotation flag in the container is already applied (C20). */
  width: number;
  height: number;
  bytes: number;
}

/** Why a render ended without a video: the `code` of a `failed` event and of `JobState.error`. */
export type ComposeFailureCode =
  /** A file the render needed would not open or decode. `clipKey` names the clip when one can be blamed. */
  | 'unreadable_input'
  /** The encoder refused the request, or failed partway through it. */
  | 'encoder'
  /**
   * The finished streams could not be written into a file. On Android this includes a render that
   * has written nothing for 60 seconds, which Media3 stops as stuck (`nativeCode` 7002).
   */
  | 'muxer'
  /**
   * Stopped from outside, by the platform, with nothing wrong with the post: the same spec
   * composed again can succeed. Android reports it when the foreground service's system budget runs
   * out, the web for a render its page was closed or reloaded in the middle of, and iOS whenever
   * the app is backgrounded mid render - Home, the lock button, a switch to another app - because a
   * backgrounded app is denied the GPU and the encoder and no background time gives them back.
   * Pulling down Control Centre or a call banner leaves the app in the foreground and the render
   * running. iOS reports AVFoundation's own interruptions the same way, the media services being
   * reset among them.
   *
   * Nothing restarts the render by itself. A host that still wants the video composes the same spec
   * again once the app is visible, under a NEW `jobId`: composing with the id of a job that already
   * exists answers with that job, interrupted as it is, rather than starting another.
   */
  | 'interrupted'
  /**
   * `cancel` was called. On Android and iOS that includes a cancel that lands while the file is
   * being closed, whose file is then deleted, so a render the host called off does not turn up as
   * `completed` a moment later.
   */
  | 'cancelled'
  /** The disk would not take the output. `needBytes` says how much it wanted. */
  | 'no_space'
  /**
   * The file would have been larger than [ComposeOutput.maxBytes], found while it was being written
   * or once it was finished, and it has been deleted. The message is `too_large max=<maxBytes>
   * bytes=<bytes>` on every engine. On a render stopped while it was being written, `bytes` is how
   * far it had got - the size of the file on iOS, the media bytes handed to the muxer on Android and
   * the web - and not the size a finished file would have had, which nobody knows without writing
   * it; on the finished-file check it is the finished file's size. The same spec will fail the same
   * way: a lower rate, a smaller frame or a shorter post is what fits.
   *
   * So `bytes` can read BELOW `max`, and a host must not take `bytes > max` as the test for this
   * code. It happens on iOS when a render has fallen back to the preset export session, which is
   * handed the ceiling as its `fileLengthLimit`: a session that meets that limit by stopping at it
   * hands back a file cut short, the render fails `too_large` because the ceiling is what cut it, and
   * `bytes` is the size the file stopped at, which is at or under the limit. The code is the answer;
   * the two numbers are for the log.
   */
  | 'too_large'
  /** Something this platform cannot do at all: a browser with no encoder, a format it has no decoder for. */
  | 'unsupported'
  /**
   * Everything else, with the platform's own words as `message`. On iOS this includes a render
   * whose progress has not moved for 90 seconds, which is stopped with the message `timeout`
   * because something under it has stopped answering; a render that keeps moving, however slowly,
   * is never stopped for time. Android's watch is Media3's, and it reports as `muxer`.
   */
  | 'unknown';

export interface ComposeError {
  jobId: string;
  code: ComposeFailureCode;
  message: string;
  /** The platform's own error number, for the log. */
  nativeCode?: number;
  /**
   * Set when the failure can be blamed on one clip: the clip whose file would not open, or, for a
   * file that fails partway through the render, the base clip on screen when it did. The second is
   * Android's best guess, and iOS makes it the same way for `unreadable_input`; a decoder reads
   * ahead of the frame being drawn, the sound furthest, so it can name the clip before the damaged
   * one.
   */
  clipKey?: string;
  /** Present on `no_space`, so JS can name a figure in the copy. */
  needBytes?: number;
}

export type JobStateName = 'pending' | 'rendering' | 'interrupted' | 'done' | 'failed';

export interface JobState {
  jobId: string;
  state: JobStateName;
  /** 0..1. */
  progress: number;
  result?: ComposeResult;
  error?: ComposeError;
}

/* -------------------------------------------------------------------------------------------- */
/* Other calls                                                                                    */
/* -------------------------------------------------------------------------------------------- */

export interface ProbeOptions {
  uri: string;
}

export interface ProbeResult {
  /**
   * How long the file runs, 0 when that could not be read. On iOS a file with no video runs to the end
   * of its audio TRACK, which is where the render loops a sound and cuts a take, and not to the
   * container's duration, which AVFoundation reads 25 ms short for a 12 s AAC `.m4a`.
   */
  durationMs: number;
  /** DISPLAY dimensions (rotation applied). */
  width: number;
  height: number;
  /** The container's rotation flag in degrees (0/90/180/270), for the log. */
  rotation: number;
  hasAudio: boolean;
  hasVideo: boolean;
}

/**
 * A clip to make a preview copy of; see [VideoComposerPlugin.previewProxy].
 */
export interface PreviewProxyOptions {
  /** `file://` or `content://`, or a bare path: the clip, as `compose` reads one. */
  uri: string;
  /** The copy's shorter side in pixels, never more than the clip's own. 540 by default. */
  shortSide?: number;
  /** The most frames a second the copy keeps. 60 by default. */
  maxFps?: number;
}

/**
 * A clip's preview copy: the same footage on the same timeline - a frame at `t` in the clip is at `t`
 * in the copy - small, and keyed densely enough that the preview can seek it anywhere at once.
 */
export interface PreviewProxyResult {
  /** `file://` in the app's cache. Played by the preview only: a render reads the clip itself. */
  uri: string;
  width: number;
  height: number;
  durationMs: number;
  /** It was already there from an earlier request, so nothing was transcoded for this one. */
  cached: boolean;
}

/** Which preview copies are still wanted; see [VideoComposerPlugin.dropPreviewProxies]. */
export interface DropPreviewProxiesOptions {
  /**
   * The clips whose copies are still wanted, as the `uri`s `previewProxy` was given. Every other copy
   * not made yet is dropped. None, by default: every copy not made yet is dropped.
   */
  keep?: string[];
}

export interface DropPreviewProxiesResult {
  /** How many copies were dropped, whether waiting their turn or being made. */
  dropped: number;
}

/**
 * A video whose audio track is wanted on its own, and where the result should be kept.
 *
 * The extraction is a REMUX wherever the platform can manage one - the compressed audio is lifted
 * out of the video's container and dropped into an `.m4a` untouched - so it costs a copy of a few
 * megabytes rather than a decode and re-encode of a whole file. iOS re-encodes because
 * `AVAssetExportSession` is the only door it offers to an audio-only file, and a browser has no
 * demuxer a page can reach at all and decodes to WAV (see `web-runtime/sounds`).
 */
export interface ExtractAudioOptions {
  /** `file://` or `content://`. The video to take the sound out of. */
  uri: string;
  /**
   * What the file is called in the library. The source's own name without its extension by default,
   * which is what an editor showing the result wants to print anyway.
   */
  fileName?: string;
  /**
   * True keeps the result for good, in the app's own storage, where nothing sweeps it - which is
   * what a sound library is. False puts it in the cache beside the filmstrip frames, for a caller
   * that only wants the audio for this edit.
   *
   * Defaults to true, because keeping it is the only reason this call exists.
   */
  keep?: boolean;
}

/**
 * The extracted track, or `null` fields on a video with no audio in it.
 *
 * A silent video is not a failure - it is the commonest reason an extraction produces nothing, and
 * a rejection would have the caller showing "something went wrong" for a perfectly good file. So
 * `hasAudio` answers it and the caller says so plainly.
 */
export interface ExtractAudioResult {
  /** False when the video carries no audio track; every other field is then absent. */
  hasAudio: boolean;
  /** The stable id of the kept sound, which is what `deleteSound` names. Absent when `keep` is false. */
  id?: string;
  /** `file://` to the produced audio file. */
  uri?: string;
  fileName?: string;
  /** 0 when the track plays but reports no finite length. */
  durationMs?: number;
  /** Milliseconds since the epoch, as the library recorded it. */
  savedAt?: number;
}

/** One kept sound, as the library reports it. */
export interface SavedSoundResult {
  id: string;
  uri: string;
  fileName: string;
  durationMs: number;
  savedAt: number;
  /** The video it came out of, when the extraction recorded one. */
  sourceName?: string;
}

export interface ListSoundsResult {
  /** Newest first. */
  sounds: SavedSoundResult[];
}

export interface DeleteSoundOptions {
  id: string;
}

/**
 * Which of the device's own media folders a saved video goes into.
 *
 * Two, because those are the two a gallery app looks in and they mean different things to the
 * person holding the phone: `dcim` is where the camera puts things, `movies` is where everything
 * else does. An app that wants its exports sitting beside the customer's own recordings picks
 * `dcim`; one that wants them filed apart leaves the default.
 *
 * Deliberately not a free path. A gallery indexes a handful of directories and nothing else, so a
 * string here would let a caller write somewhere nothing ever looks - which is the exact failure
 * this whole call exists to prevent.
 */
export type GalleryDirectory = 'movies' | 'dcim';

/** Where a finished video should land, and what it should be called once it is there. */
export interface SaveToGalleryOptions {
  /** The video to save: `file://` or an absolute path, as `compose` hands one back. */
  uri: string;

  /**
   * What the video is called in the gallery, EXTENSION INCLUDED - the platforms file it by that
   * name and a gallery prints it. Defaults to the source file's own name.
   *
   * A name and never a path: on Android a `/` or `\` in it becomes `_`, and a name that is `.` or
   * `..` is `video.mp4`, rather than a folder somewhere else on the phone's shared storage.
   */
  fileName?: string;

  /**
   * A folder inside [directory], and the album a gallery app files the video under. Left out, the
   * video goes straight into the directory with nothing around it.
   *
   * Usually the app's name. A plain segment rather than a path: a separator in here is refused
   * with `invalid_spec`, because a nested folder is not something every platform can express - on
   * iOS this is an album in the photo library, which has no folders at all - and so is `.` or `..`,
   * which below Android 10 would name a folder on disk other than one of its own.
   *
   * On iOS the video is filed in the album only with FULL photo library access, because finding an
   * album and making one both need read access, and only when the host's `Info.plist` declares
   * `NSPhotoLibraryUsageDescription`, because iOS terminates an app that asks for read access
   * without it. When read access has never been asked about, the first save with an album asks for
   * it, and that one prompt settles adding as well: answering it with Don't Allow may refuse the
   * save too, with `permission_denied`, where a prompt for adding alone might have been allowed.
   * With add-only or limited access, or without the key, the video is saved to Recents and the
   * album is left out, with no error - a save is not lost over the folder it was to be filed in.
   */
  album?: string;

  /**
   * Defaults to `movies`. A value other than the two is refused with `invalid_spec` on Android and
   * iOS. iOS checks it and then has no use for it: the photo library has no folders.
   */
  directory?: GalleryDirectory;
}

export interface SaveToGalleryResult {
  /**
   * The gallery's own handle on the video, which is not a file path and is not worth parsing: a
   * `content://` row on Android, `ph://` followed by the new asset's local identifier on iOS, and
   * the URI the page was handed on the web, which learns nothing about where a download went.
   * Useful for a follow-up share, and for saying in a log where it went.
   */
  uri: string;
}

/** Why a save did not happen. Narrower than a render's, because far less can go wrong. */
export type SaveToGalleryFailureCode =
  /**
   * An option that cannot be honoured, refused before the file is looked at: no `uri`, a
   * `directory` other than `movies` or `dcim`, or an `album` with a separator in it. The web, which
   * ignores both options, refuses only the missing `uri`.
   */
  | 'invalid_spec'
  /** The person said no to the photo library, or the OS has it switched off for this app. */
  | 'permission_denied'
  /** No file at `uri`, or nothing that can be read as one. */
  | 'unreadable_input'
  /**
   * The disk would not take the video. Android recognises a full disk by the words of the error
   * rather than by its cause, and so reports a real `ENOSPC` as `unreadable_input`.
   */
  | 'no_space'
  /** A browser with no way to hand a file to the person. Web only. */
  | 'unsupported'
  /** Whatever else the platform refused the save for, in its own words as the message. */
  | 'unknown';

/** A file on its way out of the app and into the person's own files: see [VideoComposerPlugin.saveToDownloads]. */
export interface SaveToDownloadsOptions {
  /**
   * The file to save: `file://` or an absolute path on a phone, as `extractAudio` and
   * `stageRenderInput` hand one back, and on the web anything a page can read, a `blob:` URL
   * included. A phone opens files and nothing else, so a page's own bytes are written out first
   * (`stageRenderInput`).
   */
  uri: string;

  /**
   * What the file is called once it is there, EXTENSION INCLUDED: a files app prints it, and Android
   * reads the file's type off it. Defaults to the source file's own name.
   *
   * A name and never a path: on Android and iOS a `/` or `\` in it becomes `_`, and a name that is
   * `.` or `..` is `download`, rather than a folder somewhere else on the phone.
   */
  fileName?: string;
}

export interface SaveToDownloadsResult {
  /**
   * False when the person backed out of the save sheet iOS shows, which is an answer rather than a
   * failure. Always true on Android and the web, which ask nothing.
   */
  saved: boolean;
  /**
   * Where the file went, when it was saved: a `content://` row of the Downloads collection on
   * Android (a `file://` below API 29, which has no such collection), the `file://` URL of the place
   * the person chose on iOS, and the URI the page was handed on the web, which learns nothing about
   * where a download went. For a log rather than for reading back: none of them is the app's to
   * open later.
   */
  uri?: string;
}

/** Why a save to Downloads did not happen; the codes [SaveToGalleryFailureCode] has, read the same way. */
export type SaveToDownloadsFailureCode =
  /** No `uri`. */
  | 'invalid_spec'
  /** The person said no to storage, which only Android below API 29 asks for. */
  | 'permission_denied'
  /** No file at `uri`, or nothing that can be read as one. */
  | 'unreadable_input'
  /** The disk would not take the copy. */
  | 'no_space'
  /** A browser with no way to hand a file to the person. Web only. */
  | 'unsupported'
  /**
   * iOS only: the save sheet an earlier call put up is still open. It is a document picker, and this
   * is the code `pickAudioFile` gives for the same thing.
   */
  | 'already_picking'
  /** Whatever else the platform refused the save for, in its own words as the message. */
  | 'unknown';

/**
 * How much of the device's video library a host may read.
 *
 * `limited` is the person having chosen a few videos rather than all of them - iOS's "Select Photos"
 * and Android 14's "Select photos and videos". The library calls work there, and simply list fewer.
 * `unsupported` is a platform with no library to read: a browser.
 */
export type GalleryAccess = 'granted' | 'limited' | 'denied' | 'unsupported';

export interface GalleryAccessResult {
  access: GalleryAccess;
}

export interface GalleryAccessOptions {
  /**
   * Ask to read the device's PICTURES as well as its videos, for a host that lists both (see
   * [ListGalleryVideosOptions.images]). On Android 13 and later that is a second permission,
   * `READ_MEDIA_IMAGES`, which the host declares beside `READ_MEDIA_VIDEO`; the two are asked for
   * together, in one prompt. Defaults to false. iOS's photo library grant already covers both.
   */
  images?: boolean;
}

export interface ListGalleryVideosOptions {
  /** How many of the newest to skip. Defaults to 0. */
  offset?: number;
  /** How many to answer with. Defaults to 60, and never more than 500. */
  limit?: number;
  /**
   * List the device's pictures among its videos, newest first together, each one marked with
   * [GalleryVideo.kind]. Defaults to false, which is the video library alone.
   *
   * Newest by what each platform keeps: the date a file was added on Android, and on iOS the
   * `creationDate` the Photos app sorts by, since PhotoKit has no public key for the date added.
   * A video downloaded today but shot last year is therefore at the top on Android and down the
   * list on iOS, with or without pictures.
   */
  images?: boolean;
}

/** One video - or picture, when they were asked for - in the device's own library. */
export interface GalleryVideo {
  /**
   * The library's handle on it, for [galleryThumbnail] and [resolveGalleryVideo] and nothing else:
   * a `content://` row on Android, a `PHAsset` local identifier on iOS. Not a file - hand
   * [resolveGalleryVideo]'s answer to the rest of the plugin, not this.
   */
  id: string;
  /**
   * What the gallery calls it, extension included. Empty when the platform keeps no name. On iOS
   * the name the item was taken under, `IMG_0042.MOV`, even once it has been edited in Photos -
   * which calls every edit `FullSizeRender` - with the extension of the format that is copied.
   */
  fileName: string;
  /** 0 when the library has not measured it yet; `probe` always can. Always 0 for a picture. */
  durationMs: number;
  /**
   * A picture rather than a video. Always present on Android and iOS, in a video-only list as well;
   * a host that meets an item without it reads it as a video.
   */
  kind?: 'video' | 'image';
}

export interface ListGalleryVideosResult {
  /** Newest first. */
  videos: GalleryVideo[];
  /**
   * How many items the list is drawn from in all - the library's videos, or its videos and
   * pictures together when `images` was set - which is what says whether there is another page.
   */
  total: number;
}

export interface GalleryThumbnailOptions {
  id: string;
  /** The longest edge of the frame, in pixels. Defaults to 384. */
  maxSize?: number;
}

export interface GalleryThumbnailResult {
  /** A `file://` JPEG in a cache folder. */
  uri: string;
}

export interface ResolveGalleryVideoOptions {
  id: string;
}

export interface ResolveGalleryVideoResult {
  /**
   * What to hand `probe`, `thumbnails` and `compose` for this video, or picture. The MediaStore URI
   * itself on Android; on iOS a copy in the app's own storage, because a photo library asset has no
   * path.
   *
   * The iOS copy is kept where a draft can go on pointing at it, in Application Support rather than
   * Caches: `videokit-gallery/<id>/original/<name>` for an item nobody has edited, whatever else
   * happens to it in Photos, and `videokit-gallery/<id>/<modification stamp>/<name>` for an edited
   * one, so an edit made later is a new copy rather than the old cut served again. A picture is
   * copied in the format it is stored in, a HEIC as a HEIC. The kit never deletes a copy on its own -
   * a draft may still name an older one - so a host that keeps drafts deletes them through
   * `releaseMedia` and `sweepMedia`. A copy an earlier version of the kit made, flat in
   * `videokit-gallery/`, is linked into its new place rather than copied again, so both paths keep
   * working.
   */
  uri: string;
  fileName: string;
}

export interface ThumbnailsOptions {
  uri: string;
  /** Source-relative times. One output URI per entry, in the same order. */
  timesMs: number[];
  /** Longest edge of the produced JPEG. */
  maxHeight: number;
  /**
   * Cuts the frame that is actually at each time instead of the nearest KEYFRAME. Off by default,
   * because it costs what it is worth: a keyframe seek is a jump, while a precise one decodes every
   * frame from the keyframe before the time asked for. Cameras write a keyframe every one or two
   * seconds, so without this a filmstrip at one frame per second shows each frame once or twice
   * over, and with it a whole strip costs roughly one decode of the clip. iOS cuts the exact frame
   * whatever this says.
   */
  precise?: boolean;
}

export interface ThumbnailsResult {
  /** `file://` JPEGs in a cache folder; same length and order as `timesMs`. */
  uris: string[];
}

/**
 * The image recogniser that read a picture: Apple's Vision on iOS (`VNClassifyImageRequest`),
 * Google's ML Kit image labeling on Android (its model bundled with the app, or from Play services),
 * and in a browser MediaPipe's image classifier with EfficientNet-Lite0, which the kit brings (see
 * `web/labels.ts`). Each names things in its own words - `sunset_sunrise` and `Sunset`,
 * `birthday_cake` and `Cake`, ImageNet's `golden retriever` - so a caller that reads the labels
 * themselves needs to know which vocabulary it is reading. [scenesFromLabels] reads all three into one.
 */
export type LabelEngine = 'vision' | 'mlkit' | 'mediapipe';

/** A picture or a video to be looked at, and how closely. */
export interface LabelMediaOptions {
  /** `file://`, `content://` or an absolute path: anything `probe` and `thumbnails` open. */
  uri: string;
  /**
   * What the file holds. Absent is read off the file: a picture decoder that opens it makes it a
   * picture, and anything else is read as a video. A host that knows - a picked picture comes back
   * with `kind: 'image'` on its source - saves that look. A browser first asks the file's type, or
   * failing one that names a picture or a video its name, and reads a video by either as a video
   * without trying it as a picture: Safari's `<img>` decodes MP4, and would answer a clip's first
   * frame as a photograph.
   */
  kind?: 'video' | 'image';
  /**
   * Source-relative times to look at a video's frames, in ms. Absent is [frames] of them, spread
   * evenly through the clip. Ignored for a picture, which has one.
   */
  timesMs?: number[];
  /**
   * How many frames of a video to look at when `timesMs` is absent: 1 to 20, and 5 when absent.
   * Each is taken at the middle of its own share of the clip, so 5 frames of a 10 second clip are
   * at 1, 3, 5, 7 and 9 seconds, and none at the first or last frame, which is where a camera is
   * still being raised or already lowered.
   */
  frames?: number;
  /**
   * The lowest confidence a label is reported at, 0 to 1. Absent is 0.1. Both engines score every
   * label they know on every picture, most of them near nothing, and a low floor keeps the answer
   * small without losing the weak labels that still say something together.
   */
  minConfidence?: number;
}

/** One thing an engine saw, and how sure it was. */
export interface MediaLabel {
  /**
   * The engine's own name for it, exactly as the engine gives it: Vision's `snake_case`
   * identifiers, ML Kit's English names (`Fast food`). See [LabelEngine].
   */
  label: string;
  /** 0 to 1. */
  confidence: number;
}

/** What the engine saw in one frame of a video, or in a picture. */
export interface LabeledFrame {
  /**
   * The source time of the frame looked at, in ms: the frame the decoder actually handed over on
   * iOS, which is the nearest keyframe and may sit a little way from the time asked for, and the
   * time asked for on Android. 0 for a picture.
   */
  timeMs: number;
  /** Strongest first, none below [LabelMediaOptions.minConfidence]. */
  labels: MediaLabel[];
}

export interface LabelMediaResult {
  engine: LabelEngine;
  /**
   * Which model of the engine answered, where it has more than one: Vision's classifier revision,
   * 1 on iOS 16 and 2 from iOS 17. The two know the same labels and score them differently. Absent
   * for ML Kit, whose model is the one the kit is built with.
   */
  revision?: number;
  /** Whether the file was read as a picture or as a video. */
  kind: 'video' | 'image';
  /** One entry per frame looked at, in time order: one for a picture. */
  frames: LabeledFrame[];
}

/* -------------------------------------------------------------------------------------------- */
/* Subjects                                                                                       */
/* -------------------------------------------------------------------------------------------- */

/**
 * What found a footage's subjects: Apple's Vision on iOS - its foreground instance masks from iOS
 * 17, which separate people, pets and things from what is behind them, and its person segmentation
 * on iOS 16 - Google's ML Kit selfie segmentation on Android, and MediaPipe's selfie segmenter in a
 * browser. The last two, and Vision on iOS 16, find PEOPLE and nothing else, and tell two of them
 * apart only where they do not touch.
 */
export type SubjectEngine = 'vision' | 'mlkit' | 'mediapipe';

/** A video or picture whose subjects are to be found. */
export interface FindSubjectsOptions {
  /** `file://`, `content://` or an absolute path on a phone; in a browser any URL the page can read. */
  uri: string;
  /** What the file holds. Absent is read off the file, as [LabelMediaOptions.kind] is. */
  kind?: 'video' | 'image';
  /**
   * How many frames a second of a video are looked at, 1 to 30. Absent is the engine's own: 15 on
   * iOS, 10 on Android and in a browser, where a frame costs more. Between two frames looked at,
   * the subjects are taken to move in a straight line ([ComposeFocus], step 3).
   */
  fps?: number;
}

/** One subject found in a footage. */
export interface SubjectInfo {
  /**
   * 1..255, and the value its cells have in the track. Ranked: 1 is the subject that is on screen
   * the most, largest and longest - the footage's MAIN subject - 2 the next, and so on.
   */
  id: number;
  /** `person` where the engine finds only people; `subject` where it finds anything that stands out. */
  kind: 'person' | 'subject';
  /** The first and the last frame it was found in, source ms. */
  startMs: number;
  endMs: number;
  /** The frame it is largest in, source ms - the one to show it by. */
  peakMs: number;
  /** Where it is in that frame, 0..1 of the oriented frame, top-left origin. */
  box: ComposeRect;
  /** How much of the frame it covers, 0..1, averaged over the frames it is in. */
  area: number;
}

export interface FindSubjectsResult {
  engine: SubjectEngine;
  /**
   * The subject track: a file in the app's cache on a phone (`file://`), a `blob:` URL in a page. It
   * is what [ComposeFocus.uri] names, and the editor's preview reads it too. A phone's cache may be
   * emptied by the system: ask again before a render, which answers at once from a track still there.
   */
  uri: string;
  /** The track was already there from an earlier call, and nothing was looked at. */
  cached: boolean;
  /** Whether the file was read as a picture or as a video. */
  kind: 'video' | 'image';
  /** The track's grid, in cells, over the oriented frame: [SUBJECT_GRID] on its longer side. */
  width: number;
  height: number;
  /** How many frames were looked at: one for a picture. */
  frames: number;
  /** How long the source is, ms: 0 for a picture. */
  durationMs: number;
  /** Strongest first, which is id order. Empty when nothing stood out in any frame. */
  subjects: SubjectInfo[];
}

/** Searches to keep when the others are stopped: see `stopFindingSubjects`. */
export interface StopFindingSubjectsOptions {
  /** The `uri` of every search to let run. Absent stops all of them. */
  keep?: string[];
}

export interface StopFindingSubjectsResult {
  /** How many searches were stopped. */
  stopped: number;
}

/** How far a `findSubjects` has got, a few times a second while it runs. */
export interface SubjectsProgressEvent {
  /** The `uri` the search was asked for, as it was asked. */
  uri: string;
  /** 0..1 of the frames to look at. */
  progress: number;
}

/**
 * The longer side of a subject track's grid, in cells. Each cell is about 6 output pixels of a
 * 1080x1920 post: the mask is eased across one, which is softer than a subject's real edge and
 * firmer than the step a segmenter's own errors would show as. The other side is in proportion,
 * rounded, at least 1.
 */
export const SUBJECT_GRID = 320;

/** The most subjects a track keeps, strongest first. More are background. */
export const MAX_SUBJECTS = 8;

/**
 * A subject track, the file `findSubjects` writes, starts with these four bytes (`VKST`).
 *
 * LAYOUT, every integer little-endian:
 *
 *   offset 0   4 bytes  magic, ASCII `VKST`
 *          4   u8       version, [SUBJECT_TRACK_VERSION]
 *          5   u8       flags, 0
 *          6   u16      W, the grid's columns
 *          8   u16      H, the grid's rows
 *         10   u16      0
 *         12   u32      F, the frames, at least 1
 *         16   u32      J, the bytes of the JSON that follows
 *         20   J bytes  UTF-8 JSON: `{ engine, kind, durationMs, fps, subjects }` - the
 *                       [FindSubjectsResult] fields of the same names. Only a reader that shows the
 *                       subjects needs it; a renderer skips it.
 *     20 + J   u32 * F  each frame's source time, ms, strictly increasing
 *              u32 * F  each frame's offset into the data that follows, non-decreasing
 *              data     the frames, each running to the next one's offset (the last to the end)
 *
 * A FRAME is the W x H cells, row by row from the top-left, run-length coded as pairs of a value
 * (one byte: 0 the background, 1..255 a subject id) and a run of at least one cell (an unsigned
 * LEB128 varint). Its runs add up to exactly W * H. A reader refuses a file whose magic or version
 * it does not know, whose W, H or F is 0, whose W * H is over 1,000,000 cells, whose tables run past
 * its end or go back, and a frame whose runs do not add up.
 */
export const SUBJECT_TRACK_MAGIC = 'VKST';
export const SUBJECT_TRACK_VERSION = 1;

/* -------------------------------------------------------------------------------------------- */
/* Mattes                                                                                         */
/* -------------------------------------------------------------------------------------------- */

/**
 * What a matte keeps: `subject`, whatever stands out of the picture - people, pets, things - or
 * `people` and nothing else. An engine that finds only people answers `people` whichever was asked
 * ([FindMatteResult.target] says which it did).
 */
export type MatteTarget = 'subject' | 'people';

/**
 * What made a matte: Google's ML Kit on Android - its subject segmentation, from Google Play services,
 * for `subject`, and its selfie segmentation, which the kit bundles, for `people` and where Play
 * services has no subject segmenter - Apple's Vision on iOS - its foreground instance mask from iOS 17
 * for `subject`, and its person segmentation for `people` and on iOS 16 - and MediaPipe's selfie
 * segmenter in a browser, which finds people.
 */
export type MatteEngine = 'mlkit' | 'vision' | 'mediapipe';

/** A video or picture whose background is to be taken away. */
export interface FindMatteOptions {
  /** `file://`, `content://` or an absolute path on a phone; in a browser any URL the page can read. */
  uri: string;
  /** What the file holds. Absent is read off the file, as [LabelMediaOptions.kind] is. */
  kind?: 'video' | 'image';
  /** What to keep. Absent is `subject`. */
  target?: MatteTarget;
  /**
   * How many frames a second of a video are looked at, 1 to 30. Absent is the engine's own: 10, and
   * 15 for `people` on Android and iOS, whose segmenters are quicker. Between two frames looked at the
   * matte moves in a straight line ([ComposeCutout] step 2), which the refinement then pulls back onto
   * the frame's own edges.
   */
  fps?: number;
}

export interface FindMatteResult {
  engine: MatteEngine;
  /**
   * The matte track: a file in the app's cache on a phone (`file://`), a `blob:` URL in a page. It is
   * what [ComposeCutout.uri] names, and the editor's preview reads it too. A phone's cache may be
   * emptied by the system: ask again before a render, which answers at once from a track still there.
   */
  uri: string;
  /** The track was already there from an earlier call, and nothing was looked at. */
  cached: boolean;
  /** Whether the file was read as a picture or as a video. */
  kind: 'video' | 'image';
  /** What the track keeps: `people` where the engine finds only people, whatever was asked. */
  target: MatteTarget;
  /** The track's grid, in cells, over the oriented frame: [MATTE_GRID] on a video's longer side. */
  width: number;
  height: number;
  /** How many frames were looked at: one for a picture. */
  frames: number;
  /** How long the source is, ms: 0 for a picture. */
  durationMs: number;
  /**
   * How much of the frame the subject covers, 0..1, averaged over the frames: 0 is footage in which
   * nothing stood out, whose cutout would take everything away.
   */
  coverage: number;
  /** Where the subject is over the whole footage, 0..1 of the oriented frame, top-left origin. Absent with a `coverage` of 0. */
  box?: ComposeRect;
}

/** Searches to keep when the others are stopped: see `stopFindingMattes`. */
export interface StopFindingMattesOptions {
  /** The `uri` of every search to let run. Absent stops all of them. */
  keep?: string[];
}

export interface StopFindingMattesResult {
  /** How many searches were stopped. */
  stopped: number;
}

/**
 * Where a `findMatte` is: `preparing` while the engine itself is being got ready - Android downloading
 * the subject segmenter into Google Play services, the first time any app on the phone asks; iOS never
 * says it, Vision's models coming with the system - and `looking` while the frames are.
 */
export type MatteStage = 'preparing' | 'looking';

/** How far a `findMatte` has got, a few times a second while it runs. */
export interface MatteProgressEvent {
  /** The `uri` the search was asked for, as it was asked. */
  uri: string;
  /** The `target` it was asked for. */
  target: MatteTarget;
  stage: MatteStage;
  /** 0..1 of the stage: of the download while `preparing`, of the frames to look at while `looking`. */
  progress: number;
}

/**
 * The longer side of a video's matte track grid, in cells: about 4 output pixels of a 1080x1920 post
 * each, which the refinement brings down to the frame's own pixels ([ComposeCutout] step 5). The other
 * side is in proportion, rounded, at least 1.
 */
export const MATTE_GRID = 512;

/** The longer side of a picture's grid, which is looked at once and can afford more. */
export const MATTE_PICTURE_GRID = 1024;

/**
 * A matte track, the file `findMatte` writes, starts with these four bytes (`VKMT`).
 *
 * LAYOUT, every integer little-endian - the subject track's ([SUBJECT_TRACK_MAGIC]) but for what a
 * cell holds and how a frame is coded:
 *
 *   offset 0   4 bytes  magic, ASCII `VKMT`
 *          4   u8       version, [MATTE_TRACK_VERSION]
 *          5   u8       flags, 0
 *          6   u16      W, the grid's columns
 *          8   u16      H, the grid's rows
 *         10   u16      0
 *         12   u32      F, the frames, at least 1
 *         16   u32      J, the bytes of the JSON that follows
 *         20   J bytes  UTF-8 JSON: `{ engine, kind, target, durationMs, fps, coverage, box }` - the
 *                       [FindMatteResult] fields of the same names. A renderer skips it.
 *     20 + J   u32 * F  each frame's source time, ms, strictly increasing
 *              u32 * F  each frame's offset into the data that follows, non-decreasing
 *              data     the frames, each running to the next one's offset (the last to the end)
 *
 * A FRAME is the W x H cells, row by row from the top-left, each how sure the segmenter was that it is
 * the subject, 0..255, coded as packets until the cells are filled. A packet starts with an unsigned
 * LEB128 varint `n`: `n >>> 1` is a count of at least one, and the low bit says what follows - 1, a
 * RUN, one byte to repeat that many times; 0, that many LITERAL bytes. A matte is mostly the two ends,
 * whose long runs cost a few bytes, and the soft edge between them a byte a cell. A reader refuses a
 * file whose magic or version it does not know, whose W, H or F is 0, whose W * H is over 4,194,304
 * cells, whose tables run past its end or go back, and a frame whose packets do not fill it exactly.
 */
export const MATTE_TRACK_MAGIC = 'VKMT';
export const MATTE_TRACK_VERSION = 1;

export interface StartVoiceRecordingOptions {
  /**
   * When known, the take is written straight into the job folder. The editor usually has no batch
   * yet, so the normal case is the cache folder and `prepareJob` moves the file in later.
   *
   * An id `compose` would refuse - empty, `.` or `..` (see [ComposeSpec.batchId]) - is the same as
   * none: the take goes into the cache folder, on every platform. Not refused, because the id only
   * says where the take is kept and the take is still wanted; and not filed under the folder a
   * phone would make of it, because that is some other batch's (`..` would be `__`'s).
   */
  batchId?: string;
}

export interface VoiceRecordingResult {
  uri: string;
  durationMs: number;
}

export interface CapabilitiesResult {
  supported: boolean;
  /** Why not, when `supported` is false. */
  reason?: string;
  videoCodec?: string;
  audioCodec?: string;
  container?: string;
  voiceRecording?: boolean;
  /**
   * What this build draws beyond every build: [RenderFeature]s. Absent is none, which is every build written
   * before this key - the editor then offers no tool whose look this build would not export.
   */
  features?: RenderFeature[];
}

/** One frame an editor would like to offer: the size and the rate, with no bitrate decided yet. */
export interface EncodeFrame {
  width: number;
  height: number;
  fps: number;
}

/**
 * Whether this platform can encode that frame, and a sentence for a customer when it cannot.
 *
 * `reason` is written to be SHOWN. A resolution that is greyed out with nothing beside it reads as
 * a bug in the app, and "4K is more than this phone's encoder can take" reads as the truth, which
 * is a better thing for someone to be told before they spend a minute editing.
 */
export interface EncodeSupport extends EncodeFrame {
  supported: boolean;
  reason?: string;
}

export interface SystemInsetsResult {
  /** CSS pixels of the WebView covered by the status bar. */
  top: number;
  /** CSS pixels of the WebView covered by the navigation bar. */
  bottom: number;
}

/** A box with no pixels in it, in CSS pixels of the WebView from its top left. */
export interface CutoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayCutoutResult {
  /**
   * A box round every cutout the WebView is laid out under: a camera's hole, or a notch from the top
   * edge down. Round the cutout's own outline where Android gives one (it can from Android 12), its
   * bounding box otherwise (see `displayCutout`). Empty where there is none, or the WebView is clear
   * of it.
   */
  cutouts: CutoutBox[];
}

export interface DeviceMemoryResult {
  /** All of the phone's memory, as the system counts it: a "2 GB" phone has about 1.8 GB. 0 where it cannot be known. */
  totalBytes: number;
  /** What apps can have now without the system killing anything for it. 0 where it cannot be known. */
  availableBytes: number;
  /** Android's own mark of its smallest phones (Android Go), which ask apps to do less. */
  lowRamDevice: boolean;
}

export interface PrepareJobInput {
  /** Clip key, `music`, or `vo:<id>`. Echoed back with the relocated URI. */
  key: string;
  uri: string;
}

export interface PrepareJobOptions {
  /**
   * The job folder the inputs are copied into. Refused as `invalid_spec` before anything is copied
   * when it is missing, `.` or `..` - `batchId is required`, or `batchId cannot be '.' or '..'` -
   * for the reason [ComposeSpec.batchId] gives.
   */
  batchId: string;
  inputs: PrepareJobInput[];
}

export interface PrepareJobResult {
  /** `file://` of the job folder itself. */
  jobDir: string;
  inputs: PrepareJobInput[];
}

export interface CleanupOptions {
  /**
   * The job folder to delete. Refused as `invalid_spec`, with nothing deleted, when it is missing,
   * `.` or `..`, in the words [PrepareJobOptions.batchId] gives: natively those name the folder
   * every post's folder is in, or the one above it.
   */
  batchId: string;
}

export interface JobIdOptions {
  jobId: string;
}

/* -------------------------------------------------------------------------------------------- */
/* Keeping picked media                                                                           */
/* -------------------------------------------------------------------------------------------- */

/*
 * What a native picker hands over is good for the launch that asked for it, and both phones break
 * that promise on a later one, in opposite ways. Android's photo picker hands over a `content://`
 * URI and a read grant, and the grant belongs to the Activity that asked: when the process dies the
 * URI is still a perfectly good string, naming a video the app may no longer open. iOS hands over a
 * file of the app's own and no grant at all, because none is needed - but copied into
 * `Library/Caches`, the one folder the system empties by itself when space runs low, and does so
 * while the app is not running. Either way a draft that stored what the picker said came back to a
 * clip it could not open, and could not tell that clip from one the customer had deleted.
 *
 * So a host that keeps picks past a launch hands each one to `retainMedia` and stores the name it
 * answers, asks `checkMedia` before it calls a stored clip missing, and asks `requestMediaAccess`
 * once per pick for the right Android needs to go on reading. The other two are the cost of the iOS
 * answer: a retained copy is a whole video in a folder nothing empties, so `releaseMedia` deletes
 * the copies a host is done with and `sweepMedia` the ones nothing it keeps still names.
 *
 * The kit's own copies live in two folders under `Library/Application Support` on iOS:
 * `videokit-picked/`, where `retainMedia` moves a pick, and `videokit-gallery/`, where
 * `resolveGalleryVideo` copies a library item. Both calls that delete match a URI to a copy by its
 * path under Application Support rather than by the whole path, because the whole path names the
 * install's container, and a name stored before an update names a container the app no longer has
 * (see [CheckMediaResult.uri]). A list of names to KEEP is read in every form
 * [SweepMediaOptions.keep] lists, because a name misread there loses a clip for good; a list of names
 * to delete only as a file name, because a name misread there costs some space until the next sweep.
 */

export interface RetainMediaOptions {
  /** What the picker handed over: a `file://` URI or a bare absolute path on iOS, a `content://` URI on Android. */
  uri: string;
}

/** What a picked file is called from now on, and whether that name will still open in a later launch. */
export interface RetainMediaResult {
  /**
   * Use THIS from now on, and store it rather than what went in: on iOS a moved file answers with
   * its new `file://` name, and on Android a photo-picker URI answers with the MediaStore URI behind
   * it. Otherwise the URI as it came.
   */
  uri: string;
  /**
   * Whether retaining made `uri` outlive the process. False is not a failure and not a reason to
   * refuse the pick - the file opens for the rest of this launch either way - and for a picker's
   * own name it means a draft that keeps it will find the file missing on a later one, which a host
   * needs telling rather than finding out.
   *
   * On Android it answers what retaining DID, not whether the name will last, so a name that lasts
   * without help - a MediaStore URI, every [resolveGalleryVideo] answer among them, or a file in the
   * app's own storage - comes back as it came and `durable: false`, because neither of Android's
   * routes applies to it (`RetainedMedia.kt`). Such a name needs no retaining. iOS answers true for
   * its counterpart, a file already in the app's container.
   */
  durable: boolean;
}

export interface CheckMediaOptions {
  /** A name `retainMedia` answered, as a host stored it - possibly in an earlier install. */
  uri: string;
}

export interface CheckMediaResult {
  /** Whether the bytes can be read, which is the whole of "is the clip still there". */
  exists: boolean;
  /**
   * The name to open the file by in THIS install, which on iOS is not always the one stored.
   *
   * An iOS app's files live in a container folder, `.../Containers/Data/Application/<UUID>/`, and
   * the UUID is the install's rather than the app's: iOS moves the data into a folder with a new one
   * when the app is updated, restored or installed again over itself, and carries every file across.
   * A path written down before that names a folder that no longer exists, while the file it meant is
   * in the new one under the same name. So iOS looks there, and answers with that path when the file
   * is found, in the same form as the one given - a `file://` URI stays one and keeps its
   * percent-encoding. Anything else answers the URI as it came, so what a host then reports missing
   * is what it stored, and that includes a URL the local server plays the file by, which is not a
   * file name ([currentMediaUri] moves one of those). Android and the web always answer the URI as it
   * came.
   */
  uri: string;
}

export interface MediaAccessOptions {
  /**
   * The right to go on reading PICTURES as well as videos, for a host that let pictures onto the
   * timeline. Android 13 made that a permission of its own, `READ_MEDIA_IMAGES`, which the host
   * declares beside `READ_MEDIA_VIDEO`; the two are asked for together, in one prompt. Defaults to
   * false. Nothing on iOS or the web asks for anything either way.
   */
  images?: boolean;
}

export interface MediaAccessResult {
  /** Whether a retained name will still open once this process has gone. */
  granted: boolean;
}

export interface ReleaseMediaOptions {
  /**
   * Every name a host is done with, sorted or not: a URI that is not one of the kit's own copies is
   * ignored, so a host can hand over everything a deleted draft named without asking which of it
   * came from where.
   *
   * Read on iOS as a file name only - a `file://` URI, encoded or not, or a bare absolute path, moved
   * onto this install's container when it names an earlier one - and a name in any other form, such
   * as the URL the web view plays a copy by, is passed over. That leaves its copy to the next sweep,
   * which costs some space until then; reading a name to DELETE more loosely would be the one way
   * this call could take a copy nobody meant.
   */
  uris: string[];
  /**
   * Names still in use, whose copies stay even where `uris` names them as well.
   *
   * For a host deleting one draft of several. Two drafts can share one pick, so the copies a deleted
   * draft named are not all the host's to delete, and working out which are is where a clip another
   * draft still shows gets deleted. With this the host hands over everything the deleted draft named
   * in `uris` and everything its other drafts name here, and the kit takes the difference.
   *
   * Read on iOS as loosely as [SweepMediaOptions.keep], in every form listed there, so a copy the two
   * lists spell differently - the stored `file://` name in one, the URL the web view plays it by in
   * the other - is still one copy, and stays. Absent is empty, which deletes every copy `uris` names,
   * as the call did before this existed, and `null` is absent, as Capacitor's getters read a JSON
   * null on both phones: it names nothing to spare. Anything else must be an array, and is refused
   * with `invalid_spec` otherwise, because a host that put a name where the list belongs meant to
   * spare that copy, and read as absent it would delete exactly what it was there to keep. Android
   * and the web check it, and delete nothing either way.
   */
  keep?: string[];
}

export interface SweepMediaOptions {
  /**
   * Every name a host's saved state still uses. A copy one of these names is kept.
   *
   * iOS reads each name to the copy it means by where it points below the app's container, so a
   * name keeps its copy in every form a host is likely to have stored it in:
   *  - a `file://` URI, percent-encoded as the kit hands one out or written literally, and the same
   *    as `file://localhost/...` or as `file:/...` with one slash;
   *  - a bare absolute path;
   *  - either of those into an EARLIER install's container, which iOS replaces on an update or a
   *    restore (see [CheckMediaResult.uri]);
   *  - the URL Capacitor's local server plays the copy by, `capacitor://localhost/_capacitor_file_/...`
   *    under whatever scheme and host the app configured;
   *  - a path relative to Application Support, `videokit-picked/<name>` or `videokit-gallery/<id>/...`;
   *  - any of these with a query or a fragment after the path.
   *
   * Put shortly, whatever follows `Library/Application Support/videokit-picked/` or
   * `.../videokit-gallery/` in a name, decoded or as it stands, is a copy kept. A name read more ways
   * than it meant can only keep more, which is the side a sweep has to err on: a name misread here
   * loses a clip for good. A `content://` URI or a `blob:` URL can name no copy, and keeps nothing.
   */
  keep: string[];
  /**
   * Milliseconds since the epoch: only a copy made before this goes. A host passes the moment it
   * began gathering `keep`, so a clip picked while it was reading its drafts - dated after, because
   * `retainMedia` dates a copy as it moves it in - is spared even though no draft names it yet.
   */
  before: number;
}

export interface SweepMediaResult {
  /** How many files went. Always 0 on Android and the web, which keep no copies. */
  removed: number;
}

/* -------------------------------------------------------------------------------------------- */
/* Picking a sound file                                                                           */
/* -------------------------------------------------------------------------------------------- */

/** What [pickAudioFile] answers: a copy of the sound somebody chose, or that they chose none. */
export interface PickAudioFileResult {
  /**
   * True when the picker was closed without a choice, and every other field is then absent. A
   * cancel is an answer rather than a failure, as it is for every picker a host hands the editor.
   */
  cancelled: boolean;
  /**
   * `file://` of the kit's copy, `tmp/videokit-audio/<uuid>.<ext>` with the extension the chosen
   * file had. For reading once, straight away, through Capacitor's local server: the copy is not
   * the kit's to keep (see [pickAudioFile]).
   */
  uri?: string;
  /** The chosen file's own name, extension included, which is what a Sound sheet prints. */
  fileName?: string;
  /**
   * The MIME type iOS knows the file's type by (`UTType.preferredMIMEType`), absent when it knows
   * none. A response from the local server carries no type, and a `Blob` made from one is typed
   * with this, so a render later names its staged copy after it (`withNativeRenderInputs`).
   */
  mimeType?: string;
}

/* -------------------------------------------------------------------------------------------- */
/* Render inputs a page holds                                                                     */
/* -------------------------------------------------------------------------------------------- */

/*
 * A native engine opens files, and a page holds some of what a post is made of as `blob:` URLs,
 * which live in the WebView's memory where neither engine can reach: a sound from the browser's
 * sound library, a track the editor's default picker read in (see [pickAudioFile]). So each is
 * written out as a file of the kit's own before a render, and deleted after it.
 *
 * `stageRenderInput` writes a chunk of base64 per call rather than the whole file at once: a sound
 * the browser extracted is a WAV of about ten megabytes a minute, and as one message it would be
 * held whole, a third bigger, as a string on each side of the bridge. `releaseRenderInputs` deletes
 * what it wrote, and `withNativeRenderInputs` calls it the moment its render has settled, whichever
 * way. Both touch only one folder of the kit's: `tmp/videokit-render-inputs/` on iOS and
 * `cacheDir/videokit-render-inputs/` on Android.
 *
 * A file nobody released - its app killed mid render, or its page reloaded before the render
 * settled, which loses the page that would have released it - is deleted when the plugin next loads,
 * once it is a day old. The plugin loads once per bridge, as the bridge registers it and before the
 * bridge loads its page (iOS `VideoComposerPlugin.load`, Android `VideoComposerPlugin.load`), and a
 * web view reload does not load it again: a reload only resets the bridge it has. In an app with one
 * bridge that is once a launch, so a leftover goes on the first launch a day or more after it was
 * written, and iOS may empty `tmp` sooner while the app is not running. Not sooner than a day,
 * because a bridge can be built again in a process whose render is still reading its inputs - on
 * Android, an Activity made again while the render's foreground service keeps the process - and a
 * day is long past any render.
 *
 * `withNativeRenderInputs`, from `capacitor-video-kit`, is all of this for a whole `ComposeSpec`,
 * and the two calls are public for a host that stages something the spec does not name.
 */

export interface StageRenderInputOptions {
  /**
   * The next bytes of the file, as base64 with no `data:` prefix. Any length; each call is decoded
   * on its own, so a chunk need not end on a multiple of three bytes. `withNativeRenderInputs` sends
   * 1 MiB of bytes per call.
   */
  data: string;
  /**
   * Absent starts a NEW file. Present, the bytes are appended to the file an earlier call answered
   * with, which must be in the render-input folder and still there: a name anywhere else is refused
   * with `invalid_spec`, so this call can never write into a file it did not make, and so is one
   * already released, because a file that lost its first chunk would open as a broken sound.
   */
  uri?: string;
  /**
   * The extension a new file is named with: `wav`, `m4a`. A leading dot is taken as well, and
   * anything but one to sixteen letters and digits after it is refused with `invalid_spec` rather
   * than cleaned, because it becomes part of a path. Checked on every call, used only on the first:
   * the name is settled once the file exists.
   *
   * A name that says what the file holds is the better default rather than a requirement: Android's
   * Media3 reads the content whatever the name, and iOS's `RenderInputs` reads the first bytes and
   * opens a file under a name that says what they are. Absent or empty, the file has no extension.
   */
  extension?: string;
}

export interface StageRenderInputResult {
  /** `file://` of the staged file, the same on every append to it. What the spec names it by. */
  uri: string;
}

export interface ReleaseRenderInputsOptions {
  /**
   * The files [stageRenderInput] answered with. A name outside the render-input folder is ignored,
   * whatever it names, and so is one already gone.
   */
  uris: string[];
}

/* -------------------------------------------------------------------------------------------- */
/* Events                                                                                         */
/* -------------------------------------------------------------------------------------------- */

export interface ComposeProgressEvent {
  jobId: string;
  /** 0..1. */
  progress: number;
}

export type ComposeCompletedEvent = ComposeResult;
export type ComposeFailedEvent = ComposeError;
