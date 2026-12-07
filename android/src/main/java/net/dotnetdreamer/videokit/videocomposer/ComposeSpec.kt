package net.dotnetdreamer.videokit.videocomposer

/**
 * Kotlin mirror of `definitions.ts`. Deliberately plain data classes with no Android or Media3
 * types in sight: the parser, the timeline maths and the colour maths are all pure, which is what
 * makes them testable on the JVM without Robolectric.
 */

enum class Fit { CONTAIN, COVER }

/**
 * A rectangle in normalised coordinates: 0..1, TOP-LEFT origin, y down - the same system
 * [Overlay.cx] and [Overlay.cy] already use, and the web's.
 *
 * The parser guarantees a CROP that came off the wire is finite and sits inside the source frame:
 * 0 <= x, x + w <= 1, and the same in y. A side can still come out as 0, but only for a rectangle
 * whose origin was clamped onto the far edge, which is a rectangle that was never on the frame in
 * the first place. A [Placement] carries no such promise; see there.
 *
 * A rectangle COMPUTED from one is under no such promise. [RenderPlan.sourceWindow] returns a
 * window that deliberately runs outside 0..1, because the part of the output a letterbox bar covers
 * maps to no part of the source at all.
 */
data class Rect(val x: Float, val y: Float, val w: Float, val h: Float)

/**
 * Where a clip's picture is drawn: a rectangle that may also be TURNED.
 *
 * The four numbers are a [Rect]'s and are FINITE and positive like one, but they do not sit inside
 * the frame and are not meant to. A picture may be drawn off the edge of the output, and a customer
 * who drags a video half off the canvas is asking for exactly that - the frame cuts the overhang
 * off, in this renderer as in the preview. What the parser guarantees instead is that the
 * rectangle keeps a strip of itself on the frame, `MIN_ON_FRAME` wide, and that neither side is
 * larger than `MAX_PLACEMENT_SIZE` of the frame - a layer is drawn into a texture of its
 * rectangle's own size, and an unbounded side would be an unbounded texture.
 *
 * What is new is the angle, and it is the angle [Overlay.rotationDeg]
 * already carries in every respect that matters: CLOCKWISE degrees as CSS `rotate()` means them,
 * about the rectangle's CENTRE, and NOT clamped, because a caller may legitimately send 720 and
 * sin/cos reduce it.
 *
 * Null is upright, which is what every spec written before this field means. It stays null rather
 * than becoming a 0 for the same reason [Clip.crop] stays null: the plan asks this ONCE, when it is
 * built, to decide whether a rotation belongs in the transform at all, and a 0 written here would
 * put a rotation nobody asked for into every one of those specs.
 */
data class Placement(
    val x: Float,
    val y: Float,
    val w: Float,
    val h: Float,
    val rotationDeg: Float?,
) {

    /**
     * The four numbers on their own, for the placement maths, which resolves a rectangle into
     * output pixels and knows nothing about angles. The turn is applied to the RESULT of that, in
     * pixels: applied to these normalised fractions it would shear a square window into a rhombus
     * on any frame that is not square.
     */
    val bounds: Rect get() = Rect(x, y, w, h)
}

data class Clip(
    val key: String,
    val uri: String,
    val inMs: Long,
    val outMs: Long,
    val speed: Float,
    val volume: Float,
    val muted: Boolean,
    val fit: Fit,
    /**
     * The part of the ORIENTED source frame to keep, as a fraction of it. Null is the whole frame,
     * which is what every manifest written before this field existed meant and still means. Applied
     * BEFORE [fit], so [fit] measures the cropped picture and not the original.
     */
    val crop: Rect? = null,
    /**
     * Where the cropped picture is drawn on the output frame, and at what angle. Null is the whole
     * frame upright, and [fit] then letterboxes exactly as it did before this field existed.
     * Present, [fit] applies WITHIN this rectangle: the rectangle is the "frame" as far as contain
     * and cover are concerned.
     *
     * The order every engine agrees on: orient the source, CROP to [crop], fit the result into this
     * rectangle with [fit], TURN that fitted rectangle about its own centre by
     * [Placement.rotationDeg], then the colour matrix, then the overlays. The fit is measured BEFORE
     * the turn, in the upright rectangle, so the picture keeps its size as the customer spins it
     * instead of swelling to fill a growing bounding box.
     *
     * Null is not the same as `Placement(0f, 0f, 1f, 1f, null)` even though the two describe the
     * same picture. Null is what the fast path in [CompositionBuilder] tests for, and that path is
     * the promise that a clip which asks for neither field renders byte for byte as it did before.
     */
    val rect: Placement? = null,
    /**
     * A transition INTO this clip from the one before it on the BASE track. Null is a cut, which
     * is what every spec written before this field says.
     *
     * Only ever set on a base clip that has a clip before it: the parser does not so much as read
     * the key on the first base clip, on a layer's clips or on a [Transition.from], because none of
     * those has an outgoing clip to come from. The plan asks this ONCE per clip, when it is built,
     * and a clip that answers null takes exactly the item it took before transitions existed.
     */
    val transitionIn: Transition? = null,
    /**
     * [uri] is a PICTURE: one frame held for `outMs - inMs`, silent and at 1x, oriented by its EXIF
     * data. The parser holds [speed] at 1 and [muted] on for one, so every rule that reads those two
     * reads the right answer without asking. False is a video, which is every spec written before
     * the field. See `ComposeClip.image` in definitions.ts.
     */
    val image: Boolean = false,
    /**
     * The placement MOVING over output time - a split screen opening as a second video comes on and
     * closing as it goes. Null is a clip that stands where [rect] puts it for as long as it plays,
     * which is every spec written before the field, and the plan asks this ONCE, when it is built.
     *
     * Present, its four numbers replace [rect]'s at every frame and nothing else does: the angle is
     * still [Placement.rotationDeg], and [crop] and [fit] mean what they mean, the fit measured afresh
     * against the moving rectangle. Last in the list so that every clip built before it existed, by
     * name or by position, is built exactly as it was. See `ComposeClip.rectMotion`.
     */
    val rectMotion: RectMotion? = null,
    /**
     * Some of the footage's subjects kept sharp and everything else softened - see [Focus]. Null is
     * the footage as it is, which is every spec written before the key, and the builder asks this
     * ONCE, when it builds the clip's item, so a clip with no focus gets exactly the chain it always
     * had. Last in the list, as the parser reads it last, so every clip built before it existed is
     * built exactly as it was.
     */
    val focus: Focus? = null,
    /**
     * The footage's background taken away - see [Cutout]. Null is the footage as it is, every spec
     * written before the key, and the builder asks this once, when it builds the clip's item. Last in
     * the list, after the focus, as the parser reads it.
     */
    val cutout: Cutout? = null,
)

/**
 * A clip's background taken away - the Kotlin mirror of `ComposeCutout`, whose doc comment in
 * definitions.ts is the NORMATIVE drawing contract; [CutoutEffect] draws it. Lists rather than arrays
 * for [Focus]'s reason: a transition's tail carries the outgoing clip's cutout, and the two clips are
 * compared as data. Every number already holds its clamped value, and an outline of no width never
 * gets this far.
 */
data class Cutout(
    /** The matte track `findMatte` wrote for this clip's source. */
    val uri: String,
    /** 0..1: step 6's softness. */
    val soft: Float,
    /** -1..1: where the edge sits. */
    val shift: Float,
    /** 0..1 RGB behind the subject, or null for see-through. */
    val fill: List<Float>?,
    val outline: CutoutOutline?,
)

/** A cutout's line round its subject: 0..1 RGB, and how far past it the line reaches, a fraction of the source's shorter side. */
data class CutoutOutline(val color: List<Float>, val width: Double)

/**
 * Which of a clip's subjects are in focus over its footage, and what happens to everything else - the
 * Kotlin mirror of `ComposeFocus`, whose doc comment in definitions.ts is the NORMATIVE drawing
 * contract. JS has already resolved which subjects the customer picked and compiled every change of
 * focus into keys, so this engine only reads numbers off them ([SubjectTracks.focusLevels]) and draws
 * the result ([FocusEffect]).
 *
 * Lists, not arrays, and a data class: a transition's tail carries the outgoing clip's focus, and
 * [RenderPlan] decides whether a tail is that clip carried on - and may take a lead from it - by
 * comparing the two clips as data. Arrays compare by identity, which would make every focused tail a
 * stranger to the clip it came from.
 *
 * Every number already holds its clamped value - each focus 0..1, [blur] 0..[ComposeSpecParser.MAX_FOCUS_BLUR],
 * [mono] and [dim] 0..1 - and a focus that would change nothing never gets this far: the parser drops
 * one whose blur, mono and dim are all 0.
 */
data class Focus(
    /** The subject track `findSubjects` wrote for this clip's source; see [SubjectTrack]. */
    val uri: String,
    /** SOURCE milliseconds of the clip's file, never going back; two equal times are a step. */
    val atMs: List<Double>,
    /** The subjects listed. One the track has and this does not list is out of focus throughout. */
    val subjects: List<FocusSubject>,
    /** Gaussian sigma of what is out of focus, a fraction of the oriented source frame's shorter side. */
    val blur: Float,
    /** How far what is out of focus is turned grey, 0..1. */
    val mono: Float = 0f,
    /** How far what is out of focus is darkened, 0..1. */
    val dim: Float = 0f,
    /** The subjects are what is softened, and the rest is kept sharp. */
    val invert: Boolean = false,
)

/** One subject's focus over a clip: its id in the subject track, 1..255, and 0..1 at each of [Focus.atMs]. */
data class FocusSubject(val id: Int, val focus: List<Double>)

/**
 * Where the people are on the OUTPUT frame, for the layers drawn behind them - the Kotlin mirror of
 * `ComposeMatte`, shaped as a [Focus] is so it is read with the code a focus is read with
 * ([FocusKeys], [SubjectTracks.focusLevels], [SubjectTracks.focusMask]). [uri] is a subject track whose
 * grid is the output frame's - not a source's - and whose times are output ms, so it is read at an output
 * frame's own time with no clip's geometry at all. Each listed subject's level, 0..1 at each of [atMs], is
 * how far the picture is put back over the layers behind wherever that subject is.
 *
 * Every level is already held to 0..1 by the parser. A data class of lists, for [Focus]'s reason.
 */
data class Matte(
    /** The output-frame subject track, read and checked by the pre-flight. */
    val uri: String,
    /** OUTPUT milliseconds, never going back; two equal times are a step. */
    val atMs: List<Double>,
    /** The subjects put back, each with its level at every key. One the track has and this does not list stays behind. */
    val subjects: List<FocusSubject>,
)

/**
 * How one base clip gives way to the next: the Kotlin mirror of `ComposeTransition`, whose doc
 * comment in definitions.ts is the NORMATIVE drawing contract every engine implements, word for
 * word. What follows is only what this engine needs to know to read it.
 *
 * The spec arrives LOWERED. The outgoing clip already stops where this one starts, so the base
 * track is the flat sequence it has always been and the post is already the right length; what the
 * outgoing clip gave up is [from], a clip in its own right - the same source, speed, sound and
 * framing, trimmed to its last moments - which is drawn UNDER the incoming clip for its own length,
 * starting where the incoming clip starts. An engine that ignored this field would render a cut
 * and a video of exactly the right length, which is the whole of the back-compatibility story.
 *
 * What the transition LOOKS like is not code here. It is [curves]: every channel it moves, sampled
 * at evenly spaced moments of its window, drawn through the same few operations by every engine.
 * [kind] is the catalogue id and is carried for a log line and nothing else - branching on it would
 * be a second definition of the transition that the preview could disagree with.
 *
 * A plain class and not a data class, because its curves are arrays and a data class would compare
 * them by identity anyway; nothing compares two transitions.
 */
class Transition(
    /** The catalogue id, `dissolve` or `slide-left`. For logs only; never branched on. */
    val kind: String,
    /** The outgoing clip's last moments, drawn under the incoming clip while the window runs. */
    val from: Clip,
    /** The shape the incoming side is revealed through. Null reveals it everywhere at once. */
    val mask: TransitionMask?,
    /** 0..1 RGB the outgoing side's `tint` channel moves towards. Null is black. */
    val fromTint: FloatArray?,
    /** The same for the incoming side. */
    val toTint: FloatArray?,
    val curves: TransitionCurves,
)

/**
 * The mask shapes of the contract, with the names they travel under.
 *
 * The ORDER is part of the drawing: a shape reaches the shader as its ordinal, and the shader's
 * `maskMeasure` tests 0 for linear through 5 for split. A shape added here goes at the end and gets
 * its branch there, or every mask after it draws as its neighbour.
 */
enum class MaskShape(val wire: String) {
    LINEAR("linear"),
    CIRCLE("circle"),
    DIAMOND("diamond"),
    CLOCK("clock"),
    BLINDS("blinds"),
    SPLIT("split"),
    ;

    companion object {
        /** Null for anything that is not one of the six: a shape error, not a value to guess at. */
        fun fromWire(value: String?): MaskShape? = entries.firstOrNull { it.wire == value }
    }
}

/**
 * The shape the incoming side is revealed through - `ComposeTransitionMask`. Every field already
 * holds its default or its clamped value, so the drawing never has to ask what an absent one means.
 */
data class TransitionMask(
    val shape: MaskShape,
    /**
     * The way a linear edge TRAVELS, y down. Not clamped, only brought within one turn of zero,
     * which changes no sine or cosine and keeps a float able to hold it.
     */
    val angleDeg: Float,
    /** `blinds` only: how many slats, 1..64. */
    val count: Int,
    /** Softness of the edge in the shape's own 0..1 units, 0.0005..0.5. */
    val feather: Float,
    val invert: Boolean,
)

/**
 * Every channel a transition moves, each sampled at evenly spaced moments of its window - the
 * first at the start and the last at the end. Every curve present has the same length, 2 to 121
 * samples, which the parser has checked. A null curve holds its neutral value for the whole window.
 */
class TransitionCurves(
    /** How much of the incoming side is drawn, 0..1. Neutral 1. */
    val alpha: FloatArray?,
    /** How far the mask is open, 0..1. Neutral 1. */
    val reveal: FloatArray?,
    val from: TransitionSideCurves?,
    val to: TransitionSideCurves?,
)

/** One side's channels - `ComposeTransitionSideCurves`, with the neutral value each one holds. */
class TransitionSideCurves(
    /** Offset, a fraction of the output width, positive right. Neutral 0. */
    val x: FloatArray?,
    /** Offset, a fraction of the output height, positive down. Neutral 0. */
    val y: FloatArray?,
    /** Size about the frame centre. Neutral 1. */
    val scale: FloatArray?,
    /** Clockwise degrees about the frame centre. Neutral 0. */
    val rotation: FloatArray?,
    /** Gaussian sigma, a fraction of the shorter side. Neutral 0. */
    val blur: FloatArray?,
    /** Mosaic cell, a fraction of the shorter side. Neutral 0. */
    val pixelate: FloatArray?,
    /** Red right and blue left by this fraction of the width. Neutral 0. */
    val split: FloatArray?,
    /** Colour multiplier. Neutral 1. */
    val gain: FloatArray?,
    /** 0..1 towards the side's tint colour. Neutral 0. */
    val tint: FloatArray?,
)

/**
 * One layer of video over [ComposeSpec.clips]. Its own clips are a flat SEQUENCE, exactly like the
 * base track's: they play one after another and never overlap EACH OTHER. Overlap happens BETWEEN
 * tracks, and that is the whole reason a track exists rather than a start time on the clip - a
 * track is one `EditedMediaItemSequence`, and the items in one of those cannot overlap.
 *
 * Where a layer sits on the frame is not a property of the track: it is each clip's own [Clip.rect],
 * which the renderer has drawn since crops existed. A layout preset is a pair of rectangles written
 * onto the clips of the two tracks and nothing else.
 */
data class Track(
    /** Stable id from the manifest; echoed back on a failure alongside the clip key. */
    val id: String,
    /** Never empty: the parser refuses a track with nothing on it. */
    val clips: List<Clip>,
    /** Where this track's first clip lands on the OUTPUT timeline. Before it, the base shows. */
    val startMs: Long,
    /**
     * Higher draws later, so on top. The base track is 0 and ties break on array order. It is the
     * whole of the ordering now that a post may hold fifteen of these: with one layer z was
     * reliably 1 and nothing depended on reading it.
     */
    val z: Int,
    /** 0..1 over the whole track, multiplied into whatever the clip already has. */
    val opacity: Float,
)

data class Output(
    val width: Int,
    val height: Int,
    val fps: Int,
    val videoBitrate: Int,
    val audioBitrate: Int,
    /**
     * The most bytes the finished file may have - `ComposeOutput.maxBytes`, the host's upload
     * ceiling - in whole bytes, or null for no ceiling at all. Null is what every spec written
     * before the field says, and what a host that keeps its videos on the phone goes on saying: a
     * 4K render there may be as large as it comes out. See [SizeCeiling] for how a render is held
     * to one.
     */
    val maxBytes: Long? = null,
)

/**
 * A CSS Filter Effects operation. The renderer never applies these one at a time - they are folded
 * into a single colour matrix - but keeping them as a list is what lets every engine agree on the
 * maths instead of each inventing its own "saturation".
 */
sealed class FilterOp {
    data class Brightness(val amount: Float) : FilterOp()
    data class Contrast(val amount: Float) : FilterOp()
    data class Saturate(val amount: Float) : FilterOp()
    data class Sepia(val amount: Float) : FilterOp()
    data class Grayscale(val amount: Float) : FilterOp()
    data class HueRotate(val degrees: Float) : FilterOp()
    data class Tint(val r: Int, val g: Int, val b: Int, val alpha: Float) : FilterOp()
}

data class Overlay(
    val id: String,
    /** `data:image/png;base64,...`, already at output pixel scale. */
    val png: String,
    /** Centre, 0..1, top-left origin, y down (the web's coordinate system). */
    val cx: Float,
    val cy: Float,
    val wPx: Int,
    val hPx: Int,
    /** Clockwise, as CSS `rotate()` means it. */
    val rotationDeg: Float,
    val startMs: Long,
    val endMs: Long,
    val opacity: Float,
    /**
     * How the layer moves - see [OverlayMotion]. Null, which is what every spec written before layers
     * moved says and what the parser makes of a motion that moves nothing, is the old overlay in full:
     * placed once, by the arithmetic it always was. Last and defaulted, so every overlay built without
     * one is built exactly as it was.
     */
    val motion: OverlayMotion? = null,
    /**
     * The layer drawn in PERSPECTIVE on a flat surface, its corners keyed on the output frame - see
     * [OverlayQuad]. Null, which is every spec written before the key, is a layer placed by the fields
     * above and [motion] alone. Present, the quad is where the bitmap goes and [motion]'s place, size and
     * turn - the quad's best fit, which JS sends for an engine that cannot draw one - are not used; the
     * window, [opacity] and the motion's opacity still are. Last and defaulted, with [behind], so every
     * overlay built without them is built exactly as it was.
     */
    val quad: OverlayQuad? = null,
    /**
     * The layer drawn BEHIND the people in the picture, under [ComposeSpec.matte] - only a real `true` on
     * the wire. Without a matte it means nothing, and [RenderPlan] draws the layer over the picture as
     * always.
     */
    val behind: Boolean = false,
)

data class Music(
    val uri: String,
    val startMs: Long,
    val inMs: Long,
    val outMs: Long,
    val volume: Float,
    val loop: Boolean,
    val fadeInMs: Long,
    val fadeOutMs: Long,
    /**
     * Where the music stops on the OUTPUT timeline; 0 plays it to the end of the video (or once
     * through the trimmed section, when it does not loop).
     */
    val endMs: Long = 0L,
    /** Signed offset into [inMs]..[outMs] at the first playback, wrapping within the section. */
    val phaseMs: Long = 0L,
    /**
     * How fast the section plays, 0.25..4, pitch preserved unless [varispeed] - a clip's
     * [Clip.speed], for a sound. [inMs], [outMs] and [phaseMs] stay places in the FILE, so one pass
     * lasts `(outMs - inMs) / speed` of the output; [startMs], [endMs] and the fades stay places on
     * the output. Last and defaulted, so every sound built without one is the 1x sound it always was.
     */
    val speed: Float = 1f,
    /**
     * What the sound is put through after its speed and before its level and fades - see
     * [SoundEffect]. Null, which is every spec written before sounds had effects and what the parser
     * makes of one that does nothing, is the sound as it is. Last and defaulted, so every sound built
     * without one is built exactly as it was.
     */
    val effect: SoundEffect? = null,
    /**
     * [speed] played as a record plays it, the pitch going with it: a sound at 0.8 is lower as well as
     * slower, where without this every engine keeps the pitch at any speed
     * ([CompositionBuilder.MAINTAIN_PITCH]). Only the samples differ - a pass lasts what [speed] says
     * either way, so nothing about where the sound is heard moves - and the [effect] runs on what the
     * resampling leaves, as it runs on a stretch. The parser keeps it only for a sound off 1x, where it
     * means something. Last and defaulted, so every sound built without one is built exactly as it was.
     */
    val varispeed: Boolean = false,
)

data class Voiceover(
    val uri: String,
    val startMs: Long,
    val durationMs: Long,
    val volume: Float,
)

data class Audio(
    val originalMuted: Boolean,
    val originalVolume: Float,
    val music: Music?,
    val voiceover: List<Voiceover>,
    /** Additional lanes of independently mixed music clips. */
    val musicTracks: List<List<Music>> = emptyList(),
    /**
     * The audio effect layers over the FINISHED mix - see [AudioEffectWindow] - in the order they came,
     * which is the order they stack in: windows may cover the same time, each running on what the ones
     * before it left. Empty, which is every spec written before the key, is the mix as it always was,
     * and [RenderPlan] decides that once. Last and defaulted, so every audio block built without one is
     * built exactly as it was.
     */
    val effects: List<AudioEffectWindow> = emptyList(),
)

data class ComposeSpec(
    val jobId: String,
    val batchId: String,
    /**
     * The BASE track. It always starts at 0 and ITS length is the output's length: a track in
     * [tracks] running past the OUTPUT is cut, and one ending early leaves what is under it showing.
     */
    val clips: List<Clip>,
    /**
     * How long the output runs, when that is MORE than the base track adds up to. 0 - what every
     * spec written before this field said, and what a spec carrying no tail still says - means "as
     * long as the base track".
     *
     * Past the base track's last frame the picture is BLACK, which is not a new kind of frame for
     * this engine to make: a gap item is already how a layer's lead and tail are drawn, and Media3
     * serves one as opaque black. Everything measured against the output - a layer's cut, the music,
     * a voiceover, the poster - is measured against the longer number, and nothing else changes.
     */
    val durationMs: Long = 0L,
    val output: Output,
    val filter: List<FilterOp>,
    val overlays: List<Overlay>,
    val audio: Audio,
    val posterAtMs: Long,
    /**
     * Extra video layers drawn over [clips], bottom to top by [Track.z]. Empty is exactly what
     * every spec written before this field said, and [RenderPlan] decides that ONCE when the plan
     * is built rather than per frame - the same discipline [Clip.crop] and [Clip.rect] ask for, and
     * what keeps a single untouched clip posted without a re-encode at all.
     *
     * At most [ComposeSpecParser.MAX_VIDEO_TRACKS] layers INCLUDING the base; the parser refuses a
     * longer list rather than truncating it. The cap is not a decoder budget - see there for what
     * it is and is not.
     *
     * A track's clips contribute audio exactly as the base track's do, through their own volume and
     * the spec-level [Audio.originalMuted] and [Audio.originalVolume].
     */
    val tracks: List<Track> = emptyList(),
    /**
     * The zoom camera over the output timeline - see [CameraTrack]. Null, which is what every spec
     * written before zooms existed says and what the parser makes of a camera that never magnifies,
     * is the old path in full: [RenderPlan] marks no clip zoomed and the builder adds nothing.
     *
     * It moves every VIDEO layer - base clips, every extra track's clips, both sides of a transition
     * - and nothing else: overlays are composition effects drawn after all of that, so a caption and
     * a sticker stay where the customer put them.
     */
    val camera: CameraTrack? = null,
    /**
     * The canvas, 0..1 RGB - `ComposeSpec.background` - or null for black, which is every spec
     * written before the key. Three channels already held to 0..1 by the parser. Laid under the
     * finished picture by [BackgroundEffect], and under each transition side by [TransitionEffect].
     */
    val background: FloatArray? = null,
    /**
     * Where the people are on the output frame, for the layers drawn behind them - see [Matte]. Null, which
     * is every spec written before the key, is no layer behind anyone; and [RenderPlan] lets go of a matte
     * no layer is behind, which changes no pixel. Last and defaulted, so every spec built without one is
     * built exactly as it was.
     */
    val matte: Matte? = null,
)

/**
 * The same spec with every overlay's PNG data URL emptied, for the copy a job keeps.
 *
 * The data URLs are read exactly once, when the pre-flight decodes them into bitmaps; a relaxed
 * retry reuses those bitmaps and nothing else ever looks at the text again. But a job's plan lives
 * in the process-wide registry for as long as the job does - through the export and up to a day
 * after - and a full-frame image overlay is megabytes of base64, so the plan a job keeps is built
 * from this. Every other field, the overlays' placements and times included, is untouched.
 */
internal fun ComposeSpec.withoutOverlayPixels(): ComposeSpec =
    if (overlays.isEmpty()) this else copy(overlays = overlays.map { it.copy(png = "") })

/** What a `MediaMetadataRetriever` pass told us about one input file. */
data class ProbedInput(
    val durationMs: Long,
    val hasAudio: Boolean,
    val hasVideo: Boolean,
    /**
     * For a picture, the type its bytes decode as - read off the picture itself by [Pictures], not
     * off its name. Media3 decides whether an item is an image by its MIME type, and a picture copied
     * to a render input has no extension to guess one from. Null for a video.
     */
    val imageMimeType: String? = null,
    /**
     * The file's sound as Media3 decodes it - where each frame starts and the encoder's priming - for
     * an AAC sound in an MP4 whose sound some clip plays; null for anything else. See [AudioFrames].
     */
    val audioFrames: AudioFrames? = null,
)

/** Thrown by the parser; the plugin turns it into `invalid_spec:<path>`. */
class SpecException(val path: String, message: String? = null) :
    IllegalArgumentException(message ?: "invalid_spec:$path")
