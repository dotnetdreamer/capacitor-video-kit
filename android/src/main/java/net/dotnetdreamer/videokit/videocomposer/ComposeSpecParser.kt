package net.dotnetdreamer.videokit.videocomposer

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.floor
import kotlin.math.max

/**
 * `JSONObject` -> [ComposeSpec]. Takes `org.json` rather than Capacitor's `JSObject` (which extends
 * it), so the whole parser runs on the JVM in a unit test with no emulator.
 *
 * The split between "reject" and "clamp" is on purpose. A shape error - a missing clip array, a
 * zero-width output, an overlay that is not a PNG data URL - is a programming error in the caller
 * and fails loudly with the JSON path that broke. A value that is merely out of range - a speed of
 * 8, a negative volume, an opacity of 1.4 - is clamped: a render that comes out slightly different
 * beats a post the customer cannot make.
 */
object ComposeSpecParser {

    /** The renderer draws one blended quad per overlay per frame, so the count is bounded. */
    const val MAX_OVERLAYS = 30

    /**
     * How many video layers a post may hold, the BASE TRACK INCLUDED - so sixteen means the base
     * plus fifteen entries in `tracks`. It is NOT a decoder budget: this parser feeds the export,
     * which composites offline with nothing racing a frame deadline, and the live preview keeps a
     * budget of its own that is a different number in a different file. The ceiling is here only so
     * that an absurd spec meets a readable refusal instead of a device running out of codecs
     * halfway through a render.
     */
    const val MAX_VIDEO_TRACKS = 16

    /**
     * The largest a clip's placement rectangle may be, as a multiple of the output frame. A
     * placement may hang off the frame's edges (see [placementOrNull]), so its SIZE is what has to
     * stop somewhere: a clip on an extra layer is drawn into a texture of its rectangle's own size,
     * and twice a 1080x1920 output is 2160x3840, still inside the 4096 every GL implementation
     * guarantees. The same number as `MAX_PLACEMENT_SIZE` in the TypeScript, which is where a
     * customer's gesture meets it first.
     */
    private const val MAX_PLACEMENT_SIZE = 2f

    /**
     * How much of a placement rectangle has to stay ON the frame, as a fraction of it. The only
     * limit left on where a video may be put: a customer pushing one off an edge is framing the
     * shot, so it stops only where the video would be gone altogether - a rectangle with no part of
     * it on the frame draws nothing at all. The same number as `MIN_ON_FRAME` in the TypeScript.
     */
    private const val MIN_ON_FRAME = 1f / 12f

    private const val PNG_DATA_URL_PREFIX = "data:image/png;base64,"

    fun parse(json: JSONObject): ComposeSpec {
        val jobId = json.nonEmptyString("jobId")
        val batchId = json.nonEmptyString("batchId")
        // `.` or `..`: an id that names no job folder of its own ([JobFolders.batchIdRefusal]).
        if (JobFolders.batchIdRefusal(batchId) != null) throw SpecException("batchId")

        val clipsJson = json.optJSONArray("clips") ?: throw SpecException("clips")
        if (clipsJson.length() == 0) throw SpecException("clips")
        val clips = (0 until clipsJson.length()).map { i ->
            val o = clipsJson.optJSONObject(i) ?: throw SpecException("clips[$i]")
            val clip = parseClip(o, "clips[$i]")
            // Read here and not in parseClip, because only a BASE clip with a clip before it has
            // anything to come from. The first base clip, every layer's clips and every tail are
            // left exactly as they were read, and whatever they carry under this key is not even
            // validated: a key an engine is told to ignore cannot also be a reason to fail a post.
            if (i == 0) clip else clip.copy(transitionIn = parseTransitionIn(o, "clips[$i].transitionIn"))
        }

        val tracksJson = json.optJSONArray("tracks") ?: JSONArray()
        // Refused rather than truncated: a caller asking for four layers believes it is getting
        // four, and a post silently missing one of them is not the post it asked to make. The
        // wording is compared literally by the iOS port tests, so it is one string on both engines
        // down to the plural.
        if (tracksJson.length() > MAX_VIDEO_TRACKS - 1) {
            throw SpecException(
                "tracks",
                "invalid_spec:tracks at most ${MAX_VIDEO_TRACKS - 1} extra video tracks",
            )
        }
        val tracks = (0 until tracksJson.length()).map { i ->
            parseTrack(tracksJson.optJSONObject(i) ?: throw SpecException("tracks[$i]"), i)
        }

        val output = parseOutput(json.optJSONObject("output") ?: throw SpecException("output"))

        val filterJson = json.optJSONArray("filter") ?: JSONArray()
        val filter = (0 until filterJson.length()).mapNotNull { i ->
            parseFilterOp(filterJson.optJSONObject(i) ?: throw SpecException("filter[$i]"), i)
        }

        val overlaysJson = json.optJSONArray("overlays") ?: JSONArray()
        if (overlaysJson.length() > MAX_OVERLAYS) throw SpecException("overlays")
        val overlays = (0 until overlaysJson.length()).map { i ->
            parseOverlay(overlaysJson.optJSONObject(i) ?: throw SpecException("overlays[$i]"), i)
        }

        val audio = parseAudio(json.optJSONObject("audio"))

        // Read last, after everything that was already read before it existed, so a spec that is
        // broken somewhere else reports the same first failure it always did.
        val camera = parseCamera(json.opt("camera"))
        // After the camera, for the same reason, by the tints' rule: exactly three finite numbers,
        // each held to 0..1, and anything else that is there refused as `background`.
        val background = parseTint(json.opt("background"), "background")
        // After the canvas, for the same reason: the people matte the layers behind are drawn under.
        val matte = parseMatte(json.opt("matte"))

        return ComposeSpec(
            jobId = jobId,
            batchId = batchId,
            clips = clips,
            output = output,
            filter = filter,
            overlays = overlays,
            audio = audio,
            posterAtMs = json.optLong("posterAtMs", 0L).coerceAtLeast(0L),
            durationMs = json.optLong("durationMs", 0L).coerceAtLeast(0L),
            tracks = tracks,
            camera = camera,
            background = background,
            matte = matte,
        )
    }

    /**
     * The zoom camera, by the rules `normaliseCamera` in `src/editor/camera.ts` states for every
     * engine, so the web export, iOS and this one draw the same track or refuse the same one.
     *
     * REFUSED, as shape errors: a camera that is not an object, arrays of different lengths, a time
     * that is not a finite number or goes back in time, and more than [CameraView.MAX_CAMERA_KEYS]
     * keys - refused rather than truncated, because a post quietly missing the end of its zoom is
     * not the post the customer made. CLAMPED, as values: the scale to 1..8 and each centre so the
     * view stays on the frame, which is not tidiness but what makes folding the camera into each
     * layer separately equal to one camera over the whole picture (see [CameraView.clamp]). A scale
     * or centre that is not a number falls back to the whole frame, as `clampView` does.
     *
     * ABSENT, which is null: no key, JSON null, no keys at all, and a camera whose every key leaves
     * the frame whole. That last one is the rule that keeps a post with a zoom deleted from paying
     * for it - the plan sees null and builds exactly what it built before zooms existed.
     */
    private fun parseCamera(value: Any?): CameraTrack? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException("camera")
        val atJson = o.opt("atMs")
        if (atJson == null || atJson == JSONObject.NULL) return null
        val at = atJson as? JSONArray ?: throw SpecException("camera.atMs")
        val n = at.length()
        if (n == 0) return null
        val scale = o.opt("scale") as? JSONArray
        val cx = o.opt("cx") as? JSONArray
        val cy = o.opt("cy") as? JSONArray
        if (scale?.length() != n || cx?.length() != n || cy?.length() != n) {
            throw SpecException(
                "camera",
                "invalid_spec:camera atMs, scale, cx and cy must all have the same length",
            )
        }
        if (n > CameraView.MAX_CAMERA_KEYS) {
            throw SpecException("camera", "invalid_spec:camera at most ${CameraView.MAX_CAMERA_KEYS} keys")
        }
        val atMs = DoubleArray(n)
        val scales = DoubleArray(n)
        val xs = DoubleArray(n)
        val ys = DoubleArray(n)
        var moves = false
        for (i in 0 until n) {
            val t = finiteNumber(at.opt(i)) ?: throw SpecException("camera.atMs[$i]")
            if (i > 0 && t < atMs[i - 1]) throw SpecException("camera.atMs[$i]")
            val view = CameraView.clamp(
                finiteNumber(scale.opt(i)) ?: Double.NaN,
                finiteNumber(cx.opt(i)) ?: Double.NaN,
                finiteNumber(cy.opt(i)) ?: Double.NaN,
            )
            if (!CameraView.isIdentity(view)) moves = true
            atMs[i] = t
            scales[i] = view.scale
            xs[i] = view.cx
            ys[i] = view.cy
        }
        return if (moves) CameraTrack(atMs, scales, xs, ys) else null
    }

    /**
     * Takes its JSON path rather than an index because the same reader serves the base track and
     * every extra one: a clip on the second layer is the same kind of thing as a clip on the first,
     * carrying the same trim, speed, sound and framing, and the ONLY difference between the layers
     * is which rectangle of the frame their clips are drawn in. One reader is also one set of error
     * paths, which is one fewer thing for the two native parsers to disagree about.
     */
    private fun parseClip(o: JSONObject, path: String): Clip {
        val key = o.optString("key").takeIf { it.isNotEmpty() } ?: throw SpecException("$path.key")
        val uri = o.optString("uri").takeIf { it.isNotEmpty() } ?: throw SpecException("$path.uri")
        val inMs = o.optLong("inMs", -1L)
        if (inMs < 0L) throw SpecException("$path.inMs")
        val outMs = o.optLong("outMs", -1L)
        if (outMs <= inMs) throw SpecException("$path.outMs")
        // A picture is silent at 1x whatever the rest of the clip says - `ComposeClip.image` - and
        // is made so here, once, so the plan and the builder read the answer off the fields they
        // already read rather than each asking what kind of clip this is.
        val image = o.optBoolean("image", false)
        return Clip(
            key = key,
            uri = uri,
            inMs = inMs,
            outMs = outMs,
            speed = if (image) 1f else o.optDouble("speed", 1.0).toFloat().coerceIn(MIN_SPEED, MAX_SPEED),
            volume = o.optDouble("volume", 1.0).toFloat().coerceIn(0f, 1f),
            muted = image || o.optBoolean("muted", false),
            fit = if (o.optString("fit", "contain") == "cover") Fit.COVER else Fit.CONTAIN,
            crop = o.rectOrNull("crop", "$path.crop"),
            rect = o.placementOrNull("rect", "$path.rect"),
            // Straight after the rectangle it moves - Kotlin evaluates named arguments in the order
            // they are written - which is the order the browser reads them in, so a clip wrong in
            // both is refused for the same one everywhere.
            rectMotion = parseRectMotion(o.opt("rectMotion"), "$path.rectMotion"),
            image = image,
            // Last of the clip's fields, as every parser reads it, so a clip broken somewhere else
            // reports the same first failure it always did.
            focus = parseFocus(o.opt("focus"), "$path.focus"),
            cutout = parseCutout(o.opt("cutout"), "$path.cutout"),
        )
    }

    /**
     * A clip's focus, or null for none - by the rules `ComposeFocus` states for every parser, check for
     * check and in the order of `normaliseComposeFocus` in `src/editor/focus.ts`, the web's reader, so the
     * web export, iOS and this one draw the same focus or refuse the same spec with the same path.
     *
     * REFUSED, as shape errors: a focus that is not an object; a `uri` that is not a non-empty string;
     * an `atMs` that is missing or not an array, has no keys or more than [MAX_FOCUS_KEYS], or holds a
     * time that is not a finite number or goes back - all of `atMs` before anything else; then
     * `subjects` missing or not an array, and each subject in turn - not an object, an id that is not a
     * whole number 1..255 or names a subject a second time, a `focus` that is not an array of `atMs`'s
     * length or holds a value that is not a finite number; and last a `blur`, `mono` or `dim` that is
     * there and is not a finite number. CLAMPED: every focus to 0..1,
     * `blur` to 0..[MAX_FOCUS_BLUR], `mono` and `dim` to 0..1. IGNORED, as the contract has it: every
     * key it does not know, on the focus and on a subject alike. Only a real `true` inverts.
     *
     * ABSENT, which is null: no key, JSON null, and a focus whose blur, mono and dim are all 0 once
     * clamped, which changes nothing - so the plan builds that clip exactly as it built it before
     * focus existed. JSON null for `blur`, `mono` or `dim` is the number left out, as an explicit null
     * is everywhere else in this file.
     */
    private fun parseFocus(value: Any?, path: String): Focus? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val keys = parseSubjectKeys(o, path)
        // A number left out, or sent as null, is 0; one that is there has to be a number.
        fun amount(key: String, max: Double): Float = when (val raw = o.opt(key)) {
            null, JSONObject.NULL -> 0f
            else -> (finiteNumber(raw) ?: throw SpecException("$path.$key")).coerceIn(0.0, max).toFloat()
        }
        val blur = amount("blur", MAX_FOCUS_BLUR)
        val mono = amount("mono", 1.0)
        val dim = amount("dim", 1.0)
        if (blur == 0f && mono == 0f && dim == 0f) return null
        return Focus(
            uri = keys.uri,
            atMs = keys.atMs,
            subjects = keys.subjects,
            blur = blur,
            mono = mono,
            dim = dim,
            invert = o.opt("invert") == true,
        )
    }

    /**
     * What a focus and a matte share - the subject track's `uri`, the `atMs` and the `subjects` - read by
     * the rules [parseFocus] states, check for check and in its order, at [path]. One reader, so a matte is
     * refused for exactly what a focus would be: `ComposeMatte` is shaped as `ComposeFocus` is so that every
     * engine reads the two with the same code.
     */
    private fun parseSubjectKeys(o: JSONObject, path: String): SubjectKeys {
        val uri = (o.opt("uri") as? String)?.takeIf { it.isNotEmpty() } ?: throw SpecException("$path.uri")
        val at = o.opt("atMs") as? JSONArray ?: throw SpecException("$path.atMs")
        val n = at.length()
        if (n == 0 || n > MAX_FOCUS_KEYS) {
            throw SpecException("$path.atMs", "invalid_spec:$path.atMs must have 1 to $MAX_FOCUS_KEYS keys")
        }
        val atMs = ArrayList<Double>(n)
        for (k in 0 until n) {
            val t = finiteNumber(at.opt(k)) ?: throw SpecException("$path.atMs[$k]")
            if (k > 0 && t < atMs[k - 1]) throw SpecException("$path.atMs[$k]")
            atMs += t
        }
        val subjectsJson = o.opt("subjects") as? JSONArray ?: throw SpecException("$path.subjects")
        val named = BooleanArray(MAX_SUBJECT_ID + 1)
        val subjects = (0 until subjectsJson.length()).map { j ->
            val subjectPath = "$path.subjects[$j]"
            val s = subjectsJson.opt(j) as? JSONObject ?: throw SpecException(subjectPath)
            val id = finiteNumber(s.opt("id"))
                ?.takeIf { it == floor(it) && it >= 1.0 && it <= MAX_SUBJECT_ID }
                ?.toInt()
                ?: throw SpecException("$subjectPath.id")
            if (named[id]) throw SpecException("$subjectPath.id")
            named[id] = true
            val values = s.opt("focus") as? JSONArray
            if (values == null || values.length() != n) throw SpecException("$subjectPath.focus")
            val focus = (0 until n).map { k ->
                (finiteNumber(values.opt(k)) ?: throw SpecException("$subjectPath.focus[$k]")).coerceIn(0.0, 1.0)
            }
            FocusSubject(id, focus)
        }
        return SubjectKeys(uri, atMs, subjects)
    }

    /** [parseSubjectKeys]' answer. */
    private class SubjectKeys(val uri: String, val atMs: List<Double>, val subjects: List<FocusSubject>)

    /**
     * The people matte - `ComposeSpec.matte` - or null for none: no key, or JSON null.
     *
     * REFUSED, as shape errors: a matte that is not an object, as `matte`, and then everything a focus is
     * refused for, by [parseSubjectKeys] at `matte.` - a `uri` that is not a non-empty string, an `atMs` with
     * no keys or more than [MAX_FOCUS_KEYS] or a time that is not a finite number or goes back, `subjects`
     * that is not an array, and a subject that is not an object, an id that is not a whole number 1..255 or
     * names a subject twice, or levels that are not an array of `atMs`'s length or hold a value that is not
     * a finite number. CLAMPED: every level to 0..1. IGNORED: every key it does not know, as a focus's are.
     * The times are OUTPUT ms, which nothing here needs to know. A matte nobody is behind is read all the same
     * and let go of by [RenderPlan], which is where each layer's `behind` is read against it.
     */
    private fun parseMatte(value: Any?): Matte? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException("matte")
        val keys = parseSubjectKeys(o, "matte")
        return Matte(uri = keys.uri, atMs = keys.atMs, subjects = keys.subjects)
    }

    /**
     * A clip's cutout, or null for none - by the rules `ComposeCutout` states for every parser, check for
     * check and in the order of `normaliseComposeCutout` in `src/editor/cutout.ts`: `uri`, `soft`,
     * `shift`, `fill`, then the outline's `color` and `width`. REFUSED, as shape errors naming the part:
     * not an object, an empty or missing `uri`, a `soft` or `shift` there and not a finite number, a
     * `fill` not three finite numbers, an `outline` not an object or whose `color` is not three finite
     * numbers or whose `width` is not a finite number. CLAMPED: `soft` to 0..1, `shift` to -1..1, every
     * channel to 0..1, an outline's width to 0..[MAX_CUTOUT_OUTLINE]; one of no width is DROPPED. Keys
     * it does not know are ignored.
     */
    private fun parseCutout(value: Any?, path: String): Cutout? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val uri = (o.opt("uri") as? String)?.takeIf { it.isNotEmpty() } ?: throw SpecException("$path.uri")
        fun amount(key: String, min: Double, max: Double): Float = when (val raw = o.opt(key)) {
            null, JSONObject.NULL -> 0f
            else -> (finiteNumber(raw) ?: throw SpecException("$path.$key")).coerceIn(min, max).toFloat()
        }
        val soft = amount("soft", 0.0, 1.0)
        val shift = amount("shift", -1.0, 1.0)
        fun rgb(raw: Any?, at: String): List<Float> {
            val array = raw as? JSONArray ?: throw SpecException(at)
            if (array.length() != 3) throw SpecException(at)
            return (0 until 3).map { (finiteNumber(array.opt(it)) ?: throw SpecException(at)).coerceIn(0.0, 1.0).toFloat() }
        }
        val fill = o.opt("fill").let { if (it == null || it == JSONObject.NULL) null else rgb(it, "$path.fill") }
        val outline = o.opt("outline").let { raw ->
            if (raw == null || raw == JSONObject.NULL) return@let null
            val line = raw as? JSONObject ?: throw SpecException("$path.outline")
            val color = rgb(line.opt("color"), "$path.outline.color")
            val width = (finiteNumber(line.opt("width")) ?: throw SpecException("$path.outline.width")).coerceIn(0.0, MAX_CUTOUT_OUTLINE)
            if (width > 0.0) CutoutOutline(color, width) else null
        }
        return Cutout(uri, soft, shift, fill, outline)
    }

    /**
     * A clip's moving rectangle, or null when it holds still - `normaliseRectMotion` in
     * layout-motion.ts, check for check and in the same order: the motion an object, then `atMs`, then
     * `x`, `y`, `w` and `h` each an array of `atMs`'s length, then the unknown keys (the
     * alphabetically first is the one named), then the count, then the times, then the values. Every
     * value is CLAMPED - the corner to +-[RectMotion.MAX_OFFSET], each side to 0..[MAX_PLACEMENT_SIZE]
     * - and no strip of it is held on the frame the way a resting placement's is: a picture sliding
     * in from below starts wholly under the bottom edge, and the frame cuts it there.
     */
    private fun parseRectMotion(value: Any?, path: String): RectMotion? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val at = o.opt("atMs") as? JSONArray ?: throw SpecException("$path.atMs")
        val n = at.length()
        val channels = RECT_CHANNELS.map { name ->
            val array = o.opt(name) as? JSONArray
            if (array == null || array.length() != n) throw SpecException("$path.$name")
            array
        }
        firstUnknownKey(o, RECT_MOTION_KEYS)?.let { throw SpecException("$path.$it") }
        if (n == 0 || n > RectMotion.MAX_KEYS) {
            throw SpecException(path, "invalid_spec:$path must have 1 to ${RectMotion.MAX_KEYS} keys")
        }
        val atMs = DoubleArray(n)
        for (i in 0 until n) {
            val t = finiteNumber(at.opt(i)) ?: throw SpecException("$path.atMs[$i]")
            if (i > 0 && t < atMs[i - 1]) throw SpecException("$path.atMs[$i]")
            atMs[i] = t
        }
        val values = RECT_CHANNELS.mapIndexed { c, name ->
            val corner = name == "x" || name == "y"
            val min = if (corner) -RectMotion.MAX_OFFSET else 0.0
            val max = if (corner) RectMotion.MAX_OFFSET else MAX_PLACEMENT_SIZE.toDouble()
            DoubleArray(n) { i -> (finiteNumber(channels[c].opt(i)) ?: throw SpecException("$path.$name[$i]")).coerceIn(min, max) }
        }
        return RectMotion(atMs, values[0], values[1], values[2], values[3])
    }

    /** The four numbers of a moving rectangle, in the order they are checked. */
    private val RECT_CHANNELS = listOf("x", "y", "w", "h")

    private val RECT_MOTION_KEYS = setOf("atMs", "x", "y", "w", "h")

    /**
     * The first key of [o] that is not one of [known] in ALPHABETICAL order, which is the order the
     * browser and iOS name one in: a JSON object's own order is the sender's, and two readers that
     * walk it differently would name different keys for the same spec.
     */
    private fun firstUnknownKey(o: JSONObject, known: Set<String>): String? {
        val keys = o.keys()
        var first: String? = null
        while (keys.hasNext()) {
            val key = keys.next()
            if (key !in known && (first == null || key < first)) first = key
        }
        return first
    }

    /**
     * A base clip's `transitionIn`, or null for a cut.
     *
     * The same split as the rest of the file, drawn through a structure that is mostly numbers.
     * The SHAPE is refused with the path that broke: something that is not an object, a missing
     * kind, a tail that is not a clip, a curve that is not a run of finite numbers or disagrees
     * with the others about how many samples there are, a key nobody defined, a mask shape nobody
     * draws. Those are a caller out of step with this engine, and a transition drawn from a curve
     * it guessed at would be a different transition on every engine. The VALUES are clamped - an
     * alpha of 1.2, a blur of half the frame, a tint past white - because a render that comes out
     * a little different beats a post the customer cannot make.
     *
     * The fields are read in one fixed order, and the first failure is the one reported: `kind`,
     * then `from` (through [parseClip] at its own path, so a broken tail names itself exactly as a
     * broken clip does), then `curves`, then `mask`, then `fromTint` and `toTint`. Inside `curves`
     * the order is `alpha`, `reveal`, then each side's channels in the contract's order followed by
     * that side's unknown keys, then the unknown keys of `curves` itself, and last the check that
     * every curve has the length of the first one present. The browser's reader has to report the
     * same path for the same spec, and a fixed order is the only way two readers do.
     *
     * An explicit JSON null means the field is absent, here as it does for a crop: `transitionIn`,
     * `mask`, either tint and any single curve.
     */
    private fun parseTransitionIn(clip: JSONObject, path: String): Transition? {
        val raw = clip.opt("transitionIn")
        if (raw == null || raw == JSONObject.NULL) return null
        val o = raw as? JSONObject ?: throw SpecException(path)
        // A string and a non-empty one: the kind is only ever logged, but a spec that lost it lost
        // it somewhere, and a number coerced into a name would log a transition that never existed.
        val kind = (o.opt("kind") as? String)?.takeIf { it.isNotEmpty() } ?: throw SpecException("$path.kind")
        val fromJson = o.optJSONObject("from") ?: throw SpecException("$path.from")
        val from = parseClip(fromJson, "$path.from")
        val curves = parseCurves(o.opt("curves"), "$path.curves")
        val mask = parseMask(o.opt("mask"), "$path.mask")
        val fromTint = parseTint(o.opt("fromTint"), "$path.fromTint")
        val toTint = parseTint(o.opt("toTint"), "$path.toTint")
        return Transition(kind, from, mask, fromTint, toTint, curves)
    }

    /**
     * Every curve of a transition, each brought inside its channel's range.
     *
     * An unknown key is refused rather than skipped. The whole point of sending curves is that no
     * engine interprets them, so a channel this engine does not know is a channel it would silently
     * fail to draw while the preview drew it - the one disagreement this format exists to rule out.
     */
    private fun parseCurves(value: Any?, path: String): TransitionCurves {
        val o = value as? JSONObject ?: throw SpecException(path)
        // Every curve read, in the order read, so the length check can name the first one that
        // disagrees - the order the browser's reader has to walk them in too.
        val read = ArrayList<Pair<String, FloatArray>>()
        val alpha = readCurve(o, "alpha", "$path.alpha", 0f, 1f, read)
        val reveal = readCurve(o, "reveal", "$path.reveal", 0f, 1f, read)
        val from = parseSideCurves(o.opt("from"), "$path.from", read)
        val to = parseSideCurves(o.opt("to"), "$path.to", read)
        unknownKey(o, CURVE_KEYS)?.let { throw SpecException("$path.$it") }
        val samples = read.firstOrNull()?.second?.size
        for ((curvePath, curve) in read) {
            if (curve.size != samples) throw SpecException(curvePath)
        }
        return TransitionCurves(alpha, reveal, from, to)
    }

    private fun parseSideCurves(
        value: Any?,
        path: String,
        read: MutableList<Pair<String, FloatArray>>,
    ): TransitionSideCurves? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val side = TransitionSideCurves(
            x = readCurve(o, "x", "$path.x", -MAX_OFFSET, MAX_OFFSET, read),
            y = readCurve(o, "y", "$path.y", -MAX_OFFSET, MAX_OFFSET, read),
            scale = readCurve(o, "scale", "$path.scale", MIN_SIDE_SCALE, MAX_SIDE_SCALE, read),
            rotation = readCurve(o, "rotation", "$path.rotation", -MAX_ROTATION, MAX_ROTATION, read),
            blur = readCurve(o, "blur", "$path.blur", 0f, MAX_FRACTION, read),
            pixelate = readCurve(o, "pixelate", "$path.pixelate", 0f, MAX_FRACTION, read),
            split = readCurve(o, "split", "$path.split", -MAX_FRACTION, MAX_FRACTION, read),
            gain = readCurve(o, "gain", "$path.gain", 0f, MAX_GAIN, read),
            tint = readCurve(o, "tint", "$path.tint", 0f, 1f, read),
        )
        unknownKey(o, SIDE_CHANNELS)?.let { throw SpecException("$path.$it") }
        return side
    }

    /**
     * One curve, or null when the key is absent. Anything else has to be an array of 2 to 121
     * finite NUMBERS: a string that happens to spell one is refused, as the contract's `number[]`
     * refuses it, and the browser's reader has to fail on the same specs. Each sample is then
     * clamped to its channel's range, a double too large for a float included - it becomes an
     * infinity on the way down and the clamp lands it on the bound, where it was headed anyway.
     */
    private fun readCurve(
        o: JSONObject,
        key: String,
        path: String,
        min: Float,
        max: Float,
        read: MutableList<Pair<String, FloatArray>>,
    ): FloatArray? {
        val value = o.opt(key)
        if (value == null || value == JSONObject.NULL) return null
        val array = value as? JSONArray ?: throw SpecException(path)
        if (array.length() < MIN_CURVE_SAMPLES || array.length() > MAX_CURVE_SAMPLES) {
            throw SpecException(path)
        }
        val curve = FloatArray(array.length()) { k ->
            val number = finiteNumber(array.opt(k)) ?: throw SpecException(path)
            number.toFloat().coerceIn(min, max)
        }
        read += path to curve
        return curve
    }

    /**
     * The mask: its shape is the shape error, the only one, and every number is a value that takes
     * its default when it is missing and is clamped when it is out of range - the contract's
     * defaults, so an absent field and the default written out draw the same edge.
     */
    private fun parseMask(value: Any?, path: String): TransitionMask? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val shape = MaskShape.fromWire(o.opt("shape") as? String) ?: throw SpecException("$path.shape")
        // Each number is read as a JSON number or not at all, the way the curves are and the way
        // the iOS reader takes these very fields: `optDouble` would also read the string "30" as a
        // slat count, and a spec that one engine draws with thirty slats and the other with one is
        // the disagreement this format exists to rule out.
        fun number(key: String, fallback: Double): Double = finiteNumber(o.opt(key)) ?: fallback
        // Rounded half up, as `Math.round` rounds, after the clamp so a huge count cannot overflow
        // the conversion to an int.
        val count = floor(number("count", 1.0).coerceIn(1.0, MAX_BLINDS.toDouble()) + 0.5).toInt()
        return TransitionMask(
            shape = shape,
            // Whole turns taken off in double first: sine and cosine do not care, and a float
            // cannot hold a direction of 1e40 degrees at all, let alone the 90 that it is.
            angleDeg = (number("angleDeg", 0.0) % 360.0).toFloat(),
            count = count.coerceIn(1, MAX_BLINDS),
            feather = number("feather", DEFAULT_FEATHER).coerceIn(MIN_FEATHER.toDouble(), MAX_FEATHER.toDouble()).toFloat(),
            // Only a real `true` inverts. `optBoolean` would also read the string "true", which is
            // not the boolean the contract asks for.
            invert = o.opt("invert") == true,
        )
    }

    /** A tint colour: exactly three finite numbers, each clamped to 0..1, or null when absent. */
    private fun parseTint(value: Any?, path: String): FloatArray? {
        if (value == null || value == JSONObject.NULL) return null
        val array = value as? JSONArray ?: throw SpecException(path)
        if (array.length() != 3) throw SpecException(path)
        return FloatArray(3) { k ->
            (finiteNumber(array.opt(k)) ?: throw SpecException(path)).toFloat().coerceIn(0f, 1f)
        }
    }

    /** A finite JSON number, or null for anything else - a string that spells one included. */
    private fun finiteNumber(value: Any?): Double? {
        val number = (value as? Number)?.toDouble() ?: return null
        return if (number.isFinite()) number else null
    }

    /**
     * The first key of [o] that is not one of [known], in the order the object holds them - which on
     * Android is the order they arrived in, which is the order `Object.keys` gives the browser.
     */
    private fun unknownKey(o: JSONObject, known: Set<String>): String? {
        val keys = o.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (key !in known) return key
        }
        return null
    }

    /**
     * The shape errors are the track's own; everything else is a value and is clamped, on the same
     * line the rest of the file draws. A track with no clips is a shape error rather than an empty
     * layer that renders nothing, because JS drops an empty track before it builds the spec, so one
     * arriving here means the caller lost a clip on the way.
     */
    private fun parseTrack(o: JSONObject, i: Int): Track {
        val id = o.optString("id").takeIf { it.isNotEmpty() } ?: throw SpecException("tracks[$i].id")
        val clipsJson = o.optJSONArray("clips")
        if (clipsJson == null || clipsJson.length() == 0) {
            // The id goes in the message because the index alone names nothing the caller can look
            // up: the manifest knows its layers by id, and the id is what failures echo back.
            throw SpecException(
                "tracks[$i].clips",
                "invalid_spec:tracks[$i].clips track '$id' has no clips",
            )
        }
        val clips = (0 until clipsJson.length()).map { j ->
            parseClip(
                clipsJson.optJSONObject(j) ?: throw SpecException("tracks[$i].clips[$j]"),
                "tracks[$i].clips[$j]",
            )
        }
        return Track(
            id = id,
            clips = clips,
            startMs = o.optLong("startMs", 0L).coerceIn(0L, MAX_TIMELINE_MS),
            z = o.optInt("z", i + 1).coerceAtLeast(0),
            opacity = o.optDouble("opacity", 1.0).toFloat().coerceIn(0f, 1f),
        )
    }

    /**
     * Absent stays absent. Every engine's fast path tests for null - a clip that asks for neither
     * field has to take exactly the code it took before the fields existed - so a missing rectangle
     * must NOT quietly become a full-frame one here, however much that would simplify what follows.
     *
     * `optJSONObject` answers null for a key that is missing, for one explicitly set to null and
     * for one holding a number or a string, and every one of those means the same thing to the
     * renderer: the whole frame. That is the one rectangle failure deliberately left as a shrug
     * rather than an error, and the iOS reader shrugs at it on purpose too.
     */
    private fun JSONObject.rectOrNull(key: String, path: String): Rect? =
        optJSONObject(key)?.let { parseRect(it, path) }

    /**
     * The same four numbers through a DIFFERENT clamp, with the angle carried across untouched.
     *
     * Different because a placement is not a crop. A crop is a window on the source frame and there
     * is nothing outside that frame to sample, so [parseRect] pulls one into the unit square; a
     * placement says where the picture is DRAWN, and a customer who drags a video off the side of
     * the canvas means the overhang to be cut off by the output frame. Pulling a placement inside
     * would slide that video back on screen and quietly rearrange the post.
     *
     * What is held is a STRIP of it on the frame, [MIN_ON_FRAME] wide, and nothing else: a video can
     * be pushed until only that strip is showing and no further, which is far enough to frame a shot
     * along an edge and not so far that the picture is gone. The rule is `normalisePlacement`'s in
     * the TypeScript, to the arithmetic: this parser, the iOS one and the browser's reader all have
     * to agree or the same post is a different picture per engine.
     *
     * The angle is read HERE and not in [parseRect], which is why a `rotationDeg` sent on a crop is
     * ignored rather than acted on: turning the region sampled out of the source is a different
     * operation on different pixels, one neither engine performs and the builder never asks for.
     */
    private fun JSONObject.placementOrNull(key: String, path: String): Placement? =
        optJSONObject(key)?.let {
            val box = parsePlacementRect(it, path)
            Placement(box.x, box.y, box.w, box.h, it.rotationDegOrNull())
        }

    /**
     * A placement's four numbers: the shape is a shape error exactly as it is for a crop, and the
     * position is a value and is held so that a strip of the rectangle stays on the frame.
     * [MAX_PLACEMENT_SIZE] is the ceiling on the size, and it is a real limit and not a taste: a
     * clip on an extra layer is drawn into a texture of its rectangle's own size, so an unbounded
     * `w` is an unbounded texture.
     */
    private fun parsePlacementRect(o: JSONObject, path: String): Rect {
        val w = o.finite("w", 0.0)
        if (w <= 0f) throw SpecException("$path.w")
        val h = o.finite("h", 0.0)
        if (h <= 0f) throw SpecException("$path.h")
        val width = w.coerceAtMost(MAX_PLACEMENT_SIZE)
        val height = h.coerceAtMost(MAX_PLACEMENT_SIZE)
        return Rect(
            x = o.finite("x", 0.0).coerceIn(nearEdge(width), farEdge(width)),
            y = o.finite("y", 0.0).coerceIn(nearEdge(height), farEdge(height)),
            w = width,
            h = height,
        )
    }

    /**
     * How far a placement of this size may run in one axis, as its own leading edge: pushed off the
     * near edge, and pushed off the far one. A rectangle SMALLER than [MIN_ON_FRAME] keeps all of
     * itself on the frame, because it cannot leave a twelfth of the frame behind.
     */
    private fun nearEdge(size: Float): Float = minOf(size, MIN_ON_FRAME) - size

    private fun farEdge(size: Float): Float = 1f - minOf(size, MIN_ON_FRAME)

    /**
     * The turn a rectangle stands at, straight off the wire.
     *
     * Absent stays absent, because absent is what the plan tests to leave the rotation out of the
     * transform entirely, and an unreadable or non-finite angle joins it there rather than carrying
     * a NaN into a matrix that would blacken the whole clip. Nothing else is done to it: it is not
     * clamped and not wrapped into a single turn, because 720 is a legal spec and sin and cos
     * reduce it themselves.
     */
    private fun JSONObject.rotationDegOrNull(): Float? {
        if (!has("rotationDeg")) return null
        val deg = optDouble("rotationDeg", Double.NaN)
        if (deg.isNaN()) return null
        val f = deg.toFloat()
        return if (f.isFinite()) f else null
    }

    /**
     * The split this file is built on, applied to a CROP: a rectangle with no area is a shape error
     * and fails loudly, one that hangs off the edge of the source is an out-of-range value and is
     * clamped back inside it. A placement goes through [parsePlacementRect] and is held by its
     * centre instead, because the frame is something a picture is allowed to hang off.
     *
     * Which side of the line each number falls on follows the rest of the file rather than being
     * invented here. `x` and `y` are values like an overlay's `cx`: missing, or unreadable as a
     * number, takes the default and is clamped. `w` and `h` are the shape, like an overlay's `wPx`:
     * every non-numeric reading collapses to the same 0 that fails the test below, so "there is no
     * width" and "the width is not a number" report the same path, which is one error path fewer
     * for the two parsers to disagree about.
     */
    private fun parseRect(o: JSONObject, path: String): Rect {
        val x = o.finite("x", 0.0).coerceIn(0f, 1f)
        val y = o.finite("y", 0.0).coerceIn(0f, 1f)
        val w = o.finite("w", 0.0)
        if (w <= 0f) throw SpecException("$path.w")
        val h = o.finite("h", 0.0)
        if (h <= 0f) throw SpecException("$path.h")
        // The origin first, then each side against whatever room the origin left, so a rectangle
        // that overhangs the right edge keeps its position and loses the overhang rather than
        // sliding back inwards - reversing that would silently move a crop the customer placed.
        // The clamp stops at the four numbers and never reaches an angle: a turned rectangle
        // legitimately puts its corners outside the frame, and the frame is what crops them.
        return Rect(x = x, y = y, w = w.coerceAtMost(1f - x), h = h.coerceAtMost(1f - y))
    }

    private fun parseOutput(o: JSONObject): Output {
        val width = o.optInt("width", 0)
        val height = o.optInt("height", 0)
        if (width <= 0) throw SpecException("output.width")
        if (height <= 0) throw SpecException("output.height")
        val fps = o.optInt("fps", 0)
        if (fps <= 0) throw SpecException("output.fps")
        val videoBitrate = o.optInt("videoBitrate", 0)
        if (videoBitrate <= 0) throw SpecException("output.videoBitrate")
        val audioBitrate = o.optInt("audioBitrate", 0)
        if (audioBitrate <= 0) throw SpecException("output.audioBitrate")
        // H.264 encoders refuse odd dimensions; rounding down is invisible and always safe.
        return Output(
            width and 1.inv(),
            height and 1.inv(),
            fps,
            videoBitrate,
            audioBitrate,
            maxBytes = ceilingOrNull(o.opt("maxBytes")),
        )
    }

    /**
     * `output.maxBytes` as a ceiling in whole bytes, or null for none.
     *
     * Only a finite JSON NUMBER that rounds down to at least one byte is a ceiling. Anything else -
     * absent, null, zero, a negative number, a fraction under one, a string that spells a number -
     * is no ceiling, because that is what the contract says it means (`ComposeOutput.maxBytes`, and
     * `byteCeiling` in edit-manifest.ts, which the web engine reads it with), and it is neither
     * refused as a shape error nor clamped as a value: a host with no ceiling of its own may well
     * write out a 0 or a null it computed, and a ceiling guessed at would stop renders the host
     * never asked to stop. A number is read as a JSON number or not at all, as the mask's fields
     * are: `optDouble` would also read the string "1e8" as a ceiling, and the contract's `number`
     * is not a string.
     *
     * Rounded down, which changes no answer for a ceiling of a byte or more: a file's size is a
     * whole number of bytes, and a whole number is past a ceiling exactly when it is past that
     * ceiling rounded down. The test is made on the ROUNDED number: made before it, `0.5` would
     * pass as positive and come out a ceiling of 0 that fails every render, which the same spec on
     * the web renders with no ceiling at all. iOS's `OutputDTO.ceiling` reads it the same way. A
     * ceiling too large for a Long becomes the largest one, which no file reaches, so it behaves
     * as the no ceiling it effectively is.
     */
    private fun ceilingOrNull(value: Any?): Long? {
        val whole = floor(finiteNumber(value) ?: return null)
        return if (whole >= 1.0) whole.toLong() else null
    }

    private fun parseFilterOp(o: JSONObject, i: Int): FilterOp? = when (val op = o.optString("op")) {
        "brightness" -> FilterOp.Brightness(o.amount(i).coerceAtLeast(0f))
        "contrast" -> FilterOp.Contrast(o.amount(i).coerceAtLeast(0f))
        "saturate" -> FilterOp.Saturate(o.amount(i).coerceAtLeast(0f))
        "sepia" -> FilterOp.Sepia(o.amount(i).coerceIn(0f, 1f))
        "grayscale" -> FilterOp.Grayscale(o.amount(i).coerceIn(0f, 1f))
        "hueRotate" -> FilterOp.HueRotate(o.optDouble("degrees", 0.0).toFloat())
        "tint" -> {
            val rgb = o.optJSONArray("rgb") ?: throw SpecException("filter[$i].rgb")
            if (rgb.length() < 3) throw SpecException("filter[$i].rgb")
            FilterOp.Tint(
                r = rgb.optInt(0).coerceIn(0, 255),
                g = rgb.optInt(1).coerceIn(0, 255),
                b = rgb.optInt(2).coerceIn(0, 255),
                alpha = o.optDouble("alpha", 0.0).toFloat().coerceIn(0f, 1f),
            )
        }
        else -> throw SpecException("filter[$i].op", "invalid_spec:filter[$i].op unknown op '$op'")
    }

    private fun parseOverlay(o: JSONObject, i: Int): Overlay {
        val id = o.optString("id").takeIf { it.isNotEmpty() } ?: throw SpecException("overlays[$i].id")
        val png = o.optString("png")
        if (!png.startsWith(PNG_DATA_URL_PREFIX)) throw SpecException("overlays[$i].png")
        val wPx = o.optInt("wPx", 0)
        val hPx = o.optInt("hPx", 0)
        if (wPx <= 0) throw SpecException("overlays[$i].wPx")
        if (hPx <= 0) throw SpecException("overlays[$i].hPx")
        val startMs = o.optLong("startMs", 0L).coerceIn(0L, MAX_TIMELINE_MS)
        val endMs = o.optLong("endMs", 0L)
        if (endMs <= startMs) throw SpecException("overlays[$i].endMs")
        return Overlay(
            id = id,
            png = png,
            cx = o.optDouble("cx", 0.5).toFloat().coerceIn(0f, 1f),
            cy = o.optDouble("cy", 0.5).toFloat().coerceIn(0f, 1f),
            wPx = wPx,
            hPx = hPx,
            rotationDeg = o.optDouble("rotationDeg", 0.0).toFloat(),
            startMs = startMs,
            endMs = endMs,
            opacity = o.optDouble("opacity", 1.0).toFloat().coerceIn(0f, 1f),
            // Last of the layer's fields, so a layer broken somewhere else reports the same first
            // failure it always did.
            motion = parseOverlayMotion(o.opt("motion"), "overlays[$i].motion"),
            // After the motion, by the same rule. A quad is a key of the layer's and never one of the
            // motion's, which refuses a key it does not know.
            quad = parseOverlayQuad(o.opt("quad"), "overlays[$i].quad"),
            // Only a real `true` puts a layer behind, as only one inverts a focus.
            behind = o.opt("behind") == true,
        )
    }

    /**
     * A layer's quad - `ComposeOverlayQuad`: where its bitmap's corners go on the OUTPUT frame, key by key -
     * or null for a layer placed by its fields and its motion alone.
     *
     * REFUSED, as shape errors with the path that broke, in this order: a quad that is not an object, an
     * `atMs` that is missing or not an array, `corners` that is not an array of eight numbers a key, more
     * than [OverlayQuad.MAX_KEYS] keys, a time that is not a finite number or does not move FORWARD - a
     * tracked surface is in one place at a time - and a corner that is not a finite number. The corners are
     * not clamped: a surface may run off the frame, and the frame cuts it there. IGNORED: every key it does
     * not know.
     *
     * ABSENT, which is null: no key, JSON null, and an `atMs` with no keys, which leaves the layer to its
     * motion - the layer an engine without the `overlayQuad` feature draws.
     */
    private fun parseOverlayQuad(value: Any?, path: String): OverlayQuad? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val times = o.opt("atMs") as? JSONArray ?: throw SpecException("$path.atMs")
        val n = times.length()
        if (n == 0) return null
        val numbers = o.opt("corners") as? JSONArray
        if (numbers == null || numbers.length().toLong() != n.toLong() * OverlayQuad.NUMBERS_PER_KEY) {
            throw SpecException("$path.corners")
        }
        if (n > OverlayQuad.MAX_KEYS) {
            throw SpecException("$path.atMs", "invalid_spec:$path.atMs at most ${OverlayQuad.MAX_KEYS} keys")
        }
        val atMs = DoubleArray(n)
        for (k in 0 until n) {
            val t = finiteNumber(times.opt(k)) ?: throw SpecException("$path.atMs[$k]")
            if (k > 0 && !(t > atMs[k - 1])) throw SpecException("$path.atMs[$k]")
            atMs[k] = t
        }
        val corners = DoubleArray(numbers.length()) { j ->
            finiteNumber(numbers.opt(j)) ?: throw SpecException("$path.corners[$j]")
        }
        return OverlayQuad(atMs, corners)
    }

    /**
     * A layer's motion, by the rules `normaliseOverlayMotion` in `src/editor/motion.ts` states for
     * every engine and in its order, so the web export, iOS and this one draw the same moves or
     * refuse the same spec with the same path.
     *
     * REFUSED, as shape errors: a motion that is not an object, `atMs` that is not an array, a
     * channel that is not an array as long as `atMs` (checked in the contract's order, x, y, scale,
     * rotation, opacity), a key nobody defined - a channel this engine skipped would be a different
     * animation from the preview's - more than [OverlayMotion.MAX_KEYS] keys, and a time that is not
     * a finite number or goes back in time. CLAMPED, as values: every channel to its range, and a
     * value that is not a finite number read as the channel's neutral one, the camera's rule.
     *
     * ABSENT, which is null: no key, JSON null, no `atMs`, an empty one, and a motion in which every
     * channel sits at its neutral value at every key - and a channel that never leaves it is left
     * off, so the per-frame reading does no work for it.
     */
    private fun parseOverlayMotion(value: Any?, path: String): OverlayMotion? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val timesValue = o.opt("atMs")
        if (timesValue == null || timesValue == JSONObject.NULL) return null
        val times = timesValue as? JSONArray ?: throw SpecException("$path.atMs")
        val n = times.length()
        if (n == 0) return null
        val arrays = arrayOfNulls<JSONArray>(MOTION_CHANNELS.size)
        for ((c, channel) in MOTION_CHANNELS.withIndex()) {
            val raw = o.opt(channel.name)
            if (raw == null || raw == JSONObject.NULL) continue
            val array = raw as? JSONArray ?: throw SpecException("$path.${channel.name}")
            if (array.length() != n) throw SpecException("$path.${channel.name}")
            arrays[c] = array
        }
        unknownKey(o, MOTION_KEYS)?.let { throw SpecException("$path.$it") }
        if (n > OverlayMotion.MAX_KEYS) {
            throw SpecException(path, "invalid_spec:$path at most ${OverlayMotion.MAX_KEYS} keys")
        }
        val atMs = DoubleArray(n)
        for (k in 0 until n) {
            val t = finiteNumber(times.opt(k)) ?: throw SpecException("$path.atMs[$k]")
            if (k > 0 && t < atMs[k - 1]) throw SpecException("$path.atMs[$k]")
            atMs[k] = t
        }
        val values = arrayOfNulls<DoubleArray>(MOTION_CHANNELS.size)
        for ((c, channel) in MOTION_CHANNELS.withIndex()) {
            val array = arrays[c] ?: continue
            val read = DoubleArray(n) { k -> finiteNumber(array.opt(k))?.coerceIn(channel.min, channel.max) ?: channel.neutral }
            if (read.any { it != channel.neutral }) values[c] = read
        }
        if (values.all { it == null }) return null
        return OverlayMotion(atMs, values[0], values[1], values[2], values[3], values[4])
    }

    private fun parseAudio(o: JSONObject?): Audio {
        if (o == null) return Audio(originalMuted = false, originalVolume = 1f, music = null, voiceover = emptyList())
        val music = o.optJSONObject("music")?.let { parseMusic(it, "audio.music") }
        val tracksValue = o.opt("musicTracks")
        val musicTracks = if (tracksValue == null || tracksValue == JSONObject.NULL) emptyList() else {
            val tracks = tracksValue as? JSONArray ?: throw SpecException("audio.musicTracks")
            (0 until tracks.length()).map { i ->
                val lane = tracks.optJSONArray(i) ?: throw SpecException("audio.musicTracks[$i]")
                (0 until lane.length()).map { j ->
                    val clip = lane.optJSONObject(j) ?: throw SpecException("audio.musicTracks[$i][$j]")
                    parseMusic(clip, "audio.musicTracks[$i][$j]")
                }
            }
        }
        val voJson = o.optJSONArray("voiceover") ?: JSONArray()
        val voiceover = (0 until voJson.length()).map { i ->
            val v = voJson.optJSONObject(i) ?: throw SpecException("audio.voiceover[$i]")
            val uri = v.optString("uri")
            if (uri.isEmpty()) throw SpecException("audio.voiceover[$i].uri")
            val durationMs = v.optLong("durationMs", 0L)
            if (durationMs <= 0L) throw SpecException("audio.voiceover[$i].durationMs")
            Voiceover(
                uri = uri,
                startMs = v.optLong("startMs", 0L).coerceIn(0L, MAX_TIMELINE_MS),
                durationMs = durationMs,
                volume = v.optDouble("volume", 1.0).toFloat().coerceIn(0f, 1f),
            )
        }
        // Last of the block, so a spec broken anywhere else in it reports the same first failure it
        // always did.
        val effects = parseAudioEffects(o.opt("effects"))
        return Audio(
            originalMuted = o.optBoolean("originalMuted", false),
            originalVolume = o.optDouble("originalVolume", 1.0).toFloat().coerceIn(0f, 1f),
            music = music,
            voiceover = voiceover,
            musicTracks = musicTracks,
            effects = effects,
        )
    }

    /**
     * The audio effect layers, by the rules `normaliseAudioEffectWindows` in
     * `src/editor/audio-effect-windows.ts` states for every engine and in its order, a window at a time,
     * so the web export, iOS and this one play the same windows or refuse the same spec with the same path.
     *
     * REFUSED, as shape errors: `effects` that is there and is not an array, more than
     * [AudioEffectWindow.MAX_WINDOWS] windows, and then each window's own: not an object, a `startMs` or
     * an `endMs` that is missing or not a finite JSON number, an `endMs` not after the start, a `speed`
     * that is there and not finite, an `effect` [parseSoundEffect] refuses, and a key nobody defined
     * (the alphabetically first). Windows over the same time are not refused: they stack, in the order
     * they came. CLAMPED: the start to 0 and up - before `endMs` is checked against it - and the speed
     * to [AudioEffectWindow.MIN_SPEED]..1. Left OUT: a window with no steps and a speed of 1, which
     * would change nothing.
     */
    private fun parseAudioEffects(value: Any?): List<AudioEffectWindow> {
        if (value == null || value == JSONObject.NULL) return emptyList()
        val list = value as? JSONArray ?: throw SpecException("audio.effects")
        if (list.length() > AudioEffectWindow.MAX_WINDOWS) {
            throw SpecException(
                "audio.effects",
                "invalid_spec:audio.effects at most ${AudioEffectWindow.MAX_WINDOWS} windows",
            )
        }
        val kept = ArrayList<AudioEffectWindow>(list.length())
        for (i in 0 until list.length()) {
            val path = "audio.effects[$i]"
            val o = list.opt(i) as? JSONObject ?: throw SpecException(path)
            val startMs = finiteNumber(o.opt("startMs")) ?: throw SpecException("$path.startMs")
            val endMs = finiteNumber(o.opt("endMs")) ?: throw SpecException("$path.endMs")
            val start = max(0.0, startMs)
            if (endMs <= start) throw SpecException("$path.endMs")
            val speed = when (val raw = o.opt("speed")) {
                null, JSONObject.NULL -> 1.0
                else -> (finiteNumber(raw) ?: throw SpecException("$path.speed"))
                    .coerceIn(AudioEffectWindow.MIN_SPEED, 1.0)
            }
            val effect = parseSoundEffect(o.opt("effect"), "$path.effect")
            firstUnknownKey(o, AUDIO_EFFECT_KEYS)?.let { throw SpecException("$path.$it") }
            if (effect == null && speed == 1.0) continue
            kept += AudioEffectWindow(start, endMs, speed, effect)
        }
        return kept
    }

    private fun parseMusic(o: JSONObject, path: String): Music {
        val uri = o.optString("uri")
        if (uri.isEmpty()) throw SpecException("$path.uri")
        val inMs = o.optLong("inMs", 0L).coerceAtLeast(0L)
        val outMs = o.optLong("outMs", 0L)
        if (outMs <= inMs) throw SpecException("$path.outMs")
        // Held to the clips' range, as a clip's own speed is; absent is 1x.
        val speed = o.optDouble("speed", 1.0).toFloat().coerceIn(MIN_SPEED, MAX_SPEED)
        return Music(
            uri = uri,
            startMs = o.optLong("startMs", 0L).coerceIn(0L, MAX_TIMELINE_MS),
            inMs = inMs,
            outMs = outMs,
            volume = o.optDouble("volume", 1.0).toFloat().coerceIn(0f, 1f),
            loop = o.optBoolean("loop", false),
            fadeInMs = o.optLong("fadeInMs", 0L).coerceAtLeast(0L),
            fadeOutMs = o.optLong("fadeOutMs", 0L).coerceAtLeast(0L),
            endMs = o.optLong("endMs", 0L).coerceIn(0L, MAX_TIMELINE_MS),
            phaseMs = o.optLong("phaseMs", 0L),
            speed = speed,
            // Last of the sound's fields that can fail, so a sound broken somewhere else reports the
            // same first failure it always did.
            effect = parseSoundEffect(o.opt("effect"), "$path.effect"),
            // Read as `loop` is, and kept only for a sound off 1x: at 1x a record and a stretch play
            // the same samples, so a sound there is built exactly as one without the key.
            varispeed = speed != 1f && o.optBoolean("varispeed", false),
        )
    }

    /**
     * A sound's effect, by the rules `normaliseSoundEffect` in `src/editor/sound-effects.ts` states for
     * every engine and in its order, so the web export, iOS and this one play the same sound or refuse
     * the same spec with the same path.
     *
     * REFUSED, as shape errors: an effect that is not an object, a `mono` that is not a boolean, `ops`
     * that is there and is not an array, a key nobody defined (the alphabetically first, as iOS and
     * the browser name it), more than [SoundEffect.MAX_OPS] steps, and then each step's own: not an
     * object, an `op` nobody defined, a number it needs that is missing or not a finite JSON number,
     * and a key nobody defined. CLAMPED, as values: every number to its range in [SOUND_OP_FIELDS].
     *
     * ABSENT, which is null: no key, JSON null, and an effect with no steps that does not fold.
     */
    private fun parseSoundEffect(value: Any?, path: String): SoundEffect? {
        if (value == null || value == JSONObject.NULL) return null
        val o = value as? JSONObject ?: throw SpecException(path)
        val mono = when (val raw = o.opt("mono")) {
            null, JSONObject.NULL -> false
            is Boolean -> raw
            else -> throw SpecException("$path.mono")
        }
        val ops = when (val raw = o.opt("ops")) {
            null, JSONObject.NULL -> JSONArray()
            is JSONArray -> raw
            else -> throw SpecException("$path.ops")
        }
        firstUnknownKey(o, SOUND_EFFECT_KEYS)?.let { throw SpecException("$path.$it") }
        if (ops.length() > SoundEffect.MAX_OPS) {
            throw SpecException("$path.ops", "invalid_spec:$path.ops at most ${SoundEffect.MAX_OPS} steps")
        }
        val steps = (0 until ops.length()).map { i -> parseSoundOp(ops.opt(i), "$path.ops[$i]") }
        if (steps.isEmpty() && !mono) return null
        return SoundEffect(mono, steps)
    }

    private fun parseSoundOp(value: Any?, path: String): SoundOp {
        val o = value as? JSONObject ?: throw SpecException(path)
        val name = o.opt("op") as? String
        val fields = SOUND_OP_FIELDS[name] ?: throw SpecException("$path.op")
        // NaN marks an optional number that is not there; every other one is finite by now.
        val read = DoubleArray(fields.size)
        for ((k, field) in fields.withIndex()) {
            val raw = o.opt(field.name)
            if ((raw == null || raw == JSONObject.NULL) && field.optional) {
                read[k] = Double.NaN
                continue
            }
            read[k] = (finiteNumber(raw) ?: throw SpecException("$path.${field.name}")).coerceIn(field.min, field.max)
        }
        firstUnknownKey(o, setOf("op") + fields.map { it.name })?.let { throw SpecException("$path.$it") }
        return when (name) {
            "highpass" -> SoundOp.Highpass(read[0], read[1])
            "lowpass" -> SoundOp.Lowpass(read[0], read[1])
            "peak" -> SoundOp.Peak(read[0], read[1], read[2])
            "drive" -> SoundOp.Drive(read[0], read[1].takeUnless { it.isNaN() })
            "gain" -> SoundOp.Gain(read[0])
            "reverb" -> SoundOp.Reverb(read[0], read[1], read[2], read[3])
            "pitch" -> SoundOp.Pitch(read[0], read[1])
            // Every op is named above. One given numbers in [SOUND_OP_FIELDS] and not a step here is
            // refused as nobody's, rather than read as some other step with its numbers.
            else -> throw SpecException("$path.op")
        }
    }

    private fun JSONObject.nonEmptyString(key: String): String =
        optString(key).takeIf { it.isNotEmpty() } ?: throw SpecException(key)

    /**
     * A number that cannot poison the geometry. `optDouble` already falls back for a missing key
     * and for anything it cannot read as a double; this also folds in the two readings that survive
     * that and would still ruin a matrix - a NaN, and a double so large it becomes an infinity once
     * it is a float. Either one silently blackens a whole clip instead of failing, which is the one
     * outcome worth spending a branch to avoid.
     */
    private fun JSONObject.finite(key: String, fallback: Double): Float {
        val v = optDouble(key, fallback)
        val f = if (v.isNaN()) fallback.toFloat() else v.toFloat()
        return if (f.isInfinite()) fallback.toFloat() else f
    }

    private fun JSONObject.amount(i: Int): Float {
        if (!has("amount")) throw SpecException("filter[$i].amount")
        return optDouble("amount", 1.0).toFloat()
    }

    const val MIN_SPEED = 0.25f
    const val MAX_SPEED = 4.0f

    /** The most keys one focus may carry - `MAX_FOCUS_KEYS`. A spec with more is refused rather than truncated. */
    const val MAX_FOCUS_KEYS = 2000

    /**
     * The most a focus's blur may be, a tenth of the source's shorter side - `MAX_FOCUS_BLUR`: far past
     * anything the editor offers (it stops at 0.03), and only there so a hand-built spec cannot ask for
     * a kernel the size of the frame.
     */
    const val MAX_FOCUS_BLUR = 0.1

    /** The widest outline a cutout may have, a fraction of the source's shorter side - `MAX_CUTOUT_OUTLINE`. */
    const val MAX_CUTOUT_OUTLINE = 0.04

    /** The refinement's window, `2 * R + 1` cells across - `CUTOUT_RADIUS`. */
    const val CUTOUT_RADIUS = 2

    /** The refinement's regularisation, in luma squared - `CUTOUT_EPSILON`. */
    const val CUTOUT_EPSILON = 0.004f

    /** The largest subject id: a track holds one byte a cell, 0 being the background. */
    private const val MAX_SUBJECT_ID = 255

    /*
     * The ranges a transition's numbers are held to. None of them is a taste: each is a bound past
     * which the picture stops meaning anything - a frame moved four frames away is off screen
     * whichever way it went, a blur or a mosaic cell of half the shorter side is already a flat
     * colour, and a gain of ten turns anything that is not black white. They exist so a hand-built
     * spec cannot hand the shader a number that turns into a NaN or a texture lookup nobody can
     * afford, and the browser's reader has to hold them to the same numbers.
     */

    /** Fewest samples a curve can have: its start and its end. */
    const val MIN_CURVE_SAMPLES = 2

    /** Most samples a curve can have. The editor sends 41. */
    const val MAX_CURVE_SAMPLES = 121

    private const val MAX_OFFSET = 4f
    private const val MIN_SIDE_SCALE = 0.01f
    private const val MAX_SIDE_SCALE = 20f
    private const val MAX_ROTATION = 3600f
    private const val MAX_FRACTION = 0.5f
    private const val MAX_GAIN = 10f
    private const val MAX_BLINDS = 64
    private const val DEFAULT_FEATHER = 0.01
    private const val MIN_FEATHER = 0.0005f
    private const val MAX_FEATHER = 0.5f

    private val CURVE_KEYS = setOf("alpha", "reveal", "from", "to")

    /** A motion channel's wire name, the value it holds when absent, and the range it is clamped to. */
    private class MotionChannel(val name: String, val neutral: Double, val min: Double, val max: Double)

    /**
     * An overlay motion's channels in the contract's order, which is also the order they are read
     * and refused in. The ranges are `MOTION_CHANNELS` in motion.ts, the transitions' own bounds.
     */
    private val MOTION_CHANNELS = listOf(
        MotionChannel("x", 0.0, -4.0, 4.0),
        MotionChannel("y", 0.0, -4.0, 4.0),
        MotionChannel("scale", 1.0, 0.0, 20.0),
        MotionChannel("rotation", 0.0, -3600.0, 3600.0),
        MotionChannel("opacity", 1.0, 0.0, 1.0),
    )

    private val MOTION_KEYS = setOf("atMs") + MOTION_CHANNELS.map { it.name }

    /** A number a sound effect's step takes, and the range the parser holds it to. */
    private class SoundOpField(val name: String, val min: Double, val max: Double, val optional: Boolean = false)

    private val SOUND_EFFECT_KEYS = setOf("mono", "ops")

    private val AUDIO_EFFECT_KEYS = setOf("effect", "endMs", "speed", "startMs")

    /**
     * Each step's numbers in the contract's order, which is also the order they are read and refused
     * in. The ranges are `OP_FIELDS` in sound-effects.ts.
     */
    private val SOUND_OP_FIELDS: Map<String?, List<SoundOpField>> = run {
        val hz = SoundOpField("hz", 10.0, 20_000.0)
        val q = SoundOpField("q", 0.1, 10.0)
        mapOf(
            "highpass" to listOf(hz, q),
            "lowpass" to listOf(hz, q),
            "peak" to listOf(hz, q, SoundOpField("db", -24.0, 24.0)),
            "drive" to listOf(SoundOpField("db", 0.0, 40.0), SoundOpField("followMs", 1.0, 10_000.0, optional = true)),
            "gain" to listOf(SoundOpField("db", -40.0, 24.0)),
            "reverb" to listOf(
                SoundOpField("decayMs", 100.0, 20_000.0),
                SoundOpField("dampHz", 10.0, 20_000.0),
                SoundOpField("wet", 0.0, 1.0),
                SoundOpField("dry", 0.0, 1.0),
            ),
            "pitch" to listOf(SoundOpField("semitones", -12.0, 12.0), SoundOpField("formant", -12.0, 12.0)),
        )
    }

    /** A side's channels in the contract's order, which is also the order they are read in. */
    private val SIDE_CHANNELS = linkedSetOf(
        "x", "y", "scale", "rotation", "blur", "pixelate", "split", "gain", "tint",
    )

    /**
     * The largest millisecond this parser will hand on, which is the largest one that still becomes
     * a microsecond. [RenderPlan] works in microseconds and multiplies every millisecond it is given
     * by a thousand; a hand-built spec naming a start above this would wrap that multiplication
     * round to a negative number, and a clamp downstream would then land somewhere meaningless
     * instead of at the end of the post. Clamped here because this is where every other bound in
     * the file lives, and because a value out of range is clamped rather than refused.
     */
    const val MAX_TIMELINE_MS = Long.MAX_VALUE / 1000L
}
