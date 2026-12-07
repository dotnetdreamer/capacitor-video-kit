package net.dotnetdreamer.videokit.videocomposer

import android.content.Context
import android.graphics.Matrix
import android.media.MediaCodecInfo
import android.net.Uri
import android.os.Build
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.OverlaySettings
import androidx.media3.common.SpeedParameters
import androidx.media3.common.VideoCompositorSettings
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.GainProcessor
import androidx.media3.common.audio.SonicAudioProcessor
import androidx.media3.common.audio.SpeedProvider
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.MatrixTransformation
import androidx.media3.effect.OverlayEffect
import androidx.media3.effect.Presentation
import androidx.media3.effect.StaticOverlaySettings
import androidx.media3.effect.TextureOverlay
import androidx.media3.transformer.AudioEncoderSettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.DefaultMuxer
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import com.google.common.collect.ImmutableList
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max

/**
 * Turns a [RenderPlan] into the Media3 objects that actually do the work.
 *
 * The shape is one video sequence per layer - every extra layer's clips, top layer first, then the
 * base track's - then, when the post has transitions, one more holding the outgoing tail of every
 * one of them under the base, plus an audio-only sequence for each music clip and one for
 * voiceovers, and one of silence when audio effect windows would outlast the sound
 * ([RenderPlan.silenceToEnd]). Concurrent sequences are how Media3 mixes and how it composites,
 * so neither "background music over the clips' own sound" nor "a second video over the first"
 * needs a mixer of ours. Why the base comes after the layers rather than first is written out in
 * [toComposition], where the order is decided.
 *
 * Nothing here is written for a particular NUMBER of layers: the list the plan hands over is what
 * the sequences are built from and what the compositor is indexed by, so fifteen layers take the
 * same code two do.
 */
@OptIn(UnstableApi::class)
object CompositionBuilder {

    /**
     * How many overlays go into one `OverlayEffect`. Media3 allows 15, but that assumes 16 fragment
     * texture units; OpenGL ES 2.0 only guarantees 8, and one of those is the video itself. Seven
     * is the number that is safe on every device, and extra effects simply chain.
     */
    const val OVERLAYS_PER_EFFECT = 7

    /**
     * Pitch is preserved across speed changes, but for a sound that asks to be played as a record
     * ([Music.varispeed]); flipping this also means flipping the other engines.
     */
    const val MAINTAIN_PITCH = true

    /**
     * How long an export may go without writing a sample before Media3 calls it stuck and fails it,
     * as `muxer`. This is the only stall watch Android has, the counterpart of iOS's `StallWatch`.
     *
     * Media3's own default is 10 s on a device and 25 s on an emulator, and a heavy post spends
     * longer than that before its first frame is written: every input of the compositor is set up on
     * the one GL thread first. Dhum Dhum on four videos is nine inputs, and the Android 17 emulator
     * took ~21 s to its first frame (2026-10-08), so four of its five exports there failed that would
     * have finished; a slow phone is the same story against 10 s. Killing a render that would have
     * finished is the worse of the two mistakes, and a minute still ends one that has truly hung.
     */
    const val MAX_DELAY_BETWEEN_SAMPLES_MS = 60_000L

    /**
     * The picture [blankItem] holds between two tails: a PNG of one fully transparent pixel, as a
     * `data:` URI so that it needs no file.
     */
    internal const val BLANK_PICTURE_URI =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII="

    /**
     * The media ID every [blankItem] carries, so that a blank can be told from a tail without its
     * URI, which a JVM test cannot parse. Transformer reads a media ID only to spot its own gaps.
     */
    internal const val BLANK_MEDIA_ID = "videokit-blank"

    fun toComposition(
        plan: RenderPlan,
        /**
         * One per [RenderPlan.overlays], in its order, as the pre-flight decoded them - which is how each
         * is matched to its placement ([splitUnderlay]). Empty draws no layer.
         */
        overlays: List<TimedBitmapOverlay>,
        progressTap: AtomicLong?,
        /**
         * The subject track of every focused clip, by [Focus.uri], as the pre-flight read them; see
         * [FocusEffect]. Empty for a post nobody focused, which is every post before focus existed.
         */
        subjectTracks: Map<String, SubjectTrack> = emptyMap(),
        /** The matte track of every cut-out clip, by [Cutout.uri], as the pre-flight read them; see [CutoutEffect]. */
        matteTracks: Map<String, MatteTrack> = emptyMap(),
    ): Composition {
        val output = plan.spec.output

        val sequences = ArrayList<EditedMediaItemSequence>(
            1 + plan.tracks.size + (if (plan.tails.isEmpty()) 0 else 1) +
                (if (plan.tails.any { !it.clip.removeAudio }) 1 else 0) + plan.extraAudioSequences,
        )
        // The grade is ONE instance for the whole post, handed to every clip on every sequence. It
        // holds nothing but the matrix, and Media3 turns it into a fresh shader program wherever it
        // builds a chain, so sharing it cannot carry anything from one clip or sequence to another;
        // what it buys is that Media3 sees the SAME effect on consecutive clips - see [Geometries]
        // for why that saves rebuilding the whole chain at every cut.
        val grade = plan.colorMatrix?.let { ColorMatrixEffect(it) }
        // The canvas, or null for black - which is what the encoder draws wherever nothing covers the
        // frame, so a post nobody coloured is built with no pass for it at all.
        val background = plan.spec.background?.takeUnless { BackgroundEffect.isBlack(it) }

        // TOP LAYER FIRST and the base LAST, which is the order Media3 1.11.1 actually draws in.
        // DefaultCompositorGlProgram.drawFrame walks its frame list from the END backwards, blending
        // each one over what is already there, and DefaultVideoCompositor.getFramesToComposite puts
        // the PRIMARY input at the head of that list and then appends every other input in
        // ASCENDING input-id order - it walks `inputSources`, a SparseArray, by position, and a
        // SparseArray holds its keys sorted. So the frame list is the sequences in registration
        // order and the blend runs backwards along it: sequence i is drawn OVER sequence i + 1, for
        // as many sequences as there are, which is what makes an ordered list of layers the whole of
        // the stacking. The primary is whichever input registered first, Transformer registers each
        // input under its sequence's index, and Media3 itself assumes sequence 0 gets there first -
        // `maybeComposite` reads the primary's frame out of that list BY the primary's input index,
        // which only lands on the primary when the index is zero. So the first sequence is blended
        // LAST and ends up on top, and an extra layer registered after the base would be painted
        // under the base and never seen at all, the base being opaque and the size of the whole
        // frame. Registering the layers in front of the base is therefore the only arrangement that
        // honours "the extra track is drawn on top".
        //
        // That moves the primary from the base to the top layer, and the primary is also what the
        // output is measured by: the compositor emits one frame per primary frame, stamped with the
        // primary's timestamp, and stops when the primary's stream ends. The base would then decide
        // nothing. `layerSequence` is what makes that safe - EVERY layer sequence is padded with
        // gaps to exactly the base's length, however many there are, so whichever layer is primary
        // runs from 0 to the end of the base and no further. Rule 1 is kept by the padding and rule
        // 3 by the order.
        //
        // The PRICE of that order is the output's cadence, and it is a real limit rather than an
        // oversight. `maybeComposite` emits exactly one frame per primary frame and stamps it with
        // the primary's presentation time, and `getFramesToComposite` gives the secondaries by
        // nearest timestamp, so while an extra layer is on screen the whole post runs at that
        // layer's frame rate and the base is resampled onto it: a 24 fps layer over a 30 fps base
        // holds each base frame a little longer for the length of the overlap. Nothing downstream
        // puts it back. The composited texture goes straight to the encoder's surface carrying that
        // timestamp; `DefaultEncoderFactory` writes MediaFormat's `frame-rate` from the format it
        // is asked to encode, substituting 30 when that format carries no frame rate OR when the
        // device is on its default-frame-rate workaround list, and it is a rate-control hint rather
        // than a resampler. `VideoEncoderSettings` in 1.11.1 has no frame rate field at all,
        // and neither `Composition.Builder` nor `Transformer.Builder` has one either.
        // The only frame rate effect in `androidx.media3.effect` is `FrameDropEffect`, whose two
        // shader programs DROP frames and cannot invent one, so it can cap a cadence and never
        // raise it. And the cadence cannot be handed back to the base, because the primary is the
        // first input registered and the first input registered is the one drawn last: on top and
        // primary are the same thing in 1.11.1, so a layer cannot have one without the other.
        //
        // What is bounded is the other direction. Every clip on every sequence is given
        // `setFrameRate(output.fps)` (see editedClip), which Media3 turns into a per-item decimator
        // in the asset loader, so no source can push the post above the spec's ceiling. The gaps
        // that pad a layer are the one exception: Media3 emits blank frames at a hardcoded 30 fps,
        // which is exactly the 30 every manifest the editor writes asks for, but a spec naming a
        // lower ceiling would still see its gaps run at 30, and there is no way to ask a gap for
        // anything else.
        //
        // The one rate this engine RAISES is a slowed clip's. Media3 retimes a clip below 1x and
        // invents nothing, so 30 fps footage at 0.3x arrives as nine pictures a second; every such
        // clip carries a [SlowMotionEffect] that synthesises the missing frames at the spec's rate
        // inside the clip's own chain, before anything that moves with time is drawn (see
        // editedClip). It lives per input and so works with the compositor rather than against it:
        // a slowed clip on the PRIMARY input gives the compositor a frame to emit at every output
        // instant, and a slowed clip on any other input - the base under a layer, a transition's
        // tail - gives the nearest-timestamp pairing a frame within half an interval of every
        // primary frame, where it used to find one up to a source frame stale. What it cannot do is
        // lend its cadence to a primary that has none: a layer at 1x from 24 fps footage still sets
        // the post's rate while it is on screen, slowed base under it or not.
        //
        // A focused clip's effect is its own - its keys, its track and its place on the timeline - so a
        // new one is made for each, and only for a clip that has a focus; see [Focuses].
        // A cut-out clip's alpha goes on straight where Media3's compositor blends it and premultiplied
        // where it does not; see [CutoutEffect]. Both are decided here, once for the post.
        val focuses = Focuses(subjectTracks, matteTracks, composited = plan.tracks.isNotEmpty() || plan.tails.isNotEmpty())
        val layers = plan.tracks.asReversed()
        for (track in layers) {
            sequences += layerSequence(track, plan.totalUs, output, grade, focuses, plan.camera)
        }
        sequences += videoSequence(
            plan.clips,
            plan.prefixOutUs,
            plan.totalUs - plan.baseUs,
            plan.videoSeqHasAudio,
            output,
            grade,
            focuses,
            plan.tails.associateBy { it.index },
            plan.camera,
            background,
        )
        // The tails go RIGHT AFTER the base, which by the order above draws them UNDER it - the
        // contract's "outgoing side over black, incoming side over that". Registered after it, they
        // are never the primary input either: the primary stays the top layer when there are
        // layers and the base when there are none, so the output keeps the cadence it has today,
        // whatever the blanks between the tails tick at. Their sound follows on a sequence of its own.
        if (plan.tails.isNotEmpty()) {
            sequences += tailSequence(plan.tails, plan.totalUs, output, grade, focuses, plan.camera, background)
            tailSoundSequence(plan.tails, plan.totalUs, output, grade, focuses)?.let { sequences += it }
        }
        plan.music?.let { sequences += musicSequence(it) }
        for (clip in plan.musicTracks) sequences += musicSequence(clip)
        plan.voice?.let { sequences += voiceSequence(it) }
        // After every sound, so silence never sets the mix's format: Media3 takes it from the first
        // sequence with an audio track (`getIndexForPrimarySequence` in TransformerInternal).
        if (plan.silenceToEnd) sequences += silenceSequence(plan.totalUs)

        val compositionEffects = ArrayList<Effect>()
        // A no-op when every item already arrives at the output size, and a safety net when one
        // does not. Its own instance, never one of [Geometries]': Media3 folds this and the clip's
        // Presentation into one matrix list and configures each in turn, and the same instance
        // twice in that list would be configured twice and keep only the second size.
        compositionEffects += Presentation.createForWidthAndHeight(
            output.width,
            output.height,
            Presentation.LAYOUT_SCALE_TO_FIT,
        )
        // The colour itself is applied per clip (see editedClip); this is only the progress tap,
        // and it sits before the overlays like the colour did. An RGB matrix, so Media3 folds it
        // into the Presentation's pass instead of drawing the frame once more - see [ProgressTap].
        progressTap?.let { compositionEffects += ProgressTap(it) }
        // The canvas under the finished picture, after the colour work - the canvas is no picture,
        // and the grade has never touched a bar - and before the overlays, which lie over the canvas
        // as they lie over a picture. See [BackgroundEffect].
        background?.let { compositionEffects += BackgroundEffect(it) }
        // The layers in perspective and the layers behind the people are drawn by a pass of their own,
        // after the canvas and UNDER every other layer - see [LayerUnderlayEffect] - and so are taken out
        // of Media3's batches. Asked once, here: a post with neither builds no such pass and hands Media3
        // every layer, in order, exactly as it always has. The matte's track is the pre-flight's, read
        // with the focuses' (see [VideoComposerPlugin]); a caller that never read it gets its layers behind
        // with nobody put back over them, which the pass's first log line says.
        val (under, over) = splitUnderlay(plan.overlays, overlays)
        if (under.isNotEmpty()) {
            val matte = plan.matte
            compositionEffects += LayerUnderlayEffect(
                layers = under.map { (overlay, placement) -> UnderlayLayer(overlay, placement.quad, placement.behind) },
                matte = matte,
                matteTrack = matte?.let { subjectTracks[it.uri] },
            )
        }
        over.chunked(OVERLAYS_PER_EFFECT).forEach { chunk ->
            compositionEffects += OverlayEffect(ImmutableList.copyOf<TextureOverlay>(chunk))
        }

        // The audio effect layers work on the FINISHED mix, so they are the composition's and no item's
        // (see [AudioEffectWindowsProcessor]); a new one for every call, as a relaxed retry builds the
        // composition again. None without a window, which is the composition Media3 was always handed.
        val audioProcessors: List<AudioProcessor> = if (plan.audioEffects.isEmpty()) {
            ImmutableList.of()
        } else {
            ImmutableList.of(AudioEffectWindowsProcessor(plan.audioEffects))
        }
        val builder = Composition.Builder(sequences)
            .setEffects(Effects(audioProcessors, compositionEffects))
        // Asked once, here, and never per frame: a spec with no extra layers and no transitions gets
        // no compositor settings object at all, which is the composition Media3 has been handed all
        // along. The compositor is given the layers in REGISTRATION order, because the input id it
        // is asked about is the sequence's index in the list above - which is why this takes
        // `layers` and not the plan's own bottom-to-top list, whatever their length. A post with
        // transitions and no layers gets one too, so that the tails' input is drawn only while a
        // tail is playing. Between tails that input is a blank picture (see [tailSequence]), which
        // is transparent and would show nothing anyway; it is hidden all the same, because a gate
        // that costs a comparison per frame is cheaper than reasoning about what that input holds
        // every time the base learns to be transparent somewhere new.
        if (layers.isNotEmpty() || plan.tails.isNotEmpty()) {
            builder.setVideoCompositorSettings(
                LayerCompositor(
                    output,
                    layers,
                    plan.totalUs,
                    plan.tails,
                    plan.camera,
                    // The base's trailing gap is Media3's OPAQUE black, which would sit over the canvas
                    // past the base track's end; hidden, the canvas shows there instead. With no canvas
                    // the black it hides is the black the encoder draws anyway, so it stays shown.
                    baseEndUs = if (background != null && plan.totalUs > plan.baseUs) plan.baseUs else null,
                ),
            )
        }
        if (Build.VERSION.SDK_INT >= 29) {
            // Gallery picks from newer phones are frequently HLG or PQ; without this the export
            // fails outright instead of producing a watchable SDR video.
            builder.setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
        }
        return builder.build()
    }

    /**
     * [overlays] - one per entry of [placements], in its order - split into the layers
     * [LayerUnderlayEffect] draws, each with its placement, and the rest, for Media3's batches, both in
     * the spec's order. A layer with no placement to match it stays Media3's, as every layer was. Generic
     * only so the JVM tests can split something that is not a bitmap.
     */
    internal fun <T> splitUnderlay(
        placements: List<RenderPlan.OverlayPlacement>,
        overlays: List<T>,
    ): Pair<List<Pair<T, RenderPlan.OverlayPlacement>>, List<T>> {
        val under = ArrayList<Pair<T, RenderPlan.OverlayPlacement>>()
        val over = ArrayList<T>(overlays.size)
        for ((i, overlay) in overlays.withIndex()) {
            val placement = placements.getOrNull(i)
            if (placement != null && placement.drawnUnder) under += overlay to placement else over += overlay
        }
        return under to over
    }

    /**
     * A Transformer for [plan]'s output. [bytesWritten] is where the muxer counts the encoded bytes
     * it is handed, for the plugin's poll to hold against the host's size ceiling; with no ceiling
     * nothing is counted, and the export goes through the muxer Transformer picks for itself, by
     * the path every render took before there were ceilings.
     */
    fun newTransformer(
        context: Context,
        plan: RenderPlan,
        relaxEncoder: Boolean,
        bytesWritten: AtomicLong,
    ): Transformer.Builder {
        val output = plan.spec.output
        val videoSettings = if (relaxEncoder) {
            // Second attempt after an encoder refused our request: let the factory choose
            // everything, including the resolution and bitrate it is actually happy with.
            VideoEncoderSettings.DEFAULT
        } else {
            VideoEncoderSettings.Builder()
                .setBitrate(output.videoBitrate)
                .setBitrateMode(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR)
                .setiFrameIntervalSeconds(1f)
                .build()
        }
        val audioSettings = AudioEncoderSettings.Builder()
            .setBitrate(output.audioBitrate)
            .build()

        val encoderFactory = DefaultEncoderFactory.Builder(context)
            .setRequestedVideoEncoderSettings(videoSettings)
            .setRequestedAudioEncoderSettings(audioSettings)
            // Resolves an unsupported size or bitrate before the export starts rather than failing.
            .setEnableFallback(true)
            .build()

        val builder = Transformer.Builder(context)
            .setVideoMimeType(MimeTypes.VIDEO_H264)
            .setAudioMimeType(MimeTypes.AUDIO_AAC)
            .setEncoderFactory(encoderFactory)
            .setMaxDelayBetweenMuxerSamplesMs(MAX_DELAY_BETWEEN_SAMPLES_MS)
            // Transformer must be built, started, polled and cancelled on one Looper thread.
            .setLooper(Looper.getMainLooper())
        // The H.264 profile is deliberately NOT requested: DefaultEncoderFactory ignores a
        // requested profile and picks High itself on API 29+ wherever the encoder offers it.
        if (output.maxBytes != null) {
            // The muxer Transformer uses when given none, counting what it is handed.
            builder.setMuxerFactory(CountingMuxer.Factory(DefaultMuxer.Factory(), bytesWritten))
        }
        return builder
    }

    /* ---------------------------------------------------------------------------------------- */

    /**
     * The BASE track's clips as a sequence, and behind them the TAIL: the stretch of post that runs
     * on past the footage, where the picture is black.
     *
     * The gap is the same `addGap` [layerSequence] pads a layer with, and it draws the same thing -
     * Media3 serves a gap as a 16 x 16 opaque-black bitmap at 30 fps, plus silence for a sequence
     * that declares an audio track. On a LAYER that black has to be hidden behind an alpha gate,
     * because a layer sits over a picture; on the base there is nothing underneath and opaque black
     * is exactly what was asked for.
     *
     * With no tail this is the sequence this engine has always built, through the same two factory
     * methods, so a post nobody has stretched reaches the encoder by the path it always took.
     *
     * A clip that a transition runs INTO is the only one built differently: it draws the incoming
     * side of that transition over its window (see [TransitionEffect]) and its sound fades in over
     * the same window, under the outgoing clip's tail fading out on the sequence below. Every other
     * clip is built exactly as it was before transitions existed, and with no transitions at all
     * [transitionsInto] is empty and so is every difference.
     */
    private fun videoSequence(
        clips: List<RenderPlan.PlannedClip>,
        /** Where each clip starts on the output timeline: the plan's prefix sums. */
        startsUs: LongArray,
        tailUs: Long,
        hasAudio: Boolean,
        output: Output,
        grade: ColorMatrixEffect?,
        focuses: Focuses,
        transitionsInto: Map<Int, RenderPlan.PlannedTail>,
        camera: CameraTrack? = null,
        /** The canvas a transition's incoming side is laid on, or null for black. */
        background: FloatArray? = null,
    ): EditedMediaItemSequence {
        val geometries = Geometries()
        val items = clips.mapIndexed { i, planned ->
            val tail = transitionsInto[i]
            if (tail == null) {
                editedClip(planned, startsUs[i], output, grade, focuses, geometries, camera = camera)
            } else {
                editedClip(
                    planned,
                    startsUs[i],
                    output,
                    grade,
                    focuses,
                    geometries,
                    transition = TransitionEffect(TransitionRole.TO, tail.transition, tail.startUs, tail.durUs, background),
                    fadeInUs = tail.durUs,
                    camera = camera,
                )
            }
        }
        if (tailUs <= 0L) {
            return if (hasAudio) {
                EditedMediaItemSequence.withAudioAndVideoFrom(items)
            } else {
                EditedMediaItemSequence.withVideoFrom(items)
            }
        }
        val trackTypes = if (hasAudio) {
            setOf(C.TRACK_TYPE_AUDIO, C.TRACK_TYPE_VIDEO)
        } else {
            setOf(C.TRACK_TYPE_VIDEO)
        }
        val builder = EditedMediaItemSequence.Builder(trackTypes)
        for (item in items) builder.addItem(item)
        // A gap must have a positive duration or Media3 rejects it, which the branch above ensures.
        builder.addGap(tailUs)
        return builder.build()
    }

    /**
     * One extra layer as a sequence that spans the WHOLE output: a gap, the layer's own clips, then
     * another gap.
     *
     * A clip is a clip, so the items themselves are built exactly as the base track's are - the only
     * thing a layer changes is the frame each clip is drawn into, and the plan decided that already
     * (see [RenderPlan.PlannedClip.frame]). The gaps are what make the layer a layer.
     *
     * The LEADING gap is the track's `startMs`, and it is a gap rather than an alpha gate because
     * `startMs` has to delay the sound as well as the picture. `EditedMediaItemSequence.Builder`'s
     * `addGap` adds an ordinary item with no source, and `SequenceAssetLoader` serves it by feeding
     * the sequence a 16 x 16 opaque-black bitmap at a fixed 30 fps for the gap's duration, plus - if
     * the sequence declares an audio track - a signalled audio gap, which is silence. Frames and
     * silence are exactly what is wanted: the layer's first clip then starts at `startMs` on its own
     * timeline as well as the output's, so the footage on screen matches iOS and the preview, and
     * nothing of the layer is audible before then.
     *
     * The TRAILING gap runs from the layer's last clip to the end of the base. It is there because
     * the first sequence registered is Media3's primary input and the composited video ends when the
     * primary's stream does; padding every layer to the base's length means the layer that ends up
     * primary cannot cut the post short, whichever one it is.
     *
     * The black frames both gaps emit never reach the screen: [LayerCompositor] gives the layer an
     * alpha of 0 outside its clips, so the belt holds even if the braces fail. Rule 4 and rule 1 are
     * the gaps' job, hiding the black is the gate's.
     *
     * That claim only holds while the gate's windows and the clips' own windows are the SAME
     * windows, which is why [editedClip] clips in microseconds. The gate is timed off the plan's
     * placements, so an item clipped to a coarser grid would run out inside a window the gate still
     * calls visible, and the gap waiting behind it would paint its opaque black over the base for
     * the difference.
     *
     * The track types are declared up front rather than through `experimentalSetForceAudioTrack`,
     * which in 1.11.1 asserts that the builder was made with one of the deprecated constructors and
     * throws on this one. Declaring them is also what lets a sequence OPEN with a gap at all, and
     * what tells the gap whether to carry silence: a video-only layer's gap is picture alone.
     *
     * Declaring them is also what keeps the audio MIX format out of the gap's hands. Media3 takes
     * the format the whole mix is done in from the first audio input registered, and now that the
     * layers register ahead of the base that input can be a layer that opens with a gap. What the
     * gap reports is not a half-format: `GapSignalingAssetLoader` hands the sequence a complete
     * 44.1 kHz stereo 16-bit PCM format, which is a format the mixer is happy with and one every
     * other input is resampled into, so the worst of it is a sample rate conversion for a 48 kHz
     * source. The case actually worth worrying about - a silent layer whose gap's silence displaces
     * the base's music - cannot arise, because a silent layer declares TRACK_TYPE_VIDEO alone, the
     * gap produces audio only for a sequence that declared TRACK_TYPE_AUDIO, and a sequence that
     * reports no audio track registers no audio input and so cannot set the mix format. Nor is any
     * of this new: `musicSequence` has always been able to open with a gap, and did set the mix
     * format whenever every clip on the base was muted.
     */
    private fun layerSequence(
        track: RenderPlan.PlannedTrack,
        totalUs: Long,
        output: Output,
        grade: ColorMatrixEffect?,
        focuses: Focuses,
        /**
         * For a clip whose rectangle moves, and only for one the plan marked zoomed: its picture is
         * the whole frame, so it takes the camera in its own chain as a base clip does. Every other
         * layer clip is zoomed by [LayerCompositor] and is never marked, so it gets nothing here.
         */
        camera: CameraTrack? = null,
    ): EditedMediaItemSequence {
        val trackTypes = if (track.hasAudio) {
            setOf(C.TRACK_TYPE_AUDIO, C.TRACK_TYPE_VIDEO)
        } else {
            setOf(C.TRACK_TYPE_VIDEO)
        }
        val builder = EditedMediaItemSequence.Builder(trackTypes)
        if (track.startUs > 0L) builder.addGap(track.startUs)
        val geometries = Geometries()
        for ((i, planned) in track.clips.withIndex()) {
            builder.addItem(editedClip(planned, track.placements[i].startUs, output, grade, focuses, geometries, camera = camera))
        }
        // A gap must have a positive duration or Media3 rejects it, and a layer cut at the base's
        // own end has no room left for one.
        val tailUs = totalUs - track.endUs
        if (tailUs > 0L) builder.addGap(tailUs)
        return builder.build()
    }

    /**
     * Every transition's outgoing side on ONE sequence spanning the whole output: each tail laid at
     * its window, lead first (see [RenderPlan.PlannedTail]), with a BLANK before it for the stretch
     * since the last one closed, and a blank after the last to pad the sequence to the post's length.
     *
     * One sequence is enough because two windows never overlap - each lies inside its own incoming
     * clip (see [RenderPlan.PlannedTail]) - and it is the same trick a layer plays with its start
     * time, for the same reason: a tail has to be seen from its window's first instant, and a blank
     * delays it. Every length comes off the plan's floored numbers - the blanks are the differences
     * between them and each item runs exactly its lead and its window, less any end the next tail
     * borrowed for its own lead ([RenderPlan.PlannedTail.itemEndUs]) - so an item never ends while
     * its gate still calls it open, which is the rule [layerSequence] explains.
     *
     * A blank and not a Media3 gap, because a gap here drew the outgoing side AHEAD of its own
     * window. In 1.11.1 a sequence hands the compositor its frames in textures from one pool
     * (`FinalShaderProgramWrapper`), and `TexturePool.ensureConfigured` deletes and remakes every
     * texture of that pool the moment a frame of another size arrives, the ones the compositor is
     * still holding included. A gap's frames are 16 x 16 and a tail's are the output's size, so every
     * switch between the two remade the pool under frames the compositor held. The wrapper's record
     * of what the compositor holds is a queue of their timestamps, which the remake leaves alone, so
     * from then on each frame the compositor let go of freed a texture that was still waiting in its
     * queue, and the next frame was drawn into it: the waiting frame showed a picture from up to as
     * many frames later as were held at the switches. On the A13 (2026-12-07) the outgoing side of
     * a whip out of a template's frozen frame ran two frames ahead of its window at the first whip
     * and four at the later ones, with black opening between it and the incoming side, and flashes
     * showed black frames - tail frames redrawn from the gap after their item.
     * [blankItem] is drawn at the output's size, as every tail is, so the pool is never remade; the
     * gate hides a blank exactly as it hid a gap. A layer's sequence still uses gaps, and the black
     * last frame [LayerCompositor] hides on a layer is the same remake.
     *
     * Padded to the post's length like a layer, although it is never the primary input. A secondary
     * input that has ended hands the compositor its LAST frame for every output frame that follows,
     * and the last frame of the last tail is stamped inside that tail's window, so the gate would
     * pass it: a frozen picture of an outgoing clip under the rest of the post, showing through the
     * letterbox bars of every clip after it.
     *
     * A tail item is a clip like any other - trimmed, sped, reframed and graded by [editedClip] -
     * with the outgoing side's look drawn over its frames. Picture only: its sound is on
     * [tailSoundSequence], which says why.
     */
    private fun tailSequence(
        tails: List<RenderPlan.PlannedTail>,
        totalUs: Long,
        output: Output,
        grade: ColorMatrixEffect?,
        focuses: Focuses,
        camera: CameraTrack? = null,
        /** The canvas a transition's outgoing side is laid on, or null for black. */
        background: FloatArray? = null,
    ): EditedMediaItemSequence {
        val builder = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_VIDEO))
        val geometries = Geometries()
        var cursorUs = 0L
        for (tail in tails) {
            // Only where there is room: two windows that meet exactly have nothing between them.
            val blankUs = tail.itemStartUs - cursorUs
            if (blankUs > 0L) builder.addItem(blankItem(blankUs, output, geometries))
            builder.addItem(
                editedClip(
                    tail.clip.copy(removeAudio = true),
                    tail.itemStartUs,
                    output,
                    grade,
                    focuses,
                    geometries,
                    transition = TransitionEffect(TransitionRole.FROM, tail.transition, tail.startUs, tail.durUs, background),
                    camera = camera,
                ),
            )
            cursorUs = tail.itemEndUs
        }
        val trailingUs = totalUs - cursorUs
        if (trailingUs > 0L) builder.addItem(blankItem(trailingUs, output, geometries))
        return builder.build()
    }

    /**
     * The sound of every transition's outgoing side, beside [tailSequence]'s pictures: each tail
     * that has sound laid at its picture's place, silent through its lead, where the base is still
     * playing that sound, then fading out across its window, under the incoming clip's sound fading
     * in on the base. A gap stands for every stretch between them, and one after the last pads the
     * sequence to the post's length, as the pictures' sequence is padded. Null when no tail has
     * sound.
     *
     * Apart from the pictures because their sequence opens with a picture, [blankItem], and Media3
     * 1.11.1 cannot open a sequence that carries sound with one. For a first item with no sound of
     * its own, `SequenceAssetLoader.onOutputFormat` asks the export for a silent track's consumer
     * there and then and `checkNotNull`s the answer, and `TransformerInternal` answers null to every
     * sequence but the one whose sound sets the mix until that one has started it - here the base,
     * whose file reports its format long after one pixel has loaded. On the A13 (2026-12-07) two
     * whips between clips with sound failed that way before a frame was drawn, on a bare
     * NullPointerException. A gap is served by `GapSignalingAssetLoader`, which does not need an
     * answer at once - the music opens with one the same way - and a sequence of sound alone has no
     * picture for a gap's size to upset.
     */
    private fun tailSoundSequence(
        tails: List<RenderPlan.PlannedTail>,
        totalUs: Long,
        output: Output,
        grade: ColorMatrixEffect?,
        focuses: Focuses,
    ): EditedMediaItemSequence? {
        if (tails.all { it.clip.removeAudio }) return null
        val builder = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_AUDIO))
        val geometries = Geometries()
        var cursorUs = 0L
        for (tail in tails) {
            // A tail with no sound is silence like the stretches either side of it: the next gap
            // runs on through it.
            if (tail.clip.removeAudio) continue
            val gapUs = tail.itemStartUs - cursorUs
            if (gapUs > 0L) builder.addGap(gapUs)
            builder.addItem(
                editedClip(
                    tail.clip,
                    tail.itemStartUs,
                    output,
                    grade,
                    focuses,
                    geometries,
                    // Over the part of the window the item still plays: all of it, unless the next
                    // tail borrowed its end, and then the fade still reaches silence rather than
                    // stopping on a click at a tenth of the level.
                    fadeOutUs = tail.itemEndUs - tail.startUs,
                    silentUs = tail.leadUs,
                    removeVideo = true,
                ),
            )
            cursorUs = tail.itemEndUs
        }
        // A gap must have a positive duration or Media3 rejects it.
        val trailingUs = totalUs - cursorUs
        if (trailingUs > 0L) builder.addGap(trailingUs)
        return builder.build()
    }

    /**
     * The stretch between two tails on their sequence, [durationUs] long: one transparent pixel held
     * as a picture and drawn at the output's size, so that its frames are the size of every tail's
     * and the sequence's texture pool is never remade - see [tailSequence] for what a remake did.
     *
     * It plays where a gap did and as a gap did. It is a picture item like a clip's, its length to
     * the microsecond and its frames at the output's rate, where a gap's ran at 30 whatever the
     * output's was; the gate hides it, and the sequence it is on carries no sound - a picture cannot
     * open one that does (see [tailSoundSequence]). Transparent besides, so that a frame the gate let
     * through would show nothing. Stretched rather than fitted: one pixel has no shape to keep. Read
     * from its own URI rather than a file, so there is nothing to write or to lose, and Media3 reads
     * it as it reads any picture - its MIME type says it is one, and its loader's data source takes a
     * `data:` URI.
     */
    private fun blankItem(durationUs: Long, output: Output, geometries: Geometries): EditedMediaItem {
        val mediaItem = MediaItem.Builder()
            .setMediaId(BLANK_MEDIA_ID)
            .setUri(Uri.parse(BLANK_PICTURE_URI))
            .setMimeType(MimeTypes.IMAGE_PNG)
            .setImageDurationMs(max(1L, (durationUs + 999L) / 1000L))
            .build()
        return EditedMediaItem.Builder(mediaItem)
            .setDurationUs(durationUs)
            .setFrameRate(output.fps)
            .setEffects(
                Effects(
                    emptyList(),
                    listOf(geometries.presentation(output.width, output.height, Presentation.LAYOUT_STRETCH_TO_FIT)),
                ),
            )
            .build()
    }

    /**
     * One clip as a Media3 item.
     *
     * [transition], [fadeInUs], [fadeOutUs], [silentUs] and [removeVideo] are for a clip a
     * transition touches and nothing else: the incoming side's effect and fade-in on a base clip;
     * the outgoing side's effect on a tail's picture, and its sound, silent for its first
     * [silentUs] and then fading out over [fadeOutUs], as an item with no picture at all. Left at
     * their defaults they change nothing - the effect list and the audio processors are the ones
     * every clip was given before transitions existed.
     *
     * [startUs] is where the item starts on its sequence's timeline, which is the output's. Only a
     * slowed clip reads it, to know the piece of the timeline its synthesised frames may fill - see
     * [SlowMotionEffect].
     */
    private fun editedClip(
        planned: RenderPlan.PlannedClip,
        startUs: Long,
        output: Output,
        grade: ColorMatrixEffect?,
        focuses: Focuses,
        geometries: Geometries,
        transition: TransitionEffect? = null,
        fadeInUs: Long = 0L,
        fadeOutUs: Long = 0L,
        silentUs: Long = 0L,
        camera: CameraTrack? = null,
        removeVideo: Boolean = false,
    ): EditedMediaItem {
        val clip = planned.clip
        val mediaItem = if (clip.image) pictureItem(planned) else MediaItem.Builder()
            .setUri(Uri.parse(clip.uri))
            .setClippingConfiguration(
                MediaItem.ClippingConfiguration.Builder()
                    // Microseconds, because the plan is in microseconds and feeding it through the
                    // millisecond setters means dividing by 1000 first, which FLOORS. (The setters
                    // themselves do not: they multiply back up. The loss is in the conversion.) A
                    // layer clip cut to the room the base has left rarely ends on a whole
                    // millisecond, and the up to 999 us that division drops are up to 3_996 us of
                    // OUTPUT at the slowest speed: the item would run short of the placement the
                    // plan gave it, so the layer sequence would come up short of the base, and
                    // where a trailing gap follows, that gap's opaque black would be composited
                    // over the base while the alpha gate - which is timed off the plan - still said
                    // the clip was visible. Both ends are read off the plan rather than off the
                    // manifest so that the item and the gate measure the same clip with the same
                    // numbers. `ClippingConfiguration` stores only the microseconds and derives its
                    // millisecond fields from them, and `EditedMediaItem.getClippedDuration` reads
                    // the microsecond ones, so this is the resolution the mechanism really has.
                    .setStartPositionUs(planned.inUs)
                    .setEndPositionUs(planned.outUs)
                    .build(),
            )
            .build()

        // A full-volume clip needs no processor at all, unless it fades: a fade is a gain that is
        // not 1, whatever the level it fades to. The ramps are linear and MULTIPLY the level (see
        // RampGainProvider), and they count from the item's own first sample, which is the first
        // instant of the window on both sides of a transition.
        val fades = fadeInUs > 0L || fadeOutUs > 0L || silentUs > 0L
        val audioProcessors: List<AudioProcessor> =
            if (planned.removeAudio || (planned.gain >= 1f && !fades)) {
                emptyList()
            } else if (!fades) {
                listOf(GainProcessor(RampGainProvider(level = planned.gain)))
            } else {
                listOf(
                    GainProcessor(
                        RampGainProvider(
                            level = planned.gain,
                            fadeInUs = fadeInUs,
                            fadeOutStartUs = if (fadeOutUs > 0L) silentUs else C.TIME_UNSET,
                            fadeOutUs = fadeOutUs,
                            silentUntilUs = silentUs,
                        ),
                    ),
                )
            }

        // Which effects do the geometry is decided here rather than per frame. A clip that asks for
        // neither a crop nor a rect gets the Presentation it always got, unchanged, which is the
        // whole of the promise that every manifest written before those fields renders as it did.
        // A clip that asks for either gets [Reframe]'s pair: its source cut to the part its rectangle
        // shows, then put on that rectangle - see RenderPlan.fitBoxes for why it takes two. The frame
        // both of them work against is the clip's own: the output frame on the base track, and the
        // layer's rectangle on any other.
        val geometry: List<Effect> = if (removeVideo) {
            emptyList()
        } else if (planned.reframed) {
            Reframe(clip, planned.frame, planned.rotationGlDeg).let { listOf(it.cut, it.placement) }
        } else {
            listOf(geometries.presentation(planned.frame.width, planned.frame.height, layoutFor(clip.fit)))
        }

        // The colour goes on the picture BEFORE the geometry letterboxes it. Applied to the finished
        // frame, a filter's tint or fade coloured the black bars of every clip that is not 9:16 -
        // brown bars under "Golden", grey ones under a fade - which the customer never asked for.
        // A colour matrix commutes with the geometry's scaling, so the picture itself is unchanged,
        // and the bars a crop or a rect leaves are bars like any other: they stay black.
        //
        // A transition's side goes AFTER the geometry, so that it is handed the clip's finished
        // output frame - picture and bars together - which is what the contract moves, blurs and
        // tints as one piece. Before the geometry it would move the picture inside bars that stood
        // still.
        //
        // The zoom camera goes straight after the geometry, and that position is the whole of why a
        // zoom stays sharp. Two `MatrixTransformation`s in a row are merged by Media3 into ONE
        // shader pass that draws the source-resolution texture through the product of the two
        // matrices, so a 2x zoom into a 1080p recording posted at 720p samples the recording, not a
        // 720p picture of it blown up. And it goes BEFORE the transition's side, because the
        // contract has each side be its clip's whole frame as seen through the camera, with the
        // transition's move, blur and mask then acting in output pixels as they always have. A
        // clip the plan did not mark zoomed - every clip of a post with no camera - gets nothing.
        //
        // A SLOWED clip's frame synthesis goes between the grade and the geometry, and every other
        // position is wrong for a reason. It has to come after the speed change, which it does
        // wherever it goes: the speed is the source's own retimed samples, not an effect, so every
        // frame reaching the chain is already stamped on the output timeline. It has to come before
        // the camera and the transition's side, which read the frame's timestamp and so have to be
        // handed every synthesised instant to move on every one. It cannot sit between the geometry
        // and the camera, because that would split the one pass the zoom's sharpness depends on (the
        // paragraph above). And after the grade rather than before it, so the grade is drawn once per
        // SOURCE frame instead of once per output frame; a colour matrix and the weighted mix of two
        // frames commute but for the clamp, which a mix of two clamped colours never leaves, and the
        // motion between them is found in the graded picture, as the web engine finds it (see
        // SlowMotionEffect). A clip at 1x or faster, and
        // every picture, gets nothing, and its list is the one it always had.
        //
        // A FOCUSED clip's focus goes first of all, ahead of the grade: the contract makes it the first
        // thing done to the oriented source frame, so the grade, the geometry, slow motion, the camera
        // and a transition's side all take the focused picture for the footage, and its grey and dark
        // come before the post's colour as they do on the web. Ahead of slow motion it also gives the
        // frames made between two source frames the first of the contract's two answers: each source
        // frame focused at its own source time, then the frame between them made. A new instance per
        // clip - its keys and its place on the timeline are its own - so Media3 rebuilds the chain at a
        // focused clip's cuts, and at nobody else's: a clip with no focus gets nothing here.
        // A CUT-OUT clip's cutout goes after the grade and after slow motion: the contract has the
        // cutout's guide be the graded picture, and the flow interpolator draws an opaque frame, so a
        // frame it makes is cut out at its own source time. Before the geometry, which carries the alpha
        // on. Premultiplied ahead of a transition's side, whose `over()` reads it so.
        //
        // A clip that is sound alone gets none of them: there is no picture to draw them on.
        val videoEffects: List<Effect> = if (removeVideo) {
            emptyList()
        } else {
            listOfNotNull(
                focuses.effectFor(planned, startUs),
                grade,
                if (planned.slowed) SlowMotionEffect(startUs, startUs + planned.outDurUs, output.fps) else null,
                focuses.cutoutFor(planned, startUs, throughTransition = transition != null),
            ) + geometry + listOfNotNull(
                camera?.takeIf { planned.zoomed }?.let { CameraTransformation(it) },
                transition,
            )
        }

        val builder = EditedMediaItem.Builder(mediaItem)
            .setRemoveAudio(planned.removeAudio)
            .setRemoveVideo(removeVideo)
            // A MAXIMUM, not a target: 60 fps sources and speed-ups are decimated to this. Media3
            // turns it into one frame interval in the asset loader's video renderer and drops any
            // decoded frame that arrives inside it, and the speed change has already been applied
            // to the sample timestamps by then, so a 4x clip is capped here like any other source.
            // That renderer is AHEAD of every effect, which is what lets a slowed clip keep it: it
            // still caps a fast source before [SlowMotionEffect] sees a frame, and it can never drop
            // one of the frames that effect makes. Nothing in Media3 itself raises a rate - see the
            // compositor note in toComposition for what that leaves to this engine.
            .setFrameRate(output.fps)
            .setEffects(Effects(audioProcessors, videoEffects))

        if (clip.image) {
            // A picture's length to the microsecond, which is the resolution the plan and the gates
            // count in - see [pictureItem] for why the item's own millisecond one is not enough. For
            // an image the frame rate above is not a ceiling but the rate the still is emitted at.
            builder.setDurationUs(pictureDurationUs(planned))
        } else if (clip.speed != 1f) {
            // Transformer retimes the video in the SOURCE - `ExoPlayerAssetLoader` wraps the item's
            // media source in a `SpeedChangingMediaSource`, so the samples are stamped post-speed
            // before they are even decoded - and inserts the speed change as the first audio
            // processor of the item. So our gain runs on post-speed audio, and every video effect,
            // the decimator ahead of them included, sees post-speed timestamps. Passing a
            // SpeedChangeEffect alongside this throws, so none is.
            builder.setSpeed(SpeedParameters(ConstantSpeedProvider(clip.speed), MAINTAIN_PITCH))
        }
        return builder.build()
    }

    /**
     * A picture as a Media3 image item: no clipping, no speed, one frame held for its length.
     *
     * Media3 takes an item for an image when its MIME type is one - read off the item, or guessed
     * from the content resolver or the file's extension - AND it has an image duration. The type is
     * set from the probe, which read it off the picture's own bytes, so a render input copied with no
     * extension is still a picture. The duration here is whole milliseconds because that is all
     * `setImageDurationMs` takes; it only has to be set for Media3 to treat the item as an image,
     * and [editedClip] then overrides it with the exact length in microseconds. The plan's cuts - a
     * layer cut to the room left, a transition tail's lead - land on any microsecond, and an item a
     * fraction of a millisecond short of its placement lets the gap behind it through, which is an
     * opaque black frame the alpha gate still calls visible.
     *
     * The frame comes out upright: Media3's bitmap loader applies the EXIF rotation, and caps the
     * decode at the largest texture it can upload.
     */
    private fun pictureItem(planned: RenderPlan.PlannedClip): MediaItem {
        val builder = MediaItem.Builder()
            .setUri(Uri.parse(planned.clip.uri))
            .setImageDurationMs(max(1L, (pictureDurationUs(planned) + 999L) / 1000L))
        planned.imageMimeType?.let { builder.setMimeType(it) }
        return builder.build()
    }

    /** How long a picture item runs: its whole trim, which the parser has already put at 1x. */
    private fun pictureDurationUs(planned: RenderPlan.PlannedClip): Long =
        max(1L, planned.outUs - planned.inUs)

    /**
     * Music as explicit repetitions rather than a looping sequence: looping repeats the whole
     * sequence including its leading gap, and a non-looping audio sequence longer than the video
     * would extend the composition. Clipping the last repetition to the exact remaining time avoids
     * both.
     *
     * Each pass is decoded to [RenderPlan.MusicItem.decodeEndUs] and held to exactly its own piece
     * of the timeline by an [ExactLengthAudioProcessor], FIRST among its processors, so the passes
     * join on the sample and the fade after it is handed the samples that actually play. Clipped at
     * its own end instead, every pass of an AAC sound lost its last frame to the file's priming and
     * Media3 played silence in its place: a tick at every seam (see `planMusic` in [RenderPlan]).
     */
    private fun musicSequence(plan: RenderPlan.MusicPlan): EditedMediaItemSequence {
        val builder = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_AUDIO))
        if (plan.leadGapUs > 0L) builder.addGap(plan.leadGapUs)
        for (item in plan.items) {
            // Its length on the output, which for sped-up music is not the stretch of file it plays.
            val length = ExactLengthAudioProcessor(item.atUs, item.atUs + item.lengthUs)
            builder.addItem(audioItem(plan.uri, item.inUs, item.decodeEndUs, item.gain, length, item.speed, item.effect, item.varispeed))
        }
        return builder.build()
    }

    /**
     * Silence the length of the post, under a mix whose sound would stop before its audio effect
     * windows have done ([RenderPlan.silenceToEnd]): one gap on a sequence that declares audio, which
     * Media3 serves as silence generated from 0 (`AudioGraphInput` starts a silent item at 0), as it
     * serves a music sequence's lead. The mixer ends at the end of its longest input, so this one
     * carries the mix, and the windows on it, to the end of the post.
     */
    private fun silenceSequence(totalUs: Long): EditedMediaItemSequence =
        EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_AUDIO)).addGap(totalUs).build()

    private fun voiceSequence(plan: RenderPlan.VoicePlan): EditedMediaItemSequence {
        val builder = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_AUDIO))
        for (item in plan.items) {
            if (item.gapBeforeUs > 0L) builder.addGap(item.gapBeforeUs)
            builder.addItem(
                audioItem(item.uri, 0L, item.clipEndUs, RampGainProvider(level = item.level)),
            )
        }
        return builder.build()
    }

    /**
     * An audio-only item: [startUs]..[endUs] of the file, [endUs] being [C.TIME_END_OF_SOURCE] for
     * no clip at the end at all, which is not the same thing as a clip at the file's own length -
     * see `planMusic` in [RenderPlan]. [length], when there is one, goes ahead of the gain.
     *
     * At a [speed] other than 1x the FIRST processor is Media3's Sonic time-stretch at that speed and
     * the file's own pitch, so [length] and the gain are handed sped-up sound and count in output time,
     * which is what the plan gave them - and Sonic reports the sped-up length onwards, which is what
     * Media3 stamps the next pass by. Not `setSpeed`, which a sped-up clip uses ([editedClip]) and
     * which puts the same kind of processor in the same place: `EditedMediaItem` refuses it beside any
     * processor that changes an item's length (`TransformerUtil.containsSpeedChangingEffects`, an
     * `IllegalStateException` at `build()`), and [length] is one - it is what holds a pass to its
     * length on the sample, so a loop's seams join. Measured on the A13 on 2026-10-06.
     *
     * A [varispeed] sound has the same processor in the same place, resampling instead of stretching
     * ([timeStretch]), and is the same length on the output, so nothing after it can tell.
     *
     * An [effect] comes next, after the stretch and ahead of [length] and the gain, so it treats the
     * sound as it plays and the level and the fades take down what it made ([SoundEffectProcessor]).
     */
    private fun audioItem(
        uri: String,
        startUs: Long,
        endUs: Long,
        gain: RampGainProvider,
        length: ExactLengthAudioProcessor? = null,
        speed: Float = 1f,
        effect: SoundEffect? = null,
        varispeed: Boolean = false,
    ): EditedMediaItem {
        val mediaItem = MediaItem.Builder()
            .setUri(Uri.parse(uri))
            .setClippingConfiguration(
                MediaItem.ClippingConfiguration.Builder()
                    // Microseconds, so repetitions total exactly the remaining video time instead
                    // of drifting by up to a millisecond each.
                    .setStartPositionUs(startUs)
                    .setEndPositionUs(endUs)
                    .build(),
            )
            .build()
        val processors: List<AudioProcessor> = listOfNotNull(
            if (speed != 1f) timeStretch(speed, varispeed) else null,
            effect?.let { SoundEffectProcessor(it) },
            length,
            if (gain.isNoOp()) null else GainProcessor(gain),
        )
        return EditedMediaItem.Builder(mediaItem)
            .setRemoveVideo(true)
            .setEffects(Effects(processors, ImmutableList.of()))
            .build()
    }

    /**
     * Sound played [speed] times as fast at its own pitch: Sonic with only its speed set, its pitch
     * left at 1. [MAINTAIN_PITCH] is the rule every engine keeps, and what a clip's `setSpeed` asks for.
     *
     * A [varispeed] sound ([Music.varispeed]) is played as a record plays it instead, its speed and
     * its pitch set alike, which leaves Sonic nothing to do but resample. Media3 1.11.1's
     * `Sonic.processStreamInput` (the sources jar, and `javap -c` on the class in the AAR) works out
     * `s = speed / pitch` - an `fdiv` of two equal floats, so exactly 1 - and runs its pitch-period
     * stretch, `changeSpeed`, only when `s` is off 1 by more than 0.00001: otherwise the input is
     * copied straight through. Then `r = rate * pitch`, the rate being 1 with no output rate set, goes
     * to `adjustRate`, which interpolates each new sample linearly between two old ones. At 0.5 that
     * is twice the samples an octave down, and the processor reports the length onward by the speed,
     * as it does a stretch's (`getPlayoutDuration`), so [ExactLengthAudioProcessor] holds the pass to
     * the plan's length as it holds a stretched one.
     */
    private fun timeStretch(speed: Float, varispeed: Boolean): SonicAudioProcessor {
        if (varispeed) return SonicAudioProcessor().apply { setSpeed(speed); setPitch(speed) }
        check(MAINTAIN_PITCH) { "music keeps its pitch only while clips do" }
        return SonicAudioProcessor().apply { setSpeed(speed) }
    }

    /**
     * The subject tracks the pre-flight read, and the [FocusEffect] each focused clip's item is given.
     *
     * Every clip that names a track had it read and every frame decoded before the render started (see
     * `VideoComposerPlugin.preflightAndStart`), so a track missing here is a caller that built a
     * composition without the pre-flight: refused at once, rather than rendered as if nobody had asked
     * for a focus.
     */
    private class Focuses(
        private val tracks: Map<String, SubjectTrack>,
        private val mattes: Map<String, MatteTrack> = emptyMap(),
        /** Whether the post goes through Media3's compositor: layers or transition tails. */
        private val composited: Boolean = false,
    ) {

        /** [planned]'s cutout as an item starting at [startUs], or null for a clip with none. */
        fun cutoutFor(planned: RenderPlan.PlannedClip, startUs: Long, throughTransition: Boolean): CutoutEffect? {
            val cutout = planned.clip.cutout ?: return null
            val track = checkNotNull(mattes[cutout.uri]) { "the matte track of ${planned.clip.key} was not read before the render" }
            return CutoutEffect(cutout, track, FocusTiming.of(planned, startUs), premultiplied = throughTransition || !composited)
        }

        /** [planned]'s focus as an item starting at [startUs] of its sequence, or null for a clip with none. */
        fun effectFor(planned: RenderPlan.PlannedClip, startUs: Long): FocusEffect? {
            val focus = planned.clip.focus ?: return null
            val track = checkNotNull(tracks[focus.uri]) { "the subject track of ${planned.clip.key} was not read before the render" }
            return FocusEffect(focus, track, FocusTiming.of(planned, startUs))
        }
    }

    private fun layoutFor(fit: Fit): Int = when (fit) {
        Fit.COVER -> Presentation.LAYOUT_SCALE_TO_FIT_WITH_CROP
        Fit.CONTAIN -> Presentation.LAYOUT_SCALE_TO_FIT
    }

    /**
     * One sequence's Presentations, one per frame size and fit, handed out again to every clip on
     * that sequence that asks for the same one.
     *
     * Media3 keeps a sequence's effect chain from one item to the next only when the next item's
     * effect list EQUALS the one running (`DefaultVideoFrameProcessor.configure`), and effects
     * compare by identity. A fresh Presentation per clip therefore tore the whole chain down at
     * every cut - every shader program released, recompiled and its textures reallocated - and on a
     * post that is one sequence, where the composition's effects ride on each item's list, that
     * included every overlay, whose texture `BitmapOverlay.release` deletes and the next frame
     * uploads again. The same instance on consecutive plain clips makes their lists equal, and the
     * chain simply carries on. A clip whose list differs anyway - reframed, sped, on either side of
     * a transition - still rebuilds exactly as it always did.
     *
     * The picture cannot tell: `Presentation.configure` works everything out afresh from the input
     * size it is handed and keeps nothing from the call before, and Media3 calls it again whenever
     * the size of the frames arriving changes (`BaseGlShaderProgram.queueInputFrame`,
     * `FinalShaderProgramWrapper.ensureConfigured`). The items of a sequence go through its one
     * frame processor one after another, so a shared instance is never configured for two clips at
     * once.
     *
     * PER SEQUENCE, never shared between them: under a compositor every sequence has its own frame
     * processor, running at the same time as the others, and one Presentation configured by two of
     * them would hand each the other's matrix. Nor is it ever used for the composition's own
     * Presentation - see [toComposition].
     */
    private class Geometries {
        private val presentations = HashMap<Triple<Int, Int, Int>, Presentation>()

        fun presentation(width: Int, height: Int, layout: Int): Presentation =
            presentations.getOrPut(Triple(width, height, layout)) {
                Presentation.createForWidthAndHeight(width, height, layout)
            }
    }

    /**
     * Crop, fit and rect as a pair of vertex-shader matrices, for the clips that ask for any of them.
     *
     * Media3 hands a `MatrixTransformation` the source frame's real size in `configure` and then
     * asks for a 3x3 matrix over normalised device coordinates, which it applies to the corners of
     * the quad the frame is drawn on - not to the texture. Everything the matrices push past the
     * edge of the frame is clipped, and everything the quad does not reach is left at the cleared
     * background, which encodes as black. The frame is the output's for a clip on the base track
     * and the layer's rectangle for any other, which is the only difference between the two.
     *
     * TWO matrices, because one cannot keep a picture inside a rectangle smaller than the frame.
     * [cut] opens the part of the source the rectangle shows out onto the whole -1..1 square, and
     * [placement] puts that square on the rectangle; [RenderPlan.fitBoxes] picks both boxes. Media3
     * merges the pair into one shader pass, so the source is still sampled once, at its own
     * resolution, but it clips the quad to the -1..1 square between them, and that clip is what cuts
     * a COVER fit's overflow away. One matrix - the whole-frame window [RenderPlan.sourceWindow]
     * describes - left that overflow on the frame round the rectangle. Both boxes are 0..1 with y
     * DOWN, NDC is -1..1 with y UP, the same flip the overlay anchors get.
     *
     * The TURN comes after all of that, in the placement, and is the only part that is not a box:
     * the boxes and the fit are measured in the upright rectangle, and what turns is the finished
     * result. It is applied here, on the base track, because a base clip's rectangle is a part of
     * the output frame and the frame is what crops its corners. A clip on an extra layer is turned by
     * the compositor instead - see [LayerCompositor] - because its rectangle IS its frame, and a
     * rectangle turned inside itself would cut its own corners off.
     *
     * The matrices are built in the cut's `configure`, because the boxes depend on the source's pixel
     * size and that is where Media3 finally knows it. A rectangle that holds still is placed there
     * once, and the same two instances are handed back every frame, as Media3's own `Crop` does;
     * Media3 copies them into float arrays before drawing.
     */
    private class Reframe(
        private val clip: Clip,
        private val frame: Output,
        /** Counter-clockwise, as GL counts, and 0 for a clip that stands as it was drawn. */
        private val rotationGlDeg: Float,
    ) {

        private val cutMatrix = Matrix()
        private val placeMatrix = Matrix()

        /** The clip's moving rectangle, or null for one placed once, in the cut's `configure`, for good. */
        private val motion = clip.rectMotion
        private var inputWidth = 0
        private var inputHeight = 0

        /** The frame both matrices were last built for: Media3 asks each of them, in turn, for every frame. */
        private var placedAtUs = C.TIME_UNSET

        /** The source cut down to the part the rectangle shows, which Media3 then clips the quad to. */
        val cut: MatrixTransformation = object : MatrixTransformation {
            override fun configure(inputWidth: Int, inputHeight: Int): Size {
                this@Reframe.inputWidth = inputWidth
                this@Reframe.inputHeight = inputHeight
                // A rectangle that holds still is placed here, once, as it always was; one that moves
                // is placed at every frame's own time.
                if (motion == null) place(clip.rect?.bounds ?: FULL_FRAME)
                // The source's own size, so the placement is configured against the same picture.
                return Size(inputWidth, inputHeight)
            }

            override fun getMatrix(presentationTimeUs: Long): Matrix {
                placeAt(presentationTimeUs)
                return cutMatrix
            }
        }

        /** That cut put on the rectangle, and turned in it. */
        val placement: MatrixTransformation = object : MatrixTransformation {
            // The boxes have the frame's proportions by construction, so declaring the frame's size
            // here scales the picture without stretching it.
            override fun configure(inputWidth: Int, inputHeight: Int): Size = Size(frame.width, frame.height)

            override fun getMatrix(presentationTimeUs: Long): Matrix {
                placeAt(presentationTimeUs)
                return placeMatrix
            }
        }

        /**
         * A moving rectangle's two matrices, rebuilt once for each frame from the keys read at the
         * frame's own presentation time - the output timeline's, as [CameraTransformation] explains -
         * which is the arithmetic of `configure` once per frame and no allocation.
         */
        private fun placeAt(presentationTimeUs: Long) {
            if (motion == null || presentationTimeUs == placedAtUs) return
            placedAtUs = presentationTimeUs
            place(motion.atUs(presentationTimeUs))
        }

        /**
         * The picture fitted into [rect] and turned in it. A rectangle too thin to show draws nothing
         * at all: the placement folds the quad to a point, Media3 finds no polygon left to draw, and
         * the frame stays the transparent black every shader program clears its target to.
         */
        private fun place(rect: Rect) {
            cutMatrix.reset()
            placeMatrix.reset()
            if (RectMotion.drawsNothing(rect, frame.width, frame.height)) {
                placeMatrix.setScale(0f, 0f)
                return
            }
            val (source, target) = RenderPlan.fitBoxes(clip, frame, inputWidth, inputHeight, rect)
            val cut = RenderPlan.cutOnto(source)
            cutMatrix.setScale(cut.scaleX, cut.scaleY)
            cutMatrix.postTranslate(cut.offsetX, cut.offsetY)
            val placed = RenderPlan.placeInto(target)
            placeMatrix.setScale(placed.scaleX, placed.scaleY)
            placeMatrix.postTranslate(placed.offsetX, placed.offsetY)
            // Its own step after the placement, so a clip that is not turned goes through the two
            // boxes and nothing else. The angle can only have come off a rectangle, so there is
            // always one to turn about when there is an angle at all.
            if (rotationGlDeg != 0f) turn(rect)
        }

        /**
         * The picture as it stands, turned about the rectangle's own centre in OUTPUT PIXELS.
         *
         * Pixels, not the normalised fractions the rectangle is stored in: NDC is not square - x
         * spans the frame's width and y its height - so an angle applied to it straight would shear
         * a square window into a rhombus on a 720x1280 post, where the preview, which turns it in
         * CSS pixels, would not. Stretching x by the frame's aspect ratio first makes the units
         * square, and that IS turning it in pixels.
         *
         * Nothing clamps the result. A turned rectangle legitimately hangs its corners outside the
         * frame, and GL discards whatever the matrix pushes past the frame's edges, which is the
         * same crop the customer sees in the preview.
         */
        private fun turn(rect: Rect) {
            val pivotX = RenderPlan.centreNdcX(rect)
            val pivotY = RenderPlan.centreNdcY(rect)
            val aspect = frame.width.toFloat() / frame.height.toFloat()
            placeMatrix.postTranslate(-pivotX, -pivotY)
            placeMatrix.postScale(aspect, 1f)
            // Android's `Matrix` turns counter-clockwise in a y-UP frame, which is the frame these
            // vertices are in, so the plan's already-negated degrees go in as they are.
            placeMatrix.postRotate(rotationGlDeg)
            placeMatrix.postScale(1f / aspect, 1f)
            placeMatrix.postTranslate(pivotX, pivotY)
        }

        private companion object {
            /** What an absent rectangle means: the whole frame. */
            val FULL_FRAME = Rect(0f, 0f, 1f, 1f)
        }
    }

    /**
     * The zoom camera as one more vertex-shader matrix over a whole-frame picture - a base clip or a
     * transition tail - read at the frame's own presentation time.
     *
     * That time IS the output timeline's: in Media3 1.11.1 each item of a sequence is stamped from
     * the sum of the post-speed lengths of the items ahead of it, so nothing here converts a clip's
     * local time. [CameraTrack.atUs] is the same reading of the keys `cameraAt` does in the
     * preview; null is the whole frame and hands back the identity.
     *
     * The matrix is `k (p - f)` in NDC - the contract's `p' = 0.5 + (p - c) * scale` - so a
     * point of the finished frame is scaled about the focus onto the frame's centre. GL clips what
     * the geometry pushed off the frame BEFORE this matrix, and this one pushes the rest of the frame
     * outside the view, which is exactly a camera over the frame: the parser holds every view inside
     * it, so nothing past an edge can come back in.
     *
     * One `Matrix` per instance, reused every frame as [Reframe] reuses its own: Media3 copies it
     * into a float array before drawing, on the one GL thread that asks.
     */
    private class CameraTransformation(private val camera: CameraTrack) : MatrixTransformation {

        private val matrix = Matrix()

        override fun getMatrix(presentationTimeUs: Long): Matrix {
            val view = camera.atUs(presentationTimeUs)
            if (view == null) matrix.reset() else matrix.setValues(view.ndcMatrix())
            return matrix
        }
    }

    /**
     * Where each video layer is drawn, per input and per frame.
     *
     * Media3 treats every input of its compositor as an overlay on the output frame and asks this
     * about each one. `backgroundFrameAnchor` is the point of the OUTPUT frame that the layer's own
     * anchor is put on, in normalised device coordinates - origin centre, y up, edges at -1 and 1 -
     * and a layer's own anchor defaults to its centre. The scale is deliberately left alone: the
     * compositor's matrix already carries layerWidth / outputWidth, so a layer is drawn at one
     * output pixel per layer pixel, and the plan has drawn every clip at the size of the rectangle
     * it goes in. That leaves the centre as the whole of the placement, which is the same
     * arithmetic iOS does when it turns the rectangle into a destination CGRect, said in the one
     * form Media3 accepts.
     *
     * A turned layer is turned HERE rather than in its own texture, because its rectangle is its
     * texture's frame: turning it inside that frame would cut its corners off, and the corners of a
     * turned rectangle are exactly what has to survive. Turned here, the only thing that crops them
     * is the output frame.
     *
     * A layer's `startMs` is LAID OUT, in the layer's own sequence, and this gate only hides what
     * the layout leaves behind - see `layerSequence`. The two gaps that pad a layer to the base's
     * length feed Media3 black frames, and black over the base is a black box rather than the base
     * showing through, so the gate hands back an alpha of 0 for every instant outside the layer's
     * clips: before its first, after its last, and for the whole of both gaps.
     */
    private class LayerCompositor(
        output: Output,
        tracks: List<RenderPlan.PlannedTrack>,
        /** The post's length, which a layer that ends before it is padded to with a gap. */
        totalUs: Long,
        /** The plan's tails, in timeline order; empty when the post has no transition. */
        private val tails: List<RenderPlan.PlannedTail>,
        /**
         * The zoom camera, for the layers only: the base and the tails are whole-frame pictures that
         * took the camera in their own effect chains, and come through here unmoved.
         */
        camera: CameraTrack? = null,
        /**
         * Where the base track's own footage ends, for a post with a coloured canvas and a tail past
         * the base: from here on the base input is the gap Media3 fills with OPAQUE black, and it is
         * hidden so the canvas under it shows. Null - every post without a canvas colour - composites
         * the base exactly as it arrives, gap and all, as it always has.
         */
        private val baseEndUs: Long? = null,
    ) : VideoCompositorSettings {

        private val size = Size(output.width, output.height)
        private val layers: List<Layer> = tracks.map { Layer(it, camera, lastFrameFromUs(it, totalUs, output.fps)) }

        /**
         * The tails' input: registered straight after the base, which is registered straight after
         * the layers. [C.INDEX_UNSET] when there are no tails, which no input id ever equals.
         */
        private val tailsInputId = if (tails.isEmpty()) C.INDEX_UNSET else layers.size + 1

        // Declared rather than derived from the inputs: every layer has been drawn against this
        // frame already, and the composition's own Presentation would only have to undo a
        // compositor that had chosen anything else.
        override fun getOutputSize(inputSizes: List<Size>): Size = size

        override fun getOverlaySettings(inputId: Int, presentationTimeUs: Long): OverlaySettings {
            // The input id is the sequence's index in the composition, and the extra layers were
            // registered first, top one first. Then comes the base sequence, composited exactly as
            // it arrives, and then the tails.
            if (inputId == tailsInputId) return tailAt(presentationTimeUs)
            val layer = layers.getOrNull(inputId)
                ?: return if (baseEndUs != null && presentationTimeUs >= baseEndUs) TAIL_HIDDEN else BASE
            return layer.settingsAt(presentationTimeUs)
        }

        /**
         * A tail's frame is drawn whole and where it is - it is already the output's size and its
         * look already moved it - and only while a tail item is playing, lead included. Anywhere
         * else the input is a blank (see [tailSequence]), and the frame is hidden. The timestamp is
         * the tail frame's OWN, which is the same number the tail's effect computed its progress
         * from.
         */
        private fun tailAt(timeUs: Long): OverlaySettings =
            if (RenderPlan.tailAt(tails, timeUs) == null) TAIL_HIDDEN else TAIL

        /**
         * One layer's settings, worked out once. Media3 asks for these on every frame of every
         * input, so nothing here allocates: the only thing that changes over a layer's life is
         * which of its clips is on screen, and there are a handful of those.
         */
        private class Layer(
            private val track: RenderPlan.PlannedTrack,
            private val camera: CameraTrack?,
            /** From here on the layer's last frame is hidden; see [lastFrameFromUs]. */
            private val lastFrameFromUs: Long,
        ) {

            private val hidden: OverlaySettings =
                StaticOverlaySettings.Builder().setAlphaScale(0f).build()
            private val placed: List<OverlaySettings> = track.placements.map {
                // A clip whose rectangle moves arrives as the whole output frame, already placed and
                // turned inside it and transparent around it (see [RenderPlan.LayerPlacement.wholeFrame]),
                // so it is laid over the base exactly as it is - centred and unscaled, as the base is -
                // at the track's opacity. The compositor blends it over what is under it on its alpha,
                // which is the same blend that puts a transition's incoming side over its tail.
                if (it.wholeFrame) return@map StaticOverlaySettings.Builder().setAlphaScale(track.opacity).build()
                val builder = StaticOverlaySettings.Builder()
                // Only a supersampled clip is scaled, back down to its rectangle's size; every other
                // layer is built exactly as it was before zooms existed.
                if (it.drawScaleX != 1f || it.drawScaleY != 1f) builder.setScale(it.drawScaleX, it.drawScaleY)
                builder
                    .setBackgroundFrameAnchor(it.anchorX, it.anchorY)
                    // The turn, in the one place that can make it: the layer's picture is already
                    // drawn at its rectangle's size, and this is where that rectangle is put on the
                    // output frame. `OverlayMatrixProvider` sandwiches the rotation between the
                    // layer's own aspect matrix and that matrix's inverse, so the turn happens in
                    // the layer's PIXEL space about its centre, and the aspect matrix that follows
                    // maps a layer pixel onto exactly one output pixel - which is the contract's
                    // "about the rectangle's centre, in output pixels", said in Media3's own terms.
                    // The degrees are counter-clockwise here for the same reason they are on a
                    // sticker: `Matrix.rotateM` about +z turns counter-clockwise in a y-up frame.
                    .setRotationDegrees(it.rotationGlDeg)
                    // The track's opacity multiplies the picture's own alpha, which for a video
                    // frame is 1 everywhere, so this IS the track's opacity on the output.
                    .setAlphaScale(track.opacity)
                    .build()
            }

            /**
             * Hidden past the layer's last clip, and the 1.11.1 bytecode says the freeze is real
             * rather than theoretical. `releaseExcessFramesInSecondaryStream` releases all but ONE
             * of a secondary input's frames up to the primary's time, and `getFramesToComposite`
             * declines to wait for more only when that input has ended, so an ended secondary hands
             * the compositor the same final frame on every output frame that follows. A layer that
             * stopped there would have its last picture pinned over the base for the rest of the
             * post, where rule 1 says the base shows through.
             *
             * The trailing gap in `layerSequence` means the stream no longer ends early at all, so
             * this is the second of two defences and not the only one. It costs a comparison.
             */
            fun settingsAt(timeUs: Long): OverlaySettings {
                val i = track.visibleIndexAt(timeUs)
                if (i == RenderPlan.PlannedTrack.HIDDEN || timeUs >= lastFrameFromUs) return hidden
                val placement = track.placements[i]
                if (camera == null || !placement.zoomed) return placed[i]
                val view = camera.atUs(timeUs) ?: return placed[i]
                // A NEW object for every zoomed frame, and that is not waste: Media3 asks at QUEUE
                // time and keeps the answer with the frame, so one shared object moved to a later
                // frame's camera would draw an earlier frame there. Under the camera the layer's
                // centre goes where the camera sends it and the layer grows by `k`, about its own
                // centre - the scale comes first in the compositor's matrix - which with the turn
                // left alone is the camera over the placed layer exactly.
                return StaticOverlaySettings.Builder()
                    .setBackgroundFrameAnchor(
                        view.viewNdcX(placement.anchorX.toDouble()).toFloat(),
                        view.viewNdcY(placement.anchorY.toDouble()).toFloat(),
                    )
                    .setScale(
                        (view.scale * placement.drawScaleX).toFloat(),
                        (view.scale * placement.drawScaleY).toFloat(),
                    )
                    .setRotationDegrees(placement.rotationGlDeg)
                    .setAlphaScale(track.opacity)
                    .build()
            }
        }

        private companion object {
            /**
             * Where the LAST frame of a layer that ends before the post does begins: half a frame
             * before that frame is due, so the frame is caught wherever its timestamp rounded to.
             * [Layer.settingsAt] hides it.
             *
             * That frame does not reach the compositor as the picture it is. The layer's sequence
             * switches to its trailing gap right after it, and the frame still waiting in the
             * compositor came out of the switch as opaque black: one wholly black output frame at
             * the end of every such layer, over the base and every layer under it - each half of
             * both of a template's splits, photos and videos alike (Android 17 emulator, Media3
             * 1.11.1, 2026-10-08), where the iOS and web engines draw the clip's last frame. Hidden,
             * the frame the base shows instead is the one that would have shown around the layer
             * anyway, and a layer that ends on a cut goes one frame early; one that slides out
             * leaves a sliver too thin to see on that frame, so nothing at all is lost there.
             *
             * A layer that runs to the post's end has no gap after it and keeps its last frame.
             */
            fun lastFrameFromUs(track: RenderPlan.PlannedTrack, totalUs: Long, fps: Int): Long {
                if (track.endUs >= totalUs) return Long.MAX_VALUE
                val frameUs = 1_000_000L / fps.coerceAtLeast(1)
                return track.endUs - frameUs - frameUs / 2
            }

            /** The base track, composited as it arrives: centred, unscaled and opaque. */
            val BASE: OverlaySettings = StaticOverlaySettings.Builder().build()

            /** A tail inside its window: full frame, centred and opaque, exactly like the base. */
            val TAIL: OverlaySettings = StaticOverlaySettings.Builder().build()

            /** The tails' input between windows, where all it carries is a blank. */
            val TAIL_HIDDEN: OverlaySettings = StaticOverlaySettings.Builder().setAlphaScale(0f).build()
        }
    }

    private class ConstantSpeedProvider(private val speed: Float) : SpeedProvider {
        override fun getSpeed(timeUs: Long): Float = speed
        override fun getNextSpeedChangeTimeUs(timeUs: Long): Long = C.TIME_UNSET
    }
}
